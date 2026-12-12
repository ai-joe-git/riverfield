# RiverFlash lab-only: dispatch the H3 INT8 convrot projections to the
# H3-specialised engine kernel (research/libh3gemm.so, built from
# research/strix-halo-engine-lab/src/h3/gemm) instead of comfy-kitchen's
# 128x128 WMMA tile.  Off unless RIVERFLASH_H3GEMM=1.
#
#   RIVERFLASH_H3GEMM=1        swap the plain convrot-256 bf16 path
#   RIVERFLASH_H3GEMM_LOG=1    log every intercepted call (pass-through safe)
#
# Only the exact case the engine kernel covers is taken over: bf16 in/out,
# convrot 256, per-channel weight scale, no bias / input_act / residual,
# k % 256 == 0 and n % 256 == 0.  Everything else falls through untouched.
import atexit
import ctypes
import os
from collections import Counter

import torch

_LIB = os.environ.get("RIVERFLASH_H3GEMM_LIB", "/home/zardoz/riverflash-h3-lab/research/libh3gemm.so")
_SWAP = os.environ.get("RIVERFLASH_H3GEMM", "0") == "1"
_LOG = os.environ.get("RIVERFLASH_H3GEMM_LOG", "0") == "1"
_stats = Counter()
_swapped = 0
_scratch = {}
# Per-shape allowlist ("21504x5376,28672x5376"); empty = every eligible call.
# The engine kernel is faster than comfy-kitchen on the wide projections and
# slower on the narrow out-proj at production row counts.
_SHAPES = {
    tuple(int(v) for v in part.lower().split("x"))
    for part in (os.environ.get("RIVERFLASH_H3GEMM_SHAPES", "") or "").split(",")
    if part
}
_LIBH = None


_STATS_PATH = os.environ.get("RIVERFLASH_H3GEMM_STATS", "/tmp/opencode/riverflash-h3gemm-stats.txt")


def _dump_stats():
    if not (_LOG or _swapped):
        return
    try:
        os.makedirs(os.path.dirname(_STATS_PATH), exist_ok=True)
        with open(_STATS_PATH, "w") as f:
            f.write(f"swapped={_swapped}\n")
            for key, count in _stats.most_common(40):
                f.write(f"{key} x{count}\n")
    except Exception:
        pass


def _libh():
    global _LIBH
    if _LIBH is None:
        lib = ctypes.CDLL(_LIB)
        lib.h3_gemm_launch.restype = ctypes.c_int
        lib.h3_gemm_launch.argtypes = [ctypes.c_void_p] * 4 + [ctypes.c_uint32] * 3 + [ctypes.c_void_p]
        _LIBH = lib
    return _LIBH


