# Runtime compatibility contract — gfx1151

This file is the human-readable form of `runtime/gfx1151-baseline.json`.
The JSON is authoritative; this page explains what it means and how to change it.

Version: **1.1.0**, captured 2026-12-12.

## Three configurations, never conflated

| | What it is | Status |
|---|---|---|
| **A** | The RiverFlash laboratory configuration: ComfyUI 0.46.0, native-BF16 Sol-Attn, `tail=True`, `token_aug=256`, measured in an isolated lab on `:8195` at 0.1–1 MP. | **Validated on GPU**, 2026-11-27 → 30, on single-stage graphs. No DWD two-stage run. |
| **B** | What is installed now: ComfyUI `58273d243`, `riverfield-sla-attention` 1.0.0 with the forced FP16 downcast and `token_aug` omitted, DWD `dense_backend=comfy_kitchen`. | **In production.** It produced one complete 209-frame DWD run (1255 s) and then a GPU reset (job `6ffc`). No complete run since the 17:52 workflow change. |
| **C** | The proposed optimization: `packages/riverfield-sla-attention` 1.0.1 (native BF16 by default, `token_aug` opt-in and off, `tail=True`, env knobs) plus the TE LoRA device cache. | **Source complete, CPU-tested, not installed, not activated, not GPU-validated.** |

B is not "validated" because it starts. The only claim B supports is that it
started and completed one run; it also reset the GPU twenty minutes later on the
same graph. C is not "better" until step 4 of the validation plan runs.

Configuration C's Sol-Attn settings are reachable in B's code shape too — the
dtype and `token_aug` are environment-driven, so a comparison can run both arms
from one install after C is deployed.

## Why this exists

Every fix in the list below was paid for with a wedged GPU, a lost desktop session or
a dead job. They were spread across launch scripts, custom nodes, workflow JSON and
commit messages, and two of them were silently dropped when a node pack was published.
A future ComfyUI pull, node update or workflow import must not be able to discard them
without someone noticing.

## Check it

```bash
python3 local/check-runtime-baseline.py          # human report, exit 1 on failure
python3 local/check-runtime-baseline.py --json   # for CI or a commit hook
```

The checker is read-only and CPU-only: it reads git revisions, `dist-info` metadata,
file markers, workflow JSON and the running worker's `/proc` argv/env. It never
imports torch and never touches the GPU. A worker that is not running is reported as
`SKIP` for env/arg checks rather than as a failure.

## Baseline

### Hardware and kernel

| Item | Value |
|---|---|
| APU / GPU | Ryzen AI MAX+ PRO 395, Radeon 8060S, gfx1151, RDNA3.5 |
| Memory | 128 GB unified (system RAM and VRAM are the same pool) |
| Kernel | 7.0.0-44-generic |

### Stack

| Component | Pinned value |
|---|---|
| ComfyUI | `58273d2439ecefee61d35f13da213f08113678e8` (v0.47.0) |
| venv | `/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101` |
| Python | 3.13.14 |
| PyTorch | `2.14.0+rocm10.1.0`, HIP 7.16.26385 |
| comfy-kitchen | 0.2.42 |
| comfy-api-proxy | 0.1.6 |

`.venv` (ROCm 7.13) and `.venv-n102` (ROCm 10.2 nightly) exist on the machine. They
are not the baseline. Launching the worker from either one is a deviation, not a
neutral choice.

### Custom nodes and required patches

| Node | Revision / version | Required local patch |
|---|---|---|
| `ComfyUI-DWD-UltraFrame` | `f3eab379` | `dwd_runtime/sol_h3.py` BF16→FP16 boundary cast |
| `comfyui-h3-text-encoders` | `dcb5c502` | none (but see the TE LoRA cost below) |
| `comfyui-piflow` | `f259c78` | none |
| `LTX-2.5-Director` | `17aa8bc3` | `ltx_director_guide.py` IC-LoRA patch |
| `riverfield-nodes` | 1.0.0 | `gemma4_attn.py` must stay imported by `__init__.py` |
| `riverfield-sla-attention` | 1.0.0 | must contain the `native Sol-Attn` marker |
| `riverfield-memory-bridge` | local copy | none |

### Launcher

```text
python main.py --listen 127.0.0.1 --port 8189 --disable-auto-launch \
  --dont-upcast-attention --cache-none \
  --disable-dynamic-vram --disable-pinned-memory
```

```text
HSA_USE_SVM=0
HSA_ENABLE_SDMA=0
PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
```

Forbidden on this machine, each with a recorded failure:

