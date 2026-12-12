# Production conditioning timing — the 83 s are the layers, in fp32

One authorized low-resolution test A request with the corrected instrumentation.
Raw: `forensics/it006/bench/20261212-cond-timing/` (`cond-timing.json`, `cond-lines.txt`,
`run.json`, `samples.csv`).

## 1. Instrumentation correction

The first patches keyed layer events by index alone and would have overwritten a second
language-model forward, and printed before the PLATO post-processing. Replaced by:

- `_RF_STATE` with a request id, a forward counter, a **bounded record list (4096)**,
  an explicit `overflow` counter, execution counts per layer, and lists of vision and
  LM intervals; `_rf_reset()` at the entry of every conditioning request;
- each layer record carries the forward index, layer type, `(B, S, H)` shape, dtype,
  device, CPU start/end and a CUDA event pair — nothing is overwritten;
- the vision records carry the image shape and grid;
- the wrapper records CPU marks for encode start/end, `apply_platos_key`, the vision
  projection, the transform, the token-0 sink and the metadata step, and captures the
  donor/projection dimensions;
- **one** final `torch.cuda.synchronize()` and one printed JSON line, after the whole
  conditioning transformation.

Diagnostics off changes nothing: every branch is behind `RIVERFIELD_TE_LAYER_TIMING`.
The installed files were restored from the pre-patch copies and the worker restarted
without the switch after the run.

## 2. Measured waterfall (single request)

| span | ms | share |
|---|---:|---:|
| request → encode start (tokenize, setup) | 15.5 | 0.01 % |
| **4 vision calls** | **13 945.6** | **13.2 %** |
| **language-model forward** | **89 870.0** | **85.3 %** |
| · of which 64 transformer layers | 89 101.5 | 84.5 % |
| · embeddings, final norm, loop tail | 768.5 | 0.7 % |
| `apply_platos_key` | 632.1 | 0.6 % |
| vision projection + tags + transform | 527.2 | 0.5 % |
| token-0 sink | 8.0 | 0.01 % |
| metadata | 0.04 | 0.00 % |
| **total, CPU marks** | **105 389.5** | |
| **total, CUDA event over `orig_sched`** | **104 206.1** | |

Closure check: 13 945.6 + 89 870.0 = 103 815.6 ms of the 104 206.1 ms event interval;
the 390 ms difference is the rest of the encode outside vision and the LM. The post
work is outside the event interval and inside the CPU total. No interval is counted
twice.

## 3. Layer detail

| | |
|---|---:|
| executions | **64**, all distinct, all in **one** LM forward |
| shape / dtype / device | `(1, 1632, 5120)` / **`torch.float32`** / `cuda:0` |
| per-layer min / median / max | 1 301.1 / 1 359.3 / 1 583.7 ms |
| 48 DeltaNet layers, median | 1 351.6 ms |
| 16 full-attention layers, median | 1 514.1 ms |

## 4. Where the 83 s went

**It is the 64 layers, not orchestration.** The wrapper's entire post-encode work is
1.17 s (1.1 %), and the layer loop is 89.10 s. Nothing is left unexplained by
"orchestration": the gap between the standalone block budget (19.55 s) and the real
run (103 s) is that **a production layer costs 1.31–1.58 s while the same block costs
119 ms (DeltaNet) or 60 ms (attention) in the replay**.

The measured differences between the two situations:

| | standalone block | production layer | ratio |
|---|---|---|---|
| dtype of `x` | `torch.float16` | **`torch.float32`** | — |
| sequence | 1 643 | 1 632 | 0.99 |
| hidden-state extraction | off | **on**: the PLATO key's donor layers are read, `h_raw` is `[1, 65, 1632, 5120]` (65 retained layer states ≈ 2.1 GB fp32) | — |
| grad mode | `torch.no_grad()` | not measured | — |
| DeltaNet layer | 119.1 ms | 1 511.0 ms | **12.7×** |
| attention layer | 59.8 ms | 1 532.7 ms | **25.6×** |

Those are measurements, not a decomposition: the 12.7× is associated with fp32
activations plus the extraction path, and this run cannot separate their individual
weights. What it does establish is that **neither the GEMM nor the DeltaNet kernel is
the cause** — both were measured fast in isolation, and the cost appears only when the
full layer runs in the model's execution mode.

The attention layers gain more than the DeltaNet layers (25.6× vs 12.7×), which is
consistent with the fp32 attention being the larger relative penalty: in fp16 the
attention layer was twice as *fast* as the DeltaNet layer; in production it is slightly
slower.

## 5. Vision, re-measured in production

4 calls, 3 614.5 / 3 437.9 / 3 394.9 / 3 498.2 ms = **13.95 s**, against 12.60 s for the
standalone concatenated replay. The small difference is per-call overhead: production
calls the tower once per image with its own grid, which the standalone replay batched.

## 6. PLATO numbers recorded

| | |
|---|---|
| donor hidden states | `[1, 65, 1632, 5120]`, flattened to `[1, 1632, 25600]` |
| projection matrix | `v_R [25600, 5120]`, means `[25600]` and `[5120]` |
| conditioning entries | 1, final `[1, 1632, 5120]` |
| `apply_platos_key` | 632 ms for the 1 632 × 5 120 projection |
| vision projection | 527 ms for the 25 600 → 5 120 map on the vision rows |

## 7. What would be needed to reduce it

Not started, not authorized:

1. **fp32 → fp16/bf16 for the text encoder.** The production layer is fp32; the block
   replay at fp16 is 12.7× faster. This is a precision change with quality
   implications and cannot be inferred as safe from these numbers.
2. **Cheaper donor extraction.** Retaining 65 layer states (2.1 GB fp32) is part of the
   production path but only 5 of them are used (`donor_layers`); a gather-on-copy
   would keep the semantics and drop the retention.
3. Neither should be attempted before a controlled A/B with the same request, because
   the two effects are currently entangled.

## 8. Safety

The lease was taken before the request and released after the prompt was verified
terminal; the queue was empty before submission; the runner's resource sampler recorded
58 samples, RAM free stayed above 100 GB, no kernel message appeared, no fatal HIP
error, no retry. The instrumentation was removed and the worker restarted without it
afterwards.
