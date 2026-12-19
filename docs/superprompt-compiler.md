# Mandatory V8 SuperPrompt flow for H3 video workflows

Riverfield runs the exact installed V8 SuperPrompt production flow for H3 video submissions.
External agents submit a plain creative brief (and ordered reference images when relevant);
Riverfield invokes the raw local Qwen3.8-27B text generator with V8 settings, parses the V8
production envelope, stitches it with SimplePromptBatcher behavior and passes the generated
prompts through unchanged.

The native RiverFlash H3 apps (`h3-fl2va-riverflash`, `h3-ref2va-riverflash`) expose a functional
`superprompt` toggle in the GUI and through MCP `workflow_parameters`:

- **`superprompt: false`** (or an absent field on a manual GUI / direct API run): the supplied
  native H3 prompt is submitted byte-for-byte as one clip. No compilation, no rewriting.
- **`superprompt: true`**: the prompt is ONE complete creative brief for the whole production.
  Riverfield compiles it once, together with the complete segment configuration (`duration` = total
  production duration, `segment_duration` = requested segment length, `segment_count` derived by
  the server), into every temporally ordered segment prompt, renders each segment independently
  through native RiverFlash HIP and assembles the final film losslessly in order.

Legacy MCP/execution-only submissions without an explicit toggle keep the mandatory single-clip
behavior described below.

Manual GUI / direct API submissions (`POST /api/apps/:id/run` without the trusted MCP marker and
without the toggle) do **not** invoke the SuperPrompt compiler. Their typed `prompt` is submitted
byte-for-byte to the selected backend. For RiverFlash native apps there is no prompt guard or
rewriting on this path. The app prompt field is therefore a direct generated H3 prompt; MCP
`prompt` / `creative_brief.brief` is a creative brief.

## Why this exists

The failed `the-last-train-home` film exposed an external agent writing non-native H3 conditioning
syntax. The validated SuperPrompt writer is the source of truth for the MCP creative-brief path.
It is a model-specific conditioning step with no hidden creative planner, semantic validator,
normalizer, guard, repair or retry loop.

## Source of truth (V8)

- V8 workflow: `pi-H3-1_5-DWD-Control-Center-v8-SequentialRelay.json`
  - node 47 `"system prompt ref2va"` — 23,788 chars, SHA-256
    `1c4948910385e7f03ce0bc108ea6fd047423af466fbb8acfdc974a03127717e0`;
  - node 226 `"system prompt fl2va/i2v"` — 15,964 chars, SHA-256
    `3e6873729798e75d500c26e4bb17475749a58a91664a80d33d4cef5fde287b54`
    (also the T2VA/I2VA/FL2VA/L2VA guide);
- `ComfyUI-Riverfield-SuperPrompt` v0.4.0 (`__init__.py`) `OUTPUT_FORMAT` SHA-256
  `93e10d6f8ddbea196e6cb257ae80963a2c85c4fdc654903752702494a4e37932` and
  `PRODUCTION_RULES` SHA-256 `0488dd2a14757d8e72261d07e9190bfc2bb147aa99f3bf518937276634bdec5e`;
- exact `RiverfieldEpisodeRequest` / `RiverfieldEpisodeInstructions` system and user prompt
  assembly, using the user's brief (trimmed by the V8 request node) with no augmentation;
- exact `RiverfieldEpisodeJSON` parser (delimited text or strict JSON, optional reasoning prefix,
  outer code fence, unambiguous `[Shot 1]` fallback) and `SimplePromptBatcher` single-clip stitch:
  `prepend + ", " + clip + ", " + append`.

`server/superprompt-guides.ts` holds the exact V8 guide/format/rules bytes and SHA-256 constants.
The `server/superprompt-compiler.ts` implementation performs no semantic processing of the brief or
generated prompt. The only failures are technical: compiler unavailable, model call failure, empty
output, malformed V8 production envelope / transport limit, or internal reference metadata/image
mismatch.

## Guide and mode routing

- **Ref2VA mode** (Ref2VA app, or any app with supplied reference images): guide node 47 +
  `REF2VA: ...` mode text + ordered reference images passed to the generator (`image1..imageN`).
- **FL2VA / I2VA / L2VA / T2VA**: guide node 226 + shared mode text, and **no images** passed to the
  generator. First/last endpoint frames are video conditioning inputs, not SuperPrompt reference
  images.

The single requested clip is compiled with `expected_segments = 1`: `episode_seconds` is capped to
the requested clip duration and `frame_count` is the requested clip frame count, using the V8
`RiverfieldEpisodeInstructions` formula. The actual V8 frame formula for RiverFlash is
`max(5, py_round(seconds*24)) + (5 - (max(5, py_round(seconds*24)) % 17)) % 17` (Python round-half-even).

## Multi-segment SuperPrompt production (native RiverFlash)

With `superprompt: true` on a native RiverFlash H3 app, ONE brief plus the complete segment
configuration is compiled in ONE SuperPrompt execution:

- `h3ProductionPlan` (`server/prompt-compilers.ts`) derives the authoritative plan: integer total
  `episode_seconds` (V8 `int()` semantics), `segment_frames = nativeFramesForSeconds(segment_duration)`
  and `segment_count = max(1, (episode_seconds*24 + segment_frames - 1) // segment_frames)` — the
  exact V8 episode arithmetic. A client-supplied `segment_count` must agree with the derivation.
  Example: 60 s total at 15 s segments → 362-frame clips (15.083 s snapped), 4 segments, final story
  beat at ~14.750 s inside the final clip, 1448 assembled frames (60.333 s).
