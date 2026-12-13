# H3 optimized execution profile — architecture and reproducibility

Validated end-to-end on 2026-12-13 at commit **9c2da46**. Experimental, opt-in, no app uses it.

## 1. What the profile is

`profiles/h3-optimized.json` freezes the exact successful configuration:

| element | value |
|---|---|
| text-encoder policy | `RIVERFIELD_TE_QUANTIZED_MM=1`, `RIVERFIELD_TE_W4A8_PREFILL=1`, `RIVERFIELD_TE_SELECTIVE_DONOR=1` |
| conditioning | 640×352 → 1280×704, 124 frames, VLM short edge **768**, reference VAE **max** |
| barriers | `RiverFieldConditioningGuard` (2 048 MB cap) → both conditionings → `RiverFieldConditioningRelease` (3 072 MB cap) |
| sigma schedules | `DWDUltraFrameConfig` **with the model connected**; the guard evicts the DiT afterwards |
| sampling | Euler, DWD 2+1 Fast, seeds 4015/4016, SLA unchanged |
| submission | lease required, watchdog required, entry point `local/submit-h3-render.py` |

`local/check-h3-profile.py` re-verifies the profile against the repository and the install:
graph hash recomputed from the template, models present, reference hashes, node set, VLM budget,
reference VAE, identical prompts, node 8 still carrying the model.

## 2. Why each element exists

- **W4A8 prefill** opens the two ComfyUI gates (build-time `full_precision_mm`, run-time
  `comfy_force_cast_weights`); measured 103.5 s → 29.3 s of conditioning at native max.
- **Selective donor extraction** keeps only the five donor states the PLATO key names; bitwise
  identical conditioning on the optimized path.
- **Conditioning-first barriers** remove the DiT + text encoder + reference VAE coexistence that
  the GPU wedge happened in. Measured: 0 MB allocated at the guard, 80 MB at the release,
  against ~43 GB in the same phase before.
- **VLM 768** keeps the vision rows at 0.59 MP per reference; it does **not** disable SLA (the
  DiT sequence is `[text | refs | audio | video]` and stays far above 8 192 — measured 44 562 and
  11 081).
- **Model-derived sigmas**: the analytical fallback is *not* equivalent. Measured on CPU with the
  installed `ModelSamplingFlux(shift=12)`: model `[0.99999976, 0.99999535, 0.99997127]` versus
  fallback `[0.99653977, 0.94043463, 0.71980006]`, max |Δ| 0.2802. Hence node 8 keeps the model
  and the guard unloads it.

## 3. Submission path (fixed)

`local/submit-h3-render.py` is the only sanctioned entry point: it refuses without a live
diagnostic lease held under the same label by a live owner process (`diagnostic-lease.py
acquire` writes that file, the same one the gateway already honours), starts `local/watch-h3-run.py` detached against the
exact prompt id, verifies the terminal state, and only then releases the lease. Direct POSTs to
`/prompt` bypass admission and are forbidden by the profile.

The watchdog persists every sample, verifies the running prompt id before interrupting, deletes a
pending prompt by id, treats missing monitoring data as a breach, verifies the cancellation
reached terminal, watches for `ring gfx` / `device wedged` / KFD failures, and does not claim that
`/interrupt` can recover an already wedged GPU.

## 4. Timing semantics

Node-call durations (`[RiverField][stage] …` and the conditioning `encode_ms`) are asynchronous
GPU enqueue measurements. Only the prompt terminal state and the wall time of the submitting
process are completed-execution evidence. The smoke run: 341.4 s wall, terminal `success`.

## 5. Reproducibility

The profile records the graph template, its canonical SHA-256, the prompt SHA-256, the reference
SHA-256s, the model files and sizes, the environment, the barrier nonce rule (literal, unique per
submission), and the measured output hash. The graph template is
`forensics/it006/smoke/request-smoke-124-vlm768-cf.json`; regenerating the canonical JSON must
return the recorded hash.

## 6. Reuse in RiverFlash H3

The profile is deliberately split into (a) policy env switches, (b) barrier nodes, (c) a graph
template. A standalone RiverFlash H3 engine can take (a) and (b) unchanged and swap only the
graph template and the model identity block, because none of the three depends on the DWD pack
except through the graph. Keep the rule that the schedule node owns the model and the barrier
evicts it: reproducing the schedules analytically is not safe.

## 7. Known gap: the published pack

The maintained package `comfy-nodes/riverfield-comfy-nodes` now carries `h3_barrier.py` and the
megapixel budget (version bumped to 1.1.0), but the **installed registry artifact is still
1.0.0**, which predates both. `restore-comfy.sh` now warns when the installed pack lacks the
barrier nodes. Until 1.1.0 is published, the profile needs `./local/restore-comfy.sh --dev`.
