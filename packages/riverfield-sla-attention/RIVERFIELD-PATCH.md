# RiverField fork — authoritative configuration notes

Fork of `patientx/comfyui-h3-sla-attention-rocm` maintained by RiverField.
This file is the single source of truth for the settings below; the README
documents upstream behaviour and may not match.

## Why the fork exists

`sla/patch.py` routes sparse attention through `comfy_kitchen.sol_attn` (native
HIP) instead of the Triton kernels in `sla/kernel.py` and `sla/spark.py`.

On gfx1151 (Strix Halo) both Triton kernels stop returning on long packed
sequences (~50k tokens): the GPU wedges, the kernel logs `ring gfx_0.0.0
timeout`, the ring is reset, and the reset kills gnome-shell. Sol-Attn performs
the same block top-k routing in HIP and does not wedge.

The node ids, inputs and outputs are unchanged, so workflows using
`H3SLAAttentionROCM` keep working without migration.

## Sparse-call configuration (1.0.1)

| Setting | Value | Why |
|---|---|---|
| `tail` | `True` | `tail=False` measured cosine 0.46 vs dense SDPA (0.685 with `tail=True`). Not supported. |
| sparse dtype | **native (model dtype)** by default | RiverFlash-validated. Avoids a ~3.1 GB transient at S≈72k and the FP16 exponent-range risk. |
| sparse dtype override | `RIVERFIELD_SLA_SPARSE_DTYPE=fp16` | Reproduces 1.0.0 exactly; the control arm for the comparison. `bf16` / `fp32` also accepted. |
| `token_aug` | **0 (argument omitted)** by default | Independent knob. The lab measured `token_aug=256` as ~9 % slower than 0 at S=39 924 with identical max error and cosine. |
| `token_aug` override | `RIVERFIELD_SLA_TOKEN_AUG=128` (or 256) | Opt-in only. Never implied by the dtype choice. |
| `sink_blocks` | audio/text prefix blocks when `protect_audio` is on | unchanged |
| fallback | Triton on exception | safety net only; that path can still wedge the GPU |

Resolution and validation live in `sla/riverfield_config.py`; the resolved
values are printed once at install and once at the first sparse dispatch
(`... | sparse=dtype=... token_aug=... tail=True`).

## Reconciliation of earlier documentation

Historical documents disagreed about the same call:

| Location (historical) | `tail` | `token_aug` |
|---|---|---|
| upstream `README.md` | `False` | 256 |
| `INSTALL-LOCAL.md` (Riverfield repo) | `True` | 128 |
| installed `sla/patch.py` 1.0.0 | `True` | omitted (0) |
| `local/patch-h3-sla-solattn.py` (deleted 2026-12-03) | `False` | 0 |

Only the `tail=True` column was ever validated. `token_aug` was never part of
the shipped package, and the "native bf16 / token_aug=256" commit message in the
application repository described a change that lived only in the lab copy.
1.0.1 resolves the ambiguity by making both settings explicit and observable.

## Behaviour

- The sparse call runs at the dtype the model already uses. No upcast, no
  downcast, no extra allocation.
- `sink_blocks` keeps the audio/text prefix blocks exactly attended.
- If `sol_attn` is unavailable or raises, the node logs a warning and falls back
  to the Triton path. That path can still wedge the GPU, so the fallback is a
  safety net, not an intended mode.

## Validation status

1.0.1 contains **no GPU-validated run yet**. The code change is a return to the
RiverFlash-validated *setting*, not to a validated *run* at the DWD two-stage
209-frame shape. `docs/runtime-baseline-gfx1151.md` records this as configuration
C, not as the production baseline.

Upstream is unchanged otherwise. Rebase on upstream when it moves.
