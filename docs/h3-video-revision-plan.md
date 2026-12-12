# Video plan revision: three corrections, three investigations, one prepared smoke test

2026-12-13. No GPU work in this step. The four-arm render is **not** resumed.

## 1. Two corrections to the record

**The SLA explanation was wrong.** `H3SLAAttentionROCM` patches the MiniMax H3 **DiT**
attention. The 8 852-token sequence is the Qwen/PLATO sequence, which is only the `text`
segment of the packed DiT sequence. A VLM budget below 8192 does not disable SLA, and it
never did.

**Arms A and B are not bitwise identical.** They share the same conditioning *input*, but the
W4A8 matmul policy changes the numbers: cosine 0.9999919, relative L2 4.03e-3, max |Δ| 3.08
against the dense baseline. A vs B isolates the compute policy and is expected to differ
slightly. Bitwise equality was measured only for native-max custom node vs native artifact,
and for the reference latents across max/768/512.

## 2. Kernel evidence from the freeze (recovered)

`journalctl -k` around the freeze, verbatim:

```
23:16:17 amdgpu 0000:c3:00.0: ring gfx_0.0.0 timeout, signaled seq=2662126, emitted seq=2662128
23:16:17 amdgpu 0000:c3:00.0: Dumping IP State / Completed
23:16:17 [drm] AMDGPU device coredump file has been created
23:16:17 amdgpu 0000:c3:00.0:  Process ptyxis pid 348605 thread ptyxis pid 348605
23:16:17 Starting gfx_0.0.0 ring reset / reset succeeded
23:16:17 [drm] device wedged, but recovered through reset
23:18:16 amdgpu: amdgpu_amdkfd_restore_userptr_worker: Failed to resume KFD
23:18:59 VM memory stats for proc ptyxis(348605) ... is non-zero when fini
```

What this proves: a **GPU ring timeout / wedge**, recovered by a ring reset; the desktop
froze because the GPU stopped presenting. What it does **not** prove: an OOM. There is no
`amdgpu: OOM`, no GTT failure, no page-fault line in the window. The 40 GB figure was
correlation, not cause. The devcoredump itself is gone (`/sys/.../devcoredump/data` empty,
no systemd coredump), so the hung shader/command stream cannot be read back.

The blamed process is the terminal, which is the compositor's last submission, not the compute
job — consistent with a whole-ring stall rather than a single-process failure.

## 3. DiT packing, derived from the model source

`comfy/ldm/minimax/model.py`: packed sequence `[text | refs | audio | video]`, latent 16×
spatial, patch `1×2×2`, latent temporal `T = (F-1)//4 + 1`. At 1280×704 that is **880 rows per
latent frame**; the four max-resolution reference latents pack **8 115 rows**; audio at 209
frames is **696 rows**.

| frames | T_lat | video rows | text (max) | **S total** | text (768) | **S total** |
|---:|---:|---:|---:|---:|---:|---:|
| 22 | 6 | 5 280 | 8 852 | 22 943 | 3 473 | 17 564 |
| 39 | 10 | 8 800 | 8 852 | 26 463 | 3 473 | 21 084 |
| 56 | 14 | 12 320 | 8 852 | 29 983 | 3 473 | 24 604 |
| 124 | 31 | 27 280 | 8 852 | **44 943** | 3 473 | **39 564** |
| 209 | 53 | 46 640 | 8 852 | **64 303** | 3 473 | **58 924** |

Every case is far above `min_seq_len=8192`, so SLA is active in all of them, including the
reduced-budget arms. These are derived from the packing code, not measured; the measured value
is the `[H3Utils][diag] S=` line the SLA patch already prints when `RIVERFIELD_SLA_DIAG=1`
(one line per distinct shape, no synchronisation). The archived logs contain only two such
lines (`S=5748` sparse `sol_attn`, `S=56` the token refiner), from an unrelated run: the
historical 56/124/209 runs did not have the diag enabled, so their DiT sequence is **not**
recoverable from logs. It must be measured.

Short-clip anomaly, from the same table: fixed costs (DiT load 20.9 GB, four reference VAE
encodes, three steps on two stages, upscale, DWD window decode, audio decode) dominate at 22–56
frames, because the video segment is only 5–12 k rows of a sequence that is already 17–30 k.
That matches the observation that 2 s costs nearly as much as 5 s. It says nothing about the
freeze.

## 4. Per-reference megapixel budget (implemented, CPU-tested)

`comfy-nodes/riverfield-comfy-nodes/nodes/h3_vlm_budget.py` gains `vlm_ref_megapixels`
(float, 0 = off). Per reference: area capped at the budget, aspect preserved, dimensions
rounded **down** to the canvas multiple (32), never upscaled, and the reference VAE keeps
`ref_image_size` untouched. `vlm_ref_size` still works; the megapixel input takes precedence.

Examples at 0.9 MP: 1440×1440 → 928×928 (0.861 MP), 1920×1088 → 1248×704 (0.879 MP).
`local/test-vlm-budget-mp.py`: 6/6 (cap respected, aspect within 2 %, no upscale, 0 disables,
canvas multiple, two aspects independently).

## 5. Conditioning-first execution (designed, not implemented)

Node 14 depends only on `clip`, `vae`, `audio_vae`, the references and node 8 — not on the
first sampler. Today the graph order is 13 → 18 → 19 → 14 → 22, so the DiT is already resident
when node 14 runs (40.3 GB allocated at its start). The design:

1. order the graph 13 → 14 → *release* → 18 → 19 → 22, so both conditionings complete before
   any DiT sampling;
