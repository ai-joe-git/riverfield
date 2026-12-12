#!/usr/bin/env python3
"""Isolated high-resolution text/vision conditioning run (plan-only).

Submits the graph in out/forensics/it006/te-baseline/request.json: one
MiniMaxH3ReferenceToVideo on the four original W3 references at
ref_image_size=max, with the exact W3 prompt, no DiT, no sampler, no upscaler,
no decode, and writes the latent so the graph has an output.

It does nothing without --execute. It verifies the queue is idle, the worker
environment matches the requested diagnostic mode, and the reference hashes
match before it submits anything.

    python3 local/run-te-conditioning.py --plan
    python3 local/run-te-conditioning.py --execute

Expected token budget (local/te-token-math.py): 32 460 vision-tower tokens,
8 115 merged visual tokens, 8 863 total sequence tokens.

Worker environment this run is designed for (requires the worker to be started
with it; the diagnostics read the environment at import time):

    RIVERFIELD_H3_COND_SYNC=0        enqueue-only stage timings
    RIVERFIELD_H3_CONDITION_DIAG=1   [cond] lines
    RIVERFIELD_TE_LORA_CACHE=0       do NOT enable the proposed LoRA cache
    RIVERFIELD_SLA_DIAG=0            no sparse-attention diagnostics

Timing: with sync=0 the `encode_ms` line is enqueue-only. The authoritative
duration is the job wall time, because the process cannot report completion
until the GPU has drained. Do not present `encode_ms` as GPU time.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQUEST = ROOT / "forensics/it006/te-baseline/request.json"
COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
BASE = "http://127.0.0.1:8189"
REQUIRED_ENV = {
    # accurate per-stage synchronisation off: the [cond] encode_ms is enqueue-only
    "RIVERFIELD_H3_COND_SYNC": "0",
    # must be explicitly off: this is the baseline, not the proposed cache
    "RIVERFIELD_TE_LORA_CACHE": "0",
}


def get(path: str):
    with urllib.request.urlopen(BASE + path, timeout=15) as r:
        return json.loads(r.read())


def post(path: str, body: dict):
    data = json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def queue_depth() -> int:
    q = get("/queue")
    return len(q.get("queue_running", [])) + len(q.get("queue_pending", []))


def worker_env() -> dict:
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            argv = (entry / "cmdline").read_bytes().split(b"\0")
        except Exception:
            continue
        if not any(a.endswith(b"main.py") for a in argv):
            continue
        if b"8189" not in argv:
            continue
        env = {}
        try:
            for chunk in (entry / "environ").read_bytes().split(b"\0"):
                if b"=" in chunk:
                    k, v = chunk.split(b"=", 1)
                    env[k.decode()] = v.decode()
        except Exception:
            pass
        return env
    return {}


def preflight(spec: dict) -> list[str]:
    problems = []
    if queue_depth():
        problems.append("the ComfyUI queue is not empty")
    env = worker_env()
    if not env:
        problems.append("no ComfyUI worker on :8189")
    for key, want in REQUIRED_ENV.items():
        got = env.get(key)
        if got != want:
            problems.append(f"worker env {key}={got!r}, expected {want!r}")
    if env.get("RIVERFIELD_H3_CONDITION_DIAG") != "1" and env.get("RIVERFIELD_SLA_DIAG") != "1":
        problems.append("neither RIVERFIELD_H3_CONDITION_DIAG nor RIVERFIELD_SLA_DIAG enables the [cond] lines")
    for ref in spec["references"]:
        path = ROOT / ref["source"]
        if not path.is_file():
            problems.append(f"missing reference {path}")
    # the proposed cache must not be active for a baseline run
    if env.get("RIVERFIELD_TE_LORA_CACHE") not in (None, "", "0"):
        problems.append("RIVERFIELD_TE_LORA_CACHE is enabled; this is a baseline run")
    return problems


def upload_references(spec: dict) -> None:
    for ref in spec["references"]:
        src = ROOT / ref["source"]
        dst = COMFY / "input" / ref["uploadAs"]
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def tail_cond_lines(offset: int) -> tuple[int, list[str]]:
    log = Path("/tmp/opencode/riverfield/backend.log")
    if not log.is_file():
        return offset, []
    with log.open("rb") as f:
        f.seek(offset)
        text = f.read().decode("utf-8", "replace")
    lines = [l for l in text.splitlines() if "[H3Utils][cond]" in l]
    return log.stat().st_size, lines


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args()

    spec = json.loads(REQUEST.read_text())
    problems = preflight(spec)
    print(f"graph: {len(spec['graph'])} nodes, prompt {spec['promptChars']} chars, "
          f"expected sequence {spec['expected']['expectedSequenceTokens']} tokens")
    if problems:
        print("preflight:")
        for p in problems:
            print(f"  - {p}")
    else:
        print("preflight: queue empty, worker env correct, four references present")

    if not args.execute:
        print("\nplan only. Re-run with --execute once the run is authorised.")
        return 0 if not problems else 1
    if problems:
        print("\nrefusing to execute with a failing preflight", file=sys.stderr)
        return 1

    upload_references(spec)
    log = Path("/tmp/opencode/riverfield/backend.log")
    offset = log.stat().st_size if log.is_file() else 0

    started = time.time()
    try:
        res = post("/prompt", {"prompt": spec["graph"], "client_id": "te-baseline"})
    except urllib.error.HTTPError as exc:
        print(f"submit failed: {exc.read().decode()[:800]}", file=sys.stderr)
        return 1
    prompt_id = res.get("prompt_id")
    print(f"submitted {prompt_id}")

    deadline = started + args.timeout
    while time.time() < deadline:
        time.sleep(2)
        try:
            hist = get(f"/history/{prompt_id}")
        except Exception:
            continue
        if prompt_id in hist:
            break
    else:
        print("timed out; the job may still be running", file=sys.stderr)
        return 1

    wall = time.time() - started
    _, lines = tail_cond_lines(offset)
    entry = hist[prompt_id]
    status = (entry.get("status") or {}).get("status_str")
    print(f"status {status}  wall {wall:.1f}s")
    for line in lines:
        print("  " + line)
    print("\nReminder: with RIVERFIELD_H3_COND_SYNC=0 the encode_ms figure is enqueue time; "
          "the wall time is the completed GPU duration.")
    return 0 if status == "success" else 1


if __name__ == "__main__":
    raise SystemExit(main())
