# Halogen Prompt Enhancer — controlled A/B

Date: 2026-12-13. Backend: Halogen Flash 0.23.1, Qwen4-35B-A3B HT4 Abliterated MTP 1207 IQ4_NL,
native 1M profile, embedded MTP, prompt cache mode 2, 8-bit (int8) KV, 1 slot. Halogen reports
`prompt_cache.bitwise_identical_to_cold: false` for mode 2; the warm output is a valid reuse of
the matching prefix, not a byte-identical replay of the cold run.

Fixtures:

- T2VA: one identical text brief, no image.
- Ref2VA: one identical brief with two SHA-256-verified Suite 404 character sheets.
- Exact system prompts from `apps/prompt-enhancer/app.json`:
  - T2VA system SHA-256 `3e687372…87b54`
  - Ref2VA system SHA-256 `b638e0f…156408`
- References:
  - Akari `4dec3e80…2bde`
  - Daichi `6534135b…f5ac`

## Measured

| Run | Backend | Total | TTFT | Prompt tokens | Completion | Cached | Prefill tok/s | Decode tok/s | Valid |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| t2va cold | ComfyUI Qwen3.8 27B | 65,750 ms | n/a | n/a | n/a | n/a | n/a | n/a | yes |
| t2va warm | ComfyUI Qwen3.8 27B | 65,604 ms | n/a | n/a | n/a | n/a | n/a | n/a | yes |
| ref2va cold | ComfyUI Qwen3.8 27B | 311,271 ms | n/a | n/a | n/a | n/a | n/a | n/a | yes |
| ref2va warm | ComfyUI Qwen3.8 27B | 256,150 ms | n/a | n/a | n/a | n/a | n/a | n/a | yes |
| t2va cold | Halogen Qwen4 | 6,080 ms | 1,886 ms | 3,763 | 347 | 0 | 2,030.8 | 82.8 | yes |
| t2va warm | Halogen Qwen4 | 5,133 ms | 10 ms | 3,763 | 373 | 3,763 | n/a (cache) | 72.8 | yes |
| t2va different prompt | Halogen Qwen4 | 7,751 ms | 126 ms | 3,782 | 609 | 3,712 | 615.1 | 79.9 | yes* |
| ref2va first multimodal | Halogen Qwen4 | 14,476 ms | 6,884 ms | 9,605 | 711 | 0 | 2,266.3 | 93.7 | yes |
| ref2va warm | Halogen Qwen4 | 7,900 ms | 347 ms | 9,605 | 711 | 9,605 | n/a (cache) | 94.1 | yes |
| ref2va different prompt | Halogen Qwen4 | 13,678 ms | 4,452 ms | 9,624 | 752 | 5,376 | 2,190.8 | 81.5 | yes |

Model start count: **1** for the whole Halogen sequence. The model was not restarted between
roles, fixtures or the different-prompt request.

Speedups over the installed ComfyUI path:

- T2VA cold: **10.8×**; warm: **12.8×**.
- Ref2VA cold: **21.5×**; warm: **32.4×**.
- Halogen load: **32.9 s** (container start + target model ready). First T2VA request after
  load: 6.1 s. The startup log for this exact configuration reports 20.5 s model-ready,
  37.2 GiB resident (18.0 GiB locked weights, 14.1 GiB KV pool, 5.2 GiB working), and the
  10.7 GiB N-gram table read from disk rather than held in RAM.
- Host pressure stayed `ok`: 111 GiB available before, 109 GiB after; GTT returned to
  ~1.3 GiB after the owned container stopped.

## Output review

- Both T2VA outputs contain `integrated_multimodal_description`, `overall_soundscape` and
  `non_diegetic_music`; neither has a preamble or fence except the different-prompt run.
- The Halogen T2VA different-prompt run wrapped the prompt in a complete ` ```text ` fence.
  Riverfield's production adapter (`writeWorkspacePrompt` → `normalizeWorkspaceText`) strips a
  complete fence, so the downstream prompt is valid; the raw model output is recorded here as
  an instruction-adherence finding.
- Both Ref2VA outputs contain all six sections and describe the same references consistently.
- The Halogen Ref2VA different-prompt run emitted `[Japanese]` for an English line. The
  ComfyUI path emitted `[English]`. This is a target-model/template adherence difference, not a
  request-construction difference; it must be included in the migration acceptance criteria for
  dialogue-preserving tasks.
- The Halogen chat template adds its native `Reasoning effort is set to off.` system line and
  empty think block. The authored system and user prompts are unchanged; the wrapper differs
  from the ComfyUI Qwen3.8 template. No native template patch was applied.

## Strict dialogue and section audit

The recorded outputs were re-audited with the production dialogue contract
(`server/dialogue-contract.ts`), not merely for section presence:

- `A-t2va-*`, `A-ref2va-*`, `B-t2va-cold/warm`: accepted.
- `B-t2va-warm-different-prompt`: rejected because the raw output was wrapped in a complete
  ` ```text ` fence. The production `normalizeWorkspaceText` strips that fence; the raw model
  output is still an instruction-adherence defect.
- `B-ref2va-warm`: rejected — only one of the two required lines is present, the line is tagged
  `[Japanese]` for English text, and Daichi’s line is missing.
- `B-ref2va-warm-different-prompt`: rejected — Akari’s line is rewritten (`Yakushita ne.`),
  tagged `[Japanese]`, and Daichi’s line is missing.

The production writer now throws `InputError` for every such violation before any render.
See `dialogue-and-section-audit.json`.

## Raw files

- `A-*.txt`, `B-*.txt`: exact outputs.
- `results.json`: all timings, usage, cache counters and validity checks.
- `health.json`: final `/health` snapshot.
- `cache.json`: final `/cache` counters.
