# Decoupling the VAE and VLM reference resolutions

Prepared 2026-12-12. Source analysis and CPU token arithmetic. No GPU run, no
package activation, no change to the native node.

## 1. The conditioning contract

`MiniMaxH3ReferenceToVideo` currently resizes each reference **once** and uses that
tensor twice:

```python
resized = _resize(img[:1], tw, th, "disabled")   # nodes_minimax_h3.py:389
ref_items.append({"type": "image", "data": resized})   # -> the text encoder
z = vae.encode(resized)                                # -> the reference latent
```

The two consumers end up in **different segments** of the same conditioning:

| | text encoder side | VAE side |
|---|---|---|
| payload | `cond` rows + `minimax_token_tags` | `minimax_refs[i] = {kind, latent_h, latent_w, latent}` |
| how it reaches the DiT | `payload["text_token_tags"]`, packed text segment | `payload["refs"]`, packed `ref_img` segment |
| spatial grid | Qwen vision grid: `H/16`, `W/16` patches, merged 2×2 | latent grid: `H/16`, `W/16`, after the 3D VAE |
| positions | multimodal RoPE from the vision grid | `PackedLayout` from the latent shape |

`PackedLayout` is built as
`PackedLayout(cross_attn.shape[1], …, refs=payload["refs"])`
(`comfy/model_base.py:2308`): the text length comes from the conditioning, and
each reference contributes its own `latent_h × latent_w`. **There is no check,
anywhere, that the number of vision rows equals a reference latent's spatial
size**, and no shared index between a vision row and a latent cell. The tags are
recomputed from the vision spans that actually exist.

So the two grids are **architecturally independent**. What is *not* independent is
meaning: the text encoder would describe a smaller picture than the one the DiT
denoises from.

## 2. Ordering, tags and PLATO

The pieces that must stay exact, and do:

- **reference order**: `ref_items` and `ref_blocks` are appended in the same loop,
  in request order (images, then videos with their `<Audio j>` label immediately
  before, then standalone audio). Only `ref_blocks` reaches the layout; the audio
  entries in `ref_items` never enter the VLM.
- **ordinals**: `<Picture i>` is derived from the position in `ref_items`, not from
  a pixel size; changing the VLM resolution changes nothing about numbering.
- **modality tags**: `minimax_token_tags` marks image spans 0 and text 1, computed
  from the vision spans in the presentation. Fewer visual tokens means a shorter
  run of 0s, still aligned with the rows that remain.
- **PLATO**: `apply_platos_key` projects every row of the final conditioning; the
  token-0 sink re-anchors row 0 only. Both operate row-wise, so they survive a
  shorter vision span unchanged.
- **positional information**: the vision RoPE comes from the VLM's own grid
  (`qwen2vl_mrope_position_ids`), so a smaller VLM image yields a self-consistent
  smaller grid. The DiT's positions come from `PackedLayout`, which is derived from
  the latent shapes and is untouched.

The only structural requirement is that **the same `ref_items` list that produced
the conditioning produced the latents**: if a reference were dropped from one list
and not the other, ordinals and `refs` would desynchronise. The experimental node
keeps the two lists built in the same loop.

## 3. The experimental node

`comfy-nodes/riverfield-comfy-nodes/nodes/h3_vlm_budget.py`
(node id `RiverFieldH3Ref2VAVlmBudget`, display "MiniMax H3 Ref2VA (VLM budget)").

- mirrors the native schema and adds one combo, `vlm_ref_size`:
  `same | 512 | 768 | 1024 | 1280` (short edge for the VLM copy, never upscaling);
- the VAE keeps `ref_image_size` (`match` / `max`) exactly as today, so the
  reference latents are unchanged;
- `ref_items` gets a second resize; `ref_blocks` keeps the first;
- if the VLM resize would be larger than the VAE one, it falls back to the VAE
  tensor (never more pixels for the text encoder than for the VAE);
- reuses the native helpers (`_resize`, `_empty_av_latent`, `_encode_ref_audio`,
  `CANVAS_MULTIPLE`, `REF_IMAGE_SHORT_EDGE`) so the shared half cannot drift;
- diagnostic lines are guarded: the node works without the RiverField
  conditioning-diagnostics patch installed;
