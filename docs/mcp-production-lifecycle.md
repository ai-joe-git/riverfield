# MCP production lifecycle and external-agent audit (2026-12-18)

This audit fixed the remaining blockers that prevented an external MCP agent from creating and
delivering a new production from scratch with the six-tool execution surface (`workflows`,
`media_search`, `media_inspect`, `run_workflow`, `job`, `assemble`). No Studio planner, creative
agent or automatic prompt rewriting was added, and existing ComfyUI workflows were not modified.

## Blockers, root causes and fixes

| Blocker | Root cause | Fix |
|---|---|---|
| `run_workflow` could not create a new production/episode; read-only lookups created directories | Production creation required prior hierarchy calls and `ProductionStore.snapshot()` entered `withLock()` (creating dirs) before checking whether the production existed | Added atomic `ProductionStore.ensureProductionScope()` (production + default season `${id}-s01` truncated to 128 chars + requested episode, idempotent under the production lock) and changed `snapshot()` to reject unknown productions before creating files. Strict slug validation (`^[a-z0-9][a-z0-9-]*$`, max 128) on REST/MCP. |
| No title metadata or conflict semantics | Only internal scope IDs were stored; no typed conflict errors | Added optional `production_title`/`episode_title` used only on creation; differing existing titles return HTTP 409 `PRODUCTION_TITLE_CONFLICT` / `EPISODE_TITLE_CONFLICT`; existing metadata is never overwritten. |
| Auto-init happened too early / failed-request retries replayed failures | Production setup preceded validation and preflight; failed request keys were reused | Auto-init now happens only after input validation, backend/model preflight and replay checks; read-only calls and replays never create. Failed/canceled/lost request IDs retry under `history.retryKey()` while the failed History record stays inspectable. |
| RiverFlash model availability reported manifest defaults rather than installed files | `publicApp()` copied `local` from the manifest; no model-plan preflight | `publicApp()`/`workflows` now compute per-file readiness from `RIVERFLASH_MODELS` (checkpoints, DWD adapter, text encoder, video/audio VAEs, Plato key, optional RelayVSR x2/x4 pairs, executable, models dir, pinned revision + clean tracked tree). `backend.availability` reports `ready`, `missing_models`, `missing_optional_models`, per-file `available`/`bytes` and `error`. Plan preflight returns HTTP 503 `RIVERFLASH_MODEL_MISSING` with `missing_models`, before any production auto-init. |
| Prompt guidance was inaccurate for no-prompt workflows and RiverFlash | Generic guide assumed a `prompt` field / `prompt_enhancer` input | Updated `workflows` guidance: H3 Ref2VA six sections + no `prompt_enhancer` for RiverFlash, RelayVSR no prompt input, music/TTS text fields via `workflow_parameters` (`prompt_input: null`), expand-only image workflows. File inputs in `workflow_parameters` are rejected explicitly. |
| External MCP clients could not retrieve media URLs | Media URLs were relative `/api/...` and the public tunnel targets MCP port 3010, which only served `/mcp` and `/health` | MCP responses rewrite `/api/...` media URLs to the public origin from `RIVERFIELD_PUBLIC_URL` or `Host`/`X-Forwarded-Host`, `X-Forwarded-Proto`, `cf-visitor`. The MCP HTTP server adds a read-only `GET`/`HEAD` media proxy (with `Range` forwarding) limited to cataloged production/history/media/library-media routes. Underlying media routes now accept `HEAD`. |
| `media_search type=film` returned all assets | Filter fallback accepted every kind | `type=film` returns only video deliverables tagged `film`, `library-deliverable` or `delivery`; film rows expose `mediaType: "film"` and `downloadUrl`. |
| Metadata lacked codecs/audio details and provenance | `probeMedia` only carried basic fields; production metadata did not resolve the source run | `probeMedia` now returns `frameCount`, video/audio codecs, bitrate, format, audio sample rate/channels/duration; production and History `media-metadata` expose them. Production asset metadata includes `sourceRunId` and `source_run` (`status`, `receipt`, `lineage`) for chained H3/RelayVSR provenance. |
| A backend success with failed/no output download was stored as succeeded | `follow()` recorded `error` but left status `succeeded` | `History.follow()` marks such jobs `failed`. Native RiverFlash (`rf-*`) jobs interrupted by a server restart are marked `lost` with a clear `RIVERFLASH_JOB_INTERRUPTED` explanation instead of querying ComfyUI. |
| Assembly ffmpeg errors were unstructured; title fields absent | Raw ffmpeg errors propagated; assemble scope had no title support | `media.concatMany()` wraps ffmpeg failure in `InputError` with issue code `ASSEMBLY_VIDEO_INCOMPATIBLE`; assembly auto-init uses the same idempotent scope/title rules and returns resolved production/episode metadata; the bounded <=8-segment normalization fallback is preserved. |

