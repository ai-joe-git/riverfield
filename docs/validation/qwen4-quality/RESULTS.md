# Qwen4 quality-first revalidation — results

Run date: 2026-12-13. One resident Halogen 0.23.1 instance per batch, one model start, fresh
independent `system` + `user` requests. The official Qwen4 thinking parameters (see `RUNTIME.md`)
replace the ComfyUI sampling; the workflow's system prompts, user prompts, media order and output
contracts are unchanged. Every request has exactly two messages, so no writer reasoning can leak
into a reviewer.

## 1. Ref2VA prompt writer — resolved

The user message now carries Riverfield's authoritative dialogue metadata: character name,
reference picture, subject label, stable speaker ID, authored language, exact spoken text and
spoken order. The validator checks the speaker ID and the subject/picture attribution, not just
the words.

| Effort | Result | Reasoning / answer | Latency |
|---|---|---|---|
| HIGH | **accepted** | 270 / 1,158 | 21.6 s |
| XHIGH | **accepted** | 2,587 / 1,116 | 45.9 s |

Both answers use `<Subject 1> (S1)` and `<Subject 2> (S2)` immediately before their `<d>` blocks.
Raw candidates: `ref2va-metadata/high.candidate.txt`, `xhigh.candidate.txt`; accepted text in
`high.txt`, `xhigh.txt`; the metadata block and budgets are in `results.json`.

Earlier failures (before the metadata block) are in `attempt-1/` and `attempt-2/`.

## 2. LTX prompt writer — resolved with one bounded correction

The LTX sentence counter was checked against the actual output: it was genuinely nine sentences.
The writer now allows **one** format-only correction for a `4-8 sentences, found N` failure, then
revalidates the corrected answer. Other contract failures are not retried.

| Effort | First answer | Corrected answer | Reasoning / answer | Latency |
|---|---|---|---|---|
| HIGH | rejected (9 sentences) | **accepted** (6–7 sentences) | 172 / 331 | 14.7 s |
| XHIGH | **accepted** first pass (6 sentences) | not needed | 198 / 366 | 7.2 s |

Every raw candidate is saved separately in `ltx/` (`high.candidate-1.txt`,
`high.candidate-2.txt`, `xhigh.candidate-1.txt`). The validator error is only in `results.json`.
LTX is now native by default.

## 3. Studio writer — screenplay, repair, revision and design

| Mode | Result | Reasoning / answer | Latency |
|---|---|---|---|
| Outline, 60 s commission | 3 scenes, 9 shots, `validateScreenplay` clean, 60/60 s | 4,026 / 3,518 | 83.0 s |
| Repair one blocking defect | first scene action restored | 146 / 2,211 | 13.9 s |
| Revise one scene | 4 shots, same schema | 1,729 / 1,079 | 28.0 s |
| Design QA on a design with a removed fixture | verdict `pass`, 2 findings (missing fixture + sound palette noted as non-blocking) | 10,762 / 436 | 126.0 s |
| Design patch | 2 patches (`settings[GREENHOUSE].fixtures`, `style`) | 588 / 251 | 10.4 s |
| Design adjudication | `confirmed` | 296 / 49 | 5.9 s |
| Full design repair | 3 entities, 2 settings, 1 prop | 1,217 / 1,076 | 31.4 s |

The commission explicitly asks for **no spoken dialogue**; the outline correctly produced silent
beats with native sound design. Creative differences from Qwen3.5 are not treated as failures.
Studio text is now native by default with the harness/ComfyUI fallback.

## 4. Independent reviewers

Visual observation, intent comparison and senior continuity are recorded in `reviewers/`. The
comparison user message states only the intended scene and the independent observation of the
candidate; it does not name the expected defect. Continuity receives the baseline it must
challenge with evidence aliases.

- **Visual observation**: valid JSON on the supplied candidate sheet.
- **Comparison**: 10 findings, all classification `confirmed`; the reviewer independently
  identified the male character, short hair, dark eyes, white shirt and black trousers against the
  intended Akari. The user message never named the defect.
- **Senior continuity**: valid schema, one `insufficient_evidence` finding, the baseline
  disposition `challenges`, and a `request_targeted_evidence` correction plan. The reviewer
  refused to call a wardrobe change a confirmed contradiction without a transition or closing
  frame, which is the required independent behavior.

See `reviewers/results.json` for the verdicts, reasoning/answer consumption and per-reviewer
checks.

## 5. Image and audio prompt branches

`image-branches/` runs each migrated branch's exact system/user prompt on Halogen and applies its
output contract, without submitting an image or audio render.

| App | Family | Result | Reasoning / answer | Latency |
|---|---|---|---|---|
| H3 Image | h3-image | accepted, JSON `expanded_caption` | 742 / 497 | 17.0 s |
| H3 Image Edit | h3-image-edit | accepted | 249 / 220 | 7.8 s |
| H3 Image Edit MiniMax | h3-image-edit-minimax | accepted, JSON `expanded_caption` | 7,131 / 376 | 94.4 s |
| MOSS Image | moss | accepted | 76 / 264 | 4.1 s |
| MOSS Turbo | moss | accepted | 114 / 419 | 8.1 s |
| MOSS Turbo Jib Mix | moss | accepted | 114 / 419 | 7.4 s |
| Create Image (Flux3) | flux3 | accepted | 107 / 277 | 5.0 s |
| Qwen Image 2.1 | qwen-image | accepted | 1,456 / 603 | 22.4 s |
| Style Reference (Krea2) | krea2 | accepted | 63 / 205 | 3.5 s |
| Styles (Krea2) | krea2 | accepted | 63 / 205 | 3.2 s |
| SFX | sfx | accepted | 13 / 115 | 2.2 s |

The graph rewiring itself is covered by `test/image-text-branches.test.ts`: every family's AR node
and private support nodes are removed, the diffusion/audio consumer receives the final prompt, and
samplers, conditioning, VAE and upscalers remain untouched. The test also checks the exact system
and user chains and the ordered reference inputs.

The families were subsequently rendered A/B and reviewed blind with Qwen4 XHIGH. See
`docs/validation/halogen-image-ab/README.md`: H3 Image, MOSS Turbo, Flux3, Qwen Image and Krea2
Style Reference are enabled; H3 Image Edit and the unvalidated variants remain off; SFX's prompt
path is validated but its audio awaits an audio-capable review.

## Decisions

- Ref2VA, LTX and Studio are native by default; every failure still falls back to the existing
  path or rejects before a render.
- Image/audio prompt branches keep their master and per-family gates off.
- Only final `message.content` reaches prompt consumers; reasoning tokens are recorded separately.
- No image or video rendering was performed for this validation.
