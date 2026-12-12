# RiverFlash H3 — baseline and optimisation investigation

Status: measured scope complete; open items listed in §8. All model runs below use an isolated ComfyUI base directory
(`/home/zardoz/riverflash-h3-lab/comfy-base`) and never modify the stable
Riverfield/ComfyUI installation. Model weights are symlinked read-only.

## 1. Machine and stack

| Item | Value |
|---|---|
| APU | AMD Ryzen AI MAX+ PRO 395, Radeon 8060S, gfx1151, 128 GB unified |
| CPU | 16 cores / 32 threads |
| Kernel | 7.0.0-44-generic |
| ROCm | `/opt/rocm/core-10.0`, `rocprofv3` available |
| ComfyUI | 0.46.0, PyTorch 2.14.0+rocm10.1.0 |
| comfy-kitchen | 0.2.42, HIP backend: `sol_attn`, `int8_linear`, `convrot_w4a4` |
| Stable ComfyUI | port 8189, managed by the user, **not modified** |
| Lab ComfyUI | port 8195, base dir in this lab, copied SLA node only |

Environment used by the stable backend and reproduced by the lab:

```text
HSA_USE_SVM=0
HSA_ENABLE_SDMA=0
PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
--dont-upcast-attention --cache-none --disable-dynamic-vram --disable-pinned-memory
```

## 2. Canonical 55 s / 77 min baseline

History `20261127-212503573-7ced`:

| Field | Value |
|---|---|
| App | `h3-studio-director-flash` |
| Mode | REF2VA |
| Output | 864×480, 24 fps, 1337 frames, 55.708 s, with audio |
| Steps | 8 |
| Text encoder | `p-h3-image_text_encoder_int8_convrot` (4.8 GB) |
| DiT | `minimax_h3_ref2va_pruned_int8_convrot` (20 GB) |
| VAE | `minimax_h3_lynnreal_light_vae_int8_convrot` |
| Prompt enhancer | off |
| Wall / ComfyUI time | 4669.5 s / 4668.7 s (77.8 min) |
| Segments | 9 windows: 158, 158, 141, 141, 158, 158, 158, 124, 141 frames |
| SLA | on, sparsity 0.80 |

Per generated frame: **3.49 s/frame** at 0.4 MP. This is the reference to beat.

## 3. Clean low-resolution baseline (isolated, stable server idle)

Workload: FL2VA, one 141-frame segment (5.875 s), 416×256 (0.1 MP), 8 steps,
Qwen3.8 27B text encoder, INT8 ConvRot DiT, `sla=true`, seed 42.

| Stage | Time |
|---|---:|
| Full prompt | **197.5 s** |
| Text encoder load + encode | ≈ 27 s |
| H3 model load | ≈ 5 s |
| 8 sampling steps | ≈ 127 s (≈ 15.9 s/step) |
| Video VAE load + decode | ≈ 21 s |
| Audio VAE load + decode | ≈ 5 s |

The SLA probe recorded the actual attention tensor:

```text
shape=(1, 56, 4861, 128), bf16, mask=False
min_seq_len=8192 -> 400 dense fall-throughs, no sparsification
```

So at 0.1 MP / 141 frames the SLA node is **correctly dense**: the sequence is
below its 8192-token guard. The log message “patch installed but never invoked”
is expected here, not evidence that the node was bypassed.

Lowering `min_seq_len` to 4096 enabled Sol-Attn (400 calls, 80% sparse):

| Variant | Full prompt | vs dense |
|---|---:|---:|
| Dense fallback (min 8192) | 197.5 s | reference |
| Sol-Attn 80%, tail=True, token_aug=256 (min 4096) | 214.1 s | **+8.4% slower** |

This matches the comfy-kitchen documentation: below roughly 12k tokens a dense
or fused attention path is faster. At 0.1 MP the sparse path is not a win.

## 4. REF2VA at 0.1 MP

Clean run, stable queue empty, one reference (Akari character sheet), 141
frames, 416×256, 8 steps, Qwen3.8 27B, INT8 ConvRot, seed 42:

| Stage | Time |
|---|---:|
| Full prompt | **269.5 s** |
| 8 sampling steps | ≈ 133 s (2:13) |
| Text encoder + model load | ≈ 33 s |
| Video + audio VAE | ≈ 35 s |

The reference token sequence was `T=5077` (vs 4861 for FL2VA). A 4096-token
Sol-Attn run was much slower (573 s, also measured while the stable server was
busy), consistent with dense being the correct path below 12k tokens.

