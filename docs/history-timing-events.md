# Where node timing events actually come from

Audit date: 2026-12-12. The point is to know which timing states the UI can ever
show, so a node duration is never presented as measured when it is not.

## The chain

```text
ComfyUI  :8189   /ws?clientId=…        websocket, events addressed per client_id
comfy-api-proxy  :8190   /api/v2/jobs/{id}/events   SSE
gateway          :8000   /riverfield → proxy       stream passthrough
server/history.ts        frames() or job.events()  the timing state machine
```

## What each hop does

**ComfyUI** emits, per prompt: `execution_start`, `execution_cached`, `executing`
(with `node` and `prompt_id`; `node: null` ends execution), `executed` (node
outputs committed), `progress_state`, `preview`, and the terminal
`execution_success` / `execution_error` / `execution_interrupted`.

**comfy-api-proxy 0.1.6** (`comfy_api_proxy/realtime.py::JobEventBridge`) opens
the WS with the job's own `client_id`, so it does receive every one of those
events for the job. But `_on_text` only emits an SSE frame for

```python
if mtype in ("progress", "progress_state"):
    return [sse_frame("progress", self._translate_progress(mtype, data))]
...
return []
```

`executed` is consumed internally (`_is_executed_text`) to reconcile output
assets and emit an `output` frame — no timing event. `executing` is not
translated at all. `execution_*` becomes only the terminal `status` frame.

**gateway** forwards SSE with `upstream.content.iter_any()` and drops
`Content-Length`, so frames are not buffered:

```python
resp = web.StreamResponse(status=upstream.status)
async for chunk in upstream.content.iter_any():
    await resp.write(chunk)
```

**history.ts** therefore sees, in practice: `status`, `progress`, `preview`,
`output`. Its `executing`/`executed` branches are correct but currently
unreachable. The SDK fallback (`job.events`) is no better: it maps only
`progress`, `preview` and `statusChange`.

## Consequence

| Timing state | Reachable today | Meaning |
|---|---|---|
| `measured` (`ms`) | **no** | would need an `executed` frame |
| `last-known` (`lastKnownMs`) | yes | progress up to the point the node stopped reporting |
| `interrupted` | yes | cancellation while the node was active |
| `unknown` | yes | node never reported progress and never ended |

This is why the 622 920 ms entry cannot come back: closing a node at the
cancellation timestamp is not something the code can do any more, and no
`executed` frame exists to fabricate a measured value from. It is also why the
UI must not claim precision it does not have.

The regression suite pins both halves:

- `a completed node keeps its measured duration when a later node is interrupted`
  (executed → `measured`, then cancel → `interrupted`);
- `a progress-only stream never reports a measured duration` (what the proxy
  actually delivers → `last-known`, `ms` absent, `terminalStatus: canceled`).

## If measured node durations are wanted later

`comfy_api_proxy/realtime.py::_on_text` would have to forward `executing` and
`executed` as SSE frames. That is a change to a third-party package, it needs a
proxy restart, and it changes an event contract other clients may rely on — so it
is a deliberate step with its own validation, not a side effect of this fix.
ComfyUI's `/history/{id}` payload does not help: `status.messages` carries
`execution_start` / `execution_error` / `execution_cached` / `execution_success`
with timestamps, but nothing per node.

Until then, `last-known` is the honest answer, and the API must keep exposing it
as `lastKnownMs` rather than `ms`.
