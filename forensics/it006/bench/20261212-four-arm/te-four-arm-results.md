# Four-arm conditioning validation — partial, with a negative result on the precision switch

Run 2026-12-12. Production restored afterwards. Two of the four arms are conclusive; the
precision arm is **not**, and this report states why rather than dressing it up.

## 1. Donor extraction: exact, measured on the conditioning itself

Arm C (selective extraction, original full-precision matmul, fp32) ran on the same
low-res workload as arm A and dumped its complete conditioning tensor.

| A vs C | |
|---|---|
| shape | `[1, 1632, 5120]` both |
| cosine | 1.0 |
| max abs difference | **0** |
| mean abs difference | **0** |
| relative L2 | **0** |

Bitwise identical. The selective path concatenates the requested donor states once, in
metadata order, and both `apply_platos_key` and the vision projection then consume the
same 3-D tensor, so the 4-D `x[:, -10]` indexing is never reached. That is the
correction the audit asked for, and it is verified end to end on the real conditioning,
not only on a synthetic gather.

## 2. The precision arm did not take effect

Arm B was run with the policy reporting
`full_precision_mm=False, layout=asym_w4a8_int8, activations=fp32`, and its encode was
**108.0 s** against A's 105.1 s. No speedup. The flag reached `mixed_precision_ops`, but
the model's linears still dequantise per call.

Why is not established. The block replay reached 125.86 ms with
`mixed_precision_ops(..., full_precision_mm=False)` and 1 245.98 ms with `True`, using
the same int4 weights and the same dispatch attributes, so the difference is not in the
kernel. The remaining candidates, none measured:

- `_load_quantized_module` may re-assert `_full_precision_mm` per layer from
  `_full_precision_mm_config` or from the base class attribute after construction;
- the CLIP may be built through a class whose linears are not the `MixedPrecisionOps`
  produced at `sd1_clip.py:113` (the policy print fired once, but the encoder that runs
  may be a different object);
- `linear_input_act` / `CastBiasWeightContext` may take the dense path independently of
  the flag.

Arm D was therefore not run: with B inactive it would measure extraction only, which C
already provides.

## 3. What was and was not measured

| arm | precision policy | extraction | encode | conditioning |
|---|---|---:|---:|---|
| A | `full_precision_mm=True`, fp32 | all | 105.1 s | dumped, `[1,1632,5120]` |
| B | policy `False`, fp32 | all | **108.0 s — no change** | dumped |
| C | `full_precision_mm=True`, fp32 | selective | 105.0 s | dumped, bitwise equal to A |
| D | — | selective | not run | — |

Wall times (120–124 s) include the CLIP load after each restart; the encode figure is
the comparable one. Peak allocation stayed at 23 403 MB in every arm.

## 4. Corrections carried in the patches

- `patches/te-selective-donor-extraction.patch`: opt-in
  (`selective_donor` in the policy file or `RIVERFIELD_TE_SELECTIVE_DONOR=1`), entries
  derived from the model's own `num_layers + 1` (no constant), invalid indices raise,
  duplicates preserved in output order with the request deduplicated, and the
  concatenation done once before either projection. CPU tests cover the mapping, the
  invalid rejection, duplicates and tensor equality with the old 4-D gather.
- `patches/te-precision-policy.patch`: opt-in, and scoped — it only fires for a CLIP
  whose transformer is `Qwen35*` or which marked itself through
  `MiniMaxH3ClipModel`, and only when the checkpoint carries quantization metadata.
  Activations and the returned conditioning stay FP32. Default unchanged.

Both were applied for the experiment and reverted afterwards; `git diff` in the ComfyUI
checkout now shows only the pre-existing conditioning-diagnostics patch.

## 5. Next step before any adoption

Instrument one real layer inside the model instead of a replay: record, for one
`MixedPrecisionOps.Linear`, `_full_precision_mm`, `_full_precision_mm_config`,
`layout_type`, `quant_format`, `len(weight_function)` and the class name, plus which
branch `forward_comfy_cast_weights` takes. That is a handful of attributes and one
print, not a profile, and it will say whether the flag is being overridden or whether
the encoder that runs is not the one the policy configured. Until that is known, the
9.9× block result stands as a block measurement and nothing more.

No production change was adopted.
