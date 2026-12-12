# Video arm A: system freeze at the high-resolution conditioning stage

2026-12-12/13. Arm A of the four-arm comparison (original text-encoder policy, native
conditioning) was launched on the real DWD UltraFrame 2+1 graph at the frozen settings
(640×352 → 1280×704, 56 frames, seeds 4015/4016, euler, 2+1 Fast 3 steps). It froze the whole
desktop during the high-resolution conditioning node and was killed from the resource manager
together with the terminal. No video was produced. This document records exactly where it
stopped and why the remaining three arms were not attempted.

## 1. The parity gate had passed

Before the video work, one conditioning-only request re-ran the custom VLM node in `same`
mode on the 1280×704/209-frame workload with the consolidated W4A8 + selective-donor policy:

- complete conditioning `[1, 8852, 5120]` fp32, finite;
- against `out/bench/arms/cond-highres.pt` (native node, earlier run): **cosine 1.0,
  relative L2 0, max abs 0, per-token minimum 1.0, token 0 identical, metadata equal** —
  bitwise identical;
- the four reference latent hashes are the ones already stored for 768 and 512
  (`9fc4ce9f…`, `cfa633e5…`, `0b737d22…`, `905eb9eb…`), so native max, 768 and 512 share
  byte-identical latents;
- encode 240 071 ms, 497 modules cleared, kernel probe
  `comfy_kitchen.backends.hip.w4a8_int8_linear` on HIP 7.16.26385.

Evidence: `forensics/it006/bench/20261213-parity/`. The conditioning artifact is
`out/bench/vlm/cond-A2-native-max-20261213.pt`.

## 2. Where arm A stopped

From the worker log, in order:

| phase | measurement |
|---|---|
| node 13 low-res conditioning (480–640 px refs) | 4 VAE encodes 0.6–0.9 s, text encode 71 510 ms |
| stage-1 sampler | **45 352 ms** |
| latent upscale (node 19) | **7 211 ms** |
| node 14 start, 1280×704×56 | `mem_alloc=40 294 MB`, `mem_reserved=44 198 MB` |
| four reference VAE encodes at `ref_image_size=max` | 5 238 / 5 406 / 5 000 / 8 150 ms, `peak_alloc=42 851 MB` |
| high-resolution text encode | **froze here** — nothing after it |

The worker log simply stops after the fourth reference image line: the next operation is the
Qwen/PLATO encode at `max` resolution, with the DiT already resident (40 GB) and 23 GB of
text-encoder weights plus the vision activations on the same unified memory. On this APU that
is shared with system RAM, which is why the desktop became unresponsive rather than the
process dying cleanly. The runner's 2 s sampler never recorded a sample: it was killed with the
terminal.

**Arm A runs the original text-encoder policy** (`RIVERFIELD_TE_QUANTIZED_MM`,
`RIVERFIELD_TE_W4A8_PREFILL`, `RIVERFIELD_TE_SELECTIVE_DONOR` all unset). The freeze is therefore
a property of the baseline pipeline at this footprint, not a consequence of the new policy.

## 3. Consequence

The four-arm comparison at 1280×704 × 56 frames with `ref_image_size=max` cannot be executed
safely on this machine: the first arm, the control, already takes the system down before any
optimisation is involved. That matches the historical W3 high-resolution incident.

Arms B, C and D were not started — there was no safe baseline to compare against, and a
reduction of the vision budget (C, D) would also have reduced the very memory that caused the
freeze, which would have confounded the comparison.

Options, all requiring explicit authorization:

1. **Smaller high-resolution stage.** Keep the 2+1 structure and `ref_image_size=max`, but run
   stage 2 at 832×480 or 640×352 with 22–39 frames. Conditioning memory then stays near the
   measured 24 GB instead of 43 GB.
2. **Reference budget on the high-res node only** (`vlm_ref_size=512`) even for the control
   arm, to keep the footprint comparable — but that changes the control's meaning.
3. **Free the DiT during conditioning** (sequential loading) if the pipeline can be
   restructured; that is a pipeline change, not a policy one.

Until one of those is chosen, no video-quality claim exists for any arm.

## 4. State

Diagnostics removed, registry node pack restored, worker restarted with no diagnostic switch,
production patches installed and inert, baseline green, no lease, tunnel up. Raw log excerpt:
`forensics/it006/bench/20261213-video-abort/stages-before-freeze.txt`.
