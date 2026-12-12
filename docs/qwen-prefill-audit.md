# Qwen multimodal prefill: what the source says about the 0.78 TFLOP/s

Continued audit, 2026-12-12. Source and arithmetic only. No GPU run.

## 1. Where the time is, by construction

The high-resolution conditioning encodes 8 863 tokens through a 64-layer hybrid
language model (48 gated-delta-net, 16 full attention, 24.3 B dense-equivalent
params) plus a 27-block vision tower over 32 460 pre-merge tokens.

| Term | Estimated FLOPs | Share |
|---|---:|---:|
| language-model projections (24.3 B × 2 × 8 863) | 431 TFLOPs | 82 % |
| 16 full-attention layers at S = 8 863 | 62 TFLOPs | 12 % |
| vision tower (0.46 B × 2 × 32 460) | 30 TFLOPs | 6 % |
| gated-delta-net chunk arithmetic | ~31 GFLOPs | 0.006 % |

Measured ≈ 700 s for the high-resolution stage (722 s window minus ~21 s of
reference VAE) gives **≈ 0.75 TFLOP/s**. The same model at low resolution
(1 643 tokens, ≈85 TFLOPs) gives ≈ 0.78 TFLOP/s in 109 s. The rate is constant, so
the scaling is not the mystery; the rate is.

## 2. The delta-rule loop is not the 700 s

`torch_chunk_gated_delta_rule` (`comfy/text_encoders/qwen35.py:283`) is the prefill
path for all 48 linear layers (`Qwen35TransformerBlock.forward`, `layer_type ==
"linear_attention"`, `past_key_value is None`). It:

- upcasts `q`, `k`, `v`, `beta`, `g` to **float32** and normalises `q`/`k`;
- runs a 63-iteration triangular inverse over the 64-step chunk;
- then `ceil(S/64)` iterations, each with ~7 small GEMMs on 64-row tiles and ~6
  elementwise ops.

At S = 8 863 that is 139 × 48 = **6 672 iterations** (~67 000 dispatches), at
S = 1 643 it is 1 248 (~12 500). The arithmetic is ~31 GFLOPs, 0.006 % of the work.
At 10–50 µs per dispatch the loop costs **seconds**, not minutes. It is a shaping
problem — 64-row tiles on a 20-CU part — and it should be fixed eventually, because
it also explains why the model cannot reach its achievable rate, but it cannot be
the dominant term.

`comfy_kitchen` 0.2.42 exposes **no chunked prefill kernel**: `gated_delta` offers
`gated_delta_decode_fused`, `gated_delta_decode_deferred`, `deltanet_conv_step`,
`deltanet_conv_step_deferred`. There is nothing to switch to without writing a
kernel, which is not on the table before a profile.

## 3. The W4A8 GEMM does reach the fused kernel

This is worth recording because it rules out an obvious explanation
(dequantise-to-dense). The chain:

1. The CLIP is loaded with `mixed_precision_ops(quant_config, compute_dtype)`
   (`comfy/sd.py:1071`), so its linears are `MixedPrecisionOps.Linear`.
2. `QUANT_ALGOS["asym_w4a8_int8"]` has `quantize_input: False`
   (`comfy/quant_ops.py:252`), so `MixedPrecisionOp.forward` takes the
   `weight_only_quant` branch and calls
   `forward_comfy_cast_weights(..., weight_only_quant=True)`.
3. That branch does `weight = weight.to(dtype=input.dtype)`. On a
   `QuantizedTensor`, `aten::to.dtype` is handled by `_handle_to`
   (`comfy_kitchen/tensor/base.py:459`), which **keeps the quantised storage** and
   only updates `orig_dtype` — it does not dequantise.
4. `F.linear(input, weight)` is then dispatched by layout:
   `aten::linear.default` → `_handle_w4a8int8_linear` →
   `w4a8_int8_linear` or `w4a8_packed_linear`
   (`comfy_kitchen/tensor/w4a8_int8.py:482`).
5. Backend priority on this install is `["hip", "cuda", "triton", "eager"]`
   (`comfy_kitchen/__init__.py:60`), and the startup log lists `hip` as available
   with both `w4a8_int8_linear` and `w4a8_packed_linear`.

So the intended fused kernel is in the path. What is not established is whether
**every call** stays on `hip`: `registry.get_implementation` validates constraints
per call and silently falls through to `eager` when a check fails, and `eager`
dequantises. That fallback is the first thing the profiler run must rule in or out,
because it would explain a 30× gap in one stroke.

## 4. Hypotheses to discriminate, cheapest first

