#!/usr/bin/env python3
"""Independent watchdog for an H3 render: survives terminal and agent failure.

Runs detached (`setsid nohup`), polls the ComfyUI queue and the kernel journal, and interrupts
the prompt on a resource breach or a GPU ring event. It does not submit anything and does not
need the runner to be alive.

    setsid nohup python3 local/watch-h3-run.py --prompt <id> --log out/watch-<id>.jsonl \
        > /dev/null 2>&1 &
    python3 local/watch-h3-run.py --once            # single sample, prints the state

Events are one JSON line each: {"t": epoch, "ramFreeMB": ..., "gttMB": ..., "rssMB": ...,
"queue": ..., "action": ...}. Exit codes: 0 finished, 2 GPU ring event, 3 resource breach,
4 timeout.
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

COMFY = "http://127.0.0.1:8189"


def meminfo_mb(key: str) -> float | None:
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith(key + ":"):
                return round(int(line.split()[1]) / 1024.0, 1)
    except OSError:
        return None
    return None


def gtt_mb() -> float | None:
    try:
        for path in Path("/sys/class/drm").glob("card*/device/mem_info_gtt_used"):
            return round(int(path.read_text().strip()) / 2 ** 20, 1)
    except (OSError, ValueError):
        return None
    return None


def worker_rss_mb() -> float | None:
    best = None
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            cmd = (entry / "cmdline").read_bytes().decode("utf-8", "replace")
        except OSError:
            continue
        if "main.py" not in cmd or "8189" not in cmd:
            continue
        try:
            for line in (entry / "status").read_text().splitlines():
                if line.startswith("VmRSS:"):
                    best = round(int(line.split()[1]) / 1024.0, 1)
        except OSError:
            pass
    return best


def http_json(url: str):
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return json.loads(response.read())
    except Exception:  # noqa: BLE001
        return None


def post(url: str, payload=None) -> None:
    try:
        import json as _json
        body = _json.dumps(payload if payload is not None else {}).encode()
        request = urllib.request.Request(url, data=body, headers={"content-type": "application/json"})
        urllib.request.urlopen(request, timeout=5).read()
    except Exception:  # noqa: BLE001
        pass


def journal_since(start_iso: str) -> list[str]:
    try:
        out = subprocess.run(["journalctl", "-k", "--since", start_iso, "--no-pager"],
                             capture_output=True, text=True, timeout=20).stdout
    except Exception:  # noqa: BLE001
        return []
    return [line for line in out.splitlines()
            if "ring gfx" in line or "device wedged" in line or "amdgpu" in line and "reset" in line]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--prompt", default=None, help="prompt id, or omit to only watch resources")
    parser.add_argument("--log", default=None)
    parser.add_argument("--interval", type=float, default=10.0)
    parser.add_argument("--timeout", type=float, default=3600.0)
    parser.add_argument("--ram-min-mb", type=float, default=20000.0)
    parser.add_argument("--gtt-max-mb", type=float, default=55000.0)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--comfy", default=COMFY)
    # note: /interrupt requests a stop; it cannot recover a GPU that is already wedged.
    # The kernel event is the authority, and the desktop may need ComfyUI stopped.
    args = parser.parse_args()

    log = open(args.log, "a") if args.log else sys.stdout
    started = time.time()
    start_iso = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(started))
    seen_journal: set[str] = set()
    bad_samples = 0
    cancelled = None

    def emit(row):
        log.write(json.dumps(row, sort_keys=True) + "\n")
        log.flush()

    while True:
        row = {"t": round(time.time(), 1), "ramFreeMB": meminfo_mb("MemAvailable"),
               "gttMB": gtt_mb(), "rssMB": worker_rss_mb()}
        queue = http_json(f"{args.comfy}/queue")
        running_ids, pending_ids = [], []
        if queue is not None:
            running_ids = [item[1] for item in (queue.get("queue_running") or []) if len(item) > 1]
            pending_ids = [item[1] for item in (queue.get("queue_pending") or []) if len(item) > 1]
            row["queue"] = {"running": running_ids, "pending": pending_ids}
        for line in journal_since(start_iso):
            if line in seen_journal:
                continue
            seen_journal.add(line)
            row.setdefault("journal", []).append(line.strip())

        missing = any(row.get(key) is None for key in ("ramFreeMB", "gttMB", "rssMB")) or queue is None
        low = row["ramFreeMB"] is not None and row["ramFreeMB"] < args.ram_min_mb
        high = row["gttMB"] is not None and row["gttMB"] > args.gtt_max_mb
        bad_samples = bad_samples + 1 if (missing or low or high) else 0

        gpu_event = any(("ring gfx" in line or "device wedged" in line or "KFD" in line)
                        for line in row.get("journal", []))
        ours_running = args.prompt is not None and args.prompt in running_ids
        ours_pending = args.prompt is not None and args.prompt in pending_ids

        action = None
        if gpu_event:
            action = "gpu_ring_or_kfd_event"
        elif bad_samples >= 2:
            action = "resource_or_monitoring_breach"

        if action and args.prompt is not None and not ours_running and ours_pending:
            # a pending prompt is removed by id; /interrupt would hit unrelated work
            post(f"{args.comfy}/queue", {"delete": [args.prompt]})
            action = action + "_pending_deleted"
        elif action and (args.prompt is None or ours_running):
            post(f"{args.comfy}/interrupt")
            action = action + "_interrupt_sent"

        if action:
            row["action"] = action
            emit(row)
            cancelled = action
            break
        emit(row)                                    # every sample is persisted

        if args.once:
            return 0
        if args.prompt:
            history = http_json(f"{args.comfy}/history/{args.prompt}")
            if history and args.prompt in history:
                status = (history[args.prompt].get("status") or {}).get("status_str")
                emit({"t": round(time.time(), 1), "finished": status, "prompt": args.prompt})
                return 0
        if time.time() - started > args.timeout:
            if args.prompt is not None and ours_running:
                post(f"{args.comfy}/interrupt")
            emit({"t": round(time.time(), 1), "action": "timeout"})
            return 4
        time.sleep(args.interval)

    # verify the cancellation reached a terminal state before reporting
    deadline = time.time() + 120
    while time.time() < deadline:
        history = http_json(f"{args.comfy}/history/{args.prompt}") if args.prompt else None
        queue = http_json(f"{args.comfy}/queue")
        done = bool(history and args.prompt in history)
        gone = queue is not None and args.prompt not in [
            item[1] for item in (queue.get("queue_running") or []) + (queue.get("queue_pending") or [])
            if len(item) > 1]
        emit({"t": round(time.time(), 1), "cancelAction": cancelled,
              "terminal": done, "leftQueue": gone})
        if done or gone:
            break
        time.sleep(5)
    return 2 if cancelled and cancelled.startswith("gpu") else 3


if __name__ == "__main__":
    raise SystemExit(main())
