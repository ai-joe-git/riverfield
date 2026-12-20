# H3 SuperPrompt: explicit Prompt Generator production and the legacy V8 flow

Riverfield is an execution engine: the external LLM is the director. Two compilation paths exist
for H3 video workflows, and neither adds creative content of its own — no internal creative
director, no injected instructions, no semantic validation, normalization, guard, repair or retry.

## Native RiverFlash H3 apps: the SuperPrompt toggle is the only compile gate

The native RiverFlash H3 apps (`h3-fl2va-riverflash`, `h3-ref2va-riverflash`) expose a functional
`superprompt` toggle in the GUI and through MCP `workflow_parameters`. It is their ONLY compile
gate, with identical behavior in the GUI and MCP:

- **`superprompt: false`** or absent (the default): the supplied native H3 prompt is submitted
  byte-for-byte as one clip. No compilation, no rewriting. This is the direct generated H3 prompt
  path and it applies to MCP submissions as well.
- **`superprompt: true`**: explicit Prompt Generator production from the manual SimplePromptBatcher
  inputs. Riverfield combines the caller's briefs with the original node semantics, compiles each
  combined brief with the original Prompt Generator — the authoritative original system prompt
  (the supplied TXT file's exact bytes, never a workflow-node extract) sent byte-for-byte under
  the manual generation parameters —
  and RiverFlash then executes each native H3 prompt verbatim as an independent segment; the final
  film is assembled losslessly in order.

## Other H3 workflows: the legacy mandatory V8 SuperPrompt flow

MCP/execution-only submissions to the H3 workflows other than the native RiverFlash pair keep the
mandatory single-clip legacy flow described below. Manual GUI / direct API submissions
(`POST /api/apps/:id/run` without the trusted MCP marker and without the toggle) never invoke the
SuperPrompt compiler: the typed `prompt` is submitted byte-for-byte to the selected backend. For
RiverFlash native apps there is no prompt guard or rewriting on this path. The app prompt field is
therefore a direct generated H3 prompt; MCP `prompt` / `creative_brief.brief` carries the same
fields (a creative brief for the legacy flow, one scene brief of a production on the native apps).

## Why this exists

The failed `the-last-train-home` film exposed an external agent writing non-native H3 conditioning
syntax. The working manual V8 workflow — SimplePromptBatcher feeding the original Prompt Generator —
is the reproduced target: the external LLM writes the scene briefs, Riverfield compiles them with
the workflow's own generator and executes the native prompts verbatim. The compiler is a
model-specific conditioning step with no hidden creative planner, semantic validator, normalizer,
guard, repair or retry loop.

## Source of truth (V8)

- V8 workflow: `pi-H3-1_5-DWD-Control-Center-v8-SequentialRelay.json`
  - node 47 `"system prompt ref2va"` — 23,788 chars, SHA-256
    `1c4948910385e7f03ce0bc108ea6fd047423af466fbb8acfdc974a03127717e0`;
  - node 226 `"system prompt fl2va/i2v"` — 15,964 chars, SHA-256
    `3e6873729798e75d500c26e4bb17475749a58a91664a80d33d4cef5fde287b54`
    (also the T2VA/I2VA/FL2VA/L2VA guide);
  - node 50 `"TextGenerateV2"` manual generation settings (see below);
- `ComfyUI-Riverfield-SuperPrompt` v0.4.0 (`__init__.py`) `OUTPUT_FORMAT` SHA-256
  `93e10d6f8ddbea196e6cb257ae80963a2c85c4fdc654903752702494a4e37932` and
  `PRODUCTION_RULES` SHA-256 `0488dd2a14757d8e72261d07e9190bfc2bb147aa99f3bf518937276634bdec5e`
  — the legacy envelope flow only; the production path has no envelope;
- exact `RiverfieldEpisodeRequest` / `RiverfieldEpisodeInstructions` system and user prompt
  assembly, using the user's brief (trimmed by the V8 request node) with no augmentation — the
  legacy flow;
- exact `RiverfieldEpisodeJSON` parser and `SimplePromptBatcher` single-clip stitch:
  `prepend + ", " + clip + ", " + append` — the legacy flow.

The SOLE authoritative system prompts of every H3 Prompt Generator invocation are the two supplied
TXT files — `ref2va minimax h3 sytem.txt` (SHA-256
`ef6663680b21a4cdb5e54b46c5ed334ce6b041b6b4851fe482dcd79cf9f82167`) and `fl2va et t2v et i2v
minimax.txt` (SHA-256 `f5958e565e2851db0ecb3ebab7249fe5eb51f6edb30799943b8da8a793a7c1ff`) —
embedded byte-for-byte in `server/superprompt-guides.ts` as `H3_ORIGINAL_SYSTEM_PROMPT_REF2VA` /
`H3_ORIGINAL_SYSTEM_PROMPT_SHARED`: header lines, whitespace and final instructions included.
They are never rewritten, extended, summarized, merged, normalized or substituted, and a system
prompt is never extracted from the ComfyUI workflow nodes 47/226 for the production path. The
`H3_GUIDE_*` strings (sha-verified equal to the node 47/226 bytes) remain the base of the legacy
episode-envelope flow's wrapped V8 SuperPrompt contract system — that flow is unchanged.

The `server/superprompt-compiler.ts` implementation performs no semantic processing of the brief or
generated prompt. The only failures are technical: compiler unavailable, model call failure, empty
output, missing content, transport limit, or internal reference metadata/image mismatch.

## Guide and mode routing (production)

- **Ref2VA mode** (Ref2VA app, or any app with supplied reference images): the authoritative
  original system prompt — the supplied `ref2va minimax h3 sytem.txt`, exact bytes (header lines,
  whitespace and final instructions included) — sent byte-for-byte, + the ordered reference images
  passed to the generator (`image1..imageN`). No mode text, no wrapper, no normalization; never a
  ComfyUI workflow node extract.
- **FL2VA / I2VA / L2VA / T2VA**: the supplied `fl2va et t2v et i2v minimax.txt` system prompt
  byte-for-byte (exact bytes, never a workflow-node extract), and **no images**
  passed to the generator. First/last endpoint frames are video conditioning inputs, not reference
  images.
- **No duration injection**: the manual workflow's generator input is ONLY the combined brief. The
  former `Target video duration: ...` line is removed — Riverfield adds nothing to a combined brief.

## SuperPrompt production pipeline (native RiverFlash)

With `superprompt: true` on a native RiverFlash H3 app, the production is the faithful execution of
the working manual V8 workflow:

1. **Manual batcher inputs** — the caller supplies exactly what the SimplePromptBatcher node takes:
   `batch_prepend` (shared prepend), `batch_briefs` (ordered scene briefs, exactly one per line)
   and optional `batch_append`. A single clip uses the `prompt` field as one scene brief. Riverfield
   injects nothing and rewrites nothing: the external LLM is the director.
2. **Original node semantics** (`stitchExplicitBatcherPrompts`): each line is split on `\n`,
   stripped and empty lines dropped by the caller; the identical shared prepend and optional append
   wrap every ordered scene brief (`prepend + ", " + brief + ", " + append`, a separator used only
   where a part is non-empty). Prepend and append are used VERBATIM — the node does not trim them.
3. **Original Prompt Generator** — each combined brief is processed independently (ONE generation
   per segment) with the authoritative original system prompt for the conditioning mode: the
   supplied `ref2va minimax h3 sytem.txt` (with the ordered reference images) or `fl2va et t2v
   et i2v minimax.txt` (no images), embedded byte-for-byte in `server/superprompt-guides.ts`
   (`H3_ORIGINAL_SYSTEM_PROMPT_REF2VA` / `H3_ORIGINAL_SYSTEM_PROMPT_SHARED`) — exact file bytes,
   header lines, whitespace and final instructions included; never a workflow-node extract.
   The generator "responds only by the prompt nothing
   else": its output IS the native H3 prompt (T2VA form with `integrated_multimodal_description`/
   `overall_soundscape`/`non_diegetic_music`, or the six Ref2VA sections) and goes to RiverFlash
   verbatim — no envelope, no stitching, no rewriting, no truncation and no repair loops
   (`unwrapOutput` technical layer only). The receipt's `generator_input_sha256` equals
   `combined_brief_sha256` by design, proving nothing was injected.
