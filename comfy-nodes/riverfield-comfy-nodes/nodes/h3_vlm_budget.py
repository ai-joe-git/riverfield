"""Experimental: H3 Ref2VA with an independent VLM reference budget.

The native `MiniMaxH3ReferenceToVideo` resizes each reference **once** and feeds
the same tensor to the reference VAE and to the multimodal text encoder. This node
keeps the two consumers apart:

  reference VAE latents  <- resized to `ref_image_size` (match / max), unchanged
  Qwen/PLATO vision rows <- resized to `vlm_ref_size` (same, or a short-edge budget)

Why that is safe to try: the two are different segments of one conditioning
payload. The text rows (`cond`, with `minimax_token_tags`) and the reference
latents (`minimax_refs`, with their own `latent_h`/`latent_w`) are packed into
separate segments by `PackedLayout`; nothing cross-checks the number of vision rows
against a reference latent's spatial size. What *does* change is semantics: the
text encoder now sees a smaller picture than the VAE does, so the conditioning and
the denoising prompt disagree about reference detail. Only comparative video QA can
say whether that is acceptable.

Not a replacement for the native node: different node id, not referenced by any
app, and the pack must be reinstalled for it to appear.
"""
from __future__ import annotations

import math
import time
from typing import Optional

import torch

import node_helpers
import nodes
from comfy_api.latest import io

# Reuse the native node's helpers and constants so the shared half of the
# conditioning contract cannot drift.
import comfy_extras.nodes_minimax_h3 as native

VLM_SIZES = ["same", "512", "768", "1024", "1280"]

# The native node carries the RiverField conditioning diagnostics only when
# local/patch-h3-conditioning-diagnostics.py is installed. Stay usable without it.
_cond_line = getattr(native, "_h3_cond_line", lambda *a, **k: None)
_cond_mem = getattr(native, "_h3_cond_mem", lambda: (None, None, None))
_cond_sync = getattr(native, "_h3_cond_sync", lambda: None)


def _resize_for_megapixels(img: torch.Tensor, megapixels: float) -> torch.Tensor:
    """Aspect-preserving resize so the image area is at most `megapixels`, never upscaling.

    Dimensions are rounded to the same multiple the canvas uses, each clamped to at least one
    multiple, and the result never exceeds the source size. This is a per-reference budget: two
    references with different aspect ratios each get their own area cap.
    """
    h, w = img.shape[1], img.shape[2]
    if megapixels <= 0:
        return img
    target_area = float(megapixels) * 1_000_000.0
    if float(w * h) <= target_area:
        return img
    scale = (target_area / float(w * h)) ** 0.5
    multiple = native.CANVAS_MULTIPLE
    tw = max(multiple, int(w * scale / multiple) * multiple)
    th = max(multiple, int(h * scale / multiple) * multiple)
    if tw > w or th > h:
        return img
    return native._resize(img[:1], tw, th, "disabled")


def _resize_for_short_edge(img: torch.Tensor, short_edge: int) -> torch.Tensor:
    """Aspect-preserving downscale to `short_edge`, rounded to 32, never upscaling."""
    h, w = img.shape[1], img.shape[2]
    scale = min(1.0, float(short_edge) / min(w, h))
    tw = max(native.CANVAS_MULTIPLE, round(w * scale / native.CANVAS_MULTIPLE) * native.CANVAS_MULTIPLE)
    th = max(native.CANVAS_MULTIPLE, round(h * scale / native.CANVAS_MULTIPLE) * native.CANVAS_MULTIPLE)
    return native._resize(img[:1], tw, th, "disabled")


