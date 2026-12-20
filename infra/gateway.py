"""The pass: the only door into the backend container.

    client (SDK) ──▶ gateway :8000 ──▶ comfy-api-proxy :8189 ──▶ ComfyUI :8188

- Every request needs `Authorization: Bearer $RIVERFIELD_TOKEN` (the Comfy SDK sends its
  apiKey that way). The header is stripped before forwarding; the proxy has no auth.
- POST /riverfield/prepare {"app", "models"} is the pantry manager: when the requested
  app needs a different set of models than the one that ran last, it asks ComfyUI to
  unload everything (POST /free) so nothing from the previous app stays in VRAM.
- GET /riverfield/status shows the current app and ComfyUI's device stats.
- GET /health is open, for Modal's startup probe.
- The proxy writes absolute links (a job's `urls.self`, `.events`, `.cancel`, an output's
  `url`) from the host *it* sees, http://127.0.0.1:8189; the SDK follows those links
  verbatim, so from outside they went nowhere ("fetch failed", 23 oct). JSON answers are
  rewritten to the address the client reached the gateway on.

Run: python gateway.py  (env: RIVERFIELD_TOKEN, COMFYUI_URL, PROXY_URL, GATEWAY_PORT)
"""
from __future__ import annotations

import asyncio
import hmac
import ipaddress
import json
import logging
import os
from pathlib import Path
import secrets
import sys
import uuid
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit

from aiohttp import ClientConnectorError, ClientError, ClientSession, ClientTimeout, web

COMFYUI_URL = os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188")
# Attach mode: a ComfyUI already listens on the fixed port (started earlier, or by the user).
# Riverfield proxies to it and never spawns, retires or kills a second worker.
COMFY_EXTERNAL = os.environ.get("RIVERFIELD_COMFY_EXTERNAL") == "1"
PROXY_URL = os.environ.get("PROXY_URL", "http://127.0.0.1:8189")
TOKEN = os.environ.get("RIVERFIELD_TOKEN", "")
ALLOW_OPEN = os.environ.get("RIVERFIELD_ALLOW_OPEN") == "1"
# Stable video/attention utility buffers may remain after model unload. Require zero
# registered models and a quiescent queue in addition to a bounded allocator.
IDLE_GPU_BYTES = int(os.environ.get("RIVERFIELD_IDLE_GPU_MB", "3072")) * 1024 ** 2
MIB = 1024 ** 2
MEMORY_FLOOR_MB = int(os.environ.get("RIVERFIELD_RENDER_MEMORY_FLOOR_MB", "24576"))
# The 864x480 DWD render reached 93,225 MiB of GTT on Strix Halo. Reserve that
# measured class of footprint plus at least 8 GiB for the host and other engines.
H3_UMA_FLOOR_MB = int(os.environ.get("RIVERFIELD_H3_UMA_FLOOR_MB", "101417"))
# Build & Test (0.4 MP, 2 steps) measured about 48 GiB of GTT; keep 64 GiB of host RAM free for
# the worker plus the host. Production keeps the 101 GiB class above unless explicitly overridden.
H3_BUILD_FLOOR_MB = int(os.environ.get("RIVERFIELD_H3_BUILD_FLOOR_MB", "65536"))
# Native RiverFlash admission: the independent HIP engine is admitted against the
# configuration-derived estimate the server computes (its own measured 22.24 GiB engine class,
# not the ComfyUI H3 floor above). This reserve class (8 GiB, the same one 101417 = 93225 + 8192
# uses) is the fallback when the estimate components do not carry it.
NATIVE_HOST_RESERVE_MB = 8192

# A diagnostic run holds this lease so the app cannot submit or unload models under it.
# The file is owned by the diagnostic process (one atomic write), the gateway only reads
# it, so a crashed monitor cannot leave the scheduler locked: a dead owner is ignored.
DIAGNOSTIC_LEASE = Path(os.environ.get("RIVERFIELD_LOG", "/tmp/opencode/riverfield")) / "diagnostics/lease.json"
DIAGNOSTIC_LEASE_DEFAULT_TTL = 3600


BLOCKING_LEASE_STATES = {"active", "orphaned", "unverified"}


def read_lease_raw() -> dict | None:
    try:
        body = json.loads(DIAGNOSTIC_LEASE.read_text())
    except (OSError, ValueError):
        return None
    return body if isinstance(body, dict) else None


def lease_owner_alive(lease: dict) -> bool:
    pid = lease.get("owner_pid")
    return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()