4. **RiverFlash** executes each native prompt verbatim (existing per-segment jobs), then the
   existing lossless assembly produces the final film.

The production plan stays authoritative and server-derived: `h3ProductionPlan`
(`server/prompt-compilers.ts`) computes integer total `episode_seconds` (V8 `int()` semantics),
`segment_frames = nativeFramesForSeconds(segment_duration)` and
`segment_count = max(1, (episode_seconds*24 + segment_frames - 1) // segment_frames)` — the exact
V8 episode arithmetic; a client-supplied `segment_count` must agree, and the brief line count must
agree with the derived segment count (`BATCHER_BRIEF_COUNT_MISMATCH`). Example: 60 s total at 15 s
segments → 362-frame clips (15.083 s snapped), 4 segments, 1448 assembled frames (60.333 s). Pure
T2VA stays pure T2VA: no reference images, conditioning frames or visual validators are invented;
Ref2VA productions pass the ordered reference images to the Prompt Generator (guide node 47),
shared modes pass none (node 226). Multi-segment production is native-only
(`SUPERPROMPT_PRODUCTION_NATIVE_ONLY`).

Execution (`startRiverFlashProduction`, `server/server.ts`): the parent job records the
compilation once (the `prompt-generator-production` pipeline marker plus per-segment batcher-input
and Prompt Generator evidence), then renders the segments sequentially — each segment is an
independent child History run with its own native RiverFlash receipt, duration contract and output —
and finally assembles the ordered clips with the existing Riverfield assembly (`MediaTools.concatMany`,
lossless separated-streams concat with per-segment planned-frame validation). The assembled film
is the parent run's output; segment runs stay individually inspectable in History and are
referenced from the parent receipt. Briefs are never merged or split by Riverfield, and no
validator, repair loop or extra agent exists.