An earlier 405 s REF2VA figure was measured while the stable ComfyUI server was
processing a 1 MP job and is discarded.

## 3b. TAEH3 tiny video decoder (isolated, working)

The lab-only `RiverFlashTAEH3Decode` path now replaces the video VAE with the
22 MB `taeh3.safetensors` decoder in `MiniMaxH3SegmentVideoArchive`:

| Decode | Time at 0.1 MP / 141 f | PSNR / SSIM vs stock |
|---|---:|---|
| stock video VAE | ~13 s load + ~13 s decode | reference |
| TAEH3 | ~15 s end-to-end, no VideoVAE load | 37.1 dB / 0.955 |

The TAEH3 output is measurably softer but structurally close. At 0.1 MP it
saves roughly 10–12 s per segment; at 1 MP the full VAE costs ~2 min, so the
saving should be larger. The GPU sampling variance is larger than this saving
(89–137 s for the same 8-step graph), so decode-only comparisons need repeated
runs.

## 3c. H3 first-block cache (lab-only flag `h3_cache`)

The SLA node’s block-stack cache skips a full DiT evaluation when the hidden
state is close to the previous step. At 0.1 MP / 141 f / 8 steps:

| Variant | Skipped | Sampling | Total | PSNR / SSIM vs stock |
|---|---:|---:|---:|---|
| stock | 0/8 | 89 s | 147 s | reference |
| `h3_cache=true` | 3/8 (1.60×) | **50 s** | **138 s** | 26.3 dB / 0.856 |

Cache saves 44 % of sampling but only 6 % of the full prompt at 0.1 MP because
encoder/VAE overhead dominates. Quality is close but not identical (SSIM 0.86);
this is a draft/review lever, not a silent production replacement.

At 1 MP REF2VA the cache skips 3/8 steps as well:

| Variant | Sampling | Total | PSNR / SSIM vs stock |
|---|---:|---:|---|
| stock INT8 REF2VA | 817 s | 1121 s | reference |
| stock INT8 + cache | **474 s** | **749.7 s** | 22.9 dB / 0.890 |
| HyperFlow REF2VA 6-step | 507 s | 729.6 s | 24.4 dB / 0.890 |

Stock + cache is essentially the same speed and SSIM as HyperFlow at 1 MP,
with a different failure mode: cache skips whole DiT steps, HyperFlow changes
the checkpoint. Both need temporal/audio review. Stock + cache is attractive
because it keeps the stock checkpoint and reference behaviour.

## 4a. Controlled 0.1 MP variant matrix

Same prompt, one reference (REF2VA) or none (FL2VA), 141 frames, 416×256,
seed 42. Total times include model/encoder load. “Sampling” is the six/eight
denoise steps only.

| Variant | Encoder | Steps | Sampling | Total | PSNR / SSIM vs stock |
|---|---|---:|---:|---:|---|
| INT8 ConvRot (stock) | Qwen3.8 27B | 8 | 127 s | **197.5 s** | reference |
| INT8 ConvRot | Gemma 4 12B | 8 | 129 s | 214.4 s | 26.9 dB / 0.860 |
| HyperFlow INT8 | Qwen3.8 27B | 6 | 84 s | 206.6 s | 20.7 dB / 0.709 |
| HyperFlow INT8 | Gemma 4 12B | 6 | 67 s | **125.7 s** | 19.6 dB / 0.698 |

The sampling stage is 1.5–1.9× faster with HyperFlow, but the full-prompt
advantage depends on encoder load. HyperFlow changes the picture materially
against stock at the same prompt and seed; it is a draft/preview path, not a
quality-preserving replacement without human review.

## 4b. Real 1 MP HyperFlow comparison (user’s stable server, 8189)

Two complete 1 MP, 124-frame, 6-step runs with the Gemma 4 12B text encoder
were captured from the stable server’s log while it was otherwise idle. They
are not a pure quantization A/B — the checkpoints differ — but they are real
same-machine, same-canvas, same-step measurements:

| Run | Checkpoint | Sampling | VAE + total | Notes |
|---|---|---:|---:|---|
| 2026-11-29 19:39 | `minimax_h3_fl2va_pruned_w4a8_mixed` | **21:36** | **25:41** | 300 attention calls, S=38237 |
| 2026-11-29 20:10 | `minimax_h3_fl2va_hyperflow_flash_int8_convrot` | **12:42** | **17:29** | 282 calls, 47 blocks, S=38237 |

