# gfx1151 runtime history — what was validated, what regressed

Investigation date: 2026-12-12. Scope: source and log audit only. No GPU inference,
no new diagnostic run, no dependency change, no restart, no OS change.

This document answers one question: *which configuration already rendered H3 and
LTX-2.5 efficiently on this machine, and what is different today?*

Machine-readable companion: `runtime/gfx1151-baseline.json`.
Enforcement: `python3 local/check-runtime-baseline.py` (read-only, CPU-only).
Human contract: `docs/runtime-baseline-gfx1151.md`.

## 1. Sources actually read

| Source | What it contributed |
|---|---|
| `freefield` git history, 521 commits, incl. deleted files and `--diff-filter=D` | the launch-flag and attention fixes, their dates and rationale |
| `freefield` commit bodies (`8218b31`, `24ccecf`, `05d3681`, `092acfd`, `7c1d5d3`, `5fa48f118`) | measured claims, failure modes, rejected options |
| `comfyui-vanilla-gfx1151/ComfyUI` reflog with dates | exact ComfyUI commit for every known-good run |
| `comfyui-vanilla-gfx1151/{15,10,11,12,16}_RUN_*.sh` | the standalone launchers and the ROCm 10.1/10.2 venvs |
| `freefield/run-backend.sh` | the managed launcher, env hygiene and memory sampler |
| installed `custom_nodes/*/.tracking` and `.git` | exact custom-node revisions |
| `/home/zardoz/riverflash-h3-lab/FINDINGS.md`, `FINAL-REPORT.md`, lab `sla/patch.py` | the empirical validation record and the *unpackaged* Sol-Attn variant |
| `/tmp/opencode/riverfield/{backend,mem,web,start,stop}.log` | 08:45→now, including the 14:59 and 18:08 runs |
| `freefield/out/history/*/meta.json` (900 jobs) | per-job config, status, wall time, error class |
| `journalctl -k` 14:50–15:15 and 18:00–18:30 | the GPU reset at 15:10:33 and the *absence* of one at 18:21 |
| `~/.local/share/opencode/opencode.db` (sessions since 2026-08-29) | historical reasoning around the attention/runtime fixes |

The investigation deliberately did not rely on prose documentation alone where a
log, a diff or a history entry exists.

## 2. Stack lineage

ComfyUI checkouts recovered from `.git/logs`:

| Date (UTC) | ComfyUI commit | Note |
|---|---|---|
| 2026-11-01 18:42 | `a9ba0f1a7` | |
| 2026-11-02 21:00 | `384577510` | flash-attention fix, DynamicVRAM disabled |
| 2026-11-06 15:02 | `63e5bf594` | the "pin ComfyUI to 63e5bf5" commit |
| 2026-11-13 19:22 | `3a8b90edb` | |
| 2026-11-16 01:02 | `e9afbccc2` | |
| 2026-11-21 03:01 | `afcb984e7` | |
| 2026-11-23 16:24 | `830ccd9ee` | |
| 2026-11-27 08:38 | `7c78b5641` | canonical 0.4 MP baseline day |
| 2026-12-02 23:26 | `82994d9cb` | |
| 2026-12-03 01:06 | `4fcb66254` | checkout of tag `v0.46.4` |
| 2026-12-03 13:00 | `9e7bef501` | |
| 2026-12-08 21:33 | `58273d243` | **current**, v0.47.0 |

Interpreter and kernels, unchanged since 2026-10-30:

```text
.venv-r101  Python 3.13.14  torch 2.14.0+rocm10.1.0  hip 7.16.26385
comfy-kitchen 0.2.42        comfy-api-proxy 0.1.6
```

`run-backend.sh` has pointed at `.venv-r101` since `2f4639a` (2026-10-30), so every
known-good run below used the same ROCm stack. ComfyUI moved under it several
times; PyTorch and ROCm did not.

## 3. Known-good executions

### 3.1 Single-stage H3 ReferenceToVideo (`h3-r2v`)

| Date | ComfyUI | Config | Wall |
|---|---|---|---|
| 2026-11-03 02:51 | `384577510` | 1 ref, SLA on, sparsity 0.9→0.7, sol_attn | 648 s |
| 2026-11-13 19:51 | `3a8b90edb` | 1 ref, sparsity 0.7 | 682 s |

