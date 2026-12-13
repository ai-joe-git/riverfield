#!/usr/bin/env python3
"""Render the installed Qwen4 chat template for an exact messages payload.

stdin: JSON {tokenizer, system, user, images, efforts}
stdout: JSON {efforts: {high: {text, tokens, sha256, vision_blocks}, ...}}
No model is loaded; this is the tokenizer template only.
"""
import hashlib
import json
import sys

from transformers import AutoTokenizer


def main() -> int:
    payload = json.load(sys.stdin)
    tokenizer = AutoTokenizer.from_pretrained(payload["tokenizer"], local_files_only=True, trust_remote_code=False)
    content = []
    for _ in range(int(payload.get("images", 0))):
        content.append({"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}})
    content.append({"type": "text", "text": payload["user"]})
    messages = [
        {"role": "system", "content": payload["system"]},
        {"role": "user", "content": content},
    ]
    out = {}
    for effort in payload.get("efforts", ["high", "xhigh"]):
        text = tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=True,
            reasoning_effort=effort,
            preserve_thinking=True,
        )
        out[effort] = {
            "text": text,
            "tokens": None,
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "token_sha256": None,
            "vision_blocks": text.count("<|image_pad|>"),
            "reasoning_system_line": f"Reasoning effort is set to {effort}.",
            "authored_system_present": payload["system"] in text,
            "assistant_prefix": text[text.rfind("<|im_start|>assistant"):],
        }
    json.dump({"efforts": out}, sys.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
