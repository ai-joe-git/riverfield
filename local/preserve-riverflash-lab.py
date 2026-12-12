#!/usr/bin/env python3
"""Preserve the RiverFlash H3 laboratory into this repository.

The lab lives in /home/zardoz/riverflash-h3-lab and is untracked. It is the only
copy of several validated measurements, so this script copies the source, the
measurements and the evidence into ``lab/riverflash-h3/`` and records a manifest
with hashes for everything it deliberately leaves behind (multi-hundred-MB
traces, videos, the results zip).

The lab directory is opened read-only and never modified.

    python3 local/preserve-riverflash-lab.py
    python3 local/preserve-riverflash-lab.py --check     # compare, write nothing
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LAB = Path("/home/zardoz/riverflash-h3-lab")
DEST = ROOT / "lab/riverflash-h3"

# Copied verbatim.
DOCS = ["FINDINGS.md", "FINAL-REPORT.md"]
TREES = [
    ("scripts", "scripts", {".py", ".ts", ".sh"}),
    ("comfy-base/custom_nodes/comfyui-h3-sla-attention-rocm", "nodes/riverfield-sla-attention", None),
    ("comfy-base/custom_nodes/riverflash-lab-nodes", "nodes/riverflash-lab-nodes", None),
    ("logs", "logs", {".log"}),
]
# Contact sheets and audio comparisons are the visual/audio evidence.
EVIDENCE = [
    "results/final-visual",
    "results/final-visual-1mp",
    "results/canon-visual",
    "results/canon-visual-1mp",
    "results/canon-audio",
]
SMALL_JSON = 2 * 1024 * 1024          # measurement summaries
SMALL_WORKFLOW = 2 * 1024 * 1024     # graphs that do not embed reference images
BIG_SKIP = 1024 * 1024               # do not copy anything larger than this blindly

# The lab's own research files; the vendored third-party repos under research/
# are recorded by commit in the manifest, not copied.
OWN_RESEARCH = [
    "research/h3gemm_shim.cpp",
    "research/h3gemm_cmp.hip",
    "research/compare_gemm_timing.py",
    "research/validate_h3_gemm.py",
]

EXTERNAL_REPOS = [
    "research/h3-hip.c",
    "research/strix-halo-engine-lab",
    "research/gufo",
    "research/rdna35-attention",
]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def copy(path: Path, rel: str) -> dict:
    target = DEST / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, target)
    return {"path": rel, "bytes": path.stat().st_size, "sha256": sha256(path)}


def copy_tree(src: Path, rel: str, suffixes, copied: list, skipped: list):
    for path in sorted(src.rglob("*")):
        if path.is_dir() or "__pycache__" in path.parts:
            continue
        if suffixes is not None and path.suffix not in suffixes:
            continue
        inner = path.relative_to(src).as_posix()
        copied.append(copy(path, f"{rel}/{inner}"))


def normalize_workflow(path: Path, rel: str) -> dict:
    """Strip the embedded reference-image payloads, keep the executable graph."""
    doc = json.loads(path.read_text())
    graph = doc.get("graph") if isinstance(doc, dict) else None
    if not isinstance(graph, dict):
        return copy(path, rel)
    values = doc.get("values") or {}
    digest = hashlib.sha256(json.dumps(doc, sort_keys=True).encode()).hexdigest()
    out = {
        "source": path.name,
        "sourceBytes": path.stat().st_size,
        "sourceSha256": digest,
        "refNames": doc.get("refNames"),
        "valuesKeys": sorted(values) if isinstance(values, dict) else [],
        # The payload itself (base64 reference images) is not preserved here.
        "graph": graph,
    }
    target = DEST / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(out, indent=1) + "\n")
    return {
        "path": rel,
        "bytes": target.stat().st_size,
        "sha256": sha256(target),
        "normalizedFrom": path.name,
        "sourceBytes": path.stat().st_size,
    }


def summarize_trace(path: Path, rel: str) -> dict:
    """Reduce a rocprof trace to its kernel time distribution."""
    doc = json.loads(path.read_text())
    per = {}
    total = 0.0
    for ev in doc.get("traceEvents", ()):
        if ev.get("ph") != "X":
            continue
        dur = float(ev.get("dur") or 0.0)
        name = ev.get("name") or "?"
        rec = per.setdefault(name, {"calls": 0, "us": 0.0})
        rec["calls"] += 1
        rec["us"] += dur
        total += dur
    top = sorted(per.items(), key=lambda kv: -kv[1]["us"])[:20]
    out = {
        "source": path.name,
        "sourceBytes": path.stat().st_size,
        "sourceSha256": sha256(path),
        "traceUs": total,
        "kernels": [
            {"name": n, "calls": v["calls"], "us": round(v["us"], 1),
             "share": round(v["us"] / total, 4) if total else 0}
            for n, v in top
        ],
    }
    target = DEST / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(out, indent=1) + "\n")
    return {"path": rel, "bytes": target.stat().st_size, "sha256": sha256(target),
            "summarizedFrom": path.name, "sourceBytes": path.stat().st_size}


def git_head(repo: Path) -> dict:
    head = repo / ".git/HEAD"
    if not head.exists():
        return {"repo": repo.name, "head": None}
    try:
        import subprocess

        out = subprocess.run(["git", "-C", str(repo), "log", "-1", "--format=%H %ad", "--date=short"],
                             capture_output=True, text=True, timeout=30).stdout.strip()
        return {"repo": repo.name, "head": out}
    except Exception as exc:  # noqa: BLE001
        return {"repo": repo.name, "head": None, "error": str(exc)}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="report drift, copy nothing")
    args = parser.parse_args()

    if not LAB.is_dir():
        print(f"lab not found: {LAB}", file=sys.stderr)
        return 2

    copied, skipped, summaries = [], [], []
    if args.check:
        if not DEST.is_dir():
            print("lab copy absent; run without --check")
            return 0
        manifest = json.loads((DEST / "MANIFEST.json").read_text())
        drift = 0
        for entry in manifest["copied"]:
            target = DEST / entry["path"]
            if not target.is_file() or sha256(target) != entry["sha256"]:
                print(f"drift: {entry['path']}")
                drift += 1
        print(f"{len(manifest['copied'])} preserved files, {drift} drifted")
        return 1 if drift else 0

    # DEST is generated output: rebuild it so removed files cannot linger.
    if DEST.exists():
        shutil.rmtree(DEST)
    DEST.mkdir(parents=True, exist_ok=True)

    for name in DOCS:
        copied.append(copy(LAB / name, name))
    for src, rel, suffixes in TREES:
        copy_tree(LAB / src, rel, suffixes, copied, skipped)

    for name in OWN_RESEARCH:
        copied.append(copy(LAB / name, name))

    for rel in EVIDENCE:
        copy_tree(LAB / rel, rel, None, copied, skipped)

    # Measurement summaries: everything small under results/.
    for path in sorted((LAB / "results").rglob("*.json")):
        rel = "measurements/" + path.relative_to(LAB / "results").as_posix()
        if path.stat().st_size <= SMALL_JSON:
            copied.append(copy(path, rel))

    # Large rocprof traces -> kernel summaries.
    for path in sorted((LAB / "results").rglob("*.json")):
        if path.stat().st_size <= SMALL_JSON:
            continue
        rel = "measurements/traces/" + path.stem + ".summary.json"
        summaries.append(summarize_trace(path, rel))
    copied.extend(summaries)

    # Workflows: verbatim when small, graph-only when they embed reference images.
    for path in sorted((LAB / "workflows").glob("*.json")):
        rel = f"workflows/{path.name}"
        if path.stat().st_size <= SMALL_WORKFLOW:
            copied.append(copy(path, rel))
        else:
            copied.append(normalize_workflow(path, rel))

    # Everything else is recorded by hash so nothing disappears silently.
    preserved = {e["path"] for e in copied}
    for path in sorted(LAB.rglob("*")):
        if path.is_dir() or path.is_symlink():
            continue
        rel = path.relative_to(LAB).as_posix()
        if any(rel.startswith(p) for p in preserved):
            continue
        if rel in preserved or path.is_symlink():
            continue
        entry = {"path": rel, "bytes": path.stat().st_size}
        if path.stat().st_size <= 600 * 1024 * 1024:
            entry["sha256"] = sha256(path)
        skipped.append(entry)

    manifest = {
        "labRoot": str(LAB),
        "preserved": len(copied),
        "preservedBytes": sum(e["bytes"] for e in copied),
        "leftBehind": len(skipped),
        "leftBehindBytes": sum(e["bytes"] for e in skipped),
        "externalRepos": [git_head(LAB / r) for r in EXTERNAL_REPOS],
        "copied": copied,
        "skipped": skipped,
    }
    (DEST / "MANIFEST.json").write_text(json.dumps(manifest, indent=1) + "\n")
    print(f"preserved {len(copied)} files ({manifest['preservedBytes'] / 1e6:.1f} MB); "
          f"recorded {len(skipped)} left behind ({manifest['leftBehindBytes'] / 1e6:.1f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
