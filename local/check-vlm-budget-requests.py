#!/usr/bin/env python3
"""Static checks for the prepared VLM-budget conditioning configurations.

CPU only: parses the request files, verifies the wiring, dimensions, reference hashes and
the properties the three configurations must share. Never imports torch, never submits.

    python3 local/check-vlm-budget-requests.py
    python3 local/check-vlm-budget-requests.py --json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQUESTS = {
    "native-max": (ROOT / "forensics/it006/vlm-budget/request-vlm-native-max.json", "same"),
    "vlm-768": (ROOT / "forensics/it006/vlm-budget/request-vlm-768.json", "768"),
    "vlm-512": (ROOT / "forensics/it006/vlm-budget/request-vlm-512.json", "512"),
}
REFERENCE_HASHES = [
    "615aafe06d9460be088bca2db2652042aff8ce1ad4c0d5c5dcefb336c9100889",
    "17ff60f334d8c65dcbe0d465415d71e852b14267490eec349f4cf26295bd9abc",
    "d2e4ac841565a8d7bce36d8bd235ce7eb63b27bc1509f39e2ed95cc12b92127f",
]
BANNED = ("KSampler", "SamplerCustom", "VAEDecode", "VAEEncode", "Upscale", "SaveVideo",
          "MiniMaxH3ReferenceToVideo")


def check(path: Path, vlm: str) -> list[tuple[bool, str]]:
    result: list[tuple[bool, str]] = []
    if not path.is_file():
        return [(False, f"{path.name}: missing")]
    data = json.loads(path.read_text())
    graph = data.get("graph", {})
    node = graph.get("14")
    result.append((node is not None, "node 14 present"))
    if node is None:
        return result
    ins = node.get("inputs", {})
    result.append((node.get("class_type") == "RiverFieldH3Ref2VAVlmBudget",
                   "node 14 is the VLM-budget node"))
    result.append((ins.get("ref_image_size") == "max",
                   "reference VAE keeps native max resolution"))
    result.append((ins.get("vlm_ref_size") == vlm, f"vlm_ref_size == {vlm}"))
    result.append(((ins.get("width"), ins.get("height"), ins.get("length")) == (1280, 704, 209),
                   "1280x704, 209 frames"))
    wired = [key for key in ins if key.startswith("ref_images.ref_image_")]
    result.append((len(wired) == 4, f"4 references wired ({len(wired)})"))
    result.append((graph.get("preview", {}).get("inputs", {}).get("source") == ["14", 0],
                   "preview still terminates node 14"))
    present = {v.get("class_type") for v in graph.values()}
    blocked = sorted(present & set(BANNED))
    result.append((not blocked, f"no DiT/sampler/decode node (found {blocked or 'none'})"))
    hashes = [ref.get("sha256") for ref in data.get("references", [])]
    result.append((hashes[:3] == REFERENCE_HASHES,
                   "the three hashed references match the validated set"))
    result.append((data.get("vlm_budget", {}).get("latentPolicy", "").startswith("identical"),
                   "latent policy recorded as identical to native max"))
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    report, failures = {}, 0
    for name, (path, vlm) in REQUESTS.items():
        checks = check(path, vlm)
        report[name] = [{"ok": ok, "check": text} for ok, text in checks]
        failures += sum(1 for ok, _ in checks if not ok)
        if not args.json:
            print(f"{name}: {path.name}")
            for ok, text in checks:
                print(f"  {'PASS' if ok else 'FAIL'}  {text}")
    if args.json:
        print(json.dumps(report, indent=1))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
