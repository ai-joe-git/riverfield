#!/usr/bin/env python3
"""Add opt-in attention-dispatch diagnostics to the installed H3 SLA node.

The BackendLogTap can see the SLA summary, but an entirely dense stage only
prints the generic "patch installed but never invoked" warning. This patch
logs one line per distinct stage/configuration at the real dispatch boundary:
actual S, q/k/v dtypes, selected backend, dense/sparse, reason, min_seq_len,
effective dense-step/layer policies, dtype conversion and upcast state.
It is enabled only by RIVERFIELD_SLA_DIAG=1; with the variable unset the
helper returns before doing any work. Shapes/dtypes are metadata only: there
is no .item(), no .cpu() and no device synchronization.

Idempotent, with a .orig-riverfield-diag backup. Usage:

    python3 local/patch-sla-diagnostics.py [path-to-ComfyUI]
    RESTART ComfyUI before the next authorized generation.
"""
from __future__ import annotations

import sys
from pathlib import Path

DEFAULT_COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
NODE_DIR = "custom_nodes/riverfield-sla-attention"
PATCH_PY = Path("sla/patch.py")
MARKER = "# ---- RiverField attention diagnostics (opt-in) ----"

HELPER = MARKER + '''
_RIVERFIELD_DIAG = os.environ.get("RIVERFIELD_SLA_DIAG") == "1"
_RIVERFIELD_DIAG_SEEN = set()


def _riverfield_diag(state, q, k, v, mode, reason, backend, min_seq_len,
                     dense_layers, orig_dtype=None):
    """One line per distinct stage/configuration; metadata only, no GPU sync."""
    if not _RIVERFIELD_DIAG:
        return
    if q is None or q.ndim != 4 or q.shape[-1] != _H3_HEAD_DIM:
        return
    # Sparse q is B,T,H,D; dense q is B,H,T,D. The token axis is not always shape[2].
    seq = int(q.shape[1]) if mode == "sparse" else int(q.shape[2])
    def _dt(t):
        return "-" if t is None else str(t.dtype).replace("torch.", "")
    dtypes = (_dt(q), _dt(k), _dt(v))
    dense_steps = state.get("_riverfield_dense_steps") or []
    dense_last = int(state.get("_riverfield_dense_last_steps", 0))
    layers = sorted(dense_layers or [])
    step = "%s/%s" % (state.get("step", 0), state.get("n_steps", 0))
    converted = "yes" if orig_dtype is not None and orig_dtype != q.dtype else "no"
    upcast = "external-input" if (orig_dtype or q.dtype) == torch.float32 else "not-applied-by-node"
    key = (seq, dtypes, mode, reason, backend, int(min_seq_len), tuple(dense_steps),
           dense_last, tuple(layers), converted, upcast, step)
    if key in _RIVERFIELD_DIAG_SEEN:
        return
    if len(_RIVERFIELD_DIAG_SEEN) >= 64:
        _RIVERFIELD_DIAG_SEEN.clear()
    _RIVERFIELD_DIAG_SEEN.add(key)
    log.info(
        "[H3Utils][diag] S=%d q=%s k=%s v=%s backend=%s mode=%s reason=%s "
        "min_seq_len=%d dense_steps=%s dense_last_steps=%d dense_layers=%s "
        "step=%s converted=%s upcast=%s patch=sla.patch model=%s",
        seq, dtypes[0], dtypes[1], dtypes[2], backend or "unknown", mode,
        reason.replace(" ", "_"), int(min_seq_len), ",".join(str(x) for x in dense_steps) or "-",
        dense_last, ",".join(str(x) for x in layers) or "-", step, converted, upcast,
        state.get("backend") or "?",
    )
# ---- end RiverField attention diagnostics ----
'''