HyperFlow reduced sampling by **1.70×** and full prompt time by **1.47×** at
the same 1 MP canvas and 6-step schedule. The HyperFlow run still used the SLA
node at 80 % sparsity (`120/598` blocks kept, 15 pinned) and the same Gemma 4
encoder. This is the strongest measured candidate so far.

A third 1 MP HyperFlow run used `qwen3.5_9b_uncensored_w4a8` instead of Gemma 4,
same prompt and seed 42. It took **15:41** total (11:14 sampling) and produced a
materially different clip: PSNR **15.3 dB**, SSIM **0.675** against the Gemma 4
run. The two outputs are both plausible chef scenes but differ in composition,
wardrobe and face. Text-encoder choice is a creative variable, not a drop-in
speed knob.

The stable server then ran a controlled 1 MP HyperFlow 6-step text-encoder
matrix with the same prompt and seed 42:

| Text encoder | Full prompt | vs Gemma 4 12B (PSNR / SSIM) |
|---|---:|---|
| Gemma 4 12B W4A8 | 1049.9 s | reference |
| Qwen3.5 9B W4A8 | 941.8 s | 15.3 dB / 0.675 |
| Gemma 4 E2B INT8 | **888.5 s** | 14.6 dB / 0.645 |

All three are visually plausible but different. The fastest (E2B, a 2B model)
is 15 % faster than Gemma 4 12B; this is not a quality-preserving substitution
without a human review.

A 0.4 MP HyperFlow 8-step Qwen3.5 run (124 frames, S=15926) completed in
**422.5 s**, i.e. 3.41 s/frame. The canonical 0.4 MP INT8 baseline is
3.49 s/frame. At 0.4 MP, HyperFlow at the same 8 steps is essentially
throughput-neutral; its 1 MP advantage comes from the 6-step schedule and the
smaller 47-block graph.

## 4b2. HyperFlow REF2VA — the viable reference path

Same reference image (Akari character sheet), same prompt and seed, INT8
ConvRot/HyperFlow, Gemma 4 12B encoder:

| Canvas | Variant | Steps | Time | Sampling | PSNR / SSIM vs stock |
|---|---|---:|---:|---:|---|
| 0.4 MP / 158 f | stock INT8 | 8 | 559.6 s | 383 s | reference |
| 0.4 MP / 158 f | HyperFlow INT8 | 6 | **379.6 s** | 218 s | 24.7 dB / 0.861 |
| 1 MP / 124 f | stock INT8 | 8 | 1121.2 s | 817 s | reference |
| 1 MP / 124 f | HyperFlow INT8 | 6 | **729.6 s** | 507 s | 24.4 dB / 0.890 |

HyperFlow REF2VA is **1.47× faster at 0.4 MP and 1.54× faster at 1 MP**, and
the reference anchoring keeps SSIM at 0.86–0.89 (much closer than FL2VA’s
0.70). Adding `h3_cache` to HyperFlow REF2VA at 1 MP skips 2/6 steps and takes
**510.4 s** — **2.20× faster than stock** with SSIM 0.861 vs stock (0.844 vs
HyperFlow alone). This is the best quality/speed compromise measured for
REF2VA. It still needs a human identity/wardrobe/audio review.

The pi-H3 DWD REF2VA app (`h3-piflow-r2v`) was also measured at 1 MP with the
same reference, prompt and seed:

| REF2VA variant | Time | PSNR / SSIM vs stock |
|---|---:|---|
| stock INT8 8-step | 1121.2 s | reference |
| HyperFlow 6-step | 729.6 s | 24.4 dB / 0.890 |
| HyperFlow 6-step + cache | **510.4 s** | 22.6 dB / 0.861 |
| pi-H3 DWD 2-step + Gemma4 | **332.8 s** | 11.7 dB / 0.625 |
| pi-H3 DWD 4-step + Gemma4 | 594.5 s | 12.3 dB / 0.647 |

DWD is the fastest but changes the clip materially. HyperFlow+cache is slower
by 1.53× than DWD 2-step but much closer to stock. The DWD 4-step does not
recover the gap and is slower than HyperFlow+cache.

## 4c. pi-H3 DWD — the largest measured speedup

The stable server ran a pi-H3 DWD pipeline on the stock INT8 FL2VA DiT:

- `Load LakonLab Adapter` with `pi_h3_2step_dwd_adapter_int8_convrot`
- `pi-Flow Scheduler` with **2 steps**
- `DWD Decode` instead of the video VAE
- core `BlockSparseAttention` (`sol-attn`, tau 1.0) plus the SLA node
- Qwen3.5 9B text encoder, seed 42

