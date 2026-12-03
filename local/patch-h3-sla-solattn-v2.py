#!/usr/bin/env python3
"""Remplacer les kernels Triton du nœud H3 SLA par Sol-Attn (comfy-kitchen, HIP).

Version 2 : adaptée au nœud `comfyui-h3-sla-attention-rocm` 3d64bec (29/11/2026), qui a
changé la signature de `get_block_map` et ajouté `sla/spark.py` (`grouped_attention`).
La v1 (`local/patch-h3-sla-solattn.py`) ne trouve plus son motif sur ce nœud.

Pourquoi : sur gfx1151, les deux kernels Triton (`kernel.block_sparse_attention` et
`spark.grouped_attention`) ne rendent jamais la main dès que la séquence packée dépasse
~50k tokens. Le GPU est bloqué, le noyau logue `ring gfx_0.0.0 timeout`, réinitialise le
ring, et ce reset tue gnome-shell — d'où la déconnexion de la session.

comfy_kitchen.sol_attn fait le même routage top-k par blocs en kernel HIP natif.

Le patch est idempotent, laisse une sauvegarde `sla/patch.py.orig-v2` et garde un repli
vers le chemin Triton si sol_attn refuse de s'exécuter.

    revenir en arrière :  cp sla/patch.py.orig-v2 sla/patch.py

Usage : python local/patch-h3-sla-solattn-v2.py [chemin-du-ComfyUI]
"""
from __future__ import annotations

import sys
from pathlib import Path

DEFAULT_COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
NODE_DIR = "custom_nodes/comfyui-h3-sla-attention-rocm"
MARKER = "RiverField local patch v2: native Sol-Attn"

OLD = '''            if order is None:
                out = block_sparse_attention(qb, kb, vb, lut, topk, blkq, blkk)
            else:
                out = grouped_attention(
                    qb, kb, vb, order, start, topk_ratio, blkq, blkk,
                    summary=key_grouping == "group+summary",
                    protect_upto=prefix, protect_ranges=protected_ranges,
                    reference_ranges=reference_ranges,
                    reference_sparsity=reference_sparsity)
'''

NEW = '''            # ---- RiverField local patch v2: native Sol-Attn instead of Triton ----
            # Both Triton kernels (kernel.block_sparse_attention and
            # spark.grouped_attention) wedge gfx1151 once the packed sequence
            # grows past roughly 50k tokens: the dispatch never retires, the
            # kernel logs "ring gfx_0.0.0 timeout" and the ring reset kills the
            # desktop session. comfy-kitchen ships the same SLA-style top-k
            # routing as a native HIP kernel. Same sparsity, no Triton.
            try:
                import comfy_kitchen

                nk_sol = max(1, (int(kb.shape[1]) + blkk - 1) // blkk)
                sink_sol = (
                    [0, min(nk_sol, (prefix + blkk - 1) // blkk)]
                    if prefix > 0 else None
                )
                if not getattr(comfy_kitchen.sol_attn, "_riverfield_logged", False):
                    log.info(
                        "[H3Utils] SLA: sparse path = sol_attn (comfy-kitchen HIP), "
                        "tail=True -- Triton kernel bypassed"
                    )
                    comfy_kitchen.sol_attn._riverfield_logged = True
                out = comfy_kitchen.sol_attn(
                    qb, kb, vb,
                    scale=None,
                    topk_ratio=topk_ratio,
                    tail=True,
                    sink_blocks=sink_sol,
                )
            except Exception as _sol_error:  # noqa: BLE001
                log.warning(
                    "[H3Utils] SLA: sol_attn unavailable (%s); falling back to "
                    "the Triton kernel -- this is the path that can wedge the GPU",
                    _sol_error,
                )
                if order is None:
                    out = block_sparse_attention(qb, kb, vb, lut, topk, blkq, blkk)
                else:
                    out = grouped_attention(
                        qb, kb, vb, order, start, topk_ratio, blkq, blkk,
                        summary=key_grouping == "group+summary",
                        protect_upto=prefix, protect_ranges=protected_ranges,
                        reference_ranges=reference_ranges,
                        reference_sparsity=reference_sparsity)
            # ---- end RiverField local patch v2 ----------------------------------
'''


def main() -> int:
    root = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_COMFY
    patch_py = root / NODE_DIR / "sla" / "patch.py"
    if not patch_py.is_file():
        print(f"absent : {patch_py}")
        return 1

    text = patch_py.read_text()
    if MARKER in text:
        print("déjà patché (v2)")
        return 0
    if OLD not in text:
        print("motif introuvable — le nœud a encore changé, patch v2 à revoir")
        return 1

    backup = patch_py.with_name("patch.py.orig-v2")
    if not backup.exists():
        backup.write_text(text)
    patch_py.write_text(text.replace(OLD, NEW, 1))
    print(f"patché    : {patch_py}")
    print(f"sauvegarde: {backup}")
    print("relancer ComfyUI pour recharger le module.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
