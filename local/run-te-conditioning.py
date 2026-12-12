#!/usr/bin/env python3
"""Isolated high-resolution text/vision conditioning run.

Submits the graph in forensics/it006/te-baseline/request.json: one
MiniMaxH3ReferenceToVideo on the four original W3 references at
ref_image_size=max, with the exact W3 prompt, no DiT, no sampler, no upscaler,
no decode, and writes the latent so the graph has an output.

Nothing runs without --execute. The script verifies the references by SHA-256,
takes the Riverfield lifecycle lock, checks the gateway and the worker, then
monitors RAM/GTT every 2 s and cancels on sustained pressure or timeout. It
always leaves a durable run directory behind, and it cancels the prompt on
SIGINT/SIGTERM so a monitor that dies does not leave a job running.

    python3 local/run-te-conditioning.py --plan
    python3 local/run-te-conditioning.py --execute

Worker environment this run is designed for (read at import time, so the worker
must be started with it):

    RIVERFIELD_H3_COND_SYNC=0        enqueue-only stage timings
    RIVERFIELD_H3_CONDITION_DIAG=1   [cond] lines
    RIVERFIELD_TE_LORA_CACHE=0       do NOT enable the proposed LoRA cache

Timing: with sync=0 the `encode_ms` line is enqueue-only. The authoritative
duration is the job wall time, because the process cannot report completion
until the GPU has drained. Do not present `encode_ms` as GPU time.
"""
from __future__ import annotations

import argparse
import atexit
import csv
import fcntl
import hashlib
import json
import os
import signal
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQUEST = ROOT / "forensics/it006/te-baseline/request.json"
COMFY_DIR = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
COMFY = "http://127.0.0.1:8189"
GATEWAY = "http://127.0.0.1:8000"
LOCK = Path("/tmp/opencode/riverfield/services.lock")
BACKEND_LOG = Path("/tmp/opencode/riverfield/backend.log")
GTT = Path("/sys/class/drm/card1/device/mem_info_gtt_used")
EVIDENCE = ROOT / "out/diagnostics"

REQUIRED_ENV = {
    "RIVERFIELD_H3_COND_SYNC": "0",
    "RIVERFIELD_TE_LORA_CACHE": "0",
}
PRESSURE = {
    "ramFreeMinMB": 15_000,
    "gttMaxMB": 70_000,
    "sustainedSamples": 3,       # cancel only after this many consecutive samples
}
SAMPLE_SECONDS = 2.0


# ---------------------------------------------------------------- environment

def gateway_token() -> str:
    env = ROOT / ".env"
    if not env.is_file():
        return os.environ.get("RIVERFIELD_TOKEN", "")
    for line in env.read_text().splitlines():
        if line.startswith("RIVERFIELD_TOKEN="):
            return line.split("=", 1)[1].strip()
    return os.environ.get("RIVERFIELD_TOKEN", "")


def http_json(url: str, token: str | None = None, body: dict | None = None, timeout: float = 10.0):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def worker() -> tuple[str | None, dict]:
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            argv = (entry / "cmdline").read_bytes().split(b"\0")
        except Exception:
            continue
        if not any(a.endswith(b"main.py") for a in argv) or b"8189" not in argv:
            continue
        env = {}
        try:
            for chunk in (entry / "environ").read_bytes().split(b"\0"):
                if b"=" in chunk:
                    k, v = chunk.split(b"=", 1)
                    env[k.decode()] = v.decode()
        except Exception:
            pass
        return entry.name, env
    return None, {}


def proc_rss_mb(pid: str | None) -> int:
    if not pid:
        return 0
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    except Exception:
        pass
    return 0


def ram_free_mb() -> int:
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except Exception:
        pass
    return 0


def gtt_mb() -> int:
    try:
        return int(GTT.read_text().split()[0]) // 1024 // 1024
    except Exception:
        return 0


# ---------------------------------------------------------------- preflight

