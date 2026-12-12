# Native W4A8 prefill: both gates open, and the encoder is 3.5× faster

One authorized low-resolution conditioning request, 2026-12-12. Production restored
afterwards. Everything below is measured on that one run unless it says *derived*.

## 1. Lifecycle correction

`patches/te-prefill-w4a8.patch` was rewritten before the run:

- no process-global state. The policy reads the file/env on each call, walks the encoder it
  was handed, and returns; nothing is remembered between calls, so a disabled policy or a
  foreign encoder consumes no guard.
- it is applied on **every** `ClipTokenWeightEncoder.encode_token_weights`, which is after
  `CLIP.load_model()` → `ModelPatcher.load()` stamped `comfy_force_cast_weights` and before
  the transformer forward. That ordering is the one the previous run measured: `<missing>`
  at native load, `true` at the matmul.
- identity is checked structurally, not by name: the language stack must report
  `num_hidden_layers == 64`, `hidden_size == 5120`, `intermediate_size == 17408` (Qwen35 27B).
  A 4B/9B stack is refused with a printed reason.
- only `asym_w4a8_int8` modules with a resolved `layout_type`, **no** weight/bias patch
  functions, and `_full_precision_mm is False` are touched. `_full_precision_mm`,
  `comfy_gemv_optimized`, the vision tower, device placement and every other flag are left
  alone. Modules with patcher functions keep casting, because they need it.
- `local/test-prefill-lifecycle.py`: 9 CPU tests — disabled policy, foreign encoder, other
  quant formats, patched weights, inactive `_full_precision_mm`, idempotence, a simulated
  second `ModelPatcher` application (re-stamp → cleared again), vision tower untouched, two
  independent encoders, and the absence of process-global state.

Patch order: `te-precision-policy.patch` then `te-prefill-w4a8.patch` (the second is a diff
against the first; both dry-run clean in that order).

## 2. What the run measured

| | arm A (2f5a629) | this run |
|---|---:|---:|
| wall, request to completion | 118.2 s | **44.3 s** |
| `encode_ms` (enqueue) | 103 452.4 | **29 257.0** |
| `tokenize_ms` | 1 039.5 | 1 001.4 |
| peak allocation | 23 403 MB | 23 403.1 MB |
| reserved after encode | — | 24 858.0 MB |
| RAM used (before → after) | — | 8 887 → 10 553 MB of 125 766 |
| GTT used (before → after) | — | 0.68 → 1.45 GB |

`te-prefill` at the first encode: **`modules=497, cleared=497, already=0, with_v=0,
skipped_patched_weights=0, skipped_full_precision=0`** — every quantized linear of the
language stack is `asym_w4a8_int8`, none of them uses VBAR residency, none carries a
patcher function, and all 497 had `comfy_force_cast_weights=True` from the patcher.

Per-target records at load (unchanged from the trace): `full_precision_mm=false`,
`weight=QuantizedTensor`, `layout_cls=AsymW4A8Int8Layout`, `quant_format=asym_w4a8_int8`,
`mma_packed=false`, `transposed=false`, `group_size=16`, `convrot_groupsize=256`,
`orig_shape` `[17408,5120]` / `[5120,17408]` / `[12288,5120]`, `can_use_quantized_matmul=true`.

## 3. Native execution is confirmed at the kernel

`patches/te-kernel-probe.patch` (a guarded print in the layout's `aten::linear` handler,
installed for the run and reverted afterwards) fired once:

```json
{"entry": "aten::linear -> AsymW4A8Int8Layout",
 "backend_module": "comfy_kitchen.tensor.w4a8_int8",
 "hip": "7.16.26385", "device": "AMD Radeon 8060S Graphics",
 "rows": 1632, "k": 5120, "input_is_quantized": false,
 "input_dtype": "torch.float32", "weight_dtype": "torch.float32", "mma_packed": false}
```

