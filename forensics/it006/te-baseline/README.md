# Isolated high-resolution conditioning — runbook

Prepared 2026-12-12. **Not executed.** Authorisation required.

Purpose: measure the operation the canceled W3 was performing when the desktop
became unresponsive — one `MiniMaxH3ReferenceToVideo` conditioning pass at
`ref_image_size=max` on the four original W3 references — with no DiT, no
sampler, no upscaler and no decode.

## Files

| File | Contents |
|---|---|
| `request.json` | the exact 10-node graph, the W3 prompt, the four reference hashes, the required worker environment and the acceptance list |
| `../../../../local/run-te-conditioning.py` | plan-only submitter; refuses without `--execute` and on a failing preflight |
| `../../../../local/te-token-math.py` | CPU token-budget calculator (reproduces the numbers below) |
| `../../../../docs/visual-token-audit.md` | why these numbers, and what the run must settle |

## Expected numbers

```
ref 1 1440x1440 -> 1440x1440   2025 visual (8100 patches)
ref 2 1440x1440 -> 1440x1440   2025 visual (8100 patches)
ref 3 1920x1088 -> 1920x1088   2040 visual (8160 patches)
ref 4 1440x1440 -> 1440x1440   2025 visual (8100 patches)
vision-tower tokens 32460   merged visual 8115
prompt 716 + template 36 + visual 8115 - 4 placeholders = 8863 sequence tokens
```

Any deviation in the `[cond] image … resized=` lines means the graph is not the
one that was measured and the run must be stopped and inspected.

## Worker environment

The diagnostics read the environment at import time, so this needs a worker
restart. That restart also loads the text-encoder source that now carries the
LoRA conversion cache, which is why the baseline run must pin it off:

```bash
export RIVERFIELD_H3_COND_SYNC=0        # enqueue-only [cond] timings
export RIVERFIELD_H3_CONDITION_DIAG=1   # or RIVERFIELD_SLA_DIAG=1
export RIVERFIELD_TE_LORA_CACHE=0       # do NOT enable the proposed cache
```

`RIVERFIELD_SLA_DIAG` may stay as it is; the attention diagnostics only log
metadata and do not synchronise. No SLA package change is involved: the
installed 1.0.0 (FP16, `token_aug` 0) stays in place.

## Run

```bash
# 1. restart the worker so the env applies, then:
python3 local/run-te-conditioning.py --plan      # preflight only
python3 local/run-te-conditioning.py --execute
```

The script refuses to submit unless the queue is empty, the worker environment
matches, the four references exist and the LoRA cache is pinned off.

## What to record

- the four `[cond] stage=image` lines (resized size, `encode_ms`, `sync_ms`, peak);
- `[cond] stage=text` `tokenize_ms` / `encode_ms` / `sync_ms`;
- `[cond] stage=summary` peak allocation;
- job wall time from the script (this is the completed GPU duration);
- the `mem.log` series across the run (RAM free, RSS, GTT);
- `journalctl -k` for `ring gfx`, `MES`, `GPU reset`, `svm_range_restore_work`;
- desktop responsiveness with timestamps.

## Timing rules

- With `RIVERFIELD_H3_COND_SYNC=0`, `encode_ms` is **enqueue-only**. Do not present
  it as GPU time.
- The authoritative duration is the job wall time: ComfyUI cannot report completion
  until the GPU queue has drained.
- The one explicit synchronisation belongs at the benchmark boundary (the end of
  the run), never between stages.

## Follow-up: the split the wall time cannot give

The wall time answers "how long", not "which part". For attribution, a second run
of the same graph under `torch.profiler` (one warmup, one recorded iteration, no
`record_shapes`, no `with_stack`) and a kernel-level aggregation is needed. It
must be reported separately because the profiler changes the timing.

What the trace has to separate:

- the 48 gated-delta-net prefill layers (`torch_chunk_gated_delta_rule`, ~6 672
  chunk iterations at S=8 863);
- the W4A8 grouped GEMMs (24.3 B dense-equivalent params);
- the 16 full-attention layers (SDPA, S=8 863);
- the vision tower (27 blocks, 32 460 pre-merge tokens).

Do not change chunk size, dtype, attention backend or the package before that
trace exists.

## Stop conditions

Stop the run and report if: any `resized=` differs from the table, any kernel GPU
message appears, GTT exceeds 70 GB, RAM free drops below 15 GB, or the desktop is
unresponsive for more than 30 s.

## What this run cannot conclude

It measures one configuration. It does not validate the proposed Sol-Attn 1.0.1,
the native-BF16 path, or the LoRA cache — all three are pinned off by design.
