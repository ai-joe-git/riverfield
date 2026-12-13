#!/usr/bin/env python3
"""Admit and run one heavy H3 render. The submitting process owns the lease itself.

Lease: the same `lease.json` the gateway already enforces. Atomic creation (O_EXCL), owner
identity = pid + process start time (not a bare pid), a dead owner is never overwritten while its
prompt is still queued or running, and the lease survives any uncertain state.
"""
from __future__ import annotations

import argparse, copy, errno, hashlib, json, os, subprocess, sys, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOG = Path(os.environ.get("RIVERFIELD_LOG", "/tmp/opencode/riverfield"))
LEASE = LOG / "diagnostics/lease.json"
MANIFEST = ROOT / "profiles/h3-model-hashes.json"
APPROVED = ROOT / "profiles/h3-approved-models.json"
WATCH = ROOT / "local/watch-h3-run.py"
PROFILE = ROOT / "profiles/h3-optimized.json"


def _http(url, payload=None, timeout=10):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data,
                                 headers={"content-type": "application/json"} if data else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def proc_identity(pid: int) -> str | None:
    try:
        return Path(f"/proc/{pid}/stat").read_text().split()[21]
    except (OSError, IndexError):
        return None


def lease_alive(record: dict) -> bool:
    pid = record.get("owner_pid")
    start = record.get("owner_start")
    if not isinstance(pid, int) or not isinstance(start, str):
        return False
    return proc_identity(pid) == start


def prompt_state(base: str, prompt_id: str | None) -> str:
    """'none', 'queued', 'running', 'terminal' or 'unknown' when the worker cannot answer."""
    if not prompt_id:
        return "none"
    try:
        q = _http(f"{base}/queue")
        hist = _http(f"{base}/history/{prompt_id}")
    except Exception:  # noqa: BLE001
        return "unknown"
    if prompt_id in hist:
        return "terminal"
    ids = [i[1] for i in (q.get("queue_running") or []) + (q.get("queue_pending") or []) if len(i) > 1]
    if prompt_id in ids:
        return "running" if any(prompt_id == i[1] for i in q.get("queue_running") or []) else "queued"
    return "none"


def acquire(base: str, label: str, ttl: float) -> tuple[bool, str]:
    import fcntl
    LEASE.parent.mkdir(parents=True, exist_ok=True)
    lock = open(LEASE.with_suffix(".lock"), "w")
    fcntl.flock(lock, fcntl.LOCK_EX)          # one whole inspect -> replace transaction
    try:
        return _acquire_locked(base, label, ttl)
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


