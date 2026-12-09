# RiverField

Open-source Higgsfield on ComfyUI: every app is one folder, every model is open weights.

**RiverField is a fork of [Freefield](https://github.com/neuregex/freefield) by Sammir Femat (neuregex), MIT.**

## Autonomous Studio

One brief and one runtime are enough. Riverfield resolves the franchise and its tested characters,
writes and directs the episode, compiles native H3 prompts with canonical identities, renders scene
by scene with pi-H3 1.5 DWD (Build & Test, 0.4 MP, 2 steps), observes and QA-checks every scene,
repairs what is recoverable, assembles the episode and delivers it. The production is durable and
resumable; a restart never duplicates a render. Canonical approval remains a human CLI action.

```text
MCP:  studio_produce({ brief, duration_seconds }) → studio_status → studio_delivery
HTTP: POST /api/studio                          → GET /api/studio/:id → .../delivery
UI:   Productions → Autonomous studio
```

`duration_seconds` accepts 30 seconds, 3 minutes, 30 minutes or longer. Existing franchises,
SUITE 404 and entirely original productions share the same hierarchy:
Production → Season → Episode → Act → Scene → Segment → Shot.

The Riverfield Agent can detect image input for Halogen connections at `127.0.0.1:8731` from the
selected model’s advertised input modalities. This covers Qwen4-35B-A3B and Abliterated when their
vision tower is active. The connection’s **Image attachments** setting can also explicitly send
images or use file references only.

Architecture, QA policy, MCP surface and limitations: [`docs/studio-architecture.md`](docs/studio-architecture.md).

## RiverField apps

RiverField adds these apps on top of upstream Freefield. Every app is a folder in `apps/`, with an API-format workflow and a manifest.

| App | What it does | Engine | Measured here (gfx1151, ROCm 10.1) |
|---|---|---|---|
| `h3-video-turbo`, `h3-photo-turbo` | MiniMax H3 with taomate's 3-step turbo LoRA by default; resolution, sparse-attention level and ratio, steps, sampler, LoRA, DiT, video VAE, up to 40 s and optional RelayVSR x2/x4 | H3 int8 | 186 s for 2 s, 0.4 MP |
| `extend-video-turbo` | MiniMax H3 extend with the same 3-step turbo LoRA; steps, sampler and sparse-attention controls | H3 int8 | — |
| `h3-image`, `h3-image-edit`, `h3-image-edit-minimax` | MiniMax **H3 Image** text-to-image at 4 MP default, 6 steps at CFG 1, sampler/scheduler, DiT/encoder/VAE pickers and Qwen3.8-27B prompt expansion; **p-H3 Image Edit** (PrunaAI's H3 FL2VA + LoRA) takes up to **9 pictures** and keeps its fixed 8-step ManualSigmas schedule; **MiniMax H3 Image Edit** keeps the original 16-picture edit graph with prompt expansion | H3 Image int8 / P-H3 | 481 s for 4.19 MP (t2i); edits not measured |
| `h3-video-flash`, `h3-i2v-flash`, `h3-flf2v-flash`, `h3-r2v-flash` | MiniMax **H3 Flash**: 6 steps at CFG 1 with euler + the Flash sigma ladder on HyperFlow's H3 Flash INT8 checkpoints; text to video with sound, one picture to video, first-and-last-frame, or up to four reference pictures; up to 40 s; SLA 0.85, the usual H3 controls and optional **RelayVSR x2/x4** upscale | H3 Flash int8 | 53–67 min for 15 s, 1.0 MP |
| `h3-piflow-t2v`, `h3-piflow-i2v`, `h3-piflow-flf2v` | **pi-H3 1.5 DWD**: MiniMax H3 in **2 or 4 steps**, frames predicted at the last step **without a VAE decoder**; text, first frame, or first-and-last-frame, synchronized audio, 0.2–2 MP, up to 40 s (tested to 15) | H3 int8 + pi-H3 1.5 DWD adapters | — |
| `h3-piflow-director`, `h3-piflow-r2v` | **pi-H3 1.5 Director / Reference**: 2/4-step pi-H3 1.5 adapters, multi-shot Material Planner or the H3 reference pipeline; the director adds a **6-step mode**, has Build & Test (0.4 MP / 2 steps) / Production (0.97 MP / 4 steps) profiles with optional **RelayVSR x2/x4**, and uses the standard H3 VAE per segment, the reference app uses DWD and is experimental on Ref2VA | H3 int8 + pi-H3 1.5 adapters | — |

The pi-H3 1.5 adapter, loader and sampler audit is documented in
[`docs/pi-h3-1.5-migration.md`](docs/pi-h3-1.5-migration.md).
| `h3-studio-director-flash` | The **Material Planner** director on the Flash checkpoints: per-segment prompts and ordered references, `auto`/`ref2va`/`fl2va`, 4/6/8 steps (default 8), euler, Flash sigmas, video VAE picker, explicit **Build & Test** (0.1 MP, no upscale) and **Production** (0.3 MP default, optional **RelayVSR x2/x4**) profiles, preview-to-production promotion | H3 Flash int8 | 53 min for 15 s, 1.0 MP |
| `reshoot-turbo` | Re-shoot with the 4-step Ref2V LoRA instead of the 8-step one | H3 + CrossView | — |
| `music-turbo`, `music-turbo-hq` | MiniMax Music 3 with its 8-step turbo LoRA, at 8 and 12 steps | Music 3 | 111 s / 181 s for 20 s |
| `music-yue2`, `music-yue2-cover` | YuE2 songs and covers, 23-language vocals, from the user's own workflows | YuE2 3B | 22 s / 26 s |
| `tts-omni`, `tts-omni-clone` | OmniVoice: voice design from attributes, cloning, 600+ languages | OmniVoice 0.6B | 4.1 s / 4.7 s |
| `moss-turbo` | MOSS-Image with its 8-step LoRA, guidance 1.0–1.8, steps 8–15 | MOSS int8 | 96 s for 1 MP |
| `moss-turbo-jib-mix` | MOSS Turbo on the uncensored **Jib Mix Moss Realistic V2** checkpoint: the same 8-step LoRA, guidance 1.0–1.8, steps 8–15, **18+** badge. Jib Mix is a local Civitai file, so it counts toward VRAM but is not in the `image-moss` pack | MOSS int8 (Jib Mix) | — (example: 8 steps, 1.0 MP) |
| `qwen-image-edit-turbo` | Qwen Image 2.1 edit with the Turbo checkpoint: source image, instruction, negative prompt, resolution budget and seed | Qwen Image 2.1 int8 | — |
| `image-to-3d` | A picture to a textured **GLB**, TRELLIS.2 or Pixal3D behind one switch | TRELLIS.2 / Pixal3D | 552 s, 38 MB glb |
| `gaussian-splat` | A picture to a **Gaussian splat**: the native `.spz`, a `.glb` mesh and a turntable clip; BiRefNet cut-out, 65k–524k gaussians, sampling preview | Idol / TripoSplat | — |
| `lipsync` | LTX-2.5 image-and-audio to video: a photo speaks a voice track | LTX-2.5 22B | 162 s for 3 s, 0.4 MP |
| `ltx-director` | LTX-2.5 **Director** timeline: several shots with their own prompts in one pass, native audio, optional **reference sheet** (Ingredients IC-LoRA held on every frame), 8-step quality or 3-step draft, latent x2, RelayVSR x2/x4, Build & Test / Production, and an optional **Qwen3.8 prompt writer** adapted to the LTX prompting guide | LTX 2.5 22B distilled int8 | 495 s for 5.16 s (2 shots) at 0.9 MP; 192 s for 2.28 s with a sheet |
| `ltx-sequential-director` | **Sequential Director**: separate LTX 2.5 I2V / first-and-last-frame runs chained by each segment's extracted last frame, optional final keyframes, hard cuts with a new start image, approve and regenerate per segment, bounded concat, RelayVSR and the **Qwen3.8 LTX prompt writer** with previous-segment context (the old Gemma enhancer is removed) | LTX 2.5 22B distilled int8 | — |
| `h3-r2v` | The complete H3 reference pipeline: 9 pictures, 3 clips with their sound, 3 audios, all optional, plus optional **RelayVSR x2/x4** | MiniMax H3 | 264 s for 2 s, 4 steps |
| `h3-r2v-flex` | The official Pika H3 Flex template: reference image(s) to video, **lcm + its 6-step sigma ladder**, 9 pictures / 3 clips / 3 audios | MiniMax H3 int8 | 22 min for a 7.29 s segment at 0.7 MP |
| `ltx-prompt-generator` | Standalone **LTX 2.5 Prompt Generator**: choose T2V, I2V, first-frame, last-frame or first+last anchors, then write with Qwen3.8-27B W4A8 or Heretic; optional pictures and clips are passed to the writer. The result is a text prompt following the official LTX flowing-paragraph guide | Qwen3.8-27B | — |
| `prompt-enhancer` | Standalone **H3 Prompt Generator**: pick T2VA / I2VA / FL2VA / L2VA / Ref2VA first, choose Qwen3.8-27B W4A8 or the uncensored Heretic writer, then add optional pictures and clips. The result is a text file you can copy into any H3 director | Qwen3.8-27B | — |
| `studio-director` | Free-form H3 director: **Material Planner** timeline (media bin, GEN windows, per-segment prompts and ordered references), Build & Test (0.1 MP) / Production (0.3 MP default) profiles, two-stage sampling, any model/LoRA/sampler/scheduler/step count, and optional **RelayVSR x2/x4** in Production. Leave the bin empty for **pure text-to-video** (FL2VA DiT + Pika Flex FL2VA LoRA) | MiniMax H3 int8 | 24.29 s (4 segments) at 0.7 MP in 89 min |
| `pika-studio-director` | The same panel with the **Pika recipe locked** (lcm + sigmas, imposed models): a wrong preset cannot degrade it. The one model choice is the **Pika Flex adapter**: `auto` follows the bin, `ref2va` uses references and `fl2va` is plain text-to-video; Build & Test / Production profiles (0.1 MP / 0.3 MP + RelayVSR x2) are available, while sampling stays locked | MiniMax H3 int8 | same graph, one 7.29 s segment in 22 min at 0.7 MP |
| `pika-video` | ComfyUI's **Pika H3 Flex fl2va** template, flattened: one or two optional keyframes (first/last), a prompt and its own sound; **SLA 0.85** (bypassable), default **0.98 MP**, sampling preset (Pika's 6-step ladder or a custom `BasicScheduler`), LoRA/DiT/VAE pickers, optional **RelayVSR 2×/4×** pass on the decoded frames | MiniMax H3 int8 | 1272 s end-to-end for 5.17 s, 0.98 MP + RelayVSR x2 → 2688×1536; sitcom example with first frame |
| `pika-text-to-video` | The same Pika recipe with the keyframe slots empty: **text to video with sound**, SLA 0.85, 0.98 MP, the same sampling/LoRA/DiT/VAE controls and optional **RelayVSR 2×/4×** pass | MiniMax H3 int8 | 1083 s end-to-end for 5.17 s, 0.98 MP + RelayVSR x2 → 2688×1536; animated cook example |
| `h3-long-shot` | One picture and one prompt into a **single unbroken H3 take** with voice and sound, up to 40 s; no cuts, so the whole clip is one segment; optional **RelayVSR x2/x4**, the full H3 LoRA list, and sampling that follows the LoRA (Pika keeps its 6-step ladder, turbo/distilled LoRAs use their trained steps) | MiniMax H3 int8 | — |
| `character-angles` | One portrait into **eight separate images**, one per camera angle; Qwen 2.1 edit with two recipes: **base + Turbo+** (30 steps) or **Turbo** (4–8 steps) | Qwen Image 2.1 int8 | — |
| `upscale-fast` | A photo through a local ESRGAN model: model picker, native factor or scaled back down, before/after card | ESRGAN (OpenModelDB) | ~5.5 s per 512² tile in fp32 on the iGPU |
| `upscale-fast-video` | The same upscaler on a clip: **4 frames per batch**, chunks joined by stream copy, **audio kept** | ESRGAN + `RiverFieldUpscaleVideo` | very slow on the iGPU; chunked to keep memory flat |
| `relayvsr-upscale` | Wan **RelayVSR** video upscale in one step: **x2 or x4**, the DIT and the Flash VAE are picked together (the factor is baked in the pair), only every 15th frame goes through the DIT and the Flash decoder restores the rest, detail slider | RelayVSR int8 (Wan) | 137 s for 7.29 s, 608×352 → 2432×1408 |

**H3 duration:** every MiniMax H3 video app now exposes a duration up to 40 s. The frame count snaps to the H3 5+17n grid (40 s = 974 frames), so long clips cost proportionally more GPU time.

## Overview

RiverField turns ComfyUI into a studio: image, video, VFX, audio and 3D apps with forms, examples, a shared
queue and an agent. On top of upstream Freefield it adds:

- **New studios** — a **3D studio** (TRELLIS.2 or Pixal3D to a textured GLB, Idol to a Gaussian splat),
  **Lipsync** (LTX-2.5 image-and-audio to video), and **two text-to-speech apps** (OmniVoice, cloning and voice design).
- **More H3 and music** — turbo variants of MiniMax H3 and MiniMax Music 3, YuE2 songs and covers, the complete
  **MiniMax H3 reference pipeline**, and the H3 Flash family.
- **Directing** — a **Material Planner** editing panel with two director apps: free-form, and a locked Pika
  recipe.
- **Faster H3** — the **H3 SLA attention** node now runs on comfy-kitchen's Sol-Attn (and is bypassed on
  CUDA/XPU), plus optional **RelayVSR x2/x4** in every H3 video app (Pika Video, Pika Text to Video, H3
  Video/Photo/Reference/Long Shot and the H3 Flash family).
