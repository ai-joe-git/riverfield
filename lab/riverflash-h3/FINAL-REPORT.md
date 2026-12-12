# RiverFlash H3 — corrected canonical benchmark and engine findings

This report supersedes the earlier chef-prompt and cache/TAEH3 conclusions.
Those runs were invalid for the requested acceptance decision and are not used.

## 1. Canonical benchmark contract

The canonical scene is Riverfield history `20261127-024704232-39e0`:

| Field | Value |
|---|---|
| Scene | `suite-404-s01e03-sc01`, “One Key, Two Names” |
| Prompt | exact enhanced Ref2VA prompt from the history entry, 4,713 chars |
| References | Akari, Daichi, Reiko, Kuroda, Suite 404 lobby master (5 images) |
| Frames | 362 at 24 fps, 15.083 s |
| Seed | `27385272322774` |
| Text encoder | `p-h3-image_text_encoder_int8_convrot` (4.8 GB) |
| VAE | `minimax_h3_lynnreal_light_vae_int8_convrot` |
| Resolution | native 0.4 MP and native 1 MP, no upscaling |
| Audio | native H3 audio; no replacement |

The earlier benchmark used a chef prompt and a different seed. That is
**invalid** and is discarded. The earlier “stock” canonical control also used
`HyperFlowSigmas` by mistake; the corrected control uses the original
`BetaSamplingScheduler` (`alpha 0.5`, `beta 0.7`).

No TAEH3 or other approximate preview decoder is used anywhere in this report.

## 2. Canonical 0.4 MP REF2VA matrix

Same prompt, five references, seed, 362 frames and VAE for every row.

| Variant | Steps | Full prompt | Sampling | Speedup vs stock |
|---|---:|---:|---:|---:|
| stock INT8 ConvRot | 8 | **1546.7 s** | 1179 s | reference |
| HyperFlow INT8 | 8 | 1420.0 s | 1098 s | 1.09× |
| HyperFlow INT8 | 6 | 1124.8 s | 747 s | 1.38× |
| HyperFlow INT8 | 4 | **816.7 s** | 445 s | **1.89×** |
| pi-H3 DWD 4-step | 4 | 913.5 s | 786 s | 1.69× |
| pi-H3 DWD 2-step | 2 | **551.7 s** | 408 s | **2.80×** |

These are model/schedule changes, not pure runtime-kernel speedups. The stock
control is the reference; HyperFlow and DWD gain by changing checkpoint and/or
step count.

## 3. Canonical 1 MP production run

pi-H3 DWD 2-step, same prompt/references/seed/362 frames/VAE, native 1 MP:

```text
Full prompt: 1809 s (30:09)
Attention:   S=123188, 70% sparse, 100 calls
Output:      362 frames, 15.083 s, native 1 MP, with audio
```

Visual inspection at 1 s, 5 s and 12 s shows:
- Akari, Daichi, Reiko and Kuroda are present with stable identity.
- The key handoff and Suite 404 signage are readable.
- No duplicated speaking characters in the inspected frames.
- Minor prompt deviations remain (e.g. two suitcases at the opening).

Audio transcription of the 1 MP output recovers all four intended lines:

```text
I booked the quiet room.
I booked the same quiet room.
Suite 404. One key. Two names.
Then tonight, quiet is shared.
```

This is a genuine production-quality candidate, but it is a **2-step distilled
model**, not stock H3. It must be accepted as a model change, not as a runtime
optimization of the stock model.

## 4. Visual and audio validation

Contact sheets are in:

```text
results/final-visual/         0.4 MP, six variants
results/final-visual-1mp/     1 MP DWD 2-step
```

Whisper large-v3 transcription on the 0.4 MP outputs:

| Variant | Recognized dialogue |
|---|---|
| stock INT8 | all four lines correct |
| HyperFlow 4 | “sacred room”, “quiet white room”, “Suto 4-4” — degraded |
| HyperFlow 6 | “quite room”, “Suvye 444” — degraded |
| HyperFlow 8 | lines merged/garbled |
| pi-H3 DWD 2 | all four lines correct |
| pi-H3 DWD 4 | all four lines correct |

Visual observations:
- Stock: mostly coherent with the enhanced prompt, but Daichi’s face/wardrobe
  drifts (sunglasses in the 12 s frame) and a faceless background figure appears.
- HyperFlow 4/6/8: coherent compositions but background duplicates and degraded
  dialogue intelligibility.
- DWD 2/4: stable speaking cast, clean key handoff, correct dialogue; DWD 2 is
  the fastest and visually comparable to DWD 4.
- PSNR/SSIM against stock are low for DWD precisely because the stock and DWD
  clips are different; they are not a quality verdict. The visual/audio review
  is the acceptance signal.

## 5. Accurate execution breakdown

`rocprofv3` is not usable inside this ComfyUI process:

```text
LLVM ERROR: support is already registered for analysis:
AnalysisName(PointerFlowAnalysisResult)
```

