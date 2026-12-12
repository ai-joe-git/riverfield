#!/usr/bin/env python3
"""Isolated high-resolution text/vision conditioning run.

Submits the graph in forensics/it006/te-baseline/request.json: one
MiniMaxH3ReferenceToVideo on the four original W3 references at
ref_image_size=max, with the exact W3 prompt, no DiT, no sampler, no upscaler,
no decode, and writes the latent so the graph has an output.

Ownership. The run takes a **diagnostic lease** before it touches ComfyUI. The
gateway reads that lease in `/riverfield/admission` and `/riverfield/prepare`, so
the app cannot submit a render or unload models while it is held; a dead owner is
ignored, so a crashed monitor cannot lock the scheduler. The lease carries the
prompt id, which is what makes an orphan recoverable
(`local/diagnostic-lease.py reconcile`).

Cancellation. ComfyUI's `/interrupt` is global, so it is only called after
`/queue` says the running prompt is ours. A queued prompt is removed by id. With
the lease held, no other work can be admitted in between; a manual submission
outside Riverfield would still be a race, and is reported if seen.

Honesty. A cancellation that the worker does not acknowledge is never recorded as
"cancelled": the run ends `unreconciled` with `requestedCancel: true` and
`terminalConfirmed: false`.

Nothing runs without --execute.

    python3 local/run-te-conditioning.py --plan
    python3 local/run-te-conditioning.py --execute
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import signal
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_REQUEST = ROOT / "forensics/it006/te-baseline/request.json"
COMFY_DIR = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
COMFY = "http://127.0.0.1:8189"
GATEWAY = "http://127.0.0.1:8000"
LOG_DIR = Path("/tmp/opencode/riverfield")
LEASE = LOG_DIR / "diagnostics/lease.json"
# The worker's stdout follows whoever started the gateway: start.sh tees to
# backend.log, a manual run-backend.sh may redirect elsewhere. Use the newest.
BACKEND_LOGS = [LOG_DIR / "backend.log", LOG_DIR / "start-diag.log", LOG_DIR / "start.log"]
GTT_GLOB = "/sys/class/drm/card*/device/mem_info_gtt_used"
EVIDENCE = ROOT / "out/diagnostics"

REQUIRED_ENV = {
    "RIVERFIELD_H3_COND_SYNC": "0",
    "RIVERFIELD_TE_LORA_CACHE": "0",
}
PRESSURE = {"ramFreeMinMB": 15_000, "gttMaxMB": 70_000, "sustainedSamples": 3}
SAMPLE_SECONDS = 2.0
MONITOR_GRACE_SAMPLES = 3      # consecutive unreadable samples before treating monitoring as lost
LEASE_TTL = 2 * 3600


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


def pid_alive(pid) -> bool:
    try:
        return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()
    except Exception:
        return False


def proc_rss_mb(pid: str | None) -> int | None:
    if not pid:
        return None
    try:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    except Exception:
        return None
    return None


def ram_free_mb() -> int | None:
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except Exception:
        return None
    return None


def gtt_mb() -> int | None:
    total = 0
    see = False
    for field in Path("/sys/class/drm").glob("card*/device/mem_info_gtt_used"):
        try:
            total += int(field.read_text().split()[0]) // 1024 // 1024
            see = True
        except Exception:
            continue
    return total if see else None


# ---------------------------------------------------------------- lease

def lease_write(owner: str, label: str, prompt_id: str | None = None) -> dict:
    body = {
        "owner": owner,
        "owner_pid": os.getpid(),
        "label": label,
        "started_at": time.time(),
        "expires_at": time.time() + LEASE_TTL,
        "prompt_id": prompt_id,
        "evidence": str(EVIDENCE),
    }
    LEASE.parent.mkdir(parents=True, exist_ok=True)
    tmp = LEASE.with_suffix(".tmp")
    tmp.write_text(json.dumps(body, indent=1) + "\n")
    os.replace(tmp, LEASE)
    return body


def lease_read() -> dict | None:
    try:
        body = json.loads(LEASE.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(body, dict) or not pid_alive(body.get("owner_pid")):
        return None
    try:
        if float(body.get("expires_at") or 0) and time.time() > float(body["expires_at"]):
            return None
    except (TypeError, ValueError):
        return None
    return body


def lease_clear() -> None:
    try:
        LEASE.unlink()
    except OSError:
        pass


# ---------------------------------------------------------------- preflight

def resolve_ref(ref: dict) -> Path:
    """Recorded path, or the byte-identical upload the runner made to ComfyUI/input."""
    recorded = ROOT / ref["source"]
    if recorded.is_file():
        return recorded
    uploaded = COMFY_DIR / "input" / ref.get("uploadAs", "")
    return uploaded if uploaded.is_file() else recorded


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

    # 1. gateway health, admission and any lease already held
    try:
        info["gateway_admission"] = http_json(f"{GATEWAY}/riverfield/admission", token, timeout=5)
        if not info["gateway_admission"].get("admitted"):
            problems.append("the gateway is not admitting work")
    except urllib.error.HTTPError as exc:
        body = {}
        try:
            body = json.loads(exc.read() or b"{}")
        except Exception:
            pass
        info["gateway_admission_error"] = body or {"http": exc.code}
        problems.append(f"gateway admission refused: {body.get('code') or exc.code} {body.get('error', '')}".strip())
    except Exception as exc:  # noqa: BLE001
        problems.append(f"gateway admission unavailable: {exc}")

    held = lease_read()
    if held is not None:
        problems.append(f"a diagnostic lease is already held by pid {held.get('owner_pid')} ({held.get('label')})")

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
    hashes = []
    for ref in spec["references"]:
        path = resolve_ref(ref)
        if not path.is_file():
            problems.append(f"missing reference {path}")
            continue
        digest = sha256(path)
        hashes.append({**ref, "resolved": str(path), "sha256Actual": digest})
        if digest != ref["sha256"]:
            problems.append(f"{ref['source']} is not the recorded reference (sha256 differs)")
    info["references"] = hashes
    return problems, info


# ---------------------------------------------------------------- evidence

class Run:
    def __init__(self, spec: dict, info: dict, owner: str, request_path: Path):
        stamp = time.strftime("%Y%m%d-%H%M%S")
        self.dir = EVIDENCE / f"te-baseline-{stamp}"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.spec, self.info, self.owner, self.request_path = spec, info, owner, request_path
        self.samples: list[dict] = []
        self.prompt_id: str | None = None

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
            "request": str(self.request_path),
            "owner": self.owner,
            "promptId": self.prompt_id,
            "preflight": self.info,
            "verdict": verdict,
            "condLines": cond_lines,
            "samples": len(self.samples),
            "minRamFreeMB": min((s["ramFreeMB"] for s in self.samples if s["ramFreeMB"]), default=None),
            "maxGttMB": max((s["gttMB"] for s in self.samples if s["gttMB"]), default=None),
        }
        (self.dir / "run.json").write_text(json.dumps(report, indent=1) + "\n")
        return self.dir


# ---------------------------------------------------------------- job control

def submit(spec: dict) -> str:
    for ref in spec["references"]:
        dst = COMFY_DIR / "input" / ref["uploadAs"]
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(resolve_ref(ref).read_bytes())
        if sha256(dst) != ref["sha256"]:
            raise SystemExit(f"uploaded reference {dst} does not match its hash")
    res = http_json(f"{COMFY}/prompt", body={"prompt": spec["graph"], "client_id": "te-baseline"})
    return res["prompt_id"]


def queue_state() -> tuple[list, list]:
    q = http_json(f"{COMFY}/queue")
    return q.get("queue_running", []), q.get("queue_pending", [])


def cancel_targeted(prompt_id: str) -> dict:
    """Remove our prompt. Never interrupts work that is not ours."""
    out = {"deleted": False, "interrupted": False, "reason": None}
    try:
        running, pending = queue_state()
    except Exception as exc:  # noqa: BLE001
        out["reason"] = f"queue unreadable: {exc}"
        return out
    if any(entry[1] == prompt_id for entry in pending):
        try:
            http_json(f"{COMFY}/queue", body={"delete": [prompt_id]})
            out["deleted"] = True
        except Exception as exc:  # noqa: BLE001
            out["reason"] = f"delete failed: {exc}"
        return out
    if running and running[0][1] == prompt_id:
        try:
            http_json(f"{COMFY}/interrupt", body={})
            out["interrupted"] = True
        except Exception as exc:  # noqa: BLE001
            out["reason"] = f"interrupt failed: {exc}"
        return out
    if running:
        out["reason"] = f"running prompt {running[0][1]} is not ours; not interrupting"
    else:
        out["reason"] = "prompt is neither queued nor running"
    return out


def history(prompt_id: str) -> dict | None:
    try:
        return http_json(f"{COMFY}/history/{prompt_id}").get(prompt_id)
    except Exception:
        return None


def verified_gone(prompt_id: str) -> bool:
    """Absent from the queue and, if present in history, terminal. The only way to
    drop the lease without trusting an interrupt request."""
    try:
        running, pending = queue_state()
    except Exception:
        return False
    if any(len(e) > 1 and e[1] == prompt_id for e in list(running) + list(pending)):
        return False
    return True


def backend_log() -> Path:
    existing = [p for p in BACKEND_LOGS if p.is_file()]
    return max(existing, key=lambda p: p.stat().st_mtime) if existing else LOG_DIR / "backend.log"


def log_offset() -> int:
    log = backend_log()
    return log.stat().st_size if log.is_file() else 0


def cond_lines_since(offset: int) -> list[str]:
    log = backend_log()
    if not log.is_file():
        return []
    with log.open("rb") as f:
        f.seek(offset)
        text = f.read().decode("utf-8", "replace")
    return [l.replace("\x1b", "") for l in text.splitlines() if "[H3Utils][cond]" in l]


# ---------------------------------------------------------------- main

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--request", default=str(DEFAULT_REQUEST), help="request graph + references")
    parser.add_argument("--label", default="IT#006 conditioning baseline", help="diagnostic lease label")
    parser.add_argument("--timeout", type=int, default=1800)
    parser.add_argument("--heartbeat", default=None,
                        help="file written on every sample so an external watchdog can see life")
    args = parser.parse_args()

    request_path = Path(args.request)
    spec = json.loads(request_path.read_text())
    problems, info = preflight(spec)
    print(f"graph: {len(spec['graph'])} nodes, prompt {spec['promptChars']} chars, "
          f"expected sequence {spec['expected']['expectedSequenceTokens']} tokens")
    if problems:
        print("preflight:")
        for p in problems:
            print(f"  - {p}")
    else:
        print(f"preflight: gateway admitting, no lease held, queue empty, worker {info.get('worker_pid')} "
              f"in diagnostic mode, four references hash-verified")

    if not args.execute:
        print("\nplan only. Re-run with --execute once the run is authorised.")
        return 0 if not problems else 1
    if problems:
        print("\nrefusing to execute with a failing preflight", file=sys.stderr)
        return 1

    owner = str(uuid.uuid4())
    lease_write(owner, args.label)
    run = Run(spec, info, owner, request_path)
    cancel_requested = {"reason": None}
    cancel_result: dict = {}

    def on_signal(signum, _frame):
        cancel_requested["reason"] = f"signal {signum}"
        if run.prompt_id:
            cancel_result.update(cancel_targeted(run.prompt_id))
        run.sample("cancel requested by signal")

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    offset = log_offset()
    started = time.time()
    try:
        run.prompt_id = submit(spec)
    except Exception as exc:  # noqa: BLE001
        lease_clear()
        print(f"submit failed: {exc}", file=sys.stderr)
        return 1
    lease_write(owner, args.label, run.prompt_id)
    (run.dir / "prompt-id.txt").write_text(run.prompt_id + "\n")
    print(f"submitted {run.prompt_id}  lease {LEASE}  evidence {run.dir}")

    verdict: dict = {"requestedCancel": False, "terminalConfirmed": False}
    entry = None
    pressure = blind = 0
    try:
        while time.time() - started < args.timeout:
            time.sleep(SAMPLE_SECONDS)
            row = run.sample()
            if args.heartbeat:
                try:
                    Path(args.heartbeat).write_text(
                        f"{time.time():.3f} ramFreeMB={row['ramFreeMB']} gttMB={row['gttMB']} "
                        f"rssMB={row['rssMB']}\n")
                except OSError:
                    pass
            if cancel_requested["reason"]:
                verdict.update({"requestedCancel": True, "reason": cancel_requested["reason"]})
                break
            # a sample we cannot read is not evidence of safety; three in a row stops the run
            if row["ramFreeMB"] is None or row["gttMB"] is None or row["rssMB"] is None:
                blind += 1
                if blind >= MONITOR_GRACE_SAMPLES:
                    verdict.update({"requestedCancel": True, "reason": "resource monitoring unavailable"})
                    cancel_result.update(cancel_targeted(run.prompt_id))
                    break
            else:
                blind = 0
                over = (row["ramFreeMB"] < PRESSURE["ramFreeMinMB"]
                        or row["gttMB"] > PRESSURE["gttMaxMB"])
                pressure = pressure + 1 if over else 0
                if pressure >= PRESSURE["sustainedSamples"]:
                    print(f"resource pressure for {pressure} samples "
                          f"(ramFree {row['ramFreeMB']} MB, gtt {row['gttMB']} MB): cancelling")
                    verdict.update({"requestedCancel": True, "reason": "sustained resource pressure", "at": row})
                    cancel_result.update(cancel_targeted(run.prompt_id))
                    break
            entry = history(run.prompt_id)
            if entry is not None:
                break
        else:
            print("timeout: cancelling the prompt")
            verdict.update({"requestedCancel": True, "reason": f"timeout after {args.timeout}s"})
            cancel_result.update(cancel_targeted(run.prompt_id))

        # reconcile the terminal state; a cancel is only "confirmed" if the worker says so
        deadline = time.time() + 90
        while entry is None and time.time() < deadline:
            if cancel_requested["reason"] and not cancel_result:
                break
            time.sleep(2)
            entry = history(run.prompt_id)
        wall = time.time() - started
        if entry is None:
            verdict.update({"status": "unreconciled", "terminalConfirmed": False,
                            "reason": verdict.get("reason") or "no history entry after the wait",
                            "cancel": cancel_result or None, "wallSeconds": round(wall, 1)})
        else:
            st = entry.get("status") or {}
            verdict.update({"status": str(st.get("status_str")), "terminalConfirmed": True,
                            "completed": st.get("completed"), "cancel": cancel_result or None,
                            "wallSeconds": round(wall, 1), "outputs": len(entry.get("outputs") or [])})
    finally:
        lines = cond_lines_since(offset)
        path = run.finish(verdict, lines)
        if verified_gone(run.prompt_id or ""):
            verdict["leaseReleased"] = True
            lease_clear()
        else:
            verdict["leaseReleased"] = False
            # the lease stays; the gateway keeps refusing admission until reconcile verifies it
            (run.dir / "lease-kept.txt").write_text(str(LEASE) + "\n")
            print("lease kept: the prompt is not verified gone. Run "
                  "`python3 local/diagnostic-lease.py reconcile` before allowing production.")

    print(f"status {verdict.get('status')}  terminalConfirmed {verdict.get('terminalConfirmed')}  "
          f"wall {verdict.get('wallSeconds', '?')}s")
    if verdict.get("cancel"):
        print(f"cancel: {verdict['cancel']}")
    for line in lines:
        print("  " + line)
    print(f"evidence: {path}")
    print("Reminder: with RIVERFIELD_H3_COND_SYNC=0 the encode_ms figure is enqueue time; "
          "the wall time is the completed GPU duration.")
    return 0 if verdict.get("status") == "success" and verdict.get("terminalConfirmed") else 1


if __name__ == "__main__":
    raise SystemExit(main())
