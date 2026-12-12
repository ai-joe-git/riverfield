#!/usr/bin/env python3
"""Compute the MiniMax-H3 reference conditioning token budget without a GPU.

Reproduces exactly what `MiniMaxH3ReferenceToVideo` does before encoding:

1. resize each reference to the generation canvas (`ref_image_size=match`) or to
   a 2048-pixel short edge, never upscaling (`max`), rounded to 32 px;
2. `smart_resize` to a multiple of 32 within the Qwen pixel bounds;
3. patchify at 16 px with a 2x2 spatial merge -> one visual token per 32x32 px.

    python3 local/te-token-math.py --ref-image-size match --canvas 640x352 \
        --images out/history/.../input-image1.png ...
    python3 local/te-token-math.py --ref-image-size max --canvas 1280x704 --prompt-file prompt.txt

CPU only: reads PNG headers and, if `tokenizers` is installed, counts prompt
tokens with the same Qwen BPE vocabulary ComfyUI ships.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

CANVAS_MULTIPLE = 32
REF_IMAGE_SHORT_EDGE = 2048
PATCH = 16
MERGE = 2
FACTOR = PATCH * MERGE
MIN_PIXELS = 3136
MAX_PIXELS = 12845056


def image_size(path: Path) -> tuple[int, int]:
    """(height, width) from the PNG IHDR, no Pillow needed."""
    with path.open("rb") as f:
        head = f.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"{path} is not a PNG")
    width = int.from_bytes(head[16:20], "big")
    height = int.from_bytes(head[20:24], "big")
    return height, width


def reference_resize(h: int, w: int, mode: str, canvas_w: int, canvas_h: int) -> tuple[int, int]:
    if mode == "match":
        scale = min(1.0, math.sqrt((canvas_w * canvas_h) / (w * h)))
    else:
        scale = min(1.0, REF_IMAGE_SHORT_EDGE / min(w, h))
    tw = max(CANVAS_MULTIPLE, round(w * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
    th = max(CANVAS_MULTIPLE, round(h * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
    return th, tw


def smart_resize(h: int, w: int) -> tuple[int, int]:
    h_bar = round(h / FACTOR) * FACTOR
    w_bar = round(w / FACTOR) * FACTOR
    if h_bar * w_bar > MAX_PIXELS:
        beta = math.sqrt((h * w) / MAX_PIXELS)
        h_bar = max(FACTOR, math.floor(h / beta / FACTOR) * FACTOR)
        w_bar = max(FACTOR, math.floor(w / beta / FACTOR) * FACTOR)
    elif h_bar * w_bar < MIN_PIXELS:
        beta = math.sqrt(MIN_PIXELS / (h * w))
        h_bar = math.ceil(h * beta / FACTOR) * FACTOR
        w_bar = math.ceil(w * beta / FACTOR) * FACTOR
    return h_bar, w_bar


def tokens(h_bar: int, w_bar: int) -> tuple[int, int, int]:
    """(patch tokens into the vision tower, merged visual tokens, grid_h, grid_w)."""
    grid_h, grid_w = h_bar // PATCH, w_bar // PATCH
    merged = (grid_h // MERGE) * (grid_w // MERGE)
    return grid_h * grid_w, merged


def prompt_tokens(text: str) -> int | None:
    try:
        from tokenizers import Tokenizer, models, pre_tokenizers, decoders, Regex, AddedToken
    except Exception:  # noqa: BLE001 - optional
        return None
    base = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/comfy/text_encoders/qwen25_tokenizer")
    vocab = json.loads((base / "vocab.json").read_text())
    merges = []
    for line in (base / "merges.txt").read_text().splitlines():
        if line and not line.startswith("#version"):
            a, b = line.split(" ")
            merges.append((a, b))
    tok = Tokenizer(models.BPE(vocab=vocab, merges=merges, unk_token=None, fuse_unk=False))
    pattern = (r"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}|"
               r" ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+")
    tok.pre_tokenizer = pre_tokenizers.Sequence([
        pre_tokenizers.Split(Regex(pattern), behavior="isolated"),
        pre_tokenizers.ByteLevel(add_prefix_space=False),
    ])
    tok.decoder = decoders.ByteLevel()
    for s in ("<|vision_start|>", "<|image_pad|>", "<|vision_end|>", "<|im_start|>", "<|im_end|>",
              "<|endoftext|>", "<d>", "</d>", "<|cutoff|>"):
        tok.add_special_tokens([AddedToken(s, special=True)])
    return len(tok.encode(text).ids)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--images", nargs="+", required=True)
    parser.add_argument("--ref-image-size", choices=["match", "max"], default="match")
    parser.add_argument("--canvas", default="640x352", help="WxH of the generation, for `match`")
    parser.add_argument("--vlm-short-edge", type=int,
                        help="independent vision budget: resize the VLM copy to this short edge (no upscale)")
    parser.add_argument("--prompt-file")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    canvas_w, canvas_h = (int(v) for v in args.canvas.lower().split("x"))
    rows = []
    for name in args.images:
        path = Path(name)
        h, w = image_size(path)
        th, tw = reference_resize(h, w, args.ref_image_size, canvas_w, canvas_h)
        if args.vlm_short_edge:
            scale = min(1.0, args.vlm_short_edge / min(w, h))
            vw = max(CANVAS_MULTIPLE, round(w * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            vh = max(CANVAS_MULTIPLE, round(h * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            th, tw = vh, vw
        h_bar, w_bar = smart_resize(th, tw)
        patch_tokens, visual = tokens(h_bar, w_bar)
        rows.append({
            "image": path.name,
            "original": f"{w}x{h}",
            "resized": f"{tw}x{th}",
            "vlmBudget": args.vlm_short_edge or "same",
            "vision_input": f"{w_bar}x{h_bar}",
            "patch_tokens": patch_tokens,
            "visual_tokens": visual,
        })

    total_patch = sum(r["patch_tokens"] for r in rows)
    total_visual = sum(r["visual_tokens"] for r in rows)
    text_tokens = None
    template_tokens = None
    if args.prompt_file:
        text = Path(args.prompt_file).read_text()
        # one "<Picture N>: <|vision_start|><|image_pad|><|vision_end|>" prefix per image;
        # each prefix holds exactly one <|image_pad|> placeholder before expansion
        template = "".join(
            f"<Picture {i}>: <|vision_start|><|image_pad|><|vision_end|>"
            for i in range(1, len(rows) + 1)
        )
        text_tokens = prompt_tokens(text)
        template_tokens = prompt_tokens(template)
    out = {
        "refImageSize": args.ref_image_size,
        "canvas": f"{canvas_w}x{canvas_h}",
        "perImage": rows,
        "visualTokens": total_visual,
        "visionTowerTokens": total_patch,
        "promptTokens": text_tokens,
        "templateTokens": template_tokens,
        "sequenceTokens": (text_tokens + template_tokens + total_visual - len(rows))
                           if text_tokens is not None else None,
    }
    if args.json:
        print(json.dumps(out, indent=2))
        return 0
    print(f"ref_image_size={args.ref_image_size} canvas={canvas_w}x{canvas_h}")
    for r in rows:
        print(f"  {r['image']:<20} {r['original']:>10} -> {r['resized']:>10} "
              f"vision {r['vision_input']:>10}  patch {r['patch_tokens']:>6}  visual {r['visual_tokens']:>5}")
    print(f"  vision tower tokens {total_patch}   merged visual tokens {total_visual}")
    if text_tokens is not None:
        print(f"  prompt tokens {text_tokens} + template {template_tokens} "
              f"+ visual {total_visual} - {len(rows)} placeholders")
        print(f"  total sequence {out['sequenceTokens']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
