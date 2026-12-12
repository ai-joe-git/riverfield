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


def post(url: str) -> None:
    try:
        request = urllib.request.Request(url, data=b"{}", headers={"content-type": "application/json"})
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
    args = parser.parse_args()

    log = open(args.log, "a") if args.log else sys.stdout
    started = time.time()
    start_iso = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(started))
    breach = 0
    seen_journal: set[str] = set()
    while True:
        row = {"t": round(time.time(), 1), "ramFreeMB": meminfo_mb("MemAvailable"),
               "gttMB": gtt_mb(), "rssMB": worker_rss_mb()}
        queue = http_json(f"{args.comfy}/queue")
        if queue is not None:
            running = queue.get("queue_running") or []
            pending = queue.get("queue_pending") or []
            row["queue"] = {"running": len(running), "pending": len(pending)}
        for line in journal_since(start_iso):
            if line in seen_journal:
                continue
            seen_journal.add(line)
            row.setdefault("journal", []).append(line.strip())
        over = ((row["ramFreeMB"] is not None and row["ramFreeMB"] < args.ram_min_mb)
                or (row["gttMB"] is not None and row["gttMB"] > args.gtt_max_mb))
        breach = breach + 1 if over else 0
        action = None
        if row.get("journal") and any("ring gfx" in line or "wedged" in line
                                      for line in row["journal"]):
            action = "gpu_ring_event_interrupt"
            post(f"{args.comfy}/interrupt")
        elif breach >= 2:
            action = "resource_breach_interrupt"
            post(f"{args.comfy}/interrupt")
        if action:
            row["action"] = action
        if args.once or action or row.get("journal"):
            log.write(json.dumps(row, sort_keys=True) + "\n")
            log.flush()
        if args.once:
            return 0
        if action:
            return 2 if action.startswith("gpu") else 3
        if args.prompt:
            history = http_json(f"{args.comfy}/history/{args.prompt}")
            if history and args.prompt in history:
                status = (history[args.prompt].get("status") or {}).get("status_str")
                log.write(json.dumps({"t": round(time.time(), 1), "finished": status}, sort_keys=True) + "\n")
                log.flush()
                return 0
        if time.time() - started > args.timeout:
            post(f"{args.comfy}/interrupt")
            log.write(json.dumps({"t": round(time.time(), 1), "action": "timeout"}, sort_keys=True) + "\n")
            return 4
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