This is the original one-pass graph: one `MiniMaxH3ReferenceToVideo`, one sampler,
one decode. It rendered without the desktop dying. It is the behavioural reference
for "H3 works on this machine".

### 3.2 Canonical stock H3 Director (`h3-studio-director-flash`)

History `20261127-212503573-7ced`, ComfyUI `7c78b5641`:

| Field | Value |
|---|---|
| Output | 864×480, 24 fps, 1337 frames, 55.7 s, with audio |
| Steps | 8 |
| DiT | `minimax_h3_ref2va_pruned_int8_convrot` (20 GB) |
| Text encoder | `p-h3-image_text_encoder_int8_convrot` (4.8 GB) |
| VAE | `minimax_h3_lynnreal_light_vae_int8_convrot` |
| Segments | 9 windows, 124–158 frames |
| SLA | on, sparsity 0.80 |
| Wall | 4669.5 s |
| Rate | **3.49 s/frame at 0.4 MP** |

This is the reference throughput the lab measured everything else against.

### 3.3 DWD UltraFrame, two-stage (the IT#006 shape)

| Date | History | Refs | Frames | Canvas | Wall |
|---|---|---|---|---|---|
| 2026-12-11 22:54 | `…-5eb7` | 1 | 243 | 640×352 → 1280×704 | 719.0 s |
| 2026-12-12 00:02 | `…-2e30` | 1 | 209 | same | 659.8 s |
| 2026-12-12 00:13 | `…-c3d1` | 1 | 209 | same | 589.4 s |
| 2026-12-12 08:03 | `…-c62e` | 4 | 209 | same | 1203.7 s |
| 2026-12-12 14:22 | `…-b8d1` | 4 | 56 | same | 978.2 s |
| **2026-12-12 14:38** | **`…-5d6b`** | **4** | **209** | **same** | **1255.2 s** |
| 2026-12-12 14:59 | `…-6ffc` | 4 | 209 | same | **failed 624.7 s** |
| 2026-12-12 18:08 | `…-1221` | 4 | 209 | same | canceled 792.7 s |

`5d6b` is the last complete two-stage, four-reference, 209-frame UltraFrame render.
Its own stage timings, straight from the backend log:

| Stage | Start | End | Duration |
|---|---|---|---|
| low-res text/vision conditioning | 14:38:58 | ~14:42:02 | ≈ 184 s (incl. VAE + model load) |
| low-res sampler, 2 steps | 14:42:02 | 14:43:19 | 77 s (38.6 s/it) |
| **high-res text/vision conditioning** | ~14:43:20 | 14:55:22 | **≈ 722 s** |
| high-res sampler, 1 step | 14:55:22 | 14:59:39 | 258 s |
| decode + audio + save | 14:59:39 | 14:59:52 | 13 s |

Two things follow immediately:

1. A **successful** high-resolution conditioning pass at this exact configuration
   takes about **12 minutes**. The canceled W3 was ~9.5 minutes into that stage when
   it was stopped. It was not yet overdue.
2. The text encode is *not* the dominant cost of the graph. The high-res conditioning
   is. They are different operations that share the same `MiniMaxH3ReferenceToVideo`
   node.

### 3.4 LTX-2.5

| Date | App | ComfyUI | Stack | Wall |
|---|---|---|---|---|
| 2026-11-04 07:45 | `ltx-director` | `384577510` | LTX 22B int8 convrot, Gemma 4 12B TE, 2 refs | 2388.7 s |
| 2026-11-24 03:38 | `ltx-sequential-director` | `830ccd9ee` | same, 1 ref, sequential windows | 1022.3 s |

Both depend on `riverfield-nodes/nodes/gemma4_attn.py`, which pins the Gemma 4 text
encoder to split attention. Without it, ROCm 10.1 traps in SDPA and the only global
workaround is `--use-split-cross-attention`, which makes H3 quadratic in memory. The
node is installed and byte-identical to the repo source (`5ba6423d…`).

## 4. Custom-node audit — is every validated optimization still installed?

