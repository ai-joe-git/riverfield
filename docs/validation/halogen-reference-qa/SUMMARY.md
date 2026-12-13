# Halogen reference-image QA — focused contract A/B

Date: 2026-12-13. Exact installed `REFERENCE_QA_SYSTEM`, one SHA-256-verified Akari character
sheet, the same candidate description and the same JSON contract. No production write and no
approval.

Reference SHA-256: `4dec3e809e11da8ed34a884065f9b6dd937d5972fb7d1ee6c6635d0dc60a2bde`.

## Measured

| Run | Backend | Request | Output | Contract |
|---|---|---:|---:|---|
| A cold | ComfyUI Qwen3.8 27B | 85,896 ms | 1,093 chars | valid JSON, accept true |
| A warm | ComfyUI Qwen3.8 27B | 85,750 ms | 1,093 chars | valid JSON, accept true |
| B cold | Halogen Qwen4 | 7,873 ms | 1,004 chars | valid JSON, accept true |
| B warm | Halogen Qwen4 | 5,649 ms | 1,004 chars | valid JSON, accept true |

- Halogen load: 11.4 s; model start count: **1**.
- Request speedup: **10.9×** cold, **15.2×** warm.
- Full cold task including load: 19.2 s vs 85.9 s (**4.5×**).
- Both backends returned every mandatory key, `accept:true`, zero defects and a readable
  evidence field. The Halogen output is a fenced JSON object; the QA parser strips the fence.

Raw results: `results.json` (A from the full run, B from the fixed B-only rerun) and
`b-only-results.json`.

## Migration status

The reference-QA adapter is wired behind `RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA=1`. This A/B
authorizes that capability, not the visual/comparison or continuity capabilities.
