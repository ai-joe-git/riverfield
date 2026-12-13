# Conditioning-first smoke test: 124 frames, one run, completed

2026-12-13. One optimized video, 124 frames, 640×352 → 1280×704, Euler, DWD 2+1 Fast,
seeds 4015/4016, W4A8 prefill, selective donor, VLM short edge 768, reference VAE at max.
SLA settings unchanged. Production restored afterwards.

## Preflight corrections

1. **Prompts**: nodes 13 and 14 now carry the verified W3 prompt (3 222 chars, sha256
   `284d6881bc58ed9c…` on both, identical string).
2. **Nonce**: `RiverFieldRunNonce` removed from the graph; a unique literal
   `rf-smoke-cf-20261213-124-768` is injected per submission, so neither barrier can be
   served from a previous prompt's cache. Both barriers also reject a short or empty nonce.
3. **Sigma schedules**: the analytical fallback does **not** match the model. Measured on CPU
   with the installed `ModelSamplingFlux(shift=12)`: model sigmas `[0.99999976, 0.99999535,
   0.99997127]` versus fallback `[0.99653977, 0.94043463, 0.71980006]`, max |Δ| **0.2802**.
   `flux_time_shift` uses `exp(mu)` while the DWD fallback multiplies by `shift`, so they are
   not interchangeable. **Node 8 therefore keeps the model**, and the guard unloads the DiT
   immediately after the schedules are computed. Sampling mathematics unchanged.
4. **Residency**: the guard now requires a readable allocation below its cap (2 048 MB) and no
   recognised model of any kind; a failed measurement is a failure, not a pass. The release
   does the same at 3 072 MB.
5. **Watchdog**: persists every sample, verifies the exact running prompt id, deletes a pending
   prompt by id instead of interrupting unrelated work, treats missing data as a breach after
   two samples, verifies cancellation reached terminal, leaves the lease alone, and watches the
   journal for ring timeouts, wedges and KFD failures.

## Measured

| | |
|---|---|
| prompt | `45b6235e-9b16-4dfb-9ed6-b8d5d16a257e`, status success |
| total | **341.4 s** |
| guard | allocated **0.0 MB**, resident diffusion/text/VAE = 0 |
| release | allocated **80.0 MB**, resident all zero |
| conditioning low | text encode 28.9 s, peak 19 986 MB |
| conditioning high | text encode 77.6 s at `max` refs, VLM 768 |
| sampler low | 52 336.6 ms |
| latent upscale | 7 538.9 ms |
| sampler high | 121 578.6 ms |
| DWD decode | 66.4 ms (call), audio decode 7 924.0 ms |
| DiT sequence lengths | **44 562** and **11 081**, both `mode=sparse backend=comfy_kitchen.sol_attn` |
| RAM free min | ~47.6 GB (watchdog series) |
| GTT max | ~28.9 GB |
| worker RSS max | ~48.6 GB during sampling |
| kernel journal | **0** ring timeouts, wedges or KFD failures during the run |
| output | `smoke-124.mp4`, 2 473 105 bytes, sha256 `d0698594b353f3eb32173f1563c42b53…` |
| video | 1280×704, 124 frames, 24 fps; audio 32 kHz stereo |

Derived estimate had 39 564 rows; measured 44 562 for the main pass (+12.6 %), so the formula
was wrong and the measurement stands.

## Clip inspection

The contact sheet (`contact-sheet.png`, every 15th frame) shows a stable composition across the
clip: same robot head and arm, fishbowl, frog and greenhouse, consistent lighting and colour,
no drift or melt at this sampling density. Motion is a small hand/frog movement, as prompted.
Audio is present (163 packets, 32 kHz stereo) but was not auditioned frame by frame.

This is **one clip at one seed**. It supports "the optimized policy renders a coherent short
clip on this pipeline", not a general quality-equivalence claim, and it says nothing about the
native-max conditioning arm, which was not rendered.

## Submission caveat, recorded

The graph was first rejected by ComfyUI preflight because the new `vlm_ref_megapixels` input was
required and absent; it was added, the preflight re-ran green, and the prompt was then submitted
**directly to `/prompt`** rather than through `run-te-conditioning.py`. No lease was taken for
this run and the runner's own sample series is therefore absent; the independent watchdog
covered resources and the journal from the first seconds, and the prompt id was captured.

## State

Registry node pack restored, stage-timing edits reverted, worker restarted without any
diagnostic or policy switch, production patches installed and inert, baseline green, no lease,
tunnel answering. Evidence: `forensics/it006/bench/20261213-smoke/` (worker log, watchdog JSONL,
kernel log, run.json, MP4, contact sheet).
