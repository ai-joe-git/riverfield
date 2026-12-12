# Independent validation plan — gfx1151

Prepared 2026-12-12. **Nothing here has been executed.** Each step needs explicit
authorization, and steps must not be combined: the text-encoder change, the
Sol-Attn dtype change and `token_aug` are three independent variables.

## Rules that apply to every step

- Queue empty before starting; one job at a time on `:8189`.
- Record, per run: history id, wall time, `Prompt executed in`, tqdm sampler lines,
  every `[H3Utils][cond]` / `[diag]` line, peak `mem_alloc`/`mem_reserved`, and the
  `mem.log` series (RAM free, ComfyUI RSS, GTT).
- Watch the desktop: note unresponsiveness with a timestamp. A run that costs the
  session is a failure even if it completes.
- After each run: `journalctl -k` for `ring gfx_0.0.0 timeout`, `MES`, `GPU reset`,
  `svm_range_restore_work`, OOM.
- Interleave ABBA when comparing two variants. Two identical runs on this box have
  differed by 16 %; a single-run delta under ~5 % is noise.
- Do not change the launcher, the kernel, `amdgpu.lockup_timeout` or the registry
  between steps.

## Before step 1 — CodecOPSD is not in this plan

`docs/codecopsd-audit.md` audits it and proposes separate A–D identities. None of
them replaces step 1: the shipped encode node cannot run on our text encoder
(it bypasses the PLATO wrapper and rejects the 64-layer hybrid VLM), and on still
references its VLM path removes only ~6 % of the visual tokens. Do not fold it
into the baseline run.

## Step 1 — original high-resolution text encoder, in isolation

Prepared artefacts: `forensics/it006/te-baseline/` (graph, references, expected
token budget, runbook) and `local/run-te-conditioning.py` (plan-only submitter with
a preflight that refuses a wrong worker environment).

Exact expected token budget, from `local/te-token-math.py`: 8 115 merged visual
tokens, 32 460 pre-merge vision-tower tokens, 8 863 total sequence tokens. A run
whose `resized=` lines differ is not this workload.

The stage lines are enqueue-only under `RIVERFIELD_H3_COND_SYNC=0`; the job wall
time is the completed duration. Attribution needs a separate profiled run (same
graph, `torch.profiler`, one warmup + one recorded iteration) that separates the
48 gated-delta-net prefill layers, the W4A8 projections, the 16 full-attention
layers and the vision tower. Do not tune any of them before that trace exists.


Purpose: measure the workload that the canceled run was executing, without the DiT
or the sampler competing for memory.

- Graph: `CLIPLoader` + `PlatosKeyPatchCLIP` + one `MiniMaxH3ReferenceToVideo`-style
  conditioning call fed the four DWD references at `ref_image_size=max`, no sampler,
  no VAE decode. Either a cut workflow or a small lab graph on the isolated base.
- Enable `RIVERFIELD_H3_COND_SYNC=0` and `RIVERFIELD_SLA_DIAG=0`; we want enqueue-only
  timing, not per-op synchronization.
- Expect the `[cond] stage=text ... encode_ms=` line that never appeared on the
  failed runs. That number is the missing datum.
- Stop conditions: GTT > 70 GB, RAM free < 15 GB, desktop unresponsive for > 30 s,
  any kernel GPU message.
- Output: one encode duration, peak allocation, and whether the desktop survives.

## Step 2 — the same inputs with the LoRA conversion reuse

Same graph, same references, same seed, with `RIVERFIELD_TE_LORA_CACHE=1` (default
once the node is restarted) and then `=0`.

- Run order: cache-off, cache-on, cache-on, cache-off (ABBA).
- Expected: no change in output bytes; a small wall-time change, if any. If the
  difference is under the noise floor, say so and keep the change for the avoided
  allocations, not for speed.
- Also assert the cache stats line (`RIVERFIELD_TE_LORA_STATS=1`): 512 misses on the
  first encode, 512 hits on the second.
- Fails safe if either run faults: revert to `=0` and stop.

