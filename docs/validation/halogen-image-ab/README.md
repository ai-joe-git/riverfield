# Downstream image/audio A/B validation

Each family is rendered twice with identical creative brief, reference images, diffusion
checkpoint, VAE, text encoder, seed, sampler, scheduler, resolution, steps and CFG:

- **original**: the app's ComfyUI graph with its autoregressive prompt node enabled;
- **native**: the same graph after the Halogen prompt is generated from the graph's exact
  system/user chain and the autoregressive branch is removed by `rewireImageTextBranch`.

The native graph is captured from the `Runner.submit` transform, hashed, and tested for
reachability from the image/audio save node. The original graph is captured the same way and its
effective prompt is read from the underlying ComfyUI history (`PreviewAny.text`).

Two fresh independent Qwen4 XHIGH reviewer contexts judge the candidates in random A/B order.
The reviewers never receive the backend name or the prompt. Their reports, the unblinding map,
the generated media, effective prompts, graph JSON and hashes, resource samples and latencies are
stored in each run directory.

## Results

| Family | Original score | Native score | Delta | Blocking | Original | Native end-to-end | Verdict |
|---|---|---|---|---|---|---|---|
| H3 Image | 25 | 23 | -2 | no | 327.3 s | 149.3 s (2.19×) | pass with warning |
| H3 Image Edit | 24 | 21 | -3 | no | 299.1 s | 260.5 s (1.15×) | **fail**, keep off |
| MOSS Turbo | 21 | 22 | +1 | no | 94.7 s | 64.5 s (1.47×) | pass |
| Flux3 Create Image | 22 | 24 | +2 | no | 204.4 s | 178.8 s (1.14×) | pass |
| Qwen Image 2.1 | 24 | 22 | -2 | no | 305.3 s | 275.3 s (1.11×) | pass with warning |
| Krea2 Style Reference | 22 | 24 | +2 | no | 167.8 s | 143.2 s (1.17×) | pass |
| SFX (prompt only) | 8 | 9 | +1 | no | 17.0 s | 4.3 s | audio review pending |

Scores are the sum of six 1–5 dimensions; the raw reviewers are authoritative.

### H3 Image

Original `23:15` is reachable from the image save node; the native graph has **no reachable
`TextGenerate` node**. The native prompt is a proper caption and preserves Akari's identity and
the room. The only warnings are neon signage outside the window (indistinct text) and a blurred
shape; the original reviewer found a faint handwriting-like mark. Enabled by default.

### H3 Image Edit

The graph has **no explicit system prompt**; the p-h3 checkpoint uses a learned template. The
first native attempt answered the edit instruction conversationally ("Done. The two additions
have been applied…"). A replacement system instruction now asks for a target-image description,
and the conversational answer is rejected. The rerun produced a valid description, but the
reviewer found a background tone shift and a robe that hides the slip dress in side/rear views.
The original keeps the background and dress. This is a genuine preservation failure, so the
branch stays off (`RIVERFIELD_HALOGEN_IMAGE_H3_EDIT=0`). No semantic-equivalence claim is made
with the learned checkpoint template.

### MOSS Turbo

Original `18:11` is reachable; the native graph has none. Native scores one point higher and is
1.47× faster. Warnings concern the curved roof reading as angular and inconsistent wheel sizes.
Enabled for MOSS Turbo only (`RIVERFIELD_HALOGEN_IMAGE_MOSS`); MOSS Image and Jib Mix remain
separate flags.

### SFX

The graph has no explicit system prompt; the instruction and user text are concatenated. The
original prompt carried a stray leading `8` artifact; the native prompt is clean and covers all
seven requirements. Both generated an 8.0 s, 44.1 kHz stereo file (original RMS -23.6 dBFS,
native -27.5 dBFS). Qwen4 cannot hear audio, so only the prompt path was reviewed; the audio
files and measurements are saved for an audio-capable or human pass. The branch stays off.

### Flux3 Create Image

Original `18:11` is reachable; native has none. Native scores two points higher and is 1.14×
faster. One unexplained wire-like artifact is recorded as a warning. Enabled
(`RIVERFIELD_HALOGEN_IMAGE_FLUX3`).

## Prompt sources

- `explicit-system+user`: H3 Image, H3 Image Edit MiniMax, MOSS, Flux3, Qwen.
- `replacement-system+user`: H3 Image Edit (no explicit graph system prompt).
- `graph-combined-instruction`: Krea2 and SFX, where the graph concatenates the instruction and
  the user text.

Only the graph text is preserved for `graph-user-only`/combined nodes; the checkpoint's learned
template behavior is not reproduced and semantic equivalence is not claimed.

## Runtime

Native text generation runs on the persistent Halogen instance; the render runs after a verified
Halogen stop and ComfyUI model handoff. Every family records the ordered reference hashes, the
effective Qwen4 request parameters, reasoning/answer tokens, graph hashes, media hashes and
resource samples. No video was generated and no diffusion-conditioning node was changed.


## Decisions

Enabled by default after this pass:

- `RIVERFIELD_HALOGEN_IMAGE_H3` — H3 Image (warning: indistinct neon signage).
- `RIVERFIELD_HALOGEN_IMAGE_MOSS` — MOSS Turbo.
- `RIVERFIELD_HALOGEN_IMAGE_FLUX3` — Flux3 Create Image.
- `RIVERFIELD_HALOGEN_IMAGE_QWEN` — Qwen Image 2.1 (warning: amber eyes less legible).
- `RIVERFIELD_HALOGEN_IMAGE_KREA2` — Krea2 Style Reference.

Kept off:

- `RIVERFIELD_HALOGEN_IMAGE_H3_EDIT` — preservation failure (background shift, robe hides
  the slip dress in side/rear views) at -3 reviewer points.
- `RIVERFIELD_HALOGEN_IMAGE_H3_MINIMAX` — not render-validated.
- `RIVERFIELD_HALOGEN_IMAGE_MOSS_IMAGE`, `RIVERFIELD_HALOGEN_IMAGE_MOSS_JIB` — not
  render-validated separately.
- `RIVERFIELD_HALOGEN_IMAGE_KREA2_STYLES` — not render-validated separately.
- `RIVERFIELD_HALOGEN_IMAGE_SFX` — prompt path validated; audio quality still needs an
  audio-capable review. The original prompt also carries a stray leading `8` artifact.

`RIVERFIELD_HALOGEN=0` disables every branch, including the image/audio master gate.
