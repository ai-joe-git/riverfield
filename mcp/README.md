# Riverfield MCP — execution engine

**The external LLM thinks. Riverfield executes.**

Riverfield's MCP is a small execution surface. The external agent writes the story, dialogue and
creative brief, chooses the characters, locations, reference images and workflow parameters,
inspects the actual media, decides whether a result is good, and chooses the final clips.

For the other H3 video workflows, Riverfield runs the exact legacy V8 SuperPrompt flow: the
external agent submits a plain creative brief (and ordered references when relevant), and the raw
Qwen3.8-27B text generator uses the V8 guide (node 47 Ref2VA or node 226 shared FL2VA/I2VA/T2VA),
the V8 model settings and the exact RiverfieldEpisodeInstructions prompt to produce the V8
production envelope, stitched with SimplePromptBatcher behavior and passed through unchanged. There
is no semantic validation, normalization, prompt guard, repair or retry of the generated prompt; the
receipt records brief, raw output, compiled prompt(s), guide/envelope hashes, exact model settings
and timings. Compiler bypass fields are rejected. The native RiverFlash H3 apps expose the
`superprompt` toggle shared by the GUI and MCP as their ONLY compile gate: off/absent (the
default) submits the typed native H3 prompt byte-for-byte as one clip without any compilation. On,
explicit Prompt Generator production runs — Riverfield is the execution engine, the external LLM is
the director: the manual SimplePromptBatcher inputs (`batch_prepend`, ordered `batch_briefs` one
scene brief per line, optional `batch_append`; a single clip uses the `prompt` field as one brief)
are combined with the original batcher node semantics, each combined brief is fed VERBATIM into one
independent original Prompt Generator generation using the authoritative original system prompt —
the supplied TXT file's exact bytes (header lines, whitespace and final instructions included),
never a workflow-node extract — sent byte-for-byte under the manual generation parameters — no
internal creative
director, injected instructions or semantic validation — and the resulting native H3 prompt is
executed verbatim by RiverFlash; the segments render independently and are assembled losslessly.
The brief count must agree with the server-derived segment count, and `compile_only: true` records
the native prompts without rendering. Other model families keep their declared direct inputs;
RelayVSR uses parameter validation only.

There is no hidden creative planner, screenplay writer, autonomous prompt planner, reference
planner, QA judge, recovery loop or autonomous Studio orchestration in this surface. The H3
compiler is a model-specific conditioning step with no semantic rewriting. See
[`docs/superprompt-compiler.md`](../docs/superprompt-compiler.md).

`./start.sh` starts the MCP at **http://127.0.0.1:3010/mcp**. `./run-mcp.sh --stdio` serves the same
six tools over stdio.

## Tools

### `workflows`

Discover installed workflows. Returns compact metadata and the actual input schema:

- workflow ID, name, section, summary, `runnable` and backend-aware `ready`;
- modalities and outputs;
- input IDs, types, defaults, ranges, options, file inputs and presets;
- compact prompt guidance and explicit prompt contract: `prompt_input_role` (`creative_brief`,
  `direct_prompt` or `none`), `prompt_contract` (mandatory V8 SuperPrompt flow for MCP H3 calls with
  `manual_input_role: "direct_prompt"` for the manual GUI/API app prompt field; parameter validation
  only for RelayVSR; direct inputs for unrelated families), and for compiled H3 workflows
  `compiler_readiness`, `compiler_id`, `compiler_version` and `compiler_model`;
- explicit guidance when a workflow has no prompt input (`prompt_input: null`, for example RelayVSR
  or music/TTS workflows whose text fields must be passed through `workflow_parameters`);
- no ComfyUI graph;
- models with `local`/`available`/`required` reflecting actual files when a dedicated native backend
  is present;
- for apps with a dedicated native backend (RiverFlash), a `backend` block with the default backend,
  profile, explicit ComfyUI alternative, pinned engine revision, verified capabilities and live
  `availability` (executable/models directory state, pinned revision verification, per-file model status
  including adapters, encoders, the Plato key and optional RelayVSR weights, `missing_models` and
  `missing_optional_models`, and a structured `error`). RiverFlash availability is computed from
  `RIVERFLASH_MODELS`, never from ComfyUI model discovery.

Use `workflow_id`, `query`, `section` or `modality` to narrow the list.

### `media_search`

Search the existing media catalog: character sheets, environment plates, reference and generated
images, generated videos, audio and completed films.

