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
import logging
import os
from pathlib import Path
import secrets
import sys
import time
from urllib.parse import urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout, web

COMFYUI_URL = os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188")
# Attach mode: a ComfyUI already listens on the fixed port (started earlier, or by the user).
# Riverfield proxies to it and never spawns, retires or kills a second worker.
COMFY_EXTERNAL = os.environ.get("RIVERFIELD_COMFY_EXTERNAL") == "1"
PROXY_URL = os.environ.get("PROXY_URL", "http://127.0.0.1:8189")
TOKEN = os.environ.get("RIVERFIELD_TOKEN", "")
ALLOW_OPEN = os.environ.get("RIVERFIELD_ALLOW_OPEN") == "1"
IDLE_GPU_BYTES = int(os.environ.get("RIVERFIELD_IDLE_GPU_MB", "256")) * 1024 ** 2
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
        if self.process is None or self.process.returncode is not None:
            return {"managed": True, "state": "parked"}
        if not self.ready:
            return {"managed": True, "state": "starting"}
        return {"managed": True, "state": "running", "comfyui": await self.bridge()}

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
        self.models: str | None = None
        self.app: str | None = None
        self.lock = asyncio.Lock()
        self.frees = 0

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

    async def release(self) -> dict:
        async with self.lock:
            if self.worker and (await self.worker.status())["state"] == "parked":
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
                # ROCm/ComfyUI may retain small, live utility tensors (~80 MiB on gfx1151).
                # Confirm an idle, model-free, bounded and stable allocator rather than requiring impossible zero.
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


async def status(request: web.Request) -> web.Response:
    pantry: Pantry = request.app["pantry"]
    stats = None
    try:
        async with pantry.session.get(f"{COMFYUI_URL}/system_stats") as r:
            stats = await r.json()
    except Exception as e:  # ComfyUI may still be starting
        stats = {"error": str(e)}
    return web.json_response({"app": pantry.app, "models": pantry.models, "frees": pantry.frees, "comfyui": stats})


async def release(request: web.Request) -> web.Response:
    return web.json_response(await request.app["pantry"].release())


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


async def forward(request: web.Request) -> web.StreamResponse:
    pantry = request.app["pantry"]
    if pantry.worker and request.method == "POST" and request.path.rstrip("/") == "/api/v2/jobs":
        async with pantry.lock:
            await pantry.ensure_worker()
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
    app.router.add_get("/riverfield/workspace-comfy", workspace_comfy)
    app.router.add_post("/riverfield/workspace-comfy", workspace_comfy)
    app.router.add_post("/riverfield/workspace-comfy/wake", wake_workspace_comfy)
    app.router.add_get("/riverfield/status", status)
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
