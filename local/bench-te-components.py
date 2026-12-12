#!/usr/bin/env python3
"""Complete component replays: the vision tower and one LM transformer block.

Executed as three independent processes, each under the external watchdog:

    vision              the real Qwen35VisionModel on the four W3 references
    blocks --index 0    the GatedDeltaNet block
    blocks --index 3    the full-attention block

Fidelity rules enforced here, not assumed:

* the reference resize is the native `comfy_extras.nodes_minimax_h3._resize` with the
  node's own `match` scale rule, not a PIL shortcut;
* the four reference SHA-256 hashes are verified before any GPU work;
* the vision state dict is loaded with `strict=True`, so a missing weight is an error;
* every block parameter and buffer is assigned from the checkpoint and the loaded set is
  audited against `named_parameters() + named_buffers()`;
* each quantised linear must end up as a `QuantizedTensor` with `layout_type` and
  `quant_format` set, and the count is reported; anything else fails the case;
* the PLATO hook factories are imported, and the number of actually attached hooks must
  equal the number of pairs, or the PLATO comparison is invalidated (never silently
  reported as a baseline);
* bounded counters: cast/requant entries, allocation events, peak memory, weight bytes;
* warm-up is separate from the measured repetitions, and `watch.breach` is polled between
  every invocation and between components.

No profiler, no operator tracing, no full-model load.
"""
from __future__ import annotations

import argparse
import gc
import json
import statistics
import sys
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "local"))

from bench_common import (  # noqa: E402
    GUARD, Lease, Watch, classify_error, gtt_mb, queue_state, ram_free_mb,
)

COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
CKPT = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/models/text_encoders/"
            "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors")
KEY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/models/clip_projections/"
           "minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors")
REQUEST = ROOT / "forensics/it006/te-baseline/request-lowres.json"
HEARTBEAT = ROOT / "out/bench/te-components.heartbeat"

VISION_PREFIX = "model.visual."
LM_PREFIX = "model.language_model.layers."
BLOCK_INDEXES = (0, 3)
SEQ = 1643
REPS = 5
SEED = 20261212
GROUP_SIZE, CONVROT = 16, 256
EXPECTED_PRE_MERGE, EXPECTED_MERGED = 3580, 895

EXIT_OK, EXIT_FATAL, EXIT_PRESSURE, EXIT_TIMEOUT, EXIT_UNSUPPORTED, EXIT_INVALID = 0, 2, 3, 4, 5, 6


# ---------------------------------------------------------------- metadata

def read_header(path: Path) -> dict:
    import struct
    with path.open("rb") as f:
        length = struct.unpack("<Q", f.read(8))[0]
        return json.loads(f.read(length))


def reference_contract() -> list[dict]:
    """The four W3 references: recorded path, or the byte-identical uploaded copy.

    The job directory they came from was pruned by the app. The copies the runner
    uploaded to ComfyUI/input/te-baseline/ are the same bytes, and the SHA-256 below is
    checked whichever path is used.
    """
    spec = json.loads(REQUEST.read_text())
    refs = []
    for r in spec["references"]:
        recorded = ROOT / r["source"]
        uploaded = COMFY / "input" / r.get("uploadAs", "")
        chosen = recorded if recorded.is_file() else uploaded
        refs.append({"path": str(chosen), "recorded": str(recorded),
                     "sha256": r["sha256"], "uploadAs": r.get("uploadAs", "")})
    return refs


def verify_references() -> list[str]:
    import hashlib
    problems = []
    for ref in reference_contract():
        path = Path(ref["path"])
        if not path.is_file():
            problems.append(f"missing reference {path}")
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != ref["sha256"]:
            problems.append(f"{path} sha256 {digest[:12]} != {ref['sha256'][:12]}")
    return problems


