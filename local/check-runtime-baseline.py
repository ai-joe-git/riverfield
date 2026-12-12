#!/usr/bin/env python3
"""Check the live gfx1151 runtime against runtime/gfx1151-baseline.json.

Read-only and CPU-only: it never imports torch, never touches the GPU and
never writes anything. It reads git revisions, installed distribution
metadata, file markers, workflow JSON and the running worker's argv/env.

    python3 local/check-runtime-baseline.py
    python3 local/check-runtime-baseline.py --json
    python3 local/check-runtime-baseline.py --port 8189

Exit code: 0 when every required check passes, 1 when at least one fails.
Entries flagged severity "info" or "deviation" are reported as WARN because
they are documented, deliberate departures from the lab-validated config.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BASELINE = ROOT / "runtime/gfx1151-baseline.json"
COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
VENV = Path("/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101")
SITE = VENV / "lib/python3.13/site-packages"

PASS, WARN, FAIL, SKIP = "PASS", "WARN", "FAIL", "SKIP"


def expand(value: str) -> Path:
    return Path(value.replace("${comfyui}", str(COMFY)).replace("${venv}", str(VENV)))


def run(cmd, cwd=None):
    try:
        return subprocess.run(
            cmd, cwd=cwd, capture_output=True, text=True, timeout=30
        ).stdout.strip()
    except Exception:
        return ""


def worker(port: int):
    """Find the ComfyUI worker listening on `port` and return (argv, env)."""
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "cmdline").read_bytes().split(b"\0")
        except Exception:
            continue
        argv = [p.decode("utf-8", "replace") for p in raw if p]
        if not argv or not any(a.endswith("main.py") for a in argv):
            continue
        if str(port) not in argv:
            continue
        env = {}
        try:
            for chunk in (entry / "environ").read_bytes().split(b"\0"):
                if b"=" in chunk:
                    k, v = chunk.split(b"=", 1)
                    env[k.decode("utf-8", "replace")] = v.decode("utf-8", "replace")
        except Exception:
            pass
        return entry.name, argv, env
    return None, [], {}


def dist_version(dist: str) -> str | None:
    norm = re.sub(r"[-_.]+", "_", dist).lower()
    for d in SITE.glob("*.dist-info"):
        if re.sub(r"[-_.]+", "_", d.name.split("-")[0]).lower() != norm:
            continue
        meta = d / "METADATA"
        if meta.is_file():
            for line in meta.read_text(errors="replace").splitlines():
                if line.startswith("Version:"):
                    return line.split(":", 1)[1].strip()
    return None


def py_attr(path: Path, attr: str):
    if not path.is_file():
        return None
    text = path.read_text(errors="replace")
    m = re.search(rf"^{re.escape(attr)}\s*(?::[^=]+)?=\s*['\"]([^'\"]+)['\"]", text, re.M)
    return m.group(1) if m else None


def toml_field(path: Path, field: str):
    if not path.is_file():
        return None
    m = re.search(rf'^{re.escape(field)}\s*=\s*"([^"]*)"', path.read_text(errors="replace"), re.M)
    return m.group(1) if m else None


def json_pointer(doc, pointer: str):
    cur = doc
    for part in [p for p in pointer.split("/") if p]:
        part = part.replace("~1", "/").replace("~0", "~")
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except Exception:
                return None
        elif isinstance(cur, dict):
            if part not in cur:
                return None
            cur = cur[part]
        else:
            return None
    return cur


def check(entry: dict, argv, env, port: int):
    kind = entry["kind"]
    try:
        if kind == "git":
            path = expand(entry["path"])
            if not (path / ".git").exists():
                return FAIL, "not a git checkout", entry.get("rev")
            head = run(["git", "rev-parse", "HEAD"], cwd=path)
            ok = head.startswith(entry["rev"][:12]) or entry["rev"].startswith(head[:12])
            return (PASS if ok else FAIL), head or "?", entry["rev"]
        if kind == "git-any":
            # Accept any of several commits: a local branch may carry a fix that
            # is not loaded until the worker restarts.
            path = expand(entry["path"])
            if not (path / ".git").exists():
                return FAIL, "not a git checkout", entry["revs"][0]
            head = run(["git", "rev-parse", "HEAD"], cwd=path)
            branch = run(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=path)
            ok = any(head.startswith(r[:12]) or r.startswith(head[:12]) for r in entry["revs"])
            got = f"{head} ({branch})" if head else "?"
            return (PASS if ok else FAIL), got, "one of " + ", ".join(r[:12] for r in entry["revs"])
        if kind == "python-attr":
            got = py_attr(expand(entry["path"]), entry["attr"])
            ok = got == entry["value"]
            return (PASS if ok else FAIL), got or "?", entry["value"]
        if kind == "python-dist":
            got = dist_version(entry["dist"])
            ok = got == entry["version"]
            return (PASS if ok else FAIL), got or "?", entry["version"]
        if kind == "path-exists":
            ok = expand(entry["path"]).exists()
            return (PASS if ok else FAIL), "present" if ok else "absent", "present"
        if kind == "file-exists":
            ok = expand(entry["path"]).exists()
            return (PASS if ok else FAIL), "present" if ok else "absent", "present"
        if kind == "file-contains":
            path = expand(entry["path"])
            if not path.is_file():
                return FAIL, "file missing", entry["contains"]
            ok = entry["contains"] in path.read_text(errors="replace")
            return (PASS if ok else FAIL), "marker found" if ok else "marker missing", entry["contains"]
        if kind == "package-version":
            path = expand(entry["path"])
            if not path.is_file():
                return FAIL, "pyproject missing", entry["version"]
            name, version = toml_field(path, "name"), toml_field(path, "version")
            ok = name == entry["name"] and version == entry["version"]
            return (PASS if ok else FAIL), f"{name} {version}", f"{entry['name']} {entry['version']}"
        if kind in ("worker-env", "worker-env-absent", "worker-arg", "worker-arg-absent"):
            if not argv:
                return SKIP, f"no worker on :{port}", "-"
            if kind == "worker-env":
                got = env.get(entry["name"])
                return (PASS if got == entry["value"] else FAIL), got or "(unset)", entry["value"]
            if kind == "worker-env-absent":
                got = env.get(entry["name"])
                return (PASS if got in (None, "") else FAIL), got or "(unset)", "(unset)"
            if kind == "worker-arg":
                ok = entry["arg"] in argv
                return (PASS if ok else FAIL), "set" if ok else "missing", entry["arg"]
            got = entry["arg"] in argv
            return (PASS if not got else FAIL), "present" if got else "absent", "(absent)"
        if kind == "json-eq":
            path = Path(entry["path"]) if os.path.isabs(entry["path"]) else ROOT / entry["path"]
            doc = json.loads(path.read_text())
            got = json_pointer(doc, entry["pointer"])
            ok = got == entry["value"]
            return (PASS if ok else FAIL), json.dumps(got), json.dumps(entry["value"])
    except Exception as exc:  # noqa: BLE001 - a broken check must not stop the audit
        return FAIL, f"error: {exc}", "-"
    return SKIP, f"unknown kind {kind}", "-"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", default=str(DEFAULT_BASELINE))
    parser.add_argument("--port", type=int, default=8189)
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    args = parser.parse_args()

    baseline = json.loads(Path(args.baseline).read_text())
    pid, argv, env = worker(args.port)

    rows, failures, warns = [], 0, 0
    for entry in baseline["checks"]:
        status, got, want = check(entry, argv, env, args.port)
        if status == FAIL and entry.get("severity") in ("info", "deviation"):
            status = WARN
        if status == FAIL:
            failures += 1
        elif status == WARN:
            warns += 1
        rows.append({
            "id": entry["id"],
            "kind": entry["kind"],
            "status": status,
            "got": got,
            "want": want,
            "note": entry.get("note"),
        })

    if args.json:
        print(json.dumps({
            "baseline": baseline["baselineVersion"],
            "workerPid": pid,
            "failures": failures,
            "warnings": warns,
            "checks": rows,
        }, indent=2))
        return 1 if failures else 0

    print(f"gfx1151 baseline {baseline['baselineVersion']} (captured {baseline['captured']})")
    print(f"worker on :{args.port}: {'pid ' + pid if pid else 'not running'}")
    print()
    width = max(len(r["id"]) for r in rows)
    for r in rows:
        print(f"  {r['status']:4}  {r['id']:<{width}}  {r['got']}")
        if r["status"] in (FAIL, WARN) and r["want"] != "-":
            print(f"        {'':<{width}}  expected: {r['want']}")
        if r["status"] in (FAIL, WARN) and r.get("note"):
            print(f"        {'':<{width}}  {r['note']}")

    print()
    if failures:
        print(f"{failures} required check(s) failed, {warns} documented deviation(s).")
        print("Do not trust a long H3 run until these are resolved; see docs/runtime-baseline-gfx1151.md.")
        return 1
    print(f"all required checks pass ({warns} documented deviation(s)).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
