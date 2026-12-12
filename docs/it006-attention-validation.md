# IT#006 attention configuration — incident timeline and validation plan

Status: prepared only. No GPU execution, no IT#006 resume, no references
regenerated. The frozen IT#006 batch and its recovered W1/W2 clips are
preserved unchanged.

## Corrected W3 timeline

| Time (UTC) | Event |
|---|---|
| 14:59:54.212 | W3 child `20261212-145954180-6ffc` created |
| 14:59:54.276 | W3 starts |
| ~15:02:57 | W3 low-resolution stage completes: `S=16863`, 69.7% sparse, 0 dense fall-throughs; the latent upscaler loads |
| ~15:03–15:10:09 | W3 is in the high-resolution `MiniMaxH3ReferenceToVideo` node (node 14: text/reference conditioning at `ref_image_size=max`). No high-resolution sampler summary exists. |
| 15:10:09 | `ring gfx_0.0.0 timeout, signaled seq=1390489, emitted seq=1390491`; the kernel names `brave:cs0` as the timed-out context |
| 15:10:11–15:10:13 | MES reset fails, GPU reset begins, `VRAM is lost due to GPU reset!` |
| 15:10:18.875 | W3 job fails with the asynchronous HIP launch failure; node 14 is the reporting node, not the cause |
| 15:10:24–15:10:37 | GDM greeter, new GNOME session |

The earlier statement that W3 was “in high-resolution sampling” is too
broad. The high-resolution **sampler summary was never reached**; W3 was in
the high-resolution reference/text conditioning node when the reset
destroyed its HIP context. The node’s error is asynchronous and delayed by
the reset.

The kernel names `brave:cs0`, not H3, in the ring timeout. That does not prove
Brave caused the hang. The evidence is consistent with a long H3 dispatch
keeping the GPU busy while a desktop GPU job exceeded the amdgpu 10 s
lockup timeout; the reset then killed both contexts. This is a hypothesis,
not a proven root cause.

## Reference conditioning cost at W3

The four canonical references used by W3 are:

| Reference | Input | `match` low-res effective | `max` high-res effective |
|---|---:|---:|---:|
| VELA-6 | 1440×1440 | 480×480 | 1440×1440 |
| MOSS | 1440×1440 | 480×480 | 1440×1440 |
| Water Capsule | 1440×1440 | 480×480 | 1440×1440 |
| Desert Greenhouse | 1920×1088 | 640×352 | 1920×1088 |

`ref_image_size=max` scales only down, with `REF_IMAGE_SHORT_EDGE=2048`.
Every input short edge is below 2048, so the high-resolution node encodes the
references at **full input resolution**, not at 2048. The four high-resolution
references total ~8.31 MP versus ~0.92 MP for the low-resolution `match`
stage: about **9.1× more reference pixels**. The node retains all four resized
images in `ref_items` and all four VAE latents in `ref_blocks` until it
returns; it does not release them one by one. The high-resolution
`MiniMaxH3ReferenceToVideo` node (node 14) was the stage running when W3
failed, before the high-resolution sampler.

## Configuration correction

All seven DWD workflows now use the historically stable dense backend:

```json
"dense_backend": "comfy_kitchen"
"dense_steps": ""
```

The original files used `"dense_backend": "auto"` and
`"dense_steps": "22,24,31-36,38-42,49"`. The latter is the installed node’s
`dense_layers` default, not a valid 2+1 sampling-step policy; it is not moved
into `dense_layers`. `sparsity_ratio=0.8`, `protect_audio=true` and
`disable_fp16_accum=true` are unchanged.

## Compatibility

The workflow hash changed from `d474f6971e7a…` to `e86baf704935…` for
`h3-dwd-ultraframe`/`h3-dwd-director`, and from `4659fe5842c5…` to
`b1061ac98058…` for `h3-dwd-t2v`.

The IT#006 manifest now carries a frozen execution identity:

```json
"frozenExecution": {
  "workflows": {
    "h3-dwd-ultraframe": "d474f6971e7a106d1b16a0076c67f18538cdc0fc18e39d226e71814fe76111d4",
    "h3-dwd-t2v": "4659fe5842c5fe763841ff3a5bbb5b911bc8eff7642295b63de863e031d80bb3"
  },
  "source": "legacy"
}
```

Every frozen part carries the same `frozenWorkflowHash`. A resume of the
IT#006 request key under the corrected workflow will fail with
`DWD_FROZEN_WORKFLOW_MISMATCH` instead of reusing W1/W2. The recovered clips
remain forensic evidence. A corrected W3 must be a **new batch** with its own
request key, not a continuation of the frozen IT#006 batch.

## Corrected W3 diagnostic (prepared, not executed)

Run the corrected configuration **first and only**. Do not begin by
reproducing the suspected `auto`/PyTorch failure: the historical W3 execution
is the baseline, even though it was incompletely instrumented.

Frozen workload: scene 1, window 3, 209 frames, seed 4210, mode
`2+1 Fast (3 steps — Recommended)`, preset
`RTX 3090 / 24GB Fast 720p (1280x704 <- 640x352)`, the original four
references (VELA-6, MOSS, GREENHOUSE, WATER_CAPSULE), and the original W3
prompt from the parent manifest. Do not use a full episode.

| Field | Value |
|---|---|
| Dense backend | `comfy_kitchen` |
| `dense_steps` | `""` |
| Sparsity / audio / accumulation | unchanged (`0.8`, protected, `disable_fp16_accum=true`) |
| Sparse dtype | current installed FP16 path |
| DWD decoder | existing BF16→FP16 `norm_out` boundary patch |
| Request key | `it006-w3-diag-comfy-kitchen` (new batch, never IT#006) |
| Scope | one window, one part, no automatic continuation |

The runtime is already prepared: the managed ComfyUI worker has
`RIVERFIELD_SLA_DIAG=1` in `/proc/<pid>/environ`, the attention diagnostics
are installed, the conditioning diagnostics are installed, and the corrected
workflow JSON is loaded by the restarted web process. No GPU inference has
been started.

A prepared, unsubmitted `run_app` request is at
`out/forensics/it006/w3-diagnostic-request.json`. On authorization, use its
`app`, `request_id`, `values` and `files`; it creates a new History entry and
does not touch IT#006.

Collect: wall time, `job.timings` per node, `dwd-batch.json` attention and
conditioning diagnostics, `mem.log`, `journalctl -k` ring/reset lines, and
worker health. Abort on the first fatal GPU error; do not retry
automatically and do not try to reproduce a desktop crash.

Success means the run completes, its output hash/media verify, no ring
timeout or session loss occurs, and the dispatch/conditioning metadata shows
the expected backend and reference dimensions. That is evidence of improved
stability, not proof that `auto` caused the earlier reset.

An optional later `auto` comparison, if ever needed, must be a separate new
batch with its own request key. It is not part of the first diagnostic.