| Setting | Failure |
|---|---|
| unset `HSA_USE_SVM` / `HSA_USE_SVM=1` | kernel SVM livelock → `svm_range_restore_work` hog → ring timeout → reset → desktop lost |
| `HSA_ENABLE_SDMA=1` | SDMA copy hangs |
| `--use-split-cross-attention` | O(tokens²) memory, hundreds of GB at 8 s of H3 |
| DynamicVRAM / comfy-aimdo (default) | silent process death, or OOM with free memory |
| pinned memory | unswappable allocations on an iGPU |
| `--reserve-vram 8` | no benefit on unified memory (dropped the same day it was added) |
| Triton sparse kernel | never returns past ~50k tokens, `ring gfx_0.0.0 timeout` |
| `HSA_OVERRIDE_GFX_VERSION` | wrong ISA target |

## Supported attention configuration

| Layer | Backend | dtype |
|---|---|---|
| DiT linear | `comfy_kitchen` INT8 ConvRot WMMA | INT8 weights, BF16 activations |
| Sparse attention | `comfy_kitchen.sol_attn` (HIP) | **lab-validated: native BF16**; **installed 1.0.0: FP16 cast** |
| Sparse routing | `topk_ratio = 1 − sparsity`, block 64, `tail=True` | — |
| `token_aug` | **lab-validated 256 (128 recommended)**; **installed: 0** | — |
| Dense attention | `comfy_kitchen`; Pytorch/SDPA otherwise | BF16 |
| Gemma 4 (LTX-2.5 TE) | split attention, per-model override | from the model |

Threshold: `min_seq_len=8192`. Below it the SLA node stays dense, which is correct —
at 0.1 MP the sparse path is *slower* (lab: 214.1 s vs 197.5 s).

`tail=False` is not supported: it loses global context (cosine 0.46 vs 0.685).

## Verified workflows

| App | Configuration | Measurement |
|---|---|---|
| `h3-dwd-ultraframe` | 4 refs, 209 f, 640×352 → 1280×704, 3 steps | 1255.2 s (last complete run) |
| `h3-r2v` | single stage, 1 ref, sparsity 0.7 | 648–682 s |
| `h3-studio-director-flash` | REF2VA 864×480, 1337 f, 8 steps, sparsity 0.80 | 4669.5 s, 3.49 s/frame |
| `h3-piflow-t2v` | FL2VA 864×480, 8 steps | 430–460 s |
| `ltx-director` | LTX 22B int8, Gemma 4 12B, 2 refs | 2339–2392 s |
| `ltx-sequential-director` | same, 1 ref, sequential | 856–1022 s |

Workflow invariants enforced by the checker: DWD `dense_backend=comfy_kitchen`,
`dense_steps=""`, `min_seq_len=8192`, DWD sparsity 0.8, r2v sparsity 0.7.

## Known failure signatures

| Signature | Meaning |
|---|---|
| `ring gfx_0.0.0 timeout` + `MES might be in unrecoverable state` + `GPU reset begin!. Source: 3` + `device wedged` | GPU hang; the reset takes gnome-shell/Xwayland with it |
| `CUDA error: unspecified launch failure` (`hipErrorLaunchFailure`) | async surface of a faulted kernel; often in node 14's text encode |
| `svm_range_restore_work [amdgpu] hogged CPU` | SVM livelock, `HSA_USE_SVM=1` |
| history `lost`, no traceback, machine frozen | DynamicVRAM |
| huge GB request / OOM in attention | split attention applied globally |
| DWD decode dtype mismatch | missing `sol_h3.py` boundary cast |

## Deviation policy

1. Any change to ComfyUI, the venv, comfy-kitchen, a custom node or a workflow must run
   `check-runtime-baseline.py` before and after, and the diff of that output belongs in
   the commit message.
2. A deviation is either **documented** (added to `deviationsFromLabValidated` with its
   measured effect) or a **regression** to be fixed. It is never "probably fine".
3. A package republish must be treated as a code change: it is how `token_aug` and the
   BF16 cast disappeared once already. `sla-guard.py` now reads the actual
   implementation (package name and version, sparse path, `tail`, dtype,
   `token_aug`, fallback) and can assert an expected configuration with
   `--expect-dtype` / `--expect-token-aug`.
4. Restoring a lab-validated *setting* is not the same as having validated a *run*.
   Say which one a change is.

## CPU tests are not GPU validation

A green `npm run typecheck` / `npm test` and a green baseline check prove that the
configuration and the parsers are intact. They say nothing about whether a kernel
completes on gfx1151. Runtime claims require an actual authorized run on `:8189`, and
because two identical runs on this box have differed by 16 %, a single-run delta under
~5 % is not evidence.

## Version history

| Version | Date | Change |
|---|---|---|
| 1.0.0 | 2026-12-12 | First baseline: recovers the 2026-10-30 → 2026-12-12 known-good stack, records the `token_aug` / BF16 packaging loss and the 2026-12-12 GPU reset |
| 1.1.0 | 2026-12-12 | Adds the A/B/C configuration split, the vendored 1.0.1 source, the TE LoRA device cache marker and the extended `sla-guard.py` |