Filters include `query`, `character`, `franchise`, `location`, `type`, `production`, `category`,
`tag`, `asset_id`, `limit` and `offset`. `type=film` returns only completed video deliverables tagged
`film`, `library-deliverable` or `delivery`, with `mediaType: "film"` and a `downloadUrl`; ordinary
generated clips and images are not returned by that filter. Results contain stable asset IDs,
production IDs, labels, tags, hashes and media URLs. Nothing is selected or approved automatically.

Media URLs returned by MCP (`media_search`, `media_inspect` metadata, `run_workflow`, `job`,
`assemble`) are absolute when `RIVERFIELD_PUBLIC_URL` is configured or when the public origin can be
derived from the incoming MCP HTTP request headers (`Host`/`X-Forwarded-Host`, `X-Forwarded-Proto` or
`cf-visitor`). The MCP HTTP server also exposes a read-only `GET`/`HEAD` media proxy on the same origin
for the cataloged media routes (`/api/productions/:id/media|frame|contact-sheet`,
`/api/history/:id/files/:file|frame|contact-sheet`, `/api/media/:id/files/:file` and
`/api/library/media/:id`), forwarding `Range` requests. It does not proxy arbitrary API routes.

### `media_inspect`

Return actual image content for a reference image, generated image, video frame or contact sheet,
or return technical media metadata. Use `production_id` + `asset_id` from `media_search`, or
`history_id` for a generated job.

Metadata comes from `ffprobe` on the real file: dimensions, `fps`, `frameCount`, duration, video/audio
codecs, audio sample rate/channels/duration, bitrate and container format, plus `url`/`downloadUrl`.
Production asset metadata also carries `sourceRunId` and `source_run` (status, generation `receipt` and
lineage) so chained native RiverFlash/RelayVSR provenance can be verified from the asset itself.
History metadata includes the stored generation receipt and lineage.

Riverfield does not invoke a vision model, write a visual description, score the media or decide
whether it is acceptable. The external agent performs its own visual analysis. Native video and
audio are exposed through media URLs and metadata when a client cannot consume them inline.

### `run_workflow`

Execute an installed workflow. For H3 video workflows `prompt` (or `creative_brief`) is a plain
creative brief; for other workflows it is the declared workflow prompt passed directly:

```jsonc
{
  "workflow_id": "h3-ref2va-riverflash",
  "creative_brief": {
    "brief": "Elias waits on a rainy mountain platform as the last train arrives; camera pushes in; hand-painted animated short. He quietly says in English, \"I thought I'd never come back.\""
  },
  "reference_assets": [
    { "asset_id": "asset-elias", "production_id": "the-last-train-home" },
    { "asset_id": "asset-station", "production_id": "the-last-train-home" }
  ],
  "workflow_parameters": { "seed": 424242, "duration": 3, "megapixels": 0.415 },
  "production": {
    "production_id": "the-last-train-home",
    "episode_id": "the-last-train-home-film",
    "scene_id": "scene-the-return",
    "production_title": "The Last Train Home",
    "episode_title": "The Last Train Home — Film",
    "scene_title": "The Return",
    "scene_number": 1,
    "label": "01 — The return",
    "category": "renders"
  },
  "request_id": "scene-1-v1",
  "duration_policy": "strict"
}
```

- **Legacy mandatory V8 SuperPrompt flow (other H3 workflows).** For MCP/execution-only calls to
  the H3 workflows other than the native RiverFlash pair, Riverfield uses the exact legacy V8
  implementation: raw Qwen3.8-27B TextGenerateV2 with V8 model settings (`sampling_mode:
  "on"`, temperature 0.7, top_k 64, top_p 0.95, min_p 0.05, repetition_penalty 1.05,
  presence_penalty 0, seed 0, thinking false, use_default_template true, mtp auto, max_length 8192),
  guide node 47 ("system prompt ref2va") when reference images are supplied or the Ref2VA app is
  used (with those ordered reference images passed to the generator), otherwise guide node 226
  ("system prompt fl2va/i2v") with no generator images. It builds the exact V8
  RiverfieldEpisodeInstructions system/user prompt from the brief (single requested clip ->
  `expected_segments: 1`), parses the V8 production envelope with the RiverfieldEpisodeJSON parser
  and stitches `prepend + ", " + clip + ", " + append` (SimplePromptBatcher). The generated prompt is
  passed through unchanged with no semantic validation, normalization, prompt guard, repair or
  retry; `job.compilation` and the receipt record brief, raw output text/hashes, compiled prompt,
  guide/envelope hashes, exact model settings, timings and reference metadata.
