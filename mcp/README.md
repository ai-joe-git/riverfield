# RiverField MCP

**Start here: `studio_produce`.** One creative brief and one runtime commission a complete
production. Riverfield resolves the franchise and its tested characters, writes and directs the
episode, compiles native H3 prompts, renders scene by scene, QA-checks, repairs and delivers the
assembled video. Do not orchestrate `plan_segments` / `run_app` / `wait_job` / `review_run` for an
ordinary production; they remain available for explicit manual control and experiments.

```jsonc
// 1. commission (returns immediately)
{ "brief": "Create a hilarious new 3-minute episode of The Big Bang Theory.",
  "duration_seconds": 180 }
// 2. poll studio_status with the returned studio_id
// 3. read studio_delivery for the final video and QA summary
```

| Studio tool | What it does |
|---|---|
| `studio_produce` | commission a complete episode from a brief and a duration; existing franchises and original universes |
| `studio_status` | durable stage, scene progress, per-scene QA, script review, limitations |
| `studio_control` | pause, resume or cancel; resume reconciles an in-flight render instead of duplicating it |
| `studio_revise` | rewrite and re-render one scene from explicit notes, then continue |
| `studio_delivery` | authoritative delivery object: final video path/URL, durations, profile, QA, limitations |

Optional overrides are documented in the tool schema (profile, app, language, style, tone, seed,
per-scene render budget, wall-clock budget, review checkpoints, references). None is required.

The Studio is also available as `POST /api/studio`, with `GET /api/studio/:id`,
`POST /api/studio/:id/control`, `POST /api/studio/:id/revise` and `GET /api/studio/:id/delivery`.
See [`../docs/studio-architecture.md`](../docs/studio-architecture.md).

---

## Advanced: manual studio control

An agent can still drive the studio the way the web UI does: list apps, read their inputs, start a
run, wait for it, take the files. It is a thin client of RiverField's own API — no ComfyUI knowledge
here, and nothing new to learn about the backend.

`./start.sh` launches it with the app: **http://127.0.0.1:3010/mcp** (HTTP, streamable).
`./run-mcp.sh --stdio` is the same server over stdio, for clients that spawn it (opencode, Claude
Desktop). The app itself must be running: the MCP calls it.

## Tools

| Tool | What it does |
|---|---|
| `list_apps` | every app with section, status and pack (`section: audio`, `3d`, … to filter) |
| `get_app` | one manifest: inputs with `type`, `default`, `options`, `file` (path input) and `panel` (driven by a custom UI, still settable here), presets, outputs, models, notes, example |
| `plan_segments` | validate a Director timeline and return a durable `plan_id` with adaptive `segmentLengths`, budgets and a real `promptValidation`. The full timeline stays server-side; execute it with `run_app({plan_id, values:{…}})`. Pass `segment_identities` (one per prompt) for typed casting. `include_timeline:true` is the explicit opt-in for the raw string |
| `preflight_plan` | compose and audit a plan's exact final prompts without a GPU: per-segment sha256, block ids/hashes, identities, pacing, style and blocking issues (`include_prompts:true` for full text) |
| `run_app` | start a run: `values` by input id (numbers, strings, booleans, arrays, **JSON strings**), `files` by absolute path for `image`/`video`/`audio` inputs, optional `preset` → returns the history id. `plan_id` executes a validated plan without retransmitting its prompts or windows. `t2v: true` enforces pure text-to-video and rejects every reference slot. With `values.production_id`, Riverfield injects the canonical locked identity blocks after the enhancer and automatically initializes missing blocks from the named assets (cached; `locked_blocks_policy` auto/require_approved/off). H3 Directors accept `render_profile: "build"` (0.1 MP, no upscale) or `"production"` (0.3 MP and RelayVSR x2 by default, `production_megapixels`, `production_upscale: "off"/"x2"/"x4"`); the current manifests start in Production, while a manifest with no declared profile stays legacy |
| `render_production` | promote a succeeded H3 Director preview to a new Production generation; its exact creative payload is preserved and only rendering parameters change |
| `job` | one run: status, progress, queue position, outputs so far (absolute paths), resolved render metadata and lineage |
| `wait_job` | poll until it finishes (10 min by default) and return the output files |
| `cancel_job` | ask the backend to stop a run |
| `history` | the studio's history: what ran, with what values, where the files are |
| `gpu` | backend warm? which app is loaded, VRAM in use |
| `examples` | the lab example of an app: the exact values and inputs that made it |
| `locked_blocks` | canonical production identity: list, analyse the real assets, draft, edit, approve, unlock, archive, or preview the injected prompt |
| `prompt_writer` | the complete native writer system prompt in bounded chunks (max 2,000 chars; `offset`, `limit`, `next_offset`, `complete`, `sha256`, `total`); reassemble in order and verify with `assembled_length`/`assembled_sha256`, never read local source files |
| `review_run` | review a finished run; for a production-scoped run it starts native QA (visual, ASR, comparison, alignment) and returns the compact result plus every check not performed |
| `get_run_qa` | poll the evidence-backed QA verdict for a run; `incomplete` is never a pass |
| `analyze_scene` | evidence-only observation; `observer:auto` falls back to the native observer when the BlackRiver model cannot do the work |
| `analyze_scene_native` | explicit fallback when no BlackRiver model is ready: Riverfield's installed observer and Whisper Turbo, no desktop handoff |

Outputs come back as absolute paths (`out/history/<id>/out-01.png`), so an agent can open them
directly.
### Production Engine

The Locked Block Protocol is documented in [`../docs/locked-block-protocol.md`](../docs/locked-block-protocol.md).
`locked_blocks` is the only identity surface an agent needs; `run_app` composes and validates it
server-side, so a lower-level call cannot bypass it.

