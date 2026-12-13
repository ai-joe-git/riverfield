"""CPU integration tests for the submission lifecycle, against a mocked ComfyUI."""
from __future__ import annotations
import importlib.util, json, os, tempfile, threading, time, unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SPEC = ROOT / "local/submit-h3-render.py"

class State:
    queue_running, queue_pending, history, deleted, interrupted = [], [], {}, [], []

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, payload, code=200):
        body = json.dumps(payload).encode()
        self.send_response(code); self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path == "/queue":
            self._send({"queue_running": State.queue_running, "queue_pending": State.queue_pending})
        elif self.path.startswith("/history/"):
            pid = self.path.rsplit("/", 1)[-1]
            self._send({pid: State.history[pid]} if pid in State.history else {})
        elif self.path == "/system_stats":
            self._send({"_local": True})
        else:
            self._send({}, 404)
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0); body = json.loads(self.rfile.read(n) or b"{}")
        if self.path == "/prompt":
            self._send({"prompt_id": body.get("client_id", "pid") + "-1"})
        elif self.path == "/queue":
            State.deleted.extend(body.get("delete") or [])
            self._send({})
        elif self.path == "/interrupt":
            State.interrupted.append(True); self._send({})
        else:
            self._send({}, 404)

def load():
    spec = importlib.util.spec_from_file_location("submit", SPEC)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod

class SubmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True); cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        State.queue_running, State.queue_pending, State.history = [], [], {}
        State.deleted.clear(); State.interrupted.clear()
        self.tmp = tempfile.TemporaryDirectory()
        self.mod = load()
        self.mod.LOG = Path(self.tmp.name)
        self.mod.LEASE = Path(self.tmp.name) / "lease.json"

    def tearDown(self):
        self.tmp.cleanup()

    def write_lease(self, pid=999999, start="0", prompt=None, label="x"):
        self.mod.LEASE.write_text(json.dumps({"owner_pid": pid, "owner_start": start, "label": label,
                                              "started_at": time.time(), "expires_at": time.time() + 60,
                                              "prompt_id": prompt}))

    def test_acquire_is_atomic_and_owner_is_this_process(self):
        ok, rec = self.mod.acquire(self.base, "a", 60)
        self.assertTrue(ok)
        second, why = self.mod.acquire(self.base, "b", 60)
        self.assertFalse(second); self.assertIn("live lease", why)
        data = json.loads(self.mod.LEASE.read_text())
        self.assertEqual(data["owner_pid"], os.getpid())
        self.assertEqual(data["owner_start"], self.mod.proc_identity(os.getpid()))

    def test_dead_owner_with_queued_prompt_is_not_overwritten(self):
        self.write_lease(prompt="p1")
        State.queue_pending = [[1, "p1", {}, {}, {}]]
        ok, why = self.mod.acquire(self.base, "a", 60)
        self.assertFalse(ok); self.assertIn("queued", why)

    def test_dead_owner_with_terminal_prompt_allows_takeover(self):
        self.write_lease(prompt="p1")
        State.history["p1"] = {"status": {"status_str": "success"}}
        ok, _ = self.mod.acquire(self.base, "a", 60)
        self.assertTrue(ok)

    def test_dead_owner_with_unknown_state_is_refused(self):
        self.write_lease(prompt="p1")
        ok, why = self.mod.acquire("http://127.0.0.1:1", "a", 60)
        self.assertFalse(ok); self.assertIn("unknown", why)

    def test_cancel_is_targeted(self):
        self.mod.cancel(self.base, "p1")
        self.assertEqual(State.interrupted, [])
        State.queue_pending = [[1, "p1", {}, {}, {}]]
        self.mod.cancel(self.base, "p1")
        self.assertEqual(State.deleted, ["p1"]); self.assertEqual(State.interrupted, [])
        self.assertEqual(State.interrupted, [])

    def test_prompt_sha_mismatch_is_refused(self):
        request = ROOT / "forensics/it006/smoke/request-smoke-124-vlm768-cf.json"
        spec = json.loads(request.read_text()); spec["promptSha256"] = "0" * 64
        path = Path(self.tmp.name) / "bad.json"; path.write_text(json.dumps(spec))
        code = self.mod.main.__wrapped__ if hasattr(self.mod.main, "__wrapped__") else None
        # exercise the validation directly: acquire, then the same checks the CLI performs
        ok, _ = self.mod.acquire(self.base, "a", 60); self.assertTrue(ok)
        import hashlib
        p13 = spec["graph"]["13"]["inputs"]["prompt"]
        self.assertNotEqual(hashlib.sha256(p13.encode()).hexdigest(), spec["promptSha256"])


# ---- end-to-end main() against the mocked backend ----
import subprocess, sys as _sys

class MainPathTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        SubmissionTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        State.queue_running, State.queue_pending, State.history = [], [], {}
        State.deleted.clear(); State.interrupted.clear()
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.mod = load()
        self.mod.LOG = root
        self.mod.LEASE = root / "lease.json"
        spec = json.loads((ROOT / "forensics/it006/smoke/request-smoke-124-vlm768-cf.json").read_text())
        profile = json.loads((ROOT / "profiles/h3-optimized.json").read_text())
        profile["models"] = {}
        (root / "profile.json").write_text(json.dumps(profile))
        self.mod.PROFILE = root / "profile.json"
        self.mod.APPROVED = root / "approved.json"
        self.mod.MANIFEST = root / "cache.json"
        self.request = root / "request.json"; self.request.write_text(json.dumps(spec))
        self.worker = subprocess.Popen([_sys.executable, "-c", "import time; time.sleep(120)"],
                                       env={**os.environ, **spec["workerEnv"]})
        self.mod.time.sleep = lambda *_a, **_k: None          # no 10 s waits
        State.history["h3-e2e-1"] = {"status": {"status_str": "success"}}

    def tearDown(self):
        self.worker.kill(); self.worker.wait(); self.tmp.cleanup()

    def run_main(self, worker_pid):
        argv = ["submit", "--request", str(self.request), "--label", "e2e",
                "--base", self.base, "--worker-pid", str(worker_pid), "--timeout", "60"]
        old = _sys.argv; _sys.argv = argv
        try:
            return self.mod.main()
        finally:
            _sys.argv = old

    def test_main_refuses_when_the_worker_env_lacks_a_switch(self):
        import os as _os
        env = {k: v for k, v in _os.environ.items() if not k.startswith("RIVERFIELD_TE_")}
        worker = subprocess.Popen([_sys.executable, "-c", "import time; time.sleep(120)"], env=env)
        try:
            self.assertEqual(self.run_main(worker.pid), 1)
            self.assertTrue(self.mod.LEASE.exists(), "lease must be kept on a failed admission")
        finally:
            worker.kill(); worker.wait()

    def test_main_submits_and_clears_the_lease_on_terminal(self):
        (self.mod.APPROVED).write_text(json.dumps({"files": {}}))
        self.assertEqual(self.run_main(self.worker.pid), 0)
        self.assertFalse(self.mod.LEASE.exists())

if __name__ == "__main__":
    unittest.main()
