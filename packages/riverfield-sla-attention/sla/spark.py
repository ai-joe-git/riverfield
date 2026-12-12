"""Spark-Attn style key grouping and skipped-block summaries (experimental).

Ported in idea from Comfy-Org/comfy-kitchen#367 (arXiv 2611.24256) to plain
torch + Triton, so it runs without matrix cores. All tensors are (B, L, H, D).
"""

from __future__ import annotations

import math

import torch
import triton
import triton.language as tl

from .block_map import get_block_map
from .kernel import _KNOWN_GOOD, _gpu_arch, block_sparse_attention

_DIMS = 16            # feature width used for grouping
_BASIS_ROWS = 4096    # rows sampled to estimate the metric
_POWER_ITERS = 8


def _feature_basis(q, k, start):
    """(H, D, r): query-covariance metric x top principal directions of the keys.
    The small factorisations run on the CPU: no GPU linalg library needed."""
    step = max(1, (q.shape[0] - start) // _BASIS_ROWS)
    qs = q[start::step].transpose(0, 1).float()
    ks = k[start::step].transpose(0, 1).float()
    qs = qs - qs.mean(1, keepdim=True)
    m2 = (qs.transpose(1, 2) @ qs / qs.shape[1]).cpu()
    ridge = (1e-3 * m2.diagonal(dim1=1, dim2=2).mean(-1)).clamp_min(1e-12)
    chol = torch.linalg.cholesky_ex(m2 + ridge[:, None, None] * torch.eye(m2.shape[-1]))[0]
    chol = chol.to(q.device)
    xs = torch.nn.functional.normalize(ks @ chol, dim=-1)
    gram = (xs.transpose(1, 2) @ xs).cpu().double()
    vec = torch.linalg.eigh(gram)[1][:, :, -_DIMS:].float().to(q.device)
    return chol @ vec


def _group_one(q, k, start, blk):
    """(H, n) source row (relative to ``start``) per position, for one batch item."""
    S, H, D = k.shape
    n = S - start
    w = _feature_basis(q, k, start)
    r = w.shape[-1]
    feat = torch.empty((H, n, r), device=k.device, dtype=torch.float32)
    for i in range(0, n, 4096):
        part = k[start + i:start + i + 4096].transpose(0, 1).float()
        feat[:, i:i + 4096] = torch.nn.functional.normalize(part @ w, dim=-1)

    # Recursive halving at exact block capacity. Padding slots (index n) always
    # sort last, so only the final block is ragged.
    levels = ((n + blk - 1) // blk - 1).bit_length()
    total = blk << levels
    feat = torch.cat([feat, feat.new_zeros(H, 1, r)], dim=1)
    perm = torch.arange(total, device=k.device).clamp_(max=n).expand(H, total).contiguous()
    for level in range(levels):
        width = total >> level
        x = feat.gather(1, perm[:, :, None].expand(-1, -1, r)).view(-1, width, r)
        live = (perm.view(-1, width) < n)[:, :, None]
        mean = (x * live).sum(1, keepdim=True) / live.sum(1, keepdim=True).clamp(min=1)
        x = (x - mean) * live
        cov = x.transpose(1, 2) @ x
        vec = cov.sum(-1, keepdim=True) + 1e-3 * cov.diagonal(dim1=1, dim2=2)[:, :, None]
        for _ in range(_POWER_ITERS):
            vec = torch.nn.functional.normalize(cov @ vec, dim=1)
        score = (x @ vec)[:, :, 0].masked_fill(~live[:, :, 0], float("inf"))
        perm = perm.view(-1, width).gather(1, score.argsort(1)).view(H, total)
    return perm[:, :n]


def key_order(q, k, start, blk):
    """(B, S, H) int64: source row for each position, or None if nothing to group.
    Rows before ``start`` (rounded up to a block) stay in place."""
    B, S, H, _ = k.shape
    start = (start + blk - 1) // blk * blk
    if S - start <= blk:
        return None
    order = torch.arange(S, device=k.device)[None, :, None].repeat(B, 1, H)
    for b in range(B):
        order[b, start:] = _group_one(q[b], k[b], start, blk).t() + start
    return order


def reorder(x, order):
    return torch.gather(x, 1, order[..., None].expand(-1, -1, -1, x.shape[-1]))


def grouped_attention(q, k, v, order, start, topk_ratio, blkq, blkk,
                      summary=False, **select):
    """Rows from ``start`` on query the regrouped keys. Rows before it (text,
    audio, references) take the ungrouped path unchanged: mixed query blocks
    lose a lot of accuracy against grouped keys. ``start`` is a multiple of
    ``blkk``; ``select`` is passed to ``get_block_map``."""
    out = torch.empty_like(q)
    if start:
        head = q[:, :start].contiguous()
        lut, topk = get_block_map(head, k, topk_ratio, blkq, blkk, **select)
        out[:, :start] = block_sparse_attention(head, k, v, lut, topk, blkq, blkk)
    rows = order[:, start:]
    qg, kg, vg = reorder(q, rows), reorder(k, order), reorder(v, order)
    lut, topk = get_block_map(qg, kg, topk_ratio, blkq, blkk, **select)
    if summary:
        part = block_sparse_attention_tail(
            qg, kg, vg, lut, topk, blkq, blkk, block_summaries(q, kg, vg, blkk))
    else:
        part = block_sparse_attention(qg, kg, vg, lut, topk, blkq, blkk)
    out.scatter_(1, rows[..., None].expand_as(part), part)
    return out


def block_summaries(q, k, v, blk, qk_scale=None):
    """One virtual key/value per key block, built around each head's mean query.

    Returns ``(sk, sv, bias)``: (B, NK, H, D), (B, NK, H, D) and (B, H, NK) with
    the bias in log2 units.
    """
    B, S, H, D = k.shape
    scale = D ** -0.5 if qk_scale is None else qk_scale
    NK = (S + blk - 1) // blk
    anchor = q.mean(dim=1, dtype=torch.float32)                      # (B, H, D)
    sk = torch.empty((B, NK, H, D), device=k.device, dtype=k.dtype)
    sv = torch.empty((B, NK, H, D), device=v.device, dtype=v.dtype)
    bias = torch.empty((B, H, NK), device=k.device, dtype=torch.float32)
    chunk = 32
    for n0 in range(0, NK, chunk):
        n1 = min(NK, n0 + chunk)
        rows = (n1 - n0) * blk
        kc = k[:, n0 * blk:n0 * blk + rows].float()
        vc = v[:, n0 * blk:n0 * blk + rows].float()
        live = kc.shape[1]
        if live < rows:
            kc = torch.nn.functional.pad(kc, (0, 0, 0, 0, 0, rows - live))
            vc = torch.nn.functional.pad(vc, (0, 0, 0, 0, 0, rows - live))
        kc = kc.view(B, n1 - n0, blk, H, D)
        vc = vc.view(B, n1 - n0, blk, H, D)
        s = torch.einsum("bnihd,bhd->bnhi", kc, anchor) * scale
        valid = torch.arange(rows, device=k.device).view(n1 - n0, blk) < live
        s = s.masked_fill(~valid[None, :, None, :], float("-inf"))
        mass = torch.logsumexp(s, dim=-1)                            # (B, n, H)
        w = torch.exp(s - mass[..., None])
        km = torch.einsum("bnhi,bnihd->bnhd", w, kc)
        sk[:, n0:n1] = km.to(k.dtype)
        sv[:, n0:n1] = torch.einsum("bnhi,bnihd->bnhd", w, vc).to(v.dtype)
        first_order = torch.einsum("bnhd,bhd->bnh", km, anchor) * scale
        bias[:, :, n0:n1] = ((mass - first_order) * (1.0 / math.log(2.0))).transpose(1, 2)
    return sk, sv, bias


@triton.jit
def _attn_fwd_tail(
    Q, K, V, qk_scale: tl.constexpr, topk: tl.constexpr, LUT, OS,
    SK, SV, TB,
    H: tl.constexpr, LQ: tl.constexpr, LK: tl.constexpr, NK: tl.constexpr,
    M_BLOCKS: tl.constexpr, D: tl.constexpr,
    BLOCK_M: tl.constexpr, BLOCK_N: tl.constexpr,
):
    idx_m = tl.program_id(0).to(tl.int64)
    idx_bh = tl.program_id(1).to(tl.int64)
    idx_b = idx_bh // H
    idx_h = idx_bh % H
    HD: tl.constexpr = H * D

    q_offset = idx_b * LQ * HD + idx_h * D
    kv_offset = idx_b * LK * HD + idx_h * D
    s_offset = idx_b * NK * HD + idx_h * D
    lut_offset = (idx_bh * M_BLOCKS + idx_m) * topk
    tb_offset = (idx_bh * M_BLOCKS + idx_m) * NK

    offs_m = idx_m * BLOCK_M + tl.arange(0, BLOCK_M)
    offs_n = tl.arange(0, BLOCK_N)
    offs_d = tl.arange(0, D)

    m_i = tl.full([BLOCK_M], -float("inf"), dtype=tl.float32)
    l_i = tl.zeros([BLOCK_M], dtype=tl.float32)
    o_s = tl.zeros([BLOCK_M, D], dtype=tl.float32)

    q = tl.load(Q + q_offset + offs_m[:, None] * HD + offs_d[None, :],
                mask=offs_m[:, None] < LQ, other=0.0)

    # exact pass over the selected blocks
    for block_idx in tl.range(topk):
        idx_n = tl.load(LUT + lut_offset + block_idx).to(tl.int64)
        k_start = idx_n * BLOCK_N
        k_mask = (k_start + offs_n) < LK
        k = tl.load(K + kv_offset + (k_start + offs_n)[None, :] * HD + offs_d[:, None],
                    mask=k_mask[None, :], other=0.0)
        v = tl.load(V + kv_offset + (k_start + offs_n)[:, None] * HD + offs_d[None, :],
                    mask=k_mask[:, None], other=0.0)
        qk = tl.dot(q, k) * (qk_scale * 1.4426950408889634)
        qk = tl.where(k_mask[None, :], qk, float("-inf"))
        new_m = tl.maximum(m_i, tl.max(qk, 1))
        p = tl.math.exp2(qk - new_m[:, None])
        alpha = tl.math.exp2(m_i - new_m)
        o_s = o_s * alpha[:, None]
        o_s += tl.dot(p.to(v.dtype), v)
        l_i = l_i * alpha + tl.sum(p, 1)
        m_i = new_m

    # every other block, as one weighted key each (TB is -inf for selected ones)
    for s_start in range(0, NK, BLOCK_N):
        n = s_start + offs_n
        s_mask = n < NK
        k = tl.load(SK + s_offset + n[None, :] * HD + offs_d[:, None],
                    mask=s_mask[None, :], other=0.0)
        v = tl.load(SV + s_offset + n[:, None] * HD + offs_d[None, :],
                    mask=s_mask[:, None], other=0.0)
        bias = tl.load(TB + tb_offset + n, mask=s_mask, other=-float("inf"))
        qk = tl.dot(q, k) * (qk_scale * 1.4426950408889634) + bias[None, :]
        new_m = tl.maximum(m_i, tl.max(qk, 1))
        p = tl.math.exp2(qk - new_m[:, None])
        alpha = tl.math.exp2(m_i - new_m)
        o_s = o_s * alpha[:, None]
        o_s += tl.dot(p.to(v.dtype), v)
        l_i = l_i * alpha + tl.sum(p, 1)
        m_i = new_m

    o_s = o_s / l_i[:, None]
    tl.store(OS + q_offset + offs_m[:, None] * HD + offs_d[None, :],
             o_s.to(OS.type.element_ty), mask=offs_m[:, None] < LQ)


def block_sparse_attention_tail(q, k, v, lut, topk, BLOCK_M, BLOCK_N, summaries,
                                qk_scale=None):
    """``kernel.block_sparse_attention`` plus the skipped-block summaries."""
    B, LQ, H, D = q.shape
    LK = k.shape[1]
    scale = D ** -0.5 if qk_scale is None else qk_scale
    sk, sv, bias = summaries
    NK = sk.shape[1]
    M_BLOCKS = triton.cdiv(LQ, BLOCK_M)
    tb = bias[:, :, None, :].repeat(1, 1, M_BLOCKS, 1)
    tb.scatter_(-1, lut.long(), float("-inf"))
    out = torch.empty_like(q)
    warps, stages = _KNOWN_GOOD.get((BLOCK_M, BLOCK_N, D, _gpu_arch()), (4, 2))
    _attn_fwd_tail[(M_BLOCKS, B * H)](
        q, k, v, scale, topk, lut, out, sk, sv, tb,
        H, LQ, LK, NK, M_BLOCKS, D, BLOCK_M, BLOCK_N,
        num_warps=warps, num_stages=stages,
    )
    return out
