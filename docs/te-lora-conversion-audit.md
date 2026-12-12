# Text encoder: the per-forward LoRA conversion

Audit date: 2026-12-12. Read-only; no GPU work.

## 1. The exact traceback

Recovered verbatim from the backend log of job `20261212-145954180-6ffc`
(2026-12-12 15:10:14 UTC), stored whole in
`out/forensics/it006/te-lora/6ffc-traceback.txt`:

```text
[ERROR] !!! Exception during processing !!! CUDA error: unspecified launch failure
  File "ComfyUI/execution.py", line 571, in execute
  ...
  File "ComfyUI/comfy_extras/nodes_minimax_h3.py", line 378, in execute
    cond = clip.encode_from_tokens_scheduled(tokens)
  File ".../comfyui-h3-text-encoders/nodes.py", line 1130, in _wrapped_sched
    cond = orig_sched(*args, **kwargs)
  File "ComfyUI/comfy/sd.py", line 357, in encode_from_tokens_scheduled
  File "ComfyUI/comfy/sd.py", line 428, in encode_from_tokens
  File "ComfyUI/comfy/sd1_clip.py", line 310, in encode
  File "ComfyUI/comfy/text_encoders/qwen35.py", line 921, in forward
  File "ComfyUI/comfy/text_encoders/llama.py", line 1249, in forward
  File "ComfyUI/comfy/text_encoders/llama.py", line 1169, in forward
    comfy.model_prefetch.prefetch_queue_pop(...)
  File "ComfyUI/comfy/text_encoders/llama.py", line 1155, in core
  File "ComfyUI/comfy/text_encoders/qwen35.py", line 583, in forward
    x = torch.add(x, self.mlp(x, norm=self.post_attention_layernorm), out=output)
  File "ComfyUI/comfy/text_encoders/llama.py", line 890, in forward
    return self.down_proj(self.activation(self.gate_proj(x)) * self.up_proj(x))
  File ".../comfyui-h3-text-encoders/nodes.py", line 242, in _hook
    a_dev = a_t.to(device=x.device, dtype=x.dtype)
torch.AcceleratorError: CUDA error: unspecified launch failure
```

**This does not prove the hook caused the fault.** `nodes.py:242` is simply the
first HIP call after the asynchronous error; the kernel log shows the real event
at 15:10:33 (`MES might be in unrecoverable state`, `GPU reset begin!. Source: 3`,
`device wedged`). Any CUDA call in that stack would have reported it. The
traceback proves the hook was *executing*, nothing more.

## 2. How often it runs

The hooks live in `_apply_te_lora_hooks` / `_apply_vis_lora_hooks`, registered
around each `encode_from_tokens_scheduled` call. One hook per matching module,
and each module runs once per forward pass.

From the shipped key `minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors`
(859 MB, 739 tensors), read from its safetensors header:

| Family | Modules | Tensors | Bytes |
|---|---:|---:|---:|
| `te_lora` (text encoder) | 256 | 512 | 318 767 104 (304.0 MiB) |
| `vis_lora` (vision tower) | 110 | 220 | 16.0 MB |

Text modules: 64 layers × `mlp.{down,gate,up}_proj`, plus 16 layers ×
`self_attn.{q,k,v,o}_proj`. All rank 32, stored **F16**.

So one text encode = **512 `.to()` calls**, and the DWD two-stage graph encodes
twice (nodes 13 and 14) = **1024 calls per job**, re-copying the same 304 MiB
each time.

## 3. Does `.to()` return the existing tensor?

`Tensor.to(device, dtype)` returns `self` when the device and dtype already
match, even if `copy=True` is not requested. Here the source is always CPU:
`_load_te_lora_pairs` uses `safe_open(..., device="cpu")` and keeps the tensors
in `_LORA_CACHE`. The destination is `x.device`, `cuda:0`. The device never
matches, so every call allocates new storage and performs a host→GPU copy.

Actual dtypes, from the run's own log:

```text
[INFO] Using MixedPrecisionOps for text encoder
[INFO] CLIP/text encoder model load device: cuda:0, offload device: cpu,
       current: cuda:0, dtype: torch.float16
```

