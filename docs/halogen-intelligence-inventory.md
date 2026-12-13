# Halogen intelligence inventory

Status: **inventory and migration in progress**. The standalone Prompt Enhancer is the first
implementation under validation. The observer, asset-analysis and senior-continuity call sites
now have a native completion adapter wired behind the same shared client; their GPU validation
is still pending. Nothing in this document authorizes a workflow migration before its own
contract and output checks pass.

## Current implementation status

| Area | Status |
|---|---|
| Persistent runtime (`server/halogen-runtime.ts`) | implemented; exact optimized launch read from BlackRiver; owned container; foreign attach/detect; preflight |
| Shared client (`server/workspace-writer.ts` + `server/local-writer.ts`) | implemented; image-first option, configurable output bound, MTP mapping, prefix-cache policy, receipts |
| Standalone Prompt Enhancer | implemented through the existing `writeWorkspacePrompt` contract; default enabled |
| Director prompt jobs / `/prompts` / `prepare-prompts` | implemented through the same contract; external `workspace_writer` preserved |
| LTX prompt generator / LTX Director | same adapter wired behind `RIVERFIELD_HALOGEN_LTX=1`; revalidated with official Qwen4 HIGH, still 9 sentences against the 4–8 contract, so the flag stays off |
| Observer visual/comparison | native completion adapter wired behind `RIVERFIELD_HALOGEN_OBSERVER_VISUAL=1` and `RIVERFIELD_HALOGEN_OBSERVER_COMPARISON=1`; XHIGH comparison accepted on the real Akari/Daichi pair; ComfyUI retained when native video/audio is requested |
| Locked-block asset analysis | native completion adapter wired behind `RIVERFIELD_HALOGEN_OBSERVER_ASSET=1`; small A/B recorded |
| Reference QA and derivative QA | native completion adapter wired behind `RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA=1`; XHIGH accepts the correct sheet and rejects the wrong-character sheet with grounded defects |
| Senior continuity review | native completion adapter wired behind `RIVERFIELD_HALOGEN_OBSERVER_CONTINUITY=1` |
| Studio writer / production design / screenplay | native adapter wired behind `RIVERFIELD_HALOGEN_STUDIO=1`; open and locked-medium designs now parse under official Qwen4 HIGH/XHIGH, but the flag stays off pending explicit quality approval |
| H3/Director inline enhancers | the standard `prompt_enhancer:true` path now uses the validated native writer and prunes the inline `enh_gen` branch; the graph remains the fallback |
| Image prompt expanders | not migrated; each is embedded in a diffusion workflow with a switch or template that must be pruned/re-bound, and several use model-specific upsamplers. See the technical blockers below. |
| SFX/audio prompt writers | not migrated |
| Context isolation probe (`scripts/verify-halogen-isolation.ts`) | implemented; run pending |
| A/B prompt-enhancer validation (`scripts/validate-halogen-prompt-enhancer.ts`) | implemented; recorded |
| Official Qwen4 revalidation (`scripts/validate-qwen4-quality.ts`, `scripts/validate-qwen4-reference-qa.ts`) | recorded in `docs/validation/qwen4-quality/RESULTS.md` |

## Scope rule

Migrate only autoregressive text or multimodal text generation: nodes that produce a text
string (`TextGenerateV2` / `TextGenerate`) or an equivalent independent completion. Do **not**
migrate:

- Qwen/PLATO diffusion-conditioning encoders;
- `CLIPLoader` → `CLIPTextEncode` conditioning paths;
- VAE, audio VAE, latent upscalers, DWD UltraFrame, SLA or H3 conditioning;
- any node whose consumer needs hidden states, embeddings or specialized tensors rather than text.

## Direct ComfyUI autoregressive workflows