def lease_expired(lease: dict) -> bool:
    try:
        expires = float(lease.get("expires_at") or 0)
    except (TypeError, ValueError):
        return False
    return bool(expires) and time.time() > expires


async def queue_holds(session: ClientSession, prompt_id: str) -> bool | None:
    """Is the prompt still running or pending? None when the queue cannot be read."""
    try:
        async with session.get(f"{COMFYUI_URL}/queue", timeout=ClientTimeout(total=3)) as r:
            r.raise_for_status()
            queue = await r.json()
    except ClientConnectorError:
        # nothing is listening: there is no queue and therefore no running job
        return False
    except (ClientError, asyncio.TimeoutError, ValueError):
        return None
    entries = list(queue.get("queue_running") or []) + list(queue.get("queue_pending") or [])
    return any(len(e) > 1 and e[1] == prompt_id for e in entries)


async def diagnostic_gate(session: ClientSession) -> dict | None:
    """The lease that must keep the GPU reserved, with its state.

    A live owner blocks. A dead or expired owner blocks **while its prompt is still
    in the ComfyUI queue**: an orphan has not released the GPU just because its
    monitor died. Only a dead owner with no prompt still queued is ignored.
    """
    lease = read_lease_raw()
    if lease is None:
        return None
    if lease_owner_alive(lease) and not lease_expired(lease):
        return {**lease, "state": "active"}
    prompt = lease.get("prompt_id")
    if not prompt:
        return {**lease, "state": "stale"}
    held = await queue_holds(session, str(prompt))
    if held is None:
        return {**lease, "state": "unverified"}
    return {**lease, "state": "orphaned" if held else "stale"}


