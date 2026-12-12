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

With none set, both files behave exactly like upstream.

Installation is transactional across both files:
  * both patches are preflight-validated (dry run on a copy) before anything is written;
  * any failure restores every target byte-for-byte to its pre-operation state;
  * backups carry provenance (`<target>.orig-riverfield-te` plus a sidecar JSON with the
    source hash) and a stale backup never overwrites newer upstream source: if the live
    file is neither the recorded pre-image nor the recorded patched image, the old backup
    is archived as `.stale-<timestamp>` and a fresh one is taken;
  * `--revert` only restores a backup when the live file still matches the recorded patched
    image, otherwise it refuses and leaves everything in place;
  * a partial installation (one file patched, the other not, or a damaged copy) is detected
    and reported, and a normal install repairs it;
  * `--check` never writes: no backup, no state file, no target.

    python3 local/patch-te-quantized-prefill.py [path-to-ComfyUI]
    python3 local/patch-te-quantized-prefill.py --check
    python3 local/patch-te-quantized-prefill.py --revert
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATCHES = ROOT / "patches" / "production"
DEFAULT_COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
BACKUP_SUFFIX = ".orig-riverfield-te"
STATE_NAME = ".riverfield-te-state.json"
OPT_IN = (
    "RIVERFIELD_TE_QUANTIZED_MM=1",
    "RIVERFIELD_TE_W4A8_PREFILL=1",
    "RIVERFIELD_TE_SELECTIVE_DONOR=1",
)

TARGETS = [
    ("te-quantized-prefill.patch", "comfy/sd1_clip.py",
     ("_rf_te_full_precision_mm", "_rf_te_apply_prefill_policy")),
    ("te-selective-donor.patch", "custom_nodes/comfyui-h3-text-encoders/nodes.py",
     ("_donor_selection", "_rf_selective_donor")),
]


def sha(text: bytes) -> str:
    return hashlib.sha256(text).hexdigest()


def marker_state(text: str, markers: tuple[str, ...]) -> str:
    """'patched' when every marker is present, 'pristine' when none is, else 'damaged'."""
    hits = [marker in text for marker in markers]
    if all(hits):
        return "patched"
    if not any(hits):
        return "pristine"
    return "damaged"


def compiles(path: Path) -> bool:
    return subprocess.run([sys.executable, "-m", "py_compile", str(path)],
                          capture_output=True).returncode == 0


def dry_run(patch: Path, workdir: Path) -> tuple[bool, str]:
    result = subprocess.run(["patch", "-p1", "--dry-run", "--silent", "-i", str(patch)],
                            cwd=workdir, capture_output=True, text=True)
    return result.returncode == 0, (result.stdout + result.stderr).strip()


def apply_real(patch: Path, workdir: Path) -> tuple[bool, str]:
    result = subprocess.run(["patch", "-p1", "--silent", "-i", str(patch)],
                            cwd=workdir, capture_output=True, text=True)
    return result.returncode == 0, (result.stdout + result.stderr).strip()


def load_state(comfy: Path) -> dict:
    path = comfy / STATE_NAME
    if not path.is_file():
        return {}
    try:
        return json.loads(path.read_text())
    except ValueError:
        return {}


def save_state(comfy: Path, state: dict) -> None:
    (comfy / STATE_NAME).write_text(json.dumps(state, indent=1, sort_keys=True) + "\n")


