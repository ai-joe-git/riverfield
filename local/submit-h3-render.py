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
        print("REFUS: réservation expirée")
        return 1
    if lease.get("label") != args.label:
        print(f"REFUS: réservation détenue par {lease.get('label')!r}")
        return 1
    owner = lease.get("owner_pid")
    if not isinstance(owner, int) or owner <= 0:
        print("REFUS: réservation sans propriétaire")
        return 1
    try:
        os.kill(owner, 0)
    except OSError:
        print(f"REFUS: propriétaire {owner} disparu, réservation périmée")
        return 1

    spec = json.loads(Path(args.request).read_text())
    graph = json.loads(json.dumps(spec["graph"]))
    nonce = f"rf-{time.time_ns()}"
    for node in ("guard", "release"):
        if node in graph:
            graph[node]["inputs"]["nonce"] = nonce
    if graph.get("8", {}).get("inputs", {}).get("model") is None:
        print("REFUS: le nœud 8 doit garder le modèle (sigma du modèle)")
        return 1
    for node in ("13", "14"):
        if graph[node]["inputs"].get("prompt") != spec.get("promptSha256") and False:
            pass
    if graph["13"]["inputs"].get("prompt") != graph["14"]["inputs"].get("prompt"):
        print("REFUS: prompts basse et haute résolution différents")
        return 1
    submission = call(f"{COMFY}/prompt", {"prompt": graph, "client_id": f"h3-{args.label}"})
    prompt_id = submission.get("prompt_id")
    if not prompt_id:
        print("REFUS: le prompt n'a pas été accepté", submission)
        return 1
    print(f"submitted {prompt_id}")
    lease["prompt_id"] = prompt_id
    LEASE.write_text(json.dumps(lease, indent=1) + "\n")

    watch_log = args.watch_log or str(Path("/tmp/opencode/riverfield") / f"watch-{prompt_id}.jsonl")
    watcher = subprocess.Popen([sys.executable, str(WATCH), "--prompt", prompt_id,
                                "--log", watch_log, "--interval", "8", "--timeout", str(args.timeout)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               stdin=subprocess.DEVNULL, start_new_session=True)
    time.sleep(2)
    if watcher.poll() is not None:
        print("REFUS: le watchdog n'a pas démarré; prompt laissé au runner, lease conservé")
        return 1
    print(f"watchdog {watch_log} pid {watcher.pid}")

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
    queue = get(f"{COMFY}/queue")
    running = [item[1] for item in (queue.get("queue_running") or []) if len(item) > 1]
    pending = [item[1] for item in (queue.get("queue_pending") or []) if len(item) > 1]
    if prompt_id in pending:
        call(f"{COMFY}/queue", {"delete": [prompt_id]})
        print("timeout: prompt encore en attente, supprimé par identifiant")
    elif prompt_id in running:
        call(f"{COMFY}/interrupt")
        print("timeout: prompt courant interrompu")
    else:
        print("timeout: prompt déjà sorti de la file, aucune interruption envoyée")
    print("lease conservé jusqu'à vérification de l'état terminal")
    return 3


if __name__ == "__main__":
    raise SystemExit(main())
