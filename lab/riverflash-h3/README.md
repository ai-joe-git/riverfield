# RiverFlash H3 laboratory — preserved snapshot

Source: `/home/zardoz/riverflash-h3-lab` (untracked, 6.7 GB, last written 2026-11-30).
Regenerate or verify with `python3 local/preserve-riverflash-lab.py`
(`--check` reports drift). Every file here is hashed in `MANIFEST.json`.

This snapshot exists because that directory was the only copy of several
validated measurements and of the Sol-Attn variant that the published package
later dropped.

## Index

| Path | Contents |
|---|---|
| `FINDINGS.md` | full investigation: baselines, variant matrix, SLA drift, dominant bottlenecks |
| `FINAL-REPORT.md` | corrected canonical benchmark, kernel trace split, rejected optimizations |
| `scripts/` | graph builders, `bench_attention.py`, `compare_videos.py`, `run_workflow.py`, lab launcher |
| `nodes/riverfield-sla-attention/` | **the validated Sol-Attn variant**: native BF16, `tail=True`, `token_aug=256` |
| `nodes/riverflash-lab-nodes/` | TAEH3 decoder and the H3 GEMM shim |
| `research/` | the lab's own GEMM validation and shim sources |
| `logs/` | the lab ComfyUI log (port 8195) |
| `workflows/` | executed graphs; the large ones are stored as graph-only (see below) |
| `measurements/` | per-run result JSONs |
| `measurements/traces/` | kernel summaries reduced from the rocprof traces |
| `results/` | visual contact sheets and audio comparisons (the acceptance evidence) |
| `MANIFEST.json` | SHA-256 of every preserved file, plus what was left behind |

## Environment the measurements were taken in

```text
ComfyUI 0.46.0 · .venv-r101 · Python 3.13.14
torch 2.14.0+rocm10.1.0 · comfy-kitchen 0.2.42
HSA_USE_SVM=0  HSA_ENABLE_SDMA=0
PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
--dont-upcast-attention --cache-none --disable-dynamic-vram --disable-pinned-memory
```

Lab server on port 8195, isolated base directory, models symlinked read-only.
The stable server on 8189 was never modified.

## What was deliberately not copied

Recorded by size and SHA-256 in `MANIFEST.json`:

- the 14 canonical workflow JSONs of ~404 MB each — they embed the five reference
  images as base64. `workflows/` keeps the executable `graph`, the `refNames` and
  the source digest instead, which is what a rerun needs;
- the full rocprof traces (39–150 MB each). `measurements/traces/` keeps the
  kernel-time distribution, which is what the reports cite;
- rendered MP4s, `comfy-base/output/`, `resuts.zip` and the vendored third-party
  source trees under `research/` (recorded by commit instead):
  `h3-hip.c` `a0e6ff3b`, `strix-halo-engine-lab` `f8fbe109`, `gufo` `f79f98a0`,
  `rdna35-attention` `1314839f`.

## A result worth keeping in view

The INT8 0.4 MP trace (`measurements/traces/sample-599106-0.summary.json`)
attributes **47.5 s of 268 s (18.6 %)** to 475 `hipDeviceSynchronize` calls.
Any diagnostic that synchronizes per node or per operation therefore changes the
measurement it is trying to take — the reason `RIVERFIELD_H3_COND_SYNC=0` and the
enqueue-only timing mode exist.
