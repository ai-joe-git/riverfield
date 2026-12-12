#!/usr/bin/env python3
"""Component replays of the Qwen text encoder: vision tower and two LM blocks.

PREPARED, NOT EXECUTED. CPU validation only (`--check-cpu`), which reads the
checkpoint header and the installed source, never a GPU.

Two subcommands:

  vision   the real `Qwen35VisionModel` (27 blocks, hidden 1152, patch 16, merge 2,
           no deepstack in this checkpoint), constructed with ComfyUI's ops and loaded
           from `model.visual.*` only, run on the four W3 references at the native
           low-resolution sizes. Reports image preprocessing, weight load, forward and
           merge separately.
  blocks   one real `Qwen35TransformerBlock` for layer 0 (GatedDeltaNet) and layer 3
           (full attention), loaded from `model.language_model.layers.N.*` only, run at
           S=1643 with the native MixedPrecisionOps / W4A8 ConvRot dispatch, with and
           without the PLATO TE-LoRA hooks.

What they reproduce and what they cannot is written out in
`docs/te-component-replay-plan.md`; the short version is that they reproduce the
module, the weights and the dispatch, and not the 64-layer loop, the PLATO wrapper's
tokenizer/projection/sink, prefetch/offload, or the managed worker's lifecycle.

    python3 local/bench-te-components.py --check-cpu
    python3 local/bench-te-w4a8-watchdog.py --bench local/bench-te-components.py -- vision --execute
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
REFS = [Path("out/history/20261212-180800456-1221") / f"input-image{i}.png" for i in range(1, 5)]
HEARTBEAT = ROOT / "out/bench/te-components.heartbeat"

VISION_PREFIX = "model.visual."
LM_PREFIX = "model.language_model.layers."
BLOCK_INDEXES = (0, 3)          # 0 = GatedDeltaNet, 3 = full attention
SEQ = 1643
REPS = 5
SEED = 20261212
GROUP_SIZE, CONVROT = 16, 256

# low-resolution stage of the W3 graph: 480x480 x3 and 640x352
REF_SIZES = [(480, 480), (480, 480), (640, 352), (480, 480)]

EXIT_OK, EXIT_FATAL, EXIT_PRESSURE, EXIT_TIMEOUT, EXIT_UNSUPPORTED, EXIT_INVALID = 0, 2, 3, 4, 5, 6


# ---------------------------------------------------------------- metadata checks

def read_header(path: Path) -> dict:
    import struct
    with path.open("rb") as f:
        length = struct.unpack("<Q", f.read(8))[0]
        return json.loads(f.read(length))


def vision_expectations(header: dict) -> list[str]:
    problems = []
    for key in ("patch_embed.proj.weight", "patch_embed.proj.bias",
                "pos_embed.weight", "merger.norm.weight", "merger.linear_fc1.weight",
                "merger.linear_fc2.weight", "blocks.0.attn.qkv.weight",
                "blocks.26.mlp.linear_fc2.weight"):
        if VISION_PREFIX + key not in header:
            problems.append(f"missing {VISION_PREFIX}{key}")
    if any("deepstack" in k for k in header if k.startswith(VISION_PREFIX)):
        problems.append("this checkpoint has deepstack mergers; the replay assumes none")
    return problems


def block_expectations(header: dict, index: int) -> list[str]:
    problems = []
    prefix = f"{LM_PREFIX}{index}."
    needed = ["input_layernorm.weight", "post_attention_layernorm.weight",
              "mlp.gate_proj.weight", "mlp.up_proj.weight", "mlp.down_proj.weight",
              "mlp.gate_proj.weight_s_rel", "mlp.gate_proj.weight_s_channel",
              "mlp.gate_proj.weight_codebook", "mlp.gate_proj.comfy_quant"]
    linear_attn = f"{prefix}linear_attn.in_proj_qkv.weight" in header
    needed += ([f"linear_attn.{n}.weight" for n in
                ("in_proj_qkv", "in_proj_z", "in_proj_a", "in_proj_b", "out_proj", "conv1d")]
               + ["linear_attn.norm.weight", "linear_attn.A_log", "linear_attn.dt_bias"]
               if linear_attn else
               [f"self_attn.{n}.weight" for n in ("q_proj", "k_proj", "v_proj", "o_proj")]
               + ["self_attn.q_norm.weight", "self_attn.k_norm.weight"])
    for name in needed:
        if prefix + name not in header:
            problems.append(f"missing {prefix}{name}")
    for name in ("mlp.gate_proj", "mlp.up_proj", "mlp.down_proj"):
        for suffix in (".weight_s_rel", ".weight_s_channel", ".weight_codebook", ".comfy_quant"):
            if prefix + name + suffix not in header:
                problems.append(f"missing {prefix}{name}{suffix}")
    return problems


def lora_expectations() -> list[str]:
    problems = []
    if not KEY.is_file():
        return [f"PLATO key missing: {KEY}"]
    header = read_header(KEY)
    for index in BLOCK_INDEXES:
        for name in ("mlp.gate_proj", "mlp.up_proj", "mlp.down_proj"):
            for kind in ("lora_A", "lora_B"):
                key = f"te_lora.layers.{index}.{name}.{kind}"
                if key not in header:
                    problems.append(f"missing {key}")
    return problems


def plan() -> dict:
    return {"checkpoint": str(CKPT), "key": str(KEY), "seq": SEQ,
            "blocks": list(BLOCK_INDEXES), "reps": REPS, "seed": SEED,
            "vision": {"expectedPreMergeTokens": 3580, "expectedMergedTokens": 895,
                       "refSizes": [f"{w}x{h}" for w, h in REF_SIZES],
                       "depth": 27, "hidden": 1152, "patch": 16, "merge": 2,
                       "outHidden": 5120},
            "note": "vision + two blocks; the 64-layer loop and the PLATO wrapper are not reproduced"}


# ---------------------------------------------------------------- vision replay

def build_vision(torch, comfy_ops, device, dtype):
    qwen35 = sys.modules["comfy.text_encoders.qwen35"]
    cfg = dict(qwen35.QWEN35_VISION_DEFAULTS)
    cfg.update(qwen35.QWEN35_MODELS["qwen35_27b"]["vision"])
    cfg["out_hidden_size"] = 5120
    ops = comfy_ops.mixed_precision_ops({}, dtype)
    return qwen35.Qwen35VisionModel(cfg, device=device, dtype=dtype, ops=ops), cfg


def load_vision(torch, safe_open, model, device, dtype):
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        keys = [k for k in f.keys() if k.startswith(VISION_PREFIX)]
        state = {k[len(VISION_PREFIX):]: f.get_tensor(k).to(device=device, dtype=dtype) for k in keys}
    missing, unexpected = model.load_state_dict(state, strict=False)
    return list(missing), list(unexpected)


def vision_inputs(torch, comfy_qwen_vl, device):
    patches, grids = [], []
    for path, (w, h) in zip(REFS, REF_SIZES):
        from PIL import Image
        import numpy as np
        img = Image.open(path).convert("RGB").resize((w, h), Image.LANCZOS)
        arr = torch.from_numpy(np.asarray(img)).to(device=device, dtype=torch.float32).div_(255.0)[None]
        p, g = comfy_qwen_vl.process_qwen2vl_images(
            arr, patch_size=16, temporal_patch_size=2, merge_size=2,
            image_mean=[0.5, 0.5, 0.5], image_std=[0.5, 0.5, 0.5])
        patches.append(p)
        grids.append(g)
    return torch.cat(patches, dim=0), torch.cat(grids, dim=0)


def run_vision(args):
    sys.path.insert(0, str(COMFY))
    import torch
    import comfy.ops as comfy_ops
    import comfy.text_encoders.qwen_vl as comfy_qwen_vl
    from safetensors import safe_open

    device, dtype = torch.device("cuda"), torch.float16
    model, cfg = build_vision(torch, comfy_ops, device, dtype)
    model.eval()
    out = {"kind": "vision", "config": cfg, "cases": []}

    t0 = time.perf_counter()
    missing, unexpected = load_vision(torch, safe_open, model, device, dtype)
    torch.cuda.synchronize()
    out["loadMs"] = round((time.perf_counter() - t0) * 1000, 1)
    out["missing"], out["unexpected"] = missing, unexpected
    if unexpected:
        print(f"  ! unexpected weights: {unexpected[:5]}")
        return EXIT_INVALID, out

    hooks, hooks_kind = plato_hooks()
    vis_pairs = {}
    if hooks is not None:
        from safetensors import safe_open as _so
        with _so(str(KEY), framework="pt", device="cpu") as f:
            raw = {}
            for key in f.keys():
                if not key.startswith("vis_lora.visual."):
                    continue
                body = key[len("vis_lora.visual."):]
                module, kind = body.rsplit(".", 1)
                raw.setdefault(module, {})[kind] = f.get_tensor(key)
        vis_pairs = {m: (d["lora_A"], d["lora_B"]) for m, d in raw.items()
                     if "lora_A" in d and "lora_B" in d}
    out["plato"] = {"hooks": hooks_kind, "visionModules": len(vis_pairs)}

    grabbed = {}
    handle = model.blocks[-1].register_forward_hook(lambda _m, _i, o: grabbed.__setitem__("x", o))
    try:
        t0 = time.perf_counter()
        x, grid = vision_inputs(torch, comfy_qwen_vl, device)
        torch.cuda.synchronize()
        out["preprocessMs"] = round((time.perf_counter() - t0) * 1000, 1)
        out["preMergeTokens"] = int(x.shape[0])
        out["grid"] = grid.tolist()

        times, merges, allocs = [], [], []
        for _ in range(args.reps):
            torch.cuda.reset_peak_memory_stats()
            e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            e0.record()
            with torch.no_grad():
                if hooks is not None and vis_pairs:
                    with hooks["vision"](model, vis_pairs, 1.0):
                        merged = model(x, grid)
                else:
                    merged = model(x, grid)
            e1.record()
            torch.cuda.synchronize()
            times.append((time.perf_counter() - t0) * 1000)
            e1.synchronize()
            e0.synchronize()
            allocs.append(torch.cuda.max_memory_allocated() / 2 ** 20)
            captured = grabbed.get("x")
            if captured is not None:
                me0, me1 = torch.cuda.Event(True), torch.cuda.Event(True)
                me0.record()
                with torch.no_grad():
                    model.merger(captured)
                me1.record()
                me1.synchronize()
                merges.append(me0.elapsed_time(me1))
        out["cases"].append({
            "forwardMs": round(statistics.median(times), 2),
            "forwardMin": round(min(times), 2), "forwardMax": round(max(times), 2),
            "mergeMs": round(statistics.median(merges), 2) if merges else None,
            "mergedTokens": int(merged.shape[0]),
            "peakAllocMB": round(max(allocs), 1),
            "n": len(times),
            "ramFreeMB": ram_free_mb(), "gttMB": gtt_mb(),
        })
    finally:
        handle.remove()
    return EXIT_OK, out


# ---------------------------------------------------------------- block replay

def build_block(torch, comfy_ops, qwen35, cfg, index, device, dtype):
    ops = comfy_ops.mixed_precision_ops({}, dtype)
    return qwen35.Qwen35TransformerBlock(cfg, index=index, device=device, dtype=dtype, ops=ops)


def load_block(torch, safe_open, qwen35, block, index, device, dtype):
    """Load one layer's real weights, quantised ones as QuantizedTensor, as the loader does."""
    from comfy_kitchen.tensor import QuantizedTensor

    prefix = f"{LM_PREFIX}{index}."
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        keys = [k for k in f.keys() if k.startswith(prefix)]
        raw = {k[len(prefix):]: f.get_tensor(k) for k in keys}
    loaded, quantised = 0, 0
    for name, module in block.named_modules():
        wkey = name + ".weight"
        if wkey not in raw:
            continue
        qdata = raw[wkey]
        s_rel = raw.get(name + ".weight_s_rel")
        if s_rel is None:
            module.weight = torch.nn.Parameter(qdata.to(device=device, dtype=dtype), requires_grad=False)
            loaded += 1
            continue
        params = qwen35_quant_layout().Params(
            scale=s_rel.to(device=device),
            orig_dtype=dtype,
            orig_shape=(qdata.shape[0], qdata.shape[1] * 2),
            s_channel=raw[name + ".weight_s_channel"].to(device=device),
            codebook=raw[name + ".weight_codebook"].to(device=device),
            group_size=GROUP_SIZE, convrot_groupsize=CONVROT)
        module.quant_format = "asym_w4a8_int8"
        module.layout_type = "AsymW4A8Int8Layout"
        module.weight = torch.nn.Parameter(
            QuantizedTensor(qdata.to(device=device), "AsymW4A8Int8Layout", params), requires_grad=False)
        quantised += 1
    return {"plain": loaded, "quantised": quantised}