| Canvas | Steps | Full prompt | Sampling | vs HyperFlow 6-step |
|---|---:|---:|---:|---:|
| 864×480 (0.4 MP) | 2 | **185.6 s** | 122 s | 2.28× |
| 864×480 (0.4 MP) | 4 | **223.0 s** | 153 s | 1.89× |
| 1344×768 (0.97 MP) | 2 | **347.1 s** | 287 s | 2.71× |
| 1344×768 (0.97 MP) | 4 | **480.3 s** | 428 s | 1.96× |

The 1 MP 2-step output is a coherent chef scene but is not the same clip as
HyperFlow or stock: PSNR 14.5 dB / SSIM 0.624 against HyperFlow Qwen3.5 at the
same prompt and seed. At 0.4 MP the difference is PSNR 14.4 dB / SSIM 0.601.
The 4-step variant moves slightly closer (0.4 MP 15.6 dB / 0.620; 1 MP 14.9 dB
/ 0.644) at 1.38× the 2-step time. This is a quality trade, not a free speedup;
it needs human review and an audio/reference-fidelity check before production.

The graph still contains the SLA node but reports only **4 SLA calls** at
S=38107; the pi-H3 DWD adapter changes the executed block stack. The separate
core `BlockSparseAttention` node is also active. The exact interaction of the
two sparse nodes should be audited before adopting this pipeline.

## 5. Exact H3 attention layout (RDNA35)

`ComfyUI-RDNA35-Attention` contains an exact, model-local QKV layout optimiser
for MiniMax H3. It only changes storage layout and calls the existing exact
backend; it is not approximate.

Synthetic gfx1151, B=1 H=56 D=128 BF16, AOTriton, 3 warmups / 10 samples:

| Tokens | Native interleaved | Packed layout | Speedup |
|---:|---:|---:|---:|
| 4861 | 141.71 ms | **112.58 ms** | **1.259×** |

The output is bit-identical (`max_abs_error=0`, cosine 1.0). At 4861 tokens
attention is ~400 × 141.7 ms ≈ 56.7 s of the ~127 s sampling stage; packing
could save ~11.6 s per segment if the model-level path behaves like the
microbenchmark.

**End-to-end result: it is slower.** Same FL2VA 141-frame 0.1 MP graph with
`RDNA35PatchMiniMaxH3GFX1151Attention` inserted after SLA:

| Variant | Sampling | Full prompt | PSNR / SSIM vs stock |
|---|---:|---:|---|
| stock | 127 s | **197.5 s** | reference |
| RDNA35 exact packing | 151 s | **289.1 s** | 48.3 dB / 0.990 |

The 1.26× kernel-level attention gain does not survive the packing allocation
and call overhead at this size. This is a measured negative result; do not
deploy the node for 0.1 MP. The public node also caps at 16500 tokens.

## 6. Sol-Attn configuration drift (verified)

The repository currently contains four different descriptions of the same
call:

| Location | `tail` | `token_aug` |
|---|---|---:|
| `INSTALL-LOCAL.md` (documented quality setting) | `True` | **128** |
| `README.md` | `False` | **256** |
| Installed `sla/patch.py` on this machine | **True** | **256** |
| `local/patch-h3-sla-solattn.py` (versioned source) | **False** | **0** (omitted) |

The installed patch comments still say “token_aug=128” next to `token_aug=256`.
This is a real source/documentation drift. The stable runtime uses the installed
`tail=True, token_aug=256`, not what either the README or the patch generator
claims. The patch generator also does not reproduce the installed file.

Kernel measurement at the real 1 MP shape (S=39,924, H=56, D=128, BF16,
topk_ratio=0.2, 1 warmup / 3 samples):

| Variant | Time | Max error | Cosine vs dense |
|---|---:|---:|---:|
| dense SDPA | 88,248.9 ms | reference | 1.0 |
| Sol-Attn tail=True, token_aug=0 | **738.9 ms** | 0.0797 | 0.6847 |
| Sol-Attn tail=True, token_aug=128 | 796.1 ms | 0.0798 | 0.6862 |
| Sol-Attn tail=True, token_aug=256 | 811.6 ms | 0.0798 | 0.6868 |
| Sol-Attn tail=False, token_aug=0 | 740.9 ms | 0.2734 | 0.4612 |

`tail=False` loses most of the global context (cosine 0.46), confirming the
installed `tail=True` is the right choice. `token_aug=128` costs ~2 % over 256
with effectively identical error and cosine; 128 is the better canonical
setting. `token_aug=0` is ~9 % faster than 256 but slightly less accurate.
At 294 calls, 256→128 saves ~4.4 s of sampling; 256→0 saves ~21 s.

