# CodecOPSD audit — does it solve our high-resolution conditioning bottleneck?

Audit date 2026-12-12. Source read from a shallow clone of `Kiteretsu77/CodecOPSD` at commit
`c714689fb1eebf7ebde8302409fc18796b65e312` (2026-12-10), CPU-only measurements with the system ffmpeg. No GPU run, no package installed, no workflow changed.

Short answer: **no, not as shipped, and not on still references.** Two blockers
are hard (the VLM copy rejects our text encoder, and the pruning barely fires on
pictures), and the 70 % headline is a video number that does not transfer.

## 1. What the implementation actually does

### 1.1 Mask generation (`comfyui/codecopsd_lib/codec_pruning/codec.py`)

1. The reference is converted to `uint8` RGB host frames (`to_rgb24`) and encoded
   with **x264** through ffmpeg, with fixed settings from
   `configs/codec_pruning.yaml`:
   - pictures: `superfast`, `crf 35`, `gop 1`, `yuv444p`,
     `keyint=1:min-keyint=1:scenecut=0:bframes=0:ref=1:aq-mode=0`;
   - videos: `ultrafast`, `crf 33`, `gop 250`.
2. The bitstream is decoded by a **patched FFmpeg** (`codecopsd-codec`) that
   returns, per 16×16 macroblock, the motion vector, the luma residual and the
   skip flag.
3. Per token (32×32 px): `max` motion over its four macroblocks and the summed
   residual, divided by 1024. Skipped macroblocks count as zero.
4. Decision, pictures (`t=1`): **residual only**, because an intra frame has no
   motion.
   `keep = residual > 1.5 × sqrt(1024 / max(1024, min(H, W)))`.
5. Decision, videos: `keep = motion ≥ 4.0·sqrt(area/(480·640))` **or** the residual
   rule; `priority` mode instead drops an exact share, ranked by
   `r × (1 + 1.0·m)` over residual and motion percentile ranks.
6. VLM mask:
   - video → the transformer's mask itself;
   - picture → `threshold(scale=0.25) | transformer_mask`
     (`vlm_drop.picture_threshold_scale: 0.25`). **The VLM keeps a superset of the
     DiT tokens** — the picture path deliberately prunes much less for the VLM.
7. At least one token is always kept.

Two consequences that matter before anything else:

- **The vision tower still processes every pixel.** `vlm.py::build_image_inputs`
  runs `qwen.visual(...)` on the full patch set, merges 2×2, and only then drops
  rows: `embeds[:, rows]`, `position_ids[..., rows]`, `deepstack = [d[keep] …]`,
  `tags = tags[rows]`. Pruning saves the **language-model prefill** and the
  **DiT condition rows**, not the tower.
- **Pictures are threshold-pruned, never priority-pruned.** `_prune` applies
  `drop` only when `t > 1`. The published 70 % comes from `video_drop: 0.70`,
  i.e. reference *videos*.

### 1.2 What is executable where

| Piece | Requirement | This machine |
|---|---|---|
| mask decision, ranking, thresholds | pure NumPy/torch, CPU | fine |
| x264 encode | ffmpeg with libx264 | `/usr/bin/ffmpeg` 8.0.1, libx264 present |
| residual/motion reader | **`codecopsd-codec`, a compiled wheel** (`cp310-abi3-linux_x86_64`), no source in the repo | not installed; installing is out of scope |
| VLM encode (`vlm.py`) | reimplements ComfyUI's MiniMax H3 VLM for the **stock 50-layer** model | **incompatible, see §3** |
| DiT side (`patch.py`) | ComfyUI `set_model_patch_replace`, `AttentionTensorContainer`, `linear_input_act`, `rms_rope_split_half_` | all present in 0.47.0 |

The reader is the only closed component, and it is the one that produces the
official numbers. Without it the mask can only be approximated (§2).

### 1.3 What the ComfyUI port preserves

- Kept rows keep their **absolute multimodal RoPE positions**
  (`pruned_layout` indexes `full.position_ids[keep]`), their `minimax_token_tags`
  and their deepstack features.
- The DiT condition rows are dropped by the **same** `text_rows` mask the VLM used
  (`codecopsd_info` → `DropWrapper`), so the two sides stay consistent.