def _row_major(q: torch.Tensor, tiled: bool) -> torch.Tensor:
    """comfy-kitchen's resident B order [n/256][k/64][256][64] -> [n][k]."""
    if not tiled:
        return q
    n, k = q.shape
    key = (n, k, q.device.index)
    buf = _scratch.get(key)
    if buf is None:
        buf = torch.empty((n, k), dtype=torch.int8, device=q.device)
        _scratch[key] = buf
    buf.copy_(q.view(n // 256, k // 64, 256, 64).transpose(1, 2).reshape(n, k))
    return buf


def _eligible(x, weight, weight_scale, bias, out_dtype, convrot, convrot_groupsize,
              input_act, residual) -> bool:
    return (
        convrot
        and convrot_groupsize == 256
        and weight.dtype == torch.int8
        and weight.dim() == 2
        and x.dtype == torch.bfloat16
        and out_dtype == torch.bfloat16
        and bias is None
        and input_act is None
        and residual is None
        and weight.shape[0] % 256 == 0
        and weight.shape[1] % 256 == 0
        and x.shape[-1] == weight.shape[1]
        and (weight_scale.numel() == 1 or weight_scale.numel() == weight.shape[0])
        and x.is_cuda
    )


def _run(x, weight, weight_scale, weight_tiled):
    global _swapped
    n, k = weight.shape
    orig = x.shape
    x2d = x.reshape(-1, k)
    if not x2d.is_contiguous():
        x2d = x2d.contiguous()
    m = x2d.shape[0]
    w_row = _row_major(weight, weight_tiled)
    ws = weight_scale.reshape(-1).to(torch.float32)
    if not ws.is_contiguous():
        ws = ws.contiguous()
    if ws.numel() == 1:
        ws = ws.expand(n).contiguous()
    out = torch.empty((m, n), dtype=torch.bfloat16, device=x.device)
    stream = torch.cuda.current_stream(x.device).cuda_stream
    rc = _libh().h3_gemm_launch(
        ctypes.c_void_p(x2d.data_ptr()), ctypes.c_void_p(out.data_ptr()),
        ctypes.c_void_p(w_row.data_ptr()), ctypes.c_void_p(ws.data_ptr()),
        m, n, k, ctypes.c_void_p(stream),
    )
    if rc != 0:
        raise RuntimeError(f"h3_gemm_launch rc={rc} m={m} n={n} k={k}")
    _swapped += 1
    _stats[(m, n, k)] += 1
    if _swapped % 25 == 0:
        _dump_stats()
    return out.reshape(*orig[:-1], n)


def install():
    import comfy_kitchen
    from comfy_kitchen.backends import hip as hip_backend

    original = hip_backend.int8_linear

    def int8_linear(x, weight, weight_scale, bias=None, out_dtype=torch.bfloat16,
                    convrot=False, convrot_groupsize=256, input_act=None,
                    input_act_weight=None, input_act_eps=0.0, residual=None,
                    residual_scale=None, weight_tiled=False):
        if _LOG:
            _stats[("call", int(convrot), int(weight_tiled), tuple(weight.shape))] += 1
            if sum(_stats.values()) % 25 == 0:
                _dump_stats()
        shape_ok = not _SHAPES or (weight.shape[0], weight.shape[1]) in _SHAPES
        if (_SWAP and shape_ok
                and _eligible(x, weight, weight_scale, bias, out_dtype, convrot,
                              convrot_groupsize, input_act, residual)):
            try:
                return _run(x, weight, weight_scale, weight_tiled)
            except Exception as exc:  # never take a run down: fall back and say so
                print(f"[riverflash-h3gemm] fallback after {exc!r}", flush=True)
        return original(
            x, weight, weight_scale, bias, out_dtype, convrot, convrot_groupsize,
            input_act=input_act, input_act_weight=input_act_weight,
            input_act_eps=input_act_eps, residual=residual,
            residual_scale=residual_scale, weight_tiled=weight_tiled,
        )

    hip_backend.int8_linear = int8_linear
    comfy_kitchen.int8_linear = int8_linear
    if hasattr(comfy_kitchen, "backends") and hasattr(comfy_kitchen.backends, "hip"):
        comfy_kitchen.backends.hip.int8_linear = int8_linear

    # Log-only probe: every comfy-kitchen INT8 GEMM ends in this op, so the
    # counter shows which calls the int8_linear hook above does not reach.
    if _LOG and hasattr(hip_backend, "_C") and hasattr(hip_backend._C, "int8_gemm_a_tiled128"):
        original_gemm = hip_backend._C.int8_gemm_a_tiled128

        def int8_gemm_a_tiled128(*args):
            try:
                _stats[("_C.tiled128", int(args[7]), int(args[8]), int(args[9]))] += 1
            except Exception:
                _stats[("_C.tiled128", "?", 0, 0)] += 1
            return original_gemm(*args)

        hip_backend._C.int8_gemm_a_tiled128 = int8_gemm_a_tiled128
    # TensorWiseINT8Layout.linear_input_act resolves ck.int8_linear at call time;
    # int8_linear_tiled_weight is bound at import, so patch it too.
    if hasattr(hip_backend, "int8_linear_tiled_weight"):
        def int8_linear_tiled_weight(x, weight, weight_scale, bias=None,
                                     out_dtype=torch.bfloat16, **kwargs):
            return int8_linear(x, weight, weight_scale, bias, out_dtype,
                               weight_tiled=True, **kwargs)
        hip_backend.int8_linear_tiled_weight = int8_linear_tiled_weight
        comfy_kitchen.int8_linear_tiled_weight = int8_linear_tiled_weight

    print(f"[riverflash-h3gemm] installed (swap={_SWAP} log={_LOG} lib={_LIB})", flush=True)


@atexit.register
def _report():
    _dump_stats()
    if _swapped or _LOG:
        print(f"[riverflash-h3gemm] swapped calls={_swapped}", flush=True)
        for key, count in _stats.most_common(24):
            print(f"[riverflash-h3gemm]   {key} x{count}", flush=True)


install()