The 1 MP sampling split is therefore roughly **attention 217 s + linear/other
290 s of 507 s**. The sparse attention is already doing 119× better than dense
SDPA; the remaining 1 MP bottleneck is the 47-block INT8/factorized linear work.

### Quantized GEMM microbench (comfy-kitchen, INT8 vs BF16)

Random per-tensor INT8 weights, BF16 activations, median of 3, no ConvRot:

| Shape | T | INT8 | BF16 | INT8 gain |
|---|---:|---:|---:|---:|
| FC1 `K=5376,N=14336` | 4,861 | 27.2 ms | 28.0 ms | 1.03× |
| FC2 `K=14336,N=5376` | 4,861 | 28.3 ms | 36.5 ms | 1.29× |
| FC1 `K=5376,N=14336` | 39,924 | 252.2 ms | 284.1 ms | 1.13× |
| FC2 `K=14336,N=5376` | 39,924 | 275.4 ms | 331.5 ms | 1.20× |

At the 1 MP H3 shape the INT8 path is only 13–20 % faster than BF16, not 2×.
With three large matmuls per block and 47 blocks × 6 steps, that is roughly the
290 s linear share above. A custom rocWMMA/hipBLAS path would need to beat this
by a large margin to move the 1 MP end-to-end time; the attention is already
sparse and fast. This microbench uses per-tensor scales, not the model’s
ConvRot/per-channel layout, so it is directional, not an exact model kernel
reproduction.

## 7. External projects — evidence, not assumptions

### h3-hip.c

Native HIP C engine with INT8 DiT, wave32 rocWMMA attention, Sol-Attn, VSA,
FastH3 4-step, TAEH3 decoder, disk cache, and a resident worker.

gfx1151, 864×480, 15 s, 362 frames:

| Path | E2E | Denoise | SDPA / linear | Quality vs dense |
|---|---:|---:|---|---|
| dense 20 steps | 2457 s | 2170 s | 1584 / 554 s | reference |
| Sol-Attn τ=0.5 | 1787 s | 1506 s | 917 s | 19.55 dB / 0.721, audio 10.99 dB |
| token reduction | 1666 s | 1371 s | — | 18.23 dB / 0.667 |
| FastH3 4-step | 1706 s | 1413 s | 978 / 420 s | 14.63 dB / 0.549 |
| FastH3 + TAEH3 | 1436 s | 1369 s | 954 / 400 s | soft |

Its dense 0.4 MP path is **slower per generated second** than Riverfield’s
segmented 8-step path (2457 s / 15 s vs 4669 s / 55.7 s). Its long 15 s
sequence is ~109k tokens, while Riverfield segments at 124–158 frames. The
native engine’s value is in its kernels (INT8 GEMM, TAEH3, Sol-Attn/VSA,
resident cache), not in copying its monolithic schedule.

### strix-halo-engine-lab

Two-node 1344×768, 124 frames, 6 steps: **405.5 s** with 6-step LoRA, sparse
attention and fast 24-layer VAE. One-node dense reference: ~16 min. Its dense
one-node path is comparable to Riverfield at 1 MP; its FAST-class path is much
faster but explicitly approximate. It has a fast VAE and per-layer sparse
schedule that are directly relevant. Ref2VA is not part of its documented H3
path.

### Gufo

Gufo H3 supports **FL2VA only** (text, first frame, first+last), BF16, no
reference images, no Ref2VA, no 2K. It is not a foundation for full Riverfield
Director parity.

### ComfyUI-RDNA35-Attention

Exact H3 layout optimiser, measured above at 1.26× for T=4861. The package
also contains approximate PISA/VSA research paths, not used here.

## 7b. Isolated lab changes implemented (not yet measured end-to-end)

- `comfy-base/custom_nodes/riverflash-lab-nodes` adds `RiverFlashTAEH3Decode`,
  using the installed KJNodes `TAEHVDecoder` and `models/vae_approx/taeh3.safetensors`.
  The lab `MiniMaxH3SegmentVideoArchive` selects it only when
  `RIVERFLASH_TAEH3=1`; the stock `VAEDecode` path remains the default.
  CPU smoke test passed (128 TAEHV tensors, 24 latent channels, ratio 16, H3
  path true). End-to-end at 0.1 MP: 37.1 dB / 0.955 vs stock, ~10–12 s saved
  per segment, no VideoVAE load.
