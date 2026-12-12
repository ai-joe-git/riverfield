# Combined W4A8 + selective extraction, validated at low and native resolution

Two authorized conditioning requests, 2026-12-12: one combined low-resolution validation, then
one native high-resolution conditioning. Both completed; production restored afterwards.

## 1. Diagnostics corrected first

- `patches/te-dispatch-probe.patch` now records the branch that actually runs. The previous
  build instrumented only `if not weight_only_quant:`; for `asym_w4a8_int8`
  `QUANT_ALGOS[...]["quantize_input"]` is `False`, so the encoder takes the **weight-only**
  branch and produced no per-target record. That branch is instrumented now, and the
  non-quantized branch keeps its own record (`quantized_weight` / `dense_weight`).
- `patches/te-kernel-probe.patch` moved from the layout handler to
  `comfy_kitchen.tensor.w4a8_int8.w4a8_int8_linear`, right after
  `registry.get_implementation(...)`. It records the **registry-selected** implementation, the
  operation name, the backend registry state, HIP version, device, rows, K and `mma_packed` —
  not a Python module name guessed from the layout.
- Layer timing is the validated qwen35 instrumentation plus the wrapper summary
  (`patches/te-layer-timing-qwen35.patch` + the wrapper half). The two node patches (donor
  extraction with the dump, and the wrapper timing) conflict textually, so
  `patches/te-cond-validation-instrumentation.patch` is the merged, compile-checked form used
  for these runs: selective donor extraction (opt-in), the post-`_ensure_h3_meta` dump, and the
  `[RiverField][cond-timing]` summary line.
- Bounds: probe records are capped per (target, event); the kernel probe is once per process;
  timing keeps at most 4 096 records and prints one JSON line. No profiler.

## 2. Combined low-resolution validation

Policy: `{"quantized_mm": true, "prefill_w4a8": true, "selective_donor": true, "cond_dump":
"out/bench/arms/cond-combined-lowres.pt"}`. Request: `request-lowres.json`, 640×352, 209
frames, `ref_image_size=match`, four SHA-verified references.

| | value |
|---|---:|
| wall | 44.5 s |
| encode event | 27 963.8 ms |
| language model (64 layers) | 13 225.3 ms |
| vision (4 calls) | in the encode event |
| peak allocation | 24 152.9 MB (reserved 25 802.0) |
| `te-prefill` | `modules=497 cleared=497` |

Dispatch, at the four named projections:

| target | branch | force-cast | `_full_precision_mm` | weight |
|---|---|---|---|---|
| layer0.gate_proj | `weight_only_quantized` | false | false | QuantizedTensor, fp32 wrapper |
| layer0.up_proj | `weight_only_quantized` | false | false | QuantizedTensor |
| layer0.down_proj | `weight_only_quantized` | false | false | QuantizedTensor |
| layer3.q_proj | `weight_only_quantized` | false | false | QuantizedTensor |

Kernel: `selected_backend = comfy_kitchen.backends.hip.w4a8_int8_linear`, operation
`w4a8_int8_linear`, HIP 7.16.26385, `AMD Radeon 8060S Graphics`, rows 1632, K 5120,
`qdata int8`, `mma_packed false`; registry sees `cuda/hip/eager/triton` available and `ascend`
unavailable.

Extraction: the donor gather produced `h_raw [1, 1632, 25600]` — the five concatenated donor
states — and `apply_platos_key` plus the vision projection consumed it (387.7 ms).

**Equivalence with the W4A8-only run** (`cond-prefill.pt`), complete final conditioning:

| metric | value |
|---|---:|
| cosine | **1.0** |
| relative L2 | **0** |
| max abs | **0** |
| mean abs | **0** |
| per-token cosine, min | 1.0 |
| tokens below 0.999 | 0 / 1 632 |
| token-0 | cosine 1.0, max abs 0 |
| metadata contract | equal |

Bitwise identical. Selective extraction preserves the optimized conditioning exactly, with no
measurable nondeterminism on this workload.

## 3. Native high-resolution conditioning

Request: `request.json` — 1280×704, 209 frames, `ref_image_size=max`, original reference
resolution policy, same prompt, same four references, same W4A8 checkpoint and PLATO key, TE
LoRA cache off, no VLM budget reduction, no DiT, no sampler, no upscaler, no decode.

