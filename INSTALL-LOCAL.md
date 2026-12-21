# RiverField on this machine (local installation)

RiverField runs on top of **your** ComfyUI ROCm, not on Modal.

| Item | Value |
|---|---|
| ComfyUI | `/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI` (0.44.0, gfx1151) |
| venv | `/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101` (torch 2.14 + ROCm 10.1) |
| Models | `ComfyUI/models` (yours) |
| Backend | `:8189` ComfyUI · `:8190` comfy-api-proxy · `:8000` gateway (see `/tmp/opencode/riverfield/ports.env`) |
| Web | `:3000` |
| Console | `:8790` RiverFlash Console (`/home/zardoz/riverflash`, `RIVERFIELD_CONSOLE_DIR`, started/stopped by this checkout) |
| Directory | `/home/zardoz/freefield` |

## Starting

```sh
cd ~/freefield
./run-backend.sh        # terminal 1: ComfyUI + proxy + gateway (Ctrl+C stops everything)
./run-web.sh            # terminal 2: http://127.0.0.1:3000
```

From the command line, without a browser:

```sh
npm run apps                                            # list of the 152 apps
npm run app -- create-image --set prompt="..."          # one generation
npm run app -- video --file image=photo.jpg --set duration=5
```

## What was adapted for this machine

1. **`run-backend.sh`** reuses the venv and flags from `15_RUN_COMFYUI_ROCM101.sh`
   (`--dont-upcast-attention --cache-none`) and adds `--use-split-cross-attention`:
   on ROCm 10.1 / gfx1151, SDPA crashes on the **gemma4-12b encoder of LTX-2.5**
   (`hipErrorProfilerNotInitialized`). Split attention avoids that kernel.
   Measured cost on create-image: 70.6 s vs 71.1 s → negligible.
   Your own `15_RUN...` script is not modified: your usual launches keep
   PyTorch attention by default.

2. **Symlinks** (not a single byte re-downloaded) in `ComfyUI/models`:
   - `diffusion_models/flux3-image-klein-int8-convrot.safetensors`
     → `flux3_image_klein_sd_int8_convrot.safetensors` (same file as on HF)
   - `text_encoders/qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors`
     → `qwen3.5_9b_flux3_prompt_upsampler_int8_convrot.safetensors`
     (same model, int8 quant instead of w4a8: +3 GB of VRAM, correct output)
   - `diffusion_models/minimax_music3_dit_fp16.safetensors`
     → `minimax_music3_dit_int8_convrot.safetensors`

