# Multimodal text encoder: token budget, code paths, and where the time goes

Audit date 2026-12-12. Source and log analysis plus CPU-only arithmetic. No GPU
run was made for this document.

## 1. The path

```text
MiniMaxH3ReferenceToVideo.execute            comfy_extras/nodes_minimax_h3.py:367
  reference resize (match | max)             nodes_minimax_h3.py:379-389
  VAE encode of the resized reference        nodes_minimax_h3.py:392-401
  ref_items  {"type":"image","data":resized} nodes_minimax_h3.py:390
  clip.tokenize(prompt, minimax_ref_items=…) nodes_minimax_h3.py:465
    PlatosKeyPatchCLIP._wrapped_tokenize      comfyui-h3-text-encoders/nodes.py:913
      _build_h3_vision_template              nodes.py:83
      <Picture i>: <|vision_start|><|image_pad|><|vision_end|>
  clip.encode_from_tokens_scheduled          nodes_minimax_h3.py:467
    _wrapped_sched → llm.generate/diffusion  nodes.py:1154
      Qwen35.forward                         comfy/text_encoders/qwen35.py:919
        self.visual(...) per image           qwen35.py:911 process_qwen2vl_images
        merger 4:1                           qwen35.py:722-740
        LLM prefill, 64 layers               qwen35.py:583 / llama.py:1169
```

## 2. Exact token budget for the W3 request

`ref_image_size` is applied **before** both consumers, so it sets the vision
input, not just the VAE input:

```python
if ref_image_size == "match":
    scale = min(1.0, sqrt((width*height) / (w*h)))     # down to the canvas area
else:
    scale = min(1.0, 2048 / min(w, h))                  # short edge 2048, never up
tw = max(32, round(w*scale/32)*32); th = max(32, round(h*scale/32)*32)
ref_items.append({"type": "image", "data": resized})    # -> the vision processor
z = vae.encode(resized)                                  # -> the reference latents
```

Then `smart_resize(..., factor=32)`, patchify at 16 px, merge 2×2 → one visual
token per 32×32 px.

Source images (`out/history/20261212-180800456-1221/`), `local/te-token-math.py`
reproduces this table from the PNG headers:

| Image | Original | `match` (640×352) | `max` (1280×704) |
|---|---|---|---|
| ref 1 | 1440×1440 | 480×480 → 225 visual | 1440×1440 → 2 025 visual |
| ref 2 | 1440×1440 | 480×480 → 225 visual | 1440×1440 → 2 025 visual |
| ref 3 | 1920×1088 | 640×352 → 220 visual | 1920×1088 → 2 040 visual |
| ref 4 | 1440×1440 | 480×480 → 225 visual | 1440×1440 → 2 025 visual |
| **merged visual** | | **895** | **8 115** |
| vision-tower tokens (pre-merge) | | 3 580 | 32 460 |
| prompt tokens | 3 222 chars | 716 | 716 |
| template tokens | | 36 | 36 |
| **total sequence** | | **1 643** | **8 863** |

So the high-resolution pass is **9.07× the visual tokens** and **5.4× the total
sequence**. That is the whole difference between the two conditioning stages.

`ref_image_size=max` does not upscale (scale is clamped to 1.0); it only stops
downscaling. With 2048-pixel source sheets it therefore leaves 2048-px images at
2048 and the 1440-px sheet at 1440.

## 3. What the model actually runs

Read from the checkpoint header of
`models/text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`
(3 172 tensors, w4a8 convrot):

| Part | Value |
|---|---|
| hidden size | 5 120 |
| vocabulary | 248 320 |
| language layers | 64 |
| full-attention layers | 16 — indices 3, 7, 11, … 63 (every 4th) |
| gated-delta-net layers | 48 — the rest |
| full attention | 96 query heads / 8 KV heads × 128 (GQA 12:1) |
| vision tower | 27 blocks, hidden 1 152, patch 16, temporal 2, spatial merge 2, out 5 120 |
| dense-equivalent linear params | ≈ 25.3 B (24.3 B language + 0.46 B vision) |

The transformer is not a plain Qwen; 75 % of its layers are gated delta net
(Qwen3-Next style). That matters for cost, below.

## 4. Attention backend, dtypes, quantized GEMM

| Item | Value | Evidence |
|---|---|---|
| text encoder attention | `attention_pytorch` (PyTorch SDPA), no mask | `optimized_attention_for_device(..., small_input=True)` → `attention_pytorch`; log `Using pytorch attention` |
| vision tower attention | same, SDPA, `small_input=True`, per-image via `cu_seqlens` | `qwen35.py:842` |
| weight dtype | int4 grouped (`asym_w4a8_int8`), fp8 per-group scale (group 16), fp32 per-channel, optional codebook, convrot groupsize 256 | `comfy/ops.py:1430-1466` |
| activation dtype | fp16 | log `dtype: torch.float16`; `MixedPrecisionOps` |
| linear kernel | comfy-kitchen grouped int4 GEMM (`w4a8_int8_linear` / mixed-precision op), int32 accumulate | ops capability list, `MixedPrecisionOps` |
| text encoder residency | 17 069 MB, `full load: True`, offload device cpu | backend log |

