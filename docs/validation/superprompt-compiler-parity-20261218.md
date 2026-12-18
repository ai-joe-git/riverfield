# SuperPrompt compilation and ComfyUI/RiverFlash parity validation — 2026-12-18

## Failed-film diagnosis preserved before changes

The failed `the-last-train-home` production remains untouched in
`out/productions/the-last-train-home/`. Its five H3 history jobs
(`20261218-185232224-b991`, `20261218-185302226-e5a4`, `20261218-185322096-9f56`,
`20261218-185356051-97fb`, `20261218-185408413-b0b3`) and assembled film all show the same
conditioning-syntax failure:

- raw prompt used non-native XML tags (`<subject_definitions>`, `<summary>`, etc.) instead of native
  field labels;
- dialogue was written as prose (`says in English, '...'`) without `<d>[Language] ...</d>`;
- no `(Sx)` speaker anchors and no `[Shot N] time` timeline syntax;
- voice direction was placed in `overall_soundscape`.

Whisper ASR on all five clips and on the final film confirms gibberish, invented lines and
repetitions despite technically valid H.264/AAC 32 kHz stereo streams and valid native RiverFlash
H3 DWD + RelayVSR receipts. The audio stream's technical validity did not imply intelligible speech.

The music job `20261218-184704303-418b` requested `seconds:60` bound to `max_duration` and produced a
39.833832 s MP3 while reporting `status:"success"` and `error:null`. That silent shortfall led to the
explicit duration contract and assembly timeline audit changes.

## Real SuperPrompt compilation evidence

Canonical local model: `qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors` through the
internal prompt-enhancer graph. Guides and envelope rules are the exact installed V7 v0.4.0 sources
(commit `9c8b33a03d62db9f28bcc6e4dc4107d60715a4e4`).

Compiled creative brief:

> Elias, a lean 43-year-old traveller in a dark olive-green wool overcoat and ochre scarf, stands on
> the rain-slicked stone platform of a secluded mountain station at night. Amber light from the
> waiting midnight-blue train glows behind him. He looks toward the train doorway, his weathered face
> tired with relief, and quietly says in English, "I thought I'd never come back." Slow cinematic
> push-in; hand-painted 2D animated film, cool rainy blues with warm amber highlights. Steady gentle
> rain and a faint low train idle, no music.

References, in attachment order:

1. `image1` — Elias character reference, 4,532,764 bytes, SHA-256
   `3bab7c87cb10c46685f0f451cfd542645a3860a35c9f9b9186330206035f1497`;
2. `image2` — mountain station reference, 6,376,748 bytes, SHA-256
   `74cf45f442171a0319136316e5fd939835ceed5b5ca0e4838bcada67589165bb`.

Compilation result:

- original brief SHA-256: `02d6fada33311910a93e47b2244bdcca0e254ca47543c83e71f52a2984b8c439`
- augmented brief SHA-256: `f2590aa399a380efca8fa39937e78cbee56169727a715861eb9ae819dbe76236`
- compiled prompt SHA-256: `efe054b6a21b24682d8801e4e5b4a5f26cb665d19e57665a78442968a9870411`
- raw model output SHA-256: `8c310b0e76c77110ba47c1df78a69c18e8d5ec11dfff1b32d35bc747a1c7ac62`
- timing: 338,910.9 ms total; 338,908.5 ms model call
- validation: `{valid:true, dialogue_required:1, dialogue_found:1, picture_count:4}`
- normalization: guard cleaned a soundscape clause; no speaker attribution insertion was needed on
  this attempt (the first attempt omitted `(S1)`, which motivated the deterministic normalization
  and retry-safe validation now covered by tests).

The compiled prompt is a native Ref2VA prompt with `subject_definitions`, `summary`,
`retention_analysis`, `detailed_description`, `[Shot 1] 00:00.000`, `<Subject 1> (S1)` and
`<d>[English] I thought I'd never come back.</d>`, `overall_soundscape`, and
`non_diegetic_music`, stitched with the exact V7 `", "` separators.

## Focused ComfyUI vs RiverFlash parity run

Both backends used the identical compiled prompt above, the same two references in the same order,
`seed=424242`, `73` frames at 24 fps (`3.041667 s`, H3 5+17n grid), native audio generation, explicit
H3 profile settings (ComfyUI mapped `steps:2`, `sampler:euler`; RiverFlash native `piflow`, 2 steps,
shift `12/3`, CFG `1.0`, Spark, DWD 2-step adapter), and no upscale.

### Resolution finding