def archive_backup(backup: Path) -> str | None:
    if not backup.is_file():
        return None
    stale = backup.with_name(backup.name + ".stale-" + time.strftime("%Y%m%d-%H%M%S"))
    backup.rename(stale)
    sidecar = backup.with_name(backup.name + ".json")
    if sidecar.is_file():
        sidecar.rename(stale.with_name(stale.name + ".json"))
    return stale.name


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
    state = load_state(comfy)
    recorded = {entry.get("target"): entry for entry in state.get("entries", [])}

    # ---- survey: never write before every target has been validated ----------------
    survey = []
    for patch_name, rel, markers in TARGETS:
        target = comfy / rel
        patch = PATCHES / patch_name
        if not target.is_file() or not patch.is_file():
            print(f"ERROR: {rel} ou {patch_name} introuvable")
            return 1
        current = target.read_bytes()
        entry = recorded.get(rel, {})
        state = marker_state(current.decode("utf-8", "replace"), markers)
        current_sha = sha(current)
        if state == "patched" and entry.get("patchedSha256") and current_sha != entry["patchedSha256"]:
            state = "modified"
        survey.append({
            "patch": patch, "patch_name": patch_name, "target": target, "rel": rel,
            "markers": markers, "state": state,
            "current_sha": current_sha, "recorded": entry,
        })

    states = {item["state"] for item in survey}
    if "modified" in states:
        print("MODIFIED: un fichier porte les marqueurs mais ne correspond plus au patch enregistré.")
        for item in survey:
            if item["state"] == "modified":
                print(f"  {item['rel']} -> {item['current_sha'][:16]} != "
                      f"{item['recorded'].get('patchedSha256', '?')[:16]}")
        print("Comparer avec la sauvegarde avant toute action; l'installeur ne remplace rien.")
        return 1
    if "damaged" in states:
        print("DAMAGED: un fichier contient une partie seulement des marqueurs.")
        for item in survey:
            if item["state"] == "damaged":
                print(f"  {item['rel']} -> {item['state']}")
        print("Réinstaller avec l'installeur après avoir sauvegardé le fichier.")
        return 1

    if args.revert:
        return revert(comfy, survey)
    return install(comfy, survey, args.check)


def revert(comfy: Path, survey: list[dict]) -> int:
    failures = 0
    plan = []
    for item in survey:
        backup = item["target"].with_name(item["target"].name + BACKUP_SUFFIX)
        if item["state"] == "pristine":
            print(f"skip : {item['rel']} déjà vierge")
            continue
        if not backup.is_file():
            print(f"REFUS: {item['rel']} est patché sans sauvegarde {BACKUP_SUFFIX}")
            failures += 1
            continue
        expected = item["recorded"].get("patchedSha256")
        expected_backup = item["recorded"].get("backupSha256")
        if not expected or not expected_backup:
            print(f"REFUS: {item['rel']} n'a pas de provenance enregistrée "
                  f"({STATE_NAME}); aucune restauration sans preuve")
            failures += 1
            continue
        if item["current_sha"] != expected:
            print(f"REFUS: {item['rel']} ne correspond pas au patch enregistré "
                  f"({item['current_sha'][:12]} != {expected[:12]}); sauvegarde conservée")
            failures += 1
            continue
        if sha(backup.read_bytes()) != expected_backup:
            print(f"REFUS: la sauvegarde de {item['rel']} ne correspond pas à l'empreinte "
                  f"enregistrée; restauration annulée")
            failures += 1
            continue
        plan.append((item, backup))
    if failures:
        return 1
    for item, backup in plan:            # restore only after every check passed
        shutil.copy2(backup, item["target"])
        backup.unlink()
        sidecar = backup.with_name(backup.name + ".json")
        if sidecar.is_file():
            sidecar.unlink()
        print(f"revert: {item['rel']}")
    state_path = comfy / STATE_NAME
    if state_path.is_file():
        archive = state_path.with_name(state_path.name + ".reverted-" + time.strftime("%Y%m%d-%H%M%S"))
        state_path.rename(archive)
        print(f"state: provenance conservée dans {archive.name}")
    return 0


