# W4A8 gate projection — measured on the real weight

Run 2026-12-12, authorized single execution. One projection
(`model.language_model.layers.0.mlp.gate_proj`, N=17408, K=5120), real packed int4
weight, fp8 group scales, fp32 channel scales, fp16 codebook, convrot 256. No model
load, no profiler, no production change.

Raw: `forensics/it006/bench/20261212-gate-proj/` (`results.json`, `watchdog.json`,
`run.log`).

## 1. Headline

The fused HIP W4A8 path reaches **25.9 TOPS at M = 1 643**, the same as dense fp16 and
**14.4× faster than the eager backend**. The projection GEMMs are **not** the reason
the conditioning takes 103 s: at that rate the 80 TFLOPs of projections would take
**3.1 s**.

## 2. Fused path, row sweep (n = 5 each)

| M | ms (median) | min–max | TOPS | chunk cols | workspace | peak alloc |
|---:|---:|---|---:|---:|---:|---:|
| 1 | 0.475 | 0.376–0.586 | latency-bound (GEMV) | 1 024 | 5.2 MB | 160 MB |
| 128 | 1.745 | 1.731–2.009 | 13.1 | 17 408 | 89.1 MB | 252 MB |
| 512 | 3.924 | 3.495–4.051 | 23.3 | 17 408 | 89.1 MB | 275 MB |
| 1 643 | 11.265 | 11.161–11.395 | **26.0** | 17 408 | 89.1 MB | 342 MB |

Selected backend, asked with the real operands and the real activation for every M:
**`hip`**, in all four cases. At M = 1 the kernel takes the decode GEMV; from M = 128
it decodes the whole 17 408-row weight per call, which is the 89.1 MB workspace.

## 3. Comparison at M = 1 643 (n = 30 per path, ABBA, 3 blocks)

| path | ms | TOPS | peak alloc | numerical |
|---|---:|---:|---:|---|
| **A_fused** `w4a8_int8_linear` (HIP) | **11.32** | **25.86** | 766 MB | cosine 1.0 vs itself |
| B_eager (same call, `use_backend("eager")`) | 162.71 | 1.80 | 1 979 MB | 0.999996 vs A |
| C_dense_cached (dequantise once, `F.linear`) | 11.36 | 25.79 | 673 MB | 0.999961 vs A |
| C_dense_percall (dequantise per call) | 22.01 | 13.31 | 1 384 MB | 0.999961 vs A |

Weight conversion to fp16, measured on its own: **33.1 ms**; repeated per call it
adds ~10.7 ms and ~710 MB of peak allocation. Peak *reserved* was 2 478 MB for every
path (the allocator high-water mark is shared across the interleaved runs).

All four paths are finite and agree to ≥ 0.99996, so the numbers compare the same
mathematics closely enough for a performance statement — and the report does not claim
they are identical (A quantises activations to int8 with ConvRot, C does not).

## 4. The ConvRot contract, and an API trap worth recording

Before any timing, a quantise→dequantise round trip on a 256×512 fp16 matrix was
required to return the original basis with cosine ≥ 0.98:

- codebook path: **0.997359**
- uniform path: **0.996081**

Both pass. The first attempt read 0.853, because
`quantize_w4a8_int8_weight(codebook=True, symmetric=True)` returns the 16-level
codebook **in the fifth slot** (`correction`) as an fp16 tensor, while
`dequantize_w4a8_int8_weight` validates that slot as a 2-D `correction` and requires an
fp32 `codebook`. Passing it naively either fails (`exactly 2D`) or silently dequantises
without the codebook. The benchmark now maps it explicitly. This is a library trap, not
a property of the model — the shipped checkpoint carries a separate fp32
`weight_codebook`, so the production path is unaffected.

## 5. Interpretation

| Question | Answer |
|---|---|
| Is the W4A8 implementation poorly optimized for large-M prefill on gfx1151? | **No.** 25.9 TOPS at M = 1 643, equal to dense fp16, 14× the eager backend. |
| Is the fused path actually selected? | **Yes**, `hip`, every M, asked at runtime. |
| Does the int4 decode cost anything at prefill size? | No measurable cost: fused 11.32 ms vs dense-cached 11.36 ms. |
| Does the eager fallback explain the model's slowness? | No. Even at 1.8 TOPS the projections would take 44 s, still well under 103 s. |
| Then what is the 103 s? | Not these GEMMs. At 25.9 TOPS the model's 80 TFLOPs of projections are **3.1 s**, roughly 3 % of the encode. |

The remaining ~100 s is **outside the projection GEMMs**. Arithmetic bounds the
non-projection work in the encode to a few TFLOPs — 16 full-attention layers at
S = 1 643 (≈ 2.1 TFLOPs), the vision tower (≈ 3 TFLOPs), the 48 gated-delta-net
prefills (≈ 0.3 TFLOPs) — so whatever dominates is **latency-bound, not
FLOP-bound**. The only structure with the right shape is the delta-net prefill: 48
layers × ⌈1 643/64⌉ = 1 248 chunk iterations (~12 500 sequential small dispatches),
each dependent on the previous state.

That is a hypothesis with a measured magnitude, not a finding. It is the next thing to
measure, and it is measurable the same way this one was: a standalone replay of the
delta-net prefill at the real shapes, no profiler, no model.

This corrects the earlier framing that treated 0.78 TFLOP/s as a kernel problem. The
kernel is fine; the arithmetic simply is not where the time goes.

## 6. Safety and environment

- Separate process, wrapped by `local/bench-te-w4a8-watchdog.py` (its own session,
  SIGKILL of the process group on a stale heartbeat or deadline). Neither happened:
  the child finished in 16 s, exit 0.
- The shared diagnostic lease was taken before any GPU allocation, re-checked after
  taking it, and released only after the tensors were freed (`empty_cache`,
  `synchronize`) — `leaseReleased: true`.
- Queue re-checked before each M; it stayed empty.
- RAM free 115.9 → 117.5 GB across the run; GTT 1.1 → 1.3 GB during it, 0.6 GB after.
  No pressure stop.
- `journalctl -k` for the window: no `amdgpu`, `ring`, `MES`, `GPU reset`, `svm_range`
  or OOM line.
- No `--execute` retry: the one contract failure was a harness mapping bug fixed
  before timing; the benchmark ran once and produced the table above.

## 7. What would come next, if authorized

1. **Delta-net prefill replay** — the same harness pattern on the real
   `GatedDeltaNet` chunk loop at S = 1 643, 48 layers, reporting per-iteration and
   total time. That is the candidate with the measured magnitude.
2. **Vision tower replay** — 27 blocks over 900 tokens per image, four images.
3. Only then consider a kernel change, and only for whatever step 1 or 2 shows.

No kernel optimization is proposed now: the dominant cost has not been measured yet,
and the one operator that was measured is already at the machine's practical ceiling.
