# Gated DeltaNet prefill — measured, and the hypothesis rejected

Run 2026-12-12, one authorized execution. The **installed**
`comfy.text_encoders.qwen35.torch_chunk_gated_delta_rule` on inputs shaped exactly as
`GatedDeltaNet.forward` builds them for Qwen3.8-27B. No model load, no profiler, no
operator tracing, no kernel change.

Raw: `forensics/it006/bench/20261212-deltanet/` (`te-deltanet.json`, `run.log`).

## 1. Configuration, recovered from the installed source and checkpoint

| | |
|---|---|
| implementation | `comfy.text_encoders.qwen35.torch_chunk_gated_delta_rule` (the only prefill path) |
| heads | 48 value heads (16 key heads repeat-interleaved 3×), head dim 128 |
| tensors | q, k, v `[1, S, 48, 128]` fp16; g `[1, S, 48]` fp32; beta `[1, S, 48]` fp16 |
| g | `-exp(A_log) * softplus(a + dt_bias)`, A_log ~ U(-2, 0), dt_bias ~ N(0, 0.1) |
| beta | `sigmoid(b)` |
| chunk size | 64, hard-coded default |
| internals | q/k L2-normalised, all five tensors upcast to **fp32**, 63-step triangular inverse, then ⌈S/64⌉ recurrent chunks |
| states | `initial_state=None`, `output_final_state=False` (prefill, as in the model) |

Chunk counts: S=128 → 2, S=512 → 8, **S=1 643 → 26** (padded to 1 664, 21 pad tokens).

## 2. Measurements (n = 5 each, seeded inputs)

| S | chunks | **wall ms** | **event ms** | per chunk (event) | peak alloc | × 48 layers (event) |
|---:|---:|---:|---:|---:|---:|---:|
| 128 | 2 | 5.73 | 5.58 | 2.79 ms | 130 MB | 0.27 s |
| 512 | 8 | 12.11 | 12.02 | 1.50 ms | 230 MB | 0.58 s |
| **1 643** | **26** | **40.85** | **40.76** | **1.57 ms** | **564 MB** | **1.96 s** |

Wall and event differ by 0.1–2.6 ms, so the cost is **GPU-side**: the Python launch
path is not what makes this slow. Validity: finite, output std ≈ 0.0066–0.0070.
`copyIdentical: true` for all three — the phase-instrumented copy is bitwise equal to
the installed function.

**Phase split** (event, median of 3, instrumented copy with only `Event.record()` added):

| S | triangular solve | recurrent loop | sum | measured total |
|---:|---:|---:|---:|---:|
| 128 | 4.21 ms | 1.21 ms | 5.42 | 5.58 |
| 512 | 6.16 ms | 3.47 ms | 9.63 | 12.02 |
| **1 643** | **26.25 ms** | **13.64 ms** | **39.89** | **40.76** |

At S=1 643 the **63-step triangular inverse is 66 %** of the layer; the recurrent
chunk loop is 34 %.

## 3. Verdict

**The DeltaNet hypothesis is rejected.** One layer takes **41 ms**, and 48 layers
extrapolate to **≈ 2.0 s**, about **1.9 %** of the 103 s conditioning. Even with a
generous margin this cannot be the dominant term.

The instruction's test was: "if a single layer approaches two seconds at S=1643,
DeltaNet could explain a substantial fraction". It takes 0.041 s, fifty times less.

Per-chunk cost is 1.57 ms for ~7 small kernels, i.e. ~220 µs per tiny dependent
kernel — high, and it is why the loop is worth a fused kernel eventually. It is simply
not where the encode's time goes.

## 4. Where the encode's time now stands

| component | evidence | time |
|---|---|---|
| projection GEMMs | measured at 25.86 TOPS on the real gate projection; **extrapolation**, not a measured total, per the standing caveat | ≈ 3.1 s |
| Gated DeltaNet prefill, 48 layers | measured here | ≈ 2.0 s |
| **accounted** | | **≈ 5 s of 103 s** |
| unaccounted | | **≈ 98 s** |

Candidates left, none measured: the vision tower (27 blocks × 4 images, 3 580
pre-merge tokens), the 16 full-attention layers at S=1 643, the PLATO wrapper's 512
LoRA hooks and projections, and any per-layer overhead in the model path that a
standalone replay does not reproduce. They must be measured one at a time, in the same
harness, not inferred from FLOPs — this layer is 0.3 TFLOPs and still costs 41 ms.

## 5. Existing optimized implementations

Read-only survey:

- **No alternative library is installed**: no `flash-linear-attention`, no `mamba`,
  no `fla` package; only the PyTorch implementation exists in the tree.
- **comfy-kitchen 0.2.42 exposes decode only**: `gated_delta_decode_fused`,
  `gated_delta_decode_deferred`, `deltanet_conv_step`, `deltanet_conv_step_deferred`.
  There is no chunked prefill kernel to switch to.
- **No laboratory prior art**: the RiverFlash research covers H3 GEMM and attention,
  not DeltaNet.

A faster prefill would have to be written, and the measurement says where to aim: the
triangular inverse (66 %), not the recurrent loop. That is a proposal, not work
started.

## 6. Safety

Watchdog (generalised with `--bench`), lease taken before any allocation and released
after the tensors were freed, queue empty before each S, RAM 115.8–116.2 GB free, GTT
1.0–1.5 GB, `journalctl -k` clean, child exited 0 in 5 s. Three harness bugs were fixed
before the successful run (event names unbound during the equivalence call, a tuple
return compared with `==`, an empty phase list); none was a retry of a measurement, and
the successful run is the only one whose data is reported.