## Updated MCP contracts

See [`../mcp/README.md`](../mcp/README.md) for the full tool documentation. Key additions:

- `workflows`: `runnable`, backend-aware `ready`, models with `local`/`available`/`required` and
  `backend.availability` (profile, executable/models dir, revision state, per-file statuses,
  `missing_models`, `missing_optional_models`, `error`); accurate prompt guidance and `prompt_input`.
- `run_workflow`: strict slug validation; optional `production_title`/`episode_title`; idempotent
  production/episode auto-init; response includes resolved `production`, ordered references with
  `slot` + SHA-256, absolute media URLs; failures preserve structured codes (`409` conflicts,
  `503 RIVERFLASH_MODEL_MISSING`).
- `job`: resolved `production`, absolute output URLs, `production_assets`, receipt; failed downloads
  are reported as failed; native `rf-*` restart loss reason.
- `media_search`: `type=film` filter and `mediaType`/`downloadUrl`; absolute URLs.
- `media_inspect`: enriched metadata (`frameCount`, codecs, audio sample rate/channels/duration,
  bitrate/format, `url`/`downloadUrl`) and `source_run` receipt/lineage.
- `assemble`: auto-init + titles/conflicts, resolved `production` metadata, structured
  `ASSEMBLY_VIDEO_INCOMPATIBLE`, absolute output URLs, `film` tag for `type=film`/Library.

## Validation

- `npm run typecheck` passed.
- `npm run validate` passed: 178 apps, 177 ready, 1 draft, 0 errors (8 pre-existing warnings).
- `npm test` passed: 903 tests passed, 0 failed, 3 skipped.
- New regression coverage: `test/mcp-production-lifecycle.test.ts`,
  `test/riverflash-readiness-api.test.ts`, extended `test/riverflash-backend.test.ts`,
  `test/production-store.test.ts`, `test/agent-mcp.test.ts`, `test/history.test.ts`, plus the
  queue-admission mock updated to return a real media output under the stricter `follow()` contract.
- External MCP validation through `https://operation-meet-lightweight-dirt.trycloudflare.com/mcp`:
  - `workflows` reported real readiness for both RiverFlash apps (revision `c827ff9…` verified,
    Plato key and optional RelayVSR weights available, no missing required models), correct
    six-section/no-enhancer guidance and no-prompt guidance for RelayVSR/music.
  - A previously nonexistent production `mcp-external-e2e-20261218` (title
    `MCP External E2E 2026-12-18`, episode `main-film` / `External E2E Film`) was auto-created by
    `run_workflow` from one ordered reference image.
  - Real native RiverFlash H3 + chained RelayVSR x2 render, job `20261218-182353237-6886`:
    1 s / 22 frames, 832×480 → 1664×960, 24 fps, H.264 + AAC 32 kHz stereo, receipt
    `engine=riverflash`, `engine_revision_verified=true`, `parameters.upscale=x2`,
    `output.sha256=f467aa52…`.
  - Public media URLs worked through the MCP proxy (image GET, video HEAD, Range 206, production
    asset HEAD) and production `media_inspect` returned enriched metadata plus `source_run`
    receipt/lineage.
  - `assemble` archived Library film `External E2E Film` (1664×960, 22 frames, audio preserved);
    `media_search type=film` returned only that deliverable with `mediaType: "film"` and
    `downloadUrl`; `/api/library/episodes` exposed it as completed/playable.
  - Existing metadata conflicts returned HTTP 409 `PRODUCTION_TITLE_CONFLICT` and
    `EPISODE_TITLE_CONFLICT` through both `run_workflow` and `assemble` without overwriting.
  - The first external pass exposed a missing `HEAD` handler on `/api/media/:id/files/...`; the
    route (and production/history media routes) were fixed, services restarted without touching the
    Cloudflare tunnel, and the follow-up external checks passed.

## Remaining limitations

- Native RiverFlash readiness verifies the pinned revision only when `RIVERFLASH_SOURCE_DIR` is
  configured; without it readiness reports `revision_verified: false` but can still be ready from
  the executable/model files.
- The MCP media proxy is intentionally limited to read-only cataloged media routes and does not
  expose arbitrary Riverfield API endpoints.
- Failed request IDs intentionally create a fresh History attempt on retry instead of replaying the
  failed entry; each failed record remains inspectable.
- Assembly remains lossless for the ordered video timeline; incompatible clips fail with
  `ASSEMBLY_VIDEO_INCOMPATIBLE` except for the existing bounded normalization fallback on the
  `segments` route (<=8 clips).
