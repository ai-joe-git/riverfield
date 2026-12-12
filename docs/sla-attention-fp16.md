# H3 SLA sparse-compute dtype: package history

The installed `riverfield-sla-attention` 1.0.0 still contains:

```python
_SPARSE_COMPUTE_DTYPE = torch.float16
```

This is a deliberate local addition by the upstream node author, not a
comfy-kitchen requirement. History from
`ai-joe-git/comfyui-h3-sla-attention-rocm`:

| commit | date | change |
|---|---|---|
| `00d95f3` | 2026-08-21 | Added `_OK_DTYPES` float32 and `_SPARSE_COMPUTE_DTYPE = torch.float16`; rationale: RDNA2 has no native matrix-core acceleration and fp16 measured ~2x bf16 throughput. The module comment explicitly says to adjust it per hardware or set it to `None` to leave Q/K/V alone. |
| `8b13d60` | 2026-08-26 | Kept the FP16 cast while merging dense-backend, dense-step, `disable_fp16_accum` and motion-stabilization features. |
| `ce4edf0` | 2026-11-29 | Set `enable_dense_layers=False` and `dense_layers="22,24,31-36,38-42,49"` (the list that the DWD workflows mistakenly carry in `dense_steps`). |
| `b03ca45` | 2026-12-03 | Routed the sparse path through `comfy_kitchen.sol_attn` (HIP). The Sol-Attn patch kept the existing FP16 cast; it added no BF16 requirement and still falls back to the old Triton path on error. |
| `a779d88` | — | Published the package as `riverfield-sla-attention` 1.0.0. |

There is no `token_aug` history in the package. `comfy_kitchen.sol_attn`
itself accepts `token_aug` (0 or a multiple of 64 up to 256), but the
RiverField Sol-Attn patch does not pass it, so the effective value is 0. The
historical RiverField commit `5fa48f118` claims “token_aug 256” and “native
bf16,” but its diff only changed the app/workflow sparsity; neither change
was implemented in the installed node. The claim is therefore not effective
in this installation.

## Is BF16 supported by the installed comfy-kitchen?

`comfy_kitchen` 0.2.42 `sol_attn` documents: “The fused backends take
bfloat16 or float16; head_dim is fixed at 128.” BF16 is a supported input
dtype. No later compatibility fix in the package history specifically
requires FP16.

## Cost of the forced conversion

The `.to(torch.float16)` calls allocate new Q/K/V tensors for the sparse call,
then cast the output back. For the high-resolution stage at `S=72 338`,
`H=56`, `D=128`:

- one tensor: `72 338 × 56 × 128 × 2 B ≈ 1.03 GB`
- three tensors: `≈ 3.1 GB` transient per attention dispatch, plus the
  cast-back output and allocator-cache retention.

There is no GPU synchronization, but the allocations are real and can add
GTT pressure/fragmentation on the 128 GB unified-memory machine.

## Numerical position

FP16 has a narrower exponent range than BF16. The sparse kernel’s softmax
accumulates in FP32 internally, but raw QK logits and V values are not
range-checked before the cast (the module’s own note warns about
NaN/overflow). BF16 is numerically safer for large activations, at the cost
of the measured throughput difference on RDNA2. On gfx1151 the tradeoff has
not been measured by Riverfield.

## Decision

Do not remove the FP16 conversion blindly. `local/bench-sla-dtype.py` is a
standalone, explicitly gated benchmark for representative `S=17408`, `32768`
and `72338`, `H=56`, `D=128` shapes. It compares:

- A: BF16 Q/K/V → FP16 cast → `sol_attn` → BF16 cast-back (current path)
- B: native BF16 Q/K/V → `sol_attn`

It measures kernel time, end-to-end time including conversions, peak
allocated/reserved memory, NaN/Inf and the A-vs-B numerical delta. It checks
free memory before each shape and stops on the first error. It is plan-only
unless `--execute` is passed. `token_aug=256` is a separate run
(`--token-aug 256`), not combined with the dtype comparison. The DWD decoder
boundary cast (BF16 DiT features → FP16 `norm_out` weights) is independent
and stays.