| # | Hypothesis | How to tell |
|---|---|---|
| 1 | per-call constraint failure drops to `eager` (dequantise + dense) | log `comfy_kitchen.registry` at DEBUG during one encode, or record the selected backend per shape |
| 2 | `hip` kernel is tuned for small M (decode) and degrades at M = 8 863 | time the same operator at M = 1, 128, 1 024, 8 863 |
| 3 | codebook / correction path adds a second pass per call | compare `w4a8_packed_linear` vs the unpacked path on one layer |
| 4 | fp16 activations take a slower kernel than bf16 | the CLIP loads as fp16 (`dtype: torch.float16` in the log); test both dtypes on the same shape |
| 5 | 48 delta-net layers serialise the layer loop | already bounded in §2; the profile decides the residual |

None of these is testable by reading. Step D in the validation plan exists for this
and nothing else.

## 5. What the RiverFlash laboratory already established

- The DiT's INT8 convrot GEMM reaches 21–26 TOPS on this part
  (`gemm_wmma_kernel<MmaInt8, EpiRowwise, …>`), and a purpose-built H3 GEMM gained
  only ~3 % end-to-end — the DiT GEMM is not a soft spot.
- The lab never profiled the **text encoder**. Its GEMM work (`h3gemm_shim`,
  `validate_h3_gemm.py`) targets the DiT.
- The preserved INT8 trace attributes 18.6 % to `hipDeviceSynchronize`, but that is
  one final profiler-boundary call covering work that is also counted as kernels
  (see `docs/visual-token-audit.md` §9); the other 474 calls total 0.28 ms. There is
  no hidden sync tax to reclaim.

## 6. Conclusion

Two independent facts must not be merged:

1. the conditioning is **6× more work** at high resolution than at low, which the
   token audit explains;
2. the work runs at **~0.75 TFLOP/s**, ~30× below what this machine reaches on a
   different quantised kernel, which nothing in the source explains.

Reducing the token budget (the VLM-decoupling experiment) reduces (1). It does not
touch (2), and it must not be used as evidence about (2).

## 7. Update 2026-12-12 — the branch is now determined, and it is the fused one

Test A gave the first runtime measurement of this graph: **102 986 ms** for the
text encode at S = 1 643 (enqueue-only), 116.3 s of completed wall time, no kernel
error. That is 62.7 ms per token, i.e. ≈ 0.78 TFLOP/s against the 80 TFLOPs the
layer projections need.

The dispatch can now be resolved from the checkpoint itself, not inferred:

- `comfy_quant` on every quantised layer reads
  `{"format": "asym_w4a8_int8", "group_size": 16, "convrot_groupsize": 256}`.
- The file contains **no `weight_correction` tensors** (0 of 3 172), and
  `comfy/ops.py` never populates `correction`, so the `correction is not None`
  branch (dequantise the whole weight + dense `F.linear`) is **not** taken.
- `_convrot_supported(k, 256, device, fp16, int8_global_spill=True)` returns True
  immediately for `group_size == 256`, so the `not convrot_ok` branch (dequantise
  int4→int8 + eager int8) is **not** taken either.
- `m = 1643` is above `_W4A8_GEMV_MAX_ROWS`, so the decode GEMV declines and the
  call lands in `_w4a8_int8_linear_chunked`, allocation of an int8 workspace and
  `w4a8_int8_gemm_chunked`.

So the runtime uses the fused HIP path: rotate+quantise the activation once, then
decode the int4 weight by column chunk into LDS and run the WMMA INT8 GEMM. There
is no dequantise-to-dense and no eager fallback to blame.

That sharpens the open question rather than answering it. At the DiT's measured
21–26 TOPS the projections should take ≈ 4 s, not 103. The remaining candidates
are inside the kernel or its tiling for M = 1 643 with N up to 17 408 and K = 5 120
(chunk width, occupancy on 20 CUs, activation rotate/quantise pass), plus the 48
gated-delta-net layers whose dispatch count is large but whose arithmetic is
negligible. Only a kernel-level profile separates them; that is step D, and it is
not part of the baseline measurement.
## 8. Update 2026-12-12 — DeltaNet measured and rejected

`docs/te-deltanet-benchmark-results.md` measures the installed
`torch_chunk_gated_delta_rule` on the real shapes: one layer at S=1 643 takes 41 ms
(26 ms triangular inverse + 14 ms recurrent loop), so 48 layers are **≈ 2.0 s**, 1.9 %
of the 103 s encode. The section above estimated "seconds" from launch counts; the
measurement agrees with that bound and rules the layer out as the dominant term. The
W4A8 projections are ≈ 3.1 s by extrapolation. About 98 s of the encode remains
unaccounted and must be measured, not inferred.