## 5. Loading, prefetch, offload

- The CLIP is fully loaded (`loaded completely; 17069.40 MB … full load: True`);
  the language model is not offloaded during the encode.
- `--disable-dynamic-vram` disables comfy-aimdo, hence `malloc_graph_enabled()` is
  false and no allocation graph or capture stream is used.
- `prefetch_queue_pop` is on the stack (it appears in the 15:10 traceback) but with
  a fully resident model `queue is None`, and the function then calls `core()`
  directly — no side stream, no extra synchronisation. It is a wrapper, not a
  prefetch pipeline, in this configuration.
- The only prefetch that can matter is the vision tower / LLM layer loop itself,
  which is a plain Python loop over layers.

## 6. Cost model and the observed rate

FLOPs are `2 × params × tokens` for projections, plus the quadratic term for the
16 full-attention layers; vision is `2 × 0.46 B × pre-merge tokens`.

| | low-res | high-res |
|---|---|---|
| sequence tokens | 1 643 | 8 863 |
| LM projections (24.3 B) | 79.8 TFLOPs | 430.7 TFLOPs |
| 16 full-attention layers | 2.1 TFLOPs | 61.7 TFLOPs |
| vision tower (32 460 / 3 580 tok) | 3.3 TFLOPs | 29.9 TFLOPs |
| **total (est.)** | **≈ 85 TFLOPs** | **≈ 522 TFLOPs** |
| measured | 109.46 s (`encode_ms`) | ≈ 700 s (5d6b stage window minus 21 s VAE) |
| implied rate | **≈ 0.78 TFLOP/s** | **≈ 0.75 TFLOP/s** |

Two things follow.

1. **The scaling is explained.** 522 / 85 = 6.1 and 700 / 109 = 6.4. The high-res
   pass is slow because it is 6× the arithmetic of the low-res pass, and both
   stages run at the same effective rate. There is no mysterious extra delay.
2. **The rate is the problem.** 0.78 TFLOP/s is ~25× below the 21–26 TOPS the same
   machine achieves on the INT8 DiT GEMM. The text encoder is not slow per token
   because of vision or LoRA; it is slow per FLOP.

The measured split, by construction of the cost model, is roughly
**82 % language-model projections, 12 % full attention, 6 % vision tower**. The
vision tower is not the dominant term at these sizes.

## 7. The most likely cause of the low rate: 48 gated-delta-net prefill layers

`GatedDeltaNet.forward` has two paths (`qwen35.py:379`):

- **decode** (with a KV state): fused comfy-kitchen kernels —
  `deltanet_conv_step_deferred` + `gated_delta_decode_deferred`.
- **prefill** (`past_key_value is None`, which is what an encode does): the
  pure-PyTorch reference `torch_chunk_gated_delta_rule` at `qwen35.py:442`.

That reference implementation (`qwen35.py:283`) contains

```python
for i in range(1, chunk_size):                 # 63 Python iterations, triangular inverse
    ...
for i in range(0, total_sequence_length // chunk_size):   # S/64 chunks
    ... 6 small matmuls on [1, heads, 64, dim] ...
```

For the high-res encode that is 48 layers × ⌈8 863/64⌉ = **48 × 139 = 6 672
chunk iterations**, each a handful of tiny matmuls, plus 48 × 63 triangular-solve
iterations. Low-res: 48 × 26 = 1 248.

This is a Python-launch-bound structure. It is the only part of the stack whose
cost grows in steps of 64 tokens and that is known to forgo an available fused
kernel path. It is a **candidate, not a proven cause**: at ~10 µs per launch,
6 672 iterations × ~8 launches ≈ 0.5 s, which cannot by itself explain 700 s.
What it does explain is why this model cannot reach the machine's achievable rate;
only a profile can say how much of the 700 s it owns.

`comfy_kitchen.gated_delta` exposes only decode kernels (`gated_delta_decode_fused`,
`gated_delta_decode_deferred`, `deltanet_conv_step*`); this build provides **no
chunked prefill kernel**, so there is no drop-in replacement to switch to.

Do not change chunk size, dtype or the loop before the isolated run measures the
split. The same caution applies to the W4A8 GEMM: it is the other candidate for
the missing 25×.

## 8. Is the conditioning duplicated between the stages?

Yes, entirely, and it cannot be avoided by caching:

| | low-res stage | high-res stage |
|---|---|---|
| prompt text | identical | identical |
| reference pixels | 480/640 px | 1440/1920 px |
| vision tower input tokens | 3 580 | 32 460 |
| merged visual tokens | 895 | 8 115 |
| LLM sequence | 1 643 | 8 863 |

Both stages run the full vision tower and the full 64-layer LLM. Because the
pixel inputs differ, neither the visual embeddings nor the multimodal LLM states
are reusable between them. The DWD graph pays the encoder twice by design.

What *is* reusable is narrower, and it is analysed in §10.

## 9. The 18.6 % synchronization figure is a profiling artefact

Analysed on the preserved full trace
(`/home/zardoz/riverflash-h3-lab/results/profile-int8/sample-599106-0.json`,
44 MB, 153 241 events), not on its summary:

| Fact | Value |
|---|---|
| `hipDeviceSynchronize` events | 475 |
| their total duration | 49 749.4 ms |
| of which one event | **49 749.1 ms** |
| the other 474, combined | **0.283 ms** |
| largest call start | 25.87 s into a 75.62 s trace |
| its end | exactly the end of the trace |
| kernels launched inside its window | 12 150 |
| GPU-busy coverage of that window | **49.7 s of 49.7 s (100 %)** |
| total GPU-busy time | 68.9 s of a 75.2 s span |

The single large call is the **final drain at the end of the profiler scope**. Its
window is completely covered by kernels that are also counted individually, so
the "18.6 %" is the same GPU work counted twice. Avoidable synchronization
overhead in that run is **0.28 ms**, not 18.6 %.

The 474 small calls are each immediately preceded by `aten::detach` (474 of 474,
nearest preceding CPU op). They average 0.6 µs and are not worth changing.

Attribution by candidate, with that evidence:

| Candidate | Verdict |
|---|---|
| ComfyUI model prefetch | no: `queue is None` under full load; no sync in that path |
| model loading / offloading | no: the model is fully resident; no load events inside the trace |
| ConvRot quantization | no: quant kernels appear as GPU work, not syncs |
| comfy-kitchen kernels | no |
| PyTorch operations | yes, but only 0.28 ms total (after `aten::detach`) |
| LoRA hooks | no: their conversions are memcpy/allocation, not device synchronizations; the 474 small syncs follow `aten::detach` |
| profiling instrumentation | **yes: the 49.7 s boundary sync of `torch.profiler`** |

Nothing should be "optimised" on the basis of that number. Any future profiling
must either exclude the final sync from the per-op totals or state that it
overlaps kernel time.

## 10. Reusable conditioning

Three different things are easy to conflate:

| Object | Depends on | Reusable across |
|---|---|---|
| vision-tower embeddings of one image | image bytes, resize target, tower weights, dtype | **any prompt**, and across stages **only if the resized pixels are identical** |
| merged visual tokens | the above + merge config | same |
| LLM multimodal output (`cond`) | prompt text, template, token positions, all visual tokens, key strength, token-0 sink | only an identical request |

Concretely, for DWD:

- **Low-res vs high-res: nothing is reusable.** The resize differs, so the visual
  tokens differ, so the LLM output differs.
- **Across DWD windows in one batch: the vision tower is reusable, the LLM is not.**
  The four references are byte-identical, and each window uses the same
  `ref_image_size`, so the 8 115 visual tokens are the same objects. The prompts
  are not: in the IT#006 director batch the three parts carry 3 422-char and
  3 816-char prompts (2 distinct of 3), and the third part has none.
- **Across repeated executions of the same request:** reusable in principle, but
  the app runs with `--cache-none`, so ComfyUI re-executes the graph, and there is
  no conditioning cache today.

A correct cache would need, as its identity: text-encoder checkpoint hash, PLATO
key hash, prompt text, ordered reference bytes, `ref_image_size`, canvas for
`match`, dtype, device, and the token-0-sink/strength settings — and would have to
be dropped when the CLIP is unloaded. The LLM-level cache is only safe for
byte-identical requests; the visual-embedding cache is safe more often but saves
only the vision share (≈ 6 % of the conditioning cost at high resolution).

No cache is implemented. The measured evidence above is the basis for deciding
whether the visual-embedding cache is worth its invalidation surface.

## 11. What is still unknown

- The split of the 700 s between the 48 gated-delta-net prefill layers, the W4A8
  projections and the 16 full-attention layers. The cost model bounds it
  (≈ 82 / 12 / 6 by FLOPs) but only a profile can attribute time.
- Whether the W4A8 grouped GEMM achieves anything near the machine's 21–26 TOPS on
  this shape. A 25× gap is not explained by any single known factor yet.
- Whether the vision tower's per-image SDPA sequences are a material share; the
  model says 6 %, which the profile must confirm.

The isolated run in `forensics/it006/te-baseline/` exists to answer exactly
these, with the exact W3 prompt and references, no DiT, no upscaler, no decode.
