# Short H3 Ref2VA comparison: original vs optimized vs VLM budgets

Prepared 2026-12-12, corrected against `apps/h3-dwd-ultraframe/workflow.api.json`. **Not
executed.** No clip has been rendered.

## 1. The pipeline that must be preserved

The app is the **2+1 DWD UltraFrame** graph, not a single-pass sampler:

| node | role |
|---|---|
| 8 | `DWDUltraFrameConfig` — preset, mode, frames, both sigma schedules |
| 13 | low-resolution `MiniMaxH3ReferenceToVideo`, `ref_image_size=match` |
| 18 | low-resolution `SamplerCustomAdvanced` |
| 19 | `MiniMaxH3LatentUpscaleWithModel` — **required stage, kept in every arm** |
| 14 | high-resolution `MiniMaxH3ReferenceToVideo`, `ref_image_size=max` |
| 22 | high-resolution `SamplerCustomAdvanced` |
| 23 | `DWDUltraFrameDecode` — direct-pixel decode |
| 24 | `VAEDecodeAudio` |
| 25 / 26 | `CreateVideo` (24 fps, no re-encode) / `SaveVideo` (h264) |

An earlier revision of this document said there was no upscaler. That was wrong: node 19 is
part of the validated pipeline and stays.

## 2. Frozen settings

- **Preset:** the landscape preset, not the workflow's portrait default —
  `Landscape 1080p (1920x1088 <- 1344x768)`, i.e. stage 1 at 1344×768, stage 2 at 1920×1088.
- **Mode:** `2+1 Fast (3 steps — Recommended)`; sigmas come from node 8's two schedules.
- **Frames:** 22, the shortest point on the H3 grid the DWD config snaps to
  (`22, 39, 56, 73, 124, 192, 243, 362`), with `snap_valid_frames=true`.
- **Seeds:** fixed and frozen — 4015 (stage 1) and 4016 (stage 2).
- **Sampler:** `euler` (node 15) for both stages, via `BasicGuider` (17, 21).
- **Adapter:** `DWD_Ultraframe.safetensors`, strength 1.0, `shift_video=12`, `shift_audio=6`,
  `dense_blocks="0, 1"`, `sparse_tau=1.0`, sparse attention disabled in the loader.
- **SLA:** `H3SLAAttentionROCM`, sparsity 0.8, block size 64, `min_seq_len=8192`,
  `protect_audio=true`, `enabled=true`, `dense_backend=comfy_kitchen`,
  `disable_fp16_accum=true`, motion stabilisation off.
- **Models:** `minimax_h3_ref2va_pruned_int8_convrot.safetensors`,
  `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`, PLATO key
  `minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors` (strength 1.0, token-0 sink on),
  `minimax_h3_lynnreal_light_vae_int8_convrot.safetensors`,
  `minimax_h3_audio_vae_fp32.safetensors`, `h3_upscaler_lms_v0.1.safetensors`,
  `DWD_Ultraframe.safetensors`.
- **References, prompt, canvas aspect:** the four SHA-verified W3 references and the W3
  prompt, unchanged.

## 3. Arms

| arm | text-encoder policy | high-res conditioning node 14 |
|---|---|---|
| A | original (all switches off) | native `ref_image_size=max` |
| B | `RIVERFIELD_TE_QUANTIZED_MM=1`, `RIVERFIELD_TE_W4A8_PREFILL=1`, `RIVERFIELD_TE_SELECTIVE_DONOR=1` | native `ref_image_size=max` |
| C | same as B | `RiverFieldH3Ref2VAVlmBudget`, `ref_image_size=max`, `vlm_ref_size=768` |
| D | same as B | `RiverFieldH3Ref2VAVlmBudget`, `ref_image_size=max`, `vlm_ref_size=512` |

Only node 14 changes between B/C/D. Node 13, the low-resolution sampler, the upscaler (19),
both sigma schedules, the seeds, the decoders and the encoder settings are byte-identical
across arms.

Measured conditioning cost behind the arms (from `docs/vlm-budget-results.md`): high-res
conditioning 278.6 s at native max, 114.9 s at 768, 72.4 s at 512.

## 4. Metrics

Identity fidelity (subject vs references), object detail, spatial consistency, motion,
temporal stability, audio integrity. A–B isolates the compute policy; B–C–D isolates the
vision budget. Every judgement is comparative at identical settings, not an absolute score.

## 5. Cost and safety

Four short generations at 1920×1088, 22 frames, sequential, with the diagnostic lease, the
2 s resource sampler, the pressure cancel and the stall watchdog. Stop on pressure or a fatal
HIP error and keep the partial output. DiT loading and sampling are exactly what this
comparison needs.

## 6. Boundaries

- **Not IT#006.** A fresh minimal comparison; no resumption, no reuse of its state.
- No quality claim before the clips exist.
- If A and B are indistinguishable and C/D hold identity and motion, the policy can be
  proposed for adoption; otherwise the vision budget stays experimental.

## 7. Readiness

The consolidated patches are installed and inert (`patches/production/`,
`local/patch-te-quantized-prefill.py`). The VLM-budget node exists in the repository pack and
must be linked with `./local/restore-comfy.sh --dev` for arms C and D; the installed registry
pack 1.0.0 does not contain it. The generation requests stay unbuilt until this plan is
authorized, because they depend on the app's node graph, not only on numbers.