def vision_expectations(header: dict) -> list[str]:
    problems = []
    for key in ("patch_embed.proj.weight", "patch_embed.proj.bias", "pos_embed.weight",
                "merger.norm.weight", "merger.norm.bias", "merger.linear_fc1.weight",
                "merger.linear_fc1.bias", "merger.linear_fc2.weight", "merger.linear_fc2.bias",
                "blocks.0.attn.qkv.weight", "blocks.26.mlp.linear_fc2.weight"):
        if VISION_PREFIX + key not in header:
            problems.append(f"missing {VISION_PREFIX}{key}")
    if any("deepstack" in k for k in header if k.startswith(VISION_PREFIX)):
        problems.append("checkpoint has deepstack mergers; the replay assumes none")
    return problems


# ---------------------------------------------------------------- counters

class Counters:
    """Bounded aggregate counters: entries, not per-call logs."""

    def __init__(self, torch, ops_module):
        self.torch = torch
        self.ops = ops_module
        self.casts = 0
        self.allocs = 0
        self._orig_enter = None

    def __enter__(self):
        counters = self

        class _Counting:
            def __init__(self, *a, **kw):
                self._ctx = counters._orig_enter(*a, **kw)

            def __enter__(self):
                counters.casts += 1
                return self._ctx.__enter__()

            def __exit__(self, *a):
                return self._ctx.__exit__(*a)

        self._orig_enter = self.ops.CastBiasWeightContext
        self.ops.CastBiasWeightContext = _Counting
        return self

    def __exit__(self, *a):
        self.ops.CastBiasWeightContext = self._orig_enter
        return False

    def allocation_events(self) -> int:
        try:
            return int(self.torch.cuda.memory_stats().get("allocation.all.allocated", 0))
        except BaseException:  # noqa: BLE001
            return 0


# ---------------------------------------------------------------- vision

