# Autonomous Studio

Riverfield can be commissioned with one natural-language brief and one runtime. It then owns the
whole production: franchise and cast resolution, screenplay, directing, native H3 prompt
compilation, scene-by-scene rendering, evidence-backed QA, targeted repair, assembly and delivery.

This is the default path for an external agent. The low-level MCP tools remain available for manual
control, experiments and debugging, but an ordinary production never needs them.

## Minimal usage

```jsonc
// 1. commission (returns immediately with a durable studioId)
{ "brief": "Create a hilarious new 3-minute episode of The Big Bang Theory.",
  "duration_seconds": 180 }

// 2. poll the same studio until it is completed or needs attention
{ "studio_id": "studio-the-big-bang-theory-..." }

// 3. read the authoritative delivery object
{ "studio_id": "studio-the-big-bang-theory-..." }
```

The delivery object carries the production, episode and run IDs, the final video path and media URL,
requested and actual duration, render profile, seed, QA summary, limitations and artifact IDs. The
agent never searches History.

## Pipeline

```text
brief + duration
  → resolve franchise / existing production / original universe
  → resolve tested cast from the character library + production assets + Locked Blocks
  → plan acts and scene targets (Production → Season → Episode → Act → Scene → Segment → Shot)
  → write the screenplay in bounded act chunks (local Qwen3.8 studio writer)
  → declare original recurring identities as draft CHARACTER blocks
  → compile every scene with the native H3 writer
  → inject the registry's exact identity bytes (Locked Block composer)
  → preflight the composed prompts and frame geometry
  → durable ProductionRun renders one scene at a time (pi-H3 1.5 DWD, Build & Test 0.4 MP, 2 steps)
  → native observer: visual, ASR, comparison, dialogue alignment
  → deterministic QA gate: accept / targeted regeneration / stop
  → assemble the accepted scene videos
  → deliver the episode
```

Every stage is persisted in the existing append-only Production Engine journal. A restart reattaches
the render job by request key; it never submits a duplicate. Completed scenes and their media are
kept on pause, cancel, failure and revision.

## Hierarchy and long-form

The planner never depends on one flat timeline:

```text
Production → Season → Episode → Act → Scene → Segment (native H3 window) → Shot
```

A 30-second sketch is one act and two scenes. A 3-minute episode is three acts and roughly eight to
fifteen scenes. A 30-minute episode is five acts and sixty to a hundred scenes, written six scenes
per bounded inference, compiled and rendered as independent scenes that share one seed, one cast,
one style and the same identity bytes.

Scene durations are content-sized by `server/pacing.ts`. The assembled duration is reported against
the request. A shortfall is explicit; it is never padded with silence, slow motion or a stretched
line.

## Identity

`server/studio-identity.ts`:

- a named franchise or several named characters resolves a franchise from
  `out/known-characters/index.json` (the MiniMax-H3 classification corpus);
- a named existing production wins over a library guess;
- tested `good` characters become the cast; named production character assets join it;
- an original cast is written only when no franchise matches;
- existing CHARACTER/SETTING/STYLE blocks are reused byte-for-byte and never silently edited;
- a new character or location becomes a text-defined **draft** block with its own stable key;
- autonomous acceptance of a draft does not approve canon and does not increment the canonical
  revision. Permanent canon still requires the interactive CLI approval.

## Prompt ownership

The studio does not ask the external model to learn H3 syntax. `server/studio-compile.ts`:

1. groups the written shots into native windows of at most 15 seconds;
2. asks the native H3 writer for one final prompt per window, preserving the writer's dialogue;
3. sizes each window from its own content;
4. calls the same deterministic Locked Block composer the renderer uses;
5. validates the final composed prompt (`validatePromptPlan`, pacing, style, identity drift).

A wording failure falls back to a valid deterministic H3 prompt and is recorded; it never silently
switches the model, the conditioning mode or the render settings.

## QA

The QA gate (`server/run-qa.ts` plus the studio controller) runs at every scene:

| Verdict | Action |
|---|---|
| `pass` | accept |
| `warn` | accept, record the findings and the unresolved warning |
| `fail` (confirmed contradiction) | targeted re-render of that scene while its budget remains |
| `fail` after budget | stop at `awaiting_human`, keep every artifact |
| `incomplete` (checks not performed) | retry within budget, then accept only as an explicit unverified draft |

A completed render is not a passed production. `checksPerformed` and `checksNotPerformed` are
separate, and the delivery object never claims a check that did not run.

## Default render policy

- pi-H3 1.5 Studio Director (`h3-piflow-director`)
- Build & Test: 0.4 MP, 2-step DWD adapter, no upscale
- Production, when explicitly requested: 0.97 MP, 4-step DWD adapter
- pure T2VA by default; reference conditioning only when the caller disables `pure_t2v`
- existing Sol-Attn ROCm sparse attention and DWD direct-pixel decoding
- one episode seed, deterministically resolved and persisted

## HTTP and MCP

| Surface | Call |
|---|---|
| commission | `POST /api/studio` |
| list | `GET /api/studio` |
| status | `GET /api/studio/:studioId` |
| pause / resume / cancel | `POST /api/studio/:studioId/control` |
| revise a scene | `POST /api/studio/:studioId/revise` |
| delivery | `GET /api/studio/:studioId/delivery` |
| MCP | `studio_produce`, `studio_status`, `studio_control`, `studio_revise`, `studio_delivery` |

## Tests

- `test/studio-plan.test.ts` — hierarchy, scaffolding, screenplay validation, duration honesty
- `test/studio-writer.test.ts` — strict JSON contract, repair, deterministic fallback, manifest parity
- `test/studio-identity.test.ts` — franchise/cast resolution, draft blocks, no canonical rewrite
- `test/studio-autonomy.test.ts` — one scene per advance, accept/regenerate/stop, interruption reconciliation
- `test/studio-service.test.ts` — a full commission through compile, render, QA, repair, assembly and delivery

## Verified run

A real Big Bang Theory commission was executed end to end on 8 December 2026 through the Studio,
not a mocked adapter:

```text
studioId             studio-the-big-bang-theory-mxdx0nmf
status               completed
scenes               2/2 accepted
QA                   warn, 0 failures
checksPerformed      visual, dialogue, comparison, alignment
profile              build: 0.4 MP, 2-step DWD, no upscale
actual duration      17.447673 s
video                864x480, H.264 + AAC, 3.86 MB
```

The cut was assembled from the two accepted scene candidates and returned by `studio_delivery`.
The writer produced less spoken content than the 30 s scaffold, so the compiler sized the windows
to the written content and the delivery reports the shortfall explicitly. No silence, slow motion
or repeated lines were inserted to reach 30 s. This is the expected behaviour of the current
content-sized policy, but it is not yet duration-compliance at the requested runtime.

## Remaining limitations

- **Duration expansion is not implemented.** A 30 s request can deliver a shorter cut when the
  writer writes less content than the scaffold. The next step is a bounded creative expansion pass
  (add real scenes/beats, never padding) before assembly. A full 3-minute render has not been run;
  its 5-act/90-scene plan and bounded writer contexts are covered by tests.
- The assembled cut is only as good as the local writer and the H3 model; QA is evidence-backed but
  cannot prove subjective quality.
- Observation profiles still cap evidence frames per scene; a long episode is sampled per scene, not
  as one continuous 30-minute film.
- Reference conditioning is exposed but autonomous planning defaults to pure T2VA.
- Canonical approval remains a human CLI action; autonomous drafts are provisional by design.
- The visual observer's JSON is structurally repaired before parsing; an unrepairable answer still
  stops the scene as an explicit unverified draft rather than inventing evidence.
