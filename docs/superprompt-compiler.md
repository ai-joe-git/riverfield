# Mandatory SuperPrompt compiler for H3 video workflows

Riverfield now enforces the validated SuperPrompt production contract for every H3 video workflow
exposed through the MCP server. External agents submit a **plain creative brief**; Riverfield compiles
it into the H3 conditioning prompt using the canonical local Qwen3.8-27B writer, validates the
result, records complete provenance, and only then submits video inference.

## Why this exists

The failed `the-last-train-home` film exposed an architectural failure: the external agent had to
write raw H3 conditioning syntax and produced non-native XML (`<subject_definitions>`), prose speech
(`says in English, "..."`) instead of `<d>[Language] ...</d>`, no `(Sx)` speaker anchors, no
`[Shot N] time` syntax, and voice directions inside `overall_soundscape`. All five source clips and
the assembled film were unintelligible on Whisper ASR. The fix is to make the validated native
writer a mandatory server-side step rather than an optional prompt tip.

## Source of truth

The compiler ports the complete validated SuperPrompt V7 behavior:

- `ComfyUI-Riverfield-SuperPrompt` v0.4.0 / Control Center V7 at commit
  `9c8b33a03d62db9f28bcc6e4dc4107d60715a4e4`;
- exact installed H3 Ref2VA guide: 23,788 characters, SHA-256
  `1c4948910385e7f03ce0bc108ea6fd047423af466fbb8acfdc974a03127717e0`;
- exact shared T2VA/I2VA/FL2VA/L2VA guide: 15,964 characters, SHA-256
  `3e6873729798e75d500c26e4bb17475749a58a91664a80d33d4cef5fde287b54`;
- exact production rules and output envelope from `__init__.py`;
- exact `prepare` system/user assembly and `RiverfieldEpisodeJSON` parser/stitching
  (`prepend + ", " + clip + ", " + append`), including JSON envelopes, code fences, a leading
  think block and unambiguous `[Shot 1]` fallback;
- the production contract checks in `server/superprompt-compiler.ts`.

`server/superprompt-guides.ts` is generated from the installed sources and checks the guide and
rules hashes in tests.

## Canonical compiler model and sampling

The compiler calls the installed Riverfield prompt-enhancer graph internally through the shared
gateway with the canonical checkpoint, never substituting Halogen/Qwen4 or another model:

- checkpoint: `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`
- sampling: `temperature=0.7`, `top_k=64`, `top_p=0.95`, `min_p=0.05`,
  `repetition_penalty=1.05`, `presence_penalty=0`, `seed=0`, `thinking=false`,
  `use_default_template=true`, `max_length=8192`
- internal workflow: `server/superprompt-compiler.workflow.api.json`
- internal app: `superprompt-compiler` (hidden; never listed by MCP `workflows`).

## Creative brief contract

`run_workflow` on an H3 video workflow accepts `prompt` or `creative_brief`:

```jsonc
{
  "workflow_id": "h3-ref2va-riverflash",
  "creative_brief": {
    "brief": "Plain story beat, characters, references, action, camera intent and style.",
    "dialogue": [
      { "speaker": "Elias", "text": "I thought I'd never come back.", "language": "English" }
    ],
    "style": "hand-painted 2D animated short",
    "continuity": "same coat and suitcase"
  },
  "reference_assets": [
    { "asset_id": "elias-reference", "production_id": "the-last-train-home" },
    { "asset_id": "station-reference", "production_id": "the-last-train-home" }
  ],
  "workflow_parameters": { "seed": 424242, "duration": 3, "megapixels": 0.415 }
}
```

Backward compatibility: an existing plain-text `prompt` is accepted as the creative brief and is
compiled. Raw H3 conditioning is rejected before any job is created, including:

- `subject_definitions:`, XML-style H3 section tags, `retention_analysis:`,
  `overall_soundscape:`, `non_diegetic_music:`, `integrated_multimodal_description:`;
- `<d>` dialogue markup, `<Subject N>` / `<Picture N>` / `<Video N>` / `<Audio N>` labels,
  `[Shot N]` timelines and `<<<PREPEND>>>` / `<<<PROMPTS>>>` / `<<<CLIP>>>` / `<<<APPEND>>>` envelopes;
- base64-encoded or data-URL payloads that decode to H3 conditioning syntax;
- bypass fields in `workflow_parameters`, `prompt`, `creative_brief` or top-level input:
  `prompt_enhancer`, `prompt_mode`, `writer_backend`, `system_prompt`, `enhancer_model`,
  `compiled_prompt`, `native_prompt`, `h3_prompt`, `prompt_b64`, `prompt_base64`, encoded payloads,
  `segment_prompts`, `segment_windows`, `advanced_timeline_json`, any `__*` internal key and presets
  on H3 runs.