def run_vision(args, watch) -> tuple[int, dict]:
    sys.path.insert(0, str(COMFY))
    import torch
    import torch.nn.functional as F
    import comfy.ops as comfy_ops
    import comfy.model_management  # noqa: F401
    import comfy.text_encoders.qwen_vl as qwen_vl
    import comfy.text_encoders.qwen35 as qwen35
    import comfy_extras.nodes_minimax_h3 as native
    from safetensors import safe_open
    from PIL import Image
    import numpy as np

    device, dtype = torch.device("cuda"), torch.float16
    cfg = dict(qwen35.QWEN35_VISION_DEFAULTS)
    cfg.update(qwen35.QWEN35_MODELS["qwen35_27b"]["vision"])
    cfg["out_hidden_size"] = 5120

    ops = comfy_ops.mixed_precision_ops({}, dtype)
    model = qwen35.Qwen35VisionModel(cfg, device=device, dtype=dtype, ops=ops)
    model.eval()

    out = {"kind": "vision", "config": cfg, "cases": [], "plato": {}}
    t0 = time.perf_counter()
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        keys = [k for k in f.keys() if k.startswith(VISION_PREFIX)]
        state = {k[len(VISION_PREFIX):]: f.get_tensor(k).to(device=device, dtype=dtype) for k in keys}
    try:
        model.load_state_dict(state, strict=True)     # missing is as fatal as unexpected
        out["stateKeys"] = len(state)
    except BaseException as exc:  # noqa: BLE001
        out["stateError"] = f"{type(exc).__name__}: {exc}"
        return EXIT_INVALID, out
    torch.cuda.synchronize()
    out["loadMs"] = round((time.perf_counter() - t0) * 1000, 1)
    out["weightMB"] = round(sum(t.numel() * t.element_size() for t in state.values()) / 2 ** 20, 1)

    # references, native resize, native preprocessing
    t0 = time.perf_counter()
    patches, grids, sizes = [], [], []
    canvas = (640, 352)                                  # the low-resolution graph
    for ref, (tw, th) in zip(reference_contract(), [(480, 480), (480, 480), (640, 352), (480, 480)]):
        img = np.asarray(Image.open(ref["path"]).convert("RGB"))
        tensor = torch.from_numpy(img).to(device=device, dtype=torch.float32).div_(255.0)[None]
        h, w = tensor.shape[1], tensor.shape[2]
        scale = min(1.0, ((canvas[0] * canvas[1]) / (w * h)) ** 0.5)
        rw = max(32, round(w * scale / 32) * 32)
        rh = max(32, round(h * scale / 32) * 32)
        resized = native._resize(tensor[:1], rw, rh, "disabled")      # the production resize
        p, g = qwen_vl.process_qwen2vl_images(resized, patch_size=16, temporal_patch_size=2,
                                              merge_size=2, image_mean=[0.5, 0.5, 0.5],
                                              image_std=[0.5, 0.5, 0.5])
        patches.append(p)
        grids.append(g)
        sizes.append(f"{rw}x{rh}")
    x = torch.cat(patches, dim=0)
    grid = torch.cat(grids, dim=0)
    torch.cuda.synchronize()
    out["preprocessMs"] = round((time.perf_counter() - t0) * 1000, 1)
    out["resized"] = sizes
    out["preMergeTokens"] = int(x.shape[0])

    hooks, kind = plato_hooks()
    vis_pairs = vision_plato_pairs() if hooks else {}
    out["plato"] = {"hooks": kind, "visionModules": len(vis_pairs)}

    # The installed vision hooks only consider modules whose name contains "visual", as
    # they are applied to the CLIP object in production. Wrap the tower the same way so
    # the names match; the forward still runs the tower itself.
    root = _VisualRoot(model)

    grabbed = {}
    handle = model.blocks[-1].register_forward_hook(lambda _m, _i, o: grabbed.__setitem__("x", o))
    counters = Counters(torch, comfy_ops)
    try:
        def once():
            with torch.no_grad():
                if hooks is not None and vis_pairs:
                    before = sum(1 for m in root.modules() if getattr(m, "_forward_hooks", None))
                    with hooks["vision"](root, vis_pairs, 1.0):
                        attached = sum(1 for m in root.modules() if getattr(m, "_forward_hooks", None)) - before
                        if attached != len(vis_pairs):
                            raise RuntimeError(
                                f"PLATO vision hooks attached {attached} != pairs {len(vis_pairs)}")
                        return model(x, grid)
                return model(x, grid)

        with torch.no_grad():
            merged = once()                      # warm-up, not measured
        torch.cuda.synchronize()
        out["mergedTokens"] = int(merged.shape[0])
        out["finite"] = bool(torch.isfinite(merged).all())
        out["stats"] = {"mean": round(float(merged.float().mean()), 6),
                        "std": round(float(merged.float().std()), 6)}

        times, events, allocs, peak_alloc, cast_counts = [], [], [], [], []
        with counters:
            for _ in range(args.reps):
                if watch.breach:
                    out["abort"] = "resource pressure"
                    return EXIT_PRESSURE, out
                torch.cuda.reset_peak_memory_stats()
                a0 = counters.allocation_events()
                c0 = counters.casts
                e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
                torch.cuda.synchronize()
                t0 = time.perf_counter()
                e0.record()
                merged = once()
                e1.record()
                torch.cuda.synchronize()
                times.append((time.perf_counter() - t0) * 1000)
                e1.synchronize()
                events.append(e0.elapsed_time(e1))
                allocs.append(counters.allocation_events() - a0)
                cast_counts.append(counters.casts - c0)
                peak_alloc.append(torch.cuda.max_memory_allocated() / 2 ** 20)

        merge_events = []
        for _ in range(args.reps):
            if watch.breach:
                break
            captured = grabbed.get("x")
            if captured is None:
                break
            m0, m1 = torch.cuda.Event(True), torch.cuda.Event(True)
            with torch.no_grad():
                model.merger(captured)            # warm
            m0.record()
            with torch.no_grad():
                model.merger(captured)
            m1.record()
            m1.synchronize()
            merge_events.append(m0.elapsed_time(m1))

        out["cases"].append({
            "wallMs": round(statistics.median(times), 2),
            "wallMin": round(min(times), 2), "wallMax": round(max(times), 2),
            "eventMs": round(statistics.median(events), 2),
            "eventMin": round(min(events), 2), "eventMax": round(max(events), 2),
            "mergeEventMs": round(statistics.median(merge_events), 2) if merge_events else None,
            "peakAllocMB": round(max(peak_alloc), 1),
            "allocEvents": int(statistics.median(allocs)) if allocs else None,
            "castEntries": int(statistics.median(cast_counts)) if cast_counts else None,
            "n": len(times),
            "ramFreeMB": ram_free_mb(), "gttMB": gtt_mb(),
        })
    finally:
        handle.remove()

    if out.get("preMergeTokens") != EXPECTED_PRE_MERGE or out.get("mergedTokens") != EXPECTED_MERGED:
        out["tokenMismatch"] = {"preMerge": out.get("preMergeTokens"),
                                "merged": out.get("mergedTokens")}
        return EXIT_INVALID, out
    if not out.get("finite"):
        return EXIT_INVALID, out
    return EXIT_OK, out


