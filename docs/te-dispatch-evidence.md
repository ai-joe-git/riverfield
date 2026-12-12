# Prefill dispatch evidence: the cast is forced, and that is the dense path

One authorized low-resolution conditioning request, 2026-12-12. Production restored
afterwards. Numbers below are measured; nothing is inferred from a constructor print.

## 1. What ran

- One completed request: `out/diagnostics/te-baseline-20261212-215440`, status success,
  118.2 s wall, 1 output, `encode_ms = 103 452.4`, `tokenize_ms = 1 039.5`, peak
  allocation 23 403 MB — indistinguishable from production's 105.1 s.
- One aborted attempt before it (`...-215347`, 18.4 s): the first probe build referenced
  `_use_quantized` from inside `forward_comfy_cast_weights`, where it does not exist. It
  failed in 18.4 s at the first forward, produced no conditioning and no encode. The
  probe was fixed and the request re-run once. That is the only retry, and it is recorded
  rather than hidden.
- Policy enabled: `{"quantized_mm": true, "selective_donor": false}`. Selective donor
  extraction was **off**, as required.
- Probe targets registered at build time from the model itself:
  `layer0.gate_proj`, `layer0.up_proj`, `layer0.down_proj`, `layer3.q_proj`, plus the owners
  `layer0.combined_gate_up` and `layer3.combined_qkv`; `layer0_type=linear_attention`,
  `layer3_type=full_attention`, `num_layers=64`.
- Eleven probe records total, capped per (target, event) rather than globally.

## 2. The representation, stage by stage

| stage | `_full_precision_mm` | `comfy_force_cast_weights` | weight | layout | `_v_weight` |
|---|---|---|---|---|---|
| after native load | **false** | **`<missing>`** | `QuantizedTensor` | `AsymW4A8Int8Layout` | null |
| at the matmul | **false** | **true** | `QuantizedTensor` | `AsymW4A8Int8Layout` | null |
| `CombinedLinear` owner | false (property) | `<missing>` (no such attr) | — | — | null → `combined_not_ready` |

Per target, after load: `orig_shape` `[17408, 5120]` (gate/up), `[5120, 17408]` (down),
`[12288, 5120]` (q), `quant_format = asym_w4a8_int8`, `group_size = 16`,
`convrot_groupsize = 256`, `codebook = true`, `mma_packed = false`, `transposed = false`,
`comfy_gemv_optimized = true`, `weight_functions = 0`, `bias_functions = 0`,
`can_use_quantized_matmul = true`.

So the policy did reach the modules: **the flag is false and the weight is still quantized
at the matmul.** The flag that is true is the *other* one, and it was absent at load time —
it is stamped afterwards, by the patcher.

## 3. Why that produces a dense GEMM

1. `CLIP.__init__` calls `self.patcher.set_model_compute_dtype(torch.float32)`
   (`comfy/sd.py:285`).
2. `set_model_compute_dtype` sets `self.force_cast_weights = True`
   (`model_patcher.py:743-746`).
3. Patcher load stamps it on every module that has a `weight`:
   `m.comfy_force_cast_weights = self.force_cast_weights` (`model_patcher.py:1043`) — which
   is why it is `<missing>` at `native_load` and `true` at `matmul`.
4. `MixedPrecisionOp.forward` therefore computes `_use_quantized = False`
   (`ops.py:1808-1812`), so it never calls `QuantizedTensor.from_float` and calls
   `forward_comfy_cast_weights(..., want_requant=False)`.
5. `cast_bias_weight` then hits
   `if weight_has_function or weight.dtype != dtype:` with `dtype` = the **fp32**
   activation dtype and the weight's wrapper dtype = **bf16** (the checkpoint's compute
   dtype) → `weight = weight.to(dtype=torch.float32)` → `weight.dequantize()`
   (`ops.py:855-861`).
6. `_forward` is then a plain `F.linear` on fp32 tensors. The measured 103 s is that.

The layout's native handler (`_handle_w4a8int8_linear`, registered for
`aten::linear.default` in `comfy_kitchen/tensor/w4a8_int8.py:482`) is never reached,
because the weight handed to it has already been dequantized.

## 4. Answers to the six hypotheses

| | hypothesis | verdict |
|---|---|---|
| A | precision flag override | **No.** `_full_precision_mm=false` on every target, at load and at the matmul. |
| B | `CombinedLinear` behaviour | **No**, not the cause. Both owners report `combined_not_ready` (`_v_weight` null, `_v_relayout` missing) and return `NotImplemented`; the work then happens in the member linears, which are dense for the reason above. |
| C | GEMV-specific relayout | **No.** Relayout never ran (`_v_relayout: <missing>`, `_v_weight: null`), and `optimize_for_gemv` for this layout early-returns on HIP anyway (`torch.version.hip is not None`). |
| D | VBAR residency | **No.** The weights are plain Parameters on `cuda:0`; no `_v`, no `_v_weight`, no prefetch unit for these modules on this path. |
| E | forced-forward path | **Yes.** `comfy_force_cast_weights=true`, stamped by the CLIP patcher, disables the quantized dispatch and forces the dequantizing cast. |
| F | genuine backend constraint | **Not observed.** The device accepts `AsymW4A8Int8Layout`, `can_use_quantized_matmul` is true, and `disabled_formats` is empty; no handler declined. |

The interaction with the residual dtype is now exact rather than statistical: the cast
dequantizes only because the activation dtype (fp32) differs from the weight's compute
dtype (bf16). That is why "fp32 + quantized dispatch" was cheap in the block replay
(there the fused `linear_input_act` path passes the `QuantizedTensor` straight to the
layout) and expensive in production (the module forward path casts first).

## 5. Correction prepared, not activated

`patches/te-prefill-w4a8.patch`, applied **after** `patches/te-precision-policy.patch`
(dry-run clean in that order):

- opt-in `{"prefill_w4a8": true}` in `te-policy.json` or `RIVERFIELD_TE_W4A8_PREFILL=1`;
- only after the construction-time policy applied, and only for `model_type qwen35_27b`;
- walks **`transformer.model`** (the language stack), never `transformer.visual`, and
  clears `comfy_force_cast_weights` on `MixedPrecisionOp`s whose
  `quant_format == "asym_w4a8_int8"`;
- `_full_precision_mm` and `comfy_gemv_optimized` are left untouched; if a layout or the
  device declines, the existing fallback still runs — nothing is forced;
- records `modules` and `force_cast_cleared` in `te-policy-effective.jsonl`.

Deliberately unvalidated, and the next authorized run must prove three things before any
adoption:

1. the probe's `matmul` record shows `force=False` and a branch other than `cast_weights`;
2. the encode time drops toward the 10–20 s implied by 64 × ~120 ms + 14 s of vision;
3. the conditioning is unchanged against the stored arm-A dump (cosine, max |Δ|, relative
   L2, per-token statistics) — with the caveat that switching GEMM path is a numerical
   change, so the comparison must be reported, not assumed.

If step 1 succeeds but the cast still dequantizes on the dtype mismatch, the next lever is
the cast itself (`cast_bias_weight` keeping a quantized weight when the requested dtype
equals the weight's compute dtype), which is shared code and would need its own audit. That
is stated here so the next step is not another guess.

## 6. State

Probe and policy patches removed; `comfy/ops.py`, `comfy/model_prefetch.py`,
`comfy/text_encoders/qwen35.py` and `comfy/sd1_clip.py` are back to their pre-run bytes; no
policy file; worker restarted in the normal configuration. Raw records:
`forensics/it006/bench/20261212-dispatch/` (11 probe records, the timing line, the policy
line, and both run verdicts including the aborted one).
