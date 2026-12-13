# Halogen Studio writer — focused design-contract A/B

Date: 2026-12-13. Task: the installed `studio-writer` app, `design` mode, exact system prompt,
same commission, 3000-token native output. No production, render or scene was created.

Commission: “A tiny neighbourhood bakery opens at dawn. The baker and a tired cyclist share a
quiet first loaf. Warm, intimate, lightly comic, 60 seconds.”

## Measured

| Run | Backend | Request | Output | JSON contract |
|---|---|---:|---:|---|
| A cold | ComfyUI Qwen3.5 9B | 55,541 ms | 2,654 chars | valid; 2 entities, 1 setting |
| A warm | ComfyUI Qwen3.5 9B | 45,715 ms | 2,654 chars | valid |
| B cold | Halogen Qwen4 | 16,013 ms | 4,615 chars | valid; 2 entities, 1 setting |
| B warm | Halogen Qwen4 | 15,096 ms | 4,414 chars | valid |

- Halogen load: 14.5 s; model start count: **1**.
- Request speedup: 3.5× cold, 3.0× warm. Full warm task including no load: 15.1 s.
- Both backends returned parseable Production Design JSON with the same entity/setting counts.
- The creative direction differs materially: ComfyUI chose warm live-action, Halogen chose a
  gouache/watercolour treatment. The JSON contract is valid, but the design is not
  interchangeable for an already-approved production. This family therefore stays behind
  `RIVERFIELD_HALOGEN_STUDIO=0` until a quality gate or human approval step is added.

Raw results: `results.json`.