REPLACEMENTS: list[tuple[str, str]] = [
    # 1. helper after the sparse-compute dtype constant
    (
        "_SPARSE_COMPUTE_DTYPE = torch.float16\n\n# Dense-path backend candidates",
        "_SPARSE_COMPUTE_DTYPE = torch.float16\n\n" + HELPER + "\n# Dense-path backend candidates",
    ),
    # 2. dense() logs before calling the dense backend
    (
        '''        def dense():
            state["dense"] += 1
            call = dense_fn or func
            if state["dense_backend"] is None:
                state["dense_backend"] = getattr(call, "__name__", repr(call))
            return call(q, k, v, heads, mask=mask, attn_precision=attn_precision,
                        skip_reshape=skip_reshape,
                        skip_output_reshape=skip_output_reshape, **kwargs)''',
        '''        def dense():
            state["dense"] += 1
            call = dense_fn or func
            if state["dense_backend"] is None:
                state["dense_backend"] = getattr(call, "__name__", repr(call))
            if _RIVERFIELD_DIAG:
                _riverfield_diag(state, q, None, None, "dense",
                                 state.get("_riverfield_dense_reason", "unknown"),
                                 state.get("dense_backend") or "auto",
                                 min_seq_len, dense_layers)
            return call(q, k, v, heads, mask=mask, attn_precision=attn_precision,
                        skip_reshape=skip_reshape,
                        skip_output_reshape=skip_output_reshape, **kwargs)''',
    ),
    # 3. classify every dense fall-through before returning
    (
        '''        if (
            not main_attn
            or q.dtype not in _OK_DTYPES
            or to.get("_h3sla_dense", False)
        ):
            return dense()

        if layer in dense_layers:
            state["map_dense"] += 1
            return dense()''',
        '''        if (
            not main_attn
            or q.dtype not in _OK_DTYPES
            or to.get("_h3sla_dense", False)
        ):
            if not main_attn:
                if not (skip_reshape and mask is None and q.ndim == 4 and q.shape[-1] == _H3_HEAD_DIM):
                    state["_riverfield_dense_reason"] = "not_packed_h3_attention"
                elif q.shape[2] < min_seq_len:
                    state["_riverfield_dense_reason"] = "below_min_seq_len"
                else:
                    state["_riverfield_dense_reason"] = "attention_guard"
            elif q.dtype not in _OK_DTYPES:
                state["_riverfield_dense_reason"] = "dtype_not_supported:%s" % q.dtype
            else:
                state["_riverfield_dense_reason"] = "dense_step_policy"
            return dense()

        if layer in dense_layers:
            state["map_dense"] += 1
            state["_riverfield_dense_reason"] = "dense_layer_map"
            return dense()''',
    ),
    # 4. sparse Sol-Attn dispatch
    (
        '''                out = comfy_kitchen.sol_attn(
                    qb, kb, vb,
                    scale=None,
                    topk_ratio=topk_ratio,
                    tail=True,
                    sink_blocks=sink_sol,
                )''',
        '''                if _RIVERFIELD_DIAG:
                    _riverfield_diag(state, qb, kb, vb, "sparse", "sol_attn",
                                     "comfy_kitchen.sol_attn", min_seq_len,
                                     dense_layers, orig_dtype=orig_dtype)
                out = comfy_kitchen.sol_attn(
                    qb, kb, vb,
                    scale=None,
                    topk_ratio=topk_ratio,
                    tail=True,
                    sink_blocks=sink_sol,
                )''',
    ),
    # 5. Triton fallback
    (
        '''            except Exception as _sol_error:  # noqa: BLE001
                log.warning(
                    "[H3Utils] SLA: sol_attn unavailable (%s); falling back to "
                    "the Triton kernel -- this is the path that can wedge the GPU",
                    _sol_error,
                )
                if order is None:''',
        '''            except Exception as _sol_error:  # noqa: BLE001
                log.warning(
                    "[H3Utils] SLA: sol_attn unavailable (%s); falling back to "
                    "the Triton kernel -- this is the path that can wedge the GPU",
                    _sol_error,
                )
                if _RIVERFIELD_DIAG:
                    _riverfield_diag(state, qb, kb, vb, "sparse",
                                     "sol_attn_error:%s" % _sol_error, "triton",
                                     min_seq_len, dense_layers, orig_dtype=orig_dtype)
                if order is None:''',
    ),
    # 6. kernel exception path
    (
        '''            if state["failed"] is None:
                state["failed"] = "%s: %s" % (exc.__class__.__name__, exc)
                # NOTE: bumped from log.debug -- was silently discarded at
                # default logging level, hiding kernel failures behind the
                # generic "never invoked" summary. Local addition.
                log.warning("[H3Utils] SLA kernel failed", exc_info=True)
            return dense()''',
        '''            if state["failed"] is None:
                state["failed"] = "%s: %s" % (exc.__class__.__name__, exc)
                # NOTE: bumped from log.debug -- was silently discarded at
                # default logging level, hiding kernel failures behind the
                # generic "never invoked" summary.
                log.warning("[H3Utils] SLA kernel failed", exc_info=True)
            state["_riverfield_dense_reason"] = "kernel_exception:%s" % state["failed"]
            return dense()''',
    ),
    # 7. expose the effective policy on the shared state
    (
        '''    state = _new_state()
    patched = model.clone()''',
        '''    state = _new_state()
    state["_riverfield_dense_steps"] = sorted(dense_step_set)
    state["_riverfield_dense_last_steps"] = int(dense_last_steps)
    patched = model.clone()''',
    ),
]


def main() -> int:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_COMFY
    patch_py = root / NODE_DIR / PATCH_PY
    if not patch_py.is_file():
        print(f"absent : {patch_py}")
        return 1
    text = patch_py.read_text()
    if MARKER in text:
        print("déjà patché : diagnostics")
        return 0
    backup = patch_py.with_name(patch_py.name + ".orig-riverfield-diag")
    if not backup.exists():
        backup.write_text(text)
    for old, new in REPLACEMENTS:
        if text.count(old) != 1:
            print(f"motif introuvable ou ambigu ({text.count(old)}) : {old.splitlines()[0][:80]}")
            return 1
        text = text.replace(old, new, 1)
    patch_py.write_text(text)
    print(f"patché : {patch_py}")
    print(f"sauvegarde : {backup}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
