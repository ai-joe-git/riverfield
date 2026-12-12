#!/usr/bin/env python3
"""Numeric cross-check of the H3 INT8 convrot projection: comfy-kitchen (the
Pi-H3 DWD production path) vs the H3-specialised engine kernel
(strix-halo-engine-lab src/h3/gemm) against one shared torch reference.

Real checkpoint weights (minimax_h3_ref2va_pruned_int8_convrot), three
activation families; rows kept small so the reference matmul stays cheap.

    validate_h3_gemm.py [--rows 2048] [--cases qkv,fc1,fc2,out]
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

import torch

LAB = Path("/home/zardoz/riverflash-h3-lab")
CKPT = LAB / "comfy-base/models/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors"
CMP_BIN = LAB / "research/h3gemm_cmp"
WORK = LAB / "results/gemm-validate"

CASES = {
    "qkv": "blocks.0.attn.qkv_proj",
    "out": "blocks.0.attn.out_proj",
    "fc1": "blocks.0.mlp.fc1",
    "fc2": "blocks.0.mlp.fc2",
}


def load_i8_weight(key: str) -> tuple[torch.Tensor, torch.Tensor]:
    """(codes int8 [n,k], scale float32 [n]) straight from the safetensors bytes."""
    with open(CKPT, "rb") as f:
        hlen = int.from_bytes(f.read(8), "little")
        header = json.loads(f.read(hlen))
        base = 8 + hlen
        out = []
        for suffix in (".weight", ".weight_scale"):
            info = header[key + suffix]
            n, k = info["shape"]
            f.seek(base + info["data_offsets"][0])
            raw = f.read(info["data_offsets"][1] - info["data_offsets"][0])
            if suffix == ".weight":
                out.append(torch.frombuffer(bytearray(raw), dtype=torch.int8).reshape(n, k).clone())
            else:
                out.append(torch.frombuffer(bytearray(raw), dtype=torch.float32).reshape(n).clone())
        return out[0], out[1]


def hadamard(size: int) -> torch.Tensor:
    h4 = torch.tensor(
        [[1, 1, 1, -1], [1, 1, -1, 1], [1, -1, 1, 1], [-1, 1, 1, 1]], dtype=torch.float32
    )
    h, cur = h4, 4
    while cur < size:
        h = torch.kron(h, h4)
        cur *= 4
    return h / (size ** 0.5)


_H = hadamard(256)


def torch_reference(x: torch.Tensor, w: torch.Tensor, ws: torch.Tensor) -> torch.Tensor:
    """H3 W8A8 convrot-256 projection, straightforwardly: rotate, row amax -> /127,
    round, int32 accumulate, then (row_scale * ch_scale) in fp32, bf16 store."""
    xf = x.float()
    m, k = xf.shape
    h = _H.to(xf.device)
    xr = torch.matmul(xf.reshape(m, k // 256, 256), h).reshape(m, k)
    amax = xr.abs().amax(dim=-1, keepdim=True)
    scale = amax / 127.0
    q = torch.round(xr / scale.clamp_min(1e-30)).clamp(-127, 127).to(torch.int8)
    # int32 @ int32 is unimplemented on ROCm torch; float64 keeps the integers exact
    # (|sum| <= 127*127*K = 8.7e7 for K=5376, beyond float32's 2^24 integer range).
    wd = w.double()
    acc = torch.empty((m, wd.shape[0]), dtype=torch.float64, device=xf.device)
    step = 4096
    for c0 in range(0, wd.shape[0], step):
        acc[:, c0:c0 + step] = q.double() @ wd[c0:c0 + step].T
    del wd
    acc = acc.float()
    return (acc * scale * ws.unsqueeze(0)).to(torch.bfloat16)


def activations(kind: str, m: int, k: int, seed: int) -> torch.Tensor:
    g = torch.Generator(device="cpu").manual_seed(seed)
    if kind == "gauss":
        x = torch.randn(m, k, generator=g)
    elif kind == "heavy":  # student-t-ish: post-SwiGLU rows have long tails
        z = torch.randn(m, k, generator=g)
        x = z / torch.sqrt(torch.rand(m, 1, generator=g) + 0.05)
    elif kind == "spread":  # per-row gain spread, like post-RMSNorm rows
        x = torch.randn(m, k, generator=g) * torch.exp(0.8 * torch.randn(m, 1, generator=g))
    else:
        raise ValueError(kind)
    return x.clamp(-60, 60).to(torch.bfloat16)


def rel(a: torch.Tensor, b: torch.Tensor) -> tuple[float, float]:
    d = (a.float() - b.float())
    return (d.norm() / b.float().norm()).item(), torch.nn.functional.cosine_similarity(
        a.float().flatten(), b.float().flatten(), dim=0
    ).item()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--rows", type=int, default=2048)
    ap.add_argument("--cases", default="qkv,fc1,fc2,out")
    ap.add_argument("--kinds", default="gauss,heavy,spread")
    args = ap.parse_args()

    import comfy_kitchen as ck

    WORK.mkdir(parents=True, exist_ok=True)
    print(f"rows {args.rows}  cases {args.cases}  kinds {args.kinds}")
    for name in args.cases.split(","):
        w_cpu, ws_cpu = load_i8_weight(CASES[name])
        n, k = w_cpu.shape
        w = w_cpu.to("cuda")
        ws = ws_cpu.to("cuda")
        for kind in args.kinds.split(","):
            x = activations(kind, args.rows, k, seed=hash((name, kind)) & 0xFFFF).to("cuda")
            ref = torch_reference(x, w, ws)
            ck_out = ck.int8_linear(
                x, w, ws, None, torch.bfloat16,
                convrot=True, convrot_groupsize=256,
            )

            case = WORK / f"{name}-{kind}"
            case.mkdir(parents=True, exist_ok=True)
            (case / "shape.bin").write_bytes(
                args.rows.to_bytes(4, "little") + k.to_bytes(4, "little") + n.to_bytes(4, "little")
            )
            (case / "x.bin").write_bytes(x.contiguous().cpu().view(torch.uint16).numpy().tobytes())
            (case / "w.bin").write_bytes(w_cpu.contiguous().numpy().tobytes())
            (case / "ws.bin").write_bytes(ws_cpu.contiguous().numpy().tobytes())
            r = subprocess.run([str(CMP_BIN), str(case)], capture_output=True, text=True)
            if r.returncode != 0:
                print(f"{name:4s} {kind:7s} strix FAILED rc={r.returncode}\n{r.stdout}{r.stderr}")
                continue
            yb = (case / "y_strix.bin").read_bytes()
            strix = torch.frombuffer(bytearray(yb), dtype=torch.bfloat16).reshape(args.rows, n).to("cuda")

            e_ck, c_ck = rel(ck_out, ref)
            e_st, c_st = rel(strix, ref)
            e_cs, c_cs = rel(strix, ck_out)
            print(
                f"{name:4s} {kind:7s} N {n:5d} K {k:5d} | "
                f"ck-ref {e_ck * 100:6.3f}% cos {c_ck:.6f} | "
                f"strix-ref {e_st * 100:6.3f}% cos {c_st:.6f} | "
                f"strix-ck {e_cs * 100:6.3f}% cos {c_cs:.6f}"
            )
            del x, ref, ck_out, strix
            torch.cuda.empty_cache()


if __name__ == "__main__":
    sys.exit(main())
