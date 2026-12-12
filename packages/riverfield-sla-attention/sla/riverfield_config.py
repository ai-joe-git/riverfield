"""RiverField sparse-compute configuration for the H3 SLA node.

Two settings are deliberately environment-driven so they can be compared without
editing a published package:

``RIVERFIELD_SLA_SPARSE_DTYPE``
    Dtype of Q/K/V handed to ``comfy_kitchen.sol_attn``.

    * unset / ``native`` (default) - keep whatever dtype the model runs in. On
      this machine that is BF16, and it is the RiverFlash-validated setting.
    * ``fp16`` - the forced downcast shipped in 1.0.0. Kept because it is the
      only path that has been exercised by the production DWD runs so far, so
      it is the control arm of the comparison.
    * ``bf16`` / ``fp32`` - explicit pins, for a controlled A/B.

``RIVERFIELD_SLA_TOKEN_AUG``
    ``token_aug`` passed to Sol-Attn. Default **0** (do not pass the argument).

    The lab measured ``token_aug=256`` as ~9 % slower than 0 at S=39 924 with
    the same max error and cosine, and the published 1.0.0 ran with it omitted.
    It is therefore an independent, opt-in knob and not part of the dtype
    change: enabling one must not silently enable the other.

``tail`` is fixed to ``True``. ``tail=False`` was measured at cosine 0.46 against
dense SDPA (vs 0.685) and is not a supported configuration.
"""
from __future__ import annotations

from typing import Optional

import torch

#: Accepted ``token_aug`` values for sol_attn: 0 or a multiple of 64 up to 256.
TOKEN_AUG_STEP = 64
TOKEN_AUG_MAX = 256

_NATIVE = {"", "native", "none", "auto", "model", "off"}
_DTYPES = {
    "fp16": torch.float16,
    "float16": torch.float16,
    "half": torch.float16,
    "bf16": torch.bfloat16,
    "bfloat16": torch.bfloat16,
    "fp32": torch.float32,
    "float32": torch.float32,
}


def resolve_sparse_dtype(value: Optional[str]) -> Optional[torch.dtype]:
    """Map ``RIVERFIELD_SLA_SPARSE_DTYPE`` to a dtype, or None to keep the model's.

    An unknown value falls back to native rather than raising: a typo in an
    environment variable must not abort a render. Callers that care can inspect
    :func:`describe`.
    """
    key = (value or "").strip().lower()
    if key in _NATIVE:
        return None
    return _DTYPES.get(key)


def resolve_token_aug(value: Optional[str]) -> int:
    """Validate the token augmentation: 0, or a multiple of 64 in [64, 256]."""
    try:
        raw = int(str(value).strip() or 0)
    except (TypeError, ValueError):
        return 0
    if raw <= 0:
        return 0
    if raw > TOKEN_AUG_MAX:
        return TOKEN_AUG_MAX
    return (raw // TOKEN_AUG_STEP) * TOKEN_AUG_STEP


def describe(sparse_dtype: Optional[torch.dtype], token_aug: int, tail: bool = True) -> str:
    """One-line human summary used by the node's startup/sparse log."""
    dtype = "native" if sparse_dtype is None else str(sparse_dtype).replace("torch.", "")
    return f"dtype={dtype} token_aug={token_aug} tail={tail}"
