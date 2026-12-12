#!/usr/bin/env python3
"""Add opt-in diagnostics to MiniMaxH3ReferenceToVideo reference conditioning.

This is the stage that was running when W3 failed: the high-resolution
`ref_image_size=max` node encodes every reference image through the VAE and
then runs the text encoder, retaining all resized images and all reference
latents until the node returns. The diagnostics log one line per reference
and one for text conditioning: input/effective dimensions, shapes, devices,
dtypes, encode/sync times, memory before/after and retention.

Enabled by RIVERFIELD_H3_CONDITION_DIAG=1 or RIVERFIELD_SLA_DIAG=1. In
diagnostic mode only it calls torch.cuda.synchronize() around each encode to
measure real completion; with the flag unset the node is unchanged and there
is no synchronization. No behavior or output changes.

Idempotent, with a .orig-riverfield-cond backup. Usage:

    python3 local/patch-h3-conditioning-diagnostics.py [path-to-ComfyUI]
    RESTART ComfyUI before the next authorized generation.
"""
from __future__ import annotations

import sys
from pathlib import Path

DEFAULT_COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
NODE_FILE = Path("comfy_extras/nodes_minimax_h3.py")
MARKER = "# ---- RiverField conditioning diagnostics (opt-in) ----"

HELPER = MARKER + '''
_H3_COND_DIAG = (os.environ.get("RIVERFIELD_H3_CONDITION_DIAG") == "1"
                 or os.environ.get("RIVERFIELD_SLA_DIAG") == "1")
# Accurate per-reference completion requires a synchronize. Set this to 0 for the lightweight
# mode: metadata and enqueue boundaries are still logged, but encode_ms is enqueue-only.
_H3_COND_SYNC = os.environ.get("RIVERFIELD_H3_COND_SYNC", "1") != "0"
_H3_COND_LOG = logging.getLogger("H3Utils")


def _h3_cond_mem():
    if not torch.cuda.is_available():
        return (None, None, None)
    try:
        return (round(torch.cuda.memory_allocated() / 2 ** 20, 1),
                round(torch.cuda.memory_reserved() / 2 ** 20, 1),
                round(torch.cuda.max_memory_allocated() / 2 ** 20, 1))
    except Exception:
        return (None, None, None)


def _h3_cond_sync():
    if _H3_COND_SYNC and torch.cuda.is_available():
        try:
            torch.cuda.synchronize()
        except Exception:
            pass


def _h3_cond_vae_dtype(vae):
    model = getattr(vae, "first_stage_model", None)
    return getattr(model, "dtype", None) if model is not None else None


def _h3_cond_vae_device(vae):
    model = getattr(vae, "first_stage_model", None)
    return getattr(model, "device", None) if model is not None else None


def _h3_cond_shape(value):
    shape = getattr(value, "shape", None)
    return "x".join(str(x) for x in shape) if shape is not None else None


def _h3_cond_line(stage, **fields):
    if not _H3_COND_DIAG:
        return
    tokens = ["[H3Utils][cond]", "stage=%s" % stage,
              "sync=%s" % ("on" if _H3_COND_SYNC else "off"),
              "timing=%s" % ("blocking" if _H3_COND_SYNC else "enqueue_only")]
    for key, value in fields.items():
        if value is None:
            continue
        tokens.append("%s=%s" % (key, str(value).replace(" ", "_")))
    _H3_COND_LOG.info(" ".join(tokens))
# ---- end RiverField conditioning diagnostics ----
'''