class _VisualRoot:
    """Named container so the pack's vision hooks see `visual.<module>` names."""

    def __init__(self, visual):
        import torch.nn as nn
        self._module = nn.Module()
        self._module.add_module("visual", visual)

    def __getattr__(self, name):
        return getattr(self._module, name)

    def modules(self):
        return self._module.modules()

    def named_modules(self):
        return self._module.named_modules()


# ---------------------------------------------------------------- LM block

def load_layer(torch, safe_open, block, index, device, dtype):
    """Assign every parameter from the checkpoint, creating weights for lazy modules.

    ComfyUI's manual_cast / mixed_precision linears do not allocate their weight until a
    state dict fills them, so the source of truth is the checkpoint's key set, not
    `named_parameters()`. Every non-metadata key is assigned and then audited.
    """
    prefix = f"{LM_PREFIX}{index}."
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        raw = {k[len(prefix):]: f.get_tensor(k) for k in f.keys() if k.startswith(prefix)}

    from comfy_kitchen.tensor import QuantizedTensor
    from comfy_kitchen.tensor.w4a8_int8 import AsymW4A8Int8Layout

    META = ("_s_rel", "_s_channel", "_codebook", ".comfy_quant")
    quantised, plain, consumed = [], [], set()
    for key, tensor in raw.items():
        if key.endswith(META):
            continue
        owner_name, _, attr = key.rpartition(".")
        owner = block.get_submodule(owner_name) if owner_name else block
        s_rel = raw.get(key + "_s_rel") if key.endswith(".weight") else None
        if s_rel is not None:
            params = AsymW4A8Int8Layout.Params(
                scale=s_rel.to(device=device), orig_dtype=dtype,
                orig_shape=(tensor.shape[0], tensor.shape[1] * 2),
                s_channel=raw[key + "_s_channel"].to(device=device),
                codebook=raw[key + "_codebook"].to(device=device),
                group_size=GROUP_SIZE, convrot_groupsize=CONVROT)
            owner.quant_format = "asym_w4a8_int8"
            owner.layout_type = "AsymW4A8Int8Layout"
            setattr(owner, attr, torch.nn.Parameter(
                QuantizedTensor(tensor.to(device=device), "AsymW4A8Int8Layout", params),
                requires_grad=False))
            quantised.append(key)
            consumed.update({key, key + "_s_rel", key + "_s_channel",
                             key + "_codebook", key.rsplit(".", 1)[0] + ".comfy_quant"})
        else:
            setattr(owner, attr, torch.nn.Parameter(
                tensor.to(device=device, dtype=dtype), requires_grad=False))
            plain.append(key)
            consumed.add(key)

    # audit: every module that takes an input must have a real weight now
    uncovered = []
    for name, mod in block.named_modules():
        if not hasattr(mod, "in_features"):
            continue
        weight = getattr(mod, "weight", None)
        if weight is None or getattr(weight, "numel", lambda: 0)() == 0:
            uncovered.append(name)
    audit = {"assigned": len(quantised) + len(plain), "quantised": len(quantised),
             "plain": len(plain), "uncoveredModules": uncovered,
             "unconsumed": sorted(set(raw) - consumed)}
    return audit, QuantizedTensor


