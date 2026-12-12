# W4A8 dispatch trace — how the H3 encoder is loaded, where encode goes dense, and why arm B could not move it (yet)

CPU-only investigation, 2026-12-12. No GPU work, nothing applied to production.

## 1. The H3 text encoder's real loading path

The policy log line `model=Qwen35_` was the clue. The H3 encoder is **not** a
`MiniMaxH3ClipModel`:

```
comfy.sd.load_text_encoder_state_dicts
  te_model == TEModel.QWEN35_27B                      # sd.py:2090
  -> comfy.text_encoders.qwen35.te(model_type="qwen35_27b")
  -> Qwen35TEModel(clip_model=lambda **kw: Qwen35ClipModel(**kw, model_type="qwen35_27b"))
  -> Qwen35ClipModel.__init__: class Qwen35_(Qwen35); Qwen35_.model_type = model_type
  -> sd1_clip.SDClipModel(..., model_class=Qwen35_)   # qwen35.py:1379-1385
```

So the model class is a fresh local class named exactly `Qwen35_`, whose `model_type` is
`qwen35_27b` — 64 layers, hidden 5 120, intermediate 17 408, matching the checkpoint
(`embed_tokens` `[248320, 5120]`, 64 `gate_proj` layers) and the measured conditioning
`[1, 1632, 5120]`. `MiniMaxH3ClipModel` and the `_RF_H3_TE` marker I added earlier never
ran on this path; the class-name gate was what fired, for the wrong reason and the right
result.

That gives an exact scope for the experiment: `model_type == "qwen35_27b"`. No other
Qwen3.5 size, no `MiniMaxQwen3VL`, no LTX/Gemma encoder can match.

## 2. Every place the flag is decided

`SDClipModel.__init__` (`comfy/sd1_clip.py:110-121`):

```python
operations = model_options.get("custom_operations", None)
quant_config = model_options.get("quantization_metadata", None)
if operations is None:
    if quant_config is not None:
        operations = comfy.ops.mixed_precision_ops(quant_config, dtype, full_precision_mm=True)
```

Writes to the two flags, exhaustive over `comfy/`, `comfy_extras/`, `custom_nodes/`:

| line | write | when |
|---|---|---|
| `ops.py:1540` | class default from `mixed_precision_ops(...)` | construction |
| `ops.py:1560`, `1731` | instance copy of the class default | `Linear` / `MoEExperts` init |
| `ops.py:1377` | `= _full_precision_mm_config` — **only if currently false** | state-dict load |
| `ops.py:1379` | `= True` when the per-layer format is disabled | state-dict load |
| `ops.py:1976` / `1980` | `= False` / restore | `use_quantized_matmul` enter/exit |

Nothing outside `ops.py` writes either flag. Two flags are read by different gates:

- `can_use_quantized_matmul()` (`1529`) tests **`_full_precision_mm_config`**, the
  per-layer `full_precision_matrix_mult`;
- `MixedPrecisionOp.forward` (`1621`), `forward_comfy_cast_weights` (`1595`, which
  dequantises when set) and the module-level `linear_input_act` (`1168`) test
  **`_full_precision_mm`**.

The reproduction shows the split directly: in production `_full_precision_mm` is True
*and* `can_use_quantized_matmul()` is True.

## 3. Encode is full precision by design

`use_quantized_matmul` has three callers: `comfy/sd.py:500` (`CLIP.generate`),
`ace15.py:182` and `nodes_wevisone.py:117` — all generation paths. Encode never enters it.
The comment on `CombinedLinear._full_precision_mm` (`ops.py:1111-1114`) states the contract:
*"a text encoder lifts it for generate (`use_quantized_matmul`) and restores it for encode"*.

Production's 1 359 ms layer is therefore the documented encode behaviour, not a
misconfiguration, and arm A is the intended baseline.

## 4. The flag survives the native loader — reproduced on CPU

`local/repro-native-loader.py` builds `mixed_precision_ops` exactly as the CLIP does, feeds
`_load_from_state_dict` the real `layers.0.mlp.gate_proj` tensors (`weight` is int4-packed
int8, `[17408, 2560]` for 5 120 inputs; plus `weight_scale`, `weight_s_rel`,
`comfy_quant`), and reports:

| | `full_precision_mm=True` (production) | `=False` (policy) |
|---|---|---|
| `_full_precision_mm` | True | **False** |
| `_full_precision_mm_config` | False | False |
| `quant_format` / layout | `asym_w4a8_int8` / `AsymW4A8Int8Layout` | same |
| weight | `QuantizedTensor` | `QuantizedTensor` |
| `disabled_formats` | `[]` | `[]` |
| `can_use_quantized_matmul` | True | True |
| branch `forward` would take | dense dequantised | **w4a8 quantized** |

Native loading preserves the constructor's policy; the disabled-format override does not
fire.

## 5. What the reproduction does not reach

> Measured answer (2026-12-12, `docs/te-dispatch-evidence.md`): the forced-cast flag, not
> any of the mechanisms below. `comfy_force_cast_weights=true`, stamped by the CLIP
> patcher after loading, disables the quantized dispatch and makes `cast_bias_weight`
> dequantize the bf16-layout weight into the fp32 activation dtype. This section is kept
> as the reasoning that led to the probe; the conclusion is superseded.

The running encoder does not call `Linear.forward` on a module holding `weight`. Four
mechanisms sit between the loader and the kernel:

1. **Dynamic residency** — weights live in VBAR slots; `pin_modules`
   (`model_prefetch.py:107`) faults them in and `resolve_cast_module_with_vbar` produces
   `_v_weight`. The forward reads `_v_weight`.
