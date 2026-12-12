#!/usr/bin/env python3
"""Verify that the installed H3 sparse-attention node is the RiverField one.

The node `H3SLAAttentionROCM` is published as `riverfield-sla-attention`
(repository `ai-joe-git/comfyui-h3-sla-attention-rocm`). Its whole reason to
exist is that the Triton kernels in `sla/kernel.py` / `sla/spark.py` never return
on gfx1151 past ~50k tokens: the GPU wedges, `ring gfx_0.0.0 timeout` is logged,
the ring is reset, and the reset kills the desktop session. The RiverField build
routes the same block top-k routing through `comfy_kitchen.sol_attn` (HIP).

This guard inspects the actual implementation rather than trusting a marker:

* package identity (name and version from ``pyproject.toml``)
* the sparse path really calls ``comfy_kitchen.sol_attn``
* ``tail`` value (True is the only validated setting)
* sparse compute dtype: native BF16 or the forced FP16 downcast
* ``token_aug`` value
* the Triton fallback is still present but is a fallback, not the main path

    python3 local/sla-guard.py --check                     # installed package
    python3 local/sla-guard.py --root packages/riverfield-sla-attention
    python3 local/sla-guard.py --check --expect-dtype native --expect-token-aug 0

Exit codes: 0 = RiverField sol_attn path, 2 = missing / Triton back / failed
assertion.
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

DEFAULT_ROOT = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/custom_nodes/riverfield-sla-attention")

_NATIVE = {"", "native", "none", "auto", "model", "off"}
_DTYPE_NAMES = {
    ("fp16",): "float16", ("float16",): "float16", ("half",): "float16",
    ("bf16",): "bfloat16", ("bfloat16",): "bfloat16",
    ("fp32",): "float32", ("float32",): "float32",
}


def _toml(path: Path, field: str) -> str | None:
    if not path.is_file():
        return None
    m = re.search(rf'^{field}\s*=\s*"([^"]*)"', path.read_text(errors="replace"), re.M)
    return m.group(1) if m else None


def _resolve_dtype_name(raw: str | None) -> str:
    key = (raw or "").strip().lower()
    if key in _NATIVE:
        return "native"
    return _DTYPE_NAMES.get((key,), key or "native")


def inspect(root: Path) -> dict:
    patch = root / "sla/patch.py"
    info = {
        "root": str(root),
        "exists": patch.is_file(),
        "name": _toml(root / "pyproject.toml", "name"),
        "version": _toml(root / "pyproject.toml", "version"),
        "sol_attn": False,
        "tail": "unknown",
        "sparse_dtype": "unknown",
        "token_aug": "unknown",
        "triton_fallback": False,
        "env_dtype_knob": False,
        "env_token_aug_knob": False,
    }
    if not info["exists"]:
        return info
    text = patch.read_text(errors="replace")

    # Strip comments so a docstring mention ("token_aug=256 is slower") cannot be
    # mistaken for the executed value.
    code = "\n".join(line.split("#", 1)[0] for line in text.splitlines())

    info["sol_attn"] = "comfy_kitchen.sol_attn(" in code
    m = re.search(r"tail\s*=\s*(True|False)", code)
    if m:
        info["tail"] = m.group(1)
    info["triton_fallback"] = "falling back to" in code.lower() and "triton" in code.lower()

    # dtype: literal assignment (1.0.0) or env-driven (1.0.1)
    m = re.search(r"^_SPARSE_COMPUTE_DTYPE\s*=\s*(.+)$", text, re.M)
    if m:
        value = m.group(1).strip()
        if value.startswith("resolve_sparse_dtype("):
            info["env_dtype_knob"] = True
            default = re.search(r'os\.environ\.get\(\s*"RIVERFIELD_SLA_SPARSE_DTYPE"\s*\)', value)
            raw = os.environ.get("RIVERFIELD_SLA_SPARSE_DTYPE") if default else None
            info["sparse_dtype"] = _resolve_dtype_name(raw)
        elif value == "None":
            info["sparse_dtype"] = "native"
        else:
            info["sparse_dtype"] = value.replace("torch.", "").strip()

    # token augmentation: env-driven knob (1.0.1) or a literal kwarg (1.0.0)
    start = code.find("comfy_kitchen.sol_attn(")
    window = code[start:start + 800] if start >= 0 else ""
    if "RIVERFIELD_SLA_TOKEN_AUG" in code:
        info["env_token_aug_knob"] = True
        raw = os.environ.get("RIVERFIELD_SLA_TOKEN_AUG", "0")
        try:
            info["token_aug"] = str(max(0, int(raw)))
        except ValueError:
            info["token_aug"] = "0"
    else:
        m = re.search(r"token_aug\s*=\s*(\d+)", window)
        info["token_aug"] = m.group(1) if m else "0"
    return info


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="kept for compatibility")
    parser.add_argument("--root", default=str(DEFAULT_ROOT))
    parser.add_argument("--expect-dtype", choices=["native", "float16", "bfloat16", "float32"])
    parser.add_argument("--expect-token-aug", type=int)
    args = parser.parse_args()

    info = inspect(Path(args.root))
    if not info["exists"]:
        print(f"absent : {info['root']}")
        print("réinstaller : curl -sSL https://cdn.comfy.org/ai-joe-git/riverfield-sla-attention/1.0.0/node.zip")
        return 2

    problems = []
    if info["name"] != "riverfield-sla-attention":
        problems.append(f"package name is {info['name']!r}, not riverfield-sla-attention")
    if not info["sol_attn"]:
        problems.append("the sparse path does not call comfy_kitchen.sol_attn")
    if info["tail"] == "False":
        problems.append("tail=False is not a validated setting (cosine 0.46 vs dense)")
    if args.expect_dtype and info["sparse_dtype"] != args.expect_dtype:
        problems.append(f"sparse dtype is {info['sparse_dtype']}, expected {args.expect_dtype}")
    if args.expect_token_aug is not None and info["token_aug"] != str(args.expect_token_aug):
        problems.append(f"token_aug is {info['token_aug']}, expected {args.expect_token_aug}")

    print(f"{info['name']} {info['version']}  ({info['root']})")
    print(f"  sparse path   : {'sol_attn (HIP)' if info['sol_attn'] else 'NOT sol_attn'}")
    print(f"  tail          : {info['tail']}")
    print(f"  sparse dtype  : {info['sparse_dtype']}"
          + ("  [env RIVERFIELD_SLA_SPARSE_DTYPE]" if info["env_dtype_knob"] else ""))
    print(f"  token_aug     : {info['token_aug']}"
          + ("  [env RIVERFIELD_SLA_TOKEN_AUG]" if info["env_token_aug_knob"] else ""))
    print(f"  Triton fallback: {'present (safety net only)' if info['triton_fallback'] else 'absent'}")

    if problems:
        for p in problems:
            print(f"  FAIL: {p}")
        print("reinstall the RiverField package, or fix the deviation before a long run")
        return 2

    if info["sparse_dtype"] == "float16":
        print("  note: forced FP16 downcast (configuration B). The lab-validated setting is"
              " native BF16 (configuration C, packages/riverfield-sla-attention 1.0.1).")
    print("ok : attention sparse = comfy-kitchen sol_attn (HIP)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
