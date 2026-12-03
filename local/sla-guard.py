#!/usr/bin/env python3
"""Vérifie que le nœud d'attention creuse installé est bien celui de RiverField.

Le nœud `H3SLAAttentionROCM` est publié sur le registry sous l'id
`riverfield-sla-attention` (dépôt ai-joe-git/comfyui-h3-sla-attention-rocm). Sa version
1.0.0 route l'attention par `comfy_kitchen.sol_attn` au lieu des kernels Triton, qui
figent gfx1151 sur les longues séquences et tuent la session graphique.

Ce garde-fou détecte un retour du kernel Triton : soit le paquet a été remplacé par
celui de patientx, soit il a été mis à jour depuis un autre dépôt.

    python3 local/sla-guard.py --check    # 0 = sol_attn, 2 = Triton revenu

Pour réparer : réinstaller le paquet depuis le registry.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
PACK = COMFY / "custom_nodes/riverfield-sla-attention"
PATCH_PY = PACK / "sla/patch.py"
MARKER = "RiverField local patch v2: native Sol-Attn"


def state() -> str:
    if not PATCH_PY.is_file():
        return "missing"
    return "patched" if MARKER in PATCH_PY.read_text() else "unpatched"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    current = state()
    if current == "missing":
        print(f"absent : {PACK}")
        print("réinstaller : curl -sSL https://cdn.comfy.org/ai-joe-git/riverfield-sla-attention/1.0.0/node.zip")
        return 2
    if current == "patched":
        print("ok : attention creuse = comfy-kitchen sol_attn (HIP)")
        return 0
    print("ATTENTION : ce n'est pas le paquet RiverField, le kernel Triton est revenu")
    print(f"réinstaller : {PACK}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