def qwen35_quant_layout():
    from comfy_kitchen.tensor.w4a8_int8 import AsymW4A8Int8Layout
    return AsymW4A8Int8Layout


def plato_pairs(torch, index: int):
    """The key's TE LoRA entries for this layer, remapped to block-local module names."""
    from safetensors import safe_open
    with safe_open(str(KEY), framework="pt", device="cpu") as f:
        keys = list(f.keys())
        pairs = {}
        for key in keys:
            if not key.startswith(f"te_lora.layers.{index}."):
                continue
            body = key[len(f"te_lora.layers.{index}."):]
            module, kind = body.rsplit(".", 1)
            pairs.setdefault(module, {})[kind] = f.get_tensor(key)
    return {m: (d["lora_A"], d["lora_B"]) for m, d in pairs.items() if "lora_A" in d and "lora_B" in d}


def plato_hooks():
    """The installed TE and vision hook factories, imported the way ComfyUI loads the pack."""
    try:
        import importlib
        sys.path.insert(0, str(COMFY / "custom_nodes"))
        module = importlib.import_module("comfyui-h3-text-encoders")
        return {"te": module._apply_te_lora_hooks, "vision": module._apply_vis_lora_hooks}, "installed"
    except BaseException as exc:  # noqa: BLE001
        print(f"  ! PLATO hooks unavailable: {type(exc).__name__}: {exc}")
        return None, "unavailable"