- **SuperPrompt production (native RiverFlash).** The two native RiverFlash H3 apps expose a
  functional `superprompt` toggle as their ONLY compile gate. With `workflow_parameters: {
  "superprompt": true, "duration": 60, "segment_duration": 15 }` the manual SimplePromptBatcher
  inputs become a complete production: Riverfield derives the segment count itself (60 s at 15 s
  segments -> 4 segments of 362 frames, a supplied `segment_count` must agree); supply
  `batch_prepend` (shared prepend), `batch_briefs` (ordered scene briefs, exactly one per line)
  and optional `batch_append` — a single clip uses the `prompt` field as one scene brief. The
  brief line count must agree with the derived segment count (`BATCHER_BRIEF_COUNT_MISMATCH`). The
  original SimplePromptBatcher node semantics wrap every ordered brief with the identical shared
  prepend/append (used VERBATIM, exactly as typed), and the original Prompt Generator then
  processes each combined brief independently: the authoritative original system prompt (the
  supplied ref2va minimax h3 sytem.txt for Ref2VA with the ordered reference images, or fl2va et
  t2v et i2v minimax.txt for the shared modes — exact bytes, header lines, whitespace and final
  instructions included; never a workflow-node extract) is sent byte-for-byte under the manual
  generation parameters — no internal creative director, injected instructions,
  semantic validation or repair — and emits the native H3 prompt itself; RiverFlash executes each
  native prompt verbatim and the final film is assembled losslessly in order. The parent job
  returns immediately; `job` exposes compilation status (batcher inputs, per-segment combined-brief
  and Prompt Generator evidence), `riverflash_production` (plan, `Segment k/N` progress,
  per-segment requested/actual durations and frames, segment run references) and the final
  assembled output in the receipt. `compile_only: true` records the native prompts (compilation
  receipt `prompt-generator-compile-only` plus one text output per segment) without launching any
  video render; it requires `superprompt: true`. `superprompt: false` or absent submits the prompt
  as a direct native clip (no compilation) — the toggle is the only gate, identically through MCP
  and the GUI. Multi-segment production is native-only: `backend: "comfyui"` with a multi-segment
  plan is rejected with `SUPERPROMPT_PRODUCTION_NATIVE_ONLY`.
- **Manual GUI parity.** The SuperPrompt toggle gates compilation identically in the GUI and MCP:
  a normal browser/API `POST /api/apps/:id/run` without the toggle does not invoke the compiler and
  submits the typed H3 prompt byte-for-byte (no prompt guard or rewriting for RiverFlash). The app
  `prompt` input is therefore a direct generated H3 prompt (or one scene brief of SuperPrompt
  production when the toggle is on); MCP `prompt`/`creative_brief.brief` carries the same fields.
  The GUI toggle and MCP share the same backend execution path and behavioral contract.
- **Rejected H3 bypasses.** Alternate prompt fields, `prompt_enhancer`, `prompt_mode`,
  `writer_backend`, `system_prompt`, `enhancer_model`, compiled/native prompt fields, internal `__*`
  fields, `segment_windows`, presets and unknown fields are rejected before a job is created. The
  creative brief itself is only checked for non-empty transport (no H3-syntax or semantic
  rejection). If the compiler is unavailable, `workflows` reports `compiler_readiness:
  "unavailable"` / `ready: false` and `run_workflow` returns `PROMPT_COMPILER_UNAVAILABLE` before
  dispatch.
- **Director alias.** `h3-dwd-director` remains discoverable for compatibility; an MCP call is a
  transparent single-clip alias to `h3-dwd-ultraframe` with references or `h3-dwd-t2v` text-only, so
  the mandatory compiler runs once through the single-window contract.
- **Other families.** For non-H3 workflows `prompt` is transported unchanged in a base64 field;
  workflows without a prompt input take text fields through `workflow_parameters`. RelayVSR accepts
  no prompt and validates its video/model pair/detail/seed parameters only. Optional prompt
  enhancers on other families default to `false`.
- `reference_assets` preserves order exactly. A reference may be a production asset ID or an
  absolute local media path; object form can pin an explicit workflow input slot such as `image1`.
  For H3, the trusted reference manifest carries assigned slot, asset/production ID, label, kind and
  SHA-256; byte mismatches are rejected. File inputs inside `workflow_parameters` are rejected.
