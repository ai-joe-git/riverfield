# RiverFlash Console

The RiverFlash Console is an independent local-only graphical console maintained in the
[RiverFlash repository](https://github.com/BlackRiver-AI/RiverFlash) under `console/`. It runs as a
separate loopback process and reads Riverfield's local scheduler API; it is not an MCP tool and is
never exposed by the public MCP endpoint.

## Running

`./start.sh` in the Riverfield checkout starts the console together with the backend, web UI and
MCP server, and `./stop.sh` stops it (`run-console.sh`). It runs from its own checkout
(`RIVERFIELD_CONSOLE_DIR`, default `/home/zardoz/riverflash`) on loopback
`RIVERFIELD_CONSOLE_PORT` (default `8790`).

Standalone:

```bash
cd /home/zardoz/riverflash
python3 console/riverflash_console.py --riverfield http://127.0.0.1:3100 --port 8790
# open http://127.0.0.1:8790
```

The Riverfield web UI top bar includes a local-only "RiverFlash Console (local)" link to
`http://127.0.0.1:8790` when not running as a hosted demo.

## Capabilities

- Live inference stage, progress, elapsed time, ETA and queue position. Native RiverFlash engine
  stages are parsed from structured `[tela:progress]` log records, with `[tela:perf]`, `dwd_adapter`,
  `dwd_head`, CUDA/HIP graph and render summary rows preserved. ETA is computed only when there is
  enough progress data and shown as unavailable with a reason otherwise.
- Hardware panel using Riverfield `/api/gpu` (worker health, scheduler state, memory pressure,
  available RAM, GTT used/total) plus local host CPU load and memory. Metrics the local API does not
  expose (live GPU utilization, temperature, disk/filesystem administration) are displayed as
  explicitly unavailable with reasons.
- Generation inspector tabs:
  - Overview — job metadata, preview, output references with hashes, settings, duration contract.
  - Prompt & compiler — original creative brief, augmented brief, compiled H3 prompt, compiler
    implementation/version/guide/source commit/mode, compiler model and sampling parameters, guide
    and prompt hashes, timing, validation, normalization and ordered reference SHA-256s. For a
    SuperPrompt multi-segment production it also shows the derived plan (total/segment durations,
    segment count), the one-time compilation time, `Segment k/N` progress, each segment's
    requested/actual duration and frames with a link to its own segment run, every ordered native
    segment prompt and the final assembled film measurements.
  - Receipt & duration — immutable generation receipt JSON and duration-contract card.
  - Timings & logs — H3 DWD vs RelayVSR vs ComfyUI timing labels, engine stage rows, structured log
    progress table, perf fields and recent events.
  - Media — video/audio playback, contact sheet, frame-at-timestamp inspection and outputs.
- Safe cancellation: `POST /api/jobs/:id/cancel` forwards to Riverfield's
  `POST /api/history/:id/cancel` scheduler endpoint. The console never sends OS signals directly.

## Local-only security boundary

- Binds and accepts loopback addresses only; non-loopback bind addresses fail at startup and
  non-loopback `Host` headers return 403.
- Cross-origin cancellation requests are rejected.
- Job IDs are validated (`YYYYMMDD-HHMMSSmmm-xxxx`); media file names are validated; no generic
  URL or filesystem proxy exists.
- Static assets are served from the console's own `static/` directory with CSP, nosniff,
  frame-deny and no-referrer headers.
- Riverfield's log endpoint (`GET /api/history/:id/log`) is local-access only and is not in the MCP
  public media allow-list.
- The console does not return filesystem paths; media is streamed through the whitelisted history
  file/frame/contact-sheet routes.

## Receipt timing distinction

The Riverfield receipt records `timings.engine_kind` (`h3-dwd`, `relayvsr`) and `timings.stage_labels`:

- H3 DWD: `enc_s` — H3 text + reference encode; `dit_s` — H3 DWD pi-Flow sampling; `vae_s` —
  SolH3DWDHead direct decode; `total_s` — H3 DWD total engine time.
- RelayVSR: `enc_s` — input/preprocess; `dit_s` — RelayVSR DiT 1-step sampling; `vae_s` —
  RelayVSR Flash VAE decode; `total_s` — RelayVSR total engine time.
