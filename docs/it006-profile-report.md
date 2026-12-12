# Test A profiling — one execution, stopped by the guard

Run 2026-12-12 20:03:19 UTC. Authorized scope: **one** profiling execution of the
already validated low-resolution conditioning graph. No DiT, sampler, upscaler or
decode. No retry.

## Outcome

The profiler was armed (`torch.profiler`, CPU + CUDA activities) inside the text
encoder's `encode_from_tokens_scheduled`. It never produced a trace: memory grew
until the resource guard stopped the run.

| | |
|---|---|
| job | `0907d20e-2f6b-459f-8074-f805eef1af71` |
| wall before the stop | 502.1 s (the same encode takes 103 s unprofiled) |
| worker RSS | 5.7 GB → **79.7 GB** |
| RAM free | 108.8 GB → **13.3 GB** (guard threshold 15 GB) |
| GTT | 3.2 GB → 26.9 GB (not the cause) |
| guard action | cancel requested after 3 consecutive samples |
| worker response | no node boundary — the interrupt could not land inside the encode |
| manual stop | `SIGTERM` then `SIGKILL` on the worker at **2.5 GB** RAM free |
| recovery | RAM back to 119.3 GB; queue empty; lease kept, then reconciled |

Evidence: `forensics/it006/te-baseline/runs/20261212-profile-attempt/`
(`run.json`, `samples.csv`, `prompt-id.txt`, `lease-kept.txt`).

## Why it failed

`torch.profiler` with `ProfilerActivity.CPU` records **every dispatched operator**
into an in-process buffer. The encode dispatches hundreds of thousands of them
(64 layers × several linears, 48 delta-net layers × 139 chunks × ~7 ops, plus the
vision tower), so the buffer, not the GPU, was the load: RSS grew by ~74 GB in
eight minutes while GTT stayed flat at 27 GB. The trace export never ran because
the call was interrupted.

This is a measurement-tool failure, not a finding about the model. The guard and the
lease behaved as designed — including the part that matters: the interrupt did not
land, the runner did **not** claim the job stopped (`status: unreconciled`,
`terminalConfirmed: false`), the lease stayed, and the reconciler released it only
after the worker was gone and the queue was verifiably empty.

## Fix applied

The opt-in profiler now traces **kernel activity only** (node repository branch
`riverfield/te-lora-cache`, commit `b454dda`). CPU activity is opt-in behind
`RIVERFIELD_TE_PROFILE_CPU=1` with an explicit warning in the docstring. Kernel
records are what attribution needs and are orders of magnitude smaller.

Two lease defects surfaced and are fixed:

- with the worker **not listening**, the queue and history reads raised, so the gate
  reported `unverified` and the reconciler kept the lease forever: a dead worker can
  never satisfy the condition. Connection refused is now read as "no queue, no
  history" — a worker that is not running cannot be running a job. `prepare` and
  `admission` recover accordingly.
- `ClientConnectorError` was referenced through an unimported module name in the
  gateway; it is imported explicitly now.

Tests: `local/test-diagnostic-lease.py` **13/13**, `local/test-te-token-math.py`
**5/5**. Baseline check green (the branch head is recorded as an allowed revision).

## What the attempt did establish anyway

None of this needed a trace, and it is now exact rather than approximate.

The projection shapes, from the checkpoint header (packed widths doubled for
`asym_w4a8_int8`):

