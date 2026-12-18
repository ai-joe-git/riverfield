# Riverfield MCP — execution engine

**The external LLM thinks. Riverfield executes.**

Riverfield's MCP is a small execution surface. The external agent writes the story, dialogue and
creative brief, chooses the characters, locations, reference images and workflow parameters,
inspects the actual media, decides whether a result is good, and chooses the final clips.

For H3 video workflows, Riverfield runs a mandatory, deterministic SuperPrompt compiler: the
external agent submits a plain creative brief and ordered references, and Riverfield's canonical
local Qwen3.8 model turns the brief into the exact native H3 conditioning prompt with validation
and full provenance. Raw H3 syntax and compiler bypasses are rejected. Other model families keep
their declared direct inputs; RelayVSR uses parameter validation only.

There is no hidden creative planner, screenplay writer, autonomous prompt planner, reference
planner, QA judge, recovery loop or autonomous Studio orchestration in this surface. The H3
compiler is a mandatory model-specific conditioning step, not an external planner, and cannot
invent dialogue, characters or events. See [`docs/superprompt-compiler.md`](../docs/superprompt-compiler.md).

`./start.sh` starts the MCP at **http://127.0.0.1:3010/mcp**. `./run-mcp.sh --stdio` serves the same
six tools over stdio.

## Tools

### `workflows`

Discover installed workflows. Returns compact metadata and the actual input schema:

- workflow ID, name, section, summary, `runnable` and backend-aware `ready`;
- modalities and outputs;
- input IDs, types, defaults, ranges, options, file inputs and presets;
- compact prompt guidance and explicit prompt contract: `prompt_input_role` (`creative_brief`,
  `direct_prompt` or `none`), `prompt_contract` (mandatory SuperPrompt compiler for H3 video;
  parameter validation only for RelayVSR; direct inputs for unrelated families), and for compiled H3
  workflows `compiler_readiness`, `compiler_id`, `compiler_version` and `compiler_model`;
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
    "brief": "Elias waits on a rainy mountain platform as the last train arrives; camera pushes in; hand-painted animated short.",
    "dialogue": [
      { "speaker": "Elias", "text": "I thought I'd never come back.", "language": "English" }
    ],
    "style": "cool rainy blues with warm amber highlights",
    "continuity": "same olive-green coat and leather case"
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

- **H3 mandatory compiler.** For H3 video workflows Riverfield compiles the creative brief with the
  exact installed SuperPrompt v0.4.0/V7 guides and canonical local Qwen3.8 model, validates the
  native output, records brief/compiled prompt/compiler/model/config/references/timing/SHA-256s in
  `job.compilation` and the receipt, then runs the requested backend. The compiled prompt is written
  to execution values; the original brief remains in the compilation record. Structured
  `creative_brief.dialogue` lines are preserved verbatim with speaker/language/order.
- **Rejected H3 bypasses.** Raw H3 conditioning syntax (XML-style sections, `subject_definitions:`,
  `[Shot N]`, `<d>`, `<Subject N>`, envelope markers), base64-encoded prompt payloads, alternate
  prompt fields, `prompt_enhancer`, `prompt_mode`, `writer_backend`, `system_prompt`,
  `enhancer_model`, compiled/native prompt fields, internal `__*` fields, `segment_windows`, presets
  and unknown fields are rejected before a job is created. If the compiler is unavailable,
  `workflows` reports `compiler_readiness: "unavailable"` / `ready: false` and `run_workflow` returns
  `PROMPT_COMPILER_UNAVAILABLE` before dispatch.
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

- `compilation` — original brief, augmented brief, compiled H3 prompt, compiler/source/guide/model/
  sampling/hashes/references/timing/validation/normalization record;
- `duration_contract` — requested vs actual duration, tolerance, coverage, policy and warning;
- `receipt` — immutable generation receipt with backend, engine revision, parameters, timings
  (`engine_kind`/`stage_labels` distinguishing H3 DWD vs RelayVSR), output hash/metadata and parsed
  logs; compiled H3 receipts include the compilation record.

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
- Mandatory H3 SuperPrompt compilation with exact validated guides/envelope, canonical Qwen3.8
  model, output/dialogue/reference validation, invented-dialogue rejection and trusted internal
  transport; raw H3 syntax and bypasses are rejected.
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