- reference **videos are not supported** (the native coupling between sampled
  frames and VAE frame blocks is not something to guess at). Audios are.

The native node and every app default are untouched. The pack must be reinstalled
for the node to appear, which is not done.

## 4. Expected token budgets

Four W3 references, VAE fixed at `ref_image_size=max` (1440×1440 ×3, 1920×1088),
from `local/te-token-math.py --vlm-short-edge`:

| VLM budget | vision-tower tokens | merged visual | total sequence | vs baseline |
|---|---:|---:|---:|---:|
| `same` (today) | 32 460 | 8 115 | **8 863** | 100 % |
| 1280 | 27 360 | 6 840 | 7 588 | 86 % |
| 1024 | 19 456 | 4 864 | 5 612 | 63 % |
| 768 | 10 944 | 2 736 | 3 484 | 39 % |
| 512 | 4 864 | 1 216 | **1 964** | **22 %** |

The low-resolution stage of the same graph uses 895 visual / 1 643 total, so a
VLM budget of 512 lands just above it while the reference latents keep their
1440×1440 and 1920×1088 detail (90×90 and 68×120 latents).

**Stock-node comparison, as a separate experiment (C′).** Setting the native node to
`ref_image_size=match` **at the high-resolution canvas** does not give 895 tokens:
`match` scales to the generation's pixel area, so at 1280×704 it yields
960×960 / 1248×704 references, i.e. **3 558 visual tokens and a 4 306 sequence**
(prompt 716 + template 36 + 3 558 − 4). The VAE latents become 60×60 and 78×44
instead of 90×90 and 68×120. It is a cheaper experiment than B and a different one
from C: it changes both halves, and its result cannot be attributed to token
reduction alone.

## 5. Risks, stated plainly

1. **Semantic split.** The DiT denoises from a 1440-px latent while the text
   encoder was shown a 512-px version. Nothing in the architecture objects, but
   the model was trained with both halves at one resolution. Quality is unknown
   and cannot be asserted from token counts.
2. **Downstream preprocessing.** `preprocess_text_embeds` (condition projection +
   token refiner) runs self-attention over the text rows. A shorter sequence
   changes its output beyond simply having fewer rows.
3. **PLATO key calibration.** The key was fitted on Qwen features at the
   resolutions of its calibration set; a much smaller VLM image is out of that
   distribution.
4. **No upscaling.** A budget below the source short edge only downscales; a source
   already smaller than the budget keeps its size, so budgets are not exact.
5. **Identity details.** Eyes, small props and text are exactly what a 512-px
   reference loses. This is the first thing to review in the comparison, not a
   metric.

## 6. Experiments

Every run has its own identity; none may combine the LoRA cache, native-BF16 SLA,
CodecOPSD or a precision change.

**A — low-resolution conditioning only.** Native node, `ref_image_size=match`,
canvas 640×352, the four W3 references. Expected 895 visual / 1 643 sequence. The
warm baseline and the cheapest check that the harness works.

**B — high-resolution conditioning only.** Native node, `ref_image_size=max`,
canvas 1280×704. Expected 8 115 visual / 8 863 sequence, VAE latents 90×90 and
68×120. This is the 722 s datum reproduced in isolation.

**C — decoupled VLM budget.** The experimental node, VAE `max`, VLM short edges
512 / 768 / 1024. Same prompt, same references, same PLATO key, same dtype. Compare
against B token-for-token (`stage=image` must show the VAE `resized=` unchanged and
a new `vlm_size=`), then review identity, hands, props and any on-screen text in
the resulting videos.

**D — profiling only.** Gated DeltaNet and W4A8, on the B graph, with a profiler.
See §7.

The stock `match`-at-high-res experiment is a **C′**: useful, cheap, and not
evidence for the decoupling.

Acceptance for C is not a claim of preserved quality. It is: the token counts match
the table, the VAE latents are unchanged, nothing falls back to the native path,
and a human review finds the references still usable. If any of those is not true,
the node is not adopted.

## 7. What this does not explain

Reducing the VLM budget reduces work; it does not explain why the current forward
runs at ~0.78 TFLOP/s. That question stays independent (step D) and is summarised
in `docs/qwen-prefill-audit.md`.