| Workflow | Autoregressive node | Checkpoint / CLIP recipe | Output contract | Migration class |
|---|---|---|---|---|
| `apps/prompt-enhancer` | `gen` (`TextGenerateV2`) | Qwen3.8 27B W4A8, `stable_diffusion` | H3 T2VA/I2VA/FL2VA/L2VA/Ref2VA prompt text | **Phase 1 — implemented, validating** |
| `apps/ltx-prompt-generator` | `gen` | Qwen3.8 27B W4A8 | LTX prompt text | Phase 2 — same writer adapter, different mode prompts |
| `apps/studio-writer` | `gen` | Qwen3.5 9B Uncensored W4A8 | Studio JSON/text (outline, repair, revise, design, QA) | Phase 3 — JSON contract must be validated |
| `apps/h3-studio-director-flash` | `enh_gen` | Qwen3.8 27B W4A8 | Inline H3 prompt | Phase 2 — Director prompt path |
| `apps/pika-studio-director` | `enh_gen` | Qwen3.8 27B W4A8 | Inline prompt | Phase 2 — Director prompt path |
| `apps/ltx-director` | `enh_gen` | Qwen3.8 27B W4A8 | Inline LTX prompt | Phase 2 — Director prompt path |
| `apps/studio-director` | `enh_gen` | Qwen3.8 27B W4A8 | Inline H3 prompt | Phase 2 — Director prompt path |
| `apps/h3-piflow-director` | `enh_gen` | Qwen3.8 27B W4A8 | Inline H3 prompt | Phase 2 — Director prompt path |
| `apps/h3-image` | `23:15` | Qwen3.8 27B W4A8 | Image prompt expansion | Phase 4 — image prompt contract validation |
| `apps/h3-image-edit` | `29` | p-h3 image prompt upsampler, sampling off | Edit instruction / prompt upsample | Phase 4 — specialized checkpoint, high risk |
| `apps/h3-image-edit-minimax` | `34` | Qwen3.8 27B W4A8 | Edit prompt expansion | Phase 4 — preserve source-image order and edit contract |
| `apps/create-image` | `18:11` | Qwen3.5 9B Flux3 prompt upsampler | Flux3 prompt expansion | Phase 4 — model-specific upsampler |
| `apps/qwen-image-2-1` | `459:471` | Qwen3.5 9B Qwen-Image 2.1 prompt upsampler | Qwen-Image prompt expansion | Phase 4 — hardcoded prompt; needs workflow redesign before migration |
| `apps/moss-image` | `18:11` | Qwen3.5 9B GPTQ | Moss image prompt rewrite | Phase 4 — model-specific prompt |
| `apps/moss-turbo` | `18:11` | Qwen3.5 9B GPTQ | Moss image prompt rewrite | Phase 4 |
| `apps/moss-turbo-jib-mix` | `18:11` | Qwen3.5 9B GPTQ | Moss image prompt rewrite | Phase 4 |
| `apps/styles` | `30:16` | Qwen3VL 4B, Krea2 | Style prompt expansion | Phase 4 — style transfer contract |
| `apps/style-reference` | `30:16` | Qwen3VL 4B, Krea2 | Style prompt expansion | Phase 4 — style transfer contract |
| `apps/sfx` | `52:28` | T5Gemma + Qwen3.5 2B | Sound-effect prompt text | Phase 5 — specialized audio prompt; validate before any migration |
| `server/observer-workflow.api.json` (internal) | `gen` | Qwen3.8 27B Heretic W4A8 | Observation JSON | **Phase 2 — highest-value next migration** |

## Server-side call sites

| Call site | Current backend | Contract to preserve | Migration |
|---|---|---|---|
| `server/server.ts` `enhanceDirectorValues` | `Runner.generateText` → prompt-enhancer graph | exact mode system prompt, segment brief, image order, 4096 tokens, sampling | **Phase 1 — implemented via `writeWorkspacePrompt` + local writer** |
| `server/studio-compile.ts` `compileScene` | `Runner.generateText` → prompt-enhancer | exact system/user prompt, references, H3 dialogue | Phase 1 coverage through the same adapter |
| `server/server.ts` `startPromptJob` / `/prompts` | prompt-enhancer graph | browser prompt job, progress, cancellation, values | **Phase 1 — implemented** |
| `server/server.ts` `prepare-prompts` / `prepare_app_run` | external `workspace_writer` | audited preparation, receipts, fingerprints | **Phase 1 — local writer fallback added; external writer preserved** |
| `server/server.ts` direct `prompt-enhancer` app run | prompt-enhancer graph | text history output | **Phase 1 — implemented** |
| `server/observer-inference.ts` `QwenVisualObserver` / `SceneComparator` | `Runner.runTexts` → observer graph | exact observer/comparison system prompts, frame order, JSON validation | Phase 2 — inject local Halogen `complete` |
| `server/locked-block-analysis.ts` `analyzeAsset` | observer `complete` | identity transcriber system prompt, one image, 1200 tokens | Phase 2 — shared local text/vision client |
| `server/server.ts` locked-block analysis routes/jobs | observer graph | progress, cancellation, partial results | Phase 2 |
| `server/continuity-supervisor.ts` senior review | observer graph | batch prompt, frame order, JSON validation, artifacts | Phase 2 |
| `server/server.ts` reference QA (`REFERENCE_QA_SYSTEM`) | observer graph | isolated reference contract, parent/derivative image order, 900 tokens | Phase 3 — independent reviewer context |
| `server/server.ts` production design/QA/repair | `Runner.generateText` → studio-writer | exact `STUDIO_WRITER_SYSTEM`, JSON contract, max tokens | Phase 3 |
| `server/studio.ts` `complete` / `StudioWriter` | studio-writer app or external text task | exact mode prompts, JSON validation, fallbacks | Phase 3 |
| `server/observation.ts` native observer | observer graph or external `workspace` observer | visual/comparison prompts, frames, ASR | Phase 2 |
| `server/studio-shot-vision.ts` | observer/vision app | shot contract visual QA | Phase 2 |
| `server/run-qa.ts` / review paths | observation evidence, not always LLM | deterministic checks must remain | Preserve; migrate only the LLM portion |
| `server/workspace-observer.ts` | external BlackRiver `WorkspaceWriter` | independent chat/ASR context | Already Halogen-compatible; preserve |