- **Agent and queue** — an **MCP server** and **Riverfield Agent**, a native chat that drives the studio
  through the same MCP tools, with a **shared inference queue** for web, MCP and agent calls.
- **Upstream** — inherited apps stay on upstream Freefield; [upstream synchronization](docs/upstream-sync.md)
  is reviewed patch by patch.

The full list is in the [RiverField apps](#riverfield-apps) table above.

**[Watch the 2-minute demo video](https://youtu.be/N7mv2v3Txeo)**

![The web app: the Video menu, Cinema Studio Video with the lab's example loaded and its camera moves, then the result playing in the Library tab](docs/media/ui-demo.webp)

Image, video, VFX, audio and 3D apps in a studio laid out like Higgsfield's, on ComfyUI workflows,
plus an integrated agent that runs them for you. Examples come from real upstream lab runs and local
RiverField GPU runs; generation time and peak VRAM are shown when recorded, never invented.

[Run it](#run-it) on Modal or [on your own GPU](#on-your-own-gpu-without-modal) · [every app](#apps) with its model and VRAM · [add an app](#add-an-app) from any ComfyUI workflow ·
[every GPU run](docs/lab-runs.md) of the lab

<table>
<tr>
<td width="50%"><img src="docs/media/ui-explore.jpg" alt="Explore: featured apps as video cards, the image, video and audio studios, and the AI Influencer character types"><br><b>Explore.</b> Featured apps, the studios, and one lab example per app.</td>
<td width="50%"><img src="docs/media/ui-app.jpg" alt="Cinema Studio Video: the form on the left with the scene, camera move and tempo; the lab's example on the right"><br><b>An app.</b> The form is drawn from the app's <code>app.json</code>; "Load this example" fills it with a lab run.</td>
</tr>
<tr>
<td width="50%"><img src="docs/media/ui-menu.jpg" alt="An earlier Video menu with apps grouped by task and a column showing their models"><br><b>The Video menu.</b> Apps grouped by task, with the models behind them. This earlier screenshot predates the latest RiverField additions.</td>
<td width="50%"><img src="docs/media/ui-how.jpg" alt="Dub's How it works tab: the pipeline, every model with its size and license, and the VRAM per phase"><br><b>How it works.</b> Every model with its size and license, the VRAM per phase, and the commands to run the app.</td>
</tr>
</table>

RiverField rebuilds Higgsfield's creative apps (image, video, VFX, audio) on top of ComfyUI and the Comfy SDK.
Every app is a folder in `apps/` with an `app.json` manifest and a ComfyUI workflow in API format;
forms, model downloads and the VRAM map are derived from those manifests. There is no per-app code, and no
separate production pipeline: **Riverfield Agent** composes apps through the same MCP tools an external
agent uses.

```
browser ──▶ web/ + server/ (Node, Comfy SDK) ──▶ gateway :8000 ──▶ comfy-api-proxy :8189 ──▶ ComfyUI :8188
             menu and forms drawn                 token check,          Comfy API v2              your GPU
             from apps/*/app.json                 unloads the GPU       in front of ComfyUI       (Modal or local)
                                                  when the app changes
```

The shared server-side inference queue serializes web, MCP and agent workflow jobs.
The gateway waits for ComfyUI's queue before unloading models. The agent's LLM calls go to a
local or remote provider you choose; conversations live under `out/agent/`.

![Twelve of the apps' examples, each made on a GPU by the lab: Transformations, Mixed Media, Effects, Recast, Relight, Day to Night, Cinema Studio, Depth Map, Volcano Ad, H3 Video, Styles and Storm Creature](docs/media/examples.jpg)

## Status

| | |
|---|---|
| Apps | **169 ready, plus one draft** (upstream's 120, `moss-image` now out of draft, plus RiverField's own: 4 MiniMax H3 turbo, **5 MiniMax H3 Flash**, **5 pi-H3**, **2 MiniMax H3 Image**, 2 MiniMax Music 3 turbo, 2 YuE2, 4 text to speech, MOSS Turbo, **MOSS Turbo Jib Mix (18+)**, **Qwen Image Edit Turbo**, **Image to 3D**, **Gaussian Splat**, **Lipsync**, **H3 Reference to Video**, **H3 Pika Flex**, **Pika Video**, **Pika Text to Video**, **H3 Long Shot**, **Character Angles**, the two **fast upscalers**, **RelayVSR Upscale**, the two **Studio Director** apps, the **H3 Prompt Generator**, the **LTX 2.5 Prompt Generator**, and the three **LTX Director** variants (Sequential, 4x; the four-chain one still draft) — see [RiverField apps](#riverfield-apps)) |
| Agent | **Riverfield Agent**: native chat with local (llama.cpp, Ollama, vLLM, LM Studio, Halogen) and remote (OpenAI, OpenRouter, Anthropic) providers, real MCP tool execution, streaming, approvals, media previews and persistence |
| Open weights | No API or partner nodes. Every model is a file you download, listed in its app's `app.json` with its Hugging Face repo, size and license; the cloud text-encoder branch of Lightricks' examples is removed |
| Workflows | Built from official sources by `tools/build_apps.py` (ComfyUI's templates, Lightricks' ComfyUI-LTXVideo examples, Comfy's `comfy-reshoot`); the H3 Image pair comes from ComfyUI's `image_minimax_h3_image_t2i.json` and `image_minimax_h3_image_edit.json`, flattened with `tools/ui2api.py`; the template apps reuse those bases and the two smoke apps are hand-written. `tools/import_workflow.py` drafts a new app from any other ComfyUI workflow. All accepted by ComfyUI's validator: ComfyUI `63e5bf5` (0.44.0), ComfyUI-LTXVideo `44c8a36`, ComfyUI-CrossViewWarp `fbb1e93` |
| GPU runs | Inherited baseline: 48 Modal lab runs from 20 to 26 Oct (L40S/H100), 710 of 733 cases successful; see [`docs/lab-runs.md`](docs/lab-runs.md). RiverField adds local AMD gfx1151 runs, including Pika + RelayVSR examples, the two H3 Image 4 MP examples (text-to-image and edit), the five H3 Flash examples and the Jib Mix MOSS Turbo example. Local runs are not included in those Modal totals; peak VRAM is not available for every example. |
| End to end | Run from the browser on 23 Oct, web UI → server → gateway on Modal → ComfyUI on an H100: `morph` 160.8 s from the button to the video (128.7 s of it on the GPU), `mixed-media` 149 s, `dub` 72 s. On 24 Oct through the hosted demo (`infra/web_app.py`, the same web app on Modal behind a passcode): `face-swap` 25.2 s on the GPU. The model-free smoke apps cover the same path in CI |
| LoRA lab | 334 cases with fixed seeds: one showcase for each app that has a lab case (117), 42 references the other cases start from, and experiments, each with its verdict in its note: every effect, look of `mixed-media` and transformation of `morph` on its own, the character types of `ai-influencer`, the image-model comparison (`cmp-*`, below), template and style-drift tests (`tplx-*`, `mmx-*`), `reshoot` without its Turbo LoRA, the soundtrack candidates for the demo video and checks of new controls. How the lab works: [below](#the-lora-lab-and-the-gallery) |
| CI | `.github/workflows/validate.yml` on every push: the manifest validator, the tests, the type check, the generated packs and VRAM map, and a CPU-only ComfyUI that accepts every workflow and the prompt of every lab case (about 3 minutes) |

## Beyond the apps

Five things are not an app:

- **H3 SLA Attention (ROCm)** — the `H3SLAAttentionROCM` node sits in every H3 workflow, right after the model
  chain. Its own Triton kernel wedges gfx1151 past ~50k tokens, so `local/patch-h3-sla-solattn.py` re-points it
  at **comfy-kitchen's Sol-Attn** (`sol_attn(topk_ratio=…, tail=False, token_aug=256)`, the SLA-style top-k the
  LoRAs are distilled against, on the HIP backend) — measured 22× faster than dense SDPA. It is **optional**:
  every H3 app has a *Sparse attention* toggle, and the node is **bypassed automatically when the backend does
  not ship its class** — the runner asks `/object_info/<class>`, rewires the model chain to the previous node and
  drops it. CUDA or Intel XPU users therefore run the same apps, on the backend's own attention.
- **A 3D studio** — `section: "3d"` in the manifest, a `model` output type, `.glb` classified and served as
  `model/gltf-binary`, `.spz` splats kept as downloads, a three.js viewer in the web UI (`web/js/model3d.js`,
  vendored in `web/vendor/three`), and a patch for `comfy-api-proxy`, which drops ComfyUI's `3d` output key
  (`local/patch-proxy.py`, re-applied by `run-backend.sh`).
- **A Material Planner panel** — `web/js/director.js` + the `.dir-*` styles draw a real editing surface for the
  two director apps: media bin with thumbnails and drop targets, a frame-accurate timeline (draggable GEN windows
  snapped to `5+17n`, trimmable video/audio clips, edit-style snapping), per-segment prompts and ordered
  `<Picture N>` / `<Audio N>` references, and a global prompt. It writes `segment_windows`, a JSON document the
  `RiverFieldH3Planner` node (the `riverfield-comfy-nodes` pack, source in `comfy-nodes/`) turns into the
  planner's `timeline_data`.
- **An MCP server** (`mcp/server.ts`) — ten tools (`list_apps`, `get_app`, `run_app`, `job`, `wait_job`,
  `cancel_job`, `history`, `gpu`, `examples`, `media`) over the studio's own API, streamable HTTP on
  `http://127.0.0.1:3010/mcp` started with the app, or stdio with `./run-mcp.sh --stdio`. `get_app` flags
  file inputs and panel-driven inputs and returns **workflow-specific prompting guidance** (Pika H3 Flex
  Ref2VA/FL2VA field formats, MiniMax H3 dialogue tags, RelayVSR pairing, Material Planner `segment_windows`
  shape) so an agent prompts correctly instead of hallucinating inputs. `run_app` takes an optional
  `request_id` idempotency key: retrying returns the original job instead of paying for a second generation.
  Outputs come back as absolute paths, `.glb` included. See [`mcp/README.md`](mcp/README.md).
- **Riverfield Agent** (`server/agent.ts`, `web/js/agent.js`) — a native chat that uses that same MCP server
  as its only route into the studio. See [Riverfield Agent](#riverfield-agent).

The palette follows [blackriver-ai.com](https://blackriver-ai.com): #020306 canvas, #0B0F16/#101722 panels, a
blue `#8DB4FF` accent with cyan and violet supports, and mint `#58E6B1` only for status. All of it lives in the
`:root` block of `web/app.css`.

`./start.sh` starts the backend (ComfyUI + comfy-api-proxy + gateway), the web app and the MCP; `./stop.sh` stops
them. ComfyUI then stays resident on `:8189` until `./stop.sh`: the studio no longer parks it behind your back.
`./start.sh --on-demand` starts it cold instead and lets the studio park the worker before a harness LLM task;
the MCP's `comfyui` tool (`status`, `start`, `restart`) can bring it back at any time.
`./update.sh` updates from **RiverField origin/main**, fast-forward only, then applies available local
overlays and validates. `./update.sh --check-upstream` only fetches and lists recent **Freefield** commits;
it never merges them. See [the synchronization policy](docs/upstream-sync.md).
After a **ComfyUI-Manager** update, run `./local/restore-comfy.sh` (it recopies the `riverfield-*` nodes and
re-applies the two patches inside the third-party packs), then `./stop.sh && ./start.sh`. Machines and ports:
[`INSTALL-LOCAL.md`](INSTALL-LOCAL.md).

## Riverfield Agent

**Explore is the home page** (`http://127.0.0.1:3000/#/explore`), on local installs and hosted demos.
The **Agent** is a work-in-progress for now: open it from the top bar (`#/agent`) to restore your last
conversation. It is no longer the landing page.

Riverfield Agent is a native, general-purpose AI agent — **not** a scripted production pipeline.
The **LLM decides** what to do, the **MCP tools** provide the capabilities, and **Riverfield executes**
the work. There is no hardcoded director, storyboard schema or fixed video engine.

```text
user message → your chosen LLM → MCP tool discovery → get_app (manifest + prompting guidance)
            → run_app → job/wait_job → real artifact shown in chat → optional upscale/export
```

For narrative video, the studio adds a **pre-production gate** on top of that loop: the agent first asks
clickable questions (format, genre, runtime, video/image app, language), then drafts a full scene plan with
`production_plan`. Nothing is generated while the plan is a draft, the model cannot approve its own plan, and
video generation stays locked until the user approves the plan in the studio. Approval validates runtime
coverage, per-scene dialogue, unique scenes, the installed engine and locked values. Production then starts
with **one pilot clip**; the rest of the approved scenes stay blocked until the user approves that clip.
Each submitted segment must contain an approved scene prompt and its exact dialogue, so a paraphrase cannot
silently replace the script. A studio check keeps the final answer honest when the produced runtime is below
the approved runtime.

- **Providers, local and remote.** OpenAI-compatible endpoints (llama.cpp, **Halogen**, Ollama, vLLM,
  LM Studio) with custom base URLs, automatic loopback discovery through `/v1/models`, and remote
  providers (OpenAI, OpenRouter, Anthropic). Each provider is clearly labeled **Local** or **Remote**;
  API keys stay server-side (file mode `0600`, redacted in errors and logs) and are never sent to the browser.
- **Native output budgets by default.** The model picker reads explicit output caps from `/models` metadata:
  Halogen advertises **1,048,576**, and models advertising **262,144** or **131,072** keep those ceilings too.
  Context length is never treated as an output cap. Input and tools reserve room in a shared context window
  using conservative estimates, not an exact tokenizer; the actual reply need not fill its budget.
  Unknown OpenAI-compatible caps delegate to the server (no `max_tokens` sent); Anthropic uses the configured
  fallback because its API requires an output budget. **Models & connections** also offers custom limits
  up to 2,097,152 tokens. Existing profiles default to native without rewriting keys or old numeric settings.
  Streaming has a 30-second connection deadline and a 120-second idle watchdog, not a fixed total duration.
- **Real agentic loop.** Multi-step reasoning, native function calling where supported, an explicit
  JSON tool protocol as a fallback, incremental streaming of text and tool activity, bounded step limits,
  cancellation, and honest errors. A tool that was not run is never reported as done. Repeating the same
  non-polling tool call with identical arguments in one turn stops the turn instead of looping; `job`,
  `wait_job`, `history`, `gpu`, `cancel_job` and project-state operations remain repeatable.
- **Managed GGUF runtime.** Optional llama.cpp Vulkan process ownership, model-scoped profiles,
  55 structured controls plus searchable build-specific expert options, and automatic LLM/media
  memory handoff. External local/remote API connections stay available. Durable project references,
  explicit engine locks and H3 preflight constrain common agent mistakes. See
  [runtime setup, safety and limitations](docs/native-runtime.md).
- **Anti-hallucination guardrails.** The agent must `get_app` before `run_app`; tool arguments are validated
  against the live MCP schema; file paths are scoped to History, your uploads and examples; `run_app` carries
  an idempotency key so a retry cannot silently pay for a second generation; native video dialogue is never
  confused with TTS narration.
- **Workflow-aware prompting.** `get_app` returns per-app guidance (Pika H3 Flex Ref2VA/FL2VA field formats,
  MiniMax H3 speaker/dialogue tags, Material Planner `segment_windows` geometry, RelayVSR model pairing) so the
  model prompts each engine correctly instead of inventing inputs.
- **Media-first chat.** Generated images, videos and audio render inline at their chronological origin, attached
  to the tool call, job and conversation turn that produced them, with verified dimensions, duration, engine and
  runtime plus download, History and reuse actions. A conversation-header **Media** drawer indexes every artifact
  with All/Images/Videos/Audio filters, a viewer, download, reuse and jump-to-origin; video thumbnails load metadata
  only when visible. Repeated polling never duplicates a card, and legacy conversations are assigned origins once.
- **Export without secrets.** The **Export** menu downloads Markdown (chronology, tools, statuses, optional
  arguments/results, media links, model and timestamps) or JSON (the full structured conversation plus
  message-to-artifact origins). API keys, cookies, credentials and provider configuration are never exported;
  use History for portable original copies.
- **Autonomy you control.** *Ask before running* (default), *Auto* for enabled tools, or *Read-only* for
  inspection without generation. The exact proposed tool and arguments are shown before approval. Plan approval
  and pilot approval are always studio actions, never model decisions; drafting the plan itself does not need a
  second tool-approval click.
- **Persistence and recovery.** Conversations, tool calls, job IDs, artifact origins and job states live in
  `out/agent/`. `run_app`, `job`, `wait_job` and `cancel_job` results merge monotonically: a succeeded job never
  regresses to running. Startup migration persists recovered terminal states and legacy media origins; after a
  restart, running jobs are reconnected through History rather than resubmitted.
- **Shared GPU queue.** Agent LLM calls never hold the inference slot while a media job runs, so the agent
  cannot deadlock the queue it is waiting on. Externally managed model servers are never killed for you.

The same MCP server stays available to **OpenCode**, **BlackRiver Workspace** and any other MCP client:
the built-in agent is one more interface, never a gate.

**Limitations.** Reliable function calling depends on the chosen model — small local models may need the JSON
fallback or a stronger model. Visual continuity, voice identity and lip sync are not guaranteed by any tool.
The agent has no unrestricted shell or filesystem: only the scoped MCP tools and media utilities above.

## Production Engine (Phase 0)

Riverfield now has a production-level source of truth above the Directors. A `Production`
contains seasons, episodes, scenes, immutable render candidates and a canonical Bible with
Identity, State, Episodic and Narrative memory. Candidates are linked to scenes through explicit
final-output frame bindings; one candidate and one scene can participate in many-to-many bindings.
A scene decision is never stored as a global candidate status.

The event journal is append-only and hash-chained. Rollback appends a restoration event rather
than deleting history, and the snapshot is a rebuildable projection. Agents can create and propose
through the local API/MCP, but canonical decisions require the interactive approval CLI; there is
no HTTP or MCP approval route.

```sh
npm run production -- list
npm run production -- show <productionId>
npm run production -- approve <productionId> <proposalId>
npm run production -- rollback <productionId> <targetRevision>
npm run production:import-suite404
```

SUITE 404 is the non-destructive golden fixture: existing history media, V6/V7 takes and Velvet
Moon are indexed as candidates without moving or copying files. Imported scenes remain drafts and
no canonical decision is inferred. The implementation is backend-first; the current Directors keep
their UI, workflows and saved projects. When a Director receives the hidden `production_id` and
`production_scene_id` values, approved canonical memory is injected into its prompt enhancer;
otherwise the existing previous-scene context remains the fallback.

The native **Productions** workspace adds the production library, episode scene list, candidate
review and playback, a dedicated Assets tab organised into Characters / Locations / Props /
Drafts / References, Production Bible editing by proposal, canon event history, scene
editing/deletion, and a scene handoff into existing Directors. A character-sheet tool opens the
existing H3 Image app for text-to-sheet and the existing p-H3 image edit app for head, bust or
full-body references. Its explicit asset build is automatically indexed in the chosen production
folder when the image run succeeds. **Add from History** is a scrollable visual picker over the
existing generated library, with one-click indexing into the selected asset folder. Production media is constrained to explicit allowed roots with symlink
and hash checks.
Opening a production never starts inference. The human approval CLI remains the only canonical gate.

Architecture, storage contracts, context rules, approval boundary, migration and remaining
limitations: [`docs/production-engine-phase0.md`](docs/production-engine-phase0.md).

## Apps

| App | Rebuilds | Model | On a 24 GB card | Status |
|---|---|---|---|---|
| `create-image` | Create Image | FLUX 3 Image Klein (int8) + BFL's 9B prompt upsampler (an on/off toggle): 10 aspect ratios, 1K to 2K, 17 photographic looks; a layout table in JSON can follow the prompt | fits whole, 17.8 GB | ready |
| `z-image` | Create Image, fast drafts | Z-Image Turbo (int8); the lab makes its reference photos with it | fits whole, 12.2 GB | ready |
| `moss-image` | Create Image with a layout | MOSS-Image SFT (int8), Apache-2.0; also takes a layout JSON with a box per text and object | fits whole, 13.0 GB | ready |
| `styles` | Image styles | Krea 2 Turbo (int8) + Krea's nine official style LoRAs, picked from a list | fits whole, 19.4 GB | ready |
| `style-reference` | Style transfer | Krea 2 Turbo (int8) + style-reference LoRA | fits whole, 19.4 GB | ready |
| `cinema-studio` | Cinematic Cameras | FLUX 3 Image Klein + genre, era, camera body, lens, focal length, aperture, lighting and color palette, written as the look they give; 6 aspect ratios, 1K to 2K | fits whole, 11.0 GB | ready |
| `cinema-video` | Cinema Studio (video) | Cinema Studio's still (FLUX 3 Image Klein) as the first frame of LTX-2.5 image-to-video in one graph: the same look selects plus up to 3 camera moves from Higgsfield's list of 33, written in the order picked (one move holds; the lab found the order of two is not reliable), tempo and duration; sound included | needs Modal, peak 44.3 GB on L40S | ready |
| `edit` | Edit | FLUX 3 Image Klein (int8): a change described in words, no mask | fits whole, 11.0 GB | ready |
| `inpaint` | Inpaint | FLUX 3 Image Klein with a noise mask: paint the area in the web UI's brush and only that area is redrawn, then pasted back over the photo | fits whole, 11.0 GB | ready |
| `relight` | Relight | Qwen Image Edit 2509 (fp8) + Relight and Lightning LoRAs: light presets, or direction, softness, brightness and color | tight: 21.5 GB largest phase | ready |
| `upscale`, `upscale-video` | Upscale | SeedVR2 3B (int8) | fits whole, 4.0 GB | ready |
| `relayvsr-upscale` | Video upscale | Wan **RelayVSR**: one step at cfg 1, **x2 or x4** — the factor is baked in the checkpoint pair, so the DIT and the Flash VAE are picked together; only every 15th frame goes through the DIT and the Flash decoder restores the rest, with a detail slider | fits whole, 5.3 GB | ready |
| `remove-bg` | Background removal | BiRefNet | fits whole, 0.4 GB | ready |
| `video-remove-bg` | Remove Background (video), Video Background Remover | BiRefNet on every frame: the clip over a solid color with its sound, plus the matte | fits whole, 0.4 GB | ready |
| `depth-map` | Depth Map | MoGe-2: a depth map (colored or grayscale) or a normal map of a photo | fits whole, 0.7 GB | ready |
| `smooth` | Slow motion / smoothing | FILM frame interpolation | fits whole, 0.1 GB | ready |
| `video`, `video-t2v` | Create Video (with audio) | **LTX 2.5** 22B distilled (int8): text, or a photo with an optional last frame, to a clip with synchronized audio, 0.2–2 MP, up to 30 s | tight: 21.5 GB largest phase | ready |
| `h3-video`, `h3-photo` | Create Video (with audio), optional **RelayVSR x2/x4** | MiniMax H3 (int8) from Comfy's templates: text or a photo to a clip with speech, sound and music, 20 steps, no turbo LoRA, up to 40 s | needs Modal: 27.1 GB text encoder | ready |
| `h3-piflow-t2v`, `h3-piflow-i2v`, `h3-piflow-flf2v` | Create Video (with audio) | MiniMax H3 FL2VA + **pi-H3 1.5 DWD** adapters: **2 or 4 steps**, text, first frame, or first-and-last frame; DWD predicts frames without a video VAE decoder; synchronized audio, 0.2–2 MP, up to 40 s (tested to 15) | needs Modal: 25.4 GB denoise phase | ready |
| `h3-piflow-director` | AI Director | **pi-H3 1.5 Director**: Material Planner segments on the 2/4/6-step pi-H3 1.5 adapters; standard H3 VAE decode per segment, because DWD is single-shot only; Production can optionally add RelayVSR x2/x4 | needs Modal: 25.4 GB denoise phase | ready |
| `h3-piflow-r2v` | Create Video (with audio) | **pi-H3 1.5 DWD Reference**: 9 pictures, 3 clips, 3 audios, 2/4-step DWD adapters and DWD Decode; experimental on the Ref2VA base | needs Modal: 25.4 GB denoise phase | ready |
| `extend-video` | Extend Video | MiniMax H3 from the clip's last frame, the new part joined after it with its sound; up to 40 s added | needs Modal: 27.1 GB text encoder | ready |
| `vfx-clean-plate`, `vfx-day-to-night`, `vfx-water` | VFX | LTX-2.5 + official IC-LoRAs | tight: 21.8–22.4 GB | ready |
| `transitions` | Effects / Transitions | LTX-2.5 + transition LoRA (2.3) | tight: 21.9 GB | ready |
| `camera-moves` | Camera Controls | Wan 2.2 Fun Camera (fp8): pans, zooms and rolls on an image, with a 4-step fast preset | fits by phases, 15.3 GB | ready |
| `camera-copy` | Camera Controls | LTX-2.5 + Cameraman v2 IC-LoRA (2.3): copies the camera move of a reference clip | tight: 22.1 GB | ready |
| `genjutsu` | Genjutsu | LTX-2.5 + Ingredients IC-LoRA: one reference sheet (people, props, a place side by side) composed into a clip | tight: 22.8 GB largest phase | ready |
| `reframe` | Reframe | LTX-2.5 + In-Outpainting IC-LoRA (2.3), two stages: a new aspect ratio with the missing parts painted in | tight: 22.8 GB largest phase | ready |
| `sdr-hdr` | SDR to HDR | LTX-2.5 + SDR-to-HDR IC-LoRA and its scene embeddings (no text encoder): a 10-bit HLG master plus a tone-mapped preview | tight: 22.8 GB largest phase | ready |
| `mixed-media` | Mixed Media | FLUX 3 Klein redraws the clip's first frame in one of 16 looks, then LTX-2.5 + Union Control IC-LoRA (2.3), two stages, follows it with the clip's edges (core Canny) as structure | tight: 22.1 GB largest phase | ready |
| `morph` | Effects (transformations) | FLUX 3 Klein redraws the photo as the transformation (15: Renaissance portrait, red carpet, younger self, clones, cartoon, statue, old age, astronaut, knight, assassin, baby, bride, classy, princess, robot face reveal) and LTX-2.5 + the transition LoRA morphs the photo into it: the face stays (all 15 ran on an H100, 23 Oct) | tight: 21.9 GB largest phase | ready |
| `dub` | Lipsync Studio (dub) | LTX-2.5 + DubIt IC-LoRA (2.3): new words in the prompt, the clip as guide and its audio as the speaker reference; Lightricks' DubIt workflow exists only for 2.3, this is a port | needs Modal: 24.0 GB denoise phase (the LoRA is 2.5 GB) | ready |
| `effects` | Effects | Wan 2.1 image-to-video 14B (fp8) + 24 effect LoRAs, 20 of them by Remade-AI (Cakeify, Hydraulic press, Money rain, 360° orbit…): the physical, camera and expression effects, picked from a gallery, with a 6-step fast preset | fits by phases, 16.8 GB | ready |
| `music` | Audio | MiniMax Music 3 | fits whole, 14.3 GB | ready |
| `sfx` | Audio | Stable Audio 3 medium | fits whole, 10.4 GB | ready |
| `recast` | Character swap | SCAIL-2 (int8) + SAM 3.1 tracking: replace a person in a video, or animate a character | fits by phases, 18.6 GB | ready |
| `motion-transfer` | Character / motion swap | Wan Animate 2 (int8) | fits by phases, 16.6 GB | ready |
| `reshoot` | Camera angles | MiniMax H3 + MoGe + CrossView: a clip seen from a new angle, the holes of the reprojection filled in; up to 40 s kept | needs Modal: 27.1 GB text encoder (ran on a 48 GB L40S, peak 44.2 GB) | ready |
| `product-shot` | Product placement | FLUX 3 Image Klein (int8) with product-photography scenes | fits whole, 11.0 GB | ready |
| `speak` | Speak | LTX-2.5 image-to-video voicing a quoted line (voice, lip sync and motion in one pass, no TTS) | tight: 21.5 GB largest phase | ready |
| `character` | Soul ID | FLUX 3 Image Klein, reference image (int8) | fits whole, 11.0 GB | ready |
| `character-3` | Soul ID | FLUX 3 Image Klein with three photos of one person as references (no training) | fits whole, 11.0 GB | ready |
| `moodboard` | Soul Moodboard | FLUX 3 Image Klein: three reference images give the look (palette, light, grain), the prompt the subject | fits whole, 11.0 GB | ready |
| `photodump` | Photodump | FLUX 3 Image Klein four times over one photo: four scenes of an aesthetic, each with its own framing, in one run | fits whole, 11.0 GB | ready |
| `talking` | Lipsync / Speak | LTX-2.5 audio-to-video (int8) | tight: 21.5 GB largest phase | ready |
| `smoke`, `smoke-invert` | — | none | — | ready |

### Which image model

Create Image ran on Z-Image Turbo until 24 Oct. Artificial Analysis' text-to-image arena (October 2026) ranks FLUX 3
Image Klein first among open-weights models (1043 Elo; Qwen-Image-2.1 1042, Bria's Fibo 2.0 1039, Krea 2 up to 1034)
and Z-Image Turbo at 936, and Klein is the file the edit apps already download. The lab ran six prompts on five
models with the same seed (run `20261024-230058-l40s`, below): Klein kept the counts (three apples, five lemons) where
Z-Image drew four apples, wrote the label Krea 2 left blank, kept the top-down view Krea missed, and read a JSON prompt
as a scene where Z-Image printed its keys on the sign. So `create-image`, `cinema-studio`, `ai-influencer` and `meme`
run on Klein. BFL's 9B upsampler is a toggle in Create Image (on by default: it turns a short prompt into a full
caption, about 8 s more). Z-Image stays for fast drafts and for the lab's reference photos, so earlier examples keep
their inputs. MOSS-Image (Apache-2.0) is in for layout prompts; `moss-turbo-jib-mix` is the same 8-step turbo
graph on **Jib Mix Moss Realistic V2**, an uncensored MOSS-Image checkpoint by J1B (Civitai model 3016339). Jib Mix
is a local file, not in the `image-moss` pack, and the app's **18+** badge is a content warning. Fibo 2.0, trained on JSON prompts, needs a
newer ComfyUI than the one pinned here and its weights are licensed for non-commercial use only.

MiniMax **H3 Image** and **P-H3-Image** share the text-to-image app and an edit app: `h3-image` runs MiniMax H3 Image at 4 MP, 6 steps and CFG 1 with Qwen3.8-27B prompt expansion; `h3-image-edit` now runs P-H3-Image, PrunaAI's H3 FL2VA + LoRA editor, at up to 9 pictures, 4 MP default and its fixed 8-step ManualSigmas schedule. P-H3 adds the 19.5 GB FL2VA base and about 16 GB of PrunaAI text encoder, prompt upsampler, VAE and LoRA, so the `image-h3` pack is now about **102 GB** (44.4 GB in its largest phase). The p-H3 edit app keeps the source as <Picture 1> and exposes Pictures 2–9 as optional identity, prop, material or composition references; the original MiniMax edit graph remains available as `h3-image-edit-minimax` with Pictures 2–16. Empty slots are unlinked and pruned. Resolution is optional and off by default: with Custom resolution off, the output follows Picture 1's native size; when on, Picture 1 is scaled to the chosen 4 or 8 MP target. The prompt upsampler always receives its own 0.97 MP copies of the pictures, independently of that switch. The p-H3 graph remains the default edit app; the MiniMax edit graph is kept as a second app for the cases where its 16-picture conditioning is preferred. The original MiniMax character-swap inference is kept as `h3-image-character-swap`: it takes a scene photo and a reference person, applies the character-swap LoRA, and uses the same H3 Image DiT at 1 MP by default.

![H3 Image 4 MP text-to-image example: a plush fox poster](web/examples/h3-image/card.jpg)

![H3 Image Edit 4 MP example: a vintage taxi replaced by a pastel ice-cream truck](web/examples/h3-image-edit/card.jpg)

![Six prompts (a portrait, a product with text, counting, a JSON prompt, a poster, a watercolor) on Z-Image Turbo, FLUX 3 Klein with and without the upsampler, Krea 2 Turbo and MOSS-Image, with GPU seconds and peak VRAM under each](docs/media/image-models.jpg)

### Soul ID without training

Higgsfield's Soul ID trains a model of a person from their photos. RiverField does not train: `character` (one photo)
and `character-3` (three photos) copy the person from the references on every run, 13.0 s of L40S time in the lab
(about $0.007 at Modal's base price of $1.95 an hour). A character LoRA keeps a GPU busy for tens of minutes instead
(an estimate, not measured here: 30 minutes of H100 at $3.95 an hour is about $2 per person), the hosted demo would
bill that to its owner's Modal account, and a LoRA of someone's face has to be stored per user and with their consent,
which a demo without user accounts cannot do. So training is left for later, and the path uses ComfyUI 0.42's own
nodes: an app that takes 10 to 20 photos of one person → `VAEEncode` → `TrainLoraNode` on FLUX 3 Image Klein →
`SaveLoRA` to the Modal volume, then `character` loads it with `LoraModelLoader`. Still to check: whether
`TrainLoraNode` trains on the int8 Klein file RiverField downloads (5.83 GB) or needs the full weights.

### Template apps

Higgsfield's catalog is mostly fixed prompts over a few pipelines, and so is this: each of these apps is one of
RiverField's pipelines with its prompt baked in, selects that fill parts of it, and an "Extra direction" box appended
to it. The bases: `edit` (FLUX 3 Image Klein, one reference image), `edit` with a second reference (a garment, another
person; for `face-swap`, MediaPipe's face oval from core ComfyUI nodes masks the edit and the face photo is Klein's only
reference; for `expand-image`, the photo gets a border that only Klein draws), `create-image` without its upsampler (Klein text to image), `video`
(LTX-2.5 image-to-video with its own audio), `morph` (Klein draws the last frame from a fixed instruction, LTX-2.5
and the transition LoRA move the photo into it), `effects`' Wan 2.1 pipeline with one effect LoRA fixed (joyfox's
Bullet Time; for `bullet-time-white` and `-splash`, Klein redraws the photo first) and `relight`'s
Qwen-Image-Edit-2509 pipeline with another LoRA (dx8152's Multiple Angles for `angles`, `shots` and `zooms`; lovis93's
next-scene v2 for `whats-next`). `tools/template_apps.py` holds the table and writes the 71 folders (manifest + the
base workflow, with the few edits a base needs) and their lab cases; `--readme` prints this list and `--lab` the
command that makes every example. Add a line to the table there, not a folder by hand.

| App | Rebuilds | Base | Inputs |
|---|---|---|---|
| `poster` | Poster | `edit` | product photo, headline |
| `packshot` | Packshot | `edit` | product photo, backdrop |
| `macro-scene` | Macroshot Scene | `edit` | product photo, setting |
| `macro-product` | Macroshot Product | `edit` | product photo |
| `giant-product` | Giant Product | `edit` | product photo, time of day |
| `billboard` | Billboard Ad | `edit` | your photo, where |
| `graffiti-ad` | Graffiti Ad | `edit` | product photo |
| `fridge-ad` | Fridge Ad | `edit` | product photo |
| `ugc-shot` | Marketing (UGC) | `edit` | product photo, where |
| `headshot` | AI Headshot Generator | `edit` | your selfie, backdrop, outfit |
| `commercial-faces` | Commercial Faces | `edit` | your photo, campaign |
| `style-snap` | Style Snap | `edit` | your photo, style |
| `skin-enhancer` | Skin Enhancer | `edit` | your photo |
| `outfit-vending` | Outfit Vending Machine | `edit` | your photo |
| `glitter-sticker` | Glitter Sticker | `edit` | your photo |
| `game-styles` | Game Dump | `edit` | your photo, game style |
| `plushie` | Plushies | `edit` | your photo |
| `render-3d` | 3D Render | `edit` | your photo |
| `figure-3d` | 3D Figure | `edit` | your photo |
| `pixel-game` | Pixel Game | `edit` | your photo |
| `brick-toy` | Brick Cube | `edit` | your photo |
| `sketch-to-real` | Sketch-to-Real | `edit` | your sketch |
| `paint-app` | Paint App | `edit` | your photo |
| `mural` | Signboard | `edit` | your photo |
| `micro-beasts` | Surrounded by Animals | `edit` | your photo, animals |
| `meme` | Meme Generator | `create-image` | scene, top text, bottom text |
| `j-magazine` | J-Magazine | `edit` | your photo |
| `cafe-60s` | 60s Cafe | `edit` | your photo |
| `victory-card` | Victory Card | `edit` | your photo |
| `j-poster` | J-Poster | `edit` | your photo |
| `mascot` | Mascot | `edit` | your photo, mascot |
| `burning-sunset` | Burning Sunset | `edit` | your photo |
| `comic-book` | Comic Book | `edit` | your photo |
| `giallo` | Giallo Horror | `edit` | your photo |
| `renaissance` | Renaissance | `edit` | your photo |
| `japanese-show` | Japanese Show | `edit` | your photo |
| `breakdown` | Breakdown | `edit` | your photo |
| `edit-text` | Edit Text | `edit` | image with text, text to replace, new text |
| `image-effects` | Image Effects | `edit` | your photo, effect |
| `color-grade` | Color Grading | `edit` | your photo, look |
| `fashion-factory` | Fashion Factory | `edit` | your photo, garment photo, scene |
| `try-on` | AI Stylist | `edit` | your photo, garment photo |
| `outfit-swap` | Outfit Swap | `edit` | your photo, photo of the outfit |
| `outfit-shot` | Outfit Shot | `edit` | model photo, garment photo, pose |
| `character-swap` | Character Swap | `edit` | scene photo, photo of the new person |
| `face-swap` | Face Swap | `edit` | photo to edit, photo of the face |
| `behind-the-scenes` | Behind the Scenes | `video` | your photo |
| `asmr-product` | ASMR Add-On | `video` | product photo |
| `asmr-whisper` | ASMR Classic | `video` | your photo |
| `asmr-host` | ASMR Host | `video` | your photo |
| `chameleon` | Chameleon | `morph` | product photo, product colors |
| `magic-button` | Magic button | `video` | product photo |
| `truck-ad` | Truck Ad | `video` | product photo |
| `kick-ad` | Kick Ad | `video` | product photo |
| `volcano-ad` | Volcano Ad | `morph` | product photo |
| `roller-coaster` | Roller Coaster | `morph` | your photo |
| `storm-creature` | Storm Creature | `video` | your photo |
| `cloud-surf` | Cloud Surf | `morph` | your photo |
| `mukbang` | Mukbang | `video` | your photo |
| `melting-doodle` | Melting Doodle | `video` | your photo |
| `rap-video` | Rap God | `video` | your photo |
| `idol` | Idol | `video` | your photo |
| `expand-image` | Expand Image | `edit` | your photo, expand |
| `ai-influencer` | AI Influencer | `create-image` | character type, gender, age, origin, skin tone, build, height, proportions, hairstyle, hair color, head shape, neck, eye shape, eye color, facial features, facial hair, distinctive traits, style, accessories, scene |
| `ai-influencer-photo` | AI Influencer (your photo) | `edit` | your photo, hairstyle, hair color, build, facial hair, facial features, distinctive traits, style, accessories, scene |
| `bullet-time-scene` | Bullet Time Scene | `effects` | your photo, who or what is in the photo |
| `bullet-time-white` | Bullet Time White | `edit + effects` | your photo, who or what is in the photo |
| `bullet-time-splash` | Bullet Time Splash | `edit + effects` | your photo, who or what is in the photo |
| `angles` | Angles 2.0 | `relight + Qwen-Edit-2509-Multiple-angles` | your photo, camera move |
| `shots` | Shots | `relight + Qwen-Edit-2509-Multiple-angles` | your photo, shot |
| `zooms` | Zooms | `relight + Qwen-Edit-2509-Multiple-angles` | your photo, zoom |
| `whats-next` | What's Next? | `relight + next-scene-qwen-image-lora-2509` | your photo, continuation |

The sizes above are weights only. Full table, with the peak VRAM measured on each app's lab example and the GPU it ran
on: [`docs/vram-map.md`](docs/vram-map.md) (`python tools/catalog.py vram`). Between two apps with different base
models the gateway calls ComfyUI's `POST /free`, so nothing from the previous app stays in VRAM.

## Run it

You need Node 22.6+, Python 3.10+ and a [Modal](https://modal.com) account, or a GPU of your own ([below](#on-your-own-gpu-without-modal)).

```sh
# 0. what is missing: Node, Modal login and secrets, Hugging Face license access per model, .env
python tools/doctor.py

# 1. secrets (once). Pick the Modal workspace first: in .env, RIVERFIELD_MODAL_PROFILE=<profile from `modal profile list`>
python tools/setup_token.py                       # gateway token: Modal secret "riverfield" and .env get the same value
modal secret create huggingface HF_TOKEN=hf_...   # accept the gated licenses on the Hub first (doctor.py checks them)

# 2. models into the "riverfield-models" volume, per pack (see packs/index.json)
python tools/catalog.py packs
modal run infra/modal_app.py::download --pack image

# 3. backend (private: it needs the token)
modal deploy infra/modal_app.py                   # RIVERFIELD_GPU=A10G to try the 24 GB plan

# 4. web app
npm install
# in .env (made by step 1): COMFY_BASE_URL = the URL printed by step 3
npm run serve                                     # http://127.0.0.1:3000
npm run app -- create-image --set prompt="a red bicycle against a white wall"   # or from the terminal
```

On Windows PowerShell, environment variables go before the command as `$env:RIVERFIELD_GPU = "A10G"; modal deploy ...`.

### On your own GPU, without Modal

`tools/local_backend.py` runs the same backend as `infra/modal_app.py`, on your machine: ComfyUI at the pinned commit
with the pinned custom nodes, `comfy-api-proxy` next to it and the token gateway in front. Run it in a Python
virtualenv that already has the PyTorch build for your GPU ([pytorch.org](https://pytorch.org)).

```sh
# 1. ComfyUI, the custom nodes and comfy-api-proxy (once)
python tools/local_backend.py setup ~/riverfield-comfy

# 2. the models of the apps you want, by pack (packs/index.json says which apps each pack serves)
python tools/local_backend.py download ~/riverfield-comfy image-flux3 --dry-run   # what is missing, and how big
python tools/local_backend.py download ~/riverfield-comfy image-flux3             # gated repos: HF_TOKEN or `hf auth login`

# 3. a gateway token in .env, then the backend: ComfyUI :8188, comfy-api-proxy :8189, gateway :8000
python tools/setup_token.py --env-only
python tools/local_backend.py serve ~/riverfield-comfy      # ComfyUI flags after --, e.g. -- --lowvram

# 4. in another terminal, with COMFY_BASE_URL=http://127.0.0.1:8000 in .env
npm install
npm run serve                                               # http://127.0.0.1:3000
```

Models go to `<dir>/models`; `--models` points at a model folder you already have instead. Which apps fit your card:
the *On a 24 GB card* column of [the app table](#apps) and the [VRAM map](docs/vram-map.md). Checked on 27 Oct on a
CPU-only machine, setup to a finished run of the model-free `smoke` app through the gateway; the GPU apps send the
same workflows as on Modal.

### The web app

`npm run serve` opens a studio laid out like the one it rebuilds:

- **Explore**: featured apps as video cards, the studios, and one lab example per app.
- Pointing at **Image**, **Video** or **Audio** in the top bar opens a category menu; **Prompt** and **Directors**
  are grouped first in Video. Categories expand inside the menu, one at a time, so the panel opens compact; models
  are a separate collapsible section.
- **Image** and **Audio**: prompt-first apps. Results fill the page and a floating bar holds the prompt, reference
  images (click **+**, drop or paste them), one chip per setting, the number of generations and **Generate**, which shows
  how long the lab example took on the GPU.
- **Video** (and the upload-first tools): controls in a left column (*Create video*, *Edit video*, *Motion control*),
  results on the right.
- **Director** apps (`studio-director`, `pika-studio-director`, `h3-studio-director-flash`, `h3-piflow-director`, `ltx-director`) open a **Material Planner** on the right: a media bin
  with thumbnails and drop targets, a frame-accurate timeline whose GEN windows snap to `5+17n` frames, trimmable
  video/audio clips with edit-style snapping (neighbours, zero, playhead) and a live drop preview, per-segment prompts,
  ordered `<Picture N>` / `<Audio N>` references, a global prompt and the Generate button. With no media in the bin the
  timeline runs **pure text-to-video**; references to a picture or audio whose file is gone are dropped automatically.
  The technical column on the left keeps the model/sampler controls, or only the safe ones in the locked Pika app.
  H3 directors and LTX Director expose an **Enhance prompt with Qwen3.8** toggle, off by default; it rewrites the
  global prompt and every Material Planner segment in order, feeds the previous scenes as context, tells the writer
  which segment it is enhancing, and can use the supplied pictures and clips. The LTX writer follows the official LTX
  2.5 prompting guide; segment timing and reference assignments are preserved. The sequential LTX director has the same
  Qwen writer for its chained segments, with the earlier segment prompts supplied as continuity context.
  `layout: "director"` in `app.json` is what selects this layout; the panel is `web/js/director.js`.
- Every app has **History** (what you generated with it), **Library** (the lab example, *Load this example*) and
  **How it works** (models and licenses, VRAM by phase, the download and terminal commands, and *Download the
  workflow*: drop it on ComfyUI's canvas to open the app as nodes and chain it with others).
- A select marked `multiple` takes up to a few options at once and sends them in the order picked (Cinema Studio
  Video's camera moves are numbered; AI Influencer's facial features, distinctive traits and accessories). Apps that
  list each other under `modes` show a switch at the top of the form: *Image / Video* in Cinema Studio, *New character
  / Your photo* in AI Influencer.
- **Use in…** on any image or video result (in History and in the viewer) puts the file into another app and opens
  it: the usual next steps first (Image to Video, Motion Transfer, Relight, Upscale…), then every app that takes it.
- An image input marked `paint` in `app.json` (`inpaint`) opens a brush over the photo it names: what you paint becomes
  a white-on-black mask the size of the photo (`web/js/paint.js`).
- A thumbs-down on any lab example (Explore, Library, the viewer, the effects picker) marks it *mediocre*. The marks
  live in `lab/flags.json` (key `<app>` or `<app>/<input>/<option>`), **Library → Lab examples → Mediocre** lists them,
  and `lab/publish.py` clears a mark when a new run replaces that example. It is how a reviewer tells the lab which
  results need a better model, LoRA or prompt.
- **Apps** lists every app by category; **Library** shows everything you generated; **VRAM map** draws each app's
  weights, largest phase and measured peak against 24 and 48 GB.
- **Compare** (on any result) puts it next to another file side by side, or as a wipe for two images; videos play in
  sync. Drop the result of the same prompt from Higgsfield, or anything else; dropped files never leave the browser.
- The **GPU** pill says whether the backend is warm (asking never wakes it) and wakes it on request, so a cold start
  happens while you prepare the inputs. When warm it shows the VRAM in use and which app is loaded.
- English or Spanish (the globe button); it follows the browser until you pick one.

Runs are recorded before they are submitted and kept in `out/history/<id>/` (inputs, outputs and a `meta.json` with
the values, the seed that was used, and timings), so they survive a closed tab, the backend's retention and a server
restart; runs still going when the server stops are picked up again. *Recreate* puts any result's inputs and settings
back in the form.

### A private link to the studio

To let someone else use your RiverField (a reviewer, a friend) without installing anything, the same web app runs on
Modal next to the backend, behind a passcode:

```sh
python tools/setup_demo.py            # once: a passcode → Modal secret "riverfield-demo" and .env
modal deploy infra/web_app.py         # the web UI on a small CPU container that scales to zero
python tools/setup_demo.py --link     # the link to share: https://<workspace>--riverfield-demo.modal.run/?key=…
```

The link sets the passcode as a cookie; without it every page and API call gets a passcode page. Runs are capped at
30 a day (UTC) and 2 at a time, so a shared link cannot run up the GPU bill (`RIVERFIELD_MAX_RUNS_PER_DAY` and
`RIVERFIELD_MAX_ACTIVE` at deploy time change that); the GPU pill shows how many are left. Lab marks are read-only
there, uploads stop at 100 MB, and the history lives in the `riverfield-web` volume. Running `setup_demo.py` again
changes the passcode and locks out the old link once you redeploy.

Any ComfyUI works as the backend: run `comfy-api-proxy` next to it and `python infra/gateway.py` in front, and point
`COMFY_BASE_URL` at the gateway. Pointing it straight at a `comfy-api-proxy` (or another Comfy API v2 endpoint) works
too; only the unload-between-apps step is skipped. An app marked `draft` (the four-chain `ltx-director-4seg`, today) stays locked in the UI and
the CLI until you set `RIVERFIELD_DRAFTS=1` (or pass `--draft` to `npm run app`).

## The LoRA lab and the gallery

`lab/cases.json` lists experiments: reference images, clips and a song are generated first, then the apps and LoRAs that have cases run on them with a fixed seed. Each app with a lab case has a *showcase* case, so one command makes an example of every app that has one:

```sh
modal run --detach lab/lab_modal.py --showcase    # one example for each app that has a lab case + the references they need (139 cases)
modal run lab/lab_modal.py --pull <run_id>        # only if the terminal closed before the end: copy back and publish
```

The effects app has one case per effect (`fx-*`, 24 of them, on synthetic people, objects and scenes made
by `z-image` in the same run). Its effect picker is a *gallery* input, so `lab/publish.py` also keeps one example per
effect (`web/examples/effects/options/`): the picker shows them as cards and *Explore* gets a wall of effects. A run
of a few effects adds to that gallery without replacing the rest.

```sh
modal run --detach lab/lab_modal.py --apps effects --shards 4   # 24 effects + their 19 reference stills, on 4 GPUs at once
modal run lab/lab_modal.py --only fx-cakeify,fx-squish          # re-run a few after changing their prompt
modal run lab/lab_modal.py --only tplx-*                        # a pattern works too (fnmatch)
```

`--shards N` works with any selection: it splits the cases over N GPU containers that run at the same time, keeping
the cases that read the same reference together so each reference is made once (the 24 effects become 4 groups of
6). The GPU time stays about the same, plus loading the models once per container; the wait drops to about 1/N.
The groups write to `<run_id>-s1`, `-s2`… on the volume and come back merged into one `lab/results/<run_id>`, with one
`review.html`; `--pull <run_id>` merges them the same way.

Runs can also come from a queue, so that someone working on the repo (an assistant included) can ask for a run
without waiting for you to type it. You start the watcher once, in a terminal where `modal` is logged in:

```sh
python tools/lab_queue.py            # watches lab/queue/; Ctrl+C stops it, a file lab/queue/STOP pauses it
```

A job is a file `lab/queue/<name>.job.json` such as `{"only": "tpl-face-swap,tplx-face-swap-*", "note": "why"}`. The
watcher runs exactly `modal run lab/lab_modal.py --only <only>` (plus `--shards N` if the job asks, up to 4), one job
at a time, saves the output to `<name>.log` and writes `<name>.done.json` with the exit code, the run id and the
"N/M ok" line. It accepts nothing else: no deploy, no other command, only case ids and patterns that exist in
`lab/cases.json`, at most 60 cases per job and 12 jobs a day (`--max-cases`, `--max-jobs`); a job outside that gets a
`<name>.refused.json` with the reason. Your Modal login never leaves your machine.

`--detach` keeps the GPU job running if the terminal closes; the run id is printed at the start. Missing models are
downloaded first on a CPU container, so no GPU is billed while they arrive (the models these cases load are
104 files, about 355 GB). Then one GPU container runs the cases, recording time and peak VRAM, and keeps going when one fails;
a case whose model could not be downloaded (say, a license not yet accepted) is skipped with the reason. Every output
also gets small web versions (a card, a poster for videos, a web-sized copy). At the end the run is copied to
`lab/results/<run_id>`, `review.html` is built there for rating, and `lab/publish.py` copies one example for each app that has a case into
`web/examples/` (its output plus the reference files it was given): the web UI uses it as the app's card and video
loop, in *Explore*, in each app's *Library* tab, and for *Load this example*, which puts the same inputs and settings in
the form so you can run it again and compare.

```sh
modal run lab/lab_modal.py                        # every case (LoRA comparisons included) on an L40S
modal run lab/lab_modal.py --apps camera-moves,relight   # only these apps (their reference cases come along)
RIVERFIELD_GPU=A10G modal run lab/lab_modal.py --only ic-clean-plate    # 24 GB parity check
python lab/publish.py lab/results/<run_id>        # republish examples from a run you already have
python lab/review.py lab/results/<run_id> --apply-peaks   # measured VRAM into each app.json
python tools/comfy_validate.py --comfy-dir /path/to/ComfyUI --placeholders --lab lab/cases.json   # free, CPU: every case's prompt is valid
```

## Add an app

1. Get the workflow in API format: add a recipe to `tools/build_apps.py` (official template + explicit edits), or
   export it from ComfyUI with *Export (API)*. A fixed prompt over a pipeline that already runs is one line in
   `tools/template_apps.py` instead (see *Template apps* above). For any other workflow, `tools/import_workflow.py`
   writes the first draft of steps 1 and 2 (see below).
2. Write `apps/<id>/app.json`: inputs and where each one binds (`node` + `field`), outputs, and every model with its
   Hugging Face repo, size and phase. The schema is `schema/app.schema.json`. A `select` option can carry `sets`
   (extra node fields written when it is chosen, like the LoRA file that goes with a style); a string in `sets` may
   use `{input_id}` placeholders like a bind template (each effect writes its LoRA's prompt, with its trigger words, around
   your `{subject}`). `presets` change several fields at once (the 4-step mode of `camera-moves`), and a select marked
   `"gallery": true` is shown as cards with one lab example per option. `"bypass"` names pass-through nodes to remove
   (and rewire) when their toggle is off or when the backend does not ship their class — that is how the ROCm SLA
   node stays optional on CUDA/XPU; `"hidden"` keeps an input out of the generic form (a custom panel owns it) and
   `"layout": "director"` opens the Material Planner panel.
3. Check it:
   ```sh
   npm run validate                                # schema, bindings, declared models vs. loaders
   bash tools/ci_comfyui.sh /tmp/comfyui           # once: CPU ComfyUI at the pinned commit + pinned custom nodes
   python tools/comfy_validate.py --comfy-dir /tmp/comfyui --placeholders
   python tools/catalog.py all                     # packs and VRAM map
   npm test
   ```

### From any ComfyUI workflow

```sh
python tools/import_workflow.py my_workflow.json --id my-app --name "My App"   # API or UI format
```

It reads the graph and writes `apps/my-app/app.json` + `workflow.api.json` as a draft: the image, video and audio
loaders become inputs, the positive prompt, seed, steps, size and titled primitives become fields, every `Save…` node
an output, and every loader file a model, with its Hugging Face repo, size and license when `packs/` already knows the
file. Then it runs the validator on the new app and prints what to check by hand. Details and limits:
[`docs/import-workflow.md`](docs/import-workflow.md).

`tools/comfy_validate.py` creates empty model files and tiny inputs so ComfyUI's own validator can check a workflow on
any machine, CPU included. `tools/ui2api.py` converts UI workflows (with subgraphs and dynamic widgets) to API format
using the node definitions in `tools/object_info.json`.

## Credits and licenses

Code: MIT. Model weights are not in this repository and keep their own licenses, listed in each `app.json`
(Apache-2.0, MIT, OpenRAIL, LTX-2.x Community License, FLUX Kommunity License, Krea 2 Community License, SAM License,
Stable Audio Community License, MiniMax H3 Community License, MiniMax-Music3 Community License). Some community LoRAs are research-only or non-commercial
(Cameraman v2 in `camera-copy`), and one states no license on its model card (lightx2v's MiniMax-H3 Turbo in `reshoot`;
its code repository is Apache-2.0); their `app.json` says so and the web UI shows it next to the model. Workflows are adapted from ComfyUI's official templates, Lightricks' ComfyUI-LTXVideo examples and Comfy-Org's comfy-reshoot (MIT);
the cloud text-encoder branch in Lightricks' examples is removed so every app runs on open weights only. Camera and
lens vocabulary in `cinema-studio` comes from [open-higgsfield-ai](https://github.com/sunnychase/open-higgsfield-ai) (MIT).

**MiniMax Music 3 is not Apache-2.0**: `music`, `music-turbo` and `music-turbo-hq` use the
[MiniMax-Music3 Community License](https://huggingface.co/MiniMaxAI/MiniMax-Music3/blob/main/LICENSE).
Among its conditions: commercial products/services must prominently display “MiniMax-Music3”; aggregate
annual revenue from the covered products/services above US$20M requires prior written authorization.
Products or hosted services offered to third parties must also implement and maintain safeguards against
prohibited uses. Read the full license and acceptable-use policy before deploying a service. These
conditions concern the model, not RiverField's MIT-licensed code; community Turbo LoRAs retain their own terms.

LoRAs outside `effects`: Lightricks' IC-LoRAs (LTX-2.x Community License); joyfox's LTX-2.3 transition LoRA (`transitions`,
`morph` and the four templates on it), dx8152's Multiple Angles and lightx2v's Qwen-Image Lightning (Apache-2.0); lovis93's
next-scene v2 (MIT); elix3r's talking-head LoRA in `talking` (OpenRAIL); Cseti's CrossView Warp in `reshoot` (MiniMax H3
Community License). `face-swap` masks the face with Comfy-Org's MediaPipe face landmarker (Apache-2.0).
20 of the 24 effect LoRAs in `effects` are [Remade-AI](https://huggingface.co/Remade-AI)'s; the other 4 are by
[joyfox](https://huggingface.co/joyfox) (Bullet time, Money rain; its repos moved there from valiantcat and laozou),
[ostris](https://huggingface.co/ostris) (Dolly zoom) and
[lvfengchun](https://huggingface.co/lvfengchun) (Steam from nose and ears), all Apache-2.0. Each effect's prompt follows the
example on its model card and keeps its trigger words. Nine of Remade-AI's image-to-video LoRAs are left out: the ones that undress someone, fire a gun, make two
people kiss, or put a franchise character or a religious figure on screen. Four more came out wrong in three lab rounds (Painting,
Pirate captain, Zen, Crash zoom out) and four were taken out to keep the app SFW (Jungle, Samurai, Warrior, Jumpscare); Remade-AI's
Dolly effect and Bullet time were replaced. joyfox's smoke outfit change and gothic transformation LoRAs worked in the lab but were
left out for the same reason: the first dresses people in the outfits of its examples (a bunny suit with a corset, a tight dress,
a school uniform), the second puts gloved hands from someone unseen on the person's shoulders.

Use footage and characters you own or have permission for. Every app except `moss-turbo-jib-mix` is meant for
SFW work; that app is marked **18+** and its local Jib Mix checkpoint is uncensored.

The five H3 Flash apps use BennyDaBall's [HyperFlow INT8 loader](https://github.com/BennyDaBall930/comfyui_hyperflow_int8_nodes)
and [H3 Flash INT8 checkpoints](https://huggingface.co/BennyDaBall/HyperFlow-H3-Flash-INT8-ComfyUI), plus
[Video-Rebirth's Flash sigma nodes](https://github.com/Video-Rebirth/ComfyUI-HyperFlow-Flash) (MiniMax H3 Community
License). `moss-turbo-jib-mix` uses J1B's Jib Mix Moss Realistic V2 (Civitai model 3016339), a local file with its
own Civitai terms; it is the only app here marked 18+.

### Piloter Riverfield depuis BlackRiver Workspace

Connectez le MCP HTTP local à `http://127.0.0.1:3010/mcp`. Work et Chat peuvent chercher `production_scope` pour retrouver les IDs de production, de saison, d'épisode et les références. `get_app` et `plan_segments` décrivent le workflow et ses fenêtres natives. `run_app` soumet une preview, `register_candidate` l'associe à la scène, `analyze_scene` produit ses preuves visuelles et ASR, puis `render_production` peut repartir de la preview vérifiée. Les décisions canoniques restent des actions explicites. Pour Flash H3 Studio Director, passez `app: "h3-studio-director-flash"` et la durée de segment voulue à `plan_segments`. Le profil Build & Test utilise 0,1 MP. Le paramètre `steps` du manifeste Flash offre 4, 6 et 8.

Pour limiter le contexte envoyé au modèle, commencez par `production_scope` pour les IDs et références. Filtrez par `assetCategory` ou `assetQuery` pour obtenir les chemins correspondants. `get_production` renvoie un résumé par défaut. L'export complet reste accessible avec `includeSnapshot: true` ou via l'API HTTP de production. Utilisez `list_apps` avec `section`, `query` et `nextOffset` si nécessaire, puis `get_app` pour les réglages exacts d'un workflow.

Avec un runtime local géré et compatible dans BlackRiver, `prepare_app_run` et `prepare_production_render` utilisent son URL OpenAI locale et l'identifiant du modèle chargé pour écrire les prompts. Riverfield choisit le texte système exact de son manifeste par mode, conserve la continuité et l'ordre des images, puis valide les prompts produits. Le GPU passe à ComfyUI après cette étape ; le rendu utilise les prompts déjà préparés. Une erreur de préparation est renvoyée avant le rendu. L'option explicite de désactiver l'enhancer est conservée. Le chemin local prend en charge le texte et PNG/JPEG/WebP avec un modèle vision. Les vidéos de référence restent à traiter par l'enhancer vidéo Riverfield.

Le writer doit être sur la boucle locale, au chemin `/v1`. Les requêtes de préparation et le contrôle asynchrone adjoint sont réservés aux services locaux ; les déploiements hébergés conservent leur chemin existant. Un `start` ou `resume` du run de production s'arrête au point de décision prévu par le moteur. Une préparation reste utilisable 24 heures pour la révision et la scène enregistrées, y compris après redémarrage. `prepare_production_render` renvoie les prompts finaux, le modèle, la révision et `preparationId`. L'API locale `GET /api/productions/:id/runs/:runId?preparationId=…` permet de consulter le même enregistrement. Les fichiers d'audit restent dans `RIVERFIELD_OUT/workspace-preparations` et contiennent le texte final.

Pour démarrer ou reprendre en arrière-plan une nouvelle scène dont l'enhancer est activé, passez `preparation_id` à `control_production_run`. Utilisez `use_riverfield_enhancer: true` pour choisir explicitement l'enhancer Riverfield. Une scène déjà soumise, réutilisée ou dont l'enhancer est désactivé peut avancer avec ses réglages existants. Une modification du plan demande de préparer la scène à nouveau.

Les commandes en arrière-plan gardent un reçu par `request_id`. Après interruption du serveur, un reçu actif passe à `interrupted`. La reprise vérifie l'identifiant du job d'origine pour éviter de le soumettre une deuxième fois. L'attente d'un rendu ou d'une observation est limitée à 48 heures par défaut (`RIVERFIELD_PRODUCTION_JOB_TIMEOUT_MS`). La récupération des rendus de production utilise la même fenêtre après redémarrage. En cas de `timeout` ou de suivi `lost`, le run passe en pause et conserve l'identifiant du job. Vérifiez la file du backend avant de reprendre ou de libérer le GPU.

Les agents H3 Director peuvent passer `asset_ids` par emplacement avec `values.production_id`. Riverfield vérifie le catalogue et les octets avant la préparation. Les images suivent l’ordre local du segment dans le Material Planner. Une liste vide reste vide et `<Picture 1>` désigne toujours la première image réellement fournie au segment. Les rédacteurs Workspace non vidéo refusent les vidéos en entrée avant rendu.

Pour la préparation Workspace, le modèle local actif reçoit une requête indépendante à deux messages. Riverfield résout le prompt système et les réglages de TextGenerateV2 depuis le workflow autonome et son mode installé. Les champs reconnus par le moteur sont transmis et les écarts sont enregistrés. Les brouillons et répliques viennent du directeur conversationnel. Un reçu immuable lie chaque réponse validée et ses empreintes aux références puis au job de rendu. Les segments déjà enregistrés sont repris après interruption. La branche d’amélioration intégrée au graphe de rendu est désactivée sur le chemin préparé.

Pour une production Flash, `plan_director_batches` reçoit la durée en secondes, une description simple de ce qui se passe avec les répliques exactes et les IDs ordonnés des références de chaque segment. Riverfield aligne le nombre d’images. Le rédacteur reçoit ce brief et les images du segment dans l’ordre, avec les instructions installées du workflow autonome. Les reçus signalent les écarts repérables dans les répliques fournies séparément. La piste audio permet de vérifier ce qui a été réellement prononcé. Il enregistre un plan à coupes franches dont chaque lot respecte les emplacements de média de l’app. Soumettez chaque poignée `director_batch` à `run_app` avec les mêmes réglages techniques. Les lots possèdent une clé stable. Après leur succès, `assemble_director_batches` vérifie les reçus, les formats vidéo/audio et le nombre d’images attendu, puis assemble sans réencodage. Les reçus se trouvent sous `out/workspace-app-preparations`, `out/workspace-preparations` et `out/workspace-render-audit`.

Pour une revue pilotée par BlackRiver, `analyze_scene` utilise son modèle de vision actif et le Qwen3-ASR activé dans Halogen NPU. Le champ `asrModel` précise le checkpoint voulu. BlackRiver revérifie les fichiers existants après un changement de version Halogen avant d’ouvrir le worker NPU à la demande. La revue conserve les résultats partiels et indique les étapes en échec. Sans plafond explicite, Riverfield adapte le budget au nombre de plans, jusqu’à 48 images extraites. Si les plans dépassent le nombre d’images par appel, Riverfield les répartit en lots successifs avec le même observateur natif. Chaque lot conserve son prompt et ses preuves. BlackRiver relance une seule fois une réponse coupée à 4 096 tokens, avec une limite de 8 192 tokens et le même prompt système. Un plafond explicite reste strict. Les lots complets restent dans le rapport, avec la couverture réelle et le statut de l’étape. La comparaison relit les segments enregistrés qui chevauchent la scène et applique les règles de comparaison Build quand le reçu indique ce profil. `get_observation_evidence` avec `view: "report"` lit la transcription, les observations visuelles ou les constats de comparaison par pages. `media` peut extraire une image d’une vidéo de plus de 120 secondes.

Le writer local attend jusqu'à 10 minutes par prompt ou segment (`RIVERFIELD_WORKSPACE_WRITER_TIMEOUT_MS`). Le contrôle de raisonnement est déterminé par le workflow et les capacités du moteur actif.

Avec le backend Linux démarré par `run-backend.sh`, Riverfield possède son processus ComfyUI. Après un handoff BlackRiver, le gateway attend que les deux files soient inactives, demande au worker de refuser de nouveaux prompts, puis confirme la sortie du processus avant de rendre le GPU au LLM. ComfyUI reste arrêté entre deux générations. Un lancement manuel avec `./start.sh` remet aussi ComfyUI en route et attend son URL directe (8189 par défaut). `./start.sh --on-demand` garde le démarrage à la demande. Le proxy, le serveur web, le MCP et les reçus restent disponibles. Les backends ComfyUI externes gardent leur cycle de vie et le mécanisme `/free`.

`start.sh` retrouve les services déjà en écoute et `stop.sh` attend l’arrêt des processus de ce checkout, même si un ancien fichier PID est périmé. Les journaux de lancement et d’arrêt sont `start.log` et `stop.log` dans `/tmp/opencode/riverfield`. Le gateway consigne les refus de mise en veille du worker dans `backend.log` avec le code HTTP de ComfyUI.

Une fois les services inactifs, redémarrez le serveur web et le MCP pour charger les nouveaux outils puis reconnectez le plugin dans BlackRiver. Le backend ComfyUI et les dossiers de données existants sont réutilisés.


### Scene observation from BlackRiver Workspace

The local MCP integration supplies the active BlackRiver model and prepared Halogen NPU ASR endpoint when it calls `analyze_scene`. Riverfield still selects the candidate and its scene bindings, extracts timestamped evidence with FFmpeg, builds its existing visual and comparison system prompts, and validates and stores the structured report. The Workspace route sends the same prompts and ordered images to the local model. ASR uses Qwen3-ASR and records transcript-only evidence when utterance timestamps are unavailable. The built-in Riverfield observer remains available from Riverfield’s own UI.

For a managed production run, the render pauses at the registered candidate. BlackRiver releases ComfyUI and restores the primary model before resuming observation. An unavailable model or unsupported native AV mode produces an explicit error. Sampled visual observation requires a local image-capable model. The desktop and local MCP services must both support the Workspace observation contract.
