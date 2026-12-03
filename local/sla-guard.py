#!/usr/bin/env python3
"""Vérifier — et au besoin réappliquer — le patch Sol-Attn du nœud H3 SLA.

Le patch vit dans `custom_nodes/comfyui-h3-sla-attention-rocm/sla/patch.py`, un fichier
versionné par git : tout `git checkout`, `git pull` ou réinstallation du nœud le réécrit
et remet le kernel Triton en place. C'est cette régression qui tue la session graphique.

    python local/sla-guard.py --check     # code retour 0 si patché, 2 sinon
    python local/sla-guard.py --apply     # réapplique si nécessaire

À brancher sur une unité systemd --user (voir --unit-help).
"""
from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
PATCH_PY = COMFY / "custom_nodes/comfyui-h3-sla-attention-rocm/sla/patch.py"
PATCHER = Path(__file__).resolve().with_name("patch-h3-sla-solattn-v2.py")
MARKER = "RiverField local patch v2: native Sol-Attn"

UNIT_SERVICE = """[Unit]
Description=Réapplique le patch Sol-Attn du nœud H3 SLA après une mise à jour

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 {guard} --apply
"""

UNIT_PATH = """[Unit]
Description=Surveille sla/patch.py du nœud H3 SLA

[Path]
PathModified={patch}

[Install]
WantedBy=default.target
"""


def state() -> str:
    if not PATCH_PY.is_file():
        return "missing"
    return "patched" if MARKER in PATCH_PY.read_text() else "unpatched"


def main() -> int:
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--check", action="store_true")
    group.add_argument("--apply", action="store_true")
    group.add_argument("--unit-help", action="store_true")
    args = parser.parse_args()

    if args.unit_help:
        print("--- ~/.config/systemd/user/riverfield-sla-guard.service ---")
        print(UNIT_SERVICE.format(guard=Path(__file__).resolve()))
        print("--- ~/.config/systemd/user/riverfield-sla-guard.path ---")
        print(UNIT_PATH.format(patch=PATCH_PY))
        print("systemctl --user daemon-reload")
        print("systemctl --user enable --now riverfield-sla-guard.path")
        return 0

    current = state()
    if current == "missing":
        print(f"absent : {PATCH_PY}")
        return 1

    if args.apply:
        if current == "patched":
            print("déjà patché")
            return 0
        result = subprocess.run([sys.executable, str(PATCHER)], capture_output=True, text=True)
        sys.stdout.write(result.stdout)
        sys.stderr.write(result.stderr)
        return result.returncode

    if current == "patched":
        print("patché : le kernel Triton est contourné")
        return 0
    print("NON PATCHÉ : le nœud repassera par le kernel Triton et peut figer le GPU")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