- `prepareSuperPromptProductionRequest` (`server/superprompt-compiler.ts`) builds the identical V8
  `RiverfieldEpisodeInstructions` system/user prompts, now requesting exactly N ordered `<<<CLIP>>>`
  blocks for the whole episode. The selected guide depends on the conditioning mode (node 47 Ref2VA
  with the ordered reference images, node 226 shared T2VA/FL2VA/I2VA/L2VA with none). Pure T2VA
  stays pure T2VA: no reference images, conditioning frames or visual validators are invented.
- `parseProductionEnvelope` validates the V8 envelope against the planned segment count; every clip
  must start with `[Shot 1]`.
- `stitchSegmentPrompts` applies the exact V8 `SimplePromptBatcher` semantics — the same shared
  `prepend + ", " + clip + ", " + append` wrap around every ordered clip — and adapts each segment
  prompt to an independent native RiverFlash execution instead of flattening the production into
  one inference. Continuity (characters, clothing, voices, environments, props, lighting,
  narrative, dialogue/ambience/music, transitions) is planned by the single compilation; each
  segment remains independently renderable.
- The transport output budget scales with the segment count (`max(8192, segments × 2048)`, V8 max
  32768); the sampling settings themselves never change.

Execution (`startRiverFlashProduction`, `server/server.ts`): the parent job records the compilation
once, then renders the segments sequentially — each segment is an independent child History run with
its own native RiverFlash receipt, duration contract and output — and finally assembles the ordered
clips with the existing Riverfield assembly (`MediaTools.concatMany`, lossless `-c copy` concat with
per-segment planned-frame validation). The assembled film is the parent run's output; segment runs
stay individually inspectable in History and are referenced from the parent receipt. SuperPrompt is
never called per segment, briefs are never split, and a narrative segment is not a camera shot.

## Canonical compiler model and settings

The internal hidden app `superprompt-compiler` submits
`server/superprompt-compiler.workflow.api.json` (raw Qwen3.8 CLIPLoader + `TextGenerateV2`):

- checkpoint: `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`
- `sampling_mode: "on"`, `temperature: 0.7`, `top_k: 64`, `top_p: 0.95`, `min_p: 0.05`,
  `repetition_penalty: 1.05`, `presence_penalty: 0`, `seed: 0`, `thinking: false`,
  `use_default_template: true`, `mtp: "auto"`, `max_length: 8192`

## Compilation lifecycle

The legacy MCP path (no explicit toggle) and the GUI/MCP production toggle share the same backend
execution path and behavioral contract:

1. The MCP server sends the creative brief (exact transport, base64) plus the reference manifest to
   `/api/apps/:id/run` with the trusted internal + MCP markers and `__riverfield_execution_only=1`.
   A GUI production run sends the same declared inputs (`superprompt=true`, `duration`,
   `segment_duration`) through the normal form.
2. The HTTP route validates required fields, file types/limits, unknown fields, bypass protections,
   compiler readiness and RiverFlash executable/model availability before creating a job.
3. The job runs through the existing one-at-a-time `InferenceQueue` in a visible
   `Compiling H3 production brief (SuperPrompt)` stage. The raw Qwen3.8 generator is called once;
   there are no repair/regeneration/retry loops.
4. The raw output is parsed with the technical V8 envelope parser and stitched with
   SimplePromptBatcher behavior (per ordered segment for a production). It is not validated,
   normalized, guarded or rewritten, and the stitched strings are written unchanged to execution
   values.
5. Failure leaves a failed compilation record with the technical error and no video is submitted;
   successful compilation is stored as `entry.compilation` and included in the generation receipt.

## Receipt provenance

Every compiled H3 generation records `entry.compilation` and the receipt includes it:

- original brief and SHA-256;
- raw model output, length and SHA-256;
- compiled prompt and SHA-256 (first stitched clip, kept for compatibility);
- for a production: `compiled_prompts` (every ordered segment prompt), `segments` (per-segment
  prompt SHA-256/chars, requested segment seconds, planned frames/seconds) and
  `envelope.clip_sha256s`;
- envelope prepend/clip/append SHA-256s;
- compiler id/implementation/version, V8 workflow/guide source and node, guide version,
  system prompt/native guide/production rules/output format/contract SHA-256s, mode;
- compiler model id, backend and exact V8 request sampling parameters;
- ordered references with slot, label, asset/production ID, order, SHA-256 and bytes;
- timeline requested seconds/frames/fps/compiled clip duration, `clip_count`/`expected_segments`,
  and for a production the episode seconds, segment durations, final-clip beat timing and assembled
  frames/seconds;
- compile timing total and model call;
- flat aliases (`compiler_version`, `system_prompt_version`, `compiler_model`, `compiler_config`,
  `compile_ms`).

There are no semantic validation or normalization fields.

## Workflow coverage

Compiled H3 workflows: `h3-ref2va-riverflash`, `h3-fl2va-riverflash`,
`h3-dwd-ultraframe`, `h3-dwd-t2v`, `h3-dwd-i2v`, `h3-dwd-flf2v`, and the `h3-dwd-director`
single-clip alias. RelayVSR uses parameter validation only and unrelated model families keep their
declared direct inputs.

`workflows` advertises `prompt_input_role: "creative_brief"` for MCP and
`prompt_contract.manual_input_role: "direct_prompt"` for the manual GUI/API app prompt field. When
the compiler is unavailable, `ready` is false and a compilation request returns
`PROMPT_COMPILER_UNAVAILABLE` before dispatch. The two native RiverFlash apps expose the
`superprompt` toggle: `false`/absent keeps the direct byte-for-byte prompt path (including legacy
MCP single-clip submissions), `true` runs the multi-segment production above. An explicit MCP
`superprompt: false` never compiles; a legacy MCP submission without the field still requires the
compiler.
