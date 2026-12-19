import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDurationContract, durationContractFailure, resolveDurationInput } from "../server/duration-contract.ts";
import { loadRegistry } from "../server/registry.ts";

const { apps } = loadRegistry(process.cwd());
const byId = new Map(apps.map((app) => [app.id, app]));
const output = { file: "out-01.mp3", type: "audio" };

test("max_duration fields record requested, actual, coverage and explicit policy instead of silent success", () => {
  const music = byId.get("music-turbo")!;
  assert.equal(resolveDurationInput(music, { seconds: 60 })?.semantics, "max");
  const contract = buildDurationContract({
    app: music, values: { seconds: 60 }, actualSeconds: 39.833832,
    output, fpsHint: 0,
  });
  assert.equal(contract.schema, "riverfield-duration-contract-v1");
  assert.equal(contract.semantics, "max");
  assert.equal(contract.intent, "up_to");
  assert.equal(contract.input_id, "seconds");
  assert.equal(contract.bound_field, "max_duration");
  assert.equal(contract.requested_seconds, 60);
  assert.equal(contract.actual_seconds, 39.833832);
  assert.ok(contract.tolerance_seconds >= 3);
  assert.ok(Math.abs(contract.coverage_ratio! - 0.6638972) < 0.001);
  assert.equal(contract.status, "short");
  assert.equal(contract.within_tolerance, false);
  assert.equal(contract.policy, "max");
  assert.match(contract.warning!, /SHORT_DURATION/);
  assert.match(contract.warning!, /no loop, stretch, padding or replacement/i);
  assert.equal(durationContractFailure(contract), null, "max policy keeps the result visible instead of fabricating exactness");

  const strict = buildDurationContract({
    app: music, values: { seconds: 60 }, actualSeconds: 39.833832,
    output, fpsHint: 0, policy: "strict",
  });
  assert.equal(strict.policy, "strict");
  const failure = durationContractFailure(strict);
  assert.equal(failure?.code, "DURATION_CONTRACT_MISMATCH");
  assert.match(failure!.message, /DURATION_CONTRACT_MISMATCH/);
  assert.match(failure!.message, /Strict policy/);

  const full = buildDurationContract({
    app: music, values: { seconds: 60 }, actualSeconds: 59.8,
    output, fpsHint: 0, policy: "strict",
  });
  assert.equal(full.status, "ok");
  assert.equal(full.within_tolerance, true);
  assert.equal(full.warning, null);
});

test("exact video duration/frame contracts tolerate container rounding and reject mismatches", () => {
  const rf = byId.get("h3-ref2va-riverflash")!;
  const resolved = resolveDurationInput(rf, { duration: 12.2 });
  assert.equal(resolved?.semantics, "exact");
  assert.equal(resolved?.inputId, "duration");
  const ok = buildDurationContract({
    app: rf, values: { duration: 12.2 }, actualSeconds: 12.25,
    output: { file: "out-01.mp4", type: "video" }, fpsHint: 24,
  });
  assert.equal(ok.status, "ok");
  assert.equal(ok.policy, "strict");
  assert.equal(ok.requested_seconds, 12.2);
  assert.equal(ok.expected_seconds, 12.25);
  assert.equal(ok.expected_frames, 294);
  assert.equal(ok.snap_delta_seconds, 0.05);
  assert.equal(ok.delta_seconds, 0);
  assert.equal(ok.requested_delta_seconds, 0.05);
  assert.equal(ok.tolerance_seconds, 0.15);
  assert.equal(ok.actual_frames, 294);
  assert.equal(durationContractFailure(ok), null);

  const snapped = buildDurationContract({
    app: rf, values: { duration: 2 }, actualSeconds: 2.333333,
    output: { file: "out-01.mp4", type: "video" }, fpsHint: 24,
  });
  assert.equal(snapped.status, "ok");
  assert.equal(snapped.requested_seconds, 2);
  assert.equal(snapped.expected_seconds, 56 / 24);
  assert.equal(snapped.expected_frames, 56);
  assert.equal(snapped.actual_frames, 56);
  assert.equal(snapped.snap_delta_seconds, 0.333333);
  assert.equal(durationContractFailure(snapped), null);

  // V8 formula: 13 s * 24 = 312 -> 328 frames (13.666667 s). Valid non-grid request accepted.
  const grid13 = buildDurationContract({
    app: byId.get("h3-fl2va-riverflash")!, values: { duration: 13 }, actualSeconds: 328 / 24,
    output: { file: "out-01.mp4", type: "video" }, fpsHint: 24,
  });
  assert.equal(grid13.status, "ok");
  assert.equal(grid13.requested_seconds, 13);
  assert.equal(grid13.expected_frames, 328);
  assert.equal(grid13.expected_seconds, 328 / 24);
  assert.equal(grid13.actual_frames, 328);
  assert.equal(grid13.snap_delta_seconds, 0.666667);
  assert.match(grid13.message, /snapped on the 5\+17n H3 grid to 328 frames/);
  assert.equal(durationContractFailure(grid13), null);

  const long = buildDurationContract({
    app: rf, values: { duration: 12.2 }, actualSeconds: 15,
    output: { file: "out-01.mp4", type: "video" }, fpsHint: 24,
  });
  assert.equal(long.status, "long");
  assert.equal(durationContractFailure(long)?.code, "DURATION_CONTRACT_MISMATCH");

  const ultra = byId.get("h3-dwd-ultraframe")!;
  const frames = resolveDurationInput(ultra, { frames: 124 });
  assert.equal(frames?.semantics, "exact");
  assert.equal(frames?.inputId, "frames");
  assert.equal(frames?.requestedFrames, 124);
  assert.equal(frames?.requestedSeconds, 124 / 24);
  const short = buildDurationContract({
    app: ultra, values: { frames: 124 }, actualSeconds: 4,
    output: { file: "out-01.mp4", type: "video" }, fpsHint: 24,
  });
  assert.equal(short.status, "short");
  assert.equal(short.policy, "strict");
  assert.ok(durationContractFailure(short));

  const relay = byId.get("relayvsr-upscale")!;
  assert.equal(resolveDurationInput(relay, {}), null);
  const unknown = buildDurationContract({
    app: relay, values: {}, actualSeconds: 7.5,
    output: { file: "out-01.mp4", type: "video" }, fpsHint: 24,
  });
  assert.equal(unknown.semantics, "unknown");
  assert.equal(unknown.status, "unknown");
  assert.equal(durationContractFailure(unknown), null);
});