| Component | Installed | Verdict |
|---|---|---|
| `riverfield-sla-attention` 1.0.0 | sol_attn HIP, `tail=True`, Triton fallback | **two settings lost**, §5 |
| `riverfield-nodes` 1.0.0 + `gemma4_attn.py` | imported by `__init__.py` | intact |
| `riverfield-memory-bridge` | copied on every `run-backend.sh` | intact |
| `sla-guard.py` | detects Triton regression via `RiverField local patch v2` marker | intact, and it currently reports **ok** |
| `restore-comfy.sh` | reinstalls packs + reapplies all patches | intact, but it reinstalls the *current* pack, i.e. with §5 loss |
| DWD ROCm decode patch | `dwd_runtime/sol_h3.py` boundary cast | intact |
| Gemma 4 split attention | per-model, not global | intact |
| `HSA_USE_SVM=0`, `HSA_ENABLE_SDMA=0` | exported by `run-backend.sh`, verified in the live worker | intact |
| `--disable-dynamic-vram`, `--disable-pinned-memory`, `--cache-none`, `--dont-upcast-attention` | in the live argv | intact |
| `--use-split-cross-attention` | absent | correctly removed |
| `--reserve-vram 8` | not present | deliberately dropped same day (`092acfd`): no benefit on unified memory |

So the *launcher* contract is intact. The regression is in the **attention node's
contents**, not in how it is started.

## 5. The lost optimization, verified by diff

The lab validated a Sol-Attn variant at
`/home/zardoz/riverflash-h3-lab/comfy-base/custom_nodes/comfyui-h3-sla-attention-rocm/sla/patch.py`.
The installed production pack differs:

```diff
-_SPARSE_COMPUTE_DTYPE = torch.float16
+_SPARSE_COMPUTE_DTYPE = None   # keep the model bf16 (fp16 downcast lost precision)
...
 out = comfy_kitchen.sol_attn(
     qb, kb, vb,
     scale=None,
     topk_ratio=topk_ratio,
     tail=True,
-    sink_blocks=sink_sol,
+    token_aug=256,
+    sink_blocks=sink_blocks,
 )
```

| Setting | Lab-validated | Installed 1.0.0 | Consequence |
|---|---|---|---|
| Q/K/V dtype on the sparse call | native **BF16** | forced **FP16** | ~3.1 GB transient allocation per dispatch at S≈72k, plus FP16 exponent-range risk; no measured speed gain on gfx1151 |
| `token_aug` | **256** | omitted → **0** | fewer exact tokens per query block: faces/fine detail degrade; ~9 % faster than 256 at 1 MP |
| `tail` | `True` | `True` | correct, unchanged |

The lab's own 1 MP kernel measurement (S=39 924, H=56, D=128, topk 0.2):

```text
dense SDPA                 88 248.9 ms
sol tail=True  aug=0          738.9 ms   max err 0.0797  cos 0.6847
sol tail=True  aug=128        796.1 ms   max err 0.0798  cos 0.6862
sol tail=True  aug=256        811.6 ms   max err 0.0798  cos 0.6868
sol tail=False aug=0          740.9 ms   max err 0.2734  cos 0.4612
```

`tail=False` is not a candidate (it loses global context); `tail=True, aug=128` is
the best speed/accuracy point and 256 is the historically rendered setting.

The commit `5fa48f1` (“native bf16, token_aug=256, 0.7 sparsity default”, 2026-11-03)
announced exactly these two changes but its diff only touched `app.json` and the
workflow sparsity. The implementation lived in the lab copy and was never carried
into the published package. That is how the optimization was lost: not in a ComfyUI
upgrade, but at **packaging time** on 2026-12-03 (`2fe180d`, `6921a81`, `8d5a937`,
`2fe180d`), when the Triton patch was replaced by the registry package.

Documentation drift around the same call (still present):

| Location | `tail` | `token_aug` |
|---|---|---|
| `README.md` (upstream) | `False` | 256 |
| `RIVERFIELD-PATCH.md` (pack) | `True` | not mentioned |
| `INSTALL-LOCAL.md` (historical) | `True` | 128 |
| `local/patch-h3-sla-solattn.py` (deleted 2026-12-03) | `False` | 0 |
| installed `sla/patch.py` | `True` | 0 |

