#!/usr/bin/env python3
"""External watchdog for the W4A8 projection benchmark.

SIGALRM inside the benchmark cannot interrupt a blocked native HIP call, and a hung
kernel keeps the process (and the GPU) forever. This supervisor runs the benchmark in
its own session, watches its heartbeat file, and kills the whole process group if the
heartbeat stops or the deadline passes. Killing the group is what guarantees the
child cannot be left owning GPU memory and the diagnostic lease.

    python3 local/bench-te-w4a8-watchdog.py --timeout 900 --stall 30 -- --reps 5
    python3 local/bench-te-w4a8-watchdog.py --plan            # forwards --plan

Exit codes are the child's, or 4 when the watchdog had to kill it.
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BENCH = ROOT / "local/bench-te-w4a8.py"
HEARTBEAT = ROOT / "out/bench/te-w4a8.heartbeat"
REPORT = ROOT / "out/bench/te-w4a8-watchdog.json"
_VENV = Path("/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101/bin/python")


def heartbeat_age(path: Path) -> float | None:
    try:
        return time.time() - path.stat().st_mtime
    except OSError:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--stall", type=int, default=30)
    parser.add_argument("--heartbeat", default=str(HEARTBEAT))
    parser.add_argument("--report", default=str(REPORT))
    parser.add_argument("--bench", default=str(BENCH), help="benchmark script to supervise")
    parser.add_argument("--python", default=None,
                        help="interpreter for the benchmark (default: the ComfyUI venv)")
    args, bench_args = parser.parse_known_args()
    bench_args = [a for a in bench_args if a != "--"]
    if not bench_args:
        bench_args = ["--plan"]
    if "--execute" in bench_args and "--heartbeat" not in bench_args:
        bench_args += ["--heartbeat", args.heartbeat]

    hb = Path(args.heartbeat)
    hb.parent.mkdir(parents=True, exist_ok=True)
    try:
        hb.unlink()
    except OSError:
        pass

    python = args.python or (_VENV if _VENV.is_file() else Path(sys.executable))
    bench = Path(args.bench)
    if not bench.is_absolute():
        bench = ROOT / bench
    cmd = [str(python), str(bench), *bench_args]
    print("watchdog:", " ".join(cmd))
    started = time.time()
    proc = subprocess.Popen(cmd, start_new_session=True)     # its own process group
    reason, killed = None, False
    try:
        while True:
            if proc.poll() is not None:
                break
            now = time.time()
            if now - started > args.timeout:
                reason = f"deadline {args.timeout}s exceeded"
                break
            age = heartbeat_age(hb)
            if age is not None and not bench_has_just_started(now - started) and age > args.stall:
                reason = f"heartbeat stale for {age:.0f}s (limit {args.stall}s)"
                break
            time.sleep(1)
        if reason is not None:
            killed = True
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                pass
    finally:
        report = {"cmd": cmd, "pid": proc.pid, "elapsed": round(time.time() - started, 1),
                  "killed": killed, "reason": reason, "exit": proc.poll()}
        Path(args.report).parent.mkdir(parents=True, exist_ok=True)
        Path(args.report).write_text(json.dumps(report, indent=1) + "\n")

    if killed:
        print(f"watchdog: killed the group ({reason}); exit 4")
        return 4
    print(f"watchdog: child exited {proc.returncode} after {report['elapsed']}s")
    return int(proc.returncode or 0)


def bench_has_just_started(elapsed: float) -> bool:
    """The child writes its heartbeat once it starts; give it a moment."""
    return elapsed < 10


if __name__ == "__main__":
    raise SystemExit(main())
