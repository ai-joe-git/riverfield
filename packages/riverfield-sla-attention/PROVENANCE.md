# Provenance

This directory is the canonical RiverField source for the `riverfield-sla-attention`
package. It exists because the published 1.0.0 artifact silently dropped two
laboratory settings (see `RIVERFIELD-PATCH.md`), and because an untracked local
laboratory must not be the only copy of validated engineering.

## Base

Verbatim snapshot of the package installed on this machine as
`riverfield-sla-attention` **1.0.0** (registry artifact
`https://cdn.comfy.org/ai-joe-git/riverfield-sla-attention/1.0.0/node.zip`,
installed 2026-12-03, from `ai-joe-git/comfyui-h3-sla-attention-rocm`), minus
`__pycache__`, `.tracking` and the local `sla/patch.py.orig-riverfield-diag`
backup.

## Local changes carried on top of 1.0.0

| File | Change |
|---|---|
| `sla/riverfield_config.py` | new: env-driven dtype/`token_aug` resolution |
| `sla/patch.py` | dtype default `float16` → native; `token_aug` knob (default 0); `sparse=` in the install and first-dispatch log lines |
| `pyproject.toml` | version `1.0.0` → `1.0.1` |
| `RIVERFIELD-PATCH.md` | rewritten as the authoritative configuration record |
| `sla/patch.py` | pre-existing 1.0.0 content already included the RiverField Sol-Attn patch, diagnostics and the S-axis fix |

## Not in this directory

- The ComfyUI installation itself, model weights and any GPU state.
- The RiverFlash laboratory copy that validated native BF16 / `token_aug=256`;
  it is preserved read-only in `lab/riverflash-h3/nodes/` for comparison.

## Rules

1. Every release must keep `RIVERFIELD-PATCH.md` and
   `sla/riverfield_config.py` in sync; the runtime baseline checker reads the
   installed package and flags drift.
2. Do not install this directory into the production runtime until
   `docs/runtime-baseline-gfx1151.md` records it as validated.
3. `restore-comfy.sh` still installs 1.0.0 from the registry. Pointing it at this
   directory is a deliberate, separate step.
