# DWD UltraFrame — install and local patch

RiverField's `h3-dwd-*` apps run the upstream node pack
[Relic-Studios/ComfyUI-DWD-UltraFrame](https://github.com/Relic-Studios/ComfyUI-DWD-UltraFrame)
(AGPL-3.0) with its `DWD_Ultraframe.safetensors` adapter.

## The ROCm patch

`dwd-ultraframe-rocm-sol-dtype.patch` applies to upstream commit **`f3eab37`**.

`dwd_runtime/sol_h3.py` feeds the H3 DiT features straight into `norm_out`. On ROCm the DiT runs
in bfloat16 while that head keeps fp16 weights, so decoding fails on a dtype mismatch. The patch
casts at that boundary; it is harmless on CUDA.

The patch modifies AGPL-3.0 code and is distributed under the same license. RiverField itself is
MIT and only references the upstream pack, it does not vendor it.

## Install

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/Relic-Studios/ComfyUI-DWD-UltraFrame.git
cd ComfyUI-DWD-UltraFrame
git checkout f3eab37
git apply /path/to/riverfield/patches/dwd-ultraframe-rocm-sol-dtype.patch

# adapter, Ref2VA int8 UNet, text encoder, video/audio VAEs, LMS upscaler
python download_models.py --comfy ../.. --all
```

Or from this repository:

```bash
./patches/install-dwd-ultraframe.sh /path/to/ComfyUI
```

## The three files the pack does not download

The validated RiverField stack replaces the pack's default text encoder and video VAE and adds the
PLATO vision key. Put these under `ComfyUI/models/` (paths are the ones the manifests expect):

| target | Hugging Face repo | source path |
|---|---|---|
| `clip_projections/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors` | `Alissonerdx/TE-PK-Minimax-H3` | `qwen3.8/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors` |
| `text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors` | `Comfy-Org/MiniMax-H3` | `text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors` |
| `vae/minimax_h3_lynnreal_light_vae_int8_convrot.safetensors` | `Comfy-Org/MiniMax-H3` | `vae/minimax_h3_lynnreal_light_vae_int8_convrot.safetensors` |

Example with the Hugging Face CLI:

```bash
hf download Alissonerdx/TE-PK-Minimax-H3 \
  qwen3.8/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors \
  --local-dir /tmp/plato
mv /tmp/plato/qwen3.8/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors \
   ComfyUI/models/clip_projections/
```

## Whisper anti-hallucination patch

`whisper-anti-hallucination.patch` applies to
`ComfyUI/custom_nodes/comfyui-whisper-large-v3-repack/nodes.py` (MIT, endman100). The pack's ROCm
transformers path ignores its own `vad_filter` option, so ambience, music and servo noise make
Whisper loop one phrase for the whole clip. The patch passes `condition_on_previous_text=False`,
`no_speech_threshold=0.6`, `logprob_threshold=-1.0` and `compression_ratio_threshold=2.4` to the
transformers pipeline. Riverfield also filters the resulting transcript (`server/transcript-sanity.ts`)
for every ASR provider, so a loop can never become dialogue even on an unpatched node.

```bash
cd ComfyUI/custom_nodes/comfyui-whisper-large-v3-repack
patch -p1 < /path/to/riverfield/patches/whisper-anti-hallucination.patch
```

## Restart

Restart ComfyUI, then RiverField (`./start.sh`). The four video apps appear in Video:
`h3-dwd-director`, `h3-dwd-ultraframe`, `h3-dwd-t2v`, `h3-dwd-i2v`, `h3-dwd-flf2v`.
The hidden `h3-dwd-build` / `h3-dwd-t2v-build` graphs are the two-step Build tier.

## Upstream

The dtype fix is worth a pull request to Relic-Studios: it changes nothing on CUDA and unblocks
ROCm. Once merged upstream, the patch can be dropped.

## Text-encoder compute patches

`production/` holds the consolidated, opt-in policy for the H3 Qwen3.5 27B text encoder.
See `docs/te-quantized-prefill.md` for the two ComfyUI gates they open.

| file | target | enabled by |
|---|---|---|
| `production/te-quantized-prefill.patch` | `comfy/sd1_clip.py` | `RIVERFIELD_TE_QUANTIZED_MM=1`, `RIVERFIELD_TE_W4A8_PREFILL=1` |
| `production/te-selective-donor.patch` | `custom_nodes/comfyui-h3-text-encoders/nodes.py` | `RIVERFIELD_TE_SELECTIVE_DONOR=1` |

Install idempotently, with `.orig-riverfield-te` backups, and `--revert`:

```bash
python3 local/patch-te-quantized-prefill.py --check
python3 local/patch-te-quantized-prefill.py
python3 local/patch-te-quantized-prefill.py --revert
```

With no environment variable set both files behave exactly like upstream. `restore-comfy.sh`
re-applies them after an update, and `runtime/gfx1151-baseline.json` fails if the marker is lost.

The other `te-*.patch` files in this directory are **diagnostic only** and are not installed by
the restoration script: `te-dispatch-probe.patch` and `te-kernel-probe.patch` (branch and backend
records), `te-layer-timing-qwen35.patch` / `te-layer-timing-plato-wrapper.patch` and
`te-cond-validation-instrumentation.patch` (timing and conditioning capture),
`te-precision-policy.patch` / `te-prefill-w4a8.patch` / `te-selective-donor-extraction.patch`
(the experimental forms superseded by `production/`). They are kept because the measurements in
`docs/te-*-results.md` reference them.
