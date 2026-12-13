# Qwen4 quality-first revalidation — results

Run date: 2026-12-13, one resident Halogen 0.23.1 instance, one model start, fresh independent
`system` + `user` requests. Official Qwen4 thinking parameters (see `RUNTIME.md`) replace the
ComfyUI workflow sampling; the specialized system prompts, user prompts, media order and output
contracts are unchanged. `preserve_thinking` cannot leak a writer's reasoning because every
request has exactly two messages.

## Effective prompt evidence

`effective-prompt.json` plus `ref2va-high.txt` / `ref2va-xhigh.txt` record the exact native
template render for the Ref2VA fixture:

- roles `system`, `user`; zero tools; zero previous messages;
- user content order `image1`, `image2`, text; two vision blocks in order;
- authored Ref2VA system prompt byte-for-byte present;
- native template line `Reasoning effort is set to high.` / `... xhigh.`;
- assistant prefix `<|im_start|>assistant\n thinking`;
- HIGH and XHIGH are distinct native levels (the template maps request levels itself; the
  fallback `EFFORT_MAP` is not used because `template_format()` detects `low|high|xhigh|off`).

Runtime `/health` confirms `token_budget_covers_reasoning=true`,
`thinking_answer_room="max(1024, 15% of max_tokens)"`, `reasoning_effort_default="high"`,
template probe passed, prompt cache enabled.

## Revalidation (official profile)

| Task | Effort | Result | Reasoning / answer tokens | Latency |
|---|---|---|---|---|
| Ref2VA prompt | high | **rejected** by the spoken-dialogue contract (3 lines, line 1 rewritten, script/tag mismatch) | 348 / 924 | 19.8 s |
| Ref2VA prompt | xhigh | **rejected** by the spoken-dialogue contract (both lines have no speaker ID) | 3,510 / 1,115 | 50.8 s |
| LTX prompt | high | **rejected** by the LTX contract (9 sentences, contract 4–8) | 261 / 377 | 8.6 s |
| Studio design, open brief | high | **accepted**, valid JSON, 2 entities | 913 / 1,212 | 27.5 s |
| Studio design, locked gouache medium | xhigh | **accepted**, valid JSON, gouache/cold-press style, no live-action/3D | 2,665 / 1,582 | 46.2 s |
| Visual comparison (Akari vs Daichi candidate) | xhigh | **accepted**, structured findings with frame evidence | — | 129.1 s |
| Reference QA, correct candidate | xhigh | **verdict accept=true**, deterministic accept=true | 2,531 / 238 | 32.6 s |
| Reference QA, defective candidate (Daichi sheet labelled Akari) | xhigh | **verdict accept=false**, deterministic reject, grounded blocking defects (hair, wardrobe, eyes) | 2,070 / 340 | 28.3 s |

Reference QA is in `reference-qa/` and applies the deterministic `referenceQaAcceptance` to the
model verdict, so the pass/fail is not the model's own `accept` claim. The first attempt used an
inaccurate "four-view" intended description; the model correctly rejected both candidates for
the missing fourth view, which is why the focused rerun uses the sheet's real three-body-view
layout.

The earlier attempt archives (`attempt-1/`, `attempt-2/`) show the same Ref2VA/LTX failures and
the pre-fix text-phase `409` for reference QA.

## Decisions

- **Ref2VA stays on ComfyUI.** With HIGH and XHIGH the target model still mutates or mistags the
  verbatim dialogue; the contract rejects before any render. The dialogue guard is not relaxed.
- **LTX stays behind `RIVERFIELD_HALOGEN_LTX=0`.** The official profile is fast but still
  exceeds the 4–8 sentence contract.
- **Studio stays behind `RIVERFIELD_HALOGEN_STUDIO=0`** pending explicit quality approval, even
  though both open and locked designs now parse and satisfy the mandatory medium.
- **Reference QA, comparison, visual and continuity gates remain per-capability**, now with
  official Qwen4 parameters and deterministic acceptance for QA.
- No image or video generation was run for this validation.

## Audit fixes verified here

- Latin-script dialogue is not inferred as English; script-incompatible tags are rejected.
- Speaker attribution is rejected when it is ambiguous instead of guessed.
- GPU telemetry fails closed; container absence is verified from a successful listing; the
  final Halogen park happens immediately before the render submit.
- Text-phase leases are reentrant in one process (the previous 409 self-conflict is gone).