REPLACEMENTS: list[tuple[str, str]] = [
    (
        "import math\nimport re\n",
        "import logging\nimport math\nimport os\nimport re\nimport time\n",
    ),
    (
        "AUDIO_LATENT_FPS = 40\n",
        "AUDIO_LATENT_FPS = 40\n\n" + HELPER + "\n",
    ),
    (
        '''    def execute(cls, clip, prompt, width, height, length, ref_image_size="match", vae=None, audio_vae=None,
                ref_images=None, ref_videos=None, ref_video_audios=None, ref_audios=None) -> io.NodeOutput:
        latent, frame_count = _empty_av_latent(width, height, length)

        ref_items = []   # for the tokenizer presentation, in request order
        ref_blocks = []  # for the DiT payload, same order
''',
        '''    def execute(cls, clip, prompt, width, height, length, ref_image_size="match", vae=None, audio_vae=None,
                ref_images=None, ref_videos=None, ref_video_audios=None, ref_audios=None) -> io.NodeOutput:
        latent, frame_count = _empty_av_latent(width, height, length)
        _h3_cond_line("start", ref_image_size=ref_image_size, width=width, height=height,
                      length=length, images=len(ref_images or {}), videos=len(ref_videos or {}),
                      audios=len(ref_audios or {}), device=("cuda" if torch.cuda.is_available() else "cpu"),
                      vae_dtype=_h3_cond_vae_dtype(vae), vae_device=_h3_cond_vae_device(vae),
                      mem_alloc=_h3_cond_mem()[0], mem_reserved=_h3_cond_mem()[1])

        ref_items = []   # for the tokenizer presentation, in request order
        ref_blocks = []  # for the DiT payload, same order
''',
    ),
    (
        '''        for img in (ref_images or {}).values():
            if img is None:
                continue
            h, w = img.shape[1], img.shape[2]
            if ref_image_size == "match":
                # aspect-preserving scale (down only) to the generation's pixel area
                scale = min(1.0, math.sqrt((width * height) / (w * h)))
            else:
                scale = min(1.0, REF_IMAGE_SHORT_EDGE / min(w, h))
            tw = max(CANVAS_MULTIPLE, round(w * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            th = max(CANVAS_MULTIPLE, round(h * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            resized = _resize(img[:1], tw, th, "disabled")
            ref_items.append({"type": "image", "data": resized})
            if vae is not None:
                z = vae.encode(resized)
                ref_blocks.append({"kind": "image", "latent_h": th // 16, "latent_w": tw // 16, "latent": z})
''',
        '''        for index, img in enumerate((ref_images or {}).values(), 1):
            if img is None:
                continue
            h, w = img.shape[1], img.shape[2]
            if ref_image_size == "match":
                # aspect-preserving scale (down only) to the generation's pixel area
                scale = min(1.0, math.sqrt((width * height) / (w * h)))
            else:
                scale = min(1.0, REF_IMAGE_SHORT_EDGE / min(w, h))
            tw = max(CANVAS_MULTIPLE, round(w * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            th = max(CANVAS_MULTIPLE, round(h * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
            resized = _resize(img[:1], tw, th, "disabled")
            ref_items.append({"type": "image", "data": resized})
            if vae is not None:
                before = _h3_cond_mem()
                _h3_cond_sync()
                t0 = time.perf_counter()
                z = vae.encode(resized)
                t1 = time.perf_counter()
                _h3_cond_sync()
                t2 = time.perf_counter()
                ref_blocks.append({"kind": "image", "latent_h": th // 16, "latent_w": tw // 16, "latent": z})
                after = _h3_cond_mem()
                _h3_cond_line("image", index=index, in_size="%dx%d" % (w, h),
                              ref_image_size=ref_image_size, resized="%dx%d" % (tw, th),
                              in_dtype=img.dtype, resized_dtype=resized.dtype, device=resized.device,
                              vae_dtype=_h3_cond_vae_dtype(vae), vae_device=_h3_cond_vae_device(vae),
                              encode_ms=round((t1 - t0) * 1000, 1), sync_ms=round((t2 - t1) * 1000, 1),
                              mem_before_alloc=before[0], mem_before_reserved=before[1],
                              mem_after_alloc=after[0], mem_after_reserved=after[1], peak_alloc=after[2],
                              latent=_h3_cond_shape(z), retained=len(ref_blocks), items=len(ref_items))
            else:
                _h3_cond_line("image", index=index, in_size="%dx%d" % (w, h),
                              ref_image_size=ref_image_size, resized="%dx%d" % (tw, th),
                              in_dtype=img.dtype, resized_dtype=resized.dtype, device=resized.device,
                              encode_ms=0, latent=None, retained=len(ref_blocks), items=len(ref_items))
''',
    ),
    (
        '''        tokens = clip.tokenize(prompt, minimax_ref_items=ref_items)
        cond = clip.encode_from_tokens_scheduled(tokens)
        if ref_blocks:
            cond = node_helpers.conditioning_set_values(cond, {"minimax_refs": ref_blocks})
        return io.NodeOutput(cond, latent)
''',
        '''        text_before = _h3_cond_mem()
        _h3_cond_sync()
        t0 = time.perf_counter()
        tokens = clip.tokenize(prompt, minimax_ref_items=ref_items)
        t1 = time.perf_counter()
        cond = clip.encode_from_tokens_scheduled(tokens)
        t2 = time.perf_counter()
        _h3_cond_sync()
        t3 = time.perf_counter()
        _h3_cond_line("text", tokenize_ms=round((t1 - t0) * 1000, 1),
                      encode_ms=round((t2 - t1) * 1000, 1), sync_ms=round((t3 - t2) * 1000, 1),
                      ref_items=len(ref_items), ref_blocks=len(ref_blocks),
                      mem_before_alloc=text_before[0], mem_after_alloc=_h3_cond_mem()[0],
                      peak_alloc=_h3_cond_mem()[2])
        _h3_cond_line("summary", refs=len(ref_blocks), items=len(ref_items),
                      retained="all_until_return", mem_alloc=_h3_cond_mem()[0],
                      mem_reserved=_h3_cond_mem()[1], peak_alloc=_h3_cond_mem()[2])
        if ref_blocks:
            cond = node_helpers.conditioning_set_values(cond, {"minimax_refs": ref_blocks})
        return io.NodeOutput(cond, latent)
''',
    ),
]


def main() -> int:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_COMFY
    node_file = root / NODE_FILE
    if not node_file.is_file():
        print(f"absent : {node_file}")
        return 1
    text = node_file.read_text()
    if MARKER in text:
        print("déjà patché : diagnostics conditionnement")
        return 0
    backup = node_file.with_name(node_file.name + ".orig-riverfield-cond")
    if not backup.exists():
        backup.write_text(text)
    for old, new in REPLACEMENTS:
        if text.count(old) != 1:
            print(f"motif introuvable ou ambigu ({text.count(old)}) : {old.splitlines()[0][:90]}")
            return 1
        text = text.replace(old, new, 1)
    node_file.write_text(text)
    print(f"patché : {node_file}")
    print(f"sauvegarde : {backup}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