def _acquire_locked(base: str, label: str, ttl: float) -> tuple[bool, str]:
    if LEASE.exists():
        try:
            old = json.loads(LEASE.read_text())
        except ValueError:
            return False, "lease unreadable; reconcile before submitting"
        if lease_alive(old):
            return False, f"live lease held by {old.get('label')!r} pid {old.get('owner_pid')}"
        state = prompt_state(base, old.get("prompt_id"))
        if state in ("queued", "running", "unknown"):
            return False, f"dead owner's prompt is {state}; reconcile before taking the lease"
        LEASE.unlink()          # dead owner, prompt terminal or absent: replace atomically below
    record = {"owner_pid": os.getpid(), "owner_start": proc_identity(os.getpid()),
              "label": label, "started_at": time.time(), "expires_at": time.time() + ttl,
              "prompt_id": None, "evidence": str(LOG / "diagnostics")}
    try:
        fd = os.open(LEASE, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except OSError as exc:
        if exc.errno == errno.EEXIST:
            return False, "lease taken concurrently"
        raise
    with os.fdopen(fd, "w") as fh:
        fh.write(json.dumps(record, indent=1) + "\n")
    return True, json.dumps(record)


def sha256(path: Path, chunk=8 << 20) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def model_hashes(verify: bool) -> list[str]:
    """Persistent cache keyed on size+mtime; only changed files are rehashed."""
    profile = json.loads(PROFILE.read_text())
    cache = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else {"files": {}}
    approved = json.loads(APPROVED.read_text()).get("files", {}) if APPROVED.exists() else {}
    problems, dirty = [], False
    for rel, meta in profile["models"].items():
        if rel.startswith("_"):
            continue
        path = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/models") / rel
        if not path.is_file():
            problems.append(f"missing model {rel}")
            continue
        st = path.stat()
        entry = cache["files"].get(rel) or {}
        stamp = {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
        current = entry.get("sha256") if (entry.get("size") == st.st_size
                                          and entry.get("mtime_ns") == st.st_mtime_ns) else None
        if current is None and verify:
            current = sha256(path)
            cache["files"][rel] = {**stamp, "sha256": current, "hashedAt": time.strftime("%Y-%m-%dT%H:%M:%S")}
            dirty = True
        if current is None:
            problems.append(f"model hash not computed: {rel}")
            continue
        if not approved.get(rel):
            problems.append(f"model not approved: {rel}")
        elif approved[rel] != current:
            problems.append(f"model changed, explicit approval required: {rel}")
        else:
            problems.append(f"model hash not verified: {rel}")
    if dirty:
        MANIFEST.write_text(json.dumps(cache, indent=1) + "\n")
    return problems


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--request", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--timeout", type=float, default=2400.0)
    ap.add_argument("--base", default="http://127.0.0.1:8189")
    ap.add_argument("--verify-models", action="store_true")
    ap.add_argument("--worker-pid", type=int, default=None)
    a = ap.parse_args()

    ok, detail = acquire(a.base, a.label, a.timeout)
    if not ok:
        print(f"REFUS: {detail}")
        return 1
    print(f"lease {detail}")

    spec = json.loads(Path(a.request).read_text())
    graph = copy.deepcopy(spec["graph"])
    nonce = f"rf-{time.time_ns()}"
    for node in ("guard", "release"):
        graph[node]["inputs"]["nonce"] = nonce
    if graph["8"]["inputs"].get("model") is None:
        return fail("node 8 must keep the model for the sigma schedules")
    p13, p14 = graph["13"]["inputs"].get("prompt"), graph["14"]["inputs"].get("prompt")
    if not p13 or p13 != p14:
        return fail("low and high prompts differ or are empty")
    if hashlib.sha256(p13.encode()).hexdigest() != spec.get("promptSha256"):
        return fail("prompt sha256 does not match the request")
    for ref in spec["references"]:
        src = ROOT / ref["source"]
        if not src.is_file() or sha256(src) != ref["sha256"]:
            return fail(f"reference hash mismatch: {ref['source']}")
    env_problems = worker_env_problems(spec.get("workerEnv") or {}, a.worker_pid)
    if env_problems:
        return fail("; ".join(env_problems))
    graph_problems = graph_problems_for(a.request, graph)
    if graph_problems:
        return fail("; ".join(graph_problems))
    model_problems = model_hashes(a.verify_models)
    if model_problems:
        return fail("; ".join(model_problems))

    submission = _http(f"{a.base}/prompt", {"prompt": graph, "client_id": f"h3-{a.label}"})
    prompt_id = submission.get("prompt_id")
    if not prompt_id:
        return fail("prompt not accepted")
    record = json.loads(LEASE.read_text()); record["prompt_id"] = prompt_id
    LEASE.write_text(json.dumps(record, indent=1) + "\n")
    print(f"submitted {prompt_id}")

    log = str(LOG / f"watch-{prompt_id}.jsonl")
    watcher = subprocess.Popen([sys.executable, str(WATCH), "--prompt", prompt_id, "--log", log,
                                "--interval", "8", "--timeout", str(a.timeout)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               stdin=subprocess.DEVNULL, start_new_session=True)
    time.sleep(2)
    if watcher.poll() is not None:
        cancel(a.base, prompt_id)
        state = prompt_state(a.base, prompt_id)
        print(f"watchdog mort; annulation demandée, état {state}, lease conservé")
        return 1
    print(f"watchdog pid {watcher.pid} log {log}")

    started = time.time()
    while time.time() - started < a.timeout:
        time.sleep(10)
        state = prompt_state(a.base, prompt_id)
        if state == "terminal":
            status = ((_http(f"{a.base}/history/{prompt_id}").get(prompt_id) or {}).get("status") or {}).get("status_str")
            print(f"terminal {status}")
            LEASE.unlink(missing_ok=True)
            return 0 if status == "success" else 2
        if watcher.poll() is not None:
            cancel(a.base, prompt_id)
            print(f"watchdog interrompu pendant le run; annulation demandée, état "
                  f"{prompt_state(a.base, prompt_id)}, lease conservé")
            return 1
        if state == "unknown":
            print("état incertain: lease conservé")
            return 3
    cancel(a.base, prompt_id)
    print("timeout: lease conservé jusqu'à vérification")
    return 3


def cancel(base: str, prompt_id: str) -> None:
    state = prompt_state(base, prompt_id)
    if state == "queued":
        _http(f"{base}/queue", {"delete": [prompt_id]})
    elif state == "running":
        _http(f"{base}/interrupt")
    else:
        print("timeout: aucun prompt à interrompre")


def worker_pid() -> int | None:
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            cmd = (entry / "cmdline").read_bytes().decode("utf-8", "replace")
        except OSError:
            continue
        if "main.py" in cmd and "8189" in cmd:
            return int(entry.name)
    return None


def worker_env_problems(expected: dict, pid: int | None = None) -> list[str]:
    """Read the managed worker's own environment; an unreadable value fails closed."""
    pid = pid or worker_pid()
    if not pid:
        return ["managed worker not found"]
    try:
        raw = Path(f"/proc/{pid}/environ").read_bytes()
    except OSError:
        return [f"worker {pid} environment unreadable"]
    env = {}
    for chunk in raw.split(b"\0"):
        if b"=" in chunk:
            key, value = chunk.split(b"=", 1)
            env[key.decode()] = value.decode("utf-8", "replace")
    problems = []
    for key, want in expected.items():
        got = env.get(key)
        if got is None:
            problems.append(f"{key} absent from the worker environment")
        elif got != want:
            problems.append(f"{key}={got!r} expected {want!r}")
    return problems


def graph_problems_for(request_path, graph) -> list[str]:
    """Normalized graph (nonce masked) must equal the approved profile hash."""
    profile = json.loads(PROFILE.read_text())
    normalized = json.loads(json.dumps(graph))
    for node in ("guard", "release"):
        if node in normalized:
            normalized[node]["inputs"]["nonce"] = "<nonce>"
    digest = hashlib.sha256(json.dumps(normalized, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    problems = []
    if digest != profile["graph"].get("normalizedSha256"):
        problems.append("submitted graph differs from the approved profile")
    prompt = graph["13"]["inputs"].get("prompt") or ""
    spec = json.loads(Path(request_path).read_text())
    if hashlib.sha256(prompt.encode()).hexdigest() != spec.get("promptSha256"):
        problems.append("prompt sha256 mismatch")
    return problems


def fail(message: str) -> int:
    print(f"REFUS: {message}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
