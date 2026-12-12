#!/usr/bin/env python3
"""Inspect or reconcile a diagnostic lease, and any job it left behind.

A diagnostic run writes /tmp/opencode/riverfield/diagnostics/lease.json before it
submits and deletes it when it is done. The gateway refuses admission and model
preparation while a *live* lease exists, so a crashed monitor cannot lock the
scheduler: a dead owner is ignored by everyone. What a crash does leave is a job.

    python3 local/diagnostic-lease.py status
    python3 local/diagnostic-lease.py reconcile          # cancels an orphan of a dead owner
    python3 local/diagnostic-lease.py clear --force      # remove a lease whose owner is alive

`reconcile` only ever touches the prompt id recorded in the lease, and only
interrupts it after /queue confirms it is the running prompt.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

LOG_DIR = Path("/tmp/opencode/riverfield")
LEASE = LOG_DIR / "diagnostics/lease.json"
COMFY = "http://127.0.0.1:8189"


def http_json(url: str, body: dict | None = None, timeout: float = 10.0):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def read_lease() -> dict | None:
    try:
        body = json.loads(LEASE.read_text())
    except (OSError, ValueError):
        return None
    return body if isinstance(body, dict) else None


def alive(pid) -> bool:
    return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()


def describe(lease: dict | None) -> list[str]:
    if lease is None:
        return ["no lease file"]
    pid = lease.get("owner_pid")
    lines = [
        f"owner    {lease.get('owner')}",
        f"pid      {pid} ({'alive' if alive(pid) else 'dead'})",
        f"label    {lease.get('label')}",
        f"prompt   {lease.get('prompt_id')}",
        f"started  {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(lease.get('started_at') or 0))}",
        f"expires  {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(lease.get('expires_at') or 0))}",
    ]
    return lines


def queue() -> tuple[list, list]:
    q = http_json(f"{COMFY}/queue")
    return q.get("queue_running", []), q.get("queue_pending", [])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["status", "reconcile", "clear"])
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    lease = read_lease()
    for line in describe(lease):
        print(line)
    if lease is None:
        return 0

    prompt = lease.get("prompt_id")
    pid = lease.get("owner_pid")
    running, pending = queue()
    where = "queued" if any(e[1] == prompt for e in pending) else (
        "running" if running and running[0][1] == prompt else "absent")

    if args.action == "status":
        print(f"job      {prompt} ({where})")
        return 0

    if args.action == "clear":
        if alive(pid) and not args.force:
            print("refusing: the owner is alive; use --force if it really is abandoned", file=sys.stderr)
            return 1
        LEASE.unlink(missing_ok=True)
        print("lease removed")
        return 0

    # reconcile
    if alive(pid):
        print("refusing to reconcile: the owner process is alive", file=sys.stderr)
        return 1
    result = {"prompt": prompt, "where": where, "deleted": False, "interrupted": False}
    if where == "queued":
        try:
            http_json(f"{COMFY}/queue", body={"delete": [prompt]})
            result["deleted"] = True
        except Exception as exc:  # noqa: BLE001
            result["error"] = str(exc)
    elif where == "running":
        try:
            http_json(f"{COMFY}/interrupt", body={})
            result["interrupted"] = True
        except Exception as exc:  # noqa: BLE001
            result["error"] = str(exc)
    print(json.dumps(result, indent=1))
    LEASE.unlink(missing_ok=True)
    return 0 if (result["deleted"] or result["interrupted"] or where == "absent") else 1


if __name__ == "__main__":
    raise SystemExit(main())