A lab-only `torch.profiler` arm around `CFGGuider.sample` produced a 44 MB
Chrome trace for one canonical 0.4 MP / 362-frame DiT evaluation. Kernel totals:

| Kernel class | Time | Share | Calls |
|---|---:|---:|---:|
| `gemm_wmma_kernel<MmaInt8, EpiRowwise, …>` | 101.18 s | 48.6% | 200 |
| `sol_exact_kernel` | 65.62 s | 31.5% | 50 |
| Sol prep/reduce/token/route | ~20.6 s | 9.9% | 50 each |
| copy/cast/elementwise | ~8.8 s | 4.2% | — |
| RMS/RoPE/layer-norm/softmax | ~4.3 s | 2.1% | — |
| other | ~7.5 s | 3.6% | — |

The real ConvRot INT8 path is `comfy::hip_backend::gemm_wmma_kernel` with
`MmaInt8` and `EpiRowwise`, not a generic `int8_linear` call. The attention is
the HIP `sol_exact_kernel`, with small routing/prep overhead. This is the
accurate baseline the next kernel work must beat.

At 0.4 MP the DiT is roughly **half INT8 WMMA GEMM and 40% Sol-Attn**, with
norm/RoPE/copies in single digits. At 1 MP the attention share grows with the
packed sequence; the 1 MP DWD run uses S=123188 with 70% sparsity.

## 6. Sol-Attn configuration audit

| Location | `tail` | `token_aug` |
|---|---|---:|
| `INSTALL-LOCAL.md` | `True` | 128 |
| `README.md` | `False` | 256 |
| Installed `sla/patch.py` | **True** | **256** |
| `local/patch-h3-sla-solattn.py` | **False** | **0** |

At S=39,924, H=56, D=128, BF16, topk=0.2:

```text
dense SDPA                  88,248.9 ms
sol tail=True, aug=0           738.9 ms
sol tail=True, aug=128         796.1 ms
sol tail=True, aug=256         811.6 ms
sol tail=False, aug=0          740.9 ms
```

`tail=False` loses global context (cosine 0.46 vs 0.685). `tail=True,
token_aug=128` is ~2% faster than 256 with the same error and cosine. The
canonical setting should be `tail=True, token_aug=128`; the installed 256 is a
real, small inefficiency. The versioned patch must be corrected to reproduce
the installed file.

## 7. Rejected optimizations

- **TAEH3**: excluded. Approximate preview decoder; not production VAE.
- **INT8/HyperFlow + h3_cache**: visually degraded (blurry, temporal errors) and
  not acceptable despite attractive SSIM. Not used in the canonical matrix.
- **RDNA35 exact layout**: 1.26× kernel gain but 1.46× slower end-to-end at
  0.1 MP; not deployed.
- **Synthetic INT8 vs BF16 microbench**: not a substitute for the real ConvRot
  path; the torch trace above is the authoritative measurement.

## 8. Native-engine assessment

- **h3-hip.c**: strongest reusable HIP kernel set (INT8 WMMA, Sol-Attn, VSA,
  TAEH3, fast VAE, resident worker). Its monolithic long sequence is slower
  per output second than Riverfield’s segmenting; reuse kernels, not schedule.
- **strix-halo-engine-lab**: fast 6-step/sparse/fast-VAE path; no documented
  Ref2VA parity. Useful for fused VAE and scheduling ideas.
- **Gufo**: H3 is FL2VA-only; not a full Director/Ref2VA foundation.
- **RDNA35**: exact H3 layout but not an end-to-end win at the measured size.

The immediate best production path on the existing stack is the pi-H3 DWD
2-step REF2VA model with the production lightweight VAE: 2.80× at 0.4 MP and
30:09 for a 15 s native 1 MP scene, with correct dialogue in the inspected
output. It is a model change, not a stock-runtime optimization.

## 9. Next engineering steps

1. Implement a native HIP INT8 WMMA + Sol-Attn runtime for the segmented
   Director loop, reusing h3-hip kernels; target the 48.6% GEMM + 31.5%
   attention split measured above.
2. Replace the Python sampler/attention launch path with a persistent runtime:
   cache text embeddings and reference latents for identical conditioning,
   keep the DiT resident across segments, and capture the repeated block graph
   with HIP graphs where shapes are static.
3. Tune the real ConvRot INT8 kernels (tile sizes, epilogue fusion, activation
   quantization, QKV/RoPE fusion) against the actual `gemm_wmma_kernel` path,
   not synthetic GEMMs.
4. Profile the production VAE decode kernel-by-kernel and compare lynnreal light
   vs lightvae lite vs full VAE; keep the full VAE as the quality reference.
5. Add audio/lip-sync gating to acceptance: ASR transcript match plus human
   audiovisual review, not PSNR/SSIM alone.
6. Run the same canonical matrix at 1 MP for HyperFlow and stock only if a
   production decision requires it; DWD 2-step is already the measured 1 MP
   candidate.