- `workflows/*-rdna35.json` insert `RDNA35PatchMiniMaxH3GFX1151Attention` after
  the SLA node. At T=4861 the exact packed layout measured 1.26× faster than
  the native strided attention. The public node caps at 16500 tokens, so it is
  only applicable to low-resolution/short segments unless the cap is extended.
- `scripts/compare_videos.py` computes PSNR/SSIM and side-by-side frames.
- `scripts/bench_attention.py` measures dense SDPA, packed H3 layouts and Sol-Attn
  (`tail`, `token_aug`, `topk_ratio`) on synthetic H3 shapes.
- `scripts/profile_comfy.sh` launches the isolated ComfyUI under
  `rocprofv3 --kernel-trace --stats` and submits one graph. It refuses to run
  while the stable 8189 queue is non-empty.

All lab runs are gated on the stable 8189 queue being empty. Several intended
runs were discarded because the user submitted a new stable job during them.

## 7c. Dominant bottlenecks (measured / bounded)

| Regime | Dominant cost | Evidence |
|---|---|---|
| 0.1 MP, 141 f, 8 steps | sampling ≈ 64 % (127/197 s); VAE ≈ 18 %; encoder/load ≈ 14 % | full log timestamps |
| 0.1 MP sampling | dense attention ≈ 57 s of 127 s (45 %); the rest is INT8 GEMM/norm/rope | 400 calls × 141.7 ms measured |
| 0.4 MP, 124 f, 8 steps | sampling dominates; 3.41 s/frame ≈ canonical 3.49 | user HyperFlow run |
| 1 MP, 124 f, 6 steps | sampling ≈ 73–84 % of total; VAE ≈ 8–10 % | 1049.9 s total vs 762 s sampling (73 %); W4A8 1541 vs 1296 (84 %) |
| 1 MP sampling | 47 blocks × 6 steps; 80 % sparse attention already active | 282 calls, 120/598 blocks kept |
| Text encoder | load/encode is a small fraction at 1 MP, large at 0.1 MP | Gemma4 8 s load; Qwen 17 GB load |

The 1 MP problem is **not** the VAE or the text encoder. It is the 282-call
sampling loop: sparse attention plus 47 blocks of INT8/factorized linear work.
At 0.1 MP, attention is dense and the encoder/VAE overhead is proportionally
large.

## 7d. Best foundation

- **Fastest measured path:** pi-H3 DWD 2-step, 347 s at 1 MP / 124 frames,
  4.44× faster than the stock W4A8 6-step run and 2.71× faster than HyperFlow.
  It is a distilled 2-step model with DWD pixel decode and a changed block
  stack; the output differs materially from stock. It is the best candidate
  for a fast draft/preview tier, and the strongest short-term acceleration.
  It is **FL2VA-only** in the documented pi-H3 workflows; it does not solve
  REF2VA.
- **Best REF2VA quality/speed compromise:** HyperFlow INT8 6-step + `h3_cache`.
  Measured at 1 MP: **510.4 s**, **2.20× faster than stock**, SSIM 0.861.
  HyperFlow alone is 729.6 s / 0.890; stock+cache is 749.7 s / 0.890. The
  combined path is the fastest option that stays reasonably close to stock.
  All need human identity/wardrobe/audio review.
- **Maximum-speed REF2VA:** pi-H3 DWD 2-step, 332.8 s at 1 MP, but SSIM 0.625.
  DWD 4-step is 594.5 s / 0.647 and is dominated by HyperFlow+cache on both
  speed and similarity.
- **Intermediate FL2VA path:** HyperFlow INT8 6-step. 1.47–1.64× faster at
  1 MP, but FL2VA output differs more (0.1 MP SSIM 0.70). Use for review, not
  silent production replacement.
- **Quality-preserving path:** keep stock INT8 for the final quality tier and
  fix the Sol-Attn configuration first; the exact RDNA35 packing is not a win
  end-to-end at 0.1 MP. Extend the quality test to 0.4/1 MP before changing the
  default.
- **Long-term RiverFlash H3:** a native HIP engine based on the **h3-hip.c**
  kernel set (INT8 GEMM, rocWMMA attention, TAEH3, optional Sol-Attn/VSA) with
  Riverfield’s segmented Director scheduler. Strix-halo-engine-lab is the
  alternative for a 6-step + fast-VAE + sparse pipeline, but it lacks the
  documented Ref2VA parity that Riverfield needs. Gufo is FL2VA-only and is not
  a foundation for full Director parity.

## 8. Experiment status

Completed:

1. REF2VA 141 frames at 0.1 MP: clean 269.5 s; T=5077, dense.
2. INT8 8-step, INT8 8-step/Gemma 4, HyperFlow 6-step/Qwen3.8,
   HyperFlow 6-step/Gemma 4 at 0.1 MP; MP4s retained for PSNR/SSIM.
3. RDNA35 exact packing end-to-end: 289.1 s, 48.3 dB / 0.990 vs stock; slower.
4. HyperFlow REF2VA at 0.4 MP and 1 MP, with stock INT8 controls:
   1.47× / 1.54× faster, SSIM 0.861 / 0.890.
5. pi-H3 DWD 2-step and 4-step at 0.4 MP and 1 MP, with quality deltas.
6. TAEH3 end-to-end decode: works, 37.1 dB / 0.955 vs stock, ~10–12 s saved
   at 0.1 MP.
7. Sol-Attn drift audited and the 1 MP kernel shape measured (dense 88.2 s,
   Sol-Attn ~0.74–0.81 s; token_aug 128 vs 256).
8. 1 MP text-encoder matrix (Gemma 4 12B / Qwen3.5 9B / Gemma 4 E2B).

Still open:

1. `rocprofv3` kernel-class split. `rocprofv3` aborts inside the ComfyUI process
   with `LLVM ERROR: support is already registered for analysis:
   AnalysisName(PointerFlowAnalysisResult)`; the harness is ready, but a
   torch-profiler or a different ROCm version is needed.
2. W4A8/W6A8 GEMM microbench. INT8 vs BF16 was measured; the packed W4A8/W6A8
   kernels need their native weight layouts to be representative.
3. TAEH3 at 1 MP and TAEH3 on Ref2VA; only 0.1 MP FL2VA was measured.
4. 0.4 MP REF2VA DWD (2/4-step) and 0.4 MP HyperFlow+cache; the 1 MP versions
   are measured.
5. Human identity/wardrobe/audio review of DWD, HyperFlow and cache outputs.
6. A native HIP implementation of the best segmented pipeline; the current
   work is ComfyUI-based.

## 9. Lab control and reproduction

- Lab base: `/home/zardoz/riverflash-h3-lab/comfy-base` (port 8195).
- Lab PID file: `/home/zardoz/riverflash-h3-lab/comfy.pid`.
- Stable server is port 8189 and is never modified or stopped.
- No lab GPU job is started while `/queue` on 8189 reports a running job.

```bash
LAB=/home/zardoz/riverflash-h3-lab
cd "$LAB"

# 1. Build an exact graph through Riverfield's own resolver.
node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/build-graph.ts \
  --out "$LAB/workflows/example.json" --mode fl2va --frames 141 --mp 0.1 \
  --steps 8 --seed 42 --checkpoint int8

# 2. Start the isolated lab (refuses if :8189 is busy).
scripts/start_lab.sh

# 3. Run one graph and record History/ffprobe/ROCm samples.
python3 scripts/run_workflow.py --graph workflows/example.json \
  --label example-fl2va-141 --timeout 1200

# 4. Compare two outputs.
python3 scripts/compare_videos.py output-a.mp4 output-b.mp4 \
  --out results/compare-a-b --frames 1,3

# 5. Kernel-level profile (refuses if :8189 is busy).
scripts/profile_comfy.sh workflows/example.json example

# 6. Stop only the lab.
scripts/stop_lab.sh
```

`scripts/build-graph.ts` supports `--checkpoint int8|w6a8|hyperflow`,
`--clip`, `--key` (Platos key), `--profile build|production`, `--sla on|off`,
and `--ref`. `RIVERFLASH_TAEH3=1 scripts/start_lab.sh` selects the lab-only
tiny decoder.

---

## 2026-11-30 - H3-specialised INT8 GEMM audit (Pi-H3 DWD, gfx1151)

**Question.** Can the Pi-H3 DWD projections be made materially faster by replacing
comfy-kitchen's `gemm_wmma_kernel<MmaInt8,EpiRowwise,bf16,128,128,128,4,2>` with an
H3-specific kernel? The lab already contains one: `research/strix-halo-engine-lab/src/h3/gemm`
(W8A8 tensorwise + convrot-256, wave32 `v_wmma_i32_16x16x16_iu8`, 256-row/BN-column block
tiles, fused SwiGLU and q|k|v segment epilogues, int32 accumulation over the full K).