- `workflow_parameters` are validated against the workflow's actual input schema; unknown inputs are
  rejected. `duration_policy: "max" | "strict"` controls requested-vs-actual duration handling;
  `strict` fails a mismatch instead of returning a short output as success. Riverfield never loops,
  stretches or replaces media.
- `production` archives the output as a reusable production asset. `production_id`, `episode_id`
  and `scene_id` are strict lowercase slugs; a scene requires an episode. Missing production,
  season, episode and requested scene are auto-initialized atomically and idempotently after input,
  backend/model, compiler-readiness and replay validation, so failed preflight never creates state
  and read-only calls never create productions. `production_title`, `episode_title`, `scene_title`
  and `scene_number` are optional metadata used only when creating the record; existing metadata is
  never overwritten and differing values return HTTP 409 `PRODUCTION_TITLE_CONFLICT`,
  `EPISODE_TITLE_CONFLICT`, `SCENE_TITLE_CONFLICT`, `SCENE_NUMBER_CONFLICT` or
  `SCENE_EPISODE_CONFLICT`.
- `request_id` replays an active/succeeded request without resubmitting. A failed/canceled/lost
  request retried with the same `request_id` gets a fresh attempt key, leaving the failed History
  record inspectable.
- Returns the job ID (and `compilation_required`/compiler metadata for H3) immediately. Poll `job`.

### `job`

Return one execution job's real state, progress, errors, output files and absolute media URLs,
production scope and production asset IDs, plus when present:

- `compilation` — brief, raw output and hashes, compiled H3 prompt (and `compiled_prompts` for a
  production), V8 guide/source/guide-node/envelope/model/sampling hashes/config, references and
  timing (no semantic validation/normalization);
- `riverflash_production` — for a SuperPrompt multi-segment production: the derived plan (total and
  segment durations, segment count), `Segment k/N` progress, per-segment requested/actual durations
  and frames with each segment run's History reference, and the final assembly measurements;
- `duration_contract` — requested vs actual duration, tolerance, coverage, policy and warning;
- `receipt` — immutable generation receipt with backend, engine revision, parameters, timings
  (`engine_kind`/`stage_labels` distinguishing H3 DWD vs RelayVSR), output hash/metadata and parsed
  logs; compiled H3 receipts include the compilation record and a production receipt records every
  segment plus the one-time SuperPrompt compilation time.

Set `cancel: true` to ask the scheduler/backend to stop it when possible. A failed job is reported as
failed; a backend success whose output download fails, that produces no media, or that violates a
strict duration contract is reported as failed with the concrete reason. After a server restart,
interrupted native RiverFlash (`rf-*`) jobs are marked `lost` with a clear explanation that native
jobs cannot be reattached. Riverfield does not retry automatically or fabricate success.

### `assemble`

Losslessly assemble the ordered clips selected by the external agent. Without audio arguments
this is the same video-only concatenation as before:

```jsonc
{
  "asset_ids": ["asset-scene-1", "asset-scene-2", "asset-scene-3"],
  "production_id": "south-park",
  "episode_id": "s1-e02",
  "title": "Recess Is Free — Part 1",
  "category": "episodes"
}
```

Add explicitly placed audio against the final video timeline:

```jsonc
{
  "asset_ids": ["asset-scene-1", "asset-scene-2", "asset-scene-3"],
  "production_id": "south-park",
  "title": "Recess Is Free — Part 1",
  "category": "episodes",
  "original_audio_volume": 0,
  "audio_tracks": [
    {
      "asset_id": "asset-opening-theme",
      "production_id": "south-park",
      "source_start_seconds": 0,
      "timeline_start_seconds": 0,
      "volume": 1,
      "fade_in_seconds": 0,
      "fade_out_seconds": 1.5,
      "loop": false
    }
  ],
  "request_id": "recess-opening-v1"
}
```

- `original_audio_volume`: `0` removes the clips' native audio (replace it with the soundtrack);
  `1` preserves dialogue, ambience and effects. Default `1` when any audio argument is present.
- `audio_tracks`: ordered, independent tracks. Each has an audio asset ID, an optional owning
  production, a source offset, a timeline position, an optional duration, a volume, fade-in and
  fade-out durations, and `loop` (default `false`). Tracks may overlap and are mixed together.
- `audio_coverage: "any" | "full"` (default `any`): `full` rejects an audible gap with
  `AUDIO_COVERAGE_INCOMPLETE`; `any` records every gap explicitly in `timeline_audit`. No track is
  ever looped or stretched unless `loop:true` is explicit.