`workflows` advertises `prompt_input_role: "creative_brief"`, `prompt_contract`, `compiler_readiness`,
`compiler_id`, `compiler_version` and `compiler_model`. When the compiler is unavailable, `ready` is
false and `run_workflow` returns `PROMPT_COMPILER_UNAVAILABLE` before dispatch.

## Transport security

MCP-to-server internal transport fields (`__riverfield_execution_only`,
`__riverfield_prompt_b64`, `__riverfield_creative_brief`, `__riverfield_reference_manifest`,
`__riverfield_audio_duration_policy`) require the shared internal secret header
`x-riverfield-internal` plus `x-riverfield-mcp: 1`. The web server rejects any internal field from
an untrusted caller. The secret comes from `RIVERFIELD_INTERNAL_SECRET`, falling back to
`RIVERFIELD_TOKEN`; production runs both processes with the same token. The public MCP media proxy
does not expose logs, admin endpoints, filesystem paths or arbitrary API routes.

## Compilation lifecycle

1. The HTTP route validates the brief, dialogue/reference metadata, forbidden bypass fields, compiler
   readiness and reference bytes (including manifest hash checks) before creating a job.
2. The job is queued through the existing `InferenceQueue` with a visible
   `Compiling H3 conditioning prompt (SuperPrompt)` stage. The local Qwen3.8 compiler runs once in
   that queue slot before any video/RelayVSR inference.
3. The raw output is parsed, stitched exactly like V7, validated for required native sections,
   picture bounds, exact dialogue preservation and speaker/subject attribution, checked for invented
   dialogue when the brief specifies none, and passed through the existing H3 invariants guard.
4. If the compiler omitted an unambiguous authoritative speaker anchor, the compiler restores
   `<Subject N> (Sx) says:` immediately before the exact `<d>` line from the authored metadata;
   changed text, wrong IDs, extra lines or dropped lines still fail validation.
5. On any failure the job fails before inference with `PROMPT_COMPILER_FAILED`,
   `PROMPT_COMPILER_INVALID`, `COMPILER_INVENTED_DIALOGUE` or `CREATIVE_BRIEF_REQUIRED`, with issues
   and details on the History job.
6. The compiled prompt is written to the execution values; the original brief is not lost because it
   is preserved in `entry.compilation`.

## Receipt provenance

Every compiled H3 generation records `entry.compilation` and the generation receipt includes it:

- original brief and SHA-256; augmented brief (references, style, continuity, exact dialogue block)
  and SHA-256;
- compiled prompt and SHA-256; raw model output and SHA-256/chars; envelope part SHA-256s;
- compiler id/implementation/version, source repo/version/workflow/commit, guide version,
  native guide/system prompt/production rules/output format/contract SHA-256s, mode;
- compiler model id, backend and exact request sampling parameters;
- ordered references with slot, label, asset/production ID, order, SHA-256 and bytes;
- timeline requested seconds/frames/fps/compiled clip duration;
- compile timing total and model call;
- normalization changes (H3 guard and dialogue attribution) and validation result;
- flat aliases (`compiler_version`, `system_prompt_version`, `compiler_model`, `compiler_config`,
  `compile_ms`) for inspectors and older consumers.

The `job` MCP tool returns `compilation`, `duration_contract`, `receipt`, outputs and errors. The
RiverFlash Console displays all of these fields.

## Workflow coverage

H3 video workflows exposed by MCP are compiled: `h3-ref2va-riverflash`, `h3-dwd-ultraframe`,
`h3-dwd-t2v`, `h3-dwd-i2v`, `h3-dwd-flf2v`, and `h3-dwd-director`. For MCP, the multi-window
`h3-dwd-director` id is a transparent single-clip alias to `h3-dwd-ultraframe` (when references are
supplied) or `h3-dwd-t2v` (text-only) so compilation still runs once through the single-window
contract. Hidden ComfyUI H3 legacy apps are not exposed by MCP (`/api/apps` and MCP `workflows` hide
them); if invoked internally they use the same compiler when marked as MCP. RelayVSR uses parameter
validation only and is never given H3 prompts; unrelated model families keep their declared direct
inputs, and the registry is structured for future model-specific compilers.

## Diagnostic apps

`prompt-enhancer`, `ltx-prompt-generator` and `studio-writer` remain local developer diagnostics
and are filtered out of MCP workflow discovery.