## Non-migrated paths

These are conditioning encoders, not autoregressive text generators:

- H3/PLATO/Minimax `CLIPLoader` → `CLIPTextEncode` / conditioning nodes in `h3-*`, `studio-*`,
  `pika-*`, `ltx-*`.
- Qwen3VL / Krea2 / Flux3 / Moss `CLIPLoader` edges that feed image conditioning rather than
  `TextGenerateV2`.
- VAE/audio VAE, latent upscalers, SLA, DWD UltraFrame, `apply-overlay`, `wireH3TextEncoder`,
  `wireHyperFlowAlternative`.

## Qwen4 quality-first inference profile

All native Halogen intelligence tasks now use the official Qwen4 thinking-mode inference
parameters, not the ComfyUI Qwen3.8/Qwen3.5 workflow values:

- `temperature=1.0`, `top_p=0.95`, `top_k=20`, `min_p=0.0`, `presence_penalty=0.0`,
  `repetition_penalty=1.0`.
- `enable_thinking=true`, `preserve_thinking=true`, `reasoning_effort=high`.
- `reasoning_effort=xhigh` for independent reference QA, visual observation, comparison,
  senior continuity and complex Studio review/repair.
- `max_tokens` is a reasoning-plus-answer budget; `max_thinking_tokens` caps reasoning; the
  server reserves its native answer room (15% of `max_tokens`, minimum 1024).
- The ComfyUI `max_length` 3000/4096 is no longer the entire generation budget.
- Only final `message.content` reaches prompt consumers, JSON parsers or renders.

Evidence: `docs/validation/qwen4-quality/RUNTIME.md` and `effective-prompt.json`.

### Audit fixes in the migrated path

- **Latin-script dialogue** is no longer assumed to be English. Script detection resolves
  Japanese, Chinese, Korean, Cyrillic, Arabic, Hebrew, Thai and Devanagari text; a Latin-script
  line leaves the language unresolved and must carry a script-compatible tag that stays
  consistent across the brief's untagged lines. A `[Japanese]` tag on Latin text is rejected.
- **Speaker attribution** only falls back to a name when exactly one assigned character is named
  in the immediate clause. Two names are an ambiguous attribution and are rejected instead of
  guessed; reusing one `Sx` token for two speakers is rejected.
- **GPU telemetry fails closed.** Halogen refuses to start when RAM or GTT telemetry is missing,
  and a parked render requires a *measured* GTT drop (`gttReleaseVerified`) plus a successful
  container listing. `RIVERFIELD_ALLOW_UNVERIFIED_GPU=1` is an explicit opt-out.
- **Container absence is verified**, not inferred from a failed `podman inspect`: `stopOwned`
  and `parkForComfy` require `podman ps -a` to succeed and to omit the container.
- **Final resource handoff** happens immediately before the render submit: the writer phase may
  reload Halogen after the initial park, so `startRun` parks again and waits for verified release
  before `Runner.submit`.
- **Text-phase leases are reentrant in one process**, so a prompt job that holds the phase can
  run a nested observer/reference-QA task without a self-conflict; the outermost release closes
  the gateway lease once.
- **Rejected writer output is preserved** next to the validation result so a contract rejection
  is auditable, not just an error string.

## Rollout flags

| Flag | Default | Meaning |
|---|---|---|
| `RIVERFIELD_HALOGEN` | enabled | Master switch for the managed Halogen writer. Set `0` to keep all text work on ComfyUI. |
| `RIVERFIELD_HALOGEN_LTX` | `0` | Enable the LTX prompt-writer family after its own prompt contract is validated. |
| `RIVERFIELD_HALOGEN_OBSERVER_ASSET` | `0` | Enable native observer identity transcription for Locked Block asset analysis. |
| `RIVERFIELD_HALOGEN_OBSERVER_VISUAL` | `0` | Enable the native visual observation pass. |
| `RIVERFIELD_HALOGEN_OBSERVER_COMPARISON` | `0` | Enable the native candidate-vs-intent comparison pass. |
| `RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA` | `0` | Enable native reference-image QA. |
| `RIVERFIELD_HALOGEN_OBSERVER_CONTINUITY` | `0` | Enable the native senior continuity reviewer. |
| `RIVERFIELD_HALOGEN_STUDIO` | `0` | Enable the Studio writer/design/screenplay family after its quality gate is approved. |
| `RIVERFIELD_HALOGEN_IMAGE` | `0` | Reserved for the H3 image prompt-expansion adapters. |
| `RIVERFIELD_HALOGEN_PROMPT_MAX_CHARS` | `32000` | Per-prompt completeness bound for the prompt-writer family. |
| `RIVERFIELD_HALOGEN_MIN_FREE_GIB` | `48` | Runtime preflight reservation. |
| `RIVERFIELD_HALOGEN_START_TIMEOUT_MS` | `600000` | Maximum cold start wait. |
| `RIVERFIELD_HALOGEN_ALLOW_COEXIST` | `0` | Permit an external Halogen instance to stay resident during a heavy ComfyUI render. Unsafe by default. |
| `RIVERFIELD_ALLOW_UNVERIFIED_GPU` | `0` | Permit a start or park when RAM/GTT telemetry is unavailable. Unsafe; release must still be verified when telemetry returns. |