- The LoRA acts on reference rows only, in `qkv`/`out` and `fc1`/`fc2`
  (`_attention`, `_mlp` in `patch.py`), via `set_model_patch_replace(...,
  "dit", "double_block", i)`.

## 2. Measured token reduction on our four references

Because the official reader is unavailable, `local/codecopsd-proxy-mask.py`
reproduces the **encoding pipeline** exactly (same x264 settings, same token grid,
same thresholds) and substitutes the **decoded residual** for the coded residual.
Decoded error is smoother and generally smaller than the coded residual, so
absolute keep rates are indicative, not official. The threshold curve below shows
the sensitivity, and the conclusion holds across a 2× error either way.

High resolution (`ref_image_size=max`), the W3 references:

| Image | Encoded | Tokens | DiT kept | VLM kept |
|---|---|---|---|---|
| 1 | 1440×1440 | 2025 | 1273 (62.9 %) | 1835 (90.6 %) |
| 2 | 1440×1440 | 2025 | 921 (45.5 %) | 1816 (89.7 %) |
| 3 | 1920×1088 | 2040 | 1874 (91.9 %) | 2039 (100 %) |
| 4 | 1440×1440 | 2025 | 729 (36.0 %) | 1944 (96.0 %) |
| **total** | | **8115** | **4797 (59.1 %)** | **7634 (94.1 %)** |

Low resolution (`match`, 640×352): DiT 608/895 (67.9 %), VLM 852/895 (95.2 %).

Threshold curve, pooled over the four images (share of tokens kept):

```text
>0.10  99.4%   >0.375 90.1%   >1.0 63.8%   >2.0 52.6%
>0.25  96.6%   >0.50  83.0%   >1.25 59.8%  >3.0 38.7%
                >0.75  71.0%   >1.50 57.3%  >4.0 26.0%
```

Residual percentiles: p10 0.38, p25 0.65, p50 2.24, p75 4.09, p90 5.74.

**Resulting conditioning sequence, if this were enabled at high resolution:**

```text
text + template      752
+ VLM-kept visual  7634
- 4 placeholders    -4
=                    8382   (vs 8863 today, -5.4 %)
```

A 5.4 % token reduction cannot explain, and would barely dent, a 700 s encode.

**Spatial distribution.** The DiT mask is content-dependent, not uniform. The four
images keep 36 %, 46 %, 63 % and 92 % respectively; the 92 % one is a dense
1920×1088 scene. Per-quadrant keep rates (top-left → bottom-right) and the mask
previews in `forensics/it006/codecopsd/` show what goes: flat walls, sky and
out-of-focus background survive least, textured subjects survive most. On image 2
the dropped quadrants are 0.12 and 0.16 — mostly empty background. On image 4 the
whole bottom half is 0.20–0.28. **Eyes, hands and prop details sit in high-residual
regions by construction** (that is what a codec spends bits on), but this is a
statistical argument, not a verification, and it is the one thing that must be
checked visually on our own renders before any adoption.

**CPU pruning cost**: 0.10–0.13 s per 1440/1920 picture with the system ffmpeg,
0.45 s for all four, running three at a time in the official thread pool and
overlapped with the reference VAE encode. It is not a bottleneck.

## 3. Compatibility with our stack

### 3.1 Hard blockers

| # | Blocker | Evidence |
|---|---|---|
| 1 | **`vlm.py` rejects our text encoder.** `check_clip` requires `type(qwen).__name__ == "MiniMaxQwen3VL"`, `len(layers) == 50`, layer 0 `self_attn.q_proj.out_features == 64*128` | our TE is a 64-layer hybrid: 48 `linear_attn` (GatedDeltaNet) + 16 `self_attn` at 96×128, hidden 5120. Layer 0 has no `self_attn` at all. `ValueError` on the first call |
| 2 | **The PLATO wrapper is bypassed.** The encode node calls `vlm.encode(...)` → `_encode_token_weights` → the inner `SDClipModel` directly, never `clip.encode_from_tokens_scheduled` | `nodes.py:186`, `vlm.py:100-136`. That skips `apply_platos_key`, the token-0 sink, forced segmentation, char-overlap and the bundled TE/vision LoRA hooks |
| 3 | **The `check_clip` guard would also reject the stock CLIP once PLATO is loaded**, because the patch changes the module identity the guard inspects | same code path |

