# W4A8 gate-projection benchmark — corrected, plan only

Prepared 2026-12-12. **Executed** 2026-12-12 under the watchdog; see
`docs/te-w4a8-benchmark-results.md` for the measurements.

## What was wrong and what changed

| Audit finding | Correction |
|---|---|
| `torch.randint(0, 256, dtype=torch.int8)` is out of range | No synthetic weights at all: the benchmark loads the real projection |
| ABBA interleaving documented but not implemented | `abba_schedule()` returns `A B C C' C' C B A` per block, and a test pins the palindrome |
| Peak memory not recorded | `reset_peak_memory_stats()` per M, then `max_memory_allocated` and `max_memory_reserved` in MB |
| Exceptions caught without distinguishing failures | `classify_error()`: HIP/launch/OOM/unknown → **fatal**, stops every remaining case; not-implemented/unsupported/no-backend → that path only |
| No GPU reservation | the process takes the same `diagnostics/lease.json` the gateway honours, and refuses if another live owner holds it |
| Monitoring was preflight-only | a sampler thread checks RAM and GTT every second and aborts after three consecutive breaches; the lease is released in `finally` |
| (new) `ClientConnectorError` / worker-down confusion | not applicable here: the benchmark refuses a busy queue and does not treat a dead worker as pressure |

Also added: a hard `SIGALRM` timeout, `SIGTERM` cleanup, exit codes that separate
fatal (2), pressure (3), timeout (4) and unsupported (5), and a `--check-cpu` mode
that validates the operand contract without touching the GPU.

## Operand contract, validated on CPU

`model.language_model.layers.0.mlp.gate_proj` in
`qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors`, read with selective
tensor access:

```text
.weight            int8                (17408, 2560)   44.56 MB   packed int4, K/2
.weight_s_rel      float8_e4m3fn       (17408, 320)     5.57 MB   per-group 16
.weight_s_channel  float32             (17408,)         0.07 MB   per row
.weight_codebook   float32             (16,)            0.00 MB   16 levels
.comfy_quant       json                {"format":"asym_w4a8_int8","group_size":16,
                                        "convrot_groupsize":256}
```

`AsymW4A8Int8Layout.Params` is built from exactly these tensors
(`scale=s_rel`, `s_channel`, `codebook`, `group_size=16`, `convrot_groupsize=256`,
`orig_shape=(17408, 5120)`), so the benchmark feeds the kernel the same operands the
model does. `--check-cpu` prints and verifies this; it passes today.

## What is measured

One projection, N = 17408, K = 5120, four row counts:

| M | TFLOPs | path the kernel takes | share of one encode's gate work |
|---:|---:|---|---:|
| 1 | 0.0002 | decode GEMV (`m <= 8`) | 0.1 % |
| 128 | 0.023 | chunked GEMM | 7.8 % |
| 512 | 0.091 | chunked GEMM | 31.2 % |
| 1 643 | 0.293 | chunked GEMM | 100 % |

Paths, whose semantics are **not** identical and are therefore compared on numbers
as well as time:

- **A_fused** — `comfy_kitchen.w4a8_int8_linear`: rotate and quantise the activation,
  decode int4 by column chunk into LDS, WMMA INT8.
- **B_eager** — the same call inside `registry.use_backend("eager")`, the fallback the
  registry takes when a constraint fails.
- **C_dense_cached** — dequantise the weight to fp16 once, then `F.linear`; the
  conversion is timed separately.
- **C_dense_percall** — the same conversion repeated per call, so cached and per-call
  weight conversion are distinguishable.

Per path and per M: median/min/max over bounded repetitions, achieved TFLOP/s, peak
allocated and reserved memory, workspace width from `_w4a8_chunk_cols` (chunk columns
and bytes), RAM free and GTT at the time of the case, the selected backend from
`list_backends()`/priority, and a numerical check.

**Equivalence before timing.** For each M the fused output is compared with the fp16
dense reference: cosine and finiteness. If the cosine is below 0.99 or either side is
non-finite, that M's timings are skipped rather than reported. This is a sanity gate,
not a claim that the paths compute the same function — A quantises activations to int8
with ConvRot, C does not.

## Safety

- Independent process (`python3 local/bench-te-w4a8.py --execute`), never inside the
  ComfyUI worker.
- Lease before any GPU work; released in `finally`; refuses a lease held by another
  live owner.
- Refuses a non-empty ComfyUI queue and less than 32 GB of free RAM.
- 1 s RAM/GTT sampling, abort after three consecutive breaches (32 GB / 70 GB).
- Hard timeout (default 900 s) via `SIGALRM`; `SIGTERM` also cleans up.
- A fatal HIP error stops every remaining M and exits 2. Unsupported paths are skipped
  and named.
- No profiler, no operator tracing. If a kernel trace is ever needed it is scoped to a
  single GEMM invocation, and `profiler.stop()` is never called from another thread.

Memory footprint: ~50 MB of weights plus one activation (16.8 MB at M = 1643) and the
kernel's int8 workspace, so it can run beside the resident worker without competing for
the model's 17 GB.

## Command

```bash
python3 local/bench-te-w4a8.py --plan          # done, offline
python3 local/bench-te-w4a8.py --check-cpu     # done, loads one tensor set on the host
python3 local/bench-te-w4a8.py --execute --blocks 2 --reps 5 --timeout 900
```

Not run. `--execute` is not authorised.

## How to read the result

| Observation | Conclusion |
|---|---|
| A ≈ C_dense_cached | the fused kernel is near fp16 dense speed at these shapes; the model-level 0.78 TFLOP/s comes from something else (delta-net, activation quantise, launch overhead) |
| A ≫ C_dense_cached | the fused W4A8 path is *slower* than dense fp16 for large M on gfx1151 — a real finding, and the 80 TFLOPs explain themselves |
| A ≈ B_eager | `hip` is not actually being selected at runtime, whatever the source says |
| A scales badly from M=512 to 1643 | the chunk width / workspace is the lever, and the next experiment is chunk-width and tiling, not a new kernel |
| cosine < 0.99 at any M | the operand contract is wrong (wrong rotation, scale or codebook indexing) — stop and fix the loading before believing any timing |

## Scope

One projection of one layer, one group size, one dtype, synthetic deterministic
activations. It says nothing about the vision tower, the delta-net pres, the full-attn
layers, or end-to-end conditioning time; those stay with the model-level measurements
and, if ever needed, a narrowly scoped kernel trace.