| projection | N | K | calls / encode | TFLOPs at 1 643 tokens |
|---|---:|---:|---:|---:|
| `mlp.gate_proj` | 17 408 | 5 120 | 64 | 18.74 |
| `mlp.up_proj` | 17 408 | 5 120 | 64 | 18.74 |
| `mlp.down_proj` | 5 120 | 17 408 | 64 | 18.74 |
| `linear_attn.in_proj_qkv` | 10 240 | 5 120 | 48 | 8.27 |
| `linear_attn.in_proj_z` | 6 144 | 5 120 | 48 | 4.96 |
| `linear_attn.out_proj` | 5 120 | 6 144 | 48 | 4.96 |
| `self_attn.q_proj` | 12 288 | 5 120 | 16 | 3.31 |
| `self_attn.o_proj` | 5 120 | 6 144 | 16 | 1.65 |
| `self_attn.k_proj`, `v_proj` | 1 024 | 5 120 | 16 each | 0.28 each |
| `linear_attn.in_proj_a`, `_b` | 48 | 5 120 | 48 each | 0.04 each |
| **total** | | | | **80.0** |

**The MLP is 70 % of the arithmetic** (56.2 of 80 TFLOPs), the attention projections
20 %, everything else 10 %. At the measured 102 986 ms that is **0.78 TFLOP/s**.

Dispatch: the fused HIP path is what runs. `comfy_quant` says `asym_w4a8_int8` with
`convrot_groupsize 256`; there are no `weight_correction` tensors and `ops.py` never
sets `correction`, so the dequantise-to-dense branch is unreachable;
`_convrot_supported(..., 256, ..., int8_global_spill=True)` returns True; and
M = 1 643 exceeds the decode-GEMV row limit, so the call lands in
`_w4a8_int8_linear_chunked` → `w4a8_int8_gemm_chunked`. No eager fallback, no
dequantisation of the whole weight.

## What is still unattributed

- the split between the vision tower (27 blocks over 32 460/4 ≈ 8 100 patch tokens
  per image... here 4 × 900 = 3 580 pre-merge tokens) and the LLM;
- the ConvRot activation transform and the activation quantisation pass;
- INT4 unpacking versus the WMMA INT8 GEMM inside the chunked call;
- the 48 gated-delta-net prefills versus the 16 full-attention layers;
- chunk width (`_w4a8_chunk_cols`) and its workspace volume.

Source arithmetic bounds these: the delta-net chunk loops are ~0.3 TFLOPs and ~67 000
dispatches (seconds at most), the vision tower ~3 TFLOPs, so the 80 TFLOPs of
projections have to account for nearly all of it — but *how* the fused kernel spends
its time (unpack, quantise, GEMM, workspace traffic) is exactly what the trace would
have shown and did not.

## Next profiling attempt, bounded

Prepared, not run:

1. kernel-activity-only profiler (`b454dda` default), which records kernel name,
   duration, grid/block and stream per launch, not per operator;
2. a **time-boxed window**: start profiling and stop it after ~10 s from a timer
   thread, so the trace covers ~10 % of the encode (≈ 6 layers) — enough for
   attribution and call-count scaling, bounded in size regardless;
3. expected size: tens of MB, against the ~74 GB of RAM the CPU records took;
4. same lease, guard and reconciler; the graph and references unchanged.

If a time-boxed stop cannot be made reliable, the fallback is the standalone
benchmark below, which never runs the model.

## Prepared benchmark

`local/bench-te-w4a8.py` (plan only, `--execute` refused): the twelve real shapes
above at M = 1 643, comparing

- **A** `comfy_kitchen.w4a8_int8_linear` (the fused path the model uses),
- **B** dequantise int4→int8 then `int8_linear`,
- **C** dequantise to fp16 then `F.linear`,

with one warm-up, five timed repetitions, median/min/max, one synchronise per
repetition, ABBA interleaving, and a preflight that refuses a busy queue or less than
32 GB of free RAM. It prints the plan now: 80.0 TFLOPs for the encode, 0.78 TFLOP/s
measured.

## Stop conditions

The run was stopped by the resource guard at 13.3 GB of free RAM and finished by hand
at 2.5 GB. There was no fatal HIP error, no GPU reset, no OOM kill, and no desktop
loss. Nothing was retried. B, C and C′ were not started; the VLM-budget node, SLA
1.0.1 and CodecOPSD remain uninstalled.
