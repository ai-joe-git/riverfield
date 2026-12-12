#!/usr/bin/env python3
"""Measure exact H3 attention layouts and Sol-Attn variants on gfx1151.

Run with the ComfyUI venv and no other GPU job:
  .venv-r101/bin/python -B scripts/bench_attention.py --tokens 4861 5077 9170
"""
from __future__ import annotations
import argparse, json, statistics, sys, time
from pathlib import Path
import torch
import torch.nn.functional as F

sys.path.insert(0, "/home/zardoz/riverflash-h3-lab/research/rdna35-attention")
from rdna35_block_attention.minimax_h3_gfx1151_attention import pack_minimax_h3_qkv
import comfy_kitchen

def median_ms(fn, warmup=3, iters=10):
    for _ in range(warmup): fn()
    torch.cuda.synchronize()
    vals = []
    for _ in range(iters):
        s = torch.cuda.Event(enable_timing=True); e = torch.cuda.Event(enable_timing=True)
        s.record(); fn(); e.record(); e.synchronize()
        vals.append(s.elapsed_time(e))
    return float(statistics.median(vals))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tokens", type=int, nargs="+", default=[4861, 5077, 9170])
    ap.add_argument("--iters", type=int, default=10)
    ap.add_argument("--out", default="/home/zardoz/riverflash-h3-lab/results/attention-microbench.json")
    args = ap.parse_args()
    if not torch.cuda.is_available() or torch.version.hip is None:
        raise SystemExit("ROCm GPU required")
    props = torch.cuda.get_device_properties(0)
    print("device", props.name, getattr(props, "gcnArchName", ""), "torch", torch.__version__, "hip", torch.version.hip)
    rows = []
    for T in args.tokens:
        torch.manual_seed(T)
        # Same layout H3 creates: fused QKV split then permute to B,H,T,D views.
        qkv = torch.randn(1, T, 3, 56, 128, device="cuda", dtype=torch.bfloat16)
        q = qkv[:, :, 0].permute(0, 2, 1, 3)
        k = qkv[:, :, 1].permute(0, 2, 1, 3)
        v = qkv[:, :, 2].clone().permute(0, 2, 1, 3)
        # Views passed to the SLA override are B,T,H,D.
        qt, kt, vt = (x.transpose(1, 2) for x in (q, k, v))
        def dense():
            return F.scaled_dot_product_attention(q, k, v).transpose(1, 2).contiguous()
        def packed():
            pq, pk, pv, _ = pack_minimax_h3_qkv(q, k, v)
            return F.scaled_dot_product_attention(pq, pk, pv).transpose(1, 2).contiguous()
        ref = dense()
        row = {"tokens": T, "dense_ms": median_ms(dense, iters=args.iters),
               "packed_ms": median_ms(packed, iters=args.iters)}
        row["packed_speedup"] = row["dense_ms"] / row["packed_ms"]
        for tail in (True, False):
            for aug in (0, 64, 128, 256):
                for ratio in (0.2, 0.1):
                    # topk_ratio is the kept fraction: 0.2 means 80% sparse.
                    def run(tail=tail, aug=aug, ratio=ratio):
                        return comfy_kitchen.sol_attn(qt, kt, vt, topk_ratio=ratio, tail=tail, token_aug=aug)
                    try:
                        out = run()
                        err = (out.float() - ref.float()).abs()
                        key = f"sol_tail{int(tail)}_aug{aug}_keep{ratio}"
                        row[key + "_ms"] = median_ms(run, iters=args.iters)
                        row[key + "_maxerr"] = float(err.max())
                        row[key + "_cos"] = float(F.cosine_similarity(out.float().flatten(), ref.float().flatten(), dim=0))
                    except Exception as exc:
                        row[f"sol_tail{int(tail)}_aug{aug}_keep{ratio}_error"] = repr(exc)
        rows.append(row)
        print(json.dumps({k: (round(v, 6) if isinstance(v, float) else v) for k, v in row.items() if k.endswith("_ms") or k in ("tokens",)}))
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(rows, indent=2))
    print("wrote", args.out)

if __name__ == "__main__":
    main()