def host_memory() -> dict:
    available = None
    try:
        field = next(line for line in Path("/proc/meminfo").read_text().splitlines() if line.startswith("MemAvailable:"))
        available = int(field.split()[1]) // 1024
    except (OSError, StopIteration, ValueError):
        pass
    gtt = []
    for field in Path("/sys/class/drm").glob("card*/device/mem_info_gtt_used"):
        try:
            gtt.append(int(field.read_text()) // MIB)
        except (OSError, ValueError):
            continue
    model_rss = 0
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            name = (process / "comm").read_text().strip().lower()
            if not name.startswith(("flash_serve", "llama-server", "ollama", "ollama_llama")):
                continue
            rss = next(line for line in (process / "status").read_text().splitlines() if line.startswith("VmRSS:"))
            model_rss += int(rss.split()[1]) // 1024
        except (OSError, StopIteration, ValueError):
            continue
    return {"ram_available_mb": available, "gtt_used_mb": sum(gtt) if gtt else None,
            "model_server_rss_mb": model_rss}
HOP_HEADERS = {"host", "authorization", "content-length", "transfer-encoding", "connection", "keep-alive"}

log = logging.getLogger("gateway")


class ComfyWorker:
    """Own only the worker spawned by the local Riverfield launcher."""

    def __init__(self, session: ClientSession, directory: str, pid_file: str, external: bool = False):
        self.session = session
        self.directory = directory
        self.pid_file = Path(pid_file)
        endpoint = urlsplit(COMFYUI_URL)
        if endpoint.scheme != "http" or endpoint.hostname != "127.0.0.1" or not endpoint.port:
            raise ValueError("The managed ComfyUI worker requires a literal loopback HTTP port")
        self.port = endpoint.port
        self.external = external
        self.process = None
        self.ready = False
        self.token = ""
        self.last_exit = None
        self.watcher = None

    async def watch_exit(self, process) -> None:
        code = await process.wait()
        if self.process is process:
            self.ready = False
            self.last_exit = {"pid": process.pid, "code": code, "at": datetime.now(timezone.utc).isoformat()}
            self.pid_file.unlink(missing_ok=True)
            log.warning("ComfyUI worker %s exited unexpectedly (%s); the gateway remains available", process.pid, code)

    async def bridge(self) -> dict:
        if self.external:
            async with self.session.get(f"{COMFYUI_URL}/riverfield-memory/status", timeout=ClientTimeout(total=4)) as response:
                response.raise_for_status()
                return await response.json()
        process = self.process
        if not process or process.returncode is not None:
            raise web.HTTPConflict(text="Riverfield's ComfyUI worker is not running")
        async with self.session.get(f"{COMFYUI_URL}/riverfield-memory/status", timeout=ClientTimeout(total=4)) as response:
            response.raise_for_status()
            state = await response.json()
        if self.process is not process or state.get("worker_pid") != process.pid:
            raise web.HTTPConflict(text="ComfyUI did not identify the worker owned by Riverfield")
        return state

    async def status(self) -> dict:
        if self.external:
            if not self.ready:
                return {"managed": False, "external": True, "state": "parked"}
            return {"managed": False, "external": True, "state": "running", "comfyui": await self.bridge()}
        if self.process is None:
            return {"managed": True, "state": "parked", **({"last_worker_exit": self.last_exit} if self.last_exit else {})}
        if self.process.returncode is not None:
            return {"managed": True, "state": "crashed", "last_worker_exit": self.last_exit}
        if not self.ready:
            return {"managed": True, "state": "starting", "last_worker_exit": self.last_exit}
        return {"managed": True, "state": "running", "last_worker_exit": self.last_exit, "comfyui": await self.bridge()}

    async def start(self) -> bool:
        if self.external:
            # Never spawn a second worker: verify the instance already on the fixed port.
            if not self.ready:
                try:
                    await self.bridge()
                except (ClientError, asyncio.TimeoutError, web.HTTPException) as error:
                    raise web.HTTPServiceUnavailable(
                        text=f"The ComfyUI on port {self.port} is not reachable: {error}")
                self.ready = True
                log.info("attached to the ComfyUI already listening on :%s", self.port)
            return False
        if self.process and self.process.returncode is None:
            if self.ready:
                return False
            raise web.HTTPConflict(text="Riverfield is still retiring its previous ComfyUI worker")
        self.ready = False
        self.token = secrets.token_urlsafe(32)
        self.process = await asyncio.create_subprocess_exec(
            sys.executable, "main.py", "--listen", "127.0.0.1", "--port", str(self.port),
            "--disable-auto-launch", "--dont-upcast-attention", "--cache-none",
            "--disable-dynamic-vram", "--disable-pinned-memory",
            cwd=self.directory, env={**os.environ, "RIVERFIELD_MEMORY_OWNER_TOKEN": self.token},
        )
        self.watcher = asyncio.create_task(self.watch_exit(self.process))
        try:
            self.pid_file.write_text(str(self.process.pid))
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline and self.process.returncode is None:
                try:
                    await self.bridge()
                    self.ready = True
                    log.info("ComfyUI worker %s ready", self.process.pid)
                    return True
                except (ClientError, asyncio.TimeoutError):
                    await asyncio.sleep(0.5)
            raise web.HTTPServiceUnavailable(text="Riverfield's ComfyUI worker did not become ready")
        except BaseException:
            await self.stop()
            raise

    async def park(self) -> dict:
        if self.external:
            # Riverfield did not start this instance; it must never retire it.
            return await self.status()
        if self.process and self.process.returncode is None and self.ready:
            async with self.session.post(f"{COMFYUI_URL}/riverfield-memory/retire",
                                         headers={"X-Riverfield-Worker-Token": self.token},
                                         timeout=ClientTimeout(total=5)) as response:
                if response.status == 409:
                    raise web.HTTPConflict(text="ComfyUI has an active submission or queued work")
                if response.status != 200:
                    log.warning("ComfyUI worker %s rejected retirement (HTTP %s)", self.process.pid, response.status)
                    raise web.HTTPBadGateway(text=f"ComfyUI retirement returned HTTP {response.status}")
                state = await response.json()
                if state.get("worker_pid") != self.process.pid:
                    log.warning("ComfyUI retirement acknowledgement did not match worker %s", self.process.pid)
                    raise web.HTTPConflict(text="ComfyUI could not confirm the owned worker's identity")
        await self.stop()
        return await self.status()

    async def stop(self) -> None:
        self.ready = False
        if self.external:
            # Leave the attached instance running: it does not belong to this gateway.
            return
        process = self.process
        self.process = None   # An intentional retirement must never be recorded as a crash.
        if process and process.returncode is None:
            try:
                process.terminate()
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(process.wait(), timeout=12)
            except asyncio.TimeoutError:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                await asyncio.wait_for(process.wait(), timeout=5)
            log.info("ComfyUI worker %s exited", process.pid)
        self.process = None
        self.pid_file.unlink(missing_ok=True)


class Pantry:
    """Remembers which models are on the GPU and clears it when an app needs others."""

    def __init__(self, session: ClientSession, worker: ComfyWorker | None = None):
        self.session = session
        self.worker = worker
        self.text_owner = None
        self.models: str | None = None
        self.app: str | None = None
        self.lock = asyncio.Lock()
        self.frees = 0

    def text_reserved(self) -> bool:
        if self.text_owner is None:
            return False
        _, pid = self.text_owner
        if not Path(f"/proc/{pid}").is_dir():
            self.text_owner = None
        return self.text_owner is not None

    async def ensure_worker(self) -> None:
        if not self.worker:
            return
        if await self.worker.start():
            self.models, self.app = None, None
        if self.worker.external and self.models is None:
            # The attached instance already loaded something we did not choose: the first app
            # switch must free the GPU once, after the queue drains.
            self.models = "unknown"

    async def wake_workspace(self) -> dict:
        if not self.worker:
            raise web.HTTPConflict(text="Riverfield does not own this ComfyUI worker")
        async with self.lock:
            await self.ensure_worker()
            return {**await self.worker.status(), "port": self.worker.port}

    async def workspace(self, park: bool) -> dict:
        if not self.worker:
            return {"managed": False}
        if not park:
            return await self.worker.status()
        async with self.lock:
            state = await self.worker.park()
            self.models, self.app = None, None
            return state

    async def prepare(self, app: str, models: str) -> dict:
        lease = await diagnostic_gate(self.session)
        if lease is not None and lease.get("state") in BLOCKING_LEASE_STATES:
            raise web.HTTPConflict(text=f"DIAGNOSTIC_LEASE: diagnostic {lease['state']} "
                                        f"(pid {lease.get('owner_pid')}, prompt {lease.get('prompt_id')})")
        async with self.lock:
            await self.ensure_worker()
            # ComfyUI serializes prompts, but /free must not race a running or pending prompt.
            # This also protects clients which submit outside RiverField's web queue.
            while True:
                async with self.session.get(f"{COMFYUI_URL}/queue") as r:
                    r.raise_for_status()
                    queue = await r.json()
                if "queue_running" not in queue or "queue_pending" not in queue:
                    raise RuntimeError("ComfyUI queue state is unavailable; refusing to change models")
                if not queue["queue_running"] and not queue["queue_pending"]:
                    break
                await asyncio.sleep(0.25)
            freed = False
            previous = self.app
            if self.models is not None and models != self.models:
                async with self.session.post(f"{COMFYUI_URL}/free", json={"unload_models": True, "free_memory": True}) as r:
                    r.raise_for_status()
                freed = True
                self.frees += 1
            self.models, self.app = models, app
            return {"freed": freed, "previous": previous, "current": app}

    async def release(self, text_owner: tuple[str, int] | None = None) -> dict:
        async with self.lock:
            if text_owner and self.text_reserved() and self.text_owner != text_owner:
                raise web.HTTPConflict(text="A Studio already owns the text phase")
            result = await self.unload()
            if text_owner:
                self.text_owner = text_owner
                log.info("text phase owned by %s (pid %s)", text_owner[0][:8], text_owner[1])
            return result

    async def unload(self) -> dict:
        if self.worker and (await self.worker.status())["state"] in {"parked", "crashed"}:
            self.models, self.app = None, None
            return {"released": True, "retained_gpu_bytes": 0, "parked": True}
        # Require the bridge: /free alone acknowledges a request, not released memory.
        async with self.session.get(f"{COMFYUI_URL}/riverfield-memory/status", timeout=ClientTimeout(total=5)) as r:
            if r.status != 200:
                raise web.HTTPConflict(text="Install Riverfield's memory bridge and restart ComfyUI")
            state = await r.json()
        if state["busy"]:
            raise web.HTTPConflict(text="ComfyUI still has running or queued work")
        async with self.session.post(f"{COMFYUI_URL}/free", json={"unload_models": True, "free_memory": True}, timeout=ClientTimeout(total=5)) as r:
            r.raise_for_status()
        deadline, stable, previous = time.monotonic() + 45, 0, None
        while time.monotonic() < deadline:
            await asyncio.sleep(0.5)
            async with self.session.get(f"{COMFYUI_URL}/riverfield-memory/status", timeout=ClientTimeout(total=5)) as r:
                r.raise_for_status()
                state = await r.json()
            if state["busy"]:
                raise web.HTTPConflict(text="Another client submitted ComfyUI work during release")
            # ROCm/ComfyUI can retain live utility buffers after a long Director render.
            # Confirm a model-free, bounded and stable allocator alongside an idle queue.
            signature = (state["reserved_bytes"], state["allocated_bytes"])
            idle = not state["pending"] and state["loaded_models"] == 0 and state["reserved_bytes"] <= IDLE_GPU_BYTES
            stable = (stable + 1 if signature == previous else 1) if idle else 0
            previous = signature if idle else None
            if stable >= 4:
                self.models, self.app = None, None
                self.frees += 1
                return {"released": True, "retained_gpu_bytes": state["reserved_bytes"], "comfyui": state}
        raise web.HTTPConflict(text="ComfyUI did not confirm released models and a stable bounded GPU allocator; refusing LLM reload")


def authorized(request: web.Request) -> bool:
    if ALLOW_OPEN:
        return True
    header = request.headers.get("Authorization", "")
    return bool(TOKEN) and hmac.compare_digest(header, f"Bearer {TOKEN}")


@web.middleware
async def auth_mw(request: web.Request, handler):
    if request.path == "/health" or authorized(request):
        return await handler(request)
    return web.json_response({"error": "missing or wrong token"}, status=401)


async def health(_: web.Request) -> web.Response:
    return web.json_response({"ok": True})


async def prepare(request: web.Request) -> web.Response:
    body = await request.json()
    if not isinstance(body.get("models"), str) or not isinstance(body.get("app"), str):
        return web.json_response({"error": "expected {app, models}"}, status=400)
    result = await request.app["pantry"].prepare(body["app"], body["models"])
    log.info("prepare %s → %s", body["app"], result)
    return web.json_response(result)


async def worker_readback(pantry: Pantry) -> tuple[dict, dict]:
    worker = {}
    stats = {}
    try:
        if pantry.worker:
            worker = await pantry.worker.status()
        if worker.get("state") not in {"parked", "crashed", "starting"}:
            async with pantry.session.get(f"{COMFYUI_URL}/system_stats", timeout=ClientTimeout(total=3)) as response:
                response.raise_for_status()
                stats = await response.json()
    except (ClientError, asyncio.TimeoutError, web.HTTPException, ValueError) as error:
        stats = {"error": str(error)}
    return worker, stats


async def status(request: web.Request) -> web.Response:
    pantry: Pantry = request.app["pantry"]
    worker, stats = await worker_readback(pantry)
    return web.json_response({"app": pantry.app, "models": pantry.models, "frees": pantry.frees, "comfyui": stats,
                              **host_memory(), "worker_state": worker.get("state"), "last_worker_exit": worker.get("last_worker_exit"),
                              "inference_active": worker.get("comfyui", {}).get("busy") if worker.get("state") == "running"
                              else False if worker.get("state") in {"parked", "crashed"} else None,
                              "models_released": worker.get("state") in {"parked", "crashed"} or
                              (worker.get("comfyui", {}).get("loaded_models") == 0 and
                               worker.get("comfyui", {}).get("reserved_bytes", IDLE_GPU_BYTES + 1) <= IDLE_GPU_BYTES)})


async def check_admission(pantry: Pantry, app: str, profile: str | None = None,
                          native: dict | None = None) -> web.Response | None:
    worker, stats = await worker_readback(pantry)
    if worker.get("state") == "crashed":
        return web.json_response({"code": "WORKER_CRASHED", "error": "ComfyUI exited. Restart it before resuming the Studio."}, status=409)
    memory = host_memory()
    ram = memory["ram_available_mb"]
    devices = stats.get("devices") or []
    free = devices[0].get("vram_free") if devices else None
    usable = free // MIB if isinstance(free, int) else None
    # UMA is identified by AMD's GTT accounting. CPU/remote workers keep the basic floor.
    h3_video = "h3" in app.lower() and not app.lower().startswith(("h3-image", "p-h3-image"))
    model_rss = memory["model_server_rss_mb"]
    if native is not None:
        # Native RiverFlash HIP admission: the independent engine is measured against its own
        # configuration-derived estimate (server-computed from the actual execution config and
        # anchored to the engine's measured 22.24 GiB class) — never the legacy ComfyUI H3
        # floor. On AMD UMA the device draws from host RAM (GTT): MemAvailable already excludes
        # the engine's class of allocation, so RAM is counted exactly once — a separate
        # vram_free floor would double-count the same physical pool (the 512 MiB dedicated
        # pool on Strix Halo would block every native render forever). Discrete-GPU hosts keep
        # a device gate for the engine's allocations plus the basic host floor. External model
        # server protection and the operational gates (lease/queue/crash) are preserved.
        required = native["required_mb"]
        reserve = native.get("host_reserve_mb", NATIVE_HOST_RESERVE_MB)
        components = native.get("components") or {}
        uma = memory["gtt_used_mb"] is not None
        if uma:
            blocked = ram is None or ram < required or (h3_video and model_rss >= 2048)
        else:
            blocked = (ram is None or ram < MEMORY_FLOOR_MB
                       or usable is None or usable < max(MEMORY_FLOOR_MB, required - reserve)
                       or (h3_video and model_rss >= 2048))
        detail = (f"native RiverFlash {app}: required={required} MiB "
                  f"(components: {json.dumps(components, sort_keys=True)}); "
                  f"available RAM={ram}, device={usable}, GTT used={memory['gtt_used_mb']}, "
                  f"other model servers RSS={model_rss} MiB")
        if blocked:
            log.warning("native admission refused: %s", detail)
            return web.json_response({"code": "MEMORY_PRESSURE", **memory, "vram_free_mb": usable,
                                      "required_ram_mb": required if uma else MEMORY_FLOOR_MB,
                                      "native_required_mb": required, "native_components": components,
                                      "error": f"MEMORY_PRESSURE: {detail}."}, status=409)
        log.info("native admission granted: %s", detail)
        return None
    floor = (H3_BUILD_FLOOR_MB if profile == "build" else H3_UMA_FLOOR_MB) \
        if h3_video and memory["gtt_used_mb"] is not None else MEMORY_FLOOR_MB
    if ram is None or ram < floor or usable is None or usable < MEMORY_FLOOR_MB or (h3_video and model_rss >= 2048):
        return web.json_response({"code": "MEMORY_PRESSURE", **memory, "vram_free_mb": usable,
                                  "required_ram_mb": floor, "required_vram_mb": MEMORY_FLOOR_MB,
                                  "error": f"MEMORY_PRESSURE: render needs {floor} MiB RAM and {MEMORY_FLOOR_MB} MiB device headroom; available RAM={ram}, device={usable}, other model servers RSS={model_rss} MiB."}, status=409)
    return None


async def diagnostic_status(request: web.Request) -> web.Response:
    """The diagnostic lease the scheduler is honouring, its state, and where it lives."""
    lease = await diagnostic_gate(request.app["pantry"].session)
    blocking = lease is not None and lease.get("state") in BLOCKING_LEASE_STATES
    return web.json_response({"lease": lease, "active": blocking, "state": (lease or {}).get("state"),
                              "file": str(DIAGNOSTIC_LEASE)})


async def admission(request: web.Request) -> web.Response:
    pantry = request.app["pantry"]
    lease = await diagnostic_gate(pantry.session)
    if lease is not None and lease.get("state") in BLOCKING_LEASE_STATES:
        code = "DIAGNOSTIC_ORPHAN" if lease["state"] == "orphaned" else (
            "DIAGNOSTIC_ORPHAN_UNVERIFIED" if lease["state"] == "unverified" else "DIAGNOSTIC_LEASE")
        log.warning("admission refused: %s held by pid %s (%s)", lease["state"], lease.get("owner_pid"), lease.get("label"))
        hint = ""
        if lease["state"] != "active":
            hint = " Run local/diagnostic-lease.py reconcile."
        return web.json_response({"code": code, "state": lease["state"], "promptId": lease.get("prompt_id"),
                                  "error": f"{code}: diagnostic {lease['state']} (pid {lease.get('owner_pid')}, prompt {lease.get('prompt_id')}).{hint}"},
                                 status=409)
    async with pantry.lock:
        if pantry.text_reserved():
            log.warning("admission refused: text phase owned by %s (pid %s)", (pantry.text_owner or ("", 0))[0][:8], (pantry.text_owner or ("", 0))[1])
            return web.json_response({"code": "MEMORY_PRESSURE", "error": "MEMORY_PRESSURE: a Studio owns the text phase."}, status=409)
        if pantry.worker and (await pantry.worker.status())["state"] == "parked":
            await pantry.ensure_worker()
        native = None
        if request.query.get("native") == "1":
            # A native RiverFlash admission must carry its configuration-derived estimate —
            # malformed parameters are rejected, never silently downgraded to the legacy policy.
            try:
                required = int(request.query["native_required_mb"])
                components = json.loads(request.query.get("native_components") or "{}")
                if required <= 0 or not isinstance(components, dict):
                    raise ValueError()
                native = {"required_mb": required, "components": components,
                          "host_reserve_mb": int(components.get("host_reserve_mb", NATIVE_HOST_RESERVE_MB))}
            except (KeyError, TypeError, ValueError):
                return web.json_response({"code": "RENDER_ADMISSION_UNAVAILABLE",
                                          "error": "RENDER_ADMISSION_UNAVAILABLE: malformed native RiverFlash admission parameters."}, status=400)
        blocked = await check_admission(pantry, request.query.get("app", ""), request.query.get("profile"), native)
        return blocked if blocked is not None else web.json_response({"admitted": True})


async def release(request: web.Request) -> web.Response:
    body = await request.json() if request.can_read_body else {}
    owner = body.get("text_lease") if isinstance(body, dict) else None
    if owner is not None:
        try:
            owner = (str(uuid.UUID(owner)), int(body["owner_pid"]))
            if request.remote not in ("127.0.0.1", "::1") or owner[1] <= 1 or not Path(f"/proc/{owner[1]}").is_dir():
                raise ValueError()
        except (ValueError, TypeError, KeyError, AttributeError):
            raise web.HTTPBadRequest(text="Invalid local Studio text lease")
    return web.json_response(await request.app["pantry"].release(owner))


async def free_text_phase(request: web.Request) -> web.Response:
    if request.remote not in ("127.0.0.1", "::1"):
        raise web.HTTPForbidden()
    body = await request.json()
    pantry = request.app["pantry"]
    async with pantry.lock:
        if pantry.text_reserved() and pantry.text_owner[0] == body.get("text_lease"):
            pantry.text_owner = None
    return web.json_response({"released": True})


async def workspace_comfy(request: web.Request) -> web.Response:
    if request.remote not in ("127.0.0.1", "::1") or request.headers.get("Origin"):
        raise web.HTTPForbidden()
    return web.json_response(await request.app["pantry"].workspace(request.method == "POST"))


async def wake_workspace_comfy(request: web.Request) -> web.Response:
    if request.remote not in ("127.0.0.1", "::1") or request.headers.get("Origin"):
        raise web.HTTPForbidden()
    return web.json_response(await request.app["pantry"].wake_workspace())


LOCAL_HOSTS = ("127.0.0.1", "localhost", "0.0.0.0", "[::1]")


def is_private(name: str) -> bool:
    """A private (RFC 1918) or loopback IP address. 172.16.0.0/12 is 172.16 to 172.31 only: the old prefix
    test "172.2" also took public addresses such as 172.217.x (Google) for private ones."""
    try:
        ip = ipaddress.ip_address(name.strip("[]"))
    except ValueError:
        return False
    return ip.is_private or ip.is_loopback


def external_base(request: web.Request) -> str:
    """Where the client reached us. Modal terminates TLS and talks plain http to the container
    without an X-Forwarded-Proto header (first deploy, 23 oct: links came out as http://…modal.run,
    the SDK saw another origin and sent no token, 401), so a public host is https unless a proxy
    says otherwise; only a local or private address keeps the scheme it was reached on."""
    forwarded = request.headers.get("X-Forwarded-Proto", "").split(",")[0].strip()
    host = request.host
    name = host.rsplit(":", 1)[0] if not host.startswith("[") else host.split("]")[0] + "]"
    private = name in LOCAL_HOSTS or is_private(name)
    scheme = forwarded or (request.scheme if private else "https")
    return f"{scheme}://{host}"


def relink(body: bytes, request: web.Request) -> bytes:
    """The proxy's own address in a JSON answer becomes the gateway's external one."""
    return body.replace(PROXY_URL.encode(), external_base(request).encode())


async def comfy_object_info(request: web.Request) -> web.StreamResponse:
    """Proxy ComfyUI's native node metadata (`/object_info[/class]`) to the worker itself.

    The comfy-api-proxy only implements ComfyUI's API-v2 surface and answers 404 for object_info.
    The H3 optimized runtime preflight asks the gateway for each node class, so this read-only
    route must reach COMFYUI_URL directly. It never starts, wakes or mutates the worker.
    """
    tail = request.match_info.get("tail", "")
    path = f"/object_info/{tail}" if tail else "/object_info"
    try:
        async with request.app["session"].get(f"{COMFYUI_URL}{path}", timeout=ClientTimeout(total=20)) as upstream:
            body = await upstream.read()
            return web.Response(status=upstream.status, body=body,
                                content_type=upstream.content_type or "application/json")
    except (ClientConnectorError, ClientError, asyncio.TimeoutError) as error:
        return web.json_response({"error": f"ComfyUI object_info unavailable: {error}"}, status=503)


async def forward(request: web.Request) -> web.StreamResponse:
    pantry = request.app["pantry"]
    if pantry.worker and request.method == "POST" and request.path.rstrip("/") == "/api/v2/jobs":
        async with pantry.lock:
            if pantry.text_reserved():
                return web.json_response({"code": "STUDIO_TEXT_ACTIVE", "error": "A Studio is answering a text task; render models must stay unloaded."}, status=409)
            if (await pantry.worker.status())["state"] == "crashed":
                return web.json_response({"code": "WORKER_CRASHED", "error": "ComfyUI must be restarted before resuming."}, status=409)
            await pantry.ensure_worker()
            if pantry.app and "h3" in pantry.app.lower():
                blocked = await check_admission(pantry, pantry.app)
                if blocked is not None:
                    return blocked
            return await forward_request(request)
    return await forward_request(request)


async def forward_request(request: web.Request) -> web.StreamResponse:
    session: ClientSession = request.app["session"]
    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_HEADERS}

    async def body():
        async for chunk in request.content.iter_chunked(1 << 16):
            yield chunk

    data = body() if request.can_read_body else None
    async with session.request(request.method, f"{PROXY_URL}{request.rel_url}", headers=headers, data=data,
                               allow_redirects=False) as upstream:
        passthrough = {k: v for k, v in upstream.headers.items() if k.lower() not in HOP_HEADERS | {"content-encoding"}}
        if upstream.content_type == "application/json":   # job and asset answers carry links: fix them up whole
            raw = relink(await upstream.read(), request)
            passthrough.pop("Content-Length", None)
            return web.Response(status=upstream.status, body=raw, headers=passthrough)
        resp = web.StreamResponse(status=upstream.status)
        for k, v in passthrough.items():
            resp.headers[k] = v
        await resp.prepare(request)
        async for chunk in upstream.content.iter_any():   # streams SSE events and big files as they come
            await resp.write(chunk)
        await resp.write_eof()
        return resp


