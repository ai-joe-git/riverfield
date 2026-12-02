# pi-H3 1.5 migration

Riverfield's global pi-H3 release is **1.5**. The five pi-H3 apps
(`h3-piflow-director`, `h3-piflow-t2v`, `h3-piflow-i2v`, `h3-piflow-flf2v`,
`h3-piflow-r2v`) compile their `Load LakonLab Adapter` nodes against the new
INT8 ConvRot DWD files:

| Sampling profile | Adapter |
|---|---|
| Build & Test | `pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors` |
| Production | `pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors` |
| Director 6-step mode | `pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors` |

The old 1.0 files are not selected any more, but they stay on disk so earlier
History entries and immutable Production records remain reproducible. New runs
record their pipeline release and selected adapter in History render metadata.

## Official source and compatibility

- Source: <https://huggingface.co/Lakonik/pi-H3/tree/main>
- Release commit: `85b4180`, “Add pi-H3 1.5 adapters”.
- The 1.5 DWD `config.json` is identical to 1.0: same `MiniMaxH3Transformer3DModel`,
  same DWD head (`SolH3DWDHead`, pixel patch `[4, 32, 32]`, first-frame period 5).
- Every safetensors tensor key, shape and dtype is identical to the 1.0 file
  (544 tensors), and the header metadata is identical. The existing
  `Load LakonLab Adapter` loader therefore loads the 1.5 adapter unchanged.
- No download is performed by the migration. Riverfield expects the adapters in
  ComfyUI's `models/loras/` directory.

## Sampler contract (verified, not assumed)

The official 2/4-step contract is unchanged in 1.5:

- `max_raw_t` = **0.93** for 2 steps, **0.96** for 4 steps (and 6 steps keeps the
  4-step adapter).
- `final_step_size_scale` = **0.6**.
- Video sigma shift = **12**, audio sigma shift = **3**.
- Euler pi-Flow sampling, no CFG.
- DWD predicts the video pixels at the last sampling step; the video VAE is used
  only to encode first/last-frame endpoints. No video VAE decode stage is added.

`test/pi-h3-1.5.test.ts` asserts these values from the compiled ComfyUI graphs and
checks both adapters for every pi-H3 app. The runner also audits the final graph
before submission and refuses a graph with a 1.0 or unknown adapter.

## Saved configurations and legacy presets

Director projects, workspace batches and other saved values are migrated at
execution time by exact filename: a saved `pi_h3_2step_…` or `pi_h3_4step_…`
reference becomes the matching 1.5 file. The migration is recursive but only
touches those exact filenames; prompts and creative text are never rewritten.
History entries and Production records are immutable and are not migrated.

## Local discovery audit

With the ComfyUI directory exposed:

```bash
RIVERFIELD_MANAGED_COMFY_DIR=/path/to/ComfyUI \
  node --experimental-strip-types --disable-warning=ExperimentalWarning \
  --test test/pi-h3-1.5.test.ts
```

The test verifies that both 1.5 files exist under `models/loras/` and are full
2.19 GB adapters. The running stack already uses this ComfyUI installation, so
the files are discovered by the same loader as every other LoRA.
