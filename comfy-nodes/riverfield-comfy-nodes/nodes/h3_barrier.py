"""Explicit conditioning-first execution barrier for the DWD UltraFrame graph.

The problem this solves: `DWDUltraFrameConfig` receives the SLA-patched DiT to derive its sigma
schedules, so the diffusion model is resident before either conditioning node runs. The DiT then
coexists with the text encoder and the reference VAE, which is the state the GPU wedged in.

Two nodes, wired so that the *graph dependencies* enforce the order, not node placement:

`RiverFieldConditioningGuard`
    sits between the config node and the two conditioning nodes. It unloads any diffusion model
    that is resident, verifies that none is left, and passes the dimensions, length and both
    sigma tensors through unchanged. Its outputs are the only source of those values for the
    conditioning nodes, so they cannot run before it.

`RiverFieldConditioningRelease`
    takes both conditioning outputs and the low-resolution latent, unloads every model (text
    encoder, reference VAE, leftovers), empties the allocator cache, verifies that the allocated
    bytes are below a cap and that no text encoder or VAE is resident, then returns the exact
    same tensors. The guiders and both samplers consume its outputs, so the first sampler cannot
    start before the release.

Both are pass-through: conditioning tensors, latents, modality tags and latent initialisation
are the objects that entered. Nothing here changes the DWD sigma mathematics — the config node
is called with `model` unset, and `local/test-h3-barrier.py` checks the analytical fallback
against the model-based schedule on CPU.

Opt-in: the nodes only run when placed in a graph. Existing DWD workflows are untouched.
"""
from __future__ import annotations

import json
import time
from typing import Any

import torch

import comfy.model_base
import comfy.model_management
from comfy_api.latest import io

DEFAULT_RELEASE_CAP_MB = 3072.0


def _loaded_models():
    return list(getattr(comfy.model_management, "current_loaded_models", []) or [])


def _model_kind(loaded) -> str:
    """'diffusion', 'text_encoder', 'vae' or 'other' for one LoadedModel entry."""
    patcher = getattr(loaded, "model", None)
    inner = getattr(patcher, "model", None)
    if isinstance(inner, comfy.model_base.BaseModel):
        return "diffusion"
    name = type(inner).__name__.lower() if inner is not None else ""
    if "clip" in name or "te" == name:
        return "text_encoder"
    if "vae" in name:
        return "vae"
    return "other"


def resident_kinds() -> dict[str, int]:
    counts = {"diffusion": 0, "text_encoder": 0, "vae": 0, "other": 0}
    for loaded in _loaded_models():
        counts[_model_kind(loaded)] += 1
    return counts


def allocated_mb() -> float | None:
    if not torch.cuda.is_available():
        return None
    try:
        return round(torch.cuda.memory_allocated() / 2 ** 20, 1)
    except Exception:  # noqa: BLE001
        return None


def unload_everything() -> None:
    comfy.model_management.unload_all_models()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001
            pass


def release_report(cap_mb: float, require_measured: bool = True) -> dict[str, Any]:
    """State after an unload, plus the reasons it is not acceptable yet."""
    kinds = resident_kinds()
    alloc = allocated_mb()
    problems = []
    if alloc is None and require_measured:
        problems.append("GPU allocation could not be measured")
    if kinds["diffusion"]:
        problems.append(f"diffusion model still resident ({kinds['diffusion']})")
    if kinds["text_encoder"]:
        problems.append(f"text encoder still resident ({kinds['text_encoder']})")
    if kinds["vae"]:
        problems.append(f"reference VAE still resident ({kinds['vae']})")
    if alloc is not None and alloc > float(cap_mb):
        problems.append(f"allocated {alloc} MB above the {float(cap_mb):.0f} MB cap")
    return {"resident": kinds, "allocatedMB": alloc, "capMB": float(cap_mb),
            "ok": not problems, "problems": problems}


def _nonce_ok(nonce: Any) -> bool:
    return isinstance(nonce, str) and len(nonce) >= 8