`compile_only: true` runs the batcher and the Prompt Generator and records the native prompts
(compilation receipt `prompt-generator-compile-only` plus one text output per segment) without
launching any video render; it requires `superprompt: true` and is rejected for direct
single-clip runs.

## Generation parameters (production)

`COMPILER_PROMPT_GENERATOR_PARAMETERS` is the manual set of the workflow's TextGenerateV2 node 50:
`sampling_mode: "on"`, `temperature: 0.7`, `top_k: 64`, `top_p: 0.95`, `min_p: 0.05`,
`repetition_penalty: 1.05`, `presence_penalty: 0`, `seed: 0`, `thinking: false`,
`use_default_template: true`, `mtp: "auto"`, `max_length: 4096`.

Honest discrepancy note: the December-18 workflow export shows `max_length: 2048` in that slot,
while the recovered manual execution records and the operator instruction fix it at **4096**; all
other parameters are verified identical to node 50. Riverfield adds no transport-budget scaling on
this path — every generation uses the same manual settings.

## Legacy mandatory V8 SuperPrompt flow

For MCP/execution-only submissions to the non-native H3 apps, the exact installed V8 flow still
applies: the external agent submits a plain creative brief (and ordered references when relevant);
Riverfield invokes the raw local Qwen3.8-27B text generator with the V8 settings
(`max_length: 8192`), the V8 guide (node 47 Ref2VA with the ordered reference images, node 226
shared with none), the exact `RiverfieldEpisodeInstructions` prompt (`expected_segments: 1` for the
single requested clip), parses the V8 production envelope with the RiverfieldEpisodeJSON parser and
stitches it with SimplePromptBatcher behavior. The generated prompts are passed through unchanged
with no semantic validation, normalization, prompt guard, repair or retry. The actual V8 frame
formula for RiverFlash is
`max(5, py_round(seconds*24)) + (5 - (max(5, py_round(seconds*24)) % 17)) % 17` (Python
round-half-even). The legacy episode-envelope primitives (`prepareSuperPromptProductionRequest`,
`parseProductionEnvelope`, `stitchSegmentPrompts`) remain the canonical V8 reference for that path.