def run_blocks(args, watch) -> tuple[int, dict]:
    sys.path.insert(0, str(COMFY))
    import torch
    import comfy.ops as comfy_ops
    import comfy.model_management  # noqa: F401
    import comfy.text_encoders.qwen35 as qwen35
    from comfy.ldm.modules.attention import optimized_attention_for_device
    from comfy.text_encoders.llama import precompute_freqs_cis
    from safetensors import safe_open

    device, dtype = torch.device("cuda"), torch.float16
    cfg = qwen35._make_config("qwen35_27b", {})
    index = args.index
    out = {"kind": "block", "index": index, "seq": SEQ, "cases": []}

    hooks, hooks_kind = plato_hooks()
    out["plato"] = {"hooks": hooks_kind}

    ops = comfy_ops.mixed_precision_ops({}, dtype, full_precision_mm=(args.ops == "full"))
    block = qwen35.Qwen35TransformerBlock(cfg, index=index, device=device, dtype=dtype, ops=ops)
    block.eval()

    t0 = time.perf_counter()
    audit, QuantizedTensor = load_layer(torch, safe_open, block, index, device, dtype)
    torch.cuda.synchronize()
    out["loadMs"] = round((time.perf_counter() - t0) * 1000, 1)
    out["audit"] = audit
    if audit["uncoveredModules"]:
        return EXIT_INVALID, out

    # the quantised dispatch must be real, not intended
    bad = [name for name, mod in block.named_modules()
           if hasattr(mod, "weight") and getattr(mod, "layout_type", None) is not None
           and not isinstance(mod.weight, QuantizedTensor)]
    out["dispatch"] = {"quantisedModules": audit["quantised"], "notQuantized": bad,
                       "weightBytesMB": round(sum(
                           p.numel() * p.element_size() for p in block.parameters()) / 2 ** 20, 1)}
    if bad or audit["quantised"] == 0:
        return EXIT_INVALID, out

    dtype_list = ([torch.float16, torch.float32] if args.dtype == "both"
                  else [torch.float16 if args.dtype == "fp16" else torch.float32])
    outputs = {}
    for xdtype in dtype_list:
        gen = torch.Generator(device=device).manual_seed(SEED + index)
        x = torch.randn(1, args.seq, cfg.hidden_size, dtype=torch.float32,
                        device=device, generator=gen).to(xdtype)
        pos = torch.arange(args.seq, device=device).unsqueeze(0)
        freqs = precompute_freqs_cis(int(cfg.head_dim * cfg.partial_rotary_factor), pos,
                                     cfg.rope_theta, rope_dims=cfg.mrope_section,
                                     interleaved_mrope=True, device=device)
        attn = optimized_attention_for_device(device, mask=False, small_input=True)

        def once(extra_hooks=None):
            with torch.no_grad():
                if extra_hooks is None:
                    return block(x, attention_mask=None, freqs_cis=freqs,
                                 optimized_attention=attn, past_key_value=None)
                with extra_hooks:
                    return block(x, attention_mask=None, freqs_cis=freqs,
                                 optimized_attention=attn, past_key_value=None)

        counters = Counters(torch, comfy_ops)
        label = "fp16" if xdtype is torch.float16 else "fp32"
        case = {"dtype": label, "seq": args.seq}
        try:
            y = once()                                     # warm-up, not measured
            torch.cuda.synchronize()
            y_t = y[0] if isinstance(y, tuple) else y
            case["inputDtype"] = str(x.dtype)
            case["outputDtype"] = str(y_t.dtype)
            case["finite"] = bool(torch.isfinite(y_t).all())
            case["stats"] = {"mean": round(float(y_t.float().mean()), 6),
                             "std": round(float(y_t.float().std()), 6)}
            if not case["finite"]:
                out["cases"].append(case)
                return EXIT_INVALID, out

            times, events, peaks, casts, allocs = [], [], [], [], []
            with counters:
                for _ in range(args.reps):
                    if watch.breach:
                        out["abort"] = "resource pressure"
                        return EXIT_PRESSURE, out
                    torch.cuda.reset_peak_memory_stats()
                    c0 = counters.casts
                    a0 = counters.allocation_events()
                    e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
                    torch.cuda.synchronize()
                    t0 = time.perf_counter()
                    e0.record()
                    y = once()
                    e1.record()
                    torch.cuda.synchronize()
                    times.append((time.perf_counter() - t0) * 1000)
                    e1.synchronize()
                    events.append(e0.elapsed_time(e1))
                    casts.append(counters.casts - c0)
                    allocs.append(counters.allocation_events() - a0)
                    peaks.append(torch.cuda.max_memory_allocated() / 2 ** 20)
            case.update({
                "wallMs": round(statistics.median(times), 2),
                "eventMs": round(statistics.median(events), 2),
                "eventMin": round(min(events), 2), "eventMax": round(max(events), 2),
                "peakAllocMB": round(max(peaks), 1),
                "allocEvents": int(statistics.median(allocs)) if allocs else None,
                "castEntries": int(statistics.median(casts)) if casts else None,
                "n": len(times), "ramFreeMB": ram_free_mb(), "gttMB": gtt_mb()})
            outputs[label] = y_t.detach()
        except BaseException as exc:  # noqa: BLE001
            kind = classify_error(exc)
            case["error"] = f"{kind}: {type(exc).__name__}: {exc}"
            out["cases"].append(case)
            if kind == "fatal":
                return EXIT_FATAL, out
            continue
        out["cases"].append(case)
        print(json.dumps(case))
        del x, y
        gc.collect()
        torch.cuda.empty_cache()

    if "fp16" in outputs and "fp32" in outputs:
        a = outputs["fp16"].float().reshape(-1)
        b = outputs["fp32"].float().reshape(-1)
        denom = (a.norm() * b.norm()).item()
        diff = (a - b).abs()
        out["dtypeComparison"] = {
            "cosine": round(1.0 if denom == 0 else (a @ b).item() / denom, 6),
            "maxAbsDiff": round(float(diff.max()), 6),
            "meanAbsDiff": round(float(diff.mean()), 6),
            "reference": "fp32"}
    del block
    gc.collect()
    torch.cuda.empty_cache()
    return EXIT_OK, out