## Migration order

1. **Prompt Enhancer** — standalone, Director jobs, synchronous `/prompts`, `prepare-prompts`.
2. **Observer family** — asset transcription, reference QA, visual observation, comparison,
   senior continuity. These already share `system_prompt` + `prompt` + `frameN` + JSON.
3. **Studio writer family** — design, screenplay, repair, revise. JSON contracts and fallbacks.
4. **Director/LTX inline enhancers** — same text contract, different mode prompts.
5. **Image prompt expanders** — one workflow at a time; validate that the Qwen4 model reproduces
   the specialized upsampler's conventions before switching.
6. **SFX/audio prompt writers** — last; validate the audio prompt contract independently.

## Context isolation rules

Every request is a fresh two-message completion:

- exactly one system message (the task's specialized prompt);
- exactly one user message (task-specific context, user instruction and ordered media);
- no previous assistant message, reasoning, tool call, production context or confidence claim.

The resident model is shared. Conversation state is not. `prompt_cache_key` is recorded for
audit only; it is **not** treated as an isolation boundary. Prefix reuse is safe only when the
token prefix is identical. Each migrated task category must pass the isolation probe before
cache reuse is enabled; otherwise it uses `prompt_cache_policy: "no_store"`.

## Future Riverfield memory profile

The validated 1M configuration was not changed during this comparison. The engine does support
an independently configured KV pool: `HALOGEN_KV_POOL_POSITIONS` controls the pool, while
`HALOGEN_CTX` controls the advertised/request context and `HALOGEN_KV_SLOTS` controls
concurrency. A smaller pool reduces the ~14.1 GiB KV reservation at 1M and 8-bit KV, but it
constrains the positions available to a request (the engine reserves prompt + max output). A
separate Riverfield profile could therefore use the same checkpoint and vision tower with a
262K or 128K pool for prompt/observer work; it must be measured independently and must not
replace the validated 1M profile for long-context tasks.

## Image and audio blockers

These remain on ComfyUI because substituting the text generator alone would change the
surrounding workflow, not just the backend:

| Workflow | Technical blocker |
|---|---|
| `h3-image` | `TextGenerateV2` feeds `JsonExtractString` → `ComfySwitchNode`; the generator branch stays reachable when the switch is off unless the graph is pruned. A safe pre-expansion adapter must also remove the unused branch. |
| `h3-image-edit` | The expander is a specialized `p-h3-image_prompt_upsampler_w4a8` checkpoint with a 1536-token edit contract and source-image ordering; Qwen4 has not been validated as a substitute for this upsampler. |
| `h3-image-edit-minimax` | JSON expander plus a separate switch control; source images and edit instructions must remain ordered. Needs a dedicated rewire and A/B. |
| `create-image` | The prompt input is a template (`{prompt} {look}`); pre-expansion must resolve the template without appending the look twice. |
| `moss-image`, `moss-turbo`, `moss-turbo-jib-mix` | Prompt-rewrite switch plus model-specific Moss caption conventions; not validated with Qwen4. |
| `styles`, `style-reference` | Qwen3VL 4B Krea2 style upsampler; the target Qwen4 may not preserve the style-transfer conventions. Needs a style-specific A/B. |
| `qwen-image-2-1` | The prompt is hardcoded in the graph rather than an app input; migration requires a workflow redesign. |
| `sfx` | T5Gemma/Qwen3.5 2B audio-prompt writer with a specialized sound-effect contract; not yet validated. |

These are compatible autoregressive nodes in principle, but not safely substitutable without
their own graph rewire, prompt-contract A/B and output-quality gate. They were not migrated in
this pass.

## Receipt requirement

Every migrated task records:

- backend and model id;
- checkpoint/runtime version;
- system prompt SHA-256 and user prompt SHA-256;
- ordered media hashes;
- actual sampling parameters and token cap;
- cache policy and observed cached-token count;
- duration and validation outcome;
- fallback reason, if ComfyUI was used.
