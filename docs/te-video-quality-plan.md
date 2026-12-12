# Short H3 Ref2VA comparison: original vs optimized vs VLM budgets

Prepared 2026-12-12. **Not executed.** This is the design for a small, controlled
video-quality comparison; no clip has been rendered.

## 1. Arms

| arm | text-encoder policy | conditioning |
|---|---|---|
| A | original (both gates closed) | native, `ref_image_size=max`, `vlm_ref_size=same` |
| B | `RIVERFIELD_TE_QUANTIZED_MM=1` + `RIVERFIELD_TE_W4A8_PREFILL=1` + `RIVERFIELD_TE_SELECTIVE_DONOR=1` | native, `ref_image_size=max`, `vlm_ref_size=same` |
| C | same as B | `ref_image_size=max`, `vlm_ref_size=768` |
| D | same as B | `ref_image_size=max`, `vlm_ref_size=512` |

A is the reference for both speed and quality. B differs from A only in the two compute
gates (conditioning distance already measured: cosine 0.9999919 at low resolution, no
high-resolution baseline tensor exists). C and D change the conditioning by construction.

## 2. Fixed inputs

- App: the existing `h3-dwd-ultraframe` DWD UltraFrame pipeline, node 14 replaced by
  `RiverFieldH3Ref2VAVlmBudget` only for arms C and D.
- The original W3 prompt; the same four references with their recorded SHA-256.
- Canvas 1280 × 704. Length: the shortest representative clip the pipeline supports — the
  H3 frame step is 17, so 39 frames is the shortest clip with more than one latent block;
  confirm against the app's own default at authorization and record the value used.
- One fixed seed for all arms, one sampler configuration taken verbatim from the app and
  recorded, no upscaler, no re-encode.
- Reference latents preserved at native `ref_image_size=max` in every arm.
- Audio: the reference audio path unchanged, so audio integrity can be compared.

## 3. Metrics

Identity fidelity (does the subject match the references), object detail, spatial
consistency, motion, temporal stability, audio integrity. Each is a comparative judgement
between arms at identical settings, not an absolute score; the same prompt, seed and
references make A–B a controlled test of the compute policy and B–C–D a controlled test of
the vision budget.

## 4. Cost and safety

Four short generations at 1280 × 704, 39 frames, sequential. Each runs with the diagnostic
lease, the resource sampler and the stall watchdog already used for conditioning, plus the
standard orphan reconciliation. Stop on pressure or a fatal HIP error; keep partial output.
DiT loading and sampling are exactly what this comparison needs, and nothing else.

## 5. Boundaries

- **Not IT#006.** A fresh, minimal comparison; no resumption, no reuse of its state.
- No quality claim before the clips exist.
- If A and B are indistinguishable and C/D are acceptable, the policy can be proposed for
  adoption; if C or D degrade identity or motion, the vision budget stays experimental.

## 6. What is ready today

The three conditioning configurations of `docs/h3-vlm-budget-plan.md`, the consolidated
patches (`patches/production/`), and the measured conditioning evidence. The generation
requests themselves are deliberately not prepared as runnable files until this plan is
authorized, because they depend on the app's frame-count and sampler defaults.