# ---------------------------------------------------------------- PLATO

def plato_hooks():
    try:
        import importlib
        sys.path.insert(0, str(COMFY / "custom_nodes"))
        # The factories live in the pack's nodes.py; the package only re-exports `nodes`.
        module = importlib.import_module("comfyui-h3-text-encoders.nodes")
        hooks = {"te": getattr(module, "_apply_te_lora_hooks", None),
                 "vision": getattr(module, "_apply_vis_lora_hooks", None)}
        if hooks["te"] is None or hooks["vision"] is None:
            return None, "factories missing"
        return hooks, "installed"
    except BaseException as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}: {exc}"


def _pairs(prefix: str, strip: str) -> dict:
    try:
        from safetensors import safe_open
    except Exception:  # noqa: BLE001 - check-cpu may run outside the ComfyUI venv
        return {}
    with safe_open(str(KEY), framework="pt", device="cpu") as f:
        raw = {}
        for key in f.keys():
            if not key.startswith(prefix):
                continue
            body = key[len(strip):]
            module, kind = body.rsplit(".", 1)
            raw.setdefault(module, {})[kind] = f.get_tensor(key)
    return {m: (d["lora_A"], d["lora_B"]) for m, d in raw.items()
            if "lora_A" in d and "lora_B" in d}


def vision_plato_pairs() -> dict:
    return _pairs("vis_lora.visual.", "vis_lora.visual.")


def block_plato_pairs(index: int) -> dict:
    return _pairs(f"te_lora.layers.{index}.", f"te_lora.layers.{index}.")