Blocker 1 and 2 are the same problem seen twice: CodecOPSD ships a *copy* of the
stock VLM encode to be able to drop rows, and our production conditioning does not
run the stock VLM encode.

### 3.2 Compatible, with care

| Component | Verdict |
|---|---|
| Qwen 3.8 27B W4A8 ConvRot | the LoRA path is cast-aware (`comfy.ops.manual_cast`), shapes are read from `dm.blocks`; mechanical fit only, blocker 1 still applies to the VLM |
| `PlatosKeyPatchCLIP` | incompatible with the encode node as written (blocker 2) |
| DWD UltraFrame adapter | **no mechanical conflict**: DWD installs an `OUTER_SAMPLE` wrapper only (`dwd_runtime/minimax_h3_dwd.py:81`), it does not replace `dit.double_block` |
| `riverfield-sla-attention` | **compatible**: `patch.py::_attention` calls `optimized_attention(..., transformer_options=to)`, and ComfyUI reads `to["optimized_attention_override"]`, which is exactly where our SLA node installs its override (`sla/patch.py:1170`) |
| comfy-kitchen Sol-Attn HIP | unaffected; the LoRA runs before attention dispatch |
| two-stage DWD 2+1 | the encode node would have to replace **both** conditioning nodes, and its default `picture_size` (short edge 1024–2048) would change our low-res stage from 480/640 to ≥1024; only `Official setting` preserves current semantics |
| native audio | untouched; the LoRA has no audio rows |
| 4 references + identity | mask is per image and independent per reference; no cross-reference interaction |

### 3.3 The risk that matters most

The CodecOPSD LoRA is an **on-policy distillation** adapter trained on top of the
Pika H3 Flex 6-step Ref2VA path. Our DiT runs a different schedule (DWD 2+1 steps)
with a **different adapter** (`DWD_Ultraframe.safetensors`). Both write into the
same blocks; the LoRA's reference-row deltas were never trained with the DWD
adapter active, and the token pattern the LoRA expects is produced by the codec
mask, which on our pictures is ~41 % DiT / ~6 % VLM rather than the 70 % it was
trained on. Combining them is out of distribution in two dimensions at once.

