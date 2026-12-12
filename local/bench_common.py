"""Shared pieces of the Riverfield standalone benchmarks.

Same lease file the gateway honours, same guard thresholds, same error taxonomy as
`local/bench-te-w4a8.py`. Kept in one place so a new benchmark cannot drift from the
protection the previous one established.
"""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.request
import uuid
from pathlib import Path

COMFY = "http://127.0.0.1:8189"
LEASE = Path("/tmp/opencode/riverfield/diagnostics/lease.json")
GUARD = {"ramFreeMinMB": 32_000, "gttMaxMB": 70_000, "sustainedSamples": 3}


def queue_state() -> tuple[int, int]:
    with urllib.request.urlopen(f"{COMFY}/queue", timeout=5) as r:
        q = json.loads(r.read())
    return len(q.get("queue_running") or []), len(q.get("queue_pending") or [])


def ram_free_mb() -> int | None:
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except OSError:
        return None
    return None


def gtt_mb() -> int | None:
    total, seen = 0, False
    for field in Path("/sys/class/drm").glob("card*/device/mem_info_gtt_used"):
        try:
            total += int(field.read_text().split()[0]) // 1024 // 1024
            seen = True
        except (OSError, ValueError):
            continue
    return total if seen else None


def classify_error(exc: BaseException) -> str:
    text = f"{type(exc).__name__}: {exc}".lower()
    if isinstance(exc, (MemoryError, SystemExit, KeyboardInterrupt)):
        return "fatal"
    if "acceleratorerror" in text:
        return "fatal"
    for marker in ("hiperror", "hip error", "launch failure", "device lost",
                   "out of memory", "hsa_status", "gpu reset", "mes "):
        if marker in text:
            return "fatal"
    for marker in ("not implemented", "notimplemented", "unsupported",
                   "not supported", "no capable backend", "backendsnotimplemented",
                   "invalid argument"):
        if marker in text:
            return "unsupported"
    return "fatal"


def _owner_alive(body: dict) -> bool:
    pid = body.get("owner_pid")
    return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()


class Lease:
    def __init__(self, label: str, evidence: str):
        self.label = label
        self.evidence = evidence
        self.owner = str(uuid.uuid4())
        self.path = LEASE

    def held_by_other(self) -> dict | None:
        try:
            body = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return None
        if not isinstance(body, dict) or body.get("owner_pid") == os.getpid():
            return None
        if body.get("prompt_id") or _owner_alive(body):
            return body
        return None

    def take(self) -> None:
        other = self.held_by_other()
        if other is not None:
            raise SystemExit(f"a diagnostic lease is held by pid {other.get('owner_pid')} "
                             f"({other.get('label')}); refusing to compete")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        body = {"owner": self.owner, "owner_pid": os.getpid(), "label": self.label,
                "started_at": time.time(), "expires_at": time.time() + 3600,
                "prompt_id": None, "evidence": self.evidence}
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, indent=1) + "\n")
        os.replace(tmp, self.path)

    def active(self) -> bool:
        try:
            return json.loads(self.path.read_text()).get("owner") == self.owner
        except (OSError, ValueError):
            return False

    def release(self) -> None:
        if self.active():
            self.path.unlink(missing_ok=True)


class Watch:
    """1 s RAM/GTT sampler and heartbeat for the external watchdog."""

    def __init__(self, heartbeat: Path, interval: float = 1.0):
        self.heartbeat = heartbeat
        self.interval = interval
        self.samples: list[dict] = []
        self.breach = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="bench-watch", daemon=True)

    def _touch(self) -> None:
        try:
            self.heartbeat.parent.mkdir(parents=True, exist_ok=True)
            self.heartbeat.write_text(str(time.time()))
        except OSError:
            pass

    def _run(self) -> None:
        streak = 0
        while not self._stop.wait(self.interval):
            ram, gtt = ram_free_mb(), gtt_mb()
            self.samples.append({"t": round(time.time(), 3), "ramFreeMB": ram, "gttMB": gtt})
            self._touch()
            if ram is None or gtt is None:
                streak += 1
            elif ram < GUARD["ramFreeMinMB"] or gtt > GUARD["gttMaxMB"]:
                streak += 1
            else:
                streak = 0
            if streak >= GUARD["sustainedSamples"]:
                self.breach = True
                return

    def start(self) -> None:
        self._touch()
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
