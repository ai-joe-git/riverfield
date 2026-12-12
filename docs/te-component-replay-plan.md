# Component replays — vision tower and two LM blocks

Prepared 2026-12-12. **Not executed.** CPU validation only: the checkpoint header,
the LoRA key and the installed source were read; no GPU work, no model load.

Source: `local/bench-te-components.py` (`vision`, `blocks`, `check-cpu`, `plan`),
reusing `local/bench_common.py` and the watchdog with
`--bench local/bench-te-components.py`.

## 1. What each replay is

### Vision tower (`vision`)

| | |
|---|---|
| module | the installed `comfy.text_encoders.qwen35.Qwen35VisionModel`, built with `QWEN35_VISION_DEFAULTS` + the `qwen35_27b` overrides (depth 27, hidden 1152, intermediate 4304, patch 16, merge 2, out 5120) |
| ops | `comfy.ops.mixed_precision_ops({}, fp16)` — the class the real CLIP uses |
| weights | only `model.visual.*` (333 tensors, BF16 on disk), `load_state_dict(strict=False)`; any unexpected key aborts the run |
| input | the four W3 PNGs resized by the native low-resolution rule (480×480 ×3, 640×352), through ComfyUI's own `process_qwen2vl_images` (mean/std 0.5, patchify, 2×2 merge) |
| attention | `optimized_attention_for_device(..., small_input=True)`, the same selection the production forward makes |
| expected | 3 580 pre-merge tokens, 895 merged |
| PLATO | the installed `_apply_vis_lora_hooks` with the key's `vis_lora.visual.*` pairs remapped to block-local names, applied when present |

Measured separately: image preprocessing, weight load, full forward (wall and CUDA
event), and the merger alone via a forward hook on the last block (same input, same
weights, no model modification).

### LM blocks (`blocks`)

| | |
|---|---|
| modules | `Qwen35TransformerBlock(config, index=0)` (GatedDeltaNet) and `index=3` (full attention), real config from `_make_config("qwen35_27b")` |
| ops | `mixed_precision_ops({}, fp16)` — the MixedPrecisionOps the production CLIP uses |
| weights | only `model.language_model.layers.{0,3}.*`; each quantised linear becomes a `QuantizedTensor` with `AsymW4A8Int8Layout.Params` exactly as `_load_quantized_module` builds it (qdata, fp8 `s_rel`, fp32 `s_channel`, codebook, group 16, convrot 256, `orig_shape=(N,K)`), with `quant_format`/`layout_type` set so `_use_quantized` is true |
| input | `x [1, 1643, 5120]` fp16 from a seeded generator; `freqs_cis` from the model's own `precompute_freqs_cis(rotary_dim, position_ids, rope_theta, mrope_section, interleaved_mrope=True)`; `optimized_attention_for_device(..., small_input=True)` |
| PLATO | the installed `_apply_te_lora_hooks` with this layer's `te_lora` pairs, measured both without and with, so the hook cost is a delta |

Each block reports wall time, CUDA-event time, peak allocated memory, finiteness, and
the number of quantised versus plain weights it loaded.

## 2. What these replays reproduce, and what they cannot

**Reproduced:** the real module classes, the real weights for the component, the
quantised layout and its dispatch, the real normalisation/attention/MLP/residual code,
the attention backend selection, the PLATO hook implementations, and the component's
own allocation pattern.

**Not reproduced:**

- the 64-layer loop and everything between layers (prefetch/offload decisions, model
  management callbacks, `model_prefetch` queue handling — in the loaded case it is a
  passthrough, but the *managed* worker also has unload/park logic);
- the tokenizer, the prompt/template, and the interleaving of text and vision embeds;
- the PLATO wrapper's outer work: `apply_platos_key` projection over the final
  conditioning, the token-0 sink, forced segmentation, char-overlap;
- the vision-to-text handoff (`build_image_inputs`, vision token insertion, position
  ids) and the final LLM layer/norm;
- the managed ComfyUI lifecycle: model residency, `--cache-none`, the worker's
  allocator state after loading 17 GB, and the gateway's scheduling.

So a component sum is a **lower bound with the components' own overhead included**, and
any gap that remains is by construction attributable to the missing parts.

## 3. Runtime-overhead investigation (bounded counters only)

No profiler, no operator tracing. Each replay records, per invocation:

- **weight residency**: bytes of weights on the device before and after the call;
- **cast/transfer frequency**: a counter on `CastBiasWeightContext` entries and on
  `QuantizedTensor.to` calls, aggregated per case (count, not per call);
- **dispatch**: how many linears took the quantised path, from
  `_use_quantized`-relevant attributes, plus `registry.get_capable_backend` for the
  W4A8 op;
- **allocations**: `torch.cuda.memory_allocated()` before/after plus the peak, and the
  number of distinct allocation sizes seen via a thin wrapper on the allocator's
  `memory_stats` (read-only);
- **PLATO**: hooks registered, and the delta between with-hook and without-hook runs;
- **CPU orchestration**: wall minus event, which already separates Python launch from
  GPU execution.

Anything that needs per-operator detail is out of scope by decision: the last
full-model attempt cost 74 GB of RAM.

## 4. The budget these will produce

```
total ≈ vision_preprocess + vision_load + vision_forward
      + 48 × block0_event + 16 × block3_event
      + input/output projections (already inside the blocks)
      + PLATO deltas
      + unmeasured: 64-layer orchestration, wrapper outer work, worker state
```

The GEMM and DeltaNet micro-benchmarks are **not** added on top: they are inside the
block measurements, which is exactly why the block replay exists. If
`48 × block0 + 16 × block3 + vision` is, say, 12 s, then ~90 s is orchestration/wrapper
work and the next step is to measure the wrapper and the layer loop, not more kernels.

## 5. Safety

Same infrastructure as the accepted benchmarks: external watchdog
(`--bench local/bench-te-components.py`), the shared diagnostic lease taken before any
allocation and released after the tensors are freed, queue and RAM preflight, 1 s
RAM/GTT sampling with a three-sample abort, hard SIGALRM, fatal-HIP stop of the whole
run, durable JSON output, CPU cleanup before lease release.

## 6. Commands (not run)

```bash
python3 local/bench-te-components.py check-cpu      # done, passes
python3 local/bench-te-components.py plan           # done
python3 local/bench-te-w4a8-watchdog.py --bench local/bench-te-components.py \
  --heartbeat out/bench/te-components.heartbeat --timeout 900 --stall 60 -- vision --execute
python3 local/bench-te-w4a8-watchdog.py --bench local/bench-te-components.py \
  --heartbeat out/bench/te-components.heartbeat --timeout 900 --stall 60 -- blocks --execute
```

`check-cpu` passes today: 333 vision tensors, 27 blocks, 497 quantised linears, layer 0
is `linear_attn` with 46 tensors, layer 3 is `self_attn` with 39, and every expected
`weight_s_rel` / `weight_s_channel` / `weight_codebook` / `comfy_quant` is present, as
are the `te_lora` pairs the block replay needs.
