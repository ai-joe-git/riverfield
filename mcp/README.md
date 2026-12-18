# Riverfield MCP — execution engine

**The external LLM thinks. Riverfield executes.**

Riverfield's MCP is a small execution surface. The external agent writes the story, dialogue and
complete model-specific prompts, chooses the characters, locations, reference images and workflow
parameters, inspects the actual media, decides whether a result is good, and chooses the final
clips. Riverfield validates and runs the selected workflow, returns the job and real outputs, and
assembles the clips the caller selected.

There is no hidden creative planner, screenplay writer, prompt rewriter, reference planner, QA
judge, recovery loop or autonomous Studio orchestration in this surface.

`./start.sh` starts the MCP at **http://127.0.0.1:3010/mcp**. `./run-mcp.sh --stdio` serves the same
six tools over stdio.

## Tools

### `workflows`

Discover installed workflows. Returns compact metadata and the actual input schema:

- workflow ID, name, section, summary, `runnable` and backend-aware `ready`;
- modalities and outputs;
- input IDs, types, defaults, ranges, options, file inputs and presets;
- compact native-prompting guidance, including explicit guidance when a workflow has no prompt input
  (`prompt_input: null`, for example RelayVSR or music/TTS workflows whose text fields must be passed
  through `workflow_parameters`);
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

Execute an installed workflow with exactly the caller's inputs:

```jsonc
{
  "workflow_id": "h3-dwd-director",
  "prompt": "the complete native prompt written by the external agent",
  "reference_assets": [
    { "asset_id": "asset-kyle", "production_id": "south-park" },
    { "asset_id": "asset-cartman", "production_id": "south-park" },
    { "asset_id": "asset-playground", "production_id": "south-park" }
  ],
  "workflow_parameters": { "prompt_enhancer": false, "seed": 7 },
  "production": {
    "production_id": "south-park",
    "episode_id": "s1-e02",
    "production_title": "South Park",
    "episode_title": "Recess Is Free — Part 1",
    "label": "Scene 1",
    "category": "renders"
  },
  "request_id": "scene-1-v1"
}
```

- The prompt is passed through a base64 transport so its exact bytes reach the workflow. It is not
  rewritten. Workflows without a prompt input take their text fields through `workflow_parameters`.
- `reference_assets` preserves order exactly. A reference may be a production asset ID or an
  absolute local media path; object form can pin an explicit workflow input slot such as `image1`.
  File inputs passed inside `workflow_parameters` are rejected with a clear error; the response lists
  each resolved reference with its assigned workflow slot and SHA-256.
- `workflow_parameters` are validated against the workflow's actual input schema. Unknown inputs
  are rejected.
- If a workflow has an optional prompt enhancer, it remains at the caller-selected value. Pass
  `prompt_enhancer: false` to guarantee no enhancement.
- `production` archives the output as a reusable production asset. It is required for later
  assembly by asset ID and for Library delivery.
- `production_id`, `episode_id` and `scene_id` are strict lowercase slugs. A nonexistent
  `production_id` and requested `episode_id` are auto-initialized idempotently (production, default
  season and episode) after input validation, backend/model preflight and replay checks, so failed
  preflight never creates a production. `production_title` and `episode_title` are optional metadata
  used only when creating a new production/episode; existing metadata is never overwritten and a
  differing title returns HTTP 409 `PRODUCTION_TITLE_CONFLICT` or `EPISODE_TITLE_CONFLICT`.
  Read-only calls never create productions.
- `request_id` replays an active/succeeded request without resubmitting. A failed/canceled/lost
  request retried with the same `request_id` gets a fresh attempt key, leaving the failed History
  record inspectable; auto-initialization and metadata conflicts are revalidated for the attempt.
- Returns the job ID and production metadata immediately. Poll `job`.

### `job`

Return one execution job's real state, progress, errors, output files and absolute media URLs,
production scope and production asset IDs, and the stored `receipt` when the app records one (for
example the native RiverFlash generation receipt with engine revision, backend, parameters, timings,
output hash and metadata). Set `cancel: true` to ask the backend to stop it when possible. A failed
job is reported as failed; a backend success whose output download fails or that produced no media is
reported as failed with the concrete reason. After a server restart, interrupted native RiverFlash
(`rf-*`) jobs are marked `lost` with a clear explanation that native jobs cannot be reattached.
Riverfield does not rewrite prompts or retry automatically.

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
codec/resolution, audio codec/sample rate/channels and the final output SHA-256. Reusing a
`request_id` with identical inputs returns the original assembly; conflicting inputs return
`ASSEMBLY_REQUEST_CONFLICT`.

## Technical safeguards retained

- Workflow input validation and unknown-input rejection.
- Asset existence, path safety and SHA-256 integrity checks.
- Valid media formats and file-input type checks.
- Idempotent production/episode initialization with strict slug and metadata conflict checks.
- GPU scheduling, memory protection and native H3 frame-grid alignment.
- Job persistence, request deduplication, failed-attempt retry keys and explicit cancellation.
- Technical output metadata and source-run receipt/lineage provenance.
- Lossless assembly where the selected clips are compatible.

No semantic parser rejects a valid generation because it disagrees with the story, environment or
subject description. If the selected workflow cannot execute the request, the real technical error
is returned.

## Environment

| Variable | Default | |
|---|---|---|
| `RIVERFIELD_URL` | `http://127.0.0.1:3000` | where the Riverfield app listens |
| `RIVERFIELD_MCP_PORT` | `3010` | MCP HTTP port |
| `RIVERFIELD_MCP_HOST` | `127.0.0.1` | MCP bind address |
| `RIVERFIELD_OUT` | `<repo>/out` | media/history root |
| `RIVERFIELD_PUBLIC_URL` | derived from request headers | public origin printed in MCP media URLs (for example `https://your-tunnel.trycloudflare.com`), also used by remote MCP clients through a tunnel that rewrites Host |

The Riverfield web UI, Library, installed workflows, ComfyUI integration, H3/DWD engines, model
weights, render profiles and existing media remain unchanged.