Status success, `terminalConfirmed`, one output. Wall **272.7 s**; CPU total 240 251.6 ms;
encode event **237 399.3 ms**.

| stage | value |
|---|---:|
| reference VAE encodes (1440², 1440², 1920×1088, 1440²) | 6 124.1 / 5 417.0 / 4 956.2 / 5 309.7 ms |
| vision tower, 4 calls | 36 496.7 / 36 626.5 / 36 905.8 / 36 535.0 ms |
| language model, 64 layers | 90 505.0 ms (forward 90 562.4) |
| attention layers (16, indices 3…63) | median 3 149.2 ms |
| DeltaNet layers (48) | median 830.2 ms |
| all layers | min 811.7, median 836.5, max 3 183.2 ms |
| `apply_platos_key` | 1 275.4 ms |
| vision projection + transform | 1 360.7 ms |
| token-0 sink | 96.0 ms |
| `_ensure_h3_meta` | 0.2 ms |
| peak allocated / reserved | 24 152.9 / 25 802.0 MB |
| RAM free min | 82 811 MB (median 93 303) |
| GTT max | 26 667 MB (median 22 334) |
| worker RSS max | 17 072 MB |
| resource cancels | none |

Sequence: **8 852 tokens** = 8 123 visual + 729 text, fp32 conditioning
`[1, 8852, 5120]`, finite; token-0 sink present (norm 16 043.8, 5 118 distinct values);
`attention_mask` shape `[1, 8852]` summing to 8 852; modality tags 8 123 vision / 729 text.
Dump `out/bench/arms/cond-highres.pt`, 181 432 782 bytes, sha256 prefix `eae634ace3cb5d40`.

W4A8 stayed active across the patcher lifecycle: the second `[RiverField][te-prefill]` line in
the same worker again reports `modules=497 cleared=497`. The kernel probe is once-per-process
by design, so its single line belongs to this worker's first quantized call (the low-resolution
request); the high-resolution request re-ran through the same process and the same branch.

## 4. Comparison with the historical high-resolution conditioning

The historical record is **≈722 s** for the high-res text/vision conditioning, from
`docs/it006-runtime-history.md`, taken inside the full graph with the DiT resident
(peak ≈43.3 GB, reserved 44.6 GB) and timed by job wall clock.

Today: **272.7 s**, conditioning only, no DiT, peak 24.15 GB, timed by the diagnostic runner
(wall) plus CUDA events (encode). That is ≈**2.6×** faster — the same order as the low-res
result — but the two numbers are **not** like-for-like:

- different instrumentation: job wall in the historical log versus wall + event timing here;
- different execution: DiT resident and the sampler graph present historically, absent now;
- different memory: 43.3 GB versus 24.15 GB peak;
- sequence length today is 8 852 tokens against the 8 863 predicted in
  `docs/validation-plan-gfx1151.md` — 11 fewer, from reference/tokenizer counting, not measured
  further.

No numerical comparison is offered against the historical high-resolution conditioning: no
high-resolution baseline tensor was ever captured, and one is not claimed here. The tensor
captured today is the only high-resolution artifact in existence.

## 5. Safety

The diagnostic lease, the runner's 2 s sampler and its pressure guard (cancel after 3
consecutive samples below 15 GB free RAM or above 70 GB GTT), the stall watchdog and the
signal-triggered targeted cancel were active. The high-resolution request never came near a
threshold: 82.8 GB free RAM and 26.7 GB GTT at worst. No desktop unresponsiveness was observed;
no cancel, no retry, no fatal HIP error. Partial measurements were not needed.

## 6. State

Everything reverted: `comfy/ops.py`, `comfy/model_prefetch.py`, `comfy/sd1_clip.py`,
`comfy/text_encoders/qwen35.py`, `nodes.py` and the site-packages `w4a8_int8.py` are back to
their pre-run bytes (0 dirty files), no policy file, worker restarted in the normal
configuration, tunnel answering.

Evidence: `forensics/it006/bench/20261212-combined-lowres/` and
`forensics/it006/bench/20261212-highres/` (timing JSON, runtime lines, sample series, run
verdicts, comparison); conditioning artifacts `out/bench/arms/cond-combined-lowres.pt` (33 MB)
and `cond-highres.pt` (181 MB).
