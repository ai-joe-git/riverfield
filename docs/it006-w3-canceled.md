# IT#006 W3 corrected diagnostic — canceled-run timeline

Job: `20261212-180800456-1221`
Request: `it006-w3-diag-comfy-kitchen`
Status: **canceled** at `18:21:13.188Z`, total `792.7 s`, no output.
No ring timeout, GPU reset, MES failure or OOM event appeared in the kernel
journal for this run.

Raw evidence: `out/forensics/it006/w3-canceled-20261212-180800456-1221/`
(`backend.log`, `backend-slice.log`, `mem.log`, `mem-slice.log`, `web.log`,
`history.json`, `console.log`, `monitor.log`, and the installed diagnostic
sources).

## Timeline

The `[INFO]` lines have no timestamps. The times below are bracketed by the
gateway access log, except the tqdm totals, which are exact.

| Time (UTC) | Event |
|---|---|
| 18:08:01 | `SLA installed ... dense_backend=comfy_kitchen`, `min_seq_len=8192`, no dense steps/layers |
| 18:08:07 | Qwen text encoder loaded (`17 069 MB`); low-res VAE loaded (`2 024 MB`); low-res `ref_image_size=match` conditioning starts |
| 18:08:07–18:08:13 | Four low-res reference encodes: `1 702.6`, `858.7`, `586.9`, `853.4 ms` (4.00 s total; first includes VAE load) |
| 18:08:13 | Qwen requested for text conditioning |
| 18:08:13–18:10:04 | Low-res text/vision conditioning: tokenize `988.2 ms`, encode `109 464.1 ms`; `ref_items=4`, `ref_blocks=4`; peak alloc `23 510 MB` |
| 18:10:04 | `MiniMaxH3DWD` (`1 124 MB`) and `MiniMaxH3` (`19 996 MB`) load |
| 18:10:14 | Low-res sparse path starts (`sol_attn`, FP16); `S=16903` |
| 18:10:49 | tqdm `1/2 [00:32<00:32, 32.66 s/it]` |
| 18:11:18 | tqdm `2/2 [01:05<00:00, 32.49 s/it]`; low-res sampler **65 s**; SLA summary `100 calls S=16903, 69.8 % sparse, 0 dense fall-throughs` |
| 18:11:18 | Latent upscaler loads (`659 MB`) |
| 18:11:33 | High-res `ref_image_size=max` conditioning starts; `mem_alloc=40 294 MB`, `mem_reserved=44 634 MB` |
| 18:11:38–18:11:54 | Four high-res reference encodes: `5 448.0`, `5 414.2`, `5 092.4`, `5 430.8 ms` (21.39 s total); peak alloc `43 265 MB`; latents `1x24x1x90x90` and `1x24x1x68x120` |
| 18:11:54–18:21:04 | **No further log line.** The high-res text/vision conditioning is the only operation between the completed high-res reference encodes and the cancel. The desktop became unresponsive during this interval. |
| 18:21:04 | `Cancelling running prompt ...` |
| 18:21:05 | `Processing interrupted`; `Prompt executed in 00:13:06` |
| 18:21:10 | GPU memory released (`GTT 58 GB → 1.1 GB`, ComfyUI RSS `28 GB → 3.9 GB`) |
| 18:21:13 | History entry canceled |

## The 622 920 ms is not the sampler

The History node table recorded `SamplerCustomAdvanced` node 18 from
`18:10:50.268` to the cancellation at `18:21:13.188`, i.e. `622 920 ms`.
The tqdm output proves the low-resolution sampler finished at `18:11:18`
with `2/2 [01:05]`; the high-resolution reference conditioning then completed
at `18:11:54`. The node timer stayed open because no execution boundary closed
it, and the cancellation timestamp closed it.

The sampler was **~65 s**, not 622 s. The new instrumentation no longer does
this:

- `ms` is set only by an actual ComfyUI `executed` event.
- A progress transition yields `lastKnownMs`, not `ms`.
- Cancellation marks the active node `interrupted` with `interruptedAt`; it
  never closes a completed node at the cancellation time.
- Nodes with no observed end are `unknown`.
- `timings.terminalStatus`, `measuredNodes`, `interruptedNodes` and
  `unknownNodes` make the distinction explicit.

## What was active at cancellation

The four high-resolution reference VAE encodings completed by ~18:11:54.
There is no high-resolution `stage=text` line and no high-resolution sampler
SLA summary. Therefore the active operation was the **high-resolution
text/vision conditioning** (the `clip.tokenize` + `clip.encode_from_tokens_scheduled`
step with the four full-resolution reference images and the Qwen/PLATO path),
not the low-resolution sampler and not the reference VAE encodings.

This is consistent with the low-resolution text conditioning already taking
`109.5 s`; the high-resolution text/vision pass uses the 1440×1440 and
1920×1088 reference images instead of the 480×480 / 640×352 low-res versions.

## Text conditioning observations

- The Qwen text encoder is loaded before the low-res conditioning
  (`mem_alloc=17 069.7 MB`). The low-res text encode changes allocation only
  from `19 174.2` to `19 174.5 MB` (peak `23 510.1 MB`); this is not a full
  model reload inside the 109.5 s.
- The same prompt is encoded **twice** across the two stages: once by the
  low-resolution `MiniMaxH3ReferenceToVideo` node and again by the
  high-resolution node. The prompt text is identical, but `ref_items` differ
  (480/640 vs 1440/1920), so the vision conditioning is not identical.
- The high-resolution text pass re-runs the full text encoder and the PLATO
  vision conditioning with the full-resolution references.
- The Qwen encoder coexists with the H3 DiT/VAE allocations: high-res
  conditioning starts at `40 294 MB` allocated / `44 634 MB` reserved and peaks
  at `43 265 MB`; the text pass then runs in that footprint.
- The exact text-vs-vision split inside `clip.encode_from_tokens_scheduled` is
  not instrumented. The low-res `tokenize_ms=988.2` and `encode_ms=109 464.1`
  separate tokenization from the encode, but not text from vision.
- The explicit profiling sync is `0.3 ms` for the low-res text and `0.1–0.2 ms`
  per reference. It is negligible in duration but does serialize completion;
  instrumented wall time is not ordinary production timing.

## The S=56 diagnostic bug

The attention diagnostic logged `S=56` because it read `q.shape[2]` after the
sparse path transposed Q to `(B, T, H, D)`; that axis is the head count, not
the sequence. The actual low-resolution sequence is `S=16903` from the SLA
summary. The helper now uses `q.shape[1]` for the sparse layout and
`q.shape[2]` for the dense layout. A CPU import test prints `S=16903`.

## Remaining uncertainty

The high-resolution text line itself is missing; the exact high-resolution
text duration and the text/vision split are unknown. The desktop
unresponsiveness coincides with the high-resolution text/vision interval and
the 40+ GB allocation, but there was no OOM kill and no GPU ring reset, so the
exact mechanism is not established. The canceled run is evidence of a heavy
stage and a bad node timer, not proof that the text encoder caused the original
crash.
