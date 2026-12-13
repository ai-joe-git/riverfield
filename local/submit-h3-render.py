#!/usr/bin/env python3
"""The only sanctioned entry point for a heavy H3 diagnostic render.

Refuses to submit unless a diagnostic lease is held, starts the independent watchdog against the
exact prompt id, verifies the terminal state, and releases the lease only once the prompt is gone.
Direct POSTs to `/prompt` bypass admission and are not allowed.

    python3 local/diagnostic-lease.py acquire --label "smoke" --timeout 3600
    python3 local/submit-h3-render.py --request <spec.json> --label "smoke" --timeout 2400
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LEASE = Path(os.environ.get("RIVERFIELD_LOG", "/tmp/opencode/riverfield")) / "diagnostics/lease.json"
WATCH = ROOT / "local/watch-h3-run.py"
COMFY = "http://127.0.0.1:8189"


def call(url, payload=None):
    data = json.dumps(payload or {}).encode()
    request = urllib.request.Request(url, data=data, headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read() or b"{}")


def get(url):
    with urllib.request.urlopen(url, timeout=10) as response:
        return json.loads(response.read())


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    parser.add_argument("--label", required=True)
    parser.add_argument("--timeout", type=float, default=2400.0)
    parser.add_argument("--watch-log", default=None)
    args = parser.parse_args()

    if not LEASE.is_file():
        print("REFUS: aucune reservation (diagnostic lease) — soumission interdite")
        return 1
    lease = json.loads(LEASE.read_text())
    if float(lease.get("expires_at", 0)) < time.time():
        print("REFUS: reservation expirée")
        return 1
    if lease.get("label") != args.label:
        print(f"REFUS: reservation détenue par {lease.get('label')!r}")
        return 1

    spec = json.loads(Path(args.request).read_text())
    submission = call(f"{COMFY}/prompt", {"prompt": spec["graph"], "client_id": f"h3-{args.label}"})
    prompt_id = submission.get("prompt_id")
    if not prompt_id:
        print("REFUS: le prompt n'a pas été accepté", submission)
        return 1
    print(f"submitted {prompt_id}")
    lease["prompt_id"] = prompt_id
    LEASE.write_text(json.dumps(lease, indent=1) + "\n")

    watch_log = args.watch_log or str(Path("/tmp/opencode/riverfield") / f"watch-{prompt_id}.jsonl")
    subprocess.Popen(["setsid", "nohup", sys.executable, str(WATCH), "--prompt", prompt_id,
                      "--log", watch_log, "--interval", "8", "--timeout", str(args.timeout)],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                     start_new_session=True)
    print(f"watchdog {watch_log}")

    started = time.time()
    while time.time() - started < args.timeout:
        time.sleep(10)
        history = get(f"{COMFY}/history/{prompt_id}")
        if prompt_id in history:
            status = (history[prompt_id].get("status") or {}).get("status_str")
            print(f"terminal {status} in {time.time() - started:.0f}s")
            if LEASE.is_file():
                LEASE.unlink()
            return 0 if status == "success" else 2
    call(f"{COMFY}/interrupt")
    print("timeout: interrupt sent, lease kept until the terminal state is verified")
    return 3


if __name__ == "__main__":
    raise SystemExit(main())
