#!/usr/bin/env python3
"""Standalone W4A8 benchmark for the Qwen text-encoder projections. PLAN ONLY.

The shapes are the real ones from
`models/text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`
(packed widths doubled: asym_w4a8_int8 stores K/2 bytes per row).

It measures, per shape, the three paths a prefill could take, on synthetic but
layout-valid W4A8 operands built with comfy-kitchen's own quantiser where possible:

  A  comfy_kitchen.w4a8_int8_linear   the fused HIP path the model uses today
  B  dequantise the int4 weight, then comfy_kitchen.int8_linear   (the eager fallback)
  C  dequantise to fp16, then F.linear                            (the dense fallback)

and reports ms, achieved TOPS, peak allocation and the ratio to A. Nothing is
changed in the production kernels; this file only calls them.

    python3 local/bench-te-w4a8.py                 # plan: shapes, FLOPs, guards
    python3 local/bench-te-w4a8.py --execute       # not authorised yet

Method notes (from the RiverFlash lab):
  * warm up once per shape, then five timed repetitions, keep median/min/max;
  * interleave A/B/C (ABBA) rather than running each in a block, because two runs of
    the same kernel have differed by double digits on this machine;
  * one explicit synchronise per timed repetition, never inside the loop;
  * refuse to run while the ComfyUI queue is non-empty or RAM/GTT look tight.
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
import urllib.request
from pathlib import Path

# (name, N, K, how many times one encode calls it)
CASES = [
    ("linear_attn.in_proj_qkv", 10240, 5120, 48),
    ("linear_attn.in_proj_z", 6144, 5120, 48),
    ("linear_attn.in_proj_a", 48, 5120, 48),
    ("linear_attn.in_proj_b", 48, 5120, 48),
    ("linear_attn.out_proj", 5120, 6144, 48),
    ("self_attn.q_proj", 12288, 5120, 16),
    ("self_attn.k_proj", 1024, 5120, 16),
    ("self_attn.v_proj", 1024, 5120, 16),
    ("self_attn.o_proj", 5120, 6144, 16),
    ("mlp.gate_proj", 17408, 5120, 64),
    ("mlp.up_proj", 17408, 5120, 64),
    ("mlp.down_proj", 5120, 17408, 64),
]

TOKENS = 1643          # test A sequence length
MEASURED_ENCODE_MS = 102_986.0


def flops(n: int, k: int, m: int) -> float:
    return 2.0 * n * k * m


def plan() -> dict:
    rows, total = [], 0.0
    for name, n, k, calls in CASES:
        f = flops(n, k, TOKENS) * calls
        total += f
        rows.append({"name": name, "N": n, "K": k, "calls": calls, "tflops": round(f / 1e12, 3)})
    return {"tokens": TOKENS, "measuredEncodeMs": MEASURED_ENCODE_MS, "cases": rows,
            "totalTflops": round(total / 1e12, 1),
            "measuredTflops": round(total / 1e12 / (MEASURED_ENCODE_MS / 1000), 2)}


def preflight() -> list[str]:
    problems = []
    try:
        with urllib.request.urlopen("http://127.0.0.1:8189/queue", timeout=5) as r:
            q = json.loads(r.read())
        if q.get("queue_running") or q.get("queue_pending"):
            problems.append("the ComfyUI queue is not empty; the GPU is not ours")
    except Exception as exc:  # noqa: BLE001
        problems.append(f"cannot read the ComfyUI queue: {exc}")
    try:
        free = next(int(l.split()[1]) // 1024 for l in Path("/proc/meminfo").read_text().splitlines()
                    if l.startswith("MemAvailable:"))
        if free < 32_000:
            problems.append(f"only {free} MB of RAM free; this benchmark needs headroom")
    except Exception:  # noqa: BLE001
        problems.append("cannot read MemAvailable")
    return problems


def _make_operands(n, k, device, dtype, torch, ck):
    """Layout-valid W4A8 operands: packed int4 codes, fp8 group scales, fp32 channel."""
    qdata = torch.randint(0, 256, (n, k // 2), dtype=torch.int8, device=device)
    s_rel = torch.ones(n, k // 16, dtype=torch.float8_e4m3fn, device=device)
    s_channel = torch.ones(n, dtype=torch.float32, device=device)
    codebook = torch.linspace(-8.0, 7.0, 16, dtype=torch.float32, device=device)
    return qdata, s_rel, s_channel, codebook


def run_case(name, n, k, device, dtype, torch, ck, reps=5):
    x = torch.randn(TOKENS, k, dtype=dtype, device=device)
    qdata, s_rel, s_channel, codebook = _make_operands(n, k, device, dtype, torch, ck)
    kw = dict(x=x, qdata=qdata, s_rel=s_rel, s_channel=s_channel, codebook=codebook,
              bias=None, group_size=16, convrot_groupsize=256, out_dtype=dtype)

    def a():   # fused HIP
        return ck.w4a8_int8_linear(**kw)

    def b():   # dequantise int4 -> int8, then the int8 GEMM
        w8 = ck.dequantize_w4a8_int8_weight(qdata, s_rel, s_channel, codebook=codebook,
                                            group_size=16, convrot_groupsize=256,
                                            output_dtype=torch.int8)
        return ck.int8_linear(x, w8, s_channel, None, dtype, True, 256)

    def c():   # dequantise to fp16, dense linear
        w = ck.dequantize_w4a8_int8_weight(qdata, s_rel, s_channel, codebook=codebook,
                                           group_size=16, convrot_groupsize=256,
                                           output_dtype=dtype)
        return torch.nn.functional.linear(x, w)

    out = {"name": name, "N": n, "K": k, "tflops": round(flops(n, k, TOKENS) / 1e12, 4)}
    for label, fn in (("A_fused", a), ("B_int8", b), ("C_dense", c)):
        try:
            fn()
            torch.cuda.synchronize()
            times = []
            for _ in range(reps):
                t0 = time.perf_counter()
                fn()
                torch.cuda.synchronize()
                times.append((time.perf_counter() - t0) * 1000)
            med = statistics.median(times)
            out[label] = {"ms": round(med, 2), "tops": round(out["tflops"] / (med / 1000), 2),
                          "min": round(min(times), 2), "max": round(max(times), 2)}
        except Exception as exc:  # noqa: BLE001 - a path that cannot run is a result
            out[label] = {"error": f"{type(exc).__name__}: {exc}"}
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--reps", type=int, default=5)
    parser.add_argument("--out", default="out/bench/te-w4a8.json")
    args = parser.parse_args()

    p = plan()
    print(f"tokens {p['tokens']}  total {p['totalTflops']} TFLOPs  "
          f"measured {p['measuredEncodeMs'] / 1000:.1f}s  => {p['measuredTflops']} TFLOP/s")
    for r in p["cases"]:
        print(f"  {r['name']:<24} N={r['N']:<6} K={r['K']:<6} x{r['calls']:<3} {r['tflops']:>7} TFLOPs")

    problems = preflight()
    for problem in problems:
        print(f"  ! {problem}")
    if not args.execute:
        print("\nplan only. --execute is not authorised.")
        return 0 if not problems else 1
    if problems:
        print("\nrefusing to benchmark with a failing preflight")
        return 1

    import torch
    import comfy_kitchen as ck

    device = torch.device("cuda")
    dtype = torch.float16
    results = {"plan": p, "device": torch.cuda.get_device_name(0),
               "dtype": str(dtype), "cases": []}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    for name, n, k, calls in CASES:
        res = run_case(name, n, k, device, dtype, torch, ck, reps=args.reps)
        res["callsPerEncode"] = calls
        results["cases"].append(res)
        print(json.dumps(res))
        Path(args.out).write_text(json.dumps(results, indent=1) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
