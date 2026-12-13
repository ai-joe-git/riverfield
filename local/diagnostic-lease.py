#!/usr/bin/env python3
"""Inspect or reconcile a diagnostic lease, and any job it left behind.

A diagnostic run writes /tmp/opencode/riverfield/diagnostics/lease.json before it
submits and removes it only once the job's terminal state is confirmed. The gateway
refuses admission while a *live* lease exists, **and also while a dead owner's
prompt is still in the ComfyUI queue**, so an orphan keeps exclusive GPU ownership
until someone verifies it is gone.

    python3 local/diagnostic-lease.py acquire --label "smoke" --timeout 3600
    python3 local/diagnostic-lease.py status
    python3 local/diagnostic-lease.py reconcile
    python3 local/diagnostic-lease.py clear --force

`reconcile` acts only on the prompt id recorded in the lease, only when the owner is
dead, only interrupts after /queue says the running prompt is ours, and removes the
lease only after the prompt's terminal state or its absence from the queue has been
verified. If it cannot verify, it keeps the lease and exits non-zero: requesting an
interrupt is not evidence that the job stopped.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

LOG_DIR = Path("/tmp/opencode/riverfield")
LEASE = LOG_DIR / "diagnostics/lease.json"
COMFY = "http://127.0.0.1:8189"
VERIFY_TIMEOUT = 90.0
POLL = 2.0


class WorkerDown(Exception):
    """ComfyUI is not listening: it has no queue, so it cannot be running a job."""


def http_json(url: str, body: dict | None = None, timeout: float = 10.0):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def read_lease(path: Path = LEASE) -> dict | None:
    try:
        body = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return body if isinstance(body, dict) else None


def alive(pid) -> bool:
    return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()


def expired(lease: dict, now: float) -> bool:
    try:
        return bool(lease.get("expires_at")) and now > float(lease["expires_at"])
    except (TypeError, ValueError):
        return False


# ---------------------------------------------------------------- testable core

class Deps:
    """The four observations a reconciliation needs, injected for testing."""

    def __init__(self, queue, history, delete, interrupt, sleep=time.sleep, now=time.time):
        self.queue = queue        # () -> (running, pending) or raises
        self.history = history    # (prompt_id) -> entry or None
        self.delete = delete      # (prompt_id) -> None
        self.interrupt = interrupt  # () -> None
        self.sleep = sleep
        self.now = now


def where_is(prompt_id: str, deps: Deps) -> tuple[str, bool]:
    """('queued'|'running'|'done'|'absent', ours). Raises if the queue is unreadable."""
    running, pending = deps.queue()
    if any(entry[1] == prompt_id for entry in pending):
        return "queued", True
    if any(entry[1] == prompt_id for entry in running):
        return "running", running[0][1] == prompt_id
    if deps.history(prompt_id) is not None:
        return "done", True
    return "absent", True


def reconcile(lease: dict, deps: Deps, timeout: float = VERIFY_TIMEOUT, log=print) -> dict:
    """Bring a dead owner's job to a verified end. Never clears on an unverified guess."""
    prompt = lease.get("prompt_id")
    result = {"prompt": prompt, "actions": [], "verified": False, "leaseKept": True}
    if not prompt:
        # nothing was ever submitted: there is no GPU ownership to protect
        result.update({"verified": True, "leaseKept": False, "reason": "no prompt id recorded"})
        return result

    try:
        where, ours = where_is(prompt, deps)
    except Exception as exc:  # noqa: BLE001
        result["reason"] = f"queue unreadable: {exc}"
        return result
    result["where"] = where

    if where == "running" and not ours:
        result["reason"] = "the running prompt is not the leased one; refusing to interrupt"
        return result

    if where == "queued":
        try:
            deps.delete(prompt)
            result["actions"].append("deleted from the queue")
        except Exception as exc:  # noqa: BLE001
            result["reason"] = f"delete failed: {exc}"
            return result
    elif where == "running":
        try:
            deps.interrupt()
            result["actions"].append("interrupt requested")
        except Exception as exc:  # noqa: BLE001
            result["reason"] = f"interrupt failed: {exc}"
            return result
    elif where == "done":
        result.update({"verified": True, "leaseKept": False, "reason": "already terminal in history"})
        return result

    # verify: absence from the queue, or a terminal history entry
    deadline = deps.now() + timeout
    last = None
    while deps.now() < deadline:
        try:
            where, _ = where_is(prompt, deps)
        except Exception as exc:  # noqa: BLE001
            last = f"queue unreadable while verifying: {exc}"
            deps.sleep(POLL)
            continue
        if where in ("absent", "done"):
            result.update({"verified": True, "leaseKept": False,
                           "reason": "terminal" if where == "done" else "absent from the queue"})
            return result
        last = f"still {where}"
        deps.sleep(POLL)

    result["reason"] = f"unverified after {timeout:.0f}s ({last}); lease kept"
    return result


