# Native RiverFlash backend

Riverfield integrates [RiverFlash](https://github.com/BlackRiver-AI/RiverFlash) as an optional,
dedicated native video backend while RiverFlash remains an independent project (same BUSL-1.1 license
and upstream Tela provenance; no model weights hosted). The backend lives in
`server/riverflash-backend.ts` and never imports Python, PyTorch or ComfyUI.

## Apps and profiles

| App | Profile | Default backend | Explicit alternative |
|---|---|---|---|
| `h3-ref2va-riverflash` ("H3 Ref2VA — RiverFlash") | `h3-ref2va-dwd2step-spark` | native RiverFlash HIP | `backend: "comfyui"` delegates to `h3-piflow-r2v` |
| `h3-fl2va-riverflash` ("H3 FL2VA — RiverFlash") | `h3-fl2va-dwd2step-v8` | native RiverFlash HIP | `backend: "comfyui"` delegates to `h3-piflow-flf2v` |
| `relayvsr-upscale` | `relayvsr-upscale` | native RiverFlash HIP | `backend: "comfyui"` runs its existing RelayVSR workflow |

Both H3 apps run the V8 native profile with the same model set and structured argv:

- FL2VA INT8 ConvRot DiT (`diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors`)
- Qwen3.8-27B W4A8 text encoder
  (`text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`) + Plato vision key
  (`plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors`) and its token-zero sink
  (`plato_keys/h3_qwen32b_token0_sink.safetensors`, from the ComfyUI H3 text encoder node's `keys/` directory)
- video VAE (`vae/minimax_h3_lynnreal_light_vae_int8_convrot.safetensors`, keyframes/encode only)
  and audio VAE (`vae/minimax_h3_audio_vae_fp32.safetensors`)
- pi-H3 1.5 2-step and 4-step DWD adapters
  (`loras/pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors`,
  `loras/pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors`); the `steps` input (2 or 4, default 2)
  selects the matching adapter and `--steps`
- pi-Flow sampler, shift `12/3`, CFG `1.0`, `--quant dit=int8`, `--quant text=int8`,
  `--quant vae-video-dec=int8`, `--lora none`, `--attention-profile v8` (V8 SLA + BlockSparse stack;
  no `--spark` or `--cuda-graph` flags)
- native synchronized 32 kHz stereo audio, no video VAE decoder (`SolH3DWDHead` direct pixel decode)
- ~0.5 MP default at 16:9 snapped to 32 px (928×544), exact V8 frame formula
  `max(5, py_round(seconds*24)) + (5 - (max(5, py_round(seconds*24)) % 17)) % 17` with Python
  round-half-even (3 s = 73, 5 s = 124, 10 s = 243, 13 s = 328 frames); any positive duration is
  accepted and both requested seconds and actual snapped frames/seconds are recorded in the receipt
- optional native RelayVSR x2/x4 post-upscale (`--upscaler relayvsr-x2|x4:detail=...`) chained after
  the DWD decode, preserving FPS, frame count and audio

`h3-ref2va-riverflash` mirrors `MiniMaxH3ReferenceToVideo` semantics: prompt + optional independent
reference images `image1..image4` (never composited), each staged and passed as its own `--ref` in
order. `h3-fl2va-riverflash` mirrors `MiniMaxH3ImageToVideo`: prompt + optional `first_frame` and
`last_frame` (neither = T2VA, first-only = I2VA, last-only = L2VA, both = FL2VA), passed as
`--first-frame` / `--last-frame`; it accepts no Ref2VA reference images. Both expose explicit
`backend` (`riverflash` default or `comfyui`), aspect, megapixels, duration, steps 2/4, seed 42
default, RelayVSR upscale/detail, and the SuperPrompt production controls (`superprompt` toggle,
`segment_duration`, derived `segment_count`) described below.

The full V8 argv order is:
`render --checkpoint minimax_h3_fl2va_pruned_int8_convrot.safetensors --quant dit=int8 --quant
text=int8 --quant vae-video-dec=int8 --lora none --dwd-adapter <2step|4step matching steps>
--sampler piflow --steps <2|4> --shift 12/3 --cfg 1.0 --text-encoder
qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors --plato-key
<modelsDir>/plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors --video-vae
minimax_h3_lynnreal_light_vae_int8_convrot.safetensors --attention-profile v8
[--ref path ... | --first-frame path / --last-frame path] --size WxH --frames N --audio generate
--seed S --prompt @file --preview off [--upscaler relayvsr-x2|x4:detail=...] -o out.mp4`.

HD refinement via H3 latent upscaler, audio/video references, listed/chunked Spark paths and other
unvalidated modes are not exposed. The ComfyUI backend is always an explicit caller choice; a
missing or broken RiverFlash executable returns `BACKEND_UNAVAILABLE` and never silently runs
ComfyUI.

The RelayVSR app accepts the existing x2/x4 DiT + Flash VAE checkpoint pair (mismatched factors are
rejected before dispatch), a `detail` value in `[0, 1]` and a seed. Native output dimensions are
`input_width * factor` by `input_height * factor`; frame count, FPS and audio presence are validated
against the input.

## SuperPrompt production (explicit Prompt Generator)

Both H3 RiverFlash apps expose a functional `superprompt` toggle (GUI form and MCP
`workflow_parameters`) which is their ONLY compile gate — identical in the GUI and MCP — plus the
manual batcher inputs, `segment_duration` and the server-derived `segment_count` (all visible in
the GUI only for SuperPrompt production, never for the direct prompt path):

- `superprompt` off/absent: the supplied native H3 prompt runs directly as one clip (existing
  single-clip behavior, byte-for-byte, no compilation).
- `superprompt` on: explicit Prompt Generator production — Riverfield is the execution engine, the
  external LLM is the director. Supply the manual SimplePromptBatcher inputs: `batch_prepend`
  (shared prepend), `batch_briefs` (ordered scene briefs, exactly one per line) and optional
  `batch_append`; a single clip uses the `prompt` field as one scene brief. `duration` is the
  TOTAL production duration and `segment_duration` the requested segment length; Riverfield derives
  the authoritative segment count with the exact V8 episode arithmetic and the brief line count
  must agree with it (`BATCHER_BRIEF_COUNT_MISMATCH`). The original SimplePromptBatcher node
  semantics wrap every ordered scene brief with the identical shared prepend/append (used
  VERBATIM, exactly as typed), and the original Prompt Generator processes each combined brief
  independently: the authoritative original system prompt (the supplied ref2va minimax h3
  sytem.txt for Ref2VA with the ordered reference images, or fl2va et t2v et i2v minimax.txt
  for the shared modes — exact bytes, header lines, whitespace and final instructions included;
  never a ComfyUI workflow node extract) is sent byte-for-byte under the manual generation
  parameters — no internal creative director, injected instructions, semantic
  validation or repair — and emits the native H3 prompt itself; RiverFlash executes each native
  prompt verbatim as an independent job on the exact frame grid, and the ordered clips are
  assembled losslessly with the existing Riverfield assembly. The final film is the parent run's
  assembled output; each segment keeps its own History run, native engine receipt and duration
  contract, and the parent receipt records the plan, every segment's requested/actual durations
  and frames, the per-segment Prompt Generator timings and the assembled duration.

The production controls are Riverfield routing inputs: they never reach the native argv, and the
per-segment executions use exactly the same V8 model stack, DWD adapter, attention profile and audio
path as a single-clip run. Multi-segment production is native-only; `backend: "comfyui"` with a
multi-segment plan is rejected (`SUPERPROMPT_PRODUCTION_NATIVE_ONLY`). See
[`docs/superprompt-compiler.md`](superprompt-compiler.md) for the compilation contract.

**GPU handoff after compilation.** The compiler model is loaded into ComfyUI by the compilation. As soon as the compilation finishes (success or failure), Riverfield releases ComfyUI's
cached models through the existing gateway `/riverfield/release` and re-parks Halogen, before the
first native segment asks for admission — the native HIP process must not wait behind the compiler
weights on unified memory, and no manual service restart is needed. Admission safeguards are never
weakened: while a segment waits, the run reports the exact refusal reason from the gateway (for
example an external model server holding RSS), so an operator can see precisely what holds the
memory.

**Assembly.** Ordered segments are assembled by the existing Riverfield assembly
(`MediaTools.concatMany`), which concatenates the video and audio streams separately and multiplexes
them losslessly: the classic concat-demuxer path shifts the video track by one AAC frame (31 ms)
whenever audio is present, inflating the container duration (the 1449-frame/60.364 s discrepancy on
a 1448-frame/60.333 s plan). The separated path preserves every video frame and audio packet
bit-for-bit (`-c copy` only, no re-encode), keeps both tracks starting at zero and the container
duration exactly at the planned frame count. Receipts and run metadata record the video track's own
frame count and duration (per-stream), never a duration-derived frame estimate, plus the container
and audio measurements.

**Progress semantics.** The parent run's progress is the overall production fraction:
(completed segments + current segment fraction) / segment count, with stages that distinguish
Prompt Generator compilation, waiting for GPU memory, `Segment k/N` rendering, and final assembly. A
segment's internal percentage is never presented as a whole-production figure; each segment run
keeps its own internal progress.

## Production inputs and compile-only mode

The manual batcher inputs `batch_prepend`, `batch_briefs` (exactly one scene brief per line) and
optional `batch_append` belong to SuperPrompt production (`superprompt: true`); supplying them
without the toggle is rejected through MCP (`BATCHER_REQUIRES_PRODUCTION`). They are Riverfield
routing controls of the same class as the other production controls: they never reach the native
argv, `mapToComfyUIH3` strips them when delegating to the explicit ComfyUI alternative, and the
parent-level RiverFlash execution resolution relaxes only the native-argv prompt requirement for
them (`promptRequired: false`) — the parent carries no native prompt in multi-segment mode; every
segment child receives its compiled native prompt and keeps full enforcement. The compiled prompts
then render through the existing sequential native RiverFlash executions: the same GPU handoff,
per-segment progress, cancellation, receipts, duration contracts and lossless assembly, unchanged.

`compile_only: true` completes the run after compilation: the native prompts are recorded in the
compilation receipt (`prompt-generator-production`) and one text output per segment, with no video
render launched; it requires `superprompt: true`. The `segment_duration` and derived
`segment_count` fields are visible for SuperPrompt production in the GUI: the count box displays
the live derived value (the exact V8 arithmetic) and flags a mismatch with the scene-brief line
count before submission; the server stays authoritative.

## Configuration

| Environment variable | Meaning |
|---|---|
| `RIVERFLASH_BIN` (or `RIVERFLASH_EXECUTABLE`) | Path to `rf_cli` (default `rf_cli` on `PATH`). |
| `RIVERFLASH_MODELS` (or `TELA_MODELS`) | Model root containing the H3 and RelayVSR checkpoints. |
| `RIVERFLASH_SOURCE_DIR` | Optional RiverFlash checkout used to read the actual `git rev-parse HEAD` for availability/receipt metadata. Mismatch or dirty tracked files never block execution; they set `engine_revision_verified=false` with details. When unavailable the pinned revision metadata is recorded with `verified=false`. |
| `RIVERFLASH_ENV` | Optional JSON object of extra string/number/boolean environment variables for the child process. |
| `RIVERFLASH_TIMEOUT_MS` | Per-job timeout in milliseconds (default 2 hours). |

The pinned validated revision is `RIVERFLASH_PINNED_REVISION` in `server/riverflash-backend.ts`
(`9328cb11c9375cc0cd672e8f89beb0a2edfd6232`, the V8 native-parity commit: Qwen3.8-27B W4A8 +
Plato, LynnReal Light VAE, V8 SLA/BlockSparse/dense SageAttention, chunked GDN and the console
incremental/SSE rewrite). The child environment only inherits a small allow-list of base variables
(`PATH`, `HOME`, `USER`, `LANG`, `TMPDIR`, `LD_LIBRARY_PATH`, `ROCM_PATH`, `HIP_PATH`, `LC_*`) plus
`TELA_MODELS`, `TELA_OFFLINE=1`, `TELA_OVERWRITE=1`, `TELA_PROGRESS=1`, `HSA_USE_SVM=0` and
`HSA_ENABLE_SDMA=0`, then `RIVERFLASH_ENV`.

## Model readiness and missing-model errors

`workflows` and `GET /api/apps` compute RiverFlash availability and readiness from the configured
executable, the pinned revision check and the actual files under `RIVERFLASH_MODELS` — never from
ComfyUI model discovery. Each RiverFlash app reports `ready` and a `backend.availability` object with:

- `executable_available`, `models_directory_configured`, `models_directory_available`;
- `revision_verified`, `revision` (actual git HEAD when available, else pinned), `revision_details`,
  `revision_source`, `pinned_revision`, `engine_revision`, `engine_revision_verified` and
  `engine_revision_details`; revision mismatch/dirty status never blocks availability;
- `missing_models` (required files for the profile) and `missing_optional_models` (for example RelayVSR
  x2/x4 weights on the H3 app);
- per-file `models` statuses (`relative`, `optional`, `available`, `bytes`, plus declared `repo`,
  `gb`, `phase`, `license`) covering checkpoints, the DWD adapter, text encoder, video/audio VAEs, the
  Plato key and optional RelayVSR weights;
- an actionable `error` summarizing configuration or `RIVERFLASH_MODEL_MISSING` problems.

Before a native run is created, the server resolves the execution plan and checks the files required
by that exact plan (including RelayVSR weights when `upscale=x2/x4` is selected). A missing file
returns HTTP 503 with `code: "RIVERFLASH_MODEL_MISSING"`, `backend: "riverflash"`,
`missing_models: ["dir/file", ...]` and revision status. This preflight happens before production
auto-initialization, so a failed model check never creates a production or episode. Missing optional
RelayVSR weights do not block a base H3 run; selecting `upscale=x2/x4` reports them as required.
Selecting `backend: "comfyui"` explicitly still uses the existing ComfyUI alternative.

## Execution, scheduling and lifecycle

1. The HTTP route validates the app inputs and resolves the native or explicit ComfyUI plan before
   creating a run.
2. `startRun` uses the existing one-at-a-time `InferenceQueue`, so RiverFlash never overlaps ComfyUI,
   text inference, native agent model loading or another RiverFlash job.
3. For a native job, Riverfield calls the existing gateway `GET /riverfield/admission?app=...` (RAM/GTT
   headroom, no diagnostic or text lease) and `POST /riverfield/release` (confirm ComfyUI models are
   unloaded) before launching the child process. Queued jobs wait for memory admission and retry with the
   existing backoff policy.
4. `rf_cli` runs with `shell: false` and the V8 structured argv. The prompt is staged verbatim into
   a private temporary `prompt.txt` and passed as `--prompt @file`; references are staged separately
   as `image1..image4` and passed as repeated `--ref` arguments, or first/last frames as
   `--first-frame`/`--last-frame`. The RelayVSR input video is staged in its temp work directory.
5. `TELA_PROGRESS=1` emits `[tela:progress] stage=... step=... steps=... block=... blocks=...
   frames=... width=... height=... stage_ms=...` lines on stderr. The adapter maps them to Riverfield
   progress events alongside log parsing (`stages`, `[tela:perf]`, `cuda_graph captured`, `dwd_adapter`,
   `clip`). A local-only `GET /api/history/:id/log` returns the bounded `riverflash.log` text for the
   RiverFlash Console; it is not part of the public MCP media proxy.
6. Cancellation sends `SIGTERM`, escalates to `SIGKILL` after 5 s if needed, and removes the private work
   directory. Timeouts fail the job with `RIVERFLASH_TIMEOUT`; only missing binaries/models/config
   errors fail before launch (revision mismatch/dirty does not). The temp work directory and staged
   inputs are always removed after the job finishes or fails.

## Receipts, History and Library

Every RiverFlash job stores a `riverfield-generation-receipt-v1` receipt on the History entry
(`Entry.receipt`) exposed by `GET /api/history/:id/media-metadata` and the MCP `job` tool. A native
receipt contains:

- `engine: "riverflash"`, `engine_revision` (actual git HEAD when available, else pinned),
  `pinned_revision`, `engine_revision_verified`, `engine_revision_source`, optional
  `engine_revision_details`, `backend: "riverflash-native"`, `adapter_version`, `profile`,
  executable path and SHA-256, model directory;
- `parameters` (dimensions, frames, seed, requested `duration`, `duration_requested`,
  `duration_actual`, `snapped_duration_seconds`, aspect, megapixels, `steps`, conditioning `mode`,
  reference/first/last flags, prompt chars/SHA-256, `upscale`, `upscale_detail`, output dimensions for
  chained upscale, factor/detail/seed/input hash for RelayVSR, and the exact V8 argv);
- `inputs` (prompt SHA-256, reference slot/name/SHA-256/bytes, first/last frame slot/name/SHA-256/
  bytes, `requested` with requested and snapped durations/frames, or RelayVSR input metadata/hash);
- `timings` (created/started/finished, queue and wall ms, `profile`, `engine_kind`
  `h3-dwd` or `relayvsr`, explicit `stage_labels`, parsed engine stages and `[tela:perf]`: DiT, VAE,
  encode, total, peak VRAM, graph status). H3 DWD labels encode/DWD pi-Flow/DWD direct decode;
  RelayVSR labels input-preprocess/RelayVSR DiT 1-step/RelayVSR Flash VAE decode;
- `output` (durable History file, bytes, SHA-256, ffprobe metadata: width/height, fps, frame count,
  duration, codecs, audio stream/sample rate/channels/duration);
- `logs` summary (parsed progress/stages/perf/graph/adapter/attention/clip lines and log byte size);
- `status` and error text for failed/canceled jobs.

The output is validated before success: H3 requires the expected output dimensions (base dimensions
multiplied by the upscale factor when chaining), the expected frame count when ffprobe reports it, and a
native audio stream. RelayVSR requires preserved frame count, FPS, audio presence and exact expected
output dimensions. A `duration_contract` is recorded for every job (requested vs actual duration,
frames, tolerance, coverage and explicit policy) and included in the receipt; strict mismatches fail
the job. Compiled H3 runs add the `compilation` record (brief, compiled prompt, compiler/model/
config, references, hashes and timing) to the receipt. When the request includes a production scope,
the normal Riverfield production archive path registers the MP4 as a media-library asset
(`sourceRunId`, label, category, tags) and the MCP `media_search` / `media_inspect` tools can retrieve
it. Production asset metadata from `media_inspect` includes `sourceRunId` and `source_run` (status,
generation receipt and lineage), so a chained RelayVSR upscale or later derivative remains traceable
to its native receipt. The explicit ComfyUI alternative records a receipt with
`engine: "comfyui"`, the target app, prompt SHA-256, requested/effective parameters, model
configuration, compilation/duration contract and the same output hash/metadata so the selected
backend is unambiguous.

## Validation evidence

The following was executed on the validated `gfx1151` host with the pinned RiverFlash revision:

- RiverFlash native smokes (`rf_smoke`, `rf_ops_smoke`, `rf_convrot_smoke`, `rf_core_smoke`,
  `rf_linear_smoke`, `rf_flash_smoke`, `rf_conv_smoke`, `rf_attn_smoke`, `rf_dwd_smoke`,
  `rf_spark_smoke`, `rf_relayvsr_smoke`) all pass; `rf_relayvsr_smoke` checks D64/D128 window attention
  against CPU oracles (`max_abs` ≤ 0.00390625).
- Native RelayVSR x2 on the 311-frame production artifact: 832×480 → 1664×960, 311 frames, 24 fps,
  AAC 32 kHz stereo, 86.7 s wall (DiT 28.35 s, Flash VAE 55.68 s, peak 7.11 GiB).
- Native RelayVSR x4 smoke: 128×128 → 512×512, 4 frames, 24 fps, audio preserved.
- Chained H3 DWD + RelayVSR x2: 73 frames, 832×480 → 1664×960, 24 fps, audio preserved, 106.8 s wall
  (base H3 `cuda_graph=ON`, base generator deloaded before RelayVSR).
- Riverfield MCP standalone RelayVSR x2 job: succeeded with verified revision receipt, library asset
  registration via production scope, `media_search` and `media_inspect` retrieval.
- Riverfield MCP real cancellation: RelayVSR job canceled while running, child process terminated, work
  directory cleaned, canceled receipt stored.
- Riverfield MCP H3 production job (4 independent references, exact prompt bytes, 13 s / 311 frames,
  832×480, seed 42, production archive): succeeded and is recorded below.

`npm run typecheck`, `npm run validate` and the targeted Riverfield tests (History, inference queue,
MCP queue admission, agent MCP, runner, pi-H3, render profile, Pika/Relay contract, RiverFlash backend)
pass. The RiverFlash backend tests cover structured argv, exact prompt staging, separate reference
files, cancellation, timeout, missing executable/failure cleanup, explicit ComfyUI mapping, H3 chained
upscale validation and standalone RelayVSR default/explicit backend behavior, plus readiness reporting
for the Plato key/optional RelayVSR weights and revision mismatch/dirty-checkout detection. API-level
tests cover live readiness metadata and 503 missing-model preflight without production auto-creation.

## Limitations

- Only the RiverFlash H3 V8 Ref2VA/FL2VA DWD profiles (`--attention-profile v8`) and RelayVSR x2/x4
  are exposed. Other RiverFlash families (SeedVR2, Ideogram 4.6, H3 latent upscaler `kt=3`) remain
  unported and fail explicitly.
- Native RelayVSR requires matching x2/x4 checkpoints under the same model root as H3.
- The native backend still relies on the configured Riverfield gateway for admission/release, matching
  the existing scheduler contract.

## Final validation record (2026-12-18)

Environment: RiverFlash revision `c827ff97905e2bd7b22d1dd7cd318e45d62cd7cb` built at
`hip/build/engine/rf_cli`, model root with H3 and RelayVSR checkpoints, Riverfield server on
`127.0.0.1:3100`, MCP HTTP on `127.0.0.1:3010`, and the Riverfield gateway on `127.0.0.1:8000`
(admission/release exercised with an idle ComfyUI-compatible release bridge; no ComfyUI model was
loaded during the native runs). Production scope: `riverflash-native-validation`.

1. **Real 13 s multi-character production job through MCP** —
   `run_workflow` `h3-ref2va-riverflash`, job `20261218-171914465-f751`:
   - 4 independent references (`refs_pair_1..4.png`), each passed as its own `--ref` in order;
     archived inputs are byte-identical (`cmp`) with SHA-256 `92bd5ad8…`, `9e0fb4ef…`, `09cbe400…`,
     `b1448302…` recorded in the receipt.
   - exact prompt `prompt_prod_refs_pair.txt` (2,590 chars, SHA-256
     `ec3a2832e7176c0c894a5eb256610d8885837cb69f3e8cbe83919bb748c4ffd7`) transported through MCP
     and staged to `prompt.txt` (`--prompt @...`); receipt prompt hash matches the source file.
   - 13 s → 311 frames, 832×480, 24 fps, seed 42; `backend=riverflash`. Admission `GET
     /riverfield/admission?app=h3-ref2va-riverflash` → 200, `POST /riverfield/release` → 200, then
     `rf_cli` launched with structured argv.
   - Output: H.264 High/yuv420p `832×480`, `311` frames, `12.958333 s`, AAC-LC `32 kHz` stereo
     `12.950 s`; 1,894,039 bytes, SHA-256
     `6a14c3377b340eedbc5178a75495580f811eb70ad39badeb7c7b2f8aeee0486f` (matches History file and
     production asset `asset-20261218-171914465-f751-1`).
   - Engine: `cuda_graph=ON(nodes=5950,replays=1)`, `dwd_adapter conditioning=ref2va refs=4
     dit=checkpoint video_vae_encoder=used video_vae_decoder=bypass`,
     `decode dwd_head: SolH3DWDHead`, Spark top-k 20% / 0 dense steps; pipeline `307.92 s`
     (DiT `287.23 s`, encode `1.39 s`, DWD decode `1.05 s`, peak VRAM `21.88 GiB`); History wall
     `309,107 ms` after `2,079 ms` admission queue.
   - Visual/audio check: all 311 decoded video frames are bit-identical (`mean abs diff 0.0`) to the
     previously validated production artifact; contact sheet shows the orange fox and lavender-grey
     raccoon with alternating speech/waving motion; no black/corrupt frames (max 8 black pixels =
     eyes), brightness `82.97–86.02`, mean adjacent-frame diff `1.426`; decoded audio 829,440 samples,
     RMS `0.11788`, peak `0.9992`, 0 clipped samples, every second non-silent.
   - Receipt `engine=riverflash`, `engine_revision=c827ff9…`, `engine_revision_verified=true`,
     `backend=riverflash-native`, `profile=h3-ref2va-dwd2step-spark`, full parameters/argv, input
     hashes, timings, output hash/metadata and parsed logs. Media library `media_search` returned
     `asset-20261218-171914465-f751-1`; `media_inspect` returned metadata and the receipt.
2. **Scheduler serialization** — while the 311-frame job was running, a second MCP workflow
   (`relayvsr-upscale`, job `20261218-171921358-769c`) was accepted with `queue: 1`,
   `queue_position: 1`, remained `queued` for the whole H3 run, started at
   `17:24:27.795Z` after the H3 job finished at `17:24:25.651Z`, and succeeded at `17:24:28.892Z`.
3. **Chained H3 DWD + RelayVSR x2 through MCP** — job `20261218-172516232-0879` (73 frames,
   4 refs, `upscale=x2`): argv contains `--upscaler relayvsr-x2:detail=1`; output `1664×960`,
   73 frames, 24 fps, `3.041667 s`, AAC 32 kHz stereo `3.042 s`, 2,080,414 bytes, SHA-256
   `2a5eab2364913e89d242f1a46a7b51bc653e320a5a26b305e81112fc32639bf9`; `106.8 s` wall after
   `2.1 s` admission; base H3 reported `cuda_graph=ON(nodes=2550,replays=1)` and deloaded its
   generator before RelayVSR; production asset registered. A second 22-frame chained run
   (`20261218-172758919-63ce`, `detail=0.9`) succeeded with receipt `engine_perf_runs` containing both
   stages: base H3 (`dit_s=33.12`, `vae_s=0.08`, `total_s=41.36`, `21.25 GiB`, graph ON) and
   RelayVSR (`dit_s=3.55`, `vae_s=4.27`, `total_s=8.33`, `6.45 GiB`), output `1664×960`, 22 frames,
   audio preserved.
4. **Standalone RelayVSR x2 through MCP** — job `20261218-171829971-86c6`: 64×64 input → 128×128,
   4 frames, 24 fps, audio preserved; receipt verified revision and input/output hashes; registered
   as `asset-20261218-171829971-86c6-1` and retrievable via `media_search`/`media_inspect`.
5. **Real cancellation** — RelayVSR on the 311-frame production artifact, job
   `20261218-171853628-9cc2`: canceled while running; `rf_cli` child terminated, temp work directory
   removed, status `canceled`, canceled receipt stored. Timeout/failure/missing-binary paths are
   covered by `test/riverflash-backend.test.ts`.
6. **Six-tool MCP surface** — `workflows` (both RiverFlash apps with backend metadata/pinned
   revision), `run_workflow`, `job`, `media_search`, `media_inspect`, and `assemble`
   (`asset-20261218-172758919-63ce-1` → assembly `c30b6a4e-5b5f-46c6-8af1-59dde1bdcdfa`, 1664×960
   audio clip, registered as episode asset `asset-c30b6a4e-5b5f-46c6-8af1-59dde1bdcdfa-1`).

7. **External MCP production lifecycle audit (post-fix)** — through
   `https://operation-meet-lightweight-dirt.trycloudflare.com/mcp`, a previously nonexistent production
   `mcp-external-e2e-20261218` (`MCP External E2E 2026-12-18`, episode `main-film` /
   `External E2E Film`) was auto-created by `run_workflow` from one ordered reference image. Native H3
   with chained RelayVSR x2 job `20261218-182353237-6886` succeeded: 22 frames, 832×480 → 1664×960,
   24 fps, H.264 + AAC 32 kHz stereo, receipt `engine=riverflash`,
   `engine_revision_verified=true`, `parameters.upscale=x2`,
   `output.sha256=f467aa52eae10abf14cf1f097269199e47bc4f37cb7e00b63e3427b24ac7814d`.
   Public media URLs/proxy (GET/HEAD/Range), enriched metadata and `source_run` receipt/lineage were
   verified; `assemble` produced Library film `External E2E Film` and `media_search type=film` returned
   it with `mediaType: "film"`/`downloadUrl`; title conflicts returned 409. The external run caught a
   missing `HEAD` handler on `/api/media/:id/files/...` (fixed and re-verified). Details:
   [`mcp-production-lifecycle.md`](mcp-production-lifecycle.md).

The existing explicit ComfyUI alternative remains code-tested (`resolveRiverFlashExecution`
`backend=comfyui` mapping and receipt path); no ComfyUI inference was run for this native validation.

## SuperPrompt parity and console (2026-12-18)

A later focused comparison ran one identical compiled SuperPrompt prompt, the same two references,
seed 424242, 73 frames, 864×480 (identical `megapixels: 0.415`), native audio and explicit 2-step
settings on native RiverFlash and the explicit ComfyUI backend. RiverFlash finished in 79.8 s
(engine DWD 57.51 s, encode 7.54 s, decode 0.23 s) and ComfyUI in 126.8 s. ComfyUI ASR matched
`I thought I'd never come back.` exactly; native RiverFlash produced intelligible speech with the
same opening/closing words (`I thought CTAV would ever come back.`). Details, hashes and preserved
artifacts are in
[`validation/superprompt-compiler-parity-20261218.md`](validation/superprompt-compiler-parity-20261218.md).

## V8 native parity and app validation (2026-12-19)

The V8 stack replaced the legacy Qwen3-VL 8B + ridge-key + official video-VAE
combination with Qwen3.8-27B W4A8 ConvRot, the Qwen3.8 Plato key and token0
sink, and LynnReal Light VAE, with `--attention-profile v8` selecting the
native SLA + BlockSparse stack above `min_seq_len` and the vendored Comfy
Kitchen HIP SageAttention INT8 dense kernel below it.

- **Short known-dialogue parity** — 320×192, 5 frames, seed 42, 2-step DWD
  adapter, euler/pi-Flow shift 12/3 CFG 1.0, prompt
  `A young woman says: 'Hello, it's so good to see you again.'` rendered with
  `rf_cli` and the identical ComfyUI V8 workflow (`comfy_kitchen` dense
  backend). Whisper-turbo transcribed both tracks identically as
  `Hello, it's so good to see you again.` Latent cosine similarity was 0.9599
  video / 0.9849 audio against ComfyUI (`comfy_kitchen`) and 0.9765 / 0.9659
  against the same graph forced to the PyTorch dense backend. A 56-frame
  dialogue render also transcribed identically on both engines.
- **Text encoder parity** — layer-by-layer Qwen3.8 checkpoints and final
  mapped conditioning matched ComfyUI bit-for-bit on the 17-token fixture
  (zero FP32/BF16 diffs), covering chunked GDN delta rule, causal prefill
  attention, RMSNorm/RoPE, LoRA/Plato projection and token0 sink.
- **Both apps through the web API** — `h3-fl2va-riverflash` with
  `first_frame` + `last_frame` (`mode=fl2va`) and `h3-ref2va-riverflash` with
  `image1` (`mode=ref2va`) completed on a candidate server: duration 0.2 s
  snapped to 5 frames (0.208333 s), 416×224, 4-step adapter, seed 42. Both
  receipts recorded requested vs snapped duration, actual engine revision
  (`engine_revision_verified=false` with dirty-checkout details, never a
  failure), exact argv, input hashes and output metadata.
- **No semantic SuperPrompt gates** — compiled H3 prompts and manual GUI
  submissions execute the original V8 guide text directly; technical errors
  only, no invented repair/regeneration or dialogue attribution rewriting.
- **Console** — the local console uses incremental/SSE updates instead of
  recreating the player DOM every 2 s; 16 pytest tests pass and `node --check`
  is clean.

The independent local console lives in the RiverFlash repository (`console/`); see
[`riverflash-console.md`](riverflash-console.md).