class RiverFieldH3Ref2VAVlmBudget(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="RiverFieldH3Ref2VAVlmBudget",
            display_name="MiniMax H3 Reference to Video (VLM budget)",
            category="model/conditioning/minimax",
            description="Experimental: reference VAE at one resolution, Qwen/PLATO vision rows at another.",
            inputs=[
                io.Clip.Input("clip"),
                io.String.Input("prompt", multiline=True, dynamic_prompts=True),
                io.Int.Input("width", default=1344, min=32, max=nodes.MAX_RESOLUTION, step=32),
                io.Int.Input("height", default=768, min=32, max=nodes.MAX_RESOLUTION, step=32),
                io.Int.Input("length", default=124, min=5, max=3600, step=17),
                io.Combo.Input("ref_image_size", options=["match", "max"], default="match",
                               tooltip="Reference VAE resolution, as the native node: the canvas area, or a 2048 short edge."),
                io.Combo.Input("vlm_ref_size", options=VLM_SIZES, default="same",
                               tooltip="Short edge for the vision tokens Qwen and PLATO see. 'same' keeps the native behaviour."),
                io.Float.Input("vlm_ref_megapixels", default=0.0, min=0.0, max=4.0, step=0.05,
                               tooltip="Per-reference area budget for the vision tokens, in megapixels "
                                       "(0 = disabled). Aspect ratio is preserved and the reference VAE "
                                       "keeps its own resolution."),
                io.Vae.Input("vae", optional=True, tooltip="Video VAE. Without it references only condition the text encoder."),
                io.Vae.Input("audio_vae", optional=True),
                io.Autogrow.Input("ref_images", optional=True,
                                  template=io.Autogrow.TemplatePrefix(
                                      input=io.Image.Input("ref_image"), prefix="ref_image_", min=0, max=9)),
                io.Autogrow.Input("ref_audios", optional=True,
                                  template=io.Autogrow.TemplatePrefix(
                                      input=io.Audio.Input("ref_audio"), prefix="ref_audio_", min=0, max=3)),
            ],
            outputs=[io.Conditioning.Output(display_name="positive"), io.Latent.Output()],
        )

    @classmethod
    def execute(cls, clip, prompt, width, height, length, ref_image_size="match", vlm_ref_size="same",
                vlm_ref_megapixels=0.0, vae=None, audio_vae=None, ref_images=None, ref_audios=None):
        latent, frame_count = native._empty_av_latent(width, height, length)
        ref_items, ref_blocks = [], []

        for index, img in enumerate((ref_images or {}).values(), 1):
            if img is None:
                continue
            h, w = img.shape[1], img.shape[2]
            if ref_image_size == "match":
                scale = min(1.0, math.sqrt((width * height) / (w * h)))
            else:
                scale = min(1.0, native.REF_IMAGE_SHORT_EDGE / min(w, h))
            tw = max(native.CANVAS_MULTIPLE, round(w * scale / native.CANVAS_MULTIPLE) * native.CANVAS_MULTIPLE)
            th = max(native.CANVAS_MULTIPLE, round(h * scale / native.CANVAS_MULTIPLE) * native.CANVAS_MULTIPLE)
            resized = native._resize(img[:1], tw, th, "disabled")

            if vlm_ref_megapixels and float(vlm_ref_megapixels) > 0:
                vlm_pixels = _resize_for_megapixels(img, float(vlm_ref_megapixels))
                if vlm_pixels.shape[1] * vlm_pixels.shape[2] > resized.shape[1] * resized.shape[2]:
                    vlm_pixels = resized
            elif vlm_ref_size == "same":
                vlm_pixels = resized
            else:
                vlm_pixels = _resize_for_short_edge(img, int(vlm_ref_size))
                if vlm_pixels.shape[1] * vlm_pixels.shape[2] > resized.shape[1] * resized.shape[2]:
                    # never hand the text encoder more pixels than the VAE sees
                    vlm_pixels = resized
            ref_items.append({"type": "image", "data": vlm_pixels})

            if vae is not None:
                z = vae.encode(resized)
                ref_blocks.append({"kind": "image", "latent_h": th // 16, "latent_w": tw // 16, "latent": z})

            _cond_line("image", index=index, in_size="%dx%d" % (w, h),
                                 ref_image_size=ref_image_size,
                                 resized="%dx%d" % (tw, th),
                                 vlm_size="%dx%d" % (vlm_pixels.shape[2], vlm_pixels.shape[1]),
                                 vlm_ref_size=vlm_ref_size,
                                 vlm_ref_megapixels=float(vlm_ref_megapixels or 0.0),
                                 latent=("%dx%d" % (th // 16, tw // 16)) if vae is not None else None)

        for audio in (ref_audios or {}).values():
            if audio is None:
                continue
            ref_items.append({"type": "audio"})
            if audio_vae is not None:
                audio_latent, ref_audio_t = native._encode_ref_audio(audio_vae, audio)
                ref_blocks.append({"kind": "audio", "ref_audio_t": ref_audio_t, "audio_latent": audio_latent})

        text_before = _cond_mem()
        _cond_sync()
        t0 = time.perf_counter()
        tokens = clip.tokenize(prompt, minimax_ref_items=ref_items)
        t1 = time.perf_counter()
        cond = clip.encode_from_tokens_scheduled(tokens)
        t2 = time.perf_counter()
        _cond_sync()
        t3 = time.perf_counter()
        _cond_line("text", tokenize_ms=round((t1 - t0) * 1000, 1),
                             encode_ms=round((t2 - t1) * 1000, 1), sync_ms=round((t3 - t2) * 1000, 1),
                             ref_items=len(ref_items), ref_blocks=len(ref_blocks),
                             vlm_ref_size=vlm_ref_size,
                             mem_before_alloc=text_before[0], mem_after_alloc=_cond_mem()[0],
                             peak_alloc=_cond_mem()[2])

        if ref_blocks:
            cond = node_helpers.conditioning_set_values(cond, {"minimax_refs": ref_blocks})
        return io.NodeOutput(cond, latent)


NODE_CLASS_MAPPINGS = {"RiverFieldH3Ref2VAVlmBudget": RiverFieldH3Ref2VAVlmBudget}
NODE_DISPLAY_NAME_MAPPINGS = {"RiverFieldH3Ref2VAVlmBudget": "MiniMax H3 Ref2VA (VLM budget)"}
