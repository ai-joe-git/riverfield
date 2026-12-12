# VLM-budget conditioning: three configurations measured

Run 2026-12-12 on the consolidated production patches (W4A8 matmul, forced-cast gate,
selective donor), 1280×704, 209 frames, `ref_image_size=max`, four SHA-verified references.
No DiT, no sampler, no upscaler, no decode. Production worker restored afterwards with the
patches installed and inert.

## 1. Installer hardening first

`local/patch-te-quantized-prefill.py` is transactional now: both patches are preflight
dry-run before either file is written; any failure restores every target byte-for-byte; the
backups carry a sidecar with the source hash, and a stale backup is archived as
`.stale-<timestamp>` instead of overwriting newer upstream source; `--revert` restores only
when the live file still matches the recorded patched hash, otherwise it refuses; `--check`
never writes; a partial or damaged marker set is detected and reported (and a plain install
repairs a partial one). `local/test-te-installer.py`: 10/10, including the stale-backup case
and an injected failure that must leave both files untouched.

The run used the production patches only. Diagnostics (dispatch probe, kernel probe, layer
timing, conditioning dump) were installed on top, separately, and removed afterwards.

## 2. Configurations and results

| | A native max | B short edge 768 | C short edge 512 |
|---|---|---|---|
| `vlm_ref_size` | `same` | `768` | `512` |
| reference VAE input | 1440², 1440², 1920×1088, 1440² | same | same |
| VLM input | same as VAE | 768², 768², 1344×768, 768² | 512², 512², 896×512, 512² |
| vision tokens in the sequence | 8 123 | 2 744 | 1 224 |
| text tokens | 729 | 729 | 729 |
| language-model sequence | **8 852** | **3 473** | **1 953** |
| encode event | 242 515 ms | 82 716 ms | 39 125 ms |
| language-model layer sum | 94 487 ms | 32 923 ms | 16 683 ms |
| vision tower calls | 36.8 / 36.1 / 37.2 / 36.9 s | 9.9 / 10.3 / 18.8 / 10.0 s | 4.4 / 4.8 / 8.6 / 4.6 s |
| complete wall | 278.6 s | 114.9 s | 72.4 s |
| peak allocated | 24 017.8 MB | 21 076.0 MB | 21 076.0 MB |
| RAM free minimum | 79 865 MB | 87 949 MB | 84 883 MB |
| GTT maximum | 26 450 MB | 23 444 MB | 22 618 MB |
| worker RSS maximum | 20 148 MB | 16 436 MB | 17 189 MB |

All three: fp32 conditioning, finite, `attention_mask` length equal to the sequence with no
masked rows, modality tags summing to the sequence, and the **same token-0 sink** (norm
16 043.8, 5 118 distinct values) as the stored native artifact.

W4A8 dispatch: `comfy_kitchen.backends.hip.w4a8_int8_linear` on HIP 7.16.26385, recorded for A
(rows 8 852) and for B (rows 3 473); the kernel probe is once per process and B/C shared one
process, so C has no second probe line. Every request re-applied the policy
(`modules=497 cleared=497` in each run).

## 3. Reference latents

Captured at the node, after `vae.encode`, as sha256 of the full latent tensor:

| ref | VAE input | shape | dtype | B sha256 | C sha256 |
|---|---|---|---|---|---|
| 1 | 1440×1440 | `[1,24,1,90,90]` | fp32 | `9fc4ce9f71f15a9b…` | identical |
| 2 | 1440×1440 | `[1,24,1,90,90]` | fp32 | `cfa633e5b65776b2…` | identical |
| 3 | 1920×1088 | `[1,24,1,68,120]` | fp32 | `0b737d22e7b17e40…` | identical |
| 4 | 1440×1440 | `[1,24,1,90,90]` | fp32 | `905eb9ebdd614768…` | identical |

B and C are byte-identical, including order. A ran before the latent probe existed, so its
latent hashes were not captured; its logged VAE inputs, latent shapes and ordering are the
same as B/C, and the VAE path is untouched by `vlm_ref_size`, but this is an argument, not a
measurement, and it is reported as such.

## 4. What was not obtained, and why

- **A's conditioning tensor was lost.** It was written, and then overwritten by run B before
  being copied, because the dump path was a single file. The comparison of the custom node in
  `same` mode against the stored native artifact (`out/bench/arms/cond-highres.pt`) is
  therefore limited to the contract: identical sequence length (8 852), identical reference
  dims and ordering, identical token-0 sink, identical modality split (8 123 + 729), and one
  successful output. A tensor-level comparison needs one more authorized request and a
  per-configuration dump path.
- **An aborted attempt.** A first submission of configuration B used `--timeout 60` by
  mistake and was cancelled by the runner after 60 s, producing no conditioning
  (`out/diagnostics/te-baseline-20261212-225025`). B was then run properly. It is recorded
  here rather than omitted.

## 5. No quality statement

The three configurations intentionally change the conditioning representation. Cosine
similarity across different `vlm_ref_size` values is not a quality criterion and is not
reported. B and C have different sequence lengths by construction (3 473 vs 1 953), so their
conditioning tensors are not comparable elementwise at all.

Evidence: `forensics/it006/bench/20261212-vlm-budget/` (logs for A and B/C, run verdicts,
sample series, latent hash lines); artifacts `out/bench/vlm/cond-B-768.pt` and
`cond-C-512.pt` (git-ignored, local).
