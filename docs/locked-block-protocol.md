# Locked Block Protocol (LBP)

Permanent, production-scoped identity conditioning for Riverfield. It is native: the web UI, the
MCP server, the Director writers, the Production Engine and the direct HTTP API all use the same
registry, the same composer and the same validator.

Origin: the `riverfield-t2v-consistency-pack` and the delivered job `20261202-153249297-a712`
(*South Park — The 3000 Bin*, 8 windows, one inference). The pack is evidence for the method,
not a fixed configuration. The 175-frame window used there is **not** reintroduced globally; the
adaptive pacing from `eaa29eb` / `a6680a9` still sizes every scene from its content.

## 1. Why

In pure T2V there is no image conditioning. Consistency is a property of the prompt text:

1. read the actual assets and transcribe what is visible;
2. freeze the transcription into named blocks;
3. inject the same bytes in every segment;
4. keep one deterministic order;
5. render the whole sequence in one native multisegment inference when the backend allows it.

A paraphrased identity is a different character. A block is therefore immutable, hashed and
versioned, and Riverfield re-injects it **after** any LLM rewrite.

## 2. Objects

A `LockedBlock` is stored in the Production Engine snapshot (`lockedBlocks`) and written by
append-only events (`locked_block.recorded`, `.approved`, `.staled`, `.archived`). It never
enters the narrative Bible: blocks are identity text, not canon facts.

| Field | Meaning |
|---|---|
| `kind` | `STYLE`, `CHARACTER`, `SETTING`, `PROP`, `VOICE`, `CAMERA` |
| `id` | stable, production-scoped, derived from kind + key (+ variant) |
| `key` | short canonical key, e.g. `ERIC`, `PLAYGROUND` |
| `text` | the canonical description, injected byte-for-byte |
| `hash` | SHA-256 of `text` |
| `version` | bumps only when `text` changes; an approved edit returns the block to draft |
| `status` | `draft`, `approved`, `stale`, `archived` |
| `variantOf` | base block id for an intentional variant; the base is never modified |
| `source` | `asset-analysis` or `text`, asset ids, **source asset hashes**, model and analysis version |
| `stale` | expected vs actual hashes when a source asset changed or disappeared |

`STYLE`, `SETTING` and `CAMERA` may be marked `isDefault`. A shot that does not name one uses the
default; explicit per-segment selections always win.

`get_scene_context` / `buildProductionContext` also expose a compact `lockedBlocks` list (key,
kind, version, status, hash) and a bounded "LOCKED IDENTITY BLOCKS" section in the canonical
memory text. The descriptions themselves are deliberately not duplicated there: the writer gets
the relevant ones in its per-window brief, and the composer injects the bytes. Identity is part of
canonical memory without turning the narrative context into a second prompt.

## 3. Semantic asset analysis

`POST /api/productions/:id/locked-blocks/analyze` opens the actual image with the installed
multimodal observer (`server/observer-app.ts`) and asks for the identity grid
(`server/locked-block-analysis.ts`):

- character: head geometry, eyes, mouth, headwear (colour, band, pom-pom position), garment
  colour/buttons/collar/trim, pockets, mittens, trousers, silhouette;
- setting: wall/boundary, vegetation, mountains and sky, ground, named equipment with position,
  lighting;
- prop: silhouette, construction, materials, colours, scale, moving parts, markings as shapes,
  condition;
- style: line, texture, shading, palette, animation stiffness.

The observer is told to transcribe **only visible facts**, never text/logos, never a filename or
a costume name. The result is a **draft** block. Nothing becomes approved automatically, but a
draft is usable and is reported as unapproved before rendering.

Caching is keyed by the source asset's SHA-256, the observer model and the analysis version.
Re-running `analyze` on an unchanged asset is a no-op (`cached: true`). A changed file is either
re-analysed (`force`) or rejected: `analyzeAsset` verifies the bytes against the indexed hash
before calling the observer, so a canonical description cannot silently describe an old image.

For an original production with no usable image, create a text block
(`POST /locked-blocks`, `source.method: "text"`). This is the persistent text-defined identity
path.

### 3.1 Automatic initialization for existing productions

A production can have years of canonical assets and no registry. A pure-T2V request must not
silently render with zero identity protection. Before generation, Riverfield resolves the assets
the **scene** (`characterIds`, `locationIds`) and the **prompts** actually name, reuses an
existing block when its source hash matches, and otherwise transcribes the real images through the
native observer. Only those assets are analysed; an unrelated costume in the catalogue is not
guessed into the cast.

