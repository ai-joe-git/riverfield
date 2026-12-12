#!/usr/bin/env python3
"""Standalone A/B benchmark: forced FP16 vs native BF16 Sol-Attn.

This is not production code and is never run by the studio. It allocates
synthetic Q/K/V tensors at representative H3 shapes and compares the current
forced-FP16 path (BF16 input -> FP16 cast -> sol_attn -> BF16 cast-back) with
native BF16. It measures kernel time, end-to-end time including conversions,
peak allocated/reserved memory, NaN/Inf and the FP16-vs-BF16 numerical delta.

Safety: requires --execute; checks free GPU memory before each shape; stops
on the first error; does not modify any model, node or production setting.
Run with the ComfyUI venv:

    /home/zardoz/comfyui-vanilla-gfx1151/.venv-r101/bin/python \
        local/bench-sla-dtype.py --execute

Start with --seq-lens 4096, then 17408, 32768, 72338 only while memory and
worker health remain acceptable. The dense reference is intentionally not
included at these sizes: the dense score matrix at 72k is enormous. Compare
FP16 vs BF16 first; a separate bounded small-S dense check can follow if the
A/B delta needs a reference.
"""
from __future__ import annotations

import argparse
import time

import torch

import comfy_kitchen


HEADS = 56
DIM = 128
TOPK_RATIO = 0.2  # sparsity 0.8


def human_gb(value: float) -> str:
    return f"{value / 2 ** 30:.2f} GB"


def reset_peak() -> None:
    torch.cuda.synchronize()
    torch.cuda.reset_peak_memory_stats()


def peak() -> tuple[float, float]:
    return (torch.cuda.max_memory_allocated(), torch.cuda.max_memory_reserved())


def run_variant(label: str, seq: int, dtype: torch.dtype, token_aug: int) -> dict:
    q_bf16 = torch.randn(1, seq, HEADS, DIM, device="cuda", dtype=torch.bfloat16)
    k_bf16 = torch.randn_like(q_bf16)
    v_bf16 = torch.randn_like(q_bf16)
    reset_peak()
    torch.cuda.synchronize()
    t0 = time.perf_counter()
    start = torch.cuda.Event(enable_timing=True)
    end = torch.cuda.Event(enable_timing=True)
    start.record()
    if dtype == torch.float16:
        q = q_bf16.to(torch.float16)
        k = k_bf16.to(torch.float16)
        v = v_bf16.to(torch.float16)
    else:
        q, k, v = q_bf16, k_bf16, v_bf16
    out = comfy_kitchen.sol_attn(q, k, v, topk_ratio=TOPK_RATIO, tail=True, token_aug=token_aug)
    if out.dtype != torch.bfloat16:
        out = out.to(torch.bfloat16)
    end.record()
    torch.cuda.synchronize()
    elapsed = time.perf_counter() - t0
    kernel_ms = start.elapsed_time(end)
    alloc, reserved = peak()
    bad = int(torch.isnan(out).sum().item()) + int(torch.isinf(out).sum().item())
    result = {"label": label, "seq": seq, "dtype": str(dtype).replace("torch.", ""),
              "token_aug": token_aug, "kernel_ms": round(kernel_ms, 2),
              "end_to_end_ms": round(elapsed * 1000, 2),
              "peak_alloc_gb": round(alloc / 2 ** 30, 3), "peak_reserved_gb": round(reserved / 2 ** 30, 3),
              "nan_inf": bad, "out": out}
    del q_bf16, k_bf16, v_bf16
    torch.cuda.empty_cache()
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true", help="actually allocate and run (required)")
    parser.add_argument("--seq-lens", default="17408,32768,72338")
    parser.add_argument("--token-aug", type=int, default=0, help="0 by default; test 256 separately, not together with dtype")
    parser.add_argument("--min-free-gb", type=float, default=16.0)
    parser.add_argument("--iters", type=int, default=3)
    args = parser.parse_args()
    shapes = [int(value) for value in args.seq_lens.split(",") if value.strip()]
    if not args.execute:
        print("PLAN ONLY — no GPU work. Re-run with --execute when authorized.")
        print(f"shapes: {shapes}, heads={HEADS}, dim={DIM}, topk_ratio={TOPK_RATIO}, token_aug={args.token_aug}")
        print("A: BF16 Q/K/V -> FP16 cast -> sol_attn -> BF16 cast-back (current path)")
        print("B: native BF16 Q/K/V -> sol_attn (BF16)")
        print(f"free-memory floor {args.min_free_gb} GB; dense reference is intentionally not included at large S")
        return 0
    if not torch.cuda.is_available():
        print("NO CUDA/ROCm device")
        return 2
    failures = 0
    for seq in shapes:
        free, total = torch.cuda.mem_get_info()
        print(f"\n== S={seq} free={human_gb(free)} total={human_gb(total)} ==")
        if free < args.min_free_gb * 2 ** 30:
            print(f"SKIP: free memory below {args.min_free_gb} GB")
            continue
        try:
            fp16 = run_variant("forced_fp16", seq, torch.float16, args.token_aug)
            bf16 = run_variant("native_bf16", seq, torch.bfloat16, args.token_aug)
            diff = (fp16.pop("out").float() - bf16.pop("out").float()).abs()
            for row in (fp16, bf16):
                print(row)
            print({"fp16_vs_bf16_max_abs": round(float(diff.max()), 6),
                   "fp16_vs_bf16_mean_abs": round(float(diff.mean()), 6)})
        except Exception as error:  # noqa: BLE001 - a fatal HIP error must stop the benchmark
            failures += 1
            print(f"ERROR at S={seq}: {type(error).__name__}: {error}")
            print("STOP: no further shapes will be attempted.")
            break
    return 2 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