### 1. Dispatch map (measured, 124-frame stock INT8 graph, `h3gemm_shim.py` log probe)
Per DiT block and step, every projection reaches `comfy_kitchen.backends.hip.int8_linear`
with `convrot=1`, `convrot_groupsize=256`, **`weight_tiled=0`** (this install does not keep
resident weights in the tiled B order, so no de-tiling cost on a swap):
`qkv 21504x5376`, `out_proj 5376x7168`, `fc1 28672x5376`, `fc2 5376x14336`.
`fc2` arrives with `input_act="swiglu"` (the fused activation halves the row), so a plain
`int8_linear` swap cannot cover it without re-deriving the SwiGLU epilogue.
The p-H3 text encoder adds ~4.3k small calls at k=2048 (6144x2048, 2048x2048, 16384x2048,
2048x8192) once per submission.

### 2. Numerics (real checkpoint weights; 4 layers x 3 activation families)
`research/validate_h3_gemm.py`, weights from
`minimax_h3_ref2va_pruned_int8_convrot.safetensors`, shared float64 torch reference:

| pair | rel L2 | cosine |
|---|---|---|
| comfy-kitchen vs reference | 0.70% | 0.999976 |
| engine kernel vs reference | 0.89% | 0.999959 |
| engine kernel vs comfy-kitchen | 0.86% | 0.999964 |

Both sit on the bf16 output floor; there is no accuracy argument against the swap.

### 3. Per-shape speed (real weights, production row counts, BN forced 256)
| layer | N | K | ck ms / TOPS | engine ms / TOPS | ratio |
|---|---|---|---|---|---|
| qkv | 21504 | 5376 | 508.1 / 22.72 | 433.6 / 26.62 | **1.17x** |
| out_proj | 5376 | 7168 | 150.9 / 25.49 | 169.5 / 22.70 | **0.89x** |
| fc1 | 28672 | 5376 | 670.7 / 22.94 | 585.5 / 26.28 | **1.15x** |
| fc2 | 5376 | 14336 | 354.7 / 21.69 | 337.6 / 22.79 | 1.05x |

M=20687 (124 frames): qkv 1.27x, out 1.01x, fc1 1.17x, **fc2 0.84x**.
M=123188 (1 MP), fc1 only measured before the disk filled: 1.12x.
The engine kernel wins on the wide projections and loses on the narrow out-proj; its own
`plain_width()` picks BN=128 at these row counts, which gives up most of the qkv/fc1 margin
(1.04-1.09x at BN=128; `STRIX_H3_GEMM_BN=256` recovers it).

### 4. End-to-end (124-frame stock INT8 graph, same refs/seed)
| run | wall |
|---|---|
| comfy-kitchen (run 1) | 192.26 s |
| engine kernel, every interceptable shape, BN auto | 198.63 s (+3.3%) |
| comfy-kitchen (run 2) | 222.51 s |
| engine kernel, qkv+fc1 only, BN 256 | 216.26 s (**-2.8%**) |

So the best per-shape hybrid is worth **-2.8% to -3%** (in line with the per-call sums:
qkv -74.5 ms + fc1 -85.2 ms per block-eval x 100 block-evals = -16 s on 551.7 s).

### 5. Method warning
Two back-to-back runs of the *same* graph differed by 16% (192.26 vs 222.51 s). Single-run
deltas below ~5% are not evidence on this box; A/B work here needs interleaved ABBA repeats
and/or pinned clocks, and the +3.3% "regression" above should be read with that in mind.

### 6. Conclusion
The Pi-H3 DWD GEMM already runs at 21-26 TOPS (comfy-kitchen) against 22-27 TOPS for a
purpose-built H3 kernel, on a 59.4 TOPS part: the GEMM is not the soft spot, and the
remaining kernel-level headroom there is ~3% end-to-end. Attention is in the same position:
`sol_exact_kernel` is 185.5 s of the 490 s sampler, and comfy-kitchen's own Sol path
(1.72 s/call at S=49829, keep 0.3 / token_aug 256 / tail) is *faster* than h3-hip's Sol
implementation (2.13 s/call). A materially faster Pi-H3 DWD therefore requires either an
attention kernel >25% faster at identical routing/sampling, or a change of sampling schedule
or step count - not a GEMM substitution.

Artifacts: `research/libh3gemm.so` + `h3gemm_shim.cpp` (C ABI launcher),
`comfy-base/custom_nodes/riverflash-lab-nodes/h3gemm_shim.py` (env-gated: `RIVERFLASH_H3GEMM`,
`RIVERFLASH_H3GEMM_SHAPES`, `RIVERFLASH_H3GEMM_LOG`), `research/validate_h3_gemm.py`,
`research/compare_gemm_timing.py`, `research/h3gemm_cmp`, `research/bench_ck_gemm.py`.