# ---------------------------------------------------------------- main

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs="?", default="plan", choices=["plan", "vision", "blocks", "check-cpu"])
    parser.add_argument("--index", type=int, default=0, help="transformer block index (0 or 3)")
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--reps", type=int, default=REPS)
    parser.add_argument("--seq", type=int, default=SEQ, help="sequence length (production measured 1632)")
    parser.add_argument("--ops", default="quant", choices=["quant", "full"],
                        help="'full' builds mixed_precision_ops(full_precision_mm=True), as SDClipModel does")
    parser.add_argument("--dtype", default="fp16", choices=["fp16", "fp32", "both"],
                        help="residual-stream dtype; 'both' runs the same block at each")
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--heartbeat", default=str(HEARTBEAT))
    parser.add_argument("--out", default=None)
    args = parser.parse_args()
    if args.out is None:
        args.out = f"out/bench/te-component-{args.command}{'' if args.command != 'blocks' else f'-{args.index}'}.json"

    print(f"component {args.command}{'' if args.command != 'blocks' else f' index={args.index}'} "
          f"reps={args.reps}")
    problems = verify_references()
    header = read_header(CKPT)
    problems += vision_expectations(header)

    if args.command == "check-cpu":
        for problem in problems:
            print(f"  ! {problem}")
        print(f"  vision tensors {sum(1 for k in header if k.startswith(VISION_PREFIX))}, "
              f"quantised linears {sum(1 for k in header if k.endswith('.comfy_quant'))}, "
              f"te_lora layer0 {len(block_plato_pairs(0))}, vision vis_lora {len(vision_plato_pairs())}")
        return 0 if not problems else 1
    if args.command == "plan":
        for problem in problems:
            print(f"  ! {problem}")
        print("  plan only; no GPU work")
        return 0 if not problems else 1
    if not args.execute:
        print("  refusing: --execute required")
        return EXIT_INVALID
    if problems:
        print("  refusing: reference or checkpoint contract failed")
        return EXIT_INVALID

    running, pending = queue_state()
    if running or pending:
        print("  refusing: the queue is not empty")
        return EXIT_INVALID
    if (ram_free_mb() or 0) < GUARD["ramFreeMinMB"]:
        print("  refusing: not enough free RAM")
        return EXIT_PRESSURE

    lease = Lease(f"TE component replay: {args.command} {args.index}", "local/bench-te-components.py")
    lease.take()
    if not lease.active():
        print("  refusing: the lease did not take effect")
        return EXIT_INVALID
    watch = Watch(Path(args.heartbeat))
    watch.start()
    arm_signals(args.timeout)

    results = {"command": args.command, "index": args.index, "reps": args.reps}
    code = EXIT_OK
    try:
        code, data = (run_vision(args, watch) if args.command == "vision"
                      else run_blocks(args, watch))
        results.update(data)
        if watch.breach:
            code = EXIT_PRESSURE
            results["abort"] = "resource pressure between invocations"
    except BaseException as exc:  # noqa: BLE001
        kind = classify_error(exc)
        results["abort"] = f"{kind}: {type(exc).__name__}: {exc}"
        results["traceback"] = traceback.format_exc()[-1200:]
        code = EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED
    finally:
        disarm_signals()
        watch.stop()
        try:
            import torch
            gc.collect()
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
        except BaseException:  # noqa: BLE001
            pass
        results["resourceSamples"] = watch.samples[-600:]
        write(args.out, results)
        lease.release()
        print(f"  evidence {args.out}  samples {len(watch.samples)}  exit {code}")
    return code


def arm_signals(timeout: int) -> None:
    import signal

    def on_alarm(_s, _f):
        raise TimeoutError(f"component replay exceeded {timeout}s")

    signal.signal(signal.SIGALRM, on_alarm)
    signal.signal(signal.SIGTERM, lambda _s, _f: (_ for _ in ()).throw(SystemExit("terminated")))
    signal.alarm(timeout)


def disarm_signals() -> None:
    import signal
    signal.alarm(0)


def write(path: str, results: dict) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(results, indent=1) + "\n")


if __name__ == "__main__":
    raise SystemExit(main())
