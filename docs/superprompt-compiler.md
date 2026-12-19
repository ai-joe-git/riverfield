# Mandatory V8 SuperPrompt flow for H3 video workflows

Riverfield runs the exact installed V8 SuperPrompt production flow for **MCP/execution-only** H3
video submissions. External agents submit a plain creative brief (and ordered reference images when
relevant); Riverfield invokes the raw local Qwen3.8-27B text generator with V8 settings, parses the
V8 production envelope, stitches it with SimplePromptBatcher behavior and passes the generated
prompt through unchanged.

Manual GUI / direct API submissions (`POST /api/apps/:id/run` without the trusted MCP marker) do
**not** invoke the SuperPrompt compiler. Their typed `prompt` is submitted byte-for-byte to the
selected backend. For RiverFlash native apps there is no prompt guard or rewriting on this path.
The app prompt field is therefore a direct generated H3 prompt; MCP `prompt` / `creative_brief.brief`
is a creative brief.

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

## Canonical compiler model and settings

The internal hidden app `superprompt-compiler` submits
`server/superprompt-compiler.workflow.api.json` (raw Qwen3.8 CLIPLoader + `TextGenerateV2`):

- checkpoint: `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`
- `sampling_mode: "on"`, `temperature: 0.7`, `top_k: 64`, `top_p: 0.95`, `min_p: 0.05`,
  `repetition_penalty: 1.05`, `presence_penalty: 0`, `seed: 0`, `thinking: false`,
  `use_default_template: true`, `mtp: "auto"`, `max_length: 8192`

## Compilation lifecycle (MCP only)

1. The MCP server sends the creative brief (exact transport, base64) plus the reference manifest to
   `/api/apps/:id/run` with the trusted internal + MCP markers and `__riverfield_execution_only=1`.
2. The HTTP route validates required fields, file types/limits, unknown fields, bypass protections,
   compiler readiness and RiverFlash executable/model availability before creating a job.
3. The job runs through the existing one-at-a-time `InferenceQueue` in a visible
   `Compiling H3 conditioning prompt (SuperPrompt)` stage. The raw Qwen3.8 generator is called once;
   there are no repair/regeneration/retry loops.
4. The raw output is parsed with the technical V8 envelope parser and stitched with
   SimplePromptBatcher behavior. It is not validated, normalized, guarded or rewritten, and the
   stitched string is written unchanged to execution values.
5. Failure leaves a failed compilation record with the technical error and no video is submitted;
   successful compilation is stored as `entry.compilation` and included in the generation receipt.

## Receipt provenance

Every compiled H3 generation records `entry.compilation` and the receipt includes it:

- original brief and SHA-256;
- raw model output, length and SHA-256;
- compiled prompt and SHA-256;
- envelope prepend/clip/append SHA-256s;
- compiler id/implementation/version, V8 workflow/guide source and node, guide version,
  system prompt/native guide/production rules/output format/contract SHA-256s, mode;
- compiler model id, backend and exact V8 request sampling parameters;
- ordered references with slot, label, asset/production ID, order, SHA-256 and bytes;
- timeline requested seconds/frames/fps/compiled clip duration and `expected_segments: 1`;
- compile timing total and model call;
- flat aliases (`compiler_version`, `system_prompt_version`, `compiler_model`, `compiler_config`,
  `compile_ms`).

There are no semantic validation or normalization fields.

## Workflow coverage

MCP H3 workflows compiled: `h3-ref2va-riverflash`, `h3-fl2va-riverflash`,
`h3-dwd-ultraframe`, `h3-dwd-t2v`, `h3-dwd-i2v`, `h3-dwd-flf2v`, and the `h3-dwd-director`
single-clip alias. RelayVSR uses parameter validation only and unrelated model families keep their
declared direct inputs.

`workflows` advertises `prompt_input_role: "creative_brief"` for MCP and
`prompt_contract.manual_input_role: "direct_prompt"` for the manual GUI/API app prompt field. When
the compiler is unavailable, `ready` is false and MCP `run_workflow` returns
`PROMPT_COMPILER_UNAVAILABLE` before dispatch; the GUI route does not invoke the compiler.