2. insert one small pass-through node that calls
   `comfy.model_management.unload_all_models()` and `torch.cuda.empty_cache()` after node 14;
3. the samplers then load the DiT on their own, with the text encoder gone.

Expected peak becomes `max(cond ≈ 24 GB, diffusion ≈ 30 GB)` instead of the current 43 GB.
Conditioning values are untouched — same nodes, same inputs, only the order and the explicit
release. The DWD 2+1 pipeline (13, 18, 19, 14, 22, 23, 24) is preserved, including the latent
upscaler.

Not implemented yet: it needs a custom node, a graph reorder and its own review. It is the most
promising of the three because it attacks the memory coexistence the freeze actually happened
in, without touching any policy.

## 6. Prepared smoke test (do not run)

`forensics/it006/smoke/request-smoke-124-vlm768.json`: 124 frames, 640×352 → 1280×704, node 14
as `RiverFieldH3Ref2VAVlmBudget` with `vlm_ref_size=768`, `ref_image_size=max`, the four
W3 references, seeds 4015/4016, euler, 2+1 Fast 3 steps, W4A8 + forced-cast + selective donor
switches. One request, 124 frames, budget 768 — derived DiT sequence ≈ 39 564.

Safety controls to apply when authorized:

- `RIVERFIELD_SLA_DIAG=1` (metadata only, no sync) and stage timing only;
- the runner sampler at 2 s, cancel below 20 GB free RAM or above 55 GB GTT, sustained;
- `journalctl -k` checked after the run for any new `ring gfx` line — a wedge is a stop, not a
  retry;
- background execution with short polls, never a blocking call;
- no automatic retry, no second render without review.

## 7. State

Nothing running, no lease, production worker without diagnostic switches, patches installed and
inert, MCP tunnel answering, IT#006 untouched. The per-reference megapixel budget is committed
in the repository pack, not installed in the registry pack.

## 8. Conditioning-first barrier, implemented

`comfy-nodes/riverfield-comfy-nodes/nodes/h3_barrier.py`, registered in the pack:

| node | role |
|---|---|
| `RiverFieldRunNonce` | one unique nonce per prompt execution, so neither barrier can be served from a previous run's cache |
| `RiverFieldConditioningGuard` | sits between node 8 and nodes 13/14; unloads anything resident, refuses if a diffusion model survives, passes the four dimensions and the length through |
| `RiverFieldConditioningRelease` | consumes both conditionings and the LR latent, unloads every model, empties the allocator cache, refuses if a diffusion model, text encoder or VAE is still resident or if allocated bytes exceed the cap, then returns the same objects |

Dependency wiring in `request-smoke-124-vlm768-cf.json`:

- node 8 (`DWDUltraFrameConfig`) is called **without `model`**, so it resolves the preset and both
  sigma schedules from the analytical flux fallback (`shift_video = 12.0`) instead of
  materialising the DiT — the schedules are not routed through the barrier and are unchanged;
- 13 and 14 take their dimensions and length **only from the guard**, so they cannot run before it;
- 17 and 21 take their conditioning **only from the release**, and 18 takes its latent from the
  release, so no sampler can start before it;
- `sla` and the guiders are therefore reached only after the release.

Residency is verified, not assumed: the guard inspects `comfy.model_management.current_loaded_models`
and classifies each entry as diffusion / text encoder / VAE; the release re-checks after the unload
and raises with the exact list if anything is left or the allocation is above the cap. Both
barriers raise, never warn quietly, so a cancellation or a failed release stops the prompt.

`local/test-h3-barrier.py`: 13/13 — classification, guard refusal with a surviving DiT, unload-first
behaviour, dimension pass-through, nonce enforcement, release refusal on cap and on a resident text
encoder, pass-through identity of conditioning and latent, cache emptying, failure propagation, and
nonce uniqueness. The CPU test cannot load the DiT; the model-based sigma path is verified by the
code reading above and will be checked at run time by the presence of the same sigma tensors in the
sampler's log.

## 9. Corrected smoke request

| field | old | corrected |
|---|---|---|
| preset frames | 56 | **124** |
| `workerEnv` | `{}` | the three TE switches plus conditioning and SLA diagnostics |
| `request_id` | reused from video arm C | `it006-smoke-cf-124-vlm768` |
| node 8 `model` | connected (loads the DiT) | **absent** |
| prompt | — | `promptSha256` recorded, 4 504 chars, 30 nodes |

`forensics/it006/smoke/request-smoke-124-vlm768-cf.json` is the conditioning-first variant;
`request-smoke-124-vlm768.json` is the same request without the barrier, kept for comparison.
No dangling node reference in either.

## 10. Independent watchdog

`local/watch-h3-run.py`, started with `setsid nohup`, independent of the terminal and of the agent:

- samples every 10 s: `MemAvailable`, GTT, worker RSS, ComfyUI queue;
- streams the kernel journal for `ring gfx`, `device wedged` and amdgpu resets **during** the run;
- on a ring event or two consecutive breaches (20 GB free RAM / 55 GB GTT) it posts `/interrupt`
  and exits with a distinct code;
- writes one JSON line per event to its own log; `--once` gives a one-shot state sample.

A GPU ring timeout is a stop, not a retry. The RAM/GTT thresholds are hygiene, not protection
against a wedge — the kernel event is the authority.

## 11. Remaining risk, stated

The freeze was a `ring gfx_0.0.0` timeout with a successful ring reset and no OOM evidence. Nothing
in this plan proves which command hung it. Conditioning-first removes the *coexistence* that the
freeze happened in (DiT + text encoder + four max-resolution references) and the watchdog stops a
repetition early; it does not make a hang impossible.
