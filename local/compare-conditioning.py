#!/usr/bin/env python3
"""Compare two persisted conditioning dumps (tensor + metadata contract).

    python3 local/compare-conditioning.py out/bench/arms/cond-A.pt out/bench/arms/cond-prefill.pt

Reports global and per-token statistics, finiteness, shape and metadata differences, and a
token-0 check. Cosine similarity is not a quality claim; it is a distance measure.
"""
from __future__ import annotations

import argparse
import json
import math

import torch


def load(path):
    data = torch.load(path, map_location="cpu", weights_only=False)
    return data["tensors"], data["meta"]


def describe_meta(meta):
    out = []
    for entry in meta:
        summary = {}
        for key, value in entry.items():
            if isinstance(value, (str, int, float, bool)) or value is None:
                summary[key] = value
            elif isinstance(value, (list, tuple)):
                summary[key] = f"list[{len(value)}]"
            elif isinstance(value, dict):
                summary[key] = f"dict{sorted(value)[:6]}"
            else:
                summary[key] = type(value).__name__
        out.append(summary)
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("reference")
    parser.add_argument("candidate")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    ref_t, ref_m = load(args.reference)
    can_t, can_m = load(args.candidate)

    report = {"reference": args.reference, "candidate": args.candidate,
              "entries": len(ref_t), "shapeMatch": [tuple(a.shape) == tuple(b.shape)
                                                    for a, b in zip(ref_t, can_t)]}
    if not all(report["shapeMatch"]) or len(ref_t) != len(can_t):
        report["error"] = "tensor shapes differ"
        print(json.dumps(report, indent=1))
        return 1

    stats = []
    for index, (a, b) in enumerate(zip(ref_t, can_t)):
        a64 = a.detach().to(torch.float64)
        b64 = b.detach().to(torch.float64)
        flat_a, flat_b = a64.reshape(-1), b64.reshape(-1)
        diff = flat_b - flat_a
        cosine = float((flat_a @ flat_b) / (flat_a.norm() * flat_b.norm()))
        rel_l2 = float(diff.norm() / flat_a.norm()) if float(flat_a.norm()) else None
        tokens = None
        if a64.ndim >= 2:
            per_token = torch.nn.functional.cosine_similarity(
                b64.reshape(-1, a64.shape[-1]), a64.reshape(-1, a64.shape[-1]), dim=-1)
            tokens = {
                "count": int(per_token.numel()),
                "min": float(per_token.min()),
                "p1": float(per_token.kthvalue(max(1, int(0.01 * per_token.numel()))).values),
                "median": float(per_token.median()),
                "mean": float(per_token.mean()),
                "max": float(per_token.max()),
                "below_0.999": int((per_token < 0.999).sum()),
            }
        stats.append({
            "index": index,
            "shape": list(a.shape),
            "dtype": [str(a.dtype), str(b.dtype)],
            "finite": [bool(torch.isfinite(a64).all()), bool(torch.isfinite(b64).all())],
            "cosine": cosine,
            "relativeL2": rel_l2,
            "maxAbs": float(diff.abs().max()),
            "meanAbs": float(diff.abs().mean()),
            "reference_mean_abs": float(flat_a.abs().mean()),
            "tokens": tokens,
            "token0": {"cosine": float(torch.nn.functional.cosine_similarity(
                b64.reshape(-1, a64.shape[-1])[0], a64.reshape(-1, a64.shape[-1])[0], dim=-1)),
                "maxAbs": float((b64.reshape(-1, a64.shape[-1])[0]
                                 - a64.reshape(-1, a64.shape[-1])[0]).abs().max())},
        })
    report["stats"] = stats
    report["metadata"] = {"reference": describe_meta(ref_m), "candidate": describe_meta(can_m),
                          "equal": describe_meta(ref_m) == describe_meta(can_m)}
    print(json.dumps(report, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
