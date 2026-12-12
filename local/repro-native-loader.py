#!/usr/bin/env python3
"""Reproduce the native quantized-module loader on CPU and print the effective policy.

No GPU tensors, no forward pass. It builds the same `mixed_precision_ops` classes the
text encoder builds, feeds `_load_from_state_dict` the real gate_proj tensors from the
checkpoint, and reports what the module would actually do.

    python3 local/repro-native-loader.py
    python3 local/repro-native-loader.py --prefix model.language_model.layers.3.self_attn.q_proj
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path

COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
CKPT = COMFY / "models/text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors"
DEFAULT_PREFIX = "model.language_model.layers.0.mlp.gate_proj"


def read_tensor(f, header, name):
    entry = header[name]
    start, stop = entry["data_offsets"]
    dtype_map = {"I8": "int8", "F8_E4M3": None, "F32": "float32", "U8": "uint8"}
    dtype = dtype_map.get(entry["dtype"], entry["dtype"])
    import torch
    f.seek(8 + header["__len__"] + start)
    raw = f.read(stop - start)
    if entry["dtype"] == "F8_E4M3":
        return torch.frombuffer(bytearray(raw), dtype=torch.uint8).view(torch.float8_e4m3fn).reshape(entry["shape"])
    return torch.frombuffer(bytearray(raw), dtype=getattr(torch, dtype)).reshape(entry["shape"])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--prefix", default=DEFAULT_PREFIX)
    args = parser.parse_args()

    sys.path.insert(0, str(COMFY))
    import torch
    import comfy.ops as ops

    with CKPT.open("rb") as f:
        length = struct.unpack("<Q", f.read(8))[0]
        header = json.loads(f.read(length))
        header.pop("__metadata__", None)
        header["__len__"] = length
        names = [k for k in header if k.startswith(args.prefix + ".")]
        tensors = {k[len(args.prefix) + 1:]: read_tensor(f, header, k) for k in names}

    quant = tensors.pop("comfy_quant")
    weight = tensors.pop("weight")
    out = {"prefix": args.prefix, "weightShape": list(weight.shape),
           "comfyQuant": json.loads(bytes(quant.tolist()).decode())}

    for label, full in (("production", True), ("policy_off", False)):
        ops_cls = ops.mixed_precision_ops({"mixed_ops": True}, torch.float16,
                                          full_precision_mm=full)
        lin = ops_cls.Linear(weight.shape[1] * 2, weight.shape[0], bias=False,
                             device="cpu", dtype=torch.float16)
        sd = {f"w.{k}": v for k, v in tensors.items()}
        sd["w.weight"] = weight
        sd["w.comfy_quant"] = quant
        missing, unexpected, errors = [], [], []
        lin._load_from_state_dict(sd, "w.", {}, True, missing, unexpected, errors)
        can = lin.can_use_quantized_matmul([])
        use_quantized = (getattr(lin, "layout_type", None) is not None
                         and not isinstance(None, type(lin.weight))
                         and not lin._full_precision_mm
                         and not getattr(lin, "comfy_force_cast_weights", False)
                         and len(lin.weight_function) == 0 and len(lin.bias_function) == 0)
        out[label] = {
            "classFullPrecision": full,
            "instance_full_precision_mm": bool(lin._full_precision_mm),
            "full_precision_mm_config": bool(lin._full_precision_mm_config),
            "quant_format": getattr(lin, "quant_format", None),
            "layout_type": getattr(lin, "layout_type", None),
            "weightIsQuantizedTensor": type(lin.weight).__name__,
            "can_use_quantized_matmul": bool(can),
            "would_take_quantized_branch": bool(use_quantized),
            "disabled_formats": list(getattr(lin, "_disabled_formats", [])),
            "weightFunctions": len(lin.weight_function),
        }
    print(json.dumps(out, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