The automatic limit is 24 assets per run. Above it the request fails with
`LOCKED_BLOCKS_TOO_MANY` and the exact batch instruction instead of quietly protecting only part of
the cast. An observer failure fails the request (`LOCKED_BLOCK_INIT_FAILED`), never a silent
unprotected render. The initialization runs inside the job with a visible
"Preparing locked identity blocks" stage; cached blocks make subsequent episodes fast.

`locked_blocks_policy` controls approval strictness:

- `auto` (default): cached analysis, draft blocks are allowed and reported as unapproved;
- `require_approved`: the same analysis, but the run fails with `LOCKED_BLOCKS_NOT_APPROVED`
  until a human approves the blocks used by the scene;
- `off`: the explicit experimental opt-out. Nothing is analysed and nothing is injected: the
  caller's prompts stay byte-identical and the run report says so. This is the only way to
  proceed without the protection.

## 4. Deterministic composition

`server/locked-blocks.ts`:

1. resolve explicit `identities` (`{characters, setting, props, voices, camera, style, variants}`)
   or infer only the subjects actually named in the window;
2. sort characters/props/voices by canonical key so the same cast always produces the same bytes;
3. strip any block copy the writer produced (exact text, block lines and pseudo-tags);
4. insert the canonical lines after the `[Shot 1]` header, in the fixed order
   `STYLE → SETTING → CHARACTERS → PROP → VOICES → CAMERA`;
5. validate that every selected block is present, in order, once, and that its hash matches the
   registry.

The function is idempotent: composing an already-composed prompt changes nothing. The full
prompt stays self-contained; nothing depends on a previous segment being present in context.

Only the selected identities are included. A shot with Eric and Stan does not carry Kyle's text,
and the `CHARACTERS, fixed:` line is a subset of the production cast. This is why comparing a
single whole-prefix hash between two different casts is wrong: Riverfield validates each block's
hash and the allowed delta (subset of characters, selected setting/props, camera) instead.

## 5. Where it runs

`applyLockedBlocks` is called by the single execution choke point (`startRun` in
`server/server.ts`) **after** the native prompt enhancer and before submission. The `/api/apps/:id/run`
route also calls it before `startRun` when no enhancer runs, so validation errors are returned as
HTTP 4xx. Every caller — web UI, MCP `run_app`, `prepare_app_run`, Director batches, production
runs, direct HTTP — goes through that route.

The enhancer is not disabled. It receives the canonical identity as context
(`segmentRewriteBrief.locked`), is told to write only variable action/dialogue/sound, and its
output is stripped and re-injected. Already composed and validated prompts are not rewritten
again: the composition is idempotent and `verifyWorkspaceGraph` still checks the prepared hashes.

`production_id` is the switch. Without it, standalone and experimental generation is untouched.

## 6. Pure T2V

`run_app` accepts `t2v: true` (or `values.t2v` / `conditioning: "t2v"`). `enforcePureT2V`:

- rejects `flex_mode: "ref2va"`;
- rejects every image/video/audio file slot;
- rejects `first_frame`, `last_frame`, `images`, `audios`, reference videos and standalone audio in
  the windows;
- keeps `flex_mode: "fl2va"` and passes no media to the model.

Production planning writes `renderConfig.conditioning = "t2v"` and the live adapter attaches no
files even when the scene names canonical assets. Ref2VA, I2V and FLF2V keep their image
capabilities when the caller asks for them; Riverfield never silently upgrades a pure T2V request.

## 7. Pacing and multisegment inference

Blocks are identity text; they are **not** dialogue and never count toward the speech budget.
`server/pacing.ts` still sizes every window from its own content, enforces the natural speech
band, rejects a nearly-empty spoken window and lets an explicit `[no dialogue]` scene through.
The segment editor shows the same budget live and the timeline flags a stretched window.

