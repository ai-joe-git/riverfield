#!/usr/bin/env python3
"""Standalone A/B benchmark: forced FP16 vs native BF16 Sol-Attn.

Not production code; never run by the studio. It allocates one canonical
BF16 Q/K/V set per shape and uses exactly the same values for both variants.
It measures, separately, the BF16-to-FP16 input conversion, the Sol-Attn
kernel and the output conversion, plus the end-to-end time. Warm-up runs are
discarded; measured repetitions alternate the variant order and report
median/min/max. Peak memory is measured with the previous output released, so
one variant's retained output cannot bias the other's peak.

Safety: requires --execute; starts at S=4096 by default; checks
torch.cuda.mem_get_info(), system MemAvailable and GTT before each shape; stops
on the first fatal error. It never changes a production default.

The installed production Sol-Attn call uses tail=True, token_aug=0 (the
RiverField patch does not pass token_aug) and topk_ratio = 1 - sparsity
(0.2 at sparsity 0.8). The benchmark keeps tail=True, token_aug=0 and
topk_ratio=0.2. sink_blocks is None here because the synthetic case has no
audio/reference prefix; production may pass sink_blocks. A token_aug=256 run
is a separate experiment and is not mixed with the dtype comparison.

Run with the ComfyUI venv:

    .../.venv-r101/bin/python local/bench-sla-dtype.py --execute

Start with --seq-lens 4096, then progressively 17408,32768,72338.
"""
from __future__ import annotations

import argparse
import os
import statistics
import time

import torch
import torch.nn.functional as F

import comfy_kitchen


HEADS = 56
DIM = 128
TOPK_RATIO = 0.2  # sparsity 0.8
TAIL = True
SAMPLE_ELEMENTS = 1_000_000


def human_gb(value: float) -> str:
    return f"{value / 2 ** 30:.2f} GB"


def meminfo_mb() -> dict[str, float]:
    values: dict[str, float] = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as handle:
            for line in handle:
                key, _, rest = line.partition(":")
                if key in ("MemAvailable", "SwapTotal", "SwapFree"):
                    values[key] = int(rest.split()[0]) / 1024
    except OSError:
        pass
    return values


def gtt_mb() -> tuple[float | None, float | None]:
    try:
        used = int(open("/sys/class/drm/card1/device/mem_info_gtt_used", "r").read()) / 2 ** 20
        total = int(open("/sys/class/drm/card1/device/mem_info_gtt_total", "r").read()) / 2 ** 20
        return used, total
    except (OSError, ValueError):
        return None, None


def resource_guard(min_free_gb: float, min_ram_mb: float, max_gtt_pct: float) -> str | None:
    free, _ = torch.cuda.mem_get_info()
    if free < min_free_gb * 2 ** 30:
        return f"torch free memory {human_gb(free)} is below {min_free_gb} GB"
    mem = meminfo_mb()
    available = mem.get("MemAvailable")
    if available is not None and available < min_ram_mb:
        return f"system MemAvailable {available:.0f} MB is below {min_ram_mb:.0f} MB"
    used, total = gtt_mb()
    if used is not None and total:
        pct = used / total * 100
        if pct > max_gtt_pct:
            return f"GTT {used:.0f}/{total:.0f} MB ({pct:.1f}%) is above {max_gtt_pct:.0f}%"
    return None


def sample_output(out: torch.Tensor) -> torch.Tensor:
    # Bounded CPU sample; never allocate a full FP32 copy of the output.
    flat = out.detach().reshape(-1)
    return flat[: min(flat.numel(), SAMPLE_ELEMENTS)].float().cpu()