def install(comfy: Path, survey: list[dict], check: bool) -> int:
    todo = [item for item in survey if item["state"] != "patched"]
    if not todo:
        print("ok   : les deux fichiers sont déjà corrigés")
        for item in survey:
            print(f"       {item['rel']} sha256 {item['current_sha'][:16]}")
        if not check and not (comfy / STATE_NAME).is_file():
            write_state(comfy, survey, adopted=True)
        return 0

    pre_images = {item["rel"]: item["target"].read_bytes() for item in survey}
    state_path = comfy / STATE_NAME
    prior_state = state_path.read_bytes() if state_path.is_file() else None

    # ---- preflight: every pending patch must apply to the real tree ---------------
    for item in todo:
        ok, output = dry_run(item["patch"], comfy)
        if not ok:
            print(f"FAIL : {item['patch_name']} n'accepte pas {item['rel']}\n{output}")
            return 1
        print(f"check: {item['rel']} accepterait {item['patch_name']}")
    if check:
        if len(todo) != len(survey):
            print("PARTIEL: une seule cible est patchée; l'installation complète la seconde.")
        return 0

    # ---- backups, with provenance and stale protection ---------------------------
    created = []
    for item in todo:
        backup = item["target"].with_name(item["target"].name + BACKUP_SUFFIX)
        if backup.is_file():
            prior = backup.read_bytes()
            prior_state = marker_state(prior.decode("utf-8", "replace"), item["markers"])
            recorded_source = item["recorded"].get("sourceSha256")
            fresh_source = sha(item["target"].read_bytes())
            if prior_state != "pristine" or (recorded_source and sha(prior) != recorded_source):
                stale = archive_backup(backup)
                print(f"stale: sauvegarde antérieure archivée ({stale})")
            elif fresh_source == sha(prior):
                pass                     # same pre-image, keep it
            else:
                stale = archive_backup(backup)
                print(f"stale: la source a changé depuis la sauvegarde ({stale})")
        if not backup.is_file():
            shutil.copy2(item["target"], backup)
            sidecar = backup.with_name(backup.name + ".json")
            sidecar.write_text(json.dumps({
                "target": item["rel"],
                "sourceSha256": sha(item["target"].read_bytes()),
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "patch": item["patch_name"],
            }, indent=1, sort_keys=True) + "\n")
            created.append(backup)

    # ---- apply, verifying after each file, restoring both on any failure ---------
    for item in todo:
        ok, output = apply_real(item["patch"], comfy)
        if not ok:
            return rollback(comfy, survey, pre_images, created,
                            f"{item['patch_name']} : {output}", prior_state)
        text = item["target"].read_text()
        if marker_state(text, item["markers"]) != "patched" or not compiles(item["target"]):
            return rollback(comfy, survey, pre_images, created,
                            f"{item['rel']} patché mais invalide", prior_state)
        print(f"patch: {item['rel']} <- {item['patch_name']}")

    write_state(comfy, survey, adopted=False)
    print("\nInerte tant que le worker n'est pas lancé avec l'un de :")
    for flag in OPT_IN:
        print(f"  {flag}")
    print("Redémarrer le backend pour charger le patch.")
    return 0


def rollback(comfy: Path, survey: list[dict], pre_images: dict[str, bytes],
             created: list[Path], reason: str, prior_state: bytes | None = None) -> int:
    print(f"FAIL : {reason}\n       restauration des deux fichiers")
    for item in survey:
        item["target"].write_bytes(pre_images[item["rel"]])
    for backup in created:
        if backup.is_file():
            backup.unlink()
        sidecar = backup.with_name(backup.name + ".json")
        if sidecar.is_file():
            sidecar.unlink()
    state_path = comfy / STATE_NAME
    if prior_state is None:
        if state_path.is_file():
            state_path.unlink()
    else:
        state_path.write_bytes(prior_state)
    return 1


def write_state(comfy: Path, survey: list[dict], adopted: bool) -> None:
    entries = []
    for item in survey:
        backup = item["target"].with_name(item["target"].name + BACKUP_SUFFIX)
        source_sha = None
        if backup.is_file():
            source_sha = sha(backup.read_bytes())
        entries.append({
            "target": item["rel"],
            "patch": item["patch_name"],
            "sourceSha256": source_sha or item["recorded"].get("sourceSha256"),
            "patchedSha256": sha(item["target"].read_bytes()),
            "backup": backup.name if backup.is_file() else None,
            "backupSha256": sha(backup.read_bytes()) if backup.is_file() else None,
        })
    state = {
        "installedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "provenance": "adopted" if adopted else "installed",
        "comfyRevision": subprocess.run(["git", "-C", str(comfy), "rev-parse", "--short", "HEAD"],
                                        capture_output=True, text=True).stdout.strip() or None,
        "entries": entries,
    }
    save_state(comfy, state)


if __name__ == "__main__":
    raise SystemExit(main())