## Compilation lifecycle

The GUI and MCP share the same backend execution path and behavioral contract:

1. The MCP server sends the scene inputs (exact transport, base64 for the prompt; batcher fields
   through `workflow_parameters`) plus the reference manifest to `/api/apps/:id/run` with the
   trusted internal + MCP markers and `__riverfield_execution_only=1`. A GUI production run sends
   the same declared inputs (`superprompt=true`, `duration`, `segment_duration`, batcher fields)
   through the normal form.
2. The HTTP route validates required fields, file types/limits, unknown fields, bypass protections,
   compiler readiness and RiverFlash executable/model availability before creating a job.
3. The job runs through the existing one-at-a-time `InferenceQueue` in a
   `Compiling native H3 prompts (original Prompt Generator)` stage. The raw Qwen3.8 generator is
   called once per combined brief; there are no repair/regeneration/retry loops.
4. Each raw output passes through the technical `unwrapOutput` layer only; it is not validated,
   normalized, guarded or rewritten, and the native prompts are written unchanged to execution
   values.
5. Failure leaves a failed compilation record with the technical error and no video is submitted;
   successful compilation is stored as `entry.compilation` and included in the generation receipt.

## Receipt provenance

Every compiled H3 generation records `entry.compilation` and the receipt includes it. The explicit
Prompt Generator production record (`pipeline: "prompt-generator-production"`) contains:

- the manual batcher inputs as supplied: prepend/append SHA-256 + chars, brief count, per-brief
  SHA-256s;
- per segment: combined-brief SHA-256, generator-input SHA-256 (equal by design), raw output
  SHA-256/chars, compiled native prompt + SHA-256, model call timing;
- compiler id/implementation/version, V8 workflow/guide source and node, guide version, system
  prompt/native guide SHA-256s, mode;
- compiler model id, backend and the exact manual request parameters;
- ordered references with slot, label, asset/production ID, order, SHA-256 and bytes;
- total model-call timing.

The legacy envelope flow keeps its own record shape: original brief and SHA-256, raw model output,
compiled prompt(s), envelope prepend/clip/append SHA-256s, production rules/output format/contract
SHA-256s, timeline arithmetic and compile timings. There are no semantic validation or
normalization fields on either path.

## Workflow coverage

Compiled H3 workflows: `h3-ref2va-riverflash`, `h3-fl2va-riverflash` (toggle-gated, above),
`h3-dwd-ultraframe`, `h3-dwd-t2v`, `h3-dwd-i2v`, `h3-dwd-flf2v`, and the `h3-dwd-director`
single-clip alias (legacy mandatory flow). RelayVSR uses parameter validation only and unrelated
model families keep their declared direct inputs.

`workflows` advertises `prompt_input_role: "creative_brief"` for MCP and
`prompt_contract.manual_input_role: "direct_prompt"` for the manual GUI/API app prompt field. When
the compiler is unavailable, `ready` is false and a compilation request returns
`PROMPT_COMPILER_UNAVAILABLE` before dispatch. The two native RiverFlash apps expose the
`superprompt` toggle as their only compile gate: `false`/absent keeps the direct byte-for-byte
prompt path (GUI and MCP alike), `true` runs the explicit Prompt Generator production above. An
explicit MCP `superprompt: false` never compiles; a legacy MCP submission to a non-native H3 app
without the field still requires the compiler. The batcher inputs (`batch_prepend`,
`batch_briefs`, `batch_append`, `compile_only`) exist on the native apps only, are shown in the
GUI only while the toggle is on, and are rejected without `superprompt: true` through MCP.
