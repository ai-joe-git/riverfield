# Test A — isolated low-resolution conditioning

Run 2026-12-12 19:48:15 UTC. Authorized scope: the low-resolution conditioning
only. No DiT, no sampler, no upscaler, no decode. No retries.

## Configuration

| | |
|---|---|
| job | `da22e66b-8449-478a-9b08-eaf3869f238f` |
| request | `forensics/it006/te-baseline/request-lowres.json` |
| node | native `MiniMaxH3ReferenceToVideo`, `ref_image_size=match` |
| canvas / length | 640×352, 209 frames |
| references | the four original W3 PNGs, SHA-256 verified before upload |
| text encoder | `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2` + PLATO key, unchanged |
| worker env | `RIVERFIELD_H3_COND_SYNC=0`, `RIVERFIELD_TE_LORA_CACHE=0`, cond diag on |
| SLA 1.0.1 / CodecOPSD / VLM-budget node | not installed, not used |
| terminal | `PreviewAny` on the conditioning (`SaveLatent` cannot serialise the AV `NestedTensor`, and nothing may decode it) |

## Result

**success**, `completed: true`, wall **115.1 s** (history), **116.3 s** (runner).

| Stage | Value |
|---|---|
| Qwen35TE load | 17 069.40 MB, full load |
| H3 video VAE load | 2 024.25 MB |
| ref VAE 1 | 1 573.1 ms (includes warm-up) |
| ref VAE 2 | 837.3 ms |
| ref VAE 3 | 594.4 ms |
| ref VAE 4 | 860.9 ms |
| tokenize | 10.5 ms (warm; 1 039.7 ms on the cold first attempt) |
| **text/vision encode (enqueue)** | **102 986.0 ms** |
| peak allocation during conditioning | 23 403.3 MB |
| latents | 30×30 ×3, 22×40 |

Token budget: resized 480×480 ×3 and 640×352, i.e. 225 + 225 + 220 + 225 = **895
merged visual tokens**; prompt 716 + template 36 − 4 placeholders + 895 = **1 643
sequence tokens**. The log prints the four resized sizes and the four latents,
which match the prediction exactly; it does not print the token count itself, so
the sequence is derived from those sizes with the real Qwen BPE for the text part.

## Resources and responsiveness

| | |
|---|---|
| min free RAM | 85 254 MB |
| max GTT | 25 748 MB |
| max worker RSS | 17 392 MB |
| samples | 58 over 116 s, no gap (monitor alive throughout) |
| kernel log | no `amdgpu`, `ring`, `MES`, `GPU reset`, `svm_range`, OOM between 19:45 and 19:52 |
| desktop | gnome-shell up for 4 h 39 m across the run; load average 10.7 at the end, consistent with launch-bound CPU work, not a stall |
| lease | held for the run, released only after the prompt was verified terminal |

No pressure stop, no timeout, no cancellation. Stop conditions were never met.

## Backend dispatch

The fused HIP path was used, determined from the checkpoint and the loader rather
than inferred from timing: `comfy_quant` says `asym_w4a8_int8` with
`convrot_groupsize=256`; there are no `weight_correction` tensors, so the
dequantise-to-dense branch cannot be taken; `_convrot_supported(..., 256, ...,
int8_global_spill=True)` returns True; and `m = 1643` exceeds the GEMV row limit, so
the call lands in `_w4a8_int8_linear_chunked` → `w4a8_int8_gemm_chunked`.

No per-invocation logging was enabled and no kernel selection was changed. The
`hip` backend's CPU-side validator rejects CPU tensors on the device constraint, so
it cannot be used to prove runtime selection without allocating on the GPU; the
evidence above is structural.

## What this does not tell us

The 103 s for 1 643 tokens is ≈ 0.78 TFLOP/s against ≈ 80 TFLOPs of projections,
roughly 25× below what this machine reaches on the DiT's INT8 kernel. The fused
path is not a fallback; the gap is inside the kernel/its tiling or elsewhere in the
forward, and only the profiler run (step D) can attribute it.

## Annex — the first attempt

A first submission (`be51660d-…`, 19:45:38) completed the conditioning and then
failed in `SaveLatent` with `'NestedTensor' object has no attribute 'contiguous'`.
Its [cond] lines are real and consistent: encode 103 902.3 ms, tokenize 1 039.7 ms
(cold), refs 2 927.8 / 864.8 / 615.5 / 866.6 ms, latents 30×30 and 22×40. The job
was terminal in history, so the lease was released by
`local/diagnostic-lease.py reconcile` after verification, not by assuming the
interrupt worked. The graph terminal was then changed to `PreviewAny` and the job
re-run once; this is a harness fix, not a retry of a failed measurement.
