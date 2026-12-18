# Duration contracts and assembly timeline audit

Riverfield distinguishes requested duration from actual output duration on every job and on every
explicitly mixed assembly. It never silently loops, stretches, pads or replaces media to make a
duration claim true.

## Generation jobs

`server/duration-contract.ts` records `entry.duration_contract` and includes it in receipts and the
MCP `job` response.

- Inputs bound to `max_duration` (Music / Music Turbo / YuE2 apps) have **max semantics** and
  `intent: "up_to"`. The requested value is an upper bound, not an exact promise.
- Duration/frame inputs on video and other media are **exact semantics** (`intent: "exact"`); H3
  frame counts are converted at 24 fps. For H3 `duration` inputs, the requested seconds are snapped
  to the native `5+17n` frame grid; the contract records the original `requested_seconds`, the
  snapped `expected_seconds`/`expected_frames`, and `snap_delta_seconds`, then compares actual
  output against the snapped expected duration. For example, a 2 s request resolves to 56 frames =
  2.333333 s on the H3 grid and is not falsely rejected as a 0.333 s overrun.
- Every contract records `requested_seconds`, `actual_seconds`, actual frames when fps is known,
  `tolerance_seconds`, `delta_seconds`, `coverage_ratio`, `within_tolerance`, `policy`, `status`
  (`ok`, `short`, `long`, `unknown`), a warning when outside tolerance, the output file/type, and a
  recommended action.
- `policy` is explicit through MCP `duration_policy: "max" | "strict"`. Defaults: `max` for
  `max_duration` fields, `strict` for exact-video durations. Under `strict`, a mismatch fails the
  job with `DURATION_CONTRACT_MISMATCH` and details containing the contract. Under `max`, a short
  Music render is recorded as `status: "short"`, coverage ratio and warning rather than a silent
  exact success.

The failed score job `20261218-184704303-418b` (`seconds:60`, actual 39.833832 s) is now reported as
`status: "short"`, coverage 0.664, policy `max` warning; with `duration_policy:"strict"` the job
would fail before being marked succeeded.

## Assembly audio timeline

`MediaTools.assembleWithAudio` validates every track and records `assembly.timelineAudit` and
`assembly.durationContract`; the assembly receipt includes `timeline_audit` and
`duration_contract`, and MCP `assemble` exposes them alongside the receipt.

Inputs:

- `audio_coverage: "any" | "full"` — default `any` records gaps explicitly; `full` rejects a
  timeline with audible gaps (`AUDIO_COVERAGE_INCOMPLETE`) before ffmpeg runs.
- `duration_policy: "max" | "strict"` — default `max`; `strict` rejects a track whose explicit
  `duration_seconds` exceeds the available source length without `loop:true`
  (`AUDIO_DURATION_MISMATCH`). `max` records `sourceShortfallSeconds`, the played duration and a
  warning. `loop:true` is the only way audio is repeated, and it is always explicit.
- Video frames are counted and compared with planned frames; output video/audio duration drift is
  measured against the video timeline with a 0.1 s tolerance.
- Audio placement, fades (clamped to playback), channel/sample-rate conversion to 48 kHz stereo,
  source sample rate/channels, loop state, track shortfalls and timeline trimming are recorded.
- Coverage is computed from the union of native segment audio (when `original_audio_volume > 0`)
  and explicit track intervals; uncovered gaps are returned as start/end/duration entries.

## What stays unchanged

Video packets remain stream-copied in assembly. Existing explicit audio behavior is preserved:
tracks without explicit duration still play to source end or video end and remain padded with
silence; the difference is that the silence gap, coverage ratio and shortfall are now returned in
the audit instead of being implicit. Existing production artifacts and films are never rewritten.