2. **Gemv relayout** — `Qwen35.__init__` sets `comfy_gemv_optimized = True` on **every**
   `MixedPrecisionOp` in the layer stack (`qwen35.py:888-891`), so `pin_modules`
   (`model_prefetch.py:148`) calls `optimize_for_gemv` on the resident weight — but only
   `if ... not s._full_precision_mm`. With the policy on, arm B's weights get a *small-M
   packed layout*, which is a different kernel contract from the canonical layout the block
   replay measured.
3. **Combined q/k/v** — `CombinedLinear.prepare()` (`ops.py:1123-1145`) concatenates the
   members' quantized weights into one buffer and sets each member's `_v_weight = None`;
   `CombinedLinear._full_precision_mm` is a property over `linears[0]`, and
   `linear_input_act` dequantises the combined weight when it is true (`1149-1155`).
4. **`comfy_force_forward`** — `linear_input_act` also short-circuits to dense when set
   (`1168`); `weight_adapter/bypass.py:203` sets it.

The single most likely explanation for arm B's 108.0 s is (2): the policy did take effect,
the relayout changed the weight to the small-M layout, and `linear_input_act` then either
declined or ran a path that dequantises at M = 1 632. That is a hypothesis, not a finding —
the probe is what distinguishes it from a module that never saw the flag.

## 6. Diagnostics prepared

`patches/te-dispatch-probe.patch` (two files, dry-run clean), opt-in
`RIVERFIELD_TE_DISPATCH_PROBE=1`, hard cap of **eight** detail lines plus one aggregate:

| hook | why |
|---|---|
| `CombinedLinear.linear_input_act` | the combined q/k/v branch (`1150`) |
| module-level `linear_input_act` | the fused MLP branch (`1168`) |
| `MixedPrecisionOp.forward_comfy_cast_weights` | the plain linear branch (`1595`) |
| `_try_quantized_linear_input_act` | **records a `NotImplemented` decline with layout, rows, dtype, device** |
| `pin_modules` relayout | one aggregate: `relaid_out`, `gemv_optimized`, `full_precision_mm`, `v_weight_quantized` |

Detail lines carry class, `module_id`, in/out features, `_full_precision_mm`,
`_full_precision_mm_config`, `comfy_force_cast_weights`, `comfy_gemv_optimized`,
`_v_relayout`, ownership by a `CombinedLinear`, `layout_type`, `quant_format`, `weight`
and `_v_weight` types, quantized-weight status, `weight_function` count, input dtype and
device, and `can_use_quantized_matmul`. No tensors, no profiler, no per-operator trace.

`patches/te-precision-policy.patch` (dry-run clean), still opt-in and now scoped to
`Qwen35_`/`qwen35_27b`, and it **appends every decision** — model class, model type,
whether the policy was requested, whether quantisation metadata was present, the effective
`full_precision_mm` and the reason — to
`$RIVERFIELD_LOG/te-policy-effective.jsonl`, so the evidence states what actually ran
rather than what was requested.

`local/test-te-policy.py`: 7 CPU tests — default keeps ComfyUI's behaviour, missing
metadata refuses, the H3 encoder flips, all four other Qwen3.5 sizes refuse, a
`MiniMaxQwen3VL` refuses, the env switch plus explicit class override works, and every call
is recorded.

## 7. Donor extraction: two correctness fixes

Still independent of the GEMM question. In `patches/te-selective-donor-extraction.patch`:

- the stack-length guard compares against the **unique** layer count, not the number of
  metadata positions, so duplicates work: `[0, 0, 5]` asks for two states and gathers by
  positions `[0, 0, 1]`;
- the diagnostic dump happens **after** `_ensure_h3_meta`, so the artifact carries the
  final metadata contract.

`local/test-donor-selection.py`: 7 tests, all green against the patched source — metadata
order, negatives, duplicates, invalid rejection, a 64-entry stack, the unique-count guard,
and tensor equality with the old 4-D gather.

## 8. Proposed correction, decided by the probe

Three mutually exclusive outcomes; only the first leads to a change.

1. **A module reports `_full_precision_mm=True` with the policy on.** Then the correction
   re-applies the class policy once per module after the CLIP is built, using the same
   predicate `use_quantized_matmul` uses, scoped to `asym_w4a8_int8` modules of this
   encoder:

   ```text
   for each MixedPrecisionOp with quant_format == "asym_w4a8_int8"
       if can_use_quantized_matmul(disabled) and _full_precision_mm_config is False
           _full_precision_mm = False
   ```

   Same condition, no bypass, class default untouched, decision recorded.

2. **Every module reports `_full_precision_mm=False` and the quantised path still
   declines** (`layout returned NotImplemented`, or `_v_weight` not quantised after
   relayout). Then the dense path is the device's legitimate constraint at M = 1 632 for
   that layout, nothing is forced, and the finding is recorded as a compatibility limit.

3. **`_v_weight` is not quantised after relayout.** Then VBAR/`prepare()` resolved the
   weights densely and the correction belongs in the residency path, not the flag.

Case 2 or 3 would mean the 9.9× block measurement does not transfer to encode on this
device, and adopting it would be wrong. No production change is prepared for those cases.

## 9. State

Nothing applied, nothing restarted in this step; `sd1_clip.py`, `ops.py`,
`model_prefetch.py` and `nodes.py` are byte-identical to their pre-patch copies. The three
patches are dry-run clean; both test suites run on CPU. Services and the MCP tunnel are
untouched.