One `run_app` request with N windows is one native multisegment inference (the finite segment
sampler keeps each window's own start/end). `plan_segments` content-sizes the windows when the
caller supplies prompts and does not pin `segment_seconds`; an explicit `overlap_frames: 0` is the
hard-cut default and **does not** disable content sizing. The explicit segment duration or a
non-zero overlap remains the manual escape hatch. A plan reports `promptValidation` only after
`validatePromptPlan` inspected real prompts: placeholder windows are `not_performed`, never
`pacing OK`. Long productions are split only at the existing capacity boundaries
(`planDirectorBatches`); `planDirectorBatches` resolves one episode-wide seed (or accepts
`seed`) and writes it into every batch, and the same registry bytes cross the seams. A fixed seed
stabilises texture and lighting but is not treated as a proof of identity.

## 7a. Typed per-segment identities

Prompt-text inference is a conservative fallback, not the contract. A segment may carry an
`identities` object (or the plan may carry `segment_identities`, one per prompt):

```json
{
  "characters": ["KURODA"],
  "speakers": ["KURODA_VOICE"],
  "mentioned": ["YUMI"],
  "props": ["BROCHURE"],
  "setting": "LOBBY",
  "style": "SUITE_404_ANIME_STYLE",
  "camera": "WIDE",
  "variants": { "lb-character-takeshi": "lb-character-takeshi--mascot" },
  "novel": [
    { "kind": "CHARACTER", "key": "TAKESHI", "label": "Takeshi",
      "text": "lanky hotel inspector in a beige trench coat and horn-rimmed glasses.",
      "recurring": true }
  ]
}
```

`characters` are on-screen and inject the visible block. `speakers` are off-screen voices: their
VOICE block is injected and their CHARACTER block is not. `mentioned` is recorded for QA but
never injected. `props` are real tracked props; incidental set dressing is not a prop. `novel`
declares a new recurring identity with its own stable id/hash, so it can never be mapped onto an
existing character or prop. A declaration with `recurring: true` is persisted as a draft scoped to
the scene/episode before the first compose.

Resolution accepts an exact block id, key, label or the block's own name (the first key token).
It never treats an alias or a filename token as a binding: a prompt naming Akari does not inject
"Yumi Akari Friend Character Sheet", and "control room" does not inject a bathroom control panel.
An unresolved or ambiguous binding is an issue on the segment, not a silent guess.

## 7b. Visual style is resolved before the GPU

`server/visual-style.ts` compares the requested medium, `production.style`, the canonical STYLE
block, style-asset labels/tags and every segment prompt. A live-action prompt in an anime
production is a `STYLE_CONFLICT`; the render is refused with the exact repair. An intentional
change is accepted only when the caller also supplies a canonical STYLE block that already says
the new medium and passes `style_mode: "user_override"` (or `authorized_style_change: true`).
Riverfield never silently rewrites an approved style.

## 8. UI

**Production → Locked blocks** lists every block by kind with status, version, hash, source
thumbnails and source hash. Drafts can be approved; approved blocks can be unlocked for editing;
a block can be archived; a variant can be created without touching the base. **Analyse assets**
reads selected images; **New text block** covers text-defined identities; **Preview composition**
shows exactly what Riverfield will inject for a draft.

The asset viewer adds **Locked block** on character/environment/prop images: it analyses that
single asset and creates a draft.

The Director segment editor shows a **Canonical:** line for the selected production, with the
resolved keys, a stale/draft count and a link to the production block page when a named subject
has no block. It calls the preview endpoint, so it shows the server's real resolution, not a
client-side guess.

## 9. QA

`review_run` returns the exact block versions/hashes used by the run
(`render.lockedBlocks`) and an explicit `checksNotPerformed` list. For a production-scoped run it
also starts the native observer through `auto` (workspace when available, otherwise Riverfield's
installed observer and Whisper Turbo) with visual, ASR, comparison and dialogue alignment, and
returns the compact QA result. `get_run_qa` polls that result.

QA is only `pass` when the visual pass, the ASR transcript, the comparison pass and the dialogue
alignment all actually ran. Otherwise the status is `incomplete` and every missing check is named.
The evaluator detects unexpected/substituted and missing characters, wrong props, style drift,
hallucinated or missing dialogue and timing offsets from the observation evidence, with the
evidence ids attached. A successful render and a matching prompt hash are not treated as verified
audiovisual quality. `stale` blocks are detected from the actual source file hash before
composition.

The run report is deliberately compact: each segment carries the injected block ids, keys,
versions and hashes, the composed prompt hash/length, resolved identities and pacing — never a
second full copy of every block text.

## 9a. Preflight without a GPU

`preflight_plan` loads a durable plan, composes the exact final prompts through the same locked
block composer the renderer uses, and returns one compact row per segment: prompt sha256/length,
injected block ids and hashes, on-screen/speaker/mentioned identities, pacing, style resolution and
the blocking issues. It also runs `validatePromptPlan` on the composed text. `include_prompts:true`
adds the full composed prompt for manual inspection. `ready` is false while any blocking item
remains. This is the required check before a long or expensive render.

## 10. API and MCP

| Surface | Call |
|---|---|
| list | `GET /api/productions/:id/locked-blocks` |
| preview | `POST /api/productions/:id/locked-blocks/preview` |
| analyse | `POST /api/productions/:id/locked-blocks/analyze` |
| create/revise | `POST /api/productions/:id/locked-blocks`, `PATCH .../:blockId` |
| lifecycle | `POST .../:blockId/approve`, `/unlock`, `/archive` |
| MCP | `locked_blocks` tool with `list`, `analyze`, `draft`, `edit`, `approve`, `unlock`, `archive`, `preview` |

Typical agent flow for an original T2V episode:

1. `production_scope` — find the production and canonical assets.
2. `locked_blocks list` — inspect the registry.
3. `locked_blocks analyze` — read the actual images (or `draft` for a text identity).
4. `locked_blocks approve` — after inspection.
5. `plan_segments` with `mode: "t2v"`, typed `segment_identities` and the desired approximate duration.
6. Write only the scenes' action, dialogue and sound.
7. `preflight_plan` — inspect composed prompts, identities, pacing and style; fix every blocker.
8. `run_app({plan_id, ...})` with `production_id`, `t2v: true`, one `seed`.
9. `review_run` (starts native QA), then `get_run_qa` for the evidence-backed verdict.

The agent never needs to be told the protocol, and cannot bypass it by calling a lower-level
generation tool: the composition and the pure-T2V guard live in the server execution path.

## 11. Tests

- `test/locked-blocks.test.ts` — registry, hashes, versions, variants, composition, verbatim
  injection, stable order, subsetting, idempotence, validation, staleness, pure T2V, missing
  identities, typed bindings (on-screen/speaker/mention/novel), style resolution, compact run
  reports and the run-path integration.
- `test/h3-adaptive-plan.test.ts` — the E22 zero-overlap request stays content-sized and reports a
  real prompt audit.
- `test/run-qa.test.ts` — evidence-backed QA: unexpected characters, wrong props, style drift,
  dialogue hallucinations, timing and missing checks.
- `test/prompt-writer.test.ts` — bounded writer chunks, exact reassembly and hash verification.
- `test/locked-block-store.test.ts` — journal persistence, approval/unlock/archive, command-key
  idempotence, versioning.
- `test/locked-block-analysis.test.ts` — pixel-backed analysis, cache key, changed/removed asset
  rejection, category mapping.
- `test/production-t2v.test.ts` — pure T2V production planning without reference conditioning.
- `test/pacing.test.ts`, `test/pacing-parity.test.ts`, `test/pacing-prompts.test.ts` — adaptive
  pacing and the generated writer contracts.

## 12. Durable plans and the desktop handoff

`plan_segments` validates the adaptive geometry and returns a durable `plan_id`; the full
timeline stays in `out/plans` on the Riverfield server. Execute it with
`run_app({plan_id, values:{...}})` and only render settings. `valuesFromPlan` rejects a caller
trying to replace the prompts or the windows, and the HTTP route re-loads the plan and enforces
the same ownership, so a lower-level call cannot bypass it. `include_timeline:true` is the
explicit opt-in for clients that truly need the raw string; it is off by default because a large
tool result can be truncated by an intermediate bridge.

`analyze_scene` routes `observer:auto` to the BlackRiver workspace only when that observer can
actually do the requested visual/ASR work; otherwise it falls back to Riverfield's installed
observer and Whisper Turbo and records the reason in the job and report limitations.
`observer:native` always bypasses the desktop handoff, and the `analyze_scene_native` tool exists
so a desktop integration that refuses `analyze_scene` without a selected model has a supported
path. No QA step is silently skipped and no local source file is read to reconstruct a prompt.

`prompt_writer` returns the native system prompt in exact bounded chunks (`offset`, `limit`,
`next_offset`, `complete`, `sha256`, `total`). A chunk is capped at 2,000 characters (1,500 by
default), so a truncating bridge cannot force an agent to invent the format. Reassembling the
chunks in order reproduces the writer's prompt byte-for-byte; pass `assembled_length` and
`assembled_sha256` to verify the reassembly before writing prompts.
