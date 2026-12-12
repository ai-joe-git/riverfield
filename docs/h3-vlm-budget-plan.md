# H3 VLM-budget conditioning: three prepared configurations

Prepared 2026-12-12, then executed: see `docs/vlm-budget-results.md` for the three measured configurations.

## 1. What varies and what does not

`RiverFieldH3Ref2VAVlmBudget` (`comfy-nodes/riverfield-comfy-nodes/nodes/h3_vlm_budget.py`)
splits the two consumers of a reference image: the reference VAE keeps `ref_image_size`
(`match`/`max`, the native rule), while the text encoder's vision rows are resized to
`vlm_ref_size` (short edge). The node reuses the native node's resize helper, latents and
`minimax_refs` packing, so only the vision rows change.

| configuration | request file | `ref_image_size` | `vlm_ref_size` |
|---|---|---|---|
| native max (control) | `forensics/it006/vlm-budget/request-vlm-native-max.json` | `max` | `same` |
| VLM short edge 768 | `request-vlm-768.json` | `max` | `768` |
| VLM short edge 512 | `request-vlm-512.json` | `max` | `512` |

Shared and fixed in all three: the original W3 prompt, the same four references with their
recorded SHA-256, 1280 × 704, 209 frames, the W4A8 checkpoint, the existing PLATO key, TE LoRA
cache off, no VLM token budget knob other than `vlm_ref_size`, no DiT, no sampler, no upscaler,
no decode. The three files are copies of the validated high-resolution request with node 14
retargeted to the VLM-budget node, so the graph topology is otherwise identical (`preview`
still terminates `["14", 0]`).

## 2. Checks prepared

Static, already runnable now: `local/check-vlm-budget-requests.py` (10 checks per file, all
green) — node identity, `ref_image_size=max`, the `vlm_ref_size` value, dimensions, four
wired references, preview wiring, absence of DiT/sampler/decode nodes, the three hashed
references, and the recorded latent policy.

Runtime, to be produced by the authorized run (with the validated W4A8 + selective-donor env
and the existing `RIVERFIELD_H3_CONDITION_DIAG=1` lines):

| check | how |
|---|---|
| reference latent equality | measured for 768 vs 512: byte-identical sha256 on all four latents. Not captured for native max (probe added after that run) — see the results document. |
| reference ordering | the four `stage=image` lines must carry `index=1..4` in the same order as the request graph |
| actual visual token count | `minimax_token_tags == 0` count in the conditioning metadata |
| language-model sequence length | the timing `dims.h_raw` / the conditioning shape |
| vision tower timing | the `vision` call list in `[RiverField][cond-timing]` |
| language-model timing | `layers.layerEventSumMs` and the per-layer map |
| final modality tags | tag tensor equality against the native-max run's text region |
| numerical validity | finite, shape, token-0 sink, `attention_mask` |
| memory | peak allocated/reserved, RAM free minimum, GTT maximum, worker RSS |

## 3. What must not be asserted

The three configurations intentionally change the conditioning representation: the text
encoder sees a different reference resolution than the VAE. Conditioning tensors across
different `vlm_ref_size` values are therefore **not** required to be equal, and no cosine
threshold should be applied between them. Only the latents and the metadata contract are
comparable.

## 4. Order of work when authorized

1. native max (control) — it should reproduce the validated high-resolution conditioning;
2. 768;
3. 512.

One request each, sequential, with the diagnostic lease and the resource guard from
`local/run-te-conditioning.py`. Stop on any pressure cancel and keep the partial evidence.
