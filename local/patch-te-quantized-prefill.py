#!/usr/bin/env python3
"""Install the consolidated RiverField H3 text-encoder compute policy (opt-in).

Two gates keep a quantised text encoder on ComfyUI's dequantising path:

  1. build time  - `mixed_precision_ops(quant_config, dtype, full_precision_mm=True)`
                    in `comfy/sd1_clip.py`;
  2. run time    - `ModelPatcher.load()` stamps `comfy_force_cast_weights=True` on every
                    module once the CLIP sets an fp32 compute dtype, so the cast
                    dequantises the weight before `F.linear`.

This installer applies the two production patches that open those gates for the H3
Qwen3.5 27B encoder only, plus selective PLATO donor extraction:

    patches/production/te-quantized-prefill.patch   comfy/sd1_clip.py
    patches/production/te-selective-donor.patch     custom_nodes/comfyui-h3-text-encoders/nodes.py

Nothing is enabled by installing. The policy stays inert until the worker is started
with one or more of:

    RIVERFIELD_TE_QUANTIZED_MM=1     open the build-time gate (qwen35_27b only)
    RIVERFIELD_TE_W4A8_PREFILL=1     open the forced-cast gate on every encode
    RIVERFIELD_TE_SELECTIVE_DONOR=1  keep only the donor states the PLATO key needs

With none set, both files behave exactly like upstream, and every other text encoder,
the vision tower, the fp32 residual stream and the fp32 conditioning output are
untouched.

Idempotent; keeps `.orig-riverfield-te` backups; `--check` verifies without writing;
`--revert` restores the pristine files.

    python3 local/patch-te-quantized-prefill.py [path-to-ComfyUI]
    python3 local/patch-te-quantized-prefill.py --check
    python3 local/patch-te-quantized-prefill.py --revert
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATCHES = ROOT / "patches" / "production"
DEFAULT_COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")

TARGETS = [
    ("te-quantized-prefill.patch", "comfy/sd1_clip.py",
     ("_rf_te_full_precision_mm", "_rf_te_apply_prefill_policy")),
    ("te-selective-donor.patch", "custom_nodes/comfyui-h3-text-encoders/nodes.py",
     ("_donor_selection", "_rf_selective_donor")),
]
BACKUP_SUFFIX = ".orig-riverfield-te"
OPT_IN = (
    "RIVERFIELD_TE_QUANTIZED_MM=1",
    "RIVERFIELD_TE_W4A8_PREFILL=1",
    "RIVERFIELD_TE_SELECTIVE_DONOR=1",
)


def compiled(path: Path) -> bool:
    return subprocess.run([sys.executable, "-m", "py_compile", str(path)],
                          capture_output=True).returncode == 0


def apply_one(comfy: Path, patch_name: str, rel: str, markers: tuple[str, ...],
              check: bool, revert: bool) -> int:
    target = comfy / rel
    patch = PATCHES / patch_name
    if not target.is_file():
        print(f"ERROR: {target} introuvable")
        return 1
    text = target.read_text()
    present = all(marker in text for marker in markers)
    backup = target.with_suffix(target.suffix + BACKUP_SUFFIX)

    if revert:
        if not backup.is_file():
            print(f"skip : {rel} (pas de sauvegarde {BACKUP_SUFFIX})")
            return 0
        shutil.copy2(backup, target)
        backup.unlink()
        print(f"revert: {rel}")
        return 0

    if present:
        print(f"ok   : {rel} déjà corrigé")
        return 0

    if check:
        result = subprocess.run(["patch", "-p1", "--dry-run", "--silent", "-i", str(patch)],
                                cwd=comfy, capture_output=True, text=True)
        if result.returncode != 0:
            print(f"FAIL : {rel} n'accepte pas {patch_name}\n{result.stdout}{result.stderr}")
            return 1
        print(f"check: {rel} accepterait {patch_name}")
        return 0

    if not backup.is_file():
        shutil.copy2(target, backup)
    result = subprocess.run(["patch", "-p1", "--silent", "-i", str(patch)],
                            cwd=comfy, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"FAIL : {patch_name}\n{result.stdout}{result.stderr}")
        shutil.copy2(backup, target)
        backup.unlink()
        return 1
    if not compiled(target):
        print(f"FAIL : {rel} ne compile pas après patch, restauration")
        shutil.copy2(backup, target)
        backup.unlink()
        return 1
    print(f"patch: {rel} <- {patch_name}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("comfy", nargs="?", default=str(DEFAULT_COMFY))
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--revert", action="store_true")
    args = parser.parse_args()
    comfy = Path(args.comfy)

    if not (comfy / "comfy").is_dir():
        print(f"ERROR: {comfy} ne ressemble pas à une installation ComfyUI")
        return 1

    failures = 0
    for patch_name, rel, markers in TARGETS:
        failures += apply_one(comfy, patch_name, rel, markers, args.check, args.revert)
    if failures:
        return 1
    if not (args.revert or args.check):
        print("\nInerte tant que le worker n'est pas lancé avec l'un de :")
        for flag in OPT_IN:
            print(f"  {flag}")
        print("Redémarrer le backend pour charger le patch.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