- `duration_policy: "max" | "strict"` (default `max`): `strict` rejects a track whose requested
  duration exceeds available source without looping (`AUDIO_DURATION_MISMATCH`); `max` records the
  shortfall and plays only the available audio with explicit warnings.
- The video timeline is authoritative: longer audio is trimmed, shorter audio is followed by
  silence, and audio never extends or shortens the video.
- The final fade-out ends at the audible end of the track, including when the video trims it.
- Video packets are stream-copied; only the new audio mix is encoded (AAC 48 kHz stereo 320 kbps).
- No automatic music selection, beat sync, reordering, transitions, dialogue changes or padding.
- `production_id`, `episode_id`, `production_title` and `episode_title` follow the same strict slug
  and idempotent auto-initialization rules as `run_workflow`; title conflicts return HTTP 409
  `PRODUCTION_TITLE_CONFLICT` / `EPISODE_TITLE_CONFLICT` before media work. The response returns the
  resolved production/episode metadata (including titles when supplied).
- `ASSEMBLY_VIDEO_INCOMPATIBLE` is a structured `InputError` (with matching issue code) when ffmpeg
  cannot losslessly concatenate the selected clips; the `segments` route retains its bounded
  normalization fallback for short chains (at most 8 clips).

When `production_id` and `title` are supplied, the final video is archived as a production asset
tagged `library-deliverable` and `film` and appears in the production-first Library and
`media_search type=film`. `segments` with `history_id`/`file` is available when clips were not
archived as production assets.

The optional `receipt` records ordered video asset IDs and SHA-256 hashes, ordered audio asset IDs
and SHA-256 hashes, the exact mixing parameters, the original audio volume, final duration, video
codec/resolution/frames, audio codec/sample rate/channels/duration, final output SHA-256, plus
`timeline_audit` (segment frames/durations/fps, drift checks, track placement/fades/resampling,
shortfalls, gaps, coverage ratio) and `duration_contract` (`status`, coverage, shortfalls, warnings).
Reusing a `request_id` with identical inputs returns the original assembly; conflicting inputs return
`ASSEMBLY_REQUEST_CONFLICT`.

## Technical safeguards retained

- Workflow input validation and unknown-input rejection.
- Mandatory V8 SuperPrompt flow for MCP H3 creative briefs with exact guides (nodes 47/226),
  production envelope and SimplePromptBatcher stitching, raw canonical Qwen3.8 model settings,
  trusted internal transport, unchanged generated prompt and no semantic validation/normalization/
  repair; manual GUI prompts stay direct byte-for-byte input.
- Asset existence, path safety and SHA-256 integrity checks, including H3 reference manifest hashes.
- Valid media formats and file-input type checks.
- Atomic/idempotent production/season/episode/scene initialization with strict slug, ownership and
  metadata conflict checks; read-only calls never create state.
- Requested-vs-actual duration contracts and assembly timeline coverage/frame/drift audits.
- GPU scheduling, memory protection and native H3 frame-grid alignment.
- Job persistence, request deduplication, failed-attempt retry keys and explicit cancellation.
- Technical output metadata and source-run receipt/lineage provenance; compiled brief/prompt/compiler
  evidence on every compiled H3 receipt.
- Lossless video assembly where the selected clips are compatible.

No semantic parser rejects a valid generation because it disagrees with the story, environment or
subject description. If the selected workflow cannot execute the request, the real technical error
is returned. The public MCP proxy exposes only cataloged media routes; logs, admin endpoints,
filesystem paths and the local RiverFlash Console are not exposed.

## Environment

| Variable | Default | |
|---|---|---|
| `RIVERFIELD_URL` | `http://127.0.0.1:3000` | where the Riverfield app listens |
| `RIVERFIELD_MCP_PORT` | `3010` | MCP HTTP port |
| `RIVERFIELD_MCP_HOST` | `127.0.0.1` | MCP bind address |
| `RIVERFIELD_OUT` | `<repo>/out` | media/history root |
| `RIVERFIELD_PUBLIC_URL` | derived from request headers | public origin printed in MCP media URLs (for example `https://your-tunnel.trycloudflare.com`), also used by remote MCP clients through a tunnel that rewrites Host |
| `RIVERFIELD_INTERNAL_SECRET` | `RIVERFIELD_TOKEN` or local fallback | shared header secret authenticating MCP-to-web internal transport fields; external callers cannot forge them |

The Riverfield web UI, Library, installed workflows, ComfyUI integration, H3/DWD engines, model
weights, render profiles and existing media remain unchanged.