No source of truth matches another. `runtime/gfx1151-baseline.json` is now that
source of truth, and `check-runtime-baseline.py` flags the mismatch on every audit.

## 6. Single-stage vs two-stage conditioning

The two graphs are not the same model path, even where node classes share a name.

| | `h3-r2v` (single stage) | `h3-dwd-ultraframe` (two stages) |
|---|---|---|
| `MiniMaxH3ReferenceToVideo` | one node | two nodes (13 low-res, 14 high-res) |
| Reference resolution | one pass, `ref_image_size=match` | pass 1 `match` (480×480/640×352), pass 2 `max` (up to 1440×1440) |
| Text encoder passes | **1** | **2** (identical prompt, different vision packing) |
| Samplers | 1 | 2 (2 steps low-res, 1 step high-res) |
| Upscaler | none | `MiniMaxH3LatentUpscaleWithModel` |
| Decoder | VAEDecode | `DWDUltraFrameDecode` |
| Attention calls at 209 f | ~S≈17k, ~50–100 calls | S≈17k then S≈72k |
| Peak allocation | ~23.5 GB (W3 low-res text line) | ~43.3 GB, reserved 44.6 GB (W3 high-res line) |

So the two-stage graph pays the Qwen/PLATO conditioning **twice**, and the second
pass is the one that runs against 40+ GB of already-resident DiT/VAE weights with
full-resolution references. That is the structural reason the high-res pass is both
slow (~12 min when it succeeds) and the place where the machine becomes unresponsive.

A related, unoptimized cost sits inside every text encode: the bundled TE LoRA hooks
in `comfyui-h3-text-encoders/nodes.py` do

```python
a_dev = a_t.to(device=x.device, dtype=x.dtype)
b_dev = b_t.to(device=x.device, dtype=x.dtype)
```

on **every hooked MLP call** (same code since v0.3.0, 2026-11-27). At 109 s per text
encode this is a real per-call host→device copy, and it is the frame that appears in
the 15:10 traceback. It is not a regression — the successful runs paid it too — but it
is the first thing to cache (per device/dtype) if text conditioning is to be reduced.

## 7. What actually failed on 2026-12-12

### 7.1 14:59 job `6ffc` — a real GPU reset

```text
15:10:14  torch.AcceleratorError: CUDA error: unspecified launch failure
          at comfy_extras/nodes_minimax_h3.py:378  cond = clip.encode_from_tokens_scheduled(tokens)
          inside node 14 MiniMaxH3ReferenceToVideo
          deepest frame: qwen35.py:583 -> llama.py:890 down_proj(...)
15:10:33  amdgpu: failed to remove hardware queue from MES, doorbell=0x1000
15:10:33  amdgpu: MES might be in unrecoverable state, issue a GPU reset
15:10:33  amdgpu: GPU reset begin!. Source: 3
15:10:33  amdgpu: device wedged, but recovered through reset
15:10:36  gnome-shell / Xwayland VM stats non-zero at fini
```

Memory at the moment of the fault: RAM free 47 GB, GTT 49.8 GB, ComfyUI RSS 24 GB.
**No memory pressure.** This was a GPU-side hang, not an OOM, and it happened inside
the high-resolution Qwen/PLATO conditioning.

### 7.2 18:08 job `1221` — no kernel fault at all

`journalctl -k` between 18:00 and 18:30 contains **no** amdgpu, MES, ring, SVM or OOM
message. At 18:20:55 the machine still had RAM free ≈29.8 GB, ComfyUI RSS ≈28 GB,
GTT ≈57.8 GB. The desktop became unresponsive without the kernel reporting anything.

That difference matters: `6ffc` failed *hard* and recovered by reset; `1221` was
stopped while the GPU was still working. The consistent explanation for the second is
GPU scheduling starvation of the compositor during a long chain of large kernels, not
memory exhaustion. It is not proven, because the high-res `stage=text` line was never
emitted before the cancel.

### 7.3 What this does *not* prove

- It does not prove that the text encoder is the sole cause. Low-res text conditioning
  already takes ~110 s and completes; the high-res pass is the same code on 9× the
  pixels and 4 references.