That handler is only reachable with a live `QuantizedTensor` weight, so the fp32 GEMM is
the native W4A8 kernel, on the eager/portable backend selected on this HIP device.

Why it is the *weight-only* branch: `QUANT_ALGOS["asym_w4a8_int8"]["quantize_input"]` is
`False`, so `_use_quantized` now true gives `weight_only_quant=True` and
`forward_comfy_cast_weights` takes the `else` branch — `CastBiasWeightContext(input=None,
dtype=self.weight.dtype, want_requant=True)`, then `weight.to(dtype=input.dtype)` (which
requantizes metadata, it does not dequantize), then `_forward(input, weight, bias)`. The
float activation is quantized inside the kernel, which is what the probe shows
(`input_is_quantized=false`, `weight_dtype=fp32`).

**Disclosed gap:** the per-target `matmul` records did not fire because I instrumented the
`if not weight_only_quant:` branch only. The record for the targets is therefore the
`te-prefill` line (all 497 cleared, including the four) plus the kernel probe; the exact
per-projection branch name is inferred from the source and the kernel entry, not printed.
Moving the probe into the `else` branch is one line and needs a second authorized run.

## 4. Speed

- encode 103 452 → 29 257 ms, **3.5×**;
- wall 118.2 → 44.3 s, **2.7×** (the request also pays tokenisation and the four reference
  image VAE stages);
- the vision tower is not visited by the policy and its measured 13.9 s from the arm-A
  waterfall stands, so the language model is *derived* at ≈15.3 s against 89.9 s — **5.9×**,
  ≈239 ms per layer against 1 359 ms.
- per-layer and per-vision numbers are **not** measured in this run: the qwen35 timing
  instrumentation was loaded, but its summary dump lives in the companion wrapper patch
  (`te-layer-timing-plato-wrapper.patch`), which was not applied. The derived averages above
  are labelled as such.

## 5. Numerics against the arm-A baseline

Same workload, same prompt, same four references, complete final conditioning
(`[1, 1632, 5120]`, fp32, finite in both):

| metric | A vs this run |
|---|---:|
| cosine | 0.9999919 |
| relative L2 | 4.03e-3 |
| max abs | 3.08 |
| mean abs | 1.71e-2 |
| per-token cosine, min | 0.99522 |
| per-token cosine, 1st percentile | 0.99983 |
| per-token cosine, median | 0.999981 |
| tokens below 0.999 | 2 / 1 632 |
| token-0 cosine / max abs | **1.0 / 0** |
| `attention_mask` | bitwise equal |
| `minimax_token_tags` | equal |
| `pooled_output` | `None` in both |
| metadata structure | equal |

This is the *GEMM-path* difference, not an extraction difference: the earlier extraction
test (arm A vs C) was bitwise identical, so the whole delta comes from running the
quantized kernel instead of the dequantized fp32 GEMM. It is small but real, and it is a
numerical change, not a bit-identical substitution. **No video-quality claim follows from
these numbers**; conditioning similarity is a distance measure, not a quality measure.

## 6. What is still unproven

- per-layer timing and per-projection branch records (see the gap in §3);
- whether the same conditioning is produced on a second identical request (nondeterminism
  of the quantized kernel was not measured);
- quality: only an H3 output comparison can speak to that, and none is prepared here.

## 7. State

Probe, kernel probe, timing, precision policy, prefill policy and the donor dump hook are
all reverted; `comfy/ops.py`, `comfy/model_prefetch.py`, `comfy/sd1_clip.py`,
`comfy/text_encoders/qwen35.py`, `nodes.py` and the site-packages
`comfy_kitchen/tensor/w4a8_int8.py` are back to their pre-run bytes; no policy file; the
worker runs in the normal configuration. Raw evidence:
`forensics/it006/bench/20261212-prefill/` (7 probe records, kernel probe, policy line,
timing line, run verdict, comparison JSON, resources).
