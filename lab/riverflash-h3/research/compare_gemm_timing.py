#!/usr/bin/env python3
"""Head-to-head timing, real checkpoint weights: comfy-kitchen int8_linear (the
Pi-H3 DWD production path) vs the H3-specialised engine kernel.

Both are called exactly the way the model calls them (weight_tiled=False,
convrot 256, bf16 in/out). Prints ms and TOPS per layer at the production row
counts.

    compare_gemm_timing.py [--ms 20687,49829,123188] [--reps 5] [--bn 128,256]
"""
from __future__ import annotations

import argparse
import json
import os
import statistics
import subprocess
from pathlib import Path

import torch

LAB = Path("/home/zardoz/riverflash-h3-lab")
CKPT = LAB / "comfy-base/models/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors"
CMP_BIN = LAB / "research/h3gemm_cmp"
WORK = LAB / "results/gemm-timing"

CASES = {
    "qkv": "blocks.0.attn.qkv_proj",
    "out": "blocks.0.attn.out_proj",
    "fc1": "blocks.0.mlp.fc1",
    "fc2": "blocks.0.mlp.fc2",
}


def load_i8_weight(key: str):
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
            dt = torch.int8 if suffix == ".weight" else torch.float32
            out.append(torch.frombuffer(bytearray(raw), dtype=dt).reshape(n, k).clone()
                       if dt == torch.int8 else
                       torch.frombuffer(bytearray(raw), dtype=dt).reshape(n).clone())
        return out[0], out[1]


def med(fn, reps: int) -> float:
    fn()
    torch.cuda.synchronize()
    vals = []
    for _ in range(reps):
        a, b = torch.cuda.Event(True), torch.cuda.Event(True)
        a.record(); fn(); b.record(); b.synchronize()
        vals.append(a.elapsed_time(b))
    return statistics.median(vals)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ms", default="20687,49829")
    ap.add_argument("--reps", type=int, default=5)
    ap.add_argument("--bn", default="")
    ap.add_argument("--cases", default="qkv,out,fc1,fc2")
    args = ap.parse_args()
    import comfy_kitchen as ck
    WORK.mkdir(parents=True, exist_ok=True)

    weights = {name: load_i8_weight(CASES[name]) for name in args.cases.split(",")}
    for m in [int(v) for v in args.ms.split(",")]:
        print(f"== M {m} ==", flush=True)
        for name, (w_cpu, ws_cpu) in weights.items():
            n, k = w_cpu.shape
            x = (torch.randn(m, k, device="cuda") * 0.7).to(torch.bfloat16)
            w, ws = w_cpu.to("cuda"), ws_cpu.to("cuda")
            ops = 2.0 * m * n * k

            t_ck = med(lambda: ck.int8_linear(x, w, ws, None, torch.bfloat16,
                                              convrot=True, convrot_groupsize=256), args.reps)

            case = WORK / f"{name}-m{m}"
            case.mkdir(parents=True, exist_ok=True)
            (case / "shape.bin").write_bytes(
                m.to_bytes(4, "little") + k.to_bytes(4, "little") + n.to_bytes(4, "little"))
            (case / "x.bin").write_bytes(x.contiguous().cpu().view(torch.uint16).numpy().tobytes())
            (case / "w.bin").write_bytes(w_cpu.numpy().tobytes())
            (case / "ws.bin").write_bytes(ws_cpu.numpy().tobytes())

            bns = [b for b in args.bn.split(",") if b] or [""]
            for bn in bns:
                env = dict(os.environ)
                if bn:
                    env["STRIX_H3_GEMM_BN"] = bn
                r = subprocess.run([str(CMP_BIN), str(case), "--reps", str(args.reps)],
                                   capture_output=True, text=True, env=env)
                tag = bn or "auto"
                line = [l for l in r.stdout.splitlines() if "median" in l]
                if not line:
                    print(f"{name:4s} N{n} K{k} BN {tag}: strix FAILED {r.stdout}{r.stderr}"[:300])
                    continue
                t_st = float(line[0].split("median")[1].split("ms")[0])
                print(f"{name:4s} N {n:5d} K {k:5d} BN {tag:>4s}: "
                      f"ck {t_ck:8.2f} ms {ops / (t_ck * 1e9):5.2f} TOPS | "
                      f"strix {t_st:8.2f} ms {ops / (t_st * 1e9):5.2f} TOPS | "
                      f"{t_ck / t_st:5.2f}x", flush=True)
            del x, w, ws
            torch.cuda.empty_cache()
        print(flush=True)


if __name__ == "__main__":
    main()
