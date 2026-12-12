# Complete component replays — measurements and the remaining 83 s

Run 2026-12-12, three independent processes under the external watchdog. Raw:
`forensics/it006/bench/20261212-components/`.

## 1. Correctness evidence, per component

| | vision | block 0 (GatedDeltaNet) | block 3 (full attention) |
|---|---|---|---|
| references | 4/4 SHA-256 verified (original path pruned by the app; the byte-identical upload in `ComfyUI/input/te-baseline/` is used, same hashes) | n/a | n/a |
| resize | native `_resize` with the node's `match` rule → 480×480 ×3, 640×352 | n/a | n/a |
| state dict | **strict=True**, 333 tensors, no missing/unexpected | 14 assigned, 8 quantised, 6 plain, 0 uncovered, 0 unconsumed | 11 assigned, 7 quantised, 4 plain, 0 uncovered, 0 unconsumed |
| dispatch | — | every quantised module holds a `QuantizedTensor` with `layout_type` set; 731 MB of weights | same, 710 MB |
| tokens | 3 580 pre-merge, **895 merged** (exact) | n/a | n/a |
| PLATO | hooks installed, **110/110 attached** | 3/3 attached | 7/7 attached |
| output | finite, mean −0.0138, std 1.319 | finite | finite |

The vision run first failed with `attached 1 != pairs 110`: the pack's vision hooks
only consider modules whose name contains `visual`, so they are applied to the CLIP
object in production. The replay now wraps the tower in a container named `visual`,
which is what production sees. A hook mismatch aborts the case rather than reporting a
baseline.

## 2. Measurements (n = 5, warm-up separate, event and wall both reported)

| component | wall | event | peak alloc | weights | allocations | cast entries |
|---|---:|---:|---:|---:|---:|---:|
| vision tower (incl. 110 PLATO hooks) | 12 601.8 ms | **12 601.7 ms** | 1 348.7 MB | 878.8 MB | 1 837 | 167 |
| · preprocessing (4 refs, native) | 347.5 ms | — | — | | | |
| · weight load | 159.9 ms | — | — | | | |
| · merger alone | — | 13.27 ms | — | | | |
| block 0, GatedDeltaNet | 119.22 ms | **119.11 ms** | 829.9 MB | 731.0 MB | 836 | 9 |
| · with PLATO (3 hooks) | 123.43 ms | 123.32 ms | 835.0 MB | | | Δ **+4.21 ms** |
| block 3, full attention | 59.81 ms | **59.75 ms** | 452.2 MB | 710.0 MB | 57 | 7 |
| · with PLATO (7 hooks) | 64.53 ms | 64.47 ms | 554.7 MB | | | Δ **+4.72 ms** |

Wall and event agree to ~0.1 ms everywhere: these components are GPU-bound, not
Python-bound.

## 3. Budget

```text
vision tower                          12.60 s
48 × GatedDeltaNet block (119.11 ms)   5.72 s
16 × full-attention block (59.75 ms)   0.96 s
PLATO deltas (48 × 4.21 + 16 × 4.72)    0.28 s
------------------------------------------------
component total                       19.55 s   (19.0 % of 102.986 s)
unaccounted                           83.4 s
```

No double counting: the projections and the delta-net are **inside** the block
numbers, which is exactly why the block replay was run instead of adding the micro
benchmarks.

Two things stand out beyond the gap:

- **The complete block is far less efficient than its best operator.** Block 0 does
  ~0.766 TFLOPs in 119 ms, ≈ 6.4 TOPS, against 25.9 TOPS for the isolated gate
  projection. The production mixture of shapes, norms, casts and the 41 ms delta-net
  costs 4× the best-case GEMM rate. Any future kernel work should start from the block,
  not the GEMM.
- **The vision tower is 12.6 s for 3 580 tokens**, ~0.2 TOPS by the earlier FLOP estimate.
  That is the single largest measured component and it was never in the suspect list.

## 4. What the 83 s still is

Not measured, and not inferable from these numbers: the 64-layer **orchestration**
around the blocks (prefetch/offload decisions, model-management callbacks, the
allocator's state in the managed worker), and the **PLATO wrapper's outer work**
around the whole encode — the forced-segmentation encode of the prompt, the extraction
override, `apply_platos_key` over the final 1 643 × 5 120 conditioning, the token-0
sink and the tag assembly.

The component sum is a lower bound with each component's own overhead included, so the
gap is by construction that remaining work.

## 5. Instrument prepared, not executed

Two patches, both verified with `patch -p1 --dry-run` against the installed files:

| patch | what it records |
|---|---|
| `patches/te-layer-timing-qwen35.patch` | one CUDA event pair per transformer block (64) and one per vision call, gated by `RIVERFIELD_TE_LAYER_TIMING=1` |
| `patches/te-layer-timing-plato-wrapper.patch` | after the encode, one synchronise and **one printed line**: per-layer ms, layer sum, vision calls and per-call ms |

Bounded by construction: 66 event pairs, one print, no profiler, no operator tracing, no
tensor dumps. Not applied, not executed.

## 6. Safety

Each component ran as its own process under `bench-te-w4a8-watchdog.py`; the lease was
taken before any allocation and released after the GPU tensors were freed; the queue
was checked before each; `watch.breach` was polled between every invocation and between
components; resource samples are in each JSON. RAM stayed above 114 GB, GTT peaked at
2.6 GB, no kernel message appeared.

Five harness defects were found and fixed before the reported runs: lazily-created
ComfyUI linears were invisible to `named_parameters` (the loader now assigns from the
checkpoint key set and audits uncovered modules), the codebook suffix, the block's
tuple return, the vision hook naming, and the PLATO factories living in the pack's
`nodes` submodule.