def run_blocks(args):
    sys.path.insert(0, str(COMFY))
    import torch
    import comfy.ops as comfy_ops
    import comfy.model_management  # noqa: F401  (the pack's import path needs it)
    import comfy.text_encoders.qwen35 as qwen35
    from safetensors import safe_open
    from comfy.ldm.modules.attention import optimized_attention_for_device
    from comfy.text_encoders.llama import precompute_freqs_cis

    device, dtype = torch.device("cuda"), torch.float16
    cfg = qwen35._make_config("qwen35_27b", {})
    hooks, hooks_kind = plato_hooks()
    te_hook = hooks["te"] if hooks else None
    out = {"kind": "blocks", "seq": SEQ, "hooks": hooks_kind, "cases": []}

    for index in BLOCK_INDEXES:
        case = {"index": index}
        try:
            block = build_block(torch, comfy_ops, qwen35, cfg, index, device, dtype)
            block.eval()
            t0 = time.perf_counter()
            case["weights"] = load_block(torch, safe_open, qwen35, block, index, device, dtype)
            torch.cuda.synchronize()
            case["loadMs"] = round((time.perf_counter() - t0) * 1000, 1)

            gen = torch.Generator(device=device).manual_seed(SEED + index)
            x = torch.randn(1, SEQ, cfg.hidden_size, dtype=dtype, device=device, generator=gen)
            pos = torch.arange(SEQ, device=device).unsqueeze(0)
            freqs = precompute_freqs_cis(int(cfg.head_dim * cfg.partial_rotary_factor), pos,
                                         cfg.rope_theta, rope_dims=cfg.mrope_section,
                                         interleaved_mrope=True, device=device)
            attn = optimized_attention_for_device(device, mask=False, small_input=True)

            def once():
                with torch.no_grad():
                    return block(x, attention_mask=None, freqs_cis=freqs,
                                 optimized_attention=attn, past_key_value=None)

            times, events, allocs = [], [], []
            for _ in range(args.reps):
                torch.cuda.reset_peak_memory_stats()
                e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
                torch.cuda.synchronize()
                t0 = time.perf_counter()
                e0.record()
                y = once()
                e1.record()
                torch.cuda.synchronize()
                times.append((time.perf_counter() - t0) * 1000)
                e1.synchronize()
                e0.synchronize()
                events.append(e0.elapsed_time(e1))
                allocs.append(torch.cuda.max_memory_allocated() / 2 ** 20)
            case.update({"wallMs": round(statistics.median(times), 2),
                         "wallMin": round(min(times), 2), "wallMax": round(max(times), 2),
                         "eventMs": round(statistics.median(events), 2),
                         "peakAllocMB": round(max(allocs), 1), "n": len(times),
                         "finite": bool(torch.isfinite(y).all())})

            if te_hook is not None:
                pairs = plato_pairs(torch, index)
                case["platoModules"] = len(pairs)
                if pairs:
                    ht, he, hall = [], [], []
                    for _ in range(args.reps):
                        torch.cuda.reset_peak_memory_stats()
                        e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
                        torch.cuda.synchronize()
                        t0 = time.perf_counter()
                        e0.record()
                        with te_hook(block, pairs, 1.0):
                            y2 = once()
                        e1.record()
                        torch.cuda.synchronize()
                        ht.append((time.perf_counter() - t0) * 1000)
                        e1.synchronize()
                        e0.synchronize()
                        he.append(e0.elapsed_time(e1))
                        hall.append(torch.cuda.max_memory_allocated() / 2 ** 20)
                    case["withPlato"] = {"wallMs": round(statistics.median(ht), 2),
                                         "eventMs": round(statistics.median(he), 2),
                                         "deltaMs": round(statistics.median(he) - case["eventMs"], 2),
                                         "peakAllocMB": round(max(hall), 1), "n": len(ht)}
            del block, x
            gc.collect()
            torch.cuda.empty_cache()
        except BaseException as exc:  # noqa: BLE001
            kind = classify_error(exc)
            case["error"] = f"{kind}: {type(exc).__name__}: {exc}"
            case["traceback"] = traceback.format_exc()[-900:]
            out["cases"].append(case)
            return (EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED), out
        out["cases"].append(case)
        print(json.dumps(case))
    return EXIT_OK, out