Source F16 on CPU, destination F16 on `cuda:0`: a **device-only** copy, no cast
(if the encoder ever ran in BF16, the same call would also cast F16→BF16).

## 4. What it costs

Per text encode: 304 MiB transferred in 512 pageable copies, 512 temporary
allocations, 512 host-side synchronization points, 1024 extra small GEMMs
(A then B per module) and 512 adds.

What that is *not*: an explanation for the 109.46 s low-res encode, let alone the
722 s high-res pass. 0.3 GB of pageable H2D plus per-call overhead is on the
order of a second, not a minute. The dominant cost is the 27B W4A8 forward at
~10 k+ vision tokens. The hooks are a real inefficiency — cheap to remove, which
is why it is worth doing — but the measurement does not support calling them the
bottleneck.

Second-order effect worth naming: the copies are synchronous with respect to the
host, so they interleave a drain into the prefetch pipeline that
`comfy/model_prefetch.py` is trying to keep full (it is on the stack). The lab's
own trace attributes 18.6 % of an INT8 run to 475 `hipDeviceSynchronize` calls,
which is the same class of effect. How much of the 109 s is serialization rather
than transfer cannot be separated without a profile; do not assume it is large.

## 5. Offloading and residency

Today the CPU tensors are retained in a module-level cache keyed by
`(path, mtime)`, and the converted copies are freed when the hook returns. So the
text encoder can still be unloaded — the risk is entirely in the *fix*, not in
the current code. A naive "convert once, keep on GPU" cache would pin ~304 MiB
and keep it alive across model unloads, which is exactly what must not happen.

## 6. The optimization that was implemented

`comfyui-h3-text-encoders/lora_cache.py` (source only; recorded as
`patches/te-lora-device-cache.patch`):

* a `LoraDeviceCache` keyed by `(module name, device type, device index, dtype)`;
* an entry is valid only for the same LoRA dict generation (its identity changes
  when the file mtime changes and `_LORA_CACHE` is rebuilt) *and* the same source
  tensor objects — a replaced weight invalidates without a global flush;
* `strength` is applied after the GEMM (`delta * scale`), never baked into cached
  weights, so a strength change needs no invalidation;
* the cache is attached to the CLIP object and cleared by a `weakref` finalizer,
  so unloading the model still frees it;
* nothing is cached when the activation device is not an accelerator, so a
  CPU-offloaded encoder never leaves device memory behind;
* a device change clears the cache; a byte cap (768 MiB) evicts before it is
  exceeded; a lock guards the dict and is never held during tensor math;
* `RIVERFIELD_TE_LORA_CACHE=0` restores the old per-forward conversion exactly;
  `RIVERFIELD_TE_LORA_STATS=1` prints hit/miss/byte counters.

Numerics: identical tensors, `F.linear` does not mutate inputs, so cached and
uncached paths are bitwise equal — asserted in the tests.

CPU tests: `tests/test_lora_cache.py`, **16/16 pass** (cache identity, generation,
source replacement, dtype keying, device change, byte cap, CPU bypass, clear, and
bitwise equality of the hook math). The pre-existing `tests/test_platos_key.py`
still reports 12 pass / 1 pre-existing environment error
(`ModuleNotFoundError: ComfyUI-H3-Text-Encoders`, unrelated to this change).

## 7. What it will and will not buy

Expected saving for a DWD job: the **second** encode skips 512 copies / 304 MiB.
For a single encode it saves nothing, because each module is hooked once per
forward — the benefit is cross-call, which the two-stage graph has by design.

It will not make the high-resolution conditioning fast. That requires either a
smaller vision token count, a cheaper text encoder, or caching the *conditioning*
(not the weights) when the prompt and references repeat — a separate decision.

## 8. Validation

Not executed. Ordered in `docs/validation-plan-gfx1151.md`: the text encoder
alone first, identical inputs second, with memory and desktop monitoring, and
never combined with the BF16 Sol-Attn change in one A/B.