async def on_startup(app: web.Application) -> None:
    app["session"] = ClientSession(timeout=ClientTimeout(total=None, sock_connect=30), auto_decompress=False)
    directory = os.environ.get("RIVERFIELD_MANAGED_COMFY_DIR")
    pid_file = os.environ.get("RIVERFIELD_MANAGED_COMFY_PID_FILE")
    worker = ComfyWorker(app["session"], directory, pid_file, external=COMFY_EXTERNAL) if directory and pid_file else None
    app["pantry"] = Pantry(app["session"], worker)


async def on_cleanup(app: web.Application) -> None:
    try:
        if app["pantry"].worker:
            await app["pantry"].worker.stop()
    finally:
        await app["session"].close()


def make_app() -> web.Application:
    if not TOKEN and not ALLOW_OPEN:
        raise SystemExit("RIVERFIELD_TOKEN is not set; refusing to start an open gateway")
    app = web.Application(middlewares=[auth_mw], client_max_size=1024 ** 3)
    app.router.add_get("/health", health)
    app.router.add_post("/riverfield/prepare", prepare)
    app.router.add_post("/riverfield/release", release)
    app.router.add_post("/riverfield/text-complete", free_text_phase)
    app.router.add_get("/riverfield/admission", admission)
    app.router.add_get("/riverfield/workspace-comfy", workspace_comfy)
    app.router.add_post("/riverfield/workspace-comfy", workspace_comfy)
    app.router.add_post("/riverfield/workspace-comfy/wake", wake_workspace_comfy)
    app.router.add_get("/riverfield/status", status)
    app.router.add_get("/riverfield/diagnostic", diagnostic_status)
    # Native ComfyUI metadata used by the submit-time preflight. The proxy does not implement it.
    app.router.add_get("/object_info", comfy_object_info)
    app.router.add_get("/object_info/{tail:.*}", comfy_object_info)
    app.router.add_route("*", "/{tail:.*}", forward)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


async def wait_for(url: str, timeout_s: float = 600) -> None:
    """Block until url answers 200, so Modal only routes traffic once ComfyUI is up."""
    deadline = time.time() + timeout_s
    async with ClientSession() as s:
        while time.time() < deadline:
            try:
                async with s.get(url) as r:
                    if r.status == 200:
                        return
            except Exception:
                pass
            await asyncio.sleep(1)
    raise TimeoutError(f"{url} did not come up in {timeout_s:.0f}s")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    web.run_app(make_app(), host="0.0.0.0", port=int(os.environ.get("GATEWAY_PORT", "8000")))