# ---------------------------------------------------------------- CPU validation

def check_cpu() -> int:
    problems = []
    if not CKPT.is_file():
        return print("checkpoint missing") or 1
    header = read_header(CKPT)
    problems += vision_expectations(header)
    for index in BLOCK_INDEXES:
        problems += block_expectations(header, index)
    problems += lora_expectations()

    # counts, to show the plan matches the checkpoint
    vis = [k for k in header if k.startswith(VISION_PREFIX)]
    blocks = sum(1 for k in header if k.startswith(f"{VISION_PREFIX}blocks."))
    print(f"  vision tensors {len(vis)}  block tensors {blocks}  "
          f"quantised linears {sum(1 for k in header if k.endswith('.comfy_quant'))}")
    for index in BLOCK_INDEXES:
        prefix = f"{LM_PREFIX}{index}."
        keys = [k for k in header if k.startswith(prefix)]
        print(f"  layer {index}: {len(keys)} tensors, "
              f"{'linear_attn' if prefix + 'linear_attn.in_proj_qkv.weight' in header else 'self_attn'}")
    for p in problems:
        print(f"  ! {p}")
    return 0 if not problems else 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs="?", default="plan", choices=["plan", "vision", "blocks", "check-cpu"])
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--reps", type=int, default=REPS)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--heartbeat", default=str(HEARTBEAT))
    parser.add_argument("--out", default="out/bench/te-components.json")
    args = parser.parse_args()

    p = plan()
    print(f"components: vision + blocks {p['blocks']} at S={SEQ}, seed {SEED}, reps {args.reps}")

    if args.command == "check-cpu":
        return check_cpu()
    if args.command == "plan":
        for problem in (vision_expectations(read_header(CKPT)) + lora_expectations()):
            print(f"  ! {problem}")
        print("\nplan only. No GPU work.")
        return 0
    if not args.execute:
        print("\nrefusing: --execute is required for the GPU replay")
        return EXIT_INVALID

    if os_environ_empty() == "":
        print("refusing to execute with the GPU hidden")
        return EXIT_INVALID
    running, pending = queue_state()
    if running or pending:
        print("refusing: the ComfyUI queue is not empty")
        return EXIT_INVALID
    if (ram_free_mb() or 0) < GUARD["ramFreeMinMB"]:
        print("refusing: not enough free RAM")
        return EXIT_PRESSURE

    lease = Lease(f"TE component replay: {args.command}", "local/bench-te-components.py")
    lease.take()
    if not lease.active():
        print("refusing: the diagnostic lease did not take effect")
        return EXIT_INVALID
    watch = Watch(Path(args.heartbeat))
    watch.start()
    signal_handlers(args.timeout)
    results = {"plan": p, "command": args.command}
    exit_code = EXIT_OK
    try:
        exit_code, data = run_vision(args) if args.command == "vision" else run_blocks(args)
        results["data"] = data
    except BaseException as exc:  # noqa: BLE001
        kind = classify_error(exc)
        results["abort"] = f"{kind}: {type(exc).__name__}: {exc}"
        results["traceback"] = traceback.format_exc()[-1200:]
        exit_code = EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED
    finally:
        signal_alarm_off()
        watch.stop()
        try:
            import torch
            gc.collect()
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
        except BaseException:  # noqa: BLE001
            pass
        write(args.out, results)
        lease.release()
    return exit_code


def os_environ_empty() -> str:
    import os
    return os.environ.get("CUDA_VISIBLE_DEVICES", "")


def signal_handlers(timeout: int) -> None:
    import signal

    def on_timeout(_s, _f):
        raise TimeoutError("component replay exceeded its timeout")

    signal.signal(signal.SIGALRM, on_timeout)
    signal.signal(signal.SIGTERM, lambda _s, _f: (_ for _ in ()).throw(SystemExit("terminated")))
    signal.alarm(timeout)


def signal_alarm_off() -> None:
    import signal
    signal.alarm(0)


def write(path: str, results: dict) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(results, indent=1) + "\n")


if __name__ == "__main__":
    raise SystemExit(main())