# ---------------------------------------------------------------- CLI

def _deps() -> Deps:
    def queue():
        try:
            q = http_json(f"{COMFY}/queue")
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, ConnectionRefusedError):
                return [], []          # no listener: no queue, no job
            raise
        return q.get("queue_running", []), q.get("queue_pending", [])

    def history(prompt_id):
        try:
            return http_json(f"{COMFY}/history/{prompt_id}").get(prompt_id)
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, ConnectionRefusedError):
                return None            # no listener: no history, no job
            raise

    def delete(prompt_id):
        http_json(f"{COMFY}/queue", body={"delete": [prompt_id]})

    def interrupt():
        http_json(f"{COMFY}/interrupt", body={})

    return Deps(queue, history, delete, interrupt)


def describe(lease: dict | None) -> list[str]:
    if lease is None:
        return ["no lease file"]
    pid = lease.get("owner_pid")
    return [
        f"owner    {lease.get('owner')}",
        f"pid      {pid} ({'alive' if alive(pid) else 'dead'})",
        f"label    {lease.get('label')}",
        f"prompt   {lease.get('prompt_id')}",
        f"started  {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(lease.get('started_at') or 0))}",
        f"expires  {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(lease.get('expires_at') or 0))}",
    ]


def _acquire(label: str, timeout: float) -> int:
    """Take the one admissible lease, in the same file the gateway already honours."""
    import json, os, time, uuid
    lease = Path(os.environ.get("RIVERFIELD_LOG", "/tmp/opencode/riverfield")) / "diagnostics/lease.json"
    lease.parent.mkdir(parents=True, exist_ok=True)
    if lease.is_file():
        try:
            current = json.loads(lease.read_text())
        except ValueError:
            current = {}
        owner = current.get("owner_pid")
        alive = isinstance(owner, int) and _pid_alive(owner)
        if alive and float(current.get("expires_at", 0)) > time.time():
            print(f"REFUS: réservation vivante ({current.get('label')!r}, pid {owner})")
            return 1
        if alive:
            print("REFUS: propriétaire vivant avec réservation expirée; réconcilier d'abord")
            return 1
    now = time.time()
    record = {"owner": str(uuid.uuid4()), "owner_pid": os.getpid(), "label": label,
              "started_at": now, "expires_at": now + float(timeout), "prompt_id": None,
              "evidence": str(Path(os.environ.get("RIVERFIELD_LOG", "/tmp/opencode/riverfield")) / "diagnostics")}
    lease.write_text(json.dumps(record, indent=1) + "\n")
    print(json.dumps(record))
    return 0


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--label", default="diagnostic")
    parser.add_argument("--timeout", type=float, default=3600.0)
    parser.add_argument("action", choices=["acquire", "status", "reconcile", "clear"])
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--timeout", type=float, default=VERIFY_TIMEOUT)
    args = parser.parse_args()
    if getattr(args, "command", None) == "acquire":
        return _acquire(args.label, args.timeout)

    lease = read_lease()
    for line in describe(lease):
        print(line)
    if lease is None:
        return 0

    pid = lease.get("owner_pid")
    deps = _deps()
    try:
        where, ours = where_is(str(lease.get("prompt_id")), deps) if lease.get("prompt_id") else ("n/a", True)
    except Exception as exc:  # noqa: BLE001
        where, ours = f"unreadable ({exc})", True

    if args.action == "status":
        print(f"job      {lease.get('prompt_id')} ({where})")
        return 0

    if args.action == "clear":
        if alive(pid) and not args.force:
            print("refusing: the owner is alive; use --force if it really is abandoned", file=sys.stderr)
            return 1
        if where in ("queued", "running") and not args.force:
            print(f"refusing: the job is still {where}; reconcile it first", file=sys.stderr)
            return 1
        LEASE.unlink(missing_ok=True)
        print("lease removed")
        return 0

    if alive(pid):
        print("refusing to reconcile: the owner process is alive", file=sys.stderr)
        return 1

    result = reconcile(lease, deps, timeout=args.timeout)
    print(json.dumps(result, indent=1))
    if result["verified"] and not result["leaseKept"]:
        LEASE.unlink(missing_ok=True)
        print("lease removed")
        return 0
    print("lease kept: exclusive GPU ownership is not released until the job is verified gone",
          file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
