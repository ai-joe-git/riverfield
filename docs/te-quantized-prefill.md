# The two gates that keep a quantised text encoder on the dense path

RiverField, 2026-12-12. Consolidated from the measured investigation; production patches in
`patches/production/`, installer `local/patch-te-quantized-prefill.py`, inert until opted in.

## 1. What ComfyUI does, and why

A quantised checkpoint loads as `QuantizedTensor` weights with a layout
(`AsymW4A8Int8Layout` for this Qwen3.5 27B H3 encoder). Two independent gates then decide
whether the matmul runs the W4A8 kernel or a dense GEMM on a dequantised weight.

**Gate 1, build time.** `SDClipModel.__init__` calls

```python
operations = comfy.ops.mixed_precision_ops(quant_config, dtype, full_precision_mm=True)
```

`full_precision_mm=True` makes `MixedPrecisionOp.forward` dequantise the weight before
`F.linear`. It exists so a text encoder is numerically faithful by default; only
`CLIP.generate` lifts it, through `use_quantized_matmul`, and the comment on
`CombinedLinear._full_precision_mm` states the contract: *"a text encoder lifts it for
generate and restores it for encode"*. Encode is dense by design.

**Gate 2, run time.** `CLIP.__init__` calls `patcher.set_model_compute_dtype(torch.float32)`,
which sets `ModelPatcher.force_cast_weights = True`; `ModelPatcher.load()` then stamps
`m.comfy_force_cast_weights = True` on every module that owns a weight. With that flag,
`_use_quantized` is false, so the module never quantises its input and takes the
`weight_only_quant` branch — where `cast_bias_weight` compares the weight's compute dtype
(bf16) with the activation dtype (fp32), takes the mismatch path and calls
`weight.dequantize()`. The layout's `aten::linear` handler is never reached.

Both gates must be open. Opening only the first (measured at 2f5a629) changes the branch but
not the cost: 103.45 s of encode, because the cast still dequantises.

## 2. How RiverField resolves them

`patches/production/te-quantized-prefill.patch` (`comfy/sd1_clip.py`):

- `RIVERFIELD_TE_QUANTIZED_MM=1` → `full_precision_mm=False`, only for a `Qwen35_` model class
  whose `model_type` is `qwen35_27b`. Every other size, encoder and non-quantised CLIP keeps
  `True`.
- `RIVERFIELD_TE_W4A8_PREFILL=1` → `_rf_te_apply_prefill_policy()` runs at the top of every
  `encode_token_weights`: it verifies the language stack by shape (64 layers, 5120 hidden,
  17 408 intermediate), then clears `comfy_force_cast_weights` on `asym_w4a8_int8` modules
  that have a resolved layout, no weight/bias patch functions and an already-active
  quantized policy. The vision tower (`transformer.visual`) is never visited.

Why per-encode rather than once: the flag is stamped by `ModelPatcher.load()`, which runs
before each encode and again on reload, clone or patcher reapplication. Applying it once
would silently fall back to dense after the first lifecycle event. There is no process-global
state, so a disabled policy or a foreign encoder consumes nothing.

`patches/production/te-selective-donor.patch`
(`custom_nodes/comfyui-h3-text-encoders/nodes.py`):

- `RIVERFIELD_TE_SELECTIVE_DONOR=1` asks the encoder for only the donor states the PLATO key
  names (`[0, -2, -10, -20, -32]` against the 65-entry stack), concatenates them once in
  metadata order, and hands the same 3-D tensor to `apply_platos_key` and to the vision
  projection. Invalid indices raise, duplicates keep their metadata order, the stack size
  comes from the model, not a constant. Without the flag the wrapper keeps `layer_spec="all"`
  and the original 4-D gather.

Nothing else changes: fp32 residuals, the fp32 conditioning output, intentional fp32
accumulation inside Gated DeltaNet, PLATO projections, the token-0 sink, forced segmentation,
weight/bias patch functions, device placement, and every other text encoder.

## 3. Opt-in, fallback, lifecycle

| setting | effect |
|---|---|
| none (default) | byte-for-byte upstream behaviour |
| `RIVERFIELD_TE_QUANTIZED_MM=1` alone | quantised dispatch for the H3 encoder where the cast permits |
| `..._QUANTIZED_MM=1` + `..._W4A8_PREFILL=1` | native W4A8 prefill (validated: 3.5× encode) |
| `..._SELECTIVE_DONOR=1` | donor extraction, independent of the two gates |

Rollback: `local/patch-te-quantized-prefill.py --revert` restores the `.orig-riverfield-te`
backups; `--check` verifies applicability without writing. `restore-comfy.sh` re-applies the
patch after an update, and `runtime/gfx1151-baseline.json` fails the baseline check if the
marker disappears.

Measured, both gates open: low-res encode 103.452 → 29.257 s, layer sum 89.101 → 13.225 s;
high-res conditioning 272.7 s wall, 237.4 s encode, 8 852 tokens; backend
`comfy_kitchen.backends.hip.w4a8_int8_linear` on HIP 7.16.26385. Conditioning against the
dense baseline: cosine 0.9999919, relative L2 4.03e-3; against the W4A8-only run, adding
selective extraction is bitwise identical. Evidence:
`docs/te-prefill-results.md`, `docs/te-highres-validation.md`,
`forensics/it006/bench/20261212-prefill/`, `…-combined-lowres/`, `…-highres/`.

## 4. Reuse in RiverFlash H3

The two gates are properties of ComfyUI's text-encoder path, not of this checkpoint. For
RiverFlash H3, the same patch shape applies with two substitutions:

1. the identity check — swap the `Qwen35_`/`qwen35_27b` class test and the 64/5120/17408 shape
   tuple for the RiverFlash encoder's own class and dimensions, keeping the check structural
   rather than name-based;
2. the layout filter — keep `asym_w4a8_int8` only if the checkpoint uses it; otherwise use the
   layout the RiverFlash weights actually carry and verify `QUANT_ALGOS[format]["quantize_input"]`
   to know which branch the forward will take (`False` selects the weight-only path, which is
   the one that leaves the weight quantised).

Do not generalise the switch itself. A global `full_precision_mm=False` would change LTX,
Gemma and standalone Qwen encoders, and clearing `comfy_force_cast_weights` on modules that
carry LoRA or bias patch functions would break their cast contract.