3. **Custom nodes added** to `ComfyUI/custom_nodes`:
   - `ComfyUI-LTXVideo` @ 44c8a36 (Lightricks) — LTX/VFX video apps
   - `ComfyUI-CrossViewWarp` @ fbb1e93 — `reshoot` app
   - `LTX-2.5-Director` @ 17aa8bc3 (CGlide, 2.5 build of WhatDreamsCost's LTX Director),
     patched by `local/patch-ltx-director-iclora.py` — `ltx-director` app
   - `riverfield-comfy-nodes` (source `comfy-nodes/riverfield-comfy-nodes`, also published to
     the registry) — H3 and LTX planners, plus the Gemma 4 attention fix
   - deps installed with `--no-deps`: `colour-science`, `openimageio`, `ninja`
     (torch / transformers / diffusers untouched)

**After an update via ComfyUI-Manager**: Manager touches neither RiverField nor
`models/`, but it does a `git pull` in `LTX-2.5-Director` and
`comfyui-h3-sla-attention-rocm`, which overwrites their local patches (or blocks the
update). Reinstalling `custom_nodes` also removes the `riverfield-*` nodes.
Restore everything in one go:

    ./local/restore-comfy.sh
    ./stop.sh && ./start.sh

The script copies `comfy-nodes/riverfield-comfy-nodes` again and reapplies both patches (idempotent, with
a `.orig-riverfield` backup). The proxy patch, for its part, is already reapplied on every
start by `run-backend.sh`.

## MiniMax H3 turbo apps (versioned)

Four clones of the H3 apps, with a turbo LoRA and the matching settings; the original
apps remain untouched:

| App | LoRA | steps / sampler | base |
|---|---|---|---|
| `h3-video-turbo` | `taomate_h3_3step_comfy` 1.0 | 3 / `euler` | `h3-video` (20 / `res_multistep`) |
| `h3-photo-turbo` | same | 3 / `euler` | `h3-photo` |
| `extend-video-turbo` | same | 3 / `euler` | `extend-video` |
| `reshoot-turbo` | `minimax_h3_ref2v_turbo_4step_v0.1` (replaces the 8-step) | 4 / `euler` | `reshoot` (8 steps) |

They have been **versioned in the repository** since 13/11, along with `local/`: the local
`.git/info/exclude` no longer applies to tracked files. A `git pull` therefore updates them like the rest
of the project.

`h3-video-turbo` and `h3-photo-turbo` expose **29 inputs**: prompt, format, resolution in
megapixels, duration, steps, sampler, LoRA and strength, seed, encoder, the 12 SLA settings, the
RelayVSR x2/x4 upscale and its strength, the output prefix, the format and the codec. The default LoRA is
`taomate_h3_3step_comfy.safetensors`; the other installed turbo LoRAs (MiniMax 4/8-step, DMAD,
PDMD 2/4-step, turbo v4, Pika Flex) are in the selector. The DiT and the video VAE are also
selectable (H3 FL2VA/Ref2VA, int8/fp16/LynnReal Light VAE).

`extend-video-turbo` (7 inputs) and `reshoot-turbo` (10 inputs) keep the input clip
size: they expose the steps, the sampler and the SLA settings (their LoRA remains the
workflow's), not the DiT/VAE selectors.

Measured ceiling on this machine (112 GB) for H3 **video**: **0.4 / 0.6 / 0.8 MP**. At
1.0 MP the run goes through but becomes very slow (14 min without finishing for 2 s), and at 1.5 MP it is an
OOM (`Tried to allocate 69.73 GiB`). This is ROCm's non-flash attention: it grows with the
square of the resolution. The H3 Image apps, however, run at 4 MP (see below).

## H3 Image (text-to-image and edit)

Two apps, `h3-image` and `h3-image-edit`, from the ComfyUI workflows
`image_minimax_h3_image_t2i.json` and `image_minimax_h3_image_edit.json`, flattened with
`tools/ui2api.py`:

- **4 MP by default**, 6 steps, CFG 1, `euler` / `simple`;
- format and MP budget for the t2i; the edit resizes the input photo to the MP budget
  (`scale total pixels`, multiple of 32) before the reference pass;
- prompt expansion **Qwen3.8-27B w4a8** by default (Qwen3.5-9B w4a8 optional);
- H3 Image DiT int8, Qwen3-VL 32B encoder int8, H3 Image VAE fp16 (NVFP4 /
  Heretic / int8 VAE variants optional).

Dedicated pack `packs/image-h3.json`: **66.6 GB** (DiT 21.0 + encoder 27.1 + PE 17.3 + VAE 1.2).
Both 4 MP examples in `web/examples/h3-image*` were generated here: **2048×2048 in 481 s**
(t2i, seed `217708594820076`) and **2720×1536 in 988 s** (edit, seed `573390858548243`), on
gfx1151. The pack is complete in `ComfyUI/models`.

## H3 SLA Attention (ROCm) in the 4 H3 workflows

The `H3SLAAttentionROCM` node (pack `comfyui-h3-sla-attention-rocm`) is inserted into
`h3-video`, `h3-photo`, `extend-video` and `reshoot` — right after the last LoRA in the
model chain, or right after the model when there is no LoRA:

```
UNETLoader → [LoRA...] → H3 SLA Attention ROCM → BasicGuider + BasicScheduler
```

Settings (those validated on gfx1151/ROCm 10.1, ~30% faster):
`sparsity_ratio 0.90`, `block_size 64`, `min_seq_len 8192`, `dense_last_steps 1`,
`protect_audio protect`, `enabled sparse`, `dense_steps ""`, `dense_backend comfy_kitchen`,
`disable_fp16_accum disabled (recommended)`, `stabilize_motion off`, `h3_cache off`,
`Protect Vid/Ref Off`.

The turbo clones are regenerated from these workflows, so they have it too (after their LoRA).
Applied/removed by `local/apply-h3-sla.py` (called by `start.sh` and `update.sh`).

## DWD UltraFrame (H3 video: draft / production)

The `h3-dwd-*` apps use the third-party pack
[ComfyUI-DWD-UltraFrame](https://github.com/Relic-Studios/ComfyUI-DWD-UltraFrame) (AGPL-3.0)
and its `DWD_Ultraframe.safetensors` adapter. On this machine the pack is pinned to commit
`f3eab37` with a local ROCm fix: the DiT computes in bf16 while the `norm_out` head
keeps fp16 weights, and decoding fails without a cast at that boundary. The patch is in
`patches/dwd-ultraframe-rocm-sol-dtype.patch` (harmless on CUDA).

For another machine:

```bash
./patches/install-dwd-ultraframe.sh /path/to/ComfyUI
cd /path/to/ComfyUI/custom_nodes/ComfyUI-DWD-UltraFrame
python download_models.py --comfy ../.. --all
```

Then place the three files of the validated stack that the pack does not download (the PLATO
vision key, the heretic text encoder, the light lynn VAE): see `patches/README.md`.

Restart ComfyUI and RiverField: the `h3-dwd-director`, `h3-dwd-ultraframe`,
`h3-dwd-t2v`, `h3-dwd-i2v` and `h3-dwd-flf2v` apps appear in Video. The fix deserves an
upstream PR: it changes nothing on CUDA and unblocks ROCm.

## Ports

`run-backend.sh` starts at **8189** and takes the first free port above that: **8188 is
left to your ComfyUI from `15_RUN_COMFYUI_ROCM101.sh`** (that script ignores its `PORT`
variable, its `exec` does not pass `--port`, so it takes 8188). The proxy follows (8190…), the gateway
stays on 8000. The ports selected are written to `/tmp/opencode/riverfield/ports.env`.

`./start.sh` waits for the gateway, the interface, the RiverFlash console, the MCP and the ComfyUI worker. The direct ComfyUI
URL (8189 if the port is free) is shown after startup is confirmed. Use
`./start.sh --on-demand` if you want the studio to open with ComfyUI on demand.
`./stop.sh` finds the services of this checkout that occupy those ports when the PID
files are stale and waits for them to stop. If it fails from the file manager, check
`/tmp/opencode/riverfield/start.log` or `stop.log`.

## Audio: YuE2 (menus and thumbnails)

Two apps added from the in-house ComfyUI workflows (`audio_yue2_text2music.json` and
`audio_yue2_music_cover.json`), converted to API by `tools/ui2api.py`:

| App | Inputs | Model |
|---|---|---|
| `music-yue2` | style, lyrics, duration, steps, "plan the structure" | `yue2_3b_int8_convrot` |
| `music-yue2-cover` | song to cover, style, lyrics, duration, steps | + `sheetsage2_bf16` (melody) |

New local pack `packs/audio-yue2.json` (5.35 GB, **CC BY-NC 4.0** license: personal
use only). Both models are already in `ComfyUI/models`.

Measured here: 20 s of song in 16 steps ≈ 22 s; the cover ≈ 26 s.

## Menus and thumbnails (overlay)

RiverField decides an app's place in `web/js/catalog.js` and its thumbnail in
`web/examples/index.json` — two upstream files. The overlay patches them
**idempotently**:

```sh
python3 local/apply-overlay.py            # applies (called by ./start.sh)
python3 local/apply-overlay.py --revert   # restores the upstream files
```

It adds the 4 turbo apps to the *Create* / *Camera* groups of the video studio, the 2 YuE2
in *Create*, and the 2 H3 Image in *Image → Create* (`h3-image`) and *Image → VFX*
(`h3-image-edit`); the thumbnails come from `local/examples.json` (images/videos published
in `web/examples/<app>/`).

The thumbnails of `h3-photo-turbo`, `extend-video-turbo` and `reshoot-turbo` reuse the
media of their original app (the example's `run` field says so) while awaiting an in-house turbo
run; `h3-video-turbo`, both YuE2 apps, `h3-image` and `h3-image-edit` have media
actually generated here.

## Updating RiverField

```sh
./update.sh
```

The script resets the two overlay files to the upstream state, runs `git pull --ff-only`,
`npm install` if needed, rebuilds the turbo apps, reapplies the overlay and validates.
It is the only command to use: a direct `git pull` would fail on the files
modified by the overlay.

The generator `local/make-turbo-apps.py` rebuilds the four apps from the upstream
workflows and **preserves local controls and added nodes** (`LOCAL_INPUT_IDS`,
`preserve_local_controls()`), so as not to lose the 29 inputs, the DiT/VAE/LoRA
selectors or the RelayVSR upscale. **Re-run after each `git pull`** if RiverField changes an H3 graph:

```sh
cd ~/freefield && python3 local/make-turbo-apps.py && npm run validate
```

The turbo LoRAs are not declared in `models` (no Hub entry): they must be in
`ComfyUI/models/loras`, which is the case here. The CrossView LoRA of `reshoot-turbo` is
declared via its repository.

## Visual identity (BlackRiver)

The palette comes from blackriver-ai.com: background **#020306**, panels **#0B0F16 / #101722**,
ink **#F0F4FA**, grey **#98A2B3 / #5F6877**, borders `rgba(255,255,255,.10)`.
Main accent: **midnight blue #8DB4FF** (buttons, selection, focus), with **cyan #8DF1FF** and
**purple #B8A2FF** as supports; **mint #58E6B1** is reserved for states (ready / ok), never
for action, as on the site where it is only a touch. Large titles take the
white → #BFC9D8 → blue → cyan gradient, the background carries three very low radial halos (blue, purple, cyan) and
the logo is a blue → cyan gradient. Amber #FFD166 is used only for warnings. Everything is in `web/app.css` (`:root`); a branding change
requires only one block.

## MCP: driving RiverField with an agent

`mcp/server.ts` exposes the studio as MCP (10 tools: `list_apps`, `get_app`, `run_app`, `job`,
`wait_job`, `cancel_job`, `history`, `gpu`, `examples`, `media`). It is a client of the web API: no
direct access to ComfyUI.

- **HTTP**: `./start.sh` starts the server with the app → `http://127.0.0.1:3010/mcp`
  (`GET /health` to check). Logs in `/tmp/opencode/riverfield/mcp.log`.
- **stdio**: `./run-mcp.sh --stdio`, for clients that spawn their own server.
- Wired into `~/.config/opencode/opencode.jsonc` (`mcp.riverfield`, stdio): my own
  `riverfield.*` tools validated it (`run_app` → `wait_job` → `out/history/<id>/out-01.png`).
- `get_app` marks each input `file: true` (absolute path in `run_app.files`) and
  `panel: true` (driven by a web panel, but accepted by the API), and returns the app's
  `notes` — that is where the JSON format of the `studio-director` Material Planner is described;
- all new apps (`studio-director`, `h3-r2v-flex`, `h3-image`, `h3-image-edit`) are exposed automatically;
- Details, curl examples and the "Studio Director" example: `mcp/README.md`.

Default ports: app 3000, MCP 3010, RiverFlash console 8790, gateway 8000, ComfyUI 8189, proxy 8190.

## 3D: Image to 3D (TRELLIS.2 / Pixal3D)

The studio has a **3D** tab (`#/3d`) and an `image-to-3d` app built on
`3d_pixal3d_trellis2_image_to_model.json`, pruned to what serves the GLB (the browser
previews, the UV atlas and the vertex-paint variant are removed).

| Input | |
|---|---|
| Photo | required, a single, well-lit object |
| Engine | **TRELLIS.2** (default) or **Pixal3D** — the workflow boolean switches conditioning, UNET and VAE together |
| Texture | 1024 → 4096 px for the baked maps (color, roughness, AO, normal) |
| Seed | a single one for the four samplers |

Output: a **`.glb`** (38.6 MB at 1024, 576 s on gfx1151) with its baked textures. Measured here:
`image-to-3d` in **9 min 42** at 1024 px.

### What had to be changed for 3D

1. `schema/app.schema.json`: `3d` section, `model` output type.
2. `server/history.ts`: `.glb/.gltf/.obj/.fbx/.stl/.ply/.usdz` → `model` type (otherwise filed as image).
3. `server/server.ts`: `model/gltf-binary` MIME etc. to serve the file.
4. **`comfy-api-proxy` was discarding 3D outputs**: it only knows `images, gifs, audio, text,
   files, latents`, and `Save3DAdvanced` publishes under the `3d` key. `local/patch-proxy.py` adds
   `"3d": "file"` (idempotent, called by `run-backend.sh`, so replayed after any reinstall).
5. UI: `web/js/model3d.js` (three.js vendored in `web/vendor/three`, import map in
   `index.html`) displays the GLB — orbit, zoom, auto-rotation — and `media.js` routes the `model` type.

## Video: Lipsync (LTX-2.5 IA2V)

`apps/lipsync` from `video_ltx2_5_IA2V_lipsync.json`: **audio required**, **photo
optional**, prompt + **rewrite on/off**, negative, format (8 ratios) and **resolution in
megapixels** (0.4 → 1.5, default 0.8), duration, fps, seed. `VHS_LoadAudioUpload` is replaced by
`LoadAudio` to use all the audio instead of a 10 s window.

### H3 Reference to Video (`h3-r2v`)

The most complete app in the studio, from `video_minimax_h3_r2v.json`: the whole MiniMax H3
reference pipeline in a single graph.

| Inputs | |
|---|---|
| `image1..9` | up to 9 photos, referenced as `<Picture 1>` … in the prompt |
| `video1..3` | up to 3 clips; their frames become `<Video N>` **and their own soundtrack** feeds the paired audio slot (`GetVideoComponents`) |
| `audio1..3` | up to 3 standalone audios (`<Audio N>`) |
| prompt | references by name, lyrics in quotes |
| format + MP | 8 ratios, 0.4 → 1.5 MP |
| seconds | 1 → 15 (frames computed by the workflow formula: 24 fps, multiple of 17) |
| sampler | euler (default) or res_multistep |
| turbo | the workflow's ref2v 4-step LoRA, or the full model |
| steps | 4 with turbo, 20 without (written in both branches of the switch) |
| seed | -1 random |

**All slots are optional.** Three mechanisms were added for that:

1. `required: false` on a file input → the runner no longer asks for it (files remain
   required by default, so nothing changes for the other apps);
2. `unlink: [{node, field}]` on the input → when it is empty, the edge to node 136 is cut;
3. `pruneGraph()` in the runner → after application, any node the outputs can no longer
   reach is removed from the prompt (otherwise the orphan `LoadImage` remained validated by ComfyUI with
   its fake filename and made the whole prompt fail).

Measured here: **264 s** for 2 s in 4 steps without any reference (0.4 MP), and the run with the
references above.

## Audio: Text to Speech (OmniVoice)

Chatterbox (`tts`, `tts-clone`, the `ComfyUI-Chatterbox` node and its chunking patch) was removed
on 6 December 2026: OmniVoice clones better and covers the same use. The two remaining apps are
`tts-omni` (design by attributes) and `tts-omni-clone` (reference + transcript).

## OmniVoice (design and cloning, 600+ languages)

`ComfyUI-OmniVoice-TTS` (Saganaki22, MIT) + **OmniVoice** weights from k2-fsa (Apache-2.0, 0.6B):

| App | Inputs | Output |
|---|---|---|
| `tts-omni` | text + voice description (closed vocabulary: female/male, age, pitch, accent, whisper) | the invented voice reads the text |
| `tts-omni-clone` | 3–15 s sample + text (+ optional transcript) | the cloned voice reads the text |

OmniVoice's `voice_instruct` is a **list of attributes** ("female, low pitch, british accent"),
not free text: the app exposes it as a multi-select to avoid model errors.
Weights: **3.2 GB** in `ComfyUI/models/omnivoice/`, downloaded on first run, loaded in 3 s.
Measured here: **4.1 s** (design) and **4.7 s** (clone) for one sentence, warm model.

Python 3.13: the node installer fails on `pyaudioop` (the `audioop` module disappeared from 3.13);
fixed with `pip install --no-deps audioop-lts`.


### Qwen3-TTS: incompatible, dropped

Tested and **abandoned**: Qwen3-TTS (`qwen-tts`) pins `transformers==4.57.3`, while
OmniVoice requires `transformers>=5.3`. In the same venv, one breaks the other.

The `ComfyUI-FL-Qwen3TTS` node (vendored) still loads on transformers 5.19,
but the RoPE API (`default`) and `pad_token_id` have to be patched back in, and the audio tokenizer
then decodes **1 s of silence**. The 3 apps (`tts-qwen*`), the node and the 4.3 GB of weights
were removed.

To have it one day: separate venv + HTTP service alongside (new app type), or
sacrifice OmniVoice by downgrading transformers — neither is free.

### MiniMax Music 3 Turbo and Turbo HQ

Two apps on the same graph as `music`, with the community turbo LoRA
`minimax_music3_turbo_lora_8step.safetensors` (keep it in `ComfyUI/models/loras`,
it is not in the `audio` pack):

| App | Steps | Measured (20 s of song) |
|---|---|---|
| `music-turbo` | 8 (euler / simple) | **110.7 s** |
| `music-turbo-hq` | 12 | **180.7 s** |
| `music` (no LoRA) | 20 | ~131 s (15 s of audio) |

Inputs: style (caption), lyrics, max duration, steps, seed. MP3 output in
`riverfield/music-turbo` and `riverfield/music-turbo-hq`. The tiled audio decoder of the
original workflow (`VAEDecodeAudioTiled`) is kept, with a fallback to `VAEDecodeAudio`.

### MOSS-Image and MOSS Turbo

`moss-image` **is no longer a draft**: the three weights are on disk and the app has run here
(**190.9 s** for 1 MP, 25 steps, cfg 2.5, rewrite enabled), so `status: ready`.

`moss-turbo` (workflow `image_moss_image_t2i_turbo.json`) adds the LoRA
`MOSS_8_STEPS_lora_latest.safetensors` (local file, not in the `image-moss` pack):

| Setting | Value |
|---|---|
| steps | **8 → 15** (default 8) |
| guidance (cfg) | **1.0 → 1.8** (default 1.5; the app without LoRA runs at 2.5) |
| rewrite | toggle: passes the prompt through qwen 9B "prompt engineer" as the original workflow does |
| format | 8 ratios via `ResolutionSelector` |

Measured: **96.4 s** for 1 MP at 8 steps, rewrite enabled.

### Attention and memory (the 8 s crash)

The `h3-r2v` runs at **0.8 MP / 8 s** killed the backend ("lost"). The cause is not GPU
memory but **the attention mode**: ComfyUI was being launched with
`--use-split-cross-attention` globally, because of the ROCm 10.1 SDPA crash on the
**gemma4** encoder of LTX-2.5. But ComfyUI's split attention builds the full score
matrix, in O(tokens²) **per head**: at 8 s of H3 video (~100 k tokens), that requires
hundreds of GB — hence the machine going down, while the DiT was running perfectly fine in flash.

Fixed by targeting the problem:

- `custom_nodes/riverfield-comfy-nodes` forces `attention_split` **only** on the gemma4
  encoder (patch of `comfy.text_encoders.gemma4.optimized_attention_for_device`, none of
  ComfyUI is modified);
- `run-backend.sh` no longer passes `--use-split-cross-attention`: everything else (H3, LTX, FLUX,
  Wan) keeps PyTorch attention (AOTriton flash), linear memory;
- added `PYTORCH_HIP_ALLOC_CONF=expandable_segments:True` (less fragmentation);
- `--cache-none` is still there, and `--dont-upcast-attention` too.

Verified without running inference: ComfyUI starts in "pytorch attention", the gemma4 patch
correctly returns `attention_split`, and the command line is
`--dont-upcast-attention --cache-none`.

### DynamicVRAM / comfy-aimdo disabled (the real cause of the long-run crash)

ComfyUI 0.34+ enables **DynamicVRAM** (comfy-aimdo) by default: weights are "staged" then
streamed to the GPU. On an AMD GPU under ROCm this is a **known bug, still open**: runs that
die without a traceback, frozen machine, OOM while memory is free
([Comfy-Org/ComfyUI#16878](https://github.com/Comfy-Org/ComfyUI/issues/16878),
[#15255](https://github.com/Comfy-Org/ComfyUI/issues/15255)). Report #15255 describes
exactly our case: `h3_ref2va_pruned_int8_convrot` + TE `qwen3vl_32b_minimax_h3_nvfp4_awq`
+ H3 VAE, all three "Staged" (19995 + 14956 + 4965 MB).

On an iGPU this is made worse: comfy-aimdo advertises "VRAM: 114688 MB" while that memory
**is** system RAM (122 GB in total). It therefore believes it has 112 GB of VRAM *plus*
122 GB of RAM, and commits everything it can. Pinned (non-swappable) memory prevents the
kernel from reclaiming, and the run dies from a kernel OOM — without a Python traceback.

Hence the two flags in `run-backend.sh`:

- `--disable-dynamic-vram`: back to classic loading (estimation, `loaded
  partially/completely`). This is the official workaround for the bug;
- `--disable-pinned-memory`: useless on iGPU (no PCIe transfers) and non-swappable.

`--cache-none` and `--dont-upcast-attention` remain. A memory sampler writes
`ram_dispo`, `comfy_rss` and `gtt` every 5 s to `/tmp/opencode/riverfield/mem.log`
to document the next attempt.

### The 8 s run crash: the GPU falls over (ring timeout), not memory

The kernel log is unambiguous — on every H3 attempt:

```
amdgpu 0000:c3:00.0: ring gfx_0.0.0 timeout, signaled seq=..., emitted seq=...
amdgpu 0000:c3:00.0: Starting gfx_0.0.0 ring reset
amdgpu 0000:c3:00.0: [drm] device wedged, but recovered through reset
```

Four crashes (23:28:44, 23:38:59, 23:49:42, 23:57:34), four times the same signature. The
shader never gives control back; after 10 s the kernel resets the gfx ring, which kills
the graphical session (gnome-shell, Xwayland, browser) — hence the impression that "the machine
hangs".

This is **not** a lack of memory: at the last reading of `mem.log` before the crash,
`ram_dispo=67 938 MB`, `comfy_rss=24 980 MB`, `gtt=29 560 MB`.

The only non-standard GPU kernels in the H3 sampling loop are:

- the **H3 SLA** node (Triton kernel, validated by its author on RDNA2 and gfx1151 but via a
  test bench, not a full pipeline);
- the dense backend used by that node when it delegates (short sequences, masks,
  audio protection): `comfy_kitchen` (HIP kernel from comfy-kitchen) or `auto` (= the PyTorch
  attention, therefore AOTriton — the same family of code that crashed on the gemma4 encoder of
  LTX-2.5 with `hipErrorProfilerNotInitialized`).

Decisive clue: `h3-video-turbo` at 5 s **succeeds** with `dense_backend=comfy_kitchen`, whereas
`h3-r2v` crashed with `dense_backend=auto`. Both SLA nodes of `h3-r2v` were therefore
switched to `comfy_kitchen`, like all the other H3 apps.

In addition, the `h3-r2v` app exposes a **"Sparse attention (SLA)"** switch: OFF, the node
returns the model unchanged and no in-house Triton kernel remains in the loop. That is
the fallback test if a run should still freeze the GPU (slower, but minimal risk).

To watch in `/tmp/opencode/riverfield/mem.log` (available RAM, backend RSS, GTT every
5 s) and in `journalctl -k | grep "ring gfx"`: if a run still freezes, those two sources
say right away whether it is memory or GPU.

### SVM: the trigger of the ring timeout (ROCm/TheRock#2684)

The `svm_range_restore_work [amdgpu] hogged CPU for >10000us ... times` message that precedes
each timeout is the signature of an **SVM** livelock specific to gfx1151: on an APU with unified
memory, the kernel SVM manager fights with reclaim, the GPU never gets its
pages, and the gfx ring times out — the reset then kills the graphical session.

This is documented by ROCm, on the same hardware and with the same sequence of logs:
[ROCm/TheRock#2684](https://github.com/ROCm/TheRock/discussions/2684) — "Strix Halo (gfx1151)
- 3x speedup on Hunyuan Video with 7.10 + HSA_USE_SVM=0 fix":

```
svm_range_restore_work hogged CPU... 4099 times
ring gfx_0.0.0 timeout
VRAM is lost due to GPU reset!
```

Fix provided by AMD/ROCm, and applied in `run-backend.sh`:

```bash
export HSA_USE_SVM=0        # disables SVM management (the source of the livelock)
export HSA_ENABLE_SDMA=0    # avoids hangs in SDMA copies
```

The script did the opposite: it **unset** `HSA_USE_SVM` (carried over from the hygiene of
`15_RUN_COMFYUI_ROCM101.sh`), so SVM remained active. Verification:

```bash
pid=$(pgrep -f "main.py --listen 127.0.0.1 --port 8189" | head -1)
tr '\0' '\n' < /proc/$pid/environ | grep HSA
# HSA_ENABLE_SDMA=0
# HSA_USE_SVM=0
```

The same fix applies to your personal ComfyUI (`15_RUN_COMFYUI_ROCM101.sh`) if you run
long videos there too.

Diagnosis after a test: `journalctl -k | grep -E "svm_range|ring gfx"`. If the
`svm_range_restore_work` lines have disappeared and nothing falls over anymore, that was it; if the ring
timeout comes back without SVM, the next suspect is the Triton kernel of the SLA node (the
"Sparse attention (SLA)" switch in the `h3-r2v` app).

### Sparse attention: Sol-Attn (HIP) instead of the SLA node's Triton kernel

The H3 SLA node provides an in-house **Triton** kernel. On gfx1151 it never gives control back
as soon as the packed sequence exceeds ~50k tokens (`topk >~ 90`): the GPU hangs, `ring
gfx_0.0.0 timeout`, reset, session killed. That is what happened on every 8 s / 0.6-0.8 MP attempt,
and the "SLA off" test confirmed the cause by running to the end — in 52 minutes, because
dense attention at the same format costs ~2.6e16 FLOP per step.

comfy-kitchen exposes the **same sparse selection** (`topk_ratio` = "SLA-style top-k") as a
**native HIP** kernel:

```python
comfy_kitchen.sol_attn(q, k, v, topk_ratio=0.1, tail=False, sink_blocks=[0, n_prefix_blocks])
```

Measurements on this machine (T=32 768, H=56, D=128):

| variant | time |
| --- | --- |
| dense SDPA (bf16) | 7 082 ms |
| **sol_attn topk_ratio=0.1, tail=False** (fp16) | **346 ms** |

That is **~20x** on attention. `local/patch-h3-sla-solattn.py` replaces the Triton kernel
call site with `sol_attn` in `sla/patch.py` (idempotent, backup
`sla/patch.py.orig-riverfield`). The node keeps everything else: the `min_seq_len` guard, audio
protection in `sink_blocks`, automatic dense fallback if the kernel refuses (so in case of a problem
we fall back to the slow path, never to a crash).

To redo after reinstalling the node: `python local/patch-h3-sla-solattn.py`.
If quality drops, lower `sparsity_ratio` (0.85) or set `tail=True` in the patch.

Still to optimize next: the **VAE decode** (~15 min of the 52 min), independent of attention.

### Sparse attention quality: tail=True, token_aug, detail slider

First usage feedback: at `topk_ratio=0.1` with `tail=False`, faces are blurry and
motion goes haywire. This is the expected behavior of `tail=False`: the softmax is
normalized over the **routed blocks only** (10% of the sequence), so the model loses all the
global context.

Measurements on synthetic tensors (T=32 768, H=56, D=128, fp16), mean error vs dense SDPA:

| setting | time | error |
| --- | --- | --- |
| `topk_ratio=0.1, tail=False` | 378 ms | 0.0212 |
| `topk_ratio=0.1, tail=True` | 397 ms | **0.0056** |
| `topk_ratio=0.1, tail=True, token_aug=128` | 426 ms | 0.0056 |
| `topk_ratio=0.2, tail=True, token_aug=128` | 616 ms | 0.0054 |
| `topk_ratio=0.3, tail=True, token_aug=256` | 858 ms | 0.0050 |

`tail=True` divides the error by **3.8 for +5% time**: it is the decisive setting. The
patch enables it, plus `token_aug=128` (128 exact tokens per query block, for fine
detail in faces).

The rest of the setting is exposed in the `h3-r2v` app: **"Sparse attention: detail"** slider
(0.9 = 90% of blocks ignored, the fastest; 0.8 / 0.7 = more exact blocks, more
detail, slower). It is bound to `sparsity_ratio` of both nodes.

Tuning order if quality is still lacking: 0.85 then 0.80 (≈ +30% time per step),
and only then consider `token_aug=256`.

### "H3 Pika Flex" app (official template, different LoRA)

`video_pika_h3_flex_ref2va.json` (the ComfyUI template shipped with the model) does **not** use
the same recipe as `h3-r2v`:

| | h3-r2v (turbo) | h3-r2v-flex (Pika) |
| --- | --- | --- |
| LoRA | `minimax_h3_ref2v_turbo_4step_v0.1` | `pika_h3_flex_ref2va_v1_bf16` |
| sampler | euler + BasicScheduler simple | **lcm** |
| steps | 4 (turbo LoRA) | **6** via `ManualSigmas` 1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0 |

This is a serious lead for quality: a good part of the "crappy" render may come from the
4-step LoRA, not from the sparse attention.

App created with `tools/import_workflow.py` under `apps/h3-r2v-flex` (video section), inputs:
reference image, prompt, resolution (0.4–1.5 MP, default 0.8), duration (1–15 s, default 8),
sparse attention detail slider, seed. The SLA node is wired to Sol-Attn (patch
`local/patch-h3-sla-solattn.py`) with a dense fallback on `comfy_kitchen`.

Note: the template only wires a single reference image slot; `h3-r2v` keeps its
9 images / 3 videos / 3 audios.

### RiverField Studio Director (Material Planner)

`studio-director` app: the `RiverField_Director_studio.json` workflow with **60 inputs**, i.e.
100% of the settings of each of the 12 nodes — models, dtype, encoder, video/audio VAE, LoRA and
strength, sampler, scheduler, steps, denoise, seed, resolution (format / MP / multiple), the 12
options of the SLA node, the 3 options of the segment sampler, and the 3 video encoding options.

**The Material Planner is rebuilt on the app side.** The plugin keeps all its state in the
`timeline_data` widget (JSON v10: media bin, global prompt, windows and per-segment prompts, two-stage).
A widget cannot be filled by a form, so
`custom_nodes/riverfield-comfy-nodes` (node `RiverFieldH3Planner`) builds that document from
the app fields (`json.dumps`, so quotes and newlines are safe) and
wires it to `MiniMaxH3TimelinePlanner.timeline_data`.

Fields covered, identical to the planner: 9 images, 3 videos, 3 audios, audio mode
(`reference` / `locked`), video sound, global prompt, segment duration, number of segments,
per-segment prompts, start on the timeline, two-stage + upscaler + high-resolution steps.
The windows follow the plugin geometry (`js/segment_windows.mjs`): H3 lengths
`5 + 17n`, 39-frame overlap (the closest allowed).

What is **not** in the form: canvas editing (dragging/cropping clips) and
per-segment media assignment. For that, `Advanced: raw timeline JSON` receives the complete
document and it is passed as-is to the planner.

Verifications done without inference:
- the node + the planner run alone in ComfyUI (`PreviewAny` as output): correct
  `MINIMAX_H3_TIMELINE_PLAN` plan, prompt with quotes and newline intact;
- the complete workflow built by the runner's `applyInputs`: all the binds land
  (duration on the builder **and** the planner, files on the builder fields, SLA, SaveVideo);
- static validation of the graph: classes, inputs (including the dynamic combos of
  `SaveVideo`), links and types.

To redo after reinstalling ComfyUI: `./local/restore-comfy.sh`.

### LTX Director 2.5 (app `ltx-director`)

The LTX Director is not an in-house node: it is the pack
`CGlide/LTX-2.5-Director` (2.5 build of WhatDreamsCost's LTX Director), cloned into
`ComfyUI/custom_nodes/LTX-2.5-Director`. Its nodes are `LTXDirectorCS25`,
`LTXDirectorGuideCS25` and `LTXDirectorCropGuidesCS25`; they carry `CS25` names and
therefore coexist with the 2.3 pack, contrary to what the pack's README says.

The workflow of both apps comes from `example_workflows/LTX_2_5_Director_CS.json`, converted
with `tools/ui2api.py` then adapted:

- **without** the example's SageAttention / Triton patches (`PathchSageAttentionKJ`,
  `LTX2MemoryEfficientSageAttentionPatch`, `LTX2AttentionTunerPatch`): same kernels as
  the H3 SLA, they jam gfx1151. `LTXVChunkFeedForward` (pure PyTorch) is kept;
- UNet `ltx-2.5-22b-distilled-transformer-comfy-int8-convrot` directly (the
  `distilled-lora-450` LoRA from the example is useless with the real distilled model, and absent locally);
- VAE `ltx-2.5-video-vae-bf16` (the `conv` one is not installed) + `ltx-2.5-audio-vae-bf16`;
- stage 1 = official **8-step** sigmas of 2.5, stage 2 = 3 steps after the x2 latent upscale;
- output `CreateVideo` + `SaveVideo` (Core), not VHS/nvenc.

`custom_nodes/riverfield-comfy-nodes` (node `RiverFieldLTXPlanner`) translates the panel
windows (24 fps frames, H3 lengths `5+17n`) into `timeline_data`, `local_prompts`,
`segment_lengths` and `duration_frames` geometry (snap `8n+1`), then wires them to
`LTXDirectorCS25` and `ResolutionSelector`.

**References**: the `ic_lora_name` combo of `LTXDirectorGuideCS25` refuses a STRING link
("Return type mismatch"), so an app cannot choose the LoRA at runtime. The patch
`local/patch-ltx-director-iclora.py` adds to the guide an optional socket input
`ic_lora_override` that wins over the combo, without touching the dropdown on the ComfyUI side. The
planner wires `"None"` or the chosen LoRA to it: empty sheet = pure text, provided sheet =
Ingredients IC-LoRA.

The planner turns the sheet into a fixed clip (`ffmpeg -loop 1`, stage 1 resolution) placed
in `ComfyUI/input`, because the Director's motion track only reads video files, and
the guide applies the LoRA itself. The patch is idempotent and leaves a
`ltx_director_guide.py.orig-riverfield` backup.

Measurements (gfx1151, `--cache-none`, without reserve-vram):
- 2 shots, 5.16 s, 1280x704, 8 steps = **495 s**;
- reference sheet, 2.28 s, 896x512, 3 steps = **192 s** (via the app, upload included);
- text without sheet, 1 s, 896x512, 3 steps = **96 s**; the guide log says
  `ic_lora_name: None`, the LoRA is not loaded.

To redo after reinstalling ComfyUI: `./local/restore-comfy.sh` (it clones the
RiverField pack from this repository, not from the registry, and reapplies `local/patch-ltx-director-iclora.py`).

### Studio Director: the Material Planner panel (interface)

The `studio-director` app page is no longer a form: it opens a **director's panel**
(`web/js/director.js` + `.dir-*` styles in `web/app.css`), on the right, with
the technical settings column on the left.

The panel:
- **media bin**: Pictures (9), Videos (3), Audios (3), drop or click, thumbnails, removal,
  assignment to a segment in one click (images/audios), and **drag-and-drop onto the timeline**
  (a video/audio lands where you drop it, an image dropped on the GEN track joins the segment
  under the cursor);
- **in-house drag-and-drop** (not the browser's HTML DnD): the source fades, a floating ghost
  follows the cursor (rAF), the compatible track lights up, a dotted preview — created
  only once, so no flicker — shows where the clip will land, and **Escape / focus loss
  cancel cleanly**; segment references reorder with an insertion
  marker;
- **snapping** like an editing table: windows and clips stick to neighboring edges, to
  zero and to the playhead (9 px threshold) with a green guide line; video/audio clips
  also have a cross to remove them from the timeline;
- **frame-accurate timeline**: ruler in seconds, zoom, **GEN** windows movable and
  resizable to the frame, length snapped to `5 + 17n` on release (**H3** button
  to align on demand), **START / LENGTH** fields in seconds (1/24 step) for
  precision, video/audio clips movable **and trimmable** (left/right handles), playhead,
  39-frame seam, no gaps;
- **videos**: duration and dimensions read on import (clip duration bounded by the file), trimming
  (`trimStart`), **guide / edit / boundary** reference mode per clip, and a "Videos here"
  list in the segment editor (videos are timeline clips, intersected by window);
- **material cards** (replacing the oval pills): 10 px corners, 26 px square thumbnail,
  `<Picture N>` / `<Audio N>` / `LOCK` badge, truncated name, actions (◀ ▶ ×) separated by a
  divider — same language for the add chips (dotted border), the drag ghost and the
  toggles; clips that are too narrow now show only their duration;
- **segment editor**: segment prompt, timeline, add/remove, and the segment's **ordered**
  references — `<Picture 1..n>` / `<Audio 1..n>` (or `LOCK` in Keep original mode),
  reorderable by drag-and-drop or with the ◀ ▶ arrows, removable, exactly the order the
  planner translates into labels in the prompt;
- **footer**: global prompt + Generate button;
- header: Two-stage (with an upscaler selector and high-resolution steps when active),
  segments/duration/frames counter, zoom;
- Videos/Audios sections: "sound" switch (video sound) and audio mode
  "Reference / Keep original".

What the panel writes, and what the runner sends:
- `f.files[imageN|videoN|audioN]` for the media (same mechanism as the normal dropzones);
- `f.values.segment_windows`: `{windows:[{start,end,prompt,images:[i],audios:[i]}], videos:[…],
  audios:[…]}` in frames, read by the `RiverFieldH3Planner` node;
- `duration` (duration of the first segment) and `segment_count`, for the planner.

The corresponding fields are marked `"hidden": true` in `app.json`: the generic
form no longer renders them (property added to the schema), only the panel drives them.

Verified: headless Chromium screenshot (complete panel rendered, no console errors), and an
end-to-end synthetic test (windows 0–192 / 153–345, prompts with quotes, media per
segment: segment 1 → image 1, segment 2 → images 1+2, `MINIMAX_H3_TIMELINE_PLAN` plan).

### Two Director apps: free and Pika-locked

- **`studio-director` — RiverField Studio Director**: total freedom — model, dtype, VAE, LoRA
  choice and strength, **turbo switch** (applies the LoRA or uses the raw model),
  **sampler**, **scheduler**, **steps**, **denoise**, and the 12 SLA options. It is the version for
  experimenting with any model; a bad preset can degrade the render, that is the
  price of freedom.
- **`pika-studio-director` — Pika Studio Director**: same graph, **frozen Pika recipe** —
  `lcm` + `ManualSigmas` 1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0,
  `pika_h3_flex_ref2va_v1_bf16` at 1.0, `minimax_h3_ref2va` int8, nvfp4 encoder, lynnreal VAE,
  SLA Sol-Attn. Only the creative options are exposed (media, prompts, segments, resolution,
  detail 0.8–0.95, two-stage, seed, output): impossible to break the recipe.

## Models

`./download-packs.sh <pack> <pack> ...` downloads in order, stops at 35 GB free.
Packs: `3d audio audio-yue2 core gaussian-splat image image-flux3 image-h3 image-krea2
image-moss image-qwen-edit qwen relayvsr tts upscale video-h3 video-ltx video-ltx25
video-scail video-wan video-wan-camera video-wan-effects`.

Files already present (same name, or same bytes under another name) are reused.

Status as of 28/10: all packs are complete **except**

| Pack | Missing | Why |
|---|---|---|
| `video-ltx25` | 8 IC LoRAs ≈ 8 GB | *gated* repositories → `hf auth login` |
| `video-wan-camera` | 4 files ≈ 33 GB | disk: 48 GB free remain, this pack would take 33 |

To finish the last pack (it will leave ~15 GB free):

```sh
cd ~/freefield && ./download-packs.sh video-wan-camera
```

Total size of `ComfyUI/models` after installation: 644 GB. The `image-h3` pack (66.6 GB)
is complete; both 4 MP examples were produced with it.

### "Gated" files (401 without a Hugging Face token)

The LTX-2.5 IC-LoRAs live in license-gated repositories: cameraman, dubit, inpainting,
ingredients, sdr-to-hdr, water, clean-plate, day-to-night (≈7.7 GB).
You must accept the license on huggingface.co then:

```sh
/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101/bin/hf auth login
cd ~/freefield && ./download-packs.sh video-ltx25
```

Without that: `vfx-*`, `reframe`, `genjutsu`, `mixed-media`, `sdr-hdr`, `dub`,
`camera-copy` remain unavailable; `video`, `speak`, `talking`, `morph`,
`transitions` work.


## Encoder of the MiniMax H3 workflows

The apps that used Qwen3-VL 32B now use
`text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors` with
`clip_projections/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors`.
The Heretic checkpoint is a local file to place in the ComfyUI models directory.
The MiniMax H3 packs declare the projection and install
`ComfyUI-H3-Text-Encoders` via the usual backend preparation procedure.
The native p-H3 choices go directly from the CLIP loader to the model, and the
old Qwen3-VL 32B settings resolve to the new pair.

The H3 video applications use by default the INT8 ConvRot FL2VA
or Ref2VA weights depending on their mode. The W6A8 weights installed in `diffusion_models/`
remain selectable. Lynnreal is the default video VAE, including in
the Build & Test and Production profiles. The image and audio VAEs, RelayVSR and the
DWD decoding keep their specialized roles.
