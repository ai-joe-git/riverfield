"""Local-only release acknowledgement for Riverfield's managed LLM handoff.

ComfyUI's /free is asynchronous. Never consume its worker flags here.
"""
import hmac
import os
from types import SimpleNamespace

from aiohttp import web
from server import PromptServer
import comfy.model_management as memory
import torch


server = PromptServer.instance
install = not hasattr(server, "_riverfield_handoff")
if install:
    server._riverfield_handoff = SimpleNamespace(
        # ComfyUI Manager can exec a new interpreter in the same owned PID.
        # Preserve the credential in the worker environment for that restart.
        owner_token=os.environ.get("RIVERFIELD_MEMORY_OWNER_TOKEN", ""),
        retiring=False,
        active_submissions=0,
    )
state = server._riverfield_handoff


@web.middleware
async def protect_retiring_worker(request, handler):
    if request.method != "POST" or request.path.rstrip("/") not in ("/prompt", "/api/prompt"):
        return await handler(request)
    if state.retiring:
        raise web.HTTPServiceUnavailable(text="Riverfield is parking this ComfyUI worker")
    state.active_submissions += 1
    try:
        return await handler(request)
    finally:
        state.active_submissions -= 1


async def retire(request):
    token = request.headers.get("X-Riverfield-Worker-Token")
    if token is None:
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
    if request.remote not in ("127.0.0.1", "::1") or not state.owner_token or not hmac.compare_digest(token, state.owner_token):
        raise web.HTTPForbidden()
    queue = PromptServer.instance.prompt_queue
    if state.active_submissions or queue.get_tasks_remaining():
        raise web.HTTPConflict(text="ComfyUI still has active submissions or queued work")
    state.retiring = True
    return web.json_response({"worker_pid": os.getpid()})


async def status(request):
    if request.remote not in ("127.0.0.1", "::1"):
        raise web.HTTPForbidden()
    queue = PromptServer.instance.prompt_queue
    flags = queue.get_flags(reset=False)
    reserved = sum(torch.cuda.memory_reserved(i) for i in range(torch.cuda.device_count())) if torch.cuda.is_available() else 0
    allocated = sum(torch.cuda.memory_allocated(i) for i in range(torch.cuda.device_count())) if torch.cuda.is_available() else 0
    return web.json_response({
        "pending": bool(flags.get("unload_models") or flags.get("free_memory")),
        "loaded_models": len(memory.current_loaded_models),
        "reserved_bytes": reserved,
        "allocated_bytes": allocated,
        "busy": bool(state.active_submissions or queue.get_tasks_remaining()),
        "worker_pid": os.getpid(),
    })


if install:
    if state.owner_token:
        server.app.middlewares.append(protect_retiring_worker)
    server.routes.post("/riverfield-memory/retire")(retire)
    server.routes.get("/riverfield-memory/status")(status)


NODE_CLASS_MAPPINGS = {}
