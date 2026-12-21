"""stop.sh owns the GPU: it stops the attached/lingering ComfyUI and its proxy, not a foreign one.

    python3 test/stop_comfy_test.py
"""
from pathlib import Path
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
FAKE_MAIN = """import socket, sys, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(1)
time.sleep(120)
"""


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_listening(port: int, process: subprocess.Popen, timeout: float = 5.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            raise AssertionError("fake ComfyUI exited early")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return
        except OSError:
            time.sleep(0.05)
    raise AssertionError(f"fake ComfyUI did not listen on {port}")


@unittest.skipUnless(sys.platform.startswith("linux") and all(shutil.which(cmd) for cmd in ("ss", "flock", "curl")),
                     "Linux studio launcher tools required")
class StopComfyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        for folder in ("local", "infra"):
            (self.root / folder).mkdir()
        for name in ("stop.sh", "local/service-lifecycle.sh"):
            shutil.copy2(ROOT / name, self.root / name)
        self.log = self.root / "logs"
        self.log.mkdir()
        self.comfy = self.root / "ComfyUI"
        self.comfy.mkdir()
        (self.comfy / "main.py").write_text(FAKE_MAIN)
        (self.root / ".env").write_text(
            f"GATEWAY_PORT={free_port()}\nPORT={free_port()}\nRIVERFIELD_MCP_PORT={free_port()}\n"
            f"RIVERFIELD_CONSOLE_PORT={free_port()}\nRIVERFIELD_CONSOLE_DIR={self.root / 'no-console'}\n"
            "RIVERFIELD_TOKEN=test-key\n")
        self.proc = None

    def tearDown(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        self.tmp.cleanup()

    def start_comfy(self, cwd: Path, port: int) -> subprocess.Popen:
        proc = subprocess.Popen([sys.executable, "main.py", str(port)], cwd=cwd,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        wait_listening(port, proc)
        return proc

    def stop(self) -> str:
        env = {**os.environ, "RIVERFIELD_LOG": str(self.log), "DISPLAY": "", "WAYLAND_DISPLAY": ""}
        result = subprocess.run([self.root / "stop.sh"], cwd=self.root, env=env, timeout=30,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        return result.stdout

    def ports_file(self, comfy_port: int, proxy_port: int, comfy_dir: Path) -> None:
        (self.log / "ports.env").write_text(
            f"COMFY_PORT={comfy_port}\nPROXY_PORT={proxy_port}\nGATEWAY_PORT=8000\nCOMFY_EXTERNAL=1\nCOMFY_DIR={comfy_dir}\n")

    def test_stops_the_comfyui_of_this_installation(self):
        comfy_port, proxy_port = free_port(), free_port()
        self.proc = self.start_comfy(self.comfy, comfy_port)
        self.ports_file(comfy_port, proxy_port, self.comfy)
        output = self.stop()
        deadline = time.time() + 5
        while self.proc.poll() is None and time.time() < deadline:
            time.sleep(0.05)
        self.assertIsNotNone(self.proc.poll(), "the attached ComfyUI must be stopped")
        self.assertIn("ComfyUI et son proxy arrêtés", output)

    def test_leaves_a_comfyui_from_another_installation_running(self):
        other_port, proxy_port = free_port(), free_port()
        other = self.root / "other-comfy"
        other.mkdir()
        (other / "main.py").write_text(FAKE_MAIN)
        self.proc = self.start_comfy(other, other_port)
        self.ports_file(other_port, proxy_port, self.comfy)
        output = self.stop()
        self.assertIsNone(self.proc.poll(), "a foreign ComfyUI must be left running")
        self.assertIn("hors de cette installation", output)


if __name__ == "__main__":
    unittest.main()
