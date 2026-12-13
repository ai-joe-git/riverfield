# Installed Halogen 0.23.1 — Qwen4 thinking and budget audit

## Official source

Qwen/Qwen4-35B-A3B model card, “API Usage” and “Best Practices”:

- Thinking mode: `temperature=1.0`, `top_p=0.95`, `top_k=20`, `min_p=0.0`,
  `presence_penalty=0.0`, `repetition_penalty=1.0`.
- Non-thinking mode: `temperature=0.7`, `top_p=0.80`, `top_k=20`, `min_p=0.0`,
  `presence_penalty=1.5`, `repetition_penalty=1.0`.
- `reasoning_effort`: `xhigh`, `high` (default), `low`, `off`.
- `preserve_thinking` is enabled by default.
- Recommended separate capacity when the framework supports it: 262,144 reasoning tokens and
  131,072 final-response tokens within 1M context.

Unsloth and Quat3rnion publish the same recommended thinking parameters; Quat3rnion confirms
the HT4 checkpoint, IQ4_NL table, embedded 1207 MTP head, vision tower and `HALOGEN_CK_OVERLAY=none`.

## Installed runtime implementation

`/halogen/tools/serve_api.py` in `halogen-flash-server:0.23.1`:

| Control | Behaviour |
|---|---|
| `reasoning_effort` | Top-level or `chat_template_kwargs`; mapped through the template’s native levels. `/health.reasoning_effort_values` and the startup log report `low|high|xhigh|off`; default `high`. |
| `enable_thinking` | Template switch. `false` is equivalent to `off`; it is not the default in our requests. |
| `preserve_thinking` | Passed to the native template; default true. Fresh requests contain no prior assistant reasoning. |
| `max_tokens` | Total generation budget for reasoning + final answer. |
| `max_thinking_tokens` | Reasoning cap passed to the engine. Aliases: `thinking_budget_tokens`, `thinking_budget`, `thinking_token_budget`, `reasoning.max_tokens`, `thinking.budget_tokens`. |
| `thinking_answer_room` | Server-side final-answer reservation; default `max(1024, 15% of max_tokens)`. It is a server default (`HALOGEN_THINKING_ANSWER_ROOM`), not a request field. |
| `preserve_thinking` | Retains reasoning in multi-turn history; Riverfield sends no history, so it cannot transfer a writer’s reasoning into a reviewer request. |
| Answer termination | Engine end-of-turn guard, `finish_reason`, and the template’s native `</think>`/assistant prefix. |
| Reasoning accounting | `usage.completion_tokens_details.reasoning_tokens`; final-answer tokens are `completion_tokens - reasoning_tokens`. |
| Sampling | `temperature`, `top_p`, `top_k`, `min_p`, `presence_penalty`, `repetition_penalty`, `seed` are implemented; `n` is accepted and ignored. |
| MTP | Embedded 1207 MTP head is the default drafter; it does not alter the sampled distribution. |

## Effective prompt evidence

`effective-prompt.json` records the exact HTTP payload and the native template render for the
Ref2VA fixture at HIGH and XHIGH:

- payload roles: `system`, `user` only;
- zero tool definitions and zero previous messages;
- user content order: `image1`, `image2`, `text`;
- two `<|vision_start|><|image_pad|><|vision_end|>` blocks in order;
- authored Ref2VA system prompt is present byte-for-byte;
- native template prefixes a separate system line `Reasoning effort is set to high.` or
  `Reasoning effort is set to xhigh.`;
- assistant prefix is `<|im_start|>assistant\n thinking` (thinking enabled);
- HIGH and XHIGH are distinct native levels, not aliases of the fallback server map. The
  installed template’s `template_format()` detects the native levels `low|high|xhigh|off` and
  maps request `high` to native `high`, `xhigh` to native `xhigh`.

The effective token sequence is not exposed as IDs by the API; the validation records the
server’s `usage.prompt_tokens` for the same request, plus the rendered-text SHA-256.
