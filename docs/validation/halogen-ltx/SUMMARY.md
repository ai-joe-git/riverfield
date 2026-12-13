# Halogen LTX prompt writer — focused contract A/B

Date: 2026-12-13. Exact installed `ltx-prompt-generator` `t2v` system prompt, same lighthouse
brief, same native sampling. No video render.

## Measured

| Run | Backend | Request | Output | Contract |
|---|---|---:|---:|---|
| A cold | ComfyUI Qwen3.8 27B | 46,326 ms | 1,131 chars, 7 sentences | accepted |
| A warm | ComfyUI Qwen3.8 27B | 61,224 ms | 1,131 chars, 7 sentences | accepted |
| B cold | Halogen Qwen4 | 5,447 ms | 1,830 chars, 9 sentences | **rejected: 9 sentences** |
| B warm | Halogen Qwen4 | 4,185 ms | 1,830 chars, 9 sentences | **rejected: 9 sentences** |

- Halogen load: 18.6 s; model start count: **1**.
- Request speedup: 8.5× cold, 14.6× warm.
- The target model produced a valid single paragraph, but it exceeded the LTX `t2v` contract of
  4–8 sentences. The production adapter now calls `ltxPromptProblems()` and rejects this output
  before the LTX render. `RIVERFIELD_HALOGEN_LTX` therefore remains `0` until a bounded
  correction or a stronger prompt/decoding setting passes the contract.

Raw results: `results.json`.