The Production Engine tools are additive and local-only: `list_productions`, `create_production`,
`get_production`, `create_season`, `create_episode`, `create_scene`, `get_scene_context`,
`register_candidate`, `record_scene_observation` and `propose_canonical_changes`.

Agents may create drafts, index immutable candidates, record observations and propose canonical
changes. They cannot approve those changes. There is **no MCP approval or rollback tool**:
canonical approval requires the interactive `npm run production -- approve ...` CLI. The
`register_candidate` tool references a succeeded history run and explicit final-output frame
bindings; it never copies the media. See [`../docs/production-engine-phase0.md`](../docs/production-engine-phase0.md).


`get_app` marks each input: `file: true` means it takes an entry in `run_app.files` (absolute
path), `panel: true` means the web UI drives it from a custom panel but the API accepts it like
any other input, and `derived: true` means the shared render-profile resolver consumes it rather
than binding it to a workflow node. Optional pass-through nodes (the ROCm `H3SLAAttentionROCM`) are bypassed by the
runner when the backend does not ship their class, so the same app runs on CUDA or Intel XPU. Complex structures travel as **JSON strings** in `values` — the app's `notes`
field documents them (that is how the Studio Director's Material Planner is driven).

## From opencode

```jsonc
{
  "mcp": {
    "riverfield": {
      "type": "local",
      "command": ["/home/zardoz/freefield/run-mcp.sh", "--stdio"],
      "enabled": true
    }
  }
}
```

Or point a remote-capable client at `http://127.0.0.1:3010/mcp` (no auth; it listens on
127.0.0.1 only — set `RIVERFIELD_MCP_HOST` to open it, at your own risk).

Claude Desktop, stdio:

```json
{
  "mcpServers": {
    "riverfield": { "command": "/home/zardoz/freefield/run-mcp.sh", "args": ["--stdio"] }
  }
}
```

## By hand

```sh
# what the studio can do
curl -s http://127.0.0.1:3010/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_apps","arguments":{"section":"video"}}}'

# one picture
curl -s http://127.0.0.1:3010/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"run_app","arguments":{"app":"z-image","values":{"prompt":"a red bicycle, studio light"}}}}'
```

## Studio Director (Material Planner) from an agent

`studio-director` exposes the whole Material Planner. Two ways, both through `values`:

```jsonc
// simple: equal windows, every picture/audio on every segment
{ "app": "studio-director",
  "values": { "global_prompt": "a 1990s sitcom set", "duration": 8, "segment_count": 2,
              "segment_prompts": "wide shot\nclose up", "detail": 0.7, "two_stage": false },
  "files": { "image1": "/abs/pilot.png", "image2": "/abs/station.png" } }

// exact: explicit windows, per-segment ordered media, video clip timing
{ "app": "studio-director",
  "values": { "segment_windows": "{\"windows\":[
      {\"start\":0,\"end\":192,\"prompt\":\"shot 1\",\"images\":[0],\"audios\":[]},
      {\"start\":153,\"end\":345,\"prompt\":\"shot 2\",\"images\":[0,1],\"audios\":[0]}],
      \"videos\":[{\"index\":0,\"start\":0,\"duration\":6,\"trimStart\":0,\"referenceMode\":\"guide\"}],
      \"audios\":[{\"index\":0,\"start\":0,\"duration\":6,\"trimStart\":0}]}" },
  "files": { "image1": "/abs/a.png", "image2": "/abs/b.png",
             "audio1": "/abs/voice.wav", "video1": "/abs/clip.mp4" } }
```

Frames are 24 fps, window lengths should be `5 + 17n`, new windows use hard cuts (zero overlap). Set overlap explicitly only to extend the same continuous camera take, for example beyond 15 seconds.
`images`/`audios` are 0-based indices into `image1..image9` / `audio1..audio3`; `videos` are
timeline clips indexed into `video1..video3` and are sliced per segment by their time window.
`get_app` returns the full notes for the app.

`GET /health` answers `{"ok":true,...}` while the app is reachable.

## Environment

| Variable | Default | |
|---|---|---|
| `RIVERFIELD_URL` | `http://127.0.0.1:3000` | where the app listens |
| `RIVERFIELD_MCP_PORT` | `3010` | HTTP port |
| `RIVERFIELD_MCP_HOST` | `127.0.0.1` | HTTP bind address |
| `RIVERFIELD_OUT` | `<repo>/out` | where history lives (for absolute paths) |


For H3 Studio Director Flash hard cuts, call `plan_segments` with
`app: "h3-studio-director-flash"` for Ref2VA or `app: "h3-piflow-director"` for FL2VA, I2V or T2V. `overlap_frames` defaults to `0`. Request timing
without prompts first, then send the completed timeline object in
`run_app.values.segment_windows` together with the ordered file slots. The MCP
server serializes the timeline. The existing JSON string form also works.
`register_candidate` returns the exact `candidate_id` and scene bindings for
`analyze_scene` in a compact receipt.


### H3 mode defaults

Use the app returned by `plan_segments` or each entry of `plan_director_batches`.
FL2VA uses pi-H3 1.5 Director. This covers text-only windows and windows with optional opening
and closing images. Ref2VA uses Flash H3 Director with ordered reference pictures.
Explicit app IDs still select that app. Single shots can use `h3-piflow-flf2v`,
`h3-piflow-i2v` or `h3-piflow-t2v`. Their Build & Test preset is 0.4 MP and two steps, using the pi-H3 1.5 2-step DWD adapter.
Production is 0.97 MP and four steps, using the pi-H3 1.5 4-step DWD adapter. Both start without upscaling.