- It does not prove that `token_aug=0` or the FP16 cast caused the reset. A kernel
  fault with plenty of memory is more consistent with an illegal access or a hang in
  the Qwen vision path than with precision.
- It does not invalidate the 14:38 success: the same graph, refs and canvas completed
  20 minutes earlier.

## 8. Difference report: last known-good vs current

| Dimension | Known-good `5d6b` (14:38) | Current state |
|---|---|---|
| ComfyUI | `58273d243` | `58273d243` — same |
| torch / ROCm | 2.14.0 / 10.1.0 | same |
| comfy-kitchen | 0.2.42 | same |
| SLA node | 1.0.0, `tail=True`, `token_aug=0`, FP16 | same (unchanged since 12-03) |
| Launcher flags | the eight validated ones | same |
| Workflow `dense_backend` | `auto` | `comfy_kitchen` (changed 12-12 17:52) |
| Workflow `dense_steps` | `"22,24,31-36,38-42,49"` (the node's default layer list) | `""` (cleared 12-12 17:52) |
| Reference images | 4, byte-identical | 4, byte-identical |
| Seed | 4113 | 4210 |
| Outcome | 1255 s, video emitted | 6ffc failed, 1221 canceled |

The workflow change `cc43778` (dense backend + cleared `dense_steps`, 17:52) came after
`5d6b`. Job `6ffc` at 14:59 still ran the old graph (`dense_backend=auto`,
`dense_steps="22,24,31-36,38-42,49"`); job `1221` at 18:08 ran the corrected one
(`dense_backend=comfy_kitchen`, `dense_steps=""`). So the GPU reset happened on the
*old* workflow, and the desktop freeze on the *new* one, which means the workflow
correction neither explains nor fixes the fault. It also has never completed a full
run, so its own effect is unmeasured.

The seed difference is computationally irrelevant.

## 9. Recovery path

No step below requires a GPU until step 5, and steps 1–4 are CPU-only.

1. **Freeze the baseline.** Commit `runtime/gfx1151-baseline.json` and
   `local/check-runtime-baseline.py`. Every future update runs the checker and states
   its deviations. (Done in this change.)
2. **Restore the validated Sol-Attn settings** in the pack source, not on the installed
   copy: `_SPARSE_COMPUTE_DTYPE = None` and `token_aug=128` (the measured best point;
   256 if exact historical parity is preferred). Ship it as `1.0.1` and reinstall from
   the registry so `restore-comfy.sh` cannot silently regress it again.
3. **Make the node self-checking.** `sla-guard.py` currently only looks for the
   sol_attn marker; extend it to assert dtype and `token_aug`, so a repackaging that
   drops them fails loudly at startup.
4. **Cache the TE LoRA casts.** One `.to()` per (module, device, dtype) instead of per
   forward call. CPU-verifiable by diff and a unit test; GPU benefit measured later.
5. **Only then re-measure, in this order**, each with explicit authorization:
   a. text encoder alone at high-res reference size (isolates §7.1);
   b. one complete four-reference 209-frame UltraFrame to prove the workflow
      correction end to end;
   c. interleaved ABBA repeats — the lab measured a 16 % swing between two runs of the
      same graph, so single-run deltas under ~5 % are noise on this box.
6. **Do not** re-enable `--use-split-cross-attention`, `--reserve-vram`,
   DynamicVRAM, pinned memory, or the Triton sparse kernel. Each has a documented
   failure on this hardware.

## 10. Remaining uncertainty

- The exact high-resolution conditioning duration on the failed runs is unknown; it
  was never logged before cancellation or crash.
- Whether the unresponsiveness is compositor starvation or an early GPU fault cannot be
  separated without the isolated text-encoder run and a kernel trace.
- The lab validated the BF16/`token_aug` variant between 2026-11-27 and 2026-11-30 at
  0.1–1 MP. It has not been validated at the DWD two-stage 209-frame shape, so
  restoring it is a return to a validated *setting*, not to a validated *run*.
- `docs/sla-attention-fp16.md` states that BF16 vs FP16 "has not been measured by
  Riverfield" on gfx1151. That remains true and is why step 2 restores the setting but
  makes no speed claim.
