# The FP32 promotion, the real 10×, and the two prepared corrections

Measured 2026-12-12. One authorized isolated block comparison. No production change,
no patch applied.

## 1. Where the FP32 comes from

`comfy/sd1_clip.py` hardcodes it, in four places:

| line | code | effect |
|---|---|---|
| 217 | `get_input_embeddings()(…)`, `out_dtype=torch.float32` | the embedding output is fp32 |
| 241 | `emb = ….to(device=device, dtype=torch.float32)` | vision embeds are fp32 |
| 254 | pad embeds `out_dtype=torch.float32` | padding is fp32 |
| 283 | `self.transformer(…, dtype=torch.float32, …)` | the model call declares fp32 |

`BaseLlama.forward` then does `if embeds is not None: x = embeds` — so the **residual
stream is fp32 from layer 0**, and every layer's `torch.add(x, h, out=output)` keeps it
fp32. `dtype` in that signature only affects `embed_tokens` when no embeds are given,
which is why the logged CLIP dtype (`torch.float16`) tells you nothing about the
activations.

That is ComfyUI's deliberate default for text encoders (the CodecOPSD port documents it
too), and the final `outputs[0].float()` on lines 286–298 keeps the conditioning output
fp32 regardless.

## 2. But fp32 is not the 10×

Same real block, same int4 weights, same code, only the residual dtype changed
(S=1 632, 5 reps, warm-up separate):

| block | fp16 | fp32 | ratio |
|---|---:|---:|---:|
| 0, GatedDeltaNet, quantised dispatch | 119.23 ms | 125.86 ms | **1.06×** |
| 3, full attention, quantised dispatch | 58.05 ms | 80.76 ms | **1.39×** |

Numerical difference, fp16 against fp32: block 0 cosine 0.9598 (mean |Δ| 0.426), block 3
cosine 0.99997 (mean |Δ| 0.034). The DeltaNet block is materially dtype-sensitive; the
attention block is not.

So fp32 costs 6 % and 39 %, not 1 000 %. Something else was doing the work.

## 3. The real cause: `full_precision_mm=True`

`sd1_clip.py:113`:

```python
operations = comfy.ops.mixed_precision_ops(quant_config, dtype, full_precision_mm=True)
```

With `_full_precision_mm=True`, `MixedPrecisionOp.can_use_quantized_matmul` is false and
`forward_comfy_cast_weights` does `weight = weight.dequantize()` before a dense
`F.linear`: **the int4 weights are expanded per call and multiplied in full precision.**
Every production text-encoder linear runs that way.

Same block 0, built exactly as the CLIP builds its ops:

| arm | fp16 | fp32 |
|---|---:|---:|
| quantised dispatch (`full_precision_mm=False`) | 119.2 ms | 125.9 ms |
| **full precision (`=True`, production)** | 172.9 ms | **1 246.0 ms** |

**9.9× from the flag alone at fp32**, and the production layer was 1 359 ms (median)
to 1 511 ms (layer 0). Adding the donor extraction and the per-layer prefetch call
explains the remaining ~10 %.

Causal order, established by measurement: `full_precision_mm=True` × fp32 is the 10×;
`full_precision_mm=True` at fp16 is only 1.34×; fp32 at the quantised dispatch is 1.06×.
The two factors are not additive — the dequantised dense matmul is what fp32 makes
expensive.

## 4. Prepared correction

`patches/te-precision-policy.patch` (dry-run clean, not applied):

- `RIVERFIELD_TE_FULL_PRECISION_MM=0` → `mixed_precision_ops(quant_config, dtype,
  full_precision_mm=False)`, so the CLIP uses the same quantised W4A8 dispatch the
  model's weights were built for;
- `RIVERFIELD_TE_ACT_DTYPE=fp16|bf16` → the embedding `out_dtype` and the model `dtype`,
  i.e. the residual stream; unset means fp32 exactly as today;
- the four `out_dtype`/`dtype` sites and nothing else; the final `.float()` on the
  conditioning output is untouched, so the **output contract stays fp32**;
- default behaviour is byte-for-byte ComfyUI's.

Recommended first step is **`RIVERFIELD_TE_FULL_PRECISION_MM=0` alone**, keeping fp32
residuals: it recovers 9.9× with the residual dtype, normals, attention backend and
PLATO path unchanged. The activation dtype is a separate, optional lever whose DeltaNet
deviation (cosine 0.96) is large enough to require its own validation.

Numerical cost of the GEMM-path switch is **not** measured here: the A/B above varies
dtype within one ops config, not quantised against full precision. That is the first
thing the four-arm experiment must measure.

## 5. Donor extraction: audit and prepared selective gather

`PLATOSKeyPatchCLIP` sets `layer_spec="all"` whenever the key carries `donor_layers`, so
`sd1_clip` passes `intermediate_output="all"` and `llama.py` retains one `clone()` per
layer — the measured `h_raw [1, 65, 1632, 5120]`, 65 states ≈ 2.1 GB fp32.

Consumers, audited: exactly one. The vision branch reads `donor_layers` from the key
metadata (`[0, -2, -10, -20, -32]`), takes `h_raw[:, li]` — where the negative indices
count through the 65-entry stack — concatenates along the hidden axis and projects. No
other code reads the intermediate stack.

`llama.py` already supports a selective request: `intermediate_output` may be a list,
and both append sites are guarded by `i in only_layers`. So the fix belongs in the
wrapper:

`patches/te-selective-donor-extraction.patch` (dry-run clean, not applied):

- `_donor_positions(raw_layers, entries=65)` resolves negatives against the 65-entry
  stack, dedupes and sorts for the model request, and returns the **metadata-order
  positions** for the gather;
- the wrapper passes that sorted list as `layer_spec`, which `sd1_clip` forwards as
  `intermediate_output` and the model honours with `only_layers`;
- the gather becomes `h_raw[:, position]` when the stack is selective and keeps
  `h_raw[:, li]` otherwise;
- `clip_layer(list)` is skipped for a list spec;
- order, values and the final-norm entry semantics are unchanged.

CPU tests (`local/test-donor-selection.py`, 6/6 against the patched source, run with
`NODES_SRC=`): metadata order preserved, negatives resolved, duplicates collapsed,
out-of-range dropped, and **tensor equality** between the old `h_raw[:, li]` gather and
the new selective stack gathered by position.

This is a memory/latency optimisation independent of the dtype question and is not part
of the first correction.

## 6. Four-arm conditioning experiment (prepared, not executed)

| arm | precision policy | extraction | measures |
|---|---|---|---|
| A | `FULL_PRECISION_MM=1`, fp32 | all | today's baseline; conditioning tensor, 103 s, 23.4 GB |
| B | `FULL_PRECISION_MM=0`, fp32 | all | the 9.7× claim at the conditioning level, plus **numerical distance to A** |
| C | `FULL_PRECISION_MM=1`, fp32 | selective | donor-extraction saving alone, must be bit-identical to A |
| D | `FULL_PRECISION_MM=0`, fp32 | selective | the combined path |

Each arm: one low-resolution conditioning request, the same four SHA-verified
references, the same prompt, TE LoRA cache off, lease and watchdog as before. Compare
the complete conditioning tensors (cosine, max |Δ|), wall time, peak allocation and the
layer-timing line. No video-quality claim until an H3 output comparison runs, which is
not prepared here.

## 7. State

Nothing was applied to production: `sd1_clip.py` and `nodes.py` are unchanged, the
worker runs without the timing switch, and both patches are dry-run verified only.
Service state: gateway/proxy/ComfyUI up, web and MCP untouched, no lease.