def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def preflight(spec: dict) -> tuple[list[str], dict]:
    problems: list[str] = []
    info: dict = {}
    token = gateway_token()

    # 1. gateway health and admission
    try:
        info["gateway_admission"] = http_json(f"{GATEWAY}/riverfield/admission", token, timeout=5)
        if not info["gateway_admission"].get("admitted"):
            problems.append("the gateway is not admitting work")
    except Exception as exc:  # noqa: BLE001
        problems.append(f"gateway admission unavailable: {exc}")

    # 2. worker identity, environment and queue
    pid, env = worker()
    info["worker_pid"] = pid
    if not pid:
        problems.append("no ComfyUI worker on :8189")
    for key, want in REQUIRED_ENV.items():
        got = env.get(key)
        if got != want:
            problems.append(f"worker env {key}={got!r}, expected {want!r}")
    if env.get("RIVERFIELD_H3_CONDITION_DIAG") != "1" and env.get("RIVERFIELD_SLA_DIAG") != "1":
        problems.append("neither RIVERFIELD_H3_CONDITION_DIAG nor RIVERFIELD_SLA_DIAG enables the [cond] lines")
    try:
        q = http_json(f"{COMFY}/queue")
        info["queue_running"] = len(q.get("queue_running", []))
        info["queue_pending"] = len(q.get("queue_pending", []))
        if info["queue_running"] or info["queue_pending"]:
            problems.append("the ComfyUI queue is not empty (exclusive GPU ownership)")
    except Exception as exc:  # noqa: BLE001
        problems.append(f"ComfyUI queue unavailable: {exc}")

    # 3. references: real content check, not just presence
    refs = spec["references"]
    hashes = []
    for ref in refs:
        path = ROOT / ref["source"]
        if not path.is_file():
            problems.append(f"missing reference {path}")
            continue
        digest = sha256(path)
        hashes.append({**ref, "sha256Actual": digest})
        if digest != ref["sha256"]:
            problems.append(f"{ref['source']} is not the recorded reference (sha256 differs)")
    info["references"] = hashes
    return problems, info


# ---------------------------------------------------------------- evidence