def run_variant(label: str, q_bf16: torch.Tensor, k_bf16: torch.Tensor, v_bf16: torch.Tensor,
                token_aug: int, collect_sample: bool) -> dict:
    torch.cuda.synchronize()
    torch.cuda.empty_cache()
    torch.cuda.reset_peak_memory_stats()
    baseline_alloc = torch.cuda.memory_allocated()
    baseline_reserved = torch.cuda.memory_reserved()

    conv_start = torch.cuda.Event(enable_timing=True)
    conv_end = torch.cuda.Event(enable_timing=True)
    kernel_start = torch.cuda.Event(enable_timing=True)
    kernel_end = torch.cuda.Event(enable_timing=True)
    out_start = torch.cuda.Event(enable_timing=True)
    out_end = torch.cuda.Event(enable_timing=True)
    total_start = time.perf_counter()

    conv_start.record()
    if label == "forced_fp16":
        q = q_bf16.to(torch.float16)
        k = k_bf16.to(torch.float16)
        v = v_bf16.to(torch.float16)
    else:
        q, k, v = q_bf16, k_bf16, v_bf16
    conv_end.record()

    kernel_start.record()
    out = comfy_kitchen.sol_attn(q, k, v, topk_ratio=TOPK_RATIO, tail=TAIL, token_aug=token_aug)
    kernel_end.record()

    out_start.record()
    if out.dtype != torch.bfloat16:
        out = out.to(torch.bfloat16)
    out_end.record()
    torch.cuda.synchronize()
    total_ms = (time.perf_counter() - total_start) * 1000

    nan = int(torch.isnan(out).sum().item())
    inf = int(torch.isinf(out).sum().item())
    sample = None
    sample_ms = 0.0
    if collect_sample:
        t0 = time.perf_counter()
        sample = sample_output(out)
        sample_ms = (time.perf_counter() - t0) * 1000
    peak_alloc = torch.cuda.max_memory_allocated()
    peak_reserved = torch.cuda.max_memory_reserved()
    del out
    torch.cuda.empty_cache()
    return {
        "variant": label,
        "conv_ms": round(conv_start.elapsed_time(conv_end), 3),
        "kernel_ms": round(kernel_start.elapsed_time(kernel_end), 3),
        "out_ms": round(out_start.elapsed_time(out_end), 3),
        "total_ms": round(total_ms, 3),
        "sample_ms": round(sample_ms, 3),
        "baseline_alloc_gb": round(baseline_alloc / 2 ** 30, 3),
        "baseline_reserved_gb": round(baseline_reserved / 2 ** 30, 3),
        "peak_alloc_gb": round(peak_alloc / 2 ** 30, 3),
        "peak_reserved_gb": round(peak_reserved / 2 ** 30, 3),
        "incremental_alloc_gb": round((peak_alloc - baseline_alloc) / 2 ** 30, 3),
        "nan": nan, "inf": inf, "sample": sample,
    }


def summarize(rows: list[dict], key: str) -> dict:
    values = [row[key] for row in rows]
    return {"median": round(statistics.median(values), 3), "min": round(min(values), 3), "max": round(max(values), 3)}


def compare_samples(a: torch.Tensor | None, b: torch.Tensor | None) -> dict | None:
    if a is None or b is None:
        return None
    n = min(a.numel(), b.numel())
    a, b = a[:n], b[:n]
    diff = (a - b).abs()
    rel = diff / b.abs().clamp_min(1e-6)
    return {"elements": n, "max_abs": round(float(diff.max()), 6), "mean_abs": round(float(diff.mean()), 6),
            "rms": round(float(torch.sqrt((diff * diff).mean())), 6),
            "max_rel": round(float(rel.max()), 6), "mean_rel": round(float(rel.mean()), 6)}