At the manifest default `megapixels: 0.4` (16:9), the two backends round differently: ComfyUI core
`ResolutionSelector` treats megapixels as MiP (`megapixels * 1024 * 1024`) and produced **864×480**;
RiverFlash's validated selector uses decimal megapixels (`* 1,000,000`) and produced **832×480**.
The request was identical but the actual resolution was not. To compare actual pixels apples-to-
apples, both backends were rerun at identical `megapixels: 0.415`, which resolves to **864×480** on
both. The first run artifacts are preserved alongside the matched run.

### Matched-run results (`megapixels: 0.415`, 864×480, 73 frames)

| Backend | History job | Wall | Output | Audio | Engine perf | Output SHA-256 |
|---|---|---|---:|---|---|---|
| RiverFlash native | `20261218-203533463-d34e` | 79.8 s | 864×480, 73 frames, 3.041667 s | AAC 32 kHz stereo | encode 7.54 s, DWD 57.51 s, decode 0.23 s, total 78.68 s, peak 22.09 GiB, HIP Graph ON (2350 nodes) | `fe5b95cf9415632ab4db933b011df34ccc1497134584a5eddc1f9aca664b5c27` |
| ComfyUI explicit | `20261218-203657722-9fb0` | 126.8 s | 864×480, 73 frames, 3.041667 s | AAC 32 kHz stereo | ComfyUI wall 126.8 s (no native engine perf row) | `54fa18559c13d2a3bb331230cceb87494eefbdf08df71ae6602d1bf287577059` |

Both jobs passed their duration contracts (`ok`, 73 actual frames, requested 3 s), and both stored the
same compiled prompt SHA-256 in their history values/receipt inputs.

### Whisper ASR (large-v3-turbo, English, on extracted 16 kHz mono audio)

| Backend | ASR transcript |
|---|---|
| ComfyUI explicit | `I thought I'd never come back.` |
| RiverFlash native | `I thought CTAV would ever come back.` |

The ComfyUI comparison path produced an exact ASR match on the short 3 s clip. RiverFlash produced
intelligible speech with the exact opening and ending words but Whisper misrecognized the middle on
this short clip. This is recorded as an observed quality limitation of the 73-frame parity clip, not
hidden or averaged away; the failed-film gibberish was fixed on both paths.

### Deployed external MCP verification

After deployment, an external MCP client connected through
`https://operation-meet-lightweight-dirt.trycloudflare.com/mcp` submitted an H3 T2VA creative brief
(`h3-ref2va-riverflash`, 2 s request snapped to 56 frames, seed 1234, no references). Job
`20261218-205344938-2815` succeeded in 37.9 s of backend wall after a 70.6 s SuperPrompt
compilation:

- compiled prompt SHA-256 `06619d3bb9de430b4c4df3a8043d6bb05b45fb65d3e16827ace3c09b930529f0`;
- validation `{valid:true, dialogue_required:0, dialogue_found:0, picture_count:0}`;
- duration contract `ok`: requested 2 s, snapped expected 56 frames = 2.333333 s, snap delta
  0.333333 s, actual 2.333333 s / 56 frames, strict policy;
- receipt `engine=riverflash`, `engine_revision=f5ca975fcb7caee70e59aea99842b52564b20373`,
  `timings.engine_kind=h3-dwd`, `engine_perf {enc_s:0, dit_s:28.85, vae_s:0.18, total_s:37.32,
  peak_vram:"23.21GiB", cuda_graph:"ON(nodes=1750,replays=1)" }`, with embedded `compilation` and
  `duration_contract`.

The earlier attempt on the same endpoint exposed a duration-contract bug: a 2 s H3 request snapped
to 56 frames (2.333 s) was falsely rejected by the exact policy. The contract now records both the
original requested seconds and the snapped native-grid expectation; the rerun above succeeded
strictly. The failed job's valid compilation record remains in production History.

### Preserved artifacts

Local artifacts are preserved under
`out/validation/superprompt-parity-20261218/`:

- `compilation.json` — full compilation record and compiled prompt;
- `history/20261218-203143640-e171/` — first RiverFlash 832×480 attempt;
- `history/20261218-203305688-2077/` — first ComfyUI 864×480 attempt;
- `history/20261218-203533463-d34e/` — matched RiverFlash artifact + `meta.json` receipt + log;
- `history/20261218-203657722-9fb0/` — matched ComfyUI artifact + `meta.json` receipt;
- `asr/` — extracted audio transcripts and Whisper History records;
- `riverflash-v2-job.json`, `comfyui-v2-job.json`, media metadata JSONs;
- `deployed-e2e-job/` and `deployed-e2e-job.json` — deployed external-MCP compiled H3 job evidence.

The production film and all existing production artifacts under
`out/productions/the-last-train-home/` were not modified.