class Run:
    def __init__(self, spec: dict, info: dict):
        stamp = time.strftime("%Y%m%d-%H%M%S")
        self.dir = EVIDENCE / f"te-baseline-{stamp}"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.spec = spec
        self.info = info
        self.samples: list[dict] = []
        self.prompt_id: str | None = None
        self.lock = None

    def take_lock(self) -> None:
        self.lock = LOCK.open("w")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise SystemExit(f"another Riverfield lifecycle operation holds {LOCK}: {exc}")

    def release(self) -> None:
        if self.lock is not None:
            try:
                fcntl.flock(self.lock, fcntl.LOCK_UN)
                self.lock.close()
            except Exception:
                pass
            self.lock = None

    def sample(self, note: str = "") -> dict:
        row = {
            "t": round(time.time(), 3),
            "ramFreeMB": ram_free_mb(),
            "gttMB": gtt_mb(),
            "rssMB": proc_rss_mb(self.info.get("worker_pid")),
            "note": note,
        }
        self.samples.append(row)
        return row

    def finish(self, verdict: dict, cond_lines: list[str]) -> Path:
        with (self.dir / "samples.csv").open("w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=["t", "ramFreeMB", "gttMB", "rssMB", "note"])
            w.writeheader()
            w.writerows(self.samples)
        report = {
            "request": str(REQUEST),
            "promptId": self.prompt_id,
            "preflight": self.info,
            "verdict": verdict,
            "condLines": cond_lines,
            "samples": len(self.samples),
            "minRamFreeMB": min((s["ramFreeMB"] for s in self.samples), default=None),
            "maxGttMB": max((s["gttMB"] for s in self.samples), default=None),
        }
        (self.dir / "run.json").write_text(json.dumps(report, indent=1) + "\n")
        return self.dir


# ---------------------------------------------------------------- job control

def submit(spec: dict) -> str:
    for ref in spec["references"]:
        dst = COMFY_DIR / "input" / ref["uploadAs"]
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes((ROOT / ref["source"]).read_bytes())
        if sha256(dst) != ref["sha256"]:
            raise SystemExit(f"uploaded reference {dst} does not match its hash")
    res = http_json(f"{COMFY}/prompt", body={"prompt": spec["graph"], "client_id": "te-baseline"})
    return res["prompt_id"]


def cancel(prompt_id: str) -> None:
    """Interrupt the running prompt or delete it if it is still queued."""
    try:
        http_json(f"{COMFY}/queue", body={"delete": [prompt_id]})
    except Exception:
        pass
    try:
        http_json(f"{COMFY}/interrupt", body={})
    except Exception:
        pass


def history(prompt_id: str) -> dict | None:
    try:
        h = http_json(f"{COMFY}/history/{prompt_id}")
        return h.get(prompt_id)
    except Exception:
        return None


def log_offset() -> int:
    return BACKEND_LOG.stat().st_size if BACKEND_LOG.is_file() else 0


def cond_lines_since(offset: int) -> list[str]:
    if not BACKEND_LOG.is_file():
        return []
    with BACKEND_LOG.open("rb") as f:
        f.seek(offset)
        text = f.read().decode("utf-8", "replace")
    return [l.replace("\x1b", "") for l in text.splitlines() if "[H3Utils][cond]" in l]


# ---------------------------------------------------------------- main

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args()

    spec = json.loads(REQUEST.read_text())
    problems, info = preflight(spec)
    print(f"graph: {len(spec['graph'])} nodes, prompt {spec['promptChars']} chars, "
          f"expected sequence {spec['expected']['expectedSequenceTokens']} tokens")
    if problems:
        print("preflight:")
        for p in problems:
            print(f"  - {p}")
    else:
        print(f"preflight: gateway admitting, queue empty, worker {info.get('worker_pid')} "
              f"in diagnostic mode, four references hash-verified")

    if not args.execute:
        print("\nplan only. Re-run with --execute once the run is authorised.")
        return 0 if not problems else 1
    if problems:
        print("\nrefusing to execute with a failing preflight", file=sys.stderr)
        return 1

    run = Run(spec, info)
    run.take_lock()
    atexit.register(run.release)
    cancelled = {"reason": None}

    def on_signal(signum, _frame):
        cancelled["reason"] = f"signal {signum}"
        if run.prompt_id:
            cancel(run.prompt_id)
            # give the interrupt a moment, then stop; evidence is written below
            time.sleep(2)
        run.sample("cancelled by signal")

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    offset = log_offset()
    started = time.time()
    run.prompt_id = submit(spec)
    (run.dir / "prompt-id.txt").write_text(run.prompt_id + "\n")
    print(f"submitted {run.prompt_id}  evidence {run.dir}")

    streak = 0
    verdict: dict = {}
    entry = None
    try:
        while time.time() - started < args.timeout:
            time.sleep(SAMPLE_SECONDS)
            row = run.sample()
            if cancelled["reason"]:
                verdict = {"status": "cancelled", "reason": cancelled["reason"]}
                break
            if row["ramFreeMB"] < PRESSURE["ramFreeMinMB"] or row["gttMB"] > PRESSURE["gttMaxMB"]:
                streak += 1
                if streak >= PRESSURE["sustainedSamples"]:
                    print(f"resource pressure for {streak} samples "
                          f"(ramFree {row['ramFreeMB']} MB, gtt {row['gttMB']} MB): cancelling")
                    cancel(run.prompt_id)
                    verdict = {"status": "cancelled", "reason": "sustained resource pressure", "at": row}
                    break
            else:
                streak = 0
            entry = history(run.prompt_id)
            if entry is not None:
                break
        else:
            print("timeout: cancelling the prompt")
            cancel(run.prompt_id)
            verdict = {"status": "cancelled", "reason": f"timeout after {args.timeout}s"}

        # reconcile the terminal state, with a bounded wait after a cancel
        deadline = time.time() + 60
        while entry is None and time.time() < deadline:
            time.sleep(2)
            entry = history(run.prompt_id)
        wall = time.time() - started
        if entry is None:
            verdict.update({"status": verdict.get("status") or "unreconciled",
                            "reason": verdict.get("reason") or "no history entry after the wait"})
        else:
            verdict.setdefault("status", (entry.get("status") or {}).get("status_str"))
            verdict["wallSeconds"] = round(wall, 1)
            verdict["outputs"] = len(entry.get("outputs") or [])
    finally:
        lines = cond_lines_since(offset)
        path = run.finish(verdict, lines)
        run.release()

    print(f"status {verdict.get('status')}  wall {verdict.get('wallSeconds', '?')}s")
    for line in lines:
        print("  " + line)
    print(f"evidence: {path}")
    print("Reminder: with RIVERFIELD_H3_COND_SYNC=0 the encode_ms figure is enqueue time; "
          "the wall time is the completed GPU duration.")
    return 0 if verdict.get("status") == "success" else 1


if __name__ == "__main__":
    raise SystemExit(main())