def dense_reference(q: torch.Tensor, k: torch.Tensor, v: torch.Tensor) -> torch.Tensor:
    return F.scaled_dot_product_attention(q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2)).transpose(1, 2)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true", help="actually allocate and run (required)")
    parser.add_argument("--seq-lens", default="4096", help="comma-separated sequence lengths; start with 4096")
    parser.add_argument("--iters", type=int, default=5, help="measured repetitions per variant")
    parser.add_argument("--warmup", type=int, default=2, help="discarded warm-up runs per variant")
    parser.add_argument("--token-aug", type=int, default=0, help="0 matches production; test 256 separately")
    parser.add_argument("--min-free-gb", type=float, default=16.0)
    parser.add_argument("--min-ram-mb", type=float, default=float(os.environ.get("RIVERFIELD_DWD_MIN_AVAILABLE_MB", "6144")))
    parser.add_argument("--max-gtt-pct", type=float, default=float(os.environ.get("RIVERFIELD_DWD_MAX_GTT_PCT", "94")))
    parser.add_argument("--dense-check", action="store_true", help="optional dense reference at the smallest sequence")
    parser.add_argument("--dense-seq", type=int, default=4096)
    args = parser.parse_args()
    shapes = [int(value) for value in args.seq_lens.split(",") if value.strip()]
    production_equivalent = TAIL and args.token_aug == 0
    if not args.execute:
        print("PLAN ONLY — no GPU work. Re-run with --execute when authorized.")
        print(f"shapes: {shapes}, heads={HEADS}, dim={DIM}, topk_ratio={TOPK_RATIO}, tail={TAIL}, token_aug={args.token_aug}")
        print(f"production_equivalent={production_equivalent} (production uses tail=True, token_aug=0; sink_blocks=None here)")
        print("A: BF16 Q/K/V -> FP16 cast -> sol_attn -> BF16 cast-back (current path)")
        print("B: native BF16 Q/K/V -> sol_attn (BF16)")
        print(f"warmup={args.warmup}, iters={args.iters}, free floor={args.min_free_gb} GB, RAM floor={args.min_ram_mb:.0f} MB, GTT cap={args.max_gtt_pct:.0f}%")
        return 0
    if not torch.cuda.is_available():
        print("NO CUDA/ROCm device")
        return 2
    if not production_equivalent:
        print("NOTE: token_aug != 0 is a separate experiment, not production-equivalent.")
    failures = 0
    for seq in shapes:
        reason = resource_guard(args.min_free_gb, args.min_ram_mb, args.max_gtt_pct)
        print(f"\n== S={seq} ==")
        if reason:
            print(f"SKIP: {reason}")
            continue
        try:
            torch.manual_seed(1234 + seq)
            q = torch.randn(1, seq, HEADS, DIM, device="cuda", dtype=torch.bfloat16)
            k = torch.randn_like(q)
            v = torch.randn_like(q)
            for _ in range(args.warmup):
                run_variant("forced_fp16", q, k, v, args.token_aug, collect_sample=False)
                run_variant("native_bf16", q, k, v, args.token_aug, collect_sample=False)
            fp16_rows, bf16_rows = [], []
            fp16_sample = bf16_sample = None
            for rep in range(args.iters):
                order = ("forced_fp16", "native_bf16") if rep % 2 == 0 else ("native_bf16", "forced_fp16")
                for label in order:
                    row = run_variant(label, q, k, v, args.token_aug, collect_sample=True)
                    sample = row.pop("sample")
                    if label == "forced_fp16":
                        fp16_rows.append(row); fp16_sample = sample
                    else:
                        bf16_rows.append(row); bf16_sample = sample
            for label, rows in (("forced_fp16", fp16_rows), ("native_bf16", bf16_rows)):
                print(label, {
                    "conv_ms": summarize(rows, "conv_ms"), "kernel_ms": summarize(rows, "kernel_ms"),
                    "out_ms": summarize(rows, "out_ms"), "total_ms": summarize(rows, "total_ms"),
                    "peak_alloc_gb": summarize(rows, "peak_alloc_gb"), "peak_reserved_gb": summarize(rows, "peak_reserved_gb"),
                    "incremental_alloc_gb": summarize(rows, "incremental_alloc_gb"),
                    "nan": sum(row["nan"] for row in rows), "inf": sum(row["inf"] for row in rows),
                    "baseline_alloc_gb": rows[0]["baseline_alloc_gb"],
                })
            print("fp16_vs_bf16", compare_samples(fp16_sample, bf16_sample))
            if args.dense_check and seq <= args.dense_seq:
                free, _ = torch.cuda.mem_get_info()
                if free < 8 * 2 ** 30:
                    print(f"dense check skipped at S={seq}: free {human_gb(free)} < 8 GB")
                else:
                    torch.cuda.synchronize()
                    dense = dense_reference(q, k, v)
                    dense_sample = sample_output(dense)
                    print("dense_vs_bf16", compare_samples(dense_sample, bf16_sample))
                    print("dense_vs_fp16", compare_samples(dense_sample, fp16_sample))
                    del dense, dense_sample
                    torch.cuda.empty_cache()
            del q, k, v, fp16_sample, bf16_sample
            torch.cuda.empty_cache()
        except Exception as error:  # noqa: BLE001 - a fatal HIP error must stop the benchmark
            failures += 1
            print(f"ERROR at S={seq}: {type(error).__name__}: {error}")
            print("STOP: no further shapes will be attempted.")
            break
    return 2 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