Patch order (`LoRA after the other LoRAs, after sparse attention`) is respected on
paper, but `set_model_patch_replace` has one slot per block: any other pack using
it (KJNodes' MiniMax nodes do) silently loses.

## 4. What CodecOPSD would and would not fix

| | CodecOPSD, our pictures | CodecOPSD, video references |
|---|---|---|
| vision tower | unchanged (all pixels) | unchanged |
| VLM prefill (our 700 s) | **−5.4 %** | −70 % |
| DiT condition rows | −41 % | −70 % |
| quality | needs the LoRA, which needs a VLM port | trained setting |

So on still references it is not a solution to the conditioning bottleneck; it is
a modest DiT-side saving. The 1.9× denoising and 3× total figures come from video
references with priority drop plus the Pika 6-step graph, neither of which is our
case.

## 5. Proposed validation, not executed

Keep every identity separate. Each run pins its environment explicitly.

**A — baseline (already prepared).** `forensics/it006/te-baseline/`: current
production TE + PLATO key, four references at `max`, sync off, no LoRA cache. This
is the denominator.

**B — pruning only, same encoder.** Only meaningful after a VLM port (blocker 1)
or by computing the masks offline and dropping rows in a *local* copy of the
conditioning. It must use the same prompt, references, PLATO key and dtype as A.
Success criterion: token counts match §2 and the conditioning stays within a
pre-declared distance of A on held-out prompts. It cannot be run on our TE today.

**C — full CodecOPSD Ref2VA.** Stock 50-layer VLM + Pika LoRA + CodecOPSD LoRA,
SLA off (their graph is dense), then SLA on. This validates the *port*, not our
stack. It requires the closed reader, the 47 GB of models and a GPU budget; it
also requires accepting a different text encoder, which changes the conditioning
semantics and the identity of every result.

**D — CodecOPSD + DWD two-stage.** Only if C is stable and the port exists. Then:
two encode nodes (low/high), `picture_size=Official setting`, LoRA after the DWD
adapter in the node chain, SLA on. Expected gain: the DiT-side row reduction
(≈41 % of reference rows, a few percent of the DiT sequence); the conditioning
step stays as slow as A.

Not part of any run: the BF16/FP16 Sol-Attn benchmark stays independent and is
not combined with CodecOPSD.

## 6. Gated DeltaNet and the low effective throughput

CodecOPSD does not touch this. The audit so far:

- `torch_chunk_gated_delta_rule` (`qwen35.py:283`) upcasts q, k, v, beta and g to
  **float32** and runs two Python loops: 63 triangular-solve steps, then
  `ceil(S/64)` chunk iterations of ~10 small ops each.
- At S=8863 that is 139 × 48 = **6672 iterations, ~67 000 launches**; at S=1643,
  26 × 48 = 1248 iterations. Launch arithmetic (~10–50 µs each) predicts **under
  ten seconds**, so the loop is a shape problem, not the 700 s.
- `comfy_kitchen` (0.2.42) exposes **no chunked prefill kernel**: only
  `gated_delta_decode_fused`, `gated_delta_decode_deferred`,
  `deltanet_conv_step[_deferred]`. There is nothing to switch to in-place.
- The W4A8 path (`comfy/ops.py:1615-1660`) quantizes the **activation** per call
  (`QuantizedTensor.from_float`) and then dispatches a grouped int4 GEMM through
  the `QuantizedTensor` layout. The DiT's measured 21–26 TOPS is on a different
  kernel (`gemm_wmma_kernel<MmaInt8,…>`), so it does not transfer.
- The RiverFlash lab never profiled the text encoder: its GEMM work
  (`h3gemm_shim`, `validate_h3_gemm`) targets the DiT.

Conclusion: the 0.78 TFLOP/s is real and unexplained by any single source fact
found so far. The next step is the profiler run in the validation plan, not a
kernel.

## 7. Diagnostic runner hardening (`local/run-te-conditioning.py`)

The 0955711 version only checked three keys. It now:

- verifies every reference by **SHA-256** before submission, and re-verifies the
  copy after upload;
- takes the **exclusive lifecycle lock** (`/tmp/opencode/riverfield/services.lock`,
  the same flock `service-lifecycle.sh` uses) and refuses if it is held;
- preflights the **gateway admission** endpoint and the **worker identity,
  environment and queue** (exclusive GPU ownership: any running or pending prompt
  aborts the run);
- samples RAM free, GTT and worker RSS every 2 s into `samples.csv`;
- cancels after **three consecutive** samples below 15 GB free RAM or above 70 GB
  GTT, never on a single spike;
- enforces an explicit timeout with cancellation;
- reconciles the terminal state for up to 60 s after a cancel and records
  `unreconciled` rather than pretending;
- installs SIGINT/SIGTERM handlers that cancel the prompt, and writes
  `prompt-id.txt` immediately so a later process can cancel an orphan;
- writes a durable run directory under `out/diagnostics/te-baseline-<stamp>/`
  (`run.json`, `samples.csv`, `prompt-id.txt`, the `[cond]` lines).

Against the current worker it still refuses, correctly: the two environment
switches need a restart, which is not authorised yet.

## 8. Repository privacy

- `ai-joe-git/ComfyUI-H3-Text-Encoders` is **PUBLIC**, created 2026-12-12 18:55Z,
  a fork of `alisson-anjos/ComfyUI-H3-Text-Encoders`.
- Its `main` is unchanged at the upstream commit `8a38d36`; only the branch
  `riverfield/te-lora-cache` differs, by three files
  (`lora_cache.py`, `nodes.py`, `tests/test_lora_cache.py`, +437/−28).
- A scan of that diff for credentials, tokens, absolute home paths and private
  artifact names found nothing (the only hit was the identifier
  `_H3_TOKEN0_SINK_CACHE`).
- Visibility was not changed and the fork was not deleted.

## 9. Recommendation

Do not adopt CodecOPSD for the conditioning bottleneck. Two independent reasons:
it cannot run on our text encoder without a port that would bypass PLATO, and on
still references its VLM path removes about 6 % of the visual tokens.

It remains interesting for a **video-reference** workload, where its 70 % drop is
the trained setting, and for the **DiT condition rows** even on stills (~41 %).
Both would need the VLM port first, and that port is a larger change than the
problem it solves today.

The 700 s stays with the Gated DeltaNet / W4A8 forward until the profiler run says
otherwise.
