# Halogen independent-context and prefix-cache isolation probe

Date: 2026-12-13. Same resident Halogen Qwen4 model, one start. Every probe is a fresh
two-message completion: one task-specific system prompt and one task-specific user message.
No assistant message, reasoning block, tool call or previous production context is sent.

## Probes

| Probe | Result |
|---|---|
| Writer marker `ORCHID-731` | returned by the writer |
| Independent reviewer after the writer | `REVIEW-READY`, no `ORCHID-731` |
| Production A marker | `ORCHID-731` |
| Production B marker after A | `CRIMSON-284`, no `ORCHID-731` |
| Same system, user `ALPHA-111` | saw only `ALPHA-111` |
| Same system, user `BETA-222` | `BETA-222`, no `ALPHA-111` |
| No-store writer `VIOLET-905` | returned by the writer |
| No-store independent reviewer | `CLEAN-ROOM`, none of the earlier markers |
| Shared `prompt_cache_key` across unrelated roles | no leak; the key is not an isolation boundary |
| Real Studio writer role (`STUDIO_WRITER_SYSTEM.outline`) | writer marker `ORCHID-WRITER` |
| Real reference-QA role (`REFERENCE_QA_SYSTEM`) | valid verdict JSON, no writer marker |
| Real visual-observer role (`VISUAL_OBSERVER_SYSTEM_PROMPT`) | JSON evidence `VISUAL-CLEAN`, no writer or QA marker |
| Real comparison role (`COMPARISON_SYSTEM_PROMPT`) | JSON evidence `COMPARE-CLEAN`, no writer, QA or visual marker |

All twelve probes passed. The resident model started once and stayed loaded.

## Interpretation

- Model residency is shared; task context is not. The same checkpoint can execute hundreds of
  isolated tasks as long as every request is built from its own system prompt, user context and
  media.
- `prompt_cache_key` is recorded for audit; this runtime does not use it as a security or
  isolation boundary. The probe deliberately reuses one key across unrelated roles and found no
  contamination.
- Prefix reuse was separately demonstrated by the prompt-enhancer A/B: warm T2VA reused 3,763
  prompt tokens; warm Ref2VA reused 9,605. The isolation probes are short, so their `cache_n`
  was 0; they test contamination, not cache volume.
- Procedural independence is not statistical independence: two isolated contexts using the same
  checkpoint can still share model biases. The separate reviewer/correction roles remain
  distinct prompts and artifacts, with the existing deterministic checks.

Raw results: `results.json`.
