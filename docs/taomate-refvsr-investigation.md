# TaoMate-RefVSR investigation (not integrated)

Investigation record for future reference-guided high-resolution refinement. This is **not**
integrated into Riverfield or exposed in the RiverFlash H3 profile; it is documented separately as
requested. No TaoMate weights were downloaded and no inference was run.

## What upstream provides

- Model: [`TaoLiveAIGC/TaoMate-RefVSR`](https://huggingface.co/TaoLiveAIGC/TaoMate-RefVSR) on Hugging
  Face; code: [`TaoLiveAIGC/TaoMate-RefVSR`](https://github.com/TaoLiveAIGC/TaoMate-RefVSR)
  (with a `comfyui` branch and single-GPU node; registry review v0.1.0).
- Task: reference-based **two-step video super-resolution directly to 2K**, built on
  **MiniMax-H3 Ref2VA** by the TaoLiveAIGC Team (Taobao & Tmall Group).
- Weights (`3.86 GB` total):
  - `adapter.safetensors` — RAW generator LoRA, rank/alpha **128**, 416 FP32 tensors.
  - `upsampler.safetensors` — paired latent upsampler, 326 FP32 tensors, adapted from
    [LBH-123-AI's 3D latent upsampler](https://github.com/LBH-123-AI/Comfyui_Minimax_h3_latent_Upscaler)
    (MIT attribution in third-party notices). The adapter and upsampler are a matched pair.
  - `config.json` — base-model revision and inference defaults.
- Base model: MiniMax-H3 **Ref2VA** base components from
  `MiniMaxAI/MiniMax-H3` revision `12253298adb81e36757eabebb81d2ba1c0cc70cc` (the existing Ref2VA
  folder can be reused; a fresh base download is ~144 GB).
- License: MiniMax H3 Community License with territorial/use restrictions; the public release notice
  says academic research and demonstration, no commercial use under its release notice. The base
  weights and third-party notices carry their own terms. Any future integration must re-check these
  terms before use or redistribution.

## Architecture and inference recipe

According to the model card, upstream Tela's native port and the local Tela reference tree:

- The input video is encoded into H3 video latents at its source resolution. The paired 3D
  spatial-residual latent upsampler lifts the latent grid temporally/spatially (3D residual blocks,
  temporal convolutions, spatial-residual pointwise path); no separate pixel upscaler is used.
- The H3-Ref2VA DiT with the rank-128 RefVSR adapter then performs **two Euler refinement steps**
  (default noise strength/sigma `0.5`, locked audio, optional `:steps=1|2` in Tela) at the target
  resolution, conditioning on the prompt and up to four reference images in prompt order. An
  optional **HD opening frame** (`--hd-reference` / matching first frame) guides the first frame.
- The result is decoded back to pixels at the target scale. The model card lists scales `2`, `3`,
  `4` (examples: 720p → 2K 2×, 480p → 2K 3× at `2560×1440`, 24 fps). Audio is preserved/locked.
- Prompts are content-specific and name `<Picture N>` roles; references should be clear and matched
  to the video content. The public code denoises the complete clip per step without 3-second
  generation windows or generated-frame feedback, so full-clip memory grows with length/resolution.
- Reported upstream performance (RTX 4090/3090, CUDA): Tela native 73 frames
  `576×1024 → 1152×2048` 2K in **32.6 s** total (`0.76 s` lift, `18.3 s` DiT) on RTX 4090 and
  **73.1 s** on RTX 3090, `11.13 GiB` peak with `--vram-budget 12gb`. The single-GPU ComfyUI
  workflow measured `19.20 GiB` GPU and `50.23 GiB` host RSS peak for 121 frames 480p → 2K on a
  Linux test. These are CUDA/ComfyUI measurements, not measurements on `gfx1151`.

## State in the local RiverFlash/Tela tree

The upstream Tela tree already contains the TaoMate-RefVSR host pipeline and CLI surface, and the
`hip/` port retains most of it as HIP source:

- `hip/engine/src/models/h3/options.cpp` parses `--latent-upscaler`, including `refvsr` mode and
  `:denoise` / `:steps`.
- `hip/engine/src/models/h3/pipeline/upscale.cpp` contains the `refvsr_sigma_schedule`,
  canvas/framing preservation, standalone `--canvas` / `-i` path, audio lock, `visual_aug=0.999`,
  and automatic mode selection for spatial-residual checkpoints.
- `hip/engine/src/models/h3/latent_upscaler.cpp` + `latent_upscaler_kernels.cu` contain the
  hipified weight loading, renorm/unrenorm, temporal/spatial depthwise convolutions, residual blocks,
  streaming ring and BF16 conv path.

The concrete `gfx1151` blocker is the BF16 `kt=3` 3D convolution used by the latent upscaler
(`conv_in`, `conv_out` and all residual blocks call `conv::conv3d_bf16` with `kt=3`, temporal
kernel 3, optional causal cache). The HIP `conv3d_bf16_hip.cpp` currently implements only the `kt=1`
path needed by RelayVSR and fails explicitly for `kt=3`; upstream's CUDA implicit-GEMM kernel in
`native/src/kernels/conv/conv3d_bf16.cu` is the reference to port for temporal `kt=3` support.
Additional work would include:

1. Implement and validate BF16 `kt=3` Conv3d (layouts, temporal slab/padding, cache/replicate
   semantics, bias/residual), plus check the hipified latent-upscaler kernels against CPU oracles.
2. Obtain and verify the paired `adapter.safetensors`, `upsampler.safetensors` and `config.json`
   (MiniMax H3 Community License), plus the matching H3 Ref2VA base checkpoint; check whether the
   INT8 ConvRot Ref2VA checkpoint (`minimax_h3_ref2va_pruned_int8_convrot.safetensors`, present in the
   local model directory) is compatible with the RAW FP32 rank-128 adapter or requires a conversion
   path. The local FL2VA INT8 ConvRot checkpoint is not a substitute for the Ref2VA base.
3. Validate memory/time on the 128 GB unified-memory `gfx1151` host: standalone `--canvas` at
   480p→2K and 720p→2K, full-clip vs slabbed streaming, audio/frame preservation, and chained
   generation + latent refinement.
4. Only if all of the above pass, expose a separate explicit Riverfield profile with honest
   capabilities and model/license metadata. Do **not** silently merge it into the validated
   H3 DWD/Spark or RelayVSR profiles, and do not redistribute the weights.

## Recommendation

Keep TaoMate-RefVSR out of the validated RiverFlash H3 profile for now. Treat it as a future,
separately licensed reference-guided refinement backend after BF16 `kt=3` Conv3d and kernel
validation; RelayVSR x2/x4 remains the validated pixel upscaler for the current integration.
