# H3 optimized execution profile — architecture and reproducibility

Validated end-to-end on 2026-12-13 at commit **9c2da46**. Production-integrated for the
Studio/DWD Director Ref2VA path (`h3-dwd-ultraframe`); `RIVERFIELD_H3_PROFILE=standard` restores
the standard graph and disables the TE flags.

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

## 5. Deployment check

`node --env-file=.env --experimental-strip-types scripts/check-h3-production-profile.ts` builds
the exact Studio/DWD Ref2VA child graph, applies the profile, verifies every node/link/cap/VLM
value and writes `docs/validation/h3-optimized/production-integration.json`. It also reads the
gateway worker environment and the installed node pack. It never submits a prompt.

The CPU checks are:

```bash
python3 local/check-h3-profile.py
/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101/bin/python local/test-h3-barrier.py
/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101/bin/python local/test-vlm-budget-mp.py
node --experimental-strip-types --test test/h3-optimized-profile.test.ts
```

**After deploying this commit, restart the backend once** so the managed worker inherits the
exports from `run-backend.sh`, then restart the web server so it loads `server/h3-optimized-profile.ts`.
Until that restart, the submit-time preflight fails closed with
`H3_OPTIMIZED_PROFILE_UNAVAILABLE` and does not queue a prompt.

The CPU check on the integration commit reports `graph.ok=true`, the node pack linked, all seven
backend exports present and `readyAfterBackendRestart=true`; `ready=false` only because the
already-running gateway predates the exports (its worker is parked and will be re-spawned on the
next render, but the gateway itself must be restarted to pass the new environment).

## 6. Reproducibility

The profile records the graph template, its canonical SHA-256, the prompt SHA-256, the reference
SHA-256s, the model files and sizes, the environment, the barrier nonce rule (literal, unique per
submission), and the measured output hash. The graph template is
`forensics/it006/smoke/request-smoke-124-vlm768-cf.json`; regenerating the canonical JSON must
return the recorded hash.

## 7. Reuse in RiverFlash H3

The profile is deliberately split into (a) policy env switches, (b) barrier nodes, (c) a graph
template. A standalone RiverFlash H3 engine can take (a) and (b) unchanged and swap only the
graph template and the model identity block, because none of the three depends on the DWD pack
except through the graph. Keep the rule that the schedule node owns the model and the barrier
evicts it: reproducing the schedules analytically is not safe.

## 8. Production integration (Riverfield server)

`server/h3-optimized-profile.ts` owns the production graph policy and runtime gate. The
Studio/DWD Director path (`startDwdBatch` -> `startRun` -> `Runner.submit`) selects it for
`h3-dwd-ultraframe` Ref2VA renders by default; `RIVERFIELD_H3_PROFILE=standard` opts out.

Before a prompt is queued, `Runner.submit` starts the managed worker (`prepare`), then the server
verifies:

- the worker's `/proc/<pid>/environ` contains `RIVERFIELD_TE_QUANTIZED_MM=1`,
  `RIVERFIELD_TE_W4A8_PREFILL=1`, `RIVERFIELD_TE_SELECTIVE_DONOR=1`;
- `/object_info` exposes `RiverFieldConditioningGuard`, `RiverFieldConditioningRelease` and
  `RiverFieldH3Ref2VAVlmBudget`;
- the submitted graph has the guard, both conditionings, release, VLM 768, native max reference
  VAE, model-connected sigma config and no direct conditioning bypass.

A failure is `H3_OPTIMIZED_PROFILE_UNAVAILABLE`; nothing is submitted.

`run-backend.sh` exports the profile environment and diagnostics by default. The maintained
package `comfy-nodes/riverfield-comfy-nodes` carries the barrier and VLM nodes (1.1.0). This
deployment installs it in development/link mode; `restore-comfy.sh` now requests 1.1.0 from the
registry and still supports `--dev`. Reinstall/restart the backend after changing the pack so the
worker loads the node classes.
