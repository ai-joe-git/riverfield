"""Attach mode: a ComfyUI already on the fixed port is reused, never spawned or killed.

    /path/to/ComfyUI/.venv/bin/python test/gateway_external_test.py
"""
import asyncio
import os
import socket
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "infra"))


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


COMFY_PORT = free_port()
GATEWAY_PORT = free_port()
PID_FILE = Path(tempfile.mkdtemp()) / "comfy.pid"
os.environ["RIVERFIELD_TOKEN"] = "t0k"
os.environ["COMFYUI_URL"] = f"http://127.0.0.1:{COMFY_PORT}"
os.environ["PROXY_URL"] = f"http://127.0.0.1:{free_port()}"
os.environ["RIVERFIELD_COMFY_EXTERNAL"] = "1"
os.environ["RIVERFIELD_MANAGED_COMFY_DIR"] = str(Path(tempfile.mkdtemp()))
os.environ["RIVERFIELD_MANAGED_COMFY_PID_FILE"] = str(PID_FILE)

from aiohttp import ClientSession, web  # noqa: E402
import gateway  # noqa: E402

STATE = {"busy": False, "pending": 0, "loaded_models": 1, "reserved_bytes": 1024, "allocated_bytes": 512, "worker_pid": 4242}
CALLS = {"free": 0, "retire": 0}


async def fake_comfy_app():
    async def status(_):
        return web.json_response(STATE)

    async def queue(_):
        return web.json_response({"queue_running": [], "queue_pending": []})

    async def free(_):
        CALLS["free"] += 1
        return web.json_response({})

    async def retire(_):
        CALLS["retire"] += 1
        return web.json_response(STATE)

    async def stats(_):
        return web.json_response({})

    app = web.Application()
    app.router.add_get("/riverfield-memory/status", status)
    app.router.add_get("/queue", queue)
    app.router.add_post("/free", free)
    app.router.add_post("/riverfield-memory/retire", retire)
    app.router.add_get("/system_stats", stats)
    return app


async def main():
    comfy = web.AppRunner(await fake_comfy_app())
    await comfy.setup()
    await web.TCPSite(comfy, "127.0.0.1", COMFY_PORT).start()
    gw = web.AppRunner(gateway.make_app())
    await gw.setup()
    await web.TCPSite(gw, "127.0.0.1", GATEWAY_PORT).start()
    headers = {"Authorization": "Bearer t0k"}
    base = f"http://127.0.0.1:{GATEWAY_PORT}"
    try:
        async with ClientSession() as session:
            async with session.post(f"{base}/riverfield/workspace-comfy/wake", headers=headers) as r:
                body = await r.json()
                assert r.status == 200, body
            assert body["external"] is True and body["state"] == "running", body
            assert body["port"] == COMFY_PORT, body
            assert not PID_FILE.exists(), "attached mode must not claim ownership of the worker"

            async with session.post(f"{base}/riverfield/prepare", headers=headers,
                                    json={"app": "h3", "models": "m1"}) as r:
                prepared = await r.json()
                assert r.status == 200, prepared
            assert prepared["freed"] is True, "the first app switch frees an unknown residency"
            first = CALLS["free"]

            async with session.post(f"{base}/riverfield/prepare", headers=headers,
                                    json={"app": "h3", "models": "m1"}) as r:
                again = await r.json()
            assert again["freed"] is False and CALLS["free"] == first, again

            # Parking a manual workspace must not retire an instance Riverfield did not start.
            async with session.post(f"{base}/riverfield/workspace-comfy", headers=headers) as r:
                parked = await r.json()
            assert parked["state"] == "running" and parked["external"] is True, parked
            assert CALLS["retire"] == 0, "attached mode never retires the worker"
        print("gateway external attach ok")
    finally:
        await gw.cleanup()
        await comfy.cleanup()


asyncio.run(main())
