# Halogen observer / Locked Block analysis — controlled A/B

Date: 2026-12-13. Same Halogen Qwen4 runtime, one model start. The task is the observer's
single-image identity transcription used by Locked Block analysis:

- exact `locked-block-analysis.ts` CHARACTER system prompt;
- exact `analysisPrompt("CHARACTER")` user prompt;
- exact Akari character-sheet bytes, then Daichi for the different-image request;
- `temperature 0.1`, `top_p 0.9`, `top_k 64`, `seed 0`, `thinking false`, 1200 output tokens;
- no video, audio, production write or canonical approval.

## Measured

| Run | Backend | Total | Output | Cached prompt tokens | Prompt tokens | Completion | Validity |
|---|---|---:|---:|---:|---:|---:|---|
| Akari cold | ComfyUI Qwen3.8 27B | 65,669 ms | 387 chars | n/a | n/a | n/a | valid paragraph |
| Akari warm | ComfyUI Qwen3.8 27B | 70,646 ms | 387 chars | n/a | n/a | n/a | valid paragraph |
| Akari cold | Halogen Qwen4 | 7,346 ms | 596 chars | 0 | 2,334 | 117 | valid paragraph |
| Akari warm | Halogen Qwen4 | 5,187 ms | 596 chars | 2,334 | 2,334 | 117 | valid paragraph |
| Daichi different image | Halogen Qwen4 | 7,421 ms | 727 chars | 128 | 2,334 | 152 | valid paragraph |

- Halogen load: **14.5 s** in this run (earlier starts of the identical profile measured
  27.7 s and 32.9 s depending on page-cache state).
- Model start count: **1**.
- Akari speedup: **8.9×** cold, **13.6×** warm.
- The warm request reused the complete 2,334-token prompt. The different-image request reused
  only the 128-token system prefix, which is the correct boundary: the image changes after the
  system prompt and no prior image/description enters the new request.
- Output validity: both backends returned one dense factual paragraph, no list/heading, no
  preamble, no subject name, within the 40–1600 character contract. The Halogen outputs are
  longer but complete.
- The normalizer strips a terminal quotation mark from the Daichi paragraph (`"disheveled."`
  becomes `"disheveled.`); the raw model output was a complete quoted phrase. This is an
  existing `normalizeBlockText` behavior, not a backend truncation.

Raw results: `results.json`.

## Migration status

The observer completion adapter is **opt-in** (`RIVERFIELD_HALOGEN_OBSERVER_ASSET=1`) until the
visual/comparison, reference-QA and senior-continuity contracts have their own A/B records.
This asset-analysis run is the first observer-family validation; it does not by itself
authorize the whole family.