class RiverFieldConditioningGuard(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="RiverFieldConditioningGuard",
            display_name="H3 conditioning guard (unload DiT)",
            category="model/conditioning/minimax",
            description="Conditioning-first barrier, part 1: no diffusion model may be resident "
                        "while the reference conditioning runs.",
            inputs=[
                io.Int.Input("width", default=640, min=32, max=8192, step=32),
                io.Int.Input("height", default=352, min=32, max=8192, step=32),
                io.Int.Input("high_width", default=1280, min=32, max=8192, step=32),
                io.Int.Input("high_height", default=704, min=32, max=8192, step=32),
                io.Int.Input("length", default=124, min=5, max=3600, step=17),
                io.Float.Input("guard_cap_mb", default=2048.0, min=0.0, max=65536.0, step=64.0),
                io.String.Input("nonce", default="", tooltip="Unique per submission; defeats "
                                                             "output caching so the barrier always runs."),
            ],
            outputs=[io.Int.Output(display_name="width"), io.Int.Output(display_name="height"),
                     io.Int.Output(display_name="high_width"), io.Int.Output(display_name="high_height"),
                     io.Int.Output(display_name="length")],
        )

    @classmethod
    def execute(cls, width, height, high_width, high_height, length, nonce, guard_cap_mb=2048.0):
        if not _nonce_ok(nonce):
            raise ValueError("conditioning guard: a unique nonce is required")
        unload_everything()
        report = release_report(guard_cap_mb)
        if not report["ok"]:
            raise RuntimeError("conditioning guard: GPU not clean before conditioning: "
                               + "; ".join(report["problems"]))
        print("[RiverField][barrier] guard " + json.dumps(report, sort_keys=True))
        return io.NodeOutput(width, height, high_width, high_height, length)


class RiverFieldConditioningRelease(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="RiverFieldConditioningRelease",
            display_name="H3 conditioning release (free TE, keep tensors)",
            category="model/conditioning/minimax",
            description="Conditioning-first barrier, part 2: unload the text encoder and the "
                        "reference VAE, verify the memory is released, then hand the untouched "
                        "conditioning to the samplers.",
            inputs=[
                io.Conditioning.Input("conditioning_low"),
                io.Conditioning.Input("conditioning_high"),
                io.Latent.Input("latent"),
                io.Float.Input("release_cap_mb", default=DEFAULT_RELEASE_CAP_MB, min=0.0, max=65536.0, step=64.0),
                io.String.Input("nonce", default=""),
            ],
            outputs=[io.Conditioning.Output(display_name="conditioning_low"),
                     io.Conditioning.Output(display_name="conditioning_high"),
                     io.Latent.Output(display_name="latent")],
        )

    @classmethod
    def execute(cls, conditioning_low, conditioning_high, latent, nonce,
                release_cap_mb=DEFAULT_RELEASE_CAP_MB):
        if not _nonce_ok(nonce):
            raise ValueError("conditioning release: a unique nonce is required")
        unload_everything()
        report = release_report(release_cap_mb)
        if not report["ok"]:
            raise RuntimeError("conditioning release: memory not released: "
                               + "; ".join(report["problems"]))
        print("[RiverField][barrier] release " + json.dumps(report, sort_keys=True))
        return io.NodeOutput(conditioning_low, conditioning_high, latent)


_NONCE_COUNTER = [0]


class RiverFieldRunNonce(io.ComfyNode):
    """One unique nonce per submission, computed inside the prompt, not stored in the file."""

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="RiverFieldRunNonce",
            display_name="H3 run nonce",
            category="model/conditioning/minimax",
            description="Unique string per prompt execution, used to defeat barrier caching.",
            inputs=[],
            outputs=[io.String.Output(display_name="nonce")],
        )

    @classmethod
    def execute(cls):
        _NONCE_COUNTER[0] += 1
        return io.NodeOutput(f"rf-{time.time_ns()}-{_NONCE_COUNTER[0]:06d}")


NODE_CLASS_MAPPINGS = {
    "RiverFieldConditioningGuard": RiverFieldConditioningGuard,
    "RiverFieldConditioningRelease": RiverFieldConditioningRelease,
    "RiverFieldRunNonce": RiverFieldRunNonce,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "RiverFieldConditioningGuard": "H3 conditioning guard",
    "RiverFieldConditioningRelease": "H3 conditioning release",
    "RiverFieldRunNonce": "H3 run nonce",
}