## Step 3 — repeated measurement with resource monitoring

The same graph three times, cache state fixed at whatever step 2 selected.

- Purpose: establish the variance and the memory slope of the conditioning stage,
  which is the input to any later claim.
- Record per-run GTT/RSS curves; the successful `5d6b` run climbed from 45 to 58 GB
  GTT across its high-res conditioning, and that slope is the thing to compare.

## Step 4 — native BF16 versus forced FP16 Sol-Attn

Only after steps 1–3 are understood, and only with the 1.0.1 source installed (which
is a package change and a restart of its own).

- Two arms from one install: `RIVERFIELD_SLA_SPARSE_DTYPE=native` and `=fp16`.
- `token_aug` fixed at 0 in both, `tail=True` in both.
- Use a shape that actually crosses `min_seq_len`, e.g. the DWD high-res sampler at
  S≈72 k, and the low-res one at S≈17 k.
- Record: sampler tqdm per-step times, `[diag]` dtype line, peak `mem_alloc`, and the
  output video for a bitwise/near-bitwise comparison (BF16 vs FP16 will not be
  bitwise identical; report max abs difference on the decoded frames, not a verdict).
- Stop on any kernel fault, at once.

## Step 5 — token augmentation, only if justified

`token_aug=0` vs `128` (not 256: the lab measured 128 as the better point). Only
run this if step 4 leaves headroom and if there is a quality question to answer.
It is a quality knob with a measured cost, not a free speedup.

## Step 6 — complete DWD UltraFrame validation

The 4-reference, 209-frame, 640×352 → 1280×704 graph end to end, with whichever
configuration steps 1–5 selected, and with the 17:52 workflow correction
(`dense_backend=comfy_kitchen`, `dense_steps=""`) finally exercised for the first
time.

- Compare against `5d6b` (1255.2 s): wall time, per-stage timings, peak memory.
- Accept only if it completes without a kernel fault and without making the desktop
  unresponsive.

## What each step is allowed to conclude

| Step | May conclude |
|---|---|
| 1 | the true high-res text-conditioning duration and peak memory |
| 2 | whether conversion reuse changes anything measurable |
| 3 | the variance and the memory slope of the stage |
| 4 | whether native BF16 is safe and faster, slower or equal |
| 5 | whether `token_aug` buys quality worth its cost |
| 6 | whether the two-stage DWD workflow is production-safe again |

No step may be skipped to save time, and no two independent variables may share a
run.

---

# Revision 2026-12-12 — conditioning sequence A–D

This supersedes steps 1–6 above for the conditioning work. Each run has its own
identity and none may combine the LoRA cache, native-BF16 SLA, CodecOPSD or any new
precision setting.

| | Workload | Encoder | Node | Expected |
|---|---|---|---|---|
| **A** | low-resolution conditioning only, canvas 640×352 | production TE + PLATO | native `ref_image_size=match` | 895 visual, 1 643 sequence |
| **B** | high-resolution conditioning only, canvas 1280×704 | production TE + PLATO | native `ref_image_size=max` | 8 115 visual, 8 863 sequence, latents 90×90 and 68×120 |
| **C** | high-resolution VAE, bounded VLM | production TE + PLATO | experimental `RiverFieldH3Ref2VAVlmBudget`, VLM 512 / 768 / 1024 | 1 216 / 2 736 / 4 864 visual |
| **C′** | stock cross-check | production TE + PLATO | native node, `match` **at the high stage** | **3 558 visual, 4 306 sequence** (960/1248 px), VAE 60×60 / 78×44 — different experiment |
| **D** | profiling only, B graph | production TE + PLATO | native, profiler attached | per-backend, per-shape attribution |

Details: `docs/vae-vlm-decoupling.md` (A–C) and `docs/qwen-prefill-audit.md` (D).
Reservation, cancellation and evidence: `docs/diagnostic-reservation.md`.

Order: A (harness + cheap baseline) → B (the 722 s datum) → D (explain the rate) →
C only if D does not change the conclusion, and never in the same session as a
precision or package change.
