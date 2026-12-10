import { test } from "node:test";
import assert from "node:assert/strict";
import { LINE_LEAD, bindStudioShots, coerceInserts, demoteNarrators, normalizeBeatContract, shotDialogueQa, retimeStudioShots, silenceUnsafeBeats } from "../server/studio-shot-contract.ts";
import { evaluateShotFrames } from "../server/studio-shot-vision.ts";
import { planH3Windows } from "../server/h3-plan.ts";
import { parseOutline } from "../server/studio-writer.ts";
import { buildSegmentWindows } from "../server/studio.ts";
import type { ObservationReport } from "../server/production-types.ts";
import type { StudioScenePlan, StudioIdentityState, StudioShot } from "../server/studio-types.ts";

const identity = { cast: [{ key: "CHEF", blockId: "character-chef" }, { key: "GUEST", blockId: "character-guest" }] } as StudioIdentityState;
const shot: StudioShot = { id: "shot1", description: "The chef places the tray down", size: "wide", camera: "fixed",
  cast: [{ id: "CHEF", position: "left", depth: "middle" }], speaker: "CHEF", maxHeadHeightPct: 22,
  startSeconds: 0, endSeconds: 6, dialogue: [{ line: "Dinner is ready", startSeconds: 1, endSeconds: 2.5 }] };
const scene = { id: "scene1", title: "Dinner", shots: [shot], targetSeconds: 6, characters: ["CHEF"], location: "Kitchen" } as StudioScenePlan;

test("a silent beat with faces becomes a people-free insert", () => {
  const silent: StudioShot = { ...shot, dialogue: [], speaker: null, description: "The chef waits. The guest looks at the tray." };
  const out = silenceUnsafeBeats({ ...scene, shots: [silent] }, {
    cast: [{ key: "CHEF", name: "Chef", blockId: "character-chef" }, { key: "GUEST", name: "Guest", blockId: "character-guest" }],
  } as StudioIdentityState);
  assert.equal(out[0].cast?.length, 0);
  assert.equal(out[0].speaker, null);
  assert.doesNotMatch(out[0].description, /chef|guest/i);
  assert.match(out[0].description, /No people are in frame/);
  // A speaking beat is untouched.
  const speaking = silenceUnsafeBeats(scene, { cast: [{ key: "CHEF", name: "Chef", blockId: "character-chef" }] } as StudioIdentityState);
  assert.equal(speaking[0].cast?.length, 1);
});

test("the shot compiler binds locked IDs and lets each beat carry its own staging", () => {
  assert.equal(bindStudioShots(scene, identity)[0].speaker, "character-chef");
  assert.throws(() => bindStudioShots({ ...scene, shots: [{ ...shot, speaker: "GUEST" }] }, identity), /must be visible/);
  const two = bindStudioShots({ ...scene, targetSeconds: 12, shots: [shot, {
    ...shot, id: "shot2", camera: "pan", startSeconds: 6, endSeconds: 12, speaker: null, dialogue: [],
    cast: [{ id: "CHEF", position: "right", depth: "middle" }], size: "medium", maxHeadHeightPct: 35,
  }] }, identity);
  assert.equal(two.length, 2);
  assert.notEqual(two[0].camera, two[1].camera, "a cut may change the camera");
  // A framing request slightly over the size limit is clamped, not rejected.
  assert.equal(bindStudioShots({ ...scene, shots: [{ ...shot, maxHeadHeightPct: 30 }] }, identity)[0].maxHeadHeightPct, 22);
});

test("missing, late and truncated ASR are blocking beyond one second", () => {
  assert.match(shotDialogueQa([shot]).blocking.join(" "), /could not verify dialogue/);
  const report = (start: number, end: number) => ({
    dialogue: { provider: "harness", text: "Dinner is ready",
      utterances: [{ id: "1", text: "Dinner is ready", startSeconds: start, endSeconds: end, unclear: false, evidenceIds: [] }] },
    technical: { duration: 6 },
  } as unknown as ObservationReport);
  assert.equal(shotDialogueQa([shot], report(1.2, 2.2)).matched, 1);
  assert.equal(shotDialogueQa([shot], report(7, 8)).matched, 0, "a line outside its beat is not the written line");
  assert.equal(shotDialogueQa([shot], report(1.2, 6)).matched, 0);
});

test("visual report rejects a fused palette, oversized head and wrong mouth", () => {
  const plan = bindStudioShots(scene, identity)[0];
  const traits = new Map([["character-chef", { hatColors: "white" }]]);
  const frame = { image: 1, certain: true, detachedParts: [], maxPartScale: 1, cast: [
    { id: "character-chef", headHeightPct: 20, waistVisible: true, position: "left", depth: "middle",
      identityMatch: true, traits: { hatColors: "white" }, mouthMoving: true },
  ] };
  assert.deepEqual(evaluateShotFrames(plan, [1], { frames: [frame] }, traits).blocking, []);
  frame.cast[0].traits.hatColors = "green";
  frame.cast[0].headHeightPct = 52;
  frame.detachedParts.push("head" as never);
  assert.match(evaluateShotFrames(plan, [0], { frames: [frame] }, traits).blocking.join(" "), /palette.*detached/s);
});

test("native window one-frame handoff is opt-in and counts the guide only once", () => {
  const lengths = [141, 141];
  const result = planH3Windows({ lengths, prompts: ["a", "b"], overlap_frames: 1 });
  const built = buildSegmentWindows({ ...scene, shots: [shot, shot], prompts: ["a", "b"] }, lengths,
    { ...identity, settings: [] }, "test");
  assert.equal(built.target_frames, result.frames);
  const windows = JSON.parse(built.segment_windows).windows;
  assert.equal(windows[0].end - windows[1].start, 1);
  assert.equal(buildSegmentWindows({ ...scene, shots: [], prompts: ["a", "b"] }, lengths,
    { ...identity, settings: [] }, "test").target_frames, 282);
});

test("word timings match consecutive lines independently inside one ASR segment", () => {
  const first = { ...shot, dialogue: [
    { line: "Dinner is ready", startSeconds: 1, endSeconds: 2.5 },
    { line: "Sit down", startSeconds: 3, endSeconds: 4 },
  ] };
  const report = {
    dialogue: { provider: "harness", text: "Dinner is ready. Sit down.",
      utterances: [{ id: "1", text: "Dinner is ready. Sit down.", startSeconds: 1, endSeconds: 4, unclear: false, evidenceIds: [] }],
      words: ["Dinner", "is", "ready", "sit", "down"].map((text, i) => {
        const startSeconds = [1, 1.5, 2, 3.1, 3.6][i];
        return { text, startSeconds, endSeconds: startSeconds + 0.3 };
      }),
    }, technical: { duration: 6 },
  } as unknown as ObservationReport;
  assert.deepEqual(shotDialogueQa([first], report), { blocking: [], matched: 2, intended: 2, warnings: [] });
  report.dialogue!.words![3].startSeconds = 4.2;
  // Spoken later but still inside the same native window: H3 speaks on its own schedule.
  assert.equal(shotDialogueQa([first], report).matched, 2);
  // Spoken after the window closes: that is a real miss.
  report.dialogue!.words![3].startSeconds = 6.4;
  assert.equal(shotDialogueQa([first], report).matched, 1);
});

test("screenplay staging is inherited by each native window", () => {
  const parsed = parseOutline(JSON.stringify({ scenes: [{
    title: "Dinner", seconds: 12, characters: ["CHEF"],
    staging: { size: "wide", camera: "fixed", maxHeadHeightPct: 22, cast: shot.cast },
    beats: [
      { description: "The chef lowers the tray.", speaker: "CHEF", startSeconds: 0, endSeconds: 6, dialogue: shot.dialogue },
      { description: "The chef covers the tray.", speaker: null, startSeconds: 6, endSeconds: 12, dialogue: [] },
    ],
  }] }), { castKeys: ["CHEF"], fallbackSeconds: 12 });
  const staged = bindStudioShots({ ...scene, shots: parsed.scenes[0].shots, targetSeconds: 12 }, identity);
  assert.deepEqual(staged[0].cast, staged[1].cast);
  assert.equal(staged[0].camera, staged[1].camera);
  assert.equal(staged[1].speaker, null);
});

test("an invalid window grid is retimed without inventing or replacing dialogue", () => {
  const original = { ...scene, targetSeconds: 12, shots: [
    { ...shot, startSeconds: 0, endSeconds: 9.5 },
    { ...shot, startSeconds: 9.5, endSeconds: 12, speaker: null,
      dialogue: [{ line: "Friend.", voice: "scanner", startSeconds: 10, endSeconds: 11 }] },
  ] };
  assert.throws(() => bindStudioShots(original, identity), /timing/);
  const fixed = bindStudioShots(retimeStudioShots(original), identity);
  assert.deepEqual(fixed.map(window => [window.startSeconds, window.endSeconds]), [[0, 6], [6, 12]]);
  assert.deepEqual(fixed.map(window => window.dialogue![0].line), ["Dinner is ready", "Friend."]);
});


test("one beat per spoken line, each line at the start of its own window", () => {
  const multi = { ...scene, targetSeconds: 12, shots: [{
    ...shot, startSeconds: 0, endSeconds: 12, size: "wide", maxHeadHeightPct: 22,
    cast: [{ id: "CHEF", position: "left", depth: "middle" }, { id: "GUEST", position: "right", depth: "middle" }],
    dialogue: [
      { line: "Dinner is ready", startSeconds: 1, endSeconds: 2.5 },
      { line: "Sit down now", startSeconds: 6, endSeconds: 7.5 },
    ],
  }] } as StudioScenePlan;
  const beats = normalizeBeatContract(multi);
  assert.equal(beats.shots.length, 2);
  assert.deepEqual(beats.shots.map(beat => beat.dialogue?.length), [1, 1]);
  assert.ok(beats.shots.every(beat => beat.dialogue![0].startSeconds === beat.startSeconds! + LINE_LEAD));
  assert.ok(beats.shots.every(beat => beat.endSeconds! - beat.startSeconds! >= 3 && beat.endSeconds! - beat.startSeconds! <= 6));
  assert.equal(beats.shots.at(-1)!.endSeconds, 12);
  assert.equal(normalizeBeatContract(beats).shots.map(beat => [beat.startSeconds, beat.endSeconds]).join("|"),
    beats.shots.map(beat => [beat.startSeconds, beat.endSeconds]).join("|"), "normalisation is idempotent");
});

test("every beat is a one- or two-shot; a silent ensemble is split at the cut", () => {
  const cast = ["CHEF", "GUEST", "CHEF2", "GUEST2"].map((id, i) => ({ id, position: ["left", "center-left", "center-right", "right"][i], depth: "middle" }));
  const speaking = { id: "s1", description: "The chef speaks", camera: "fixed", size: "wide", maxHeadHeightPct: 22,
    cast, speaker: "CHEF", startSeconds: 0, endSeconds: 6, dialogue: [{ line: "Dinner is ready", startSeconds: 1, endSeconds: 2.5 }] } as StudioShot;
  const trimmed = normalizeBeatContract({ ...scene, targetSeconds: 6, shots: [speaking] } as StudioScenePlan);
  assert.equal(trimmed.shots[0].cast!.length, 2);
  const silent = { ...speaking, speaker: null, dialogue: [] };
  const wide = normalizeBeatContract({ ...scene, targetSeconds: 6, shots: [silent] } as StudioScenePlan);
  assert.equal(wide.shots[0].cast!.length, 2, "four crammed bodies are never one native window");
  assert.equal(wide.shots[0].size, "medium");
});

test("a loose position or an uncertain identity is not a palette contradiction", () => {
  const plan = bindStudioShots({ ...scene, shots: [{ ...shot, size: "medium", maxHeadHeightPct: 45 }] }, identity)[0];
  const traits = new Map([["character-chef", { hatColors: "white", outerwearColor: "blue" }]]);
  const frame = { image: 1, certain: true, detachedParts: [], maxPartScale: 1, cast: [
    { id: "character-chef", headHeightPct: 30, waistVisible: true, position: "right", depth: "foreground",
      identityMatch: null, traits: { hatColors: "white", outerwearColor: "blue jacket" }, mouthMoving: true },
  ] };
  assert.deepEqual(evaluateShotFrames(plan, [1], { frames: [frame] }, traits).blocking, []);
  frame.cast[0].traits.hatColors = "green";
  assert.match(evaluateShotFrames(plan, [1], { frames: [frame] }, traits).blocking.join(" "), /palette/);
});

test("framing is judged on the median, not a single noisy sample", () => {
  const plan = bindStudioShots({ ...scene, shots: [{ ...shot, size: "medium", maxHeadHeightPct: 45 }] }, identity)[0];
  const traits = new Map([["character-chef", { hatColors: "white" }]]);
  const frame = (pct: number, image: number) => ({ image, certain: true, detachedParts: [], maxPartScale: 1, cast: [
    { id: "character-chef", headHeightPct: pct, waistVisible: true, position: "left", depth: "middle",
      identityMatch: true, traits: { hatColors: "white" }, mouthMoving: image === 1 },
  ] });
  assert.deepEqual(evaluateShotFrames(plan, [1, 2], { frames: [frame(30, 1), frame(38, 2)] }, traits).blocking, []);
  assert.match(evaluateShotFrames(plan, [1, 2], { frames: [frame(50, 1), frame(52, 2)] }, traits).blocking.join(" "), /median/);
});

test("a long line keeps a beat long enough to be spoken", () => {
  const line = "The guests of Suite 4 have requested nothing for the third consecutive morning";
  const plan = { ...scene, targetSeconds: 3, shots: [{
    ...shot, startSeconds: 0, endSeconds: 3,
    dialogue: [{ line, startSeconds: 0.5, endSeconds: 3 }],
  }] } as StudioScenePlan;
  const normalized = normalizeBeatContract(plan);
  const beat = normalized.shots[0];
  const span = beat.endSeconds! - beat.startSeconds!;
  const spoken = beat.dialogue![0].endSeconds! - beat.dialogue![0].startSeconds!;
  assert.ok(span > 3.5, `the beat must stretch for 13 words, got ${span}s`);
  assert.ok(spoken >= 4.5, `the line keeps its speech time, got ${spoken}s`);
  assert.doesNotThrow(() => bindStudioShots(normalized, identity));
});

test("an untimed harness transcript verifies the words and warns about timing", () => {
  const transcript = { provider: "harness", text: "Dinner is ready", utterances: [], words: [],
    limitations: ["The harness supplied a transcript without verified timings or speaker attribution."], evidenceIds: [] };
  const qa = shotDialogueQa([shot], { dialogue: transcript } as unknown as ObservationReport);
  assert.deepEqual(qa.blocking, []);
  assert.equal(qa.matched, 1);
  assert.match(qa.warnings[0] ?? "", /no word timings/i);
  const missing = shotDialogueQa([shot], { dialogue: { ...transcript, text: "Something else entirely" } } as unknown as ObservationReport);
  assert.equal(missing.blocking.length, 1);
  assert.match(missing.blocking[0], /missing from the harness transcript/);
});

test("an unseen narrator is a voice, never a character with a reference image", () => {
  const narrated = {
    ...scene, targetSeconds: 6, characters: ["VOICE"],
    shots: [{ ...shot, cast: [{ id: "lb-voice", position: "left", depth: "middle" }], speaker: "lb-voice" }],
  } as StudioScenePlan;
  const identity = {
    cast: [{ key: "VOICE", blockId: "lb-voice", description: "the unseen narrator, a calm off-screen voice" }],
  } as unknown as StudioIdentityState;
  const out = demoteNarrators(narrated, identity);
  assert.deepEqual(out.shots[0].cast, []);
  assert.equal(out.shots[0].speaker, null);
  assert.equal(out.shots[0].dialogue![0].voice, "VOICE");
  assert.deepEqual(out.characters, []);
  assert.doesNotThrow(() => bindStudioShots(out, identity));
});

test("a line spoken slightly late is still inside its own window", () => {
  const line = "Everyone comes here to stop time.";
  const plan = { ...scene, targetSeconds: 12, shots: [{
    ...shot, startSeconds: 0, endSeconds: 12,
    dialogue: [{ line, startSeconds: 0.5, endSeconds: 6 }],
  }] } as StudioScenePlan;
  const tokens = ["is.", "Everyone", "comes", "here", "to", "stop", "time.", "Very", "few", "come", "to", "spend", "it."];
  const starts = [0, 1.62, 2.32, 2.76, 3.1, 4.7, 5.06, 12.74, 13.44, 13.7, 14.0, 14.2, 14.5];
  const report = {
    dialogue: { provider: "harness", text: tokens.join(" "),
      utterances: [{ id: "u1", text: tokens.join(" "), startSeconds: 0, endSeconds: 14.5, unclear: false, evidenceIds: [] }],
      words: tokens.map((text, i) => ({ text, startSeconds: starts[i], endSeconds: starts[i] + 0.3 })) },
    technical: { duration: 20 },
  } as unknown as ObservationReport;
  const qa = shotDialogueQa(plan.shots, report);
  assert.deepEqual(qa.blocking, [], JSON.stringify(qa.blocking));
  assert.equal(qa.matched, 1);
});

test("one untimed utterance covering several beats verifies every line by text", () => {
  const shots = [
    { ...shot, id: "s1", startSeconds: 0, endSeconds: 8, dialogue: [{ line: "The house belonged to a man", startSeconds: 0.5, endSeconds: 2.8 }] },
    { ...shot, id: "s2", startSeconds: 8, endSeconds: 13.875, dialogue: [{ line: "who booked it for eleven years", startSeconds: 8.5, endSeconds: 10.8 }] },
    { ...shot, id: "s3", startSeconds: 13.875, endSeconds: 19.75, dialogue: [{ line: "and never came.", startSeconds: 14.375, endSeconds: 15.5 }] },
  ] as StudioShot[];
  const report = {
    dialogue: { provider: "harness", text: "The house belonged to a man who booked it for 11 years and never came.",
      utterances: [{ id: "u1", text: "The house belonged to a man who booked it for 11 years and never came.", startSeconds: 2.72, endSeconds: 14.7, unclear: false, evidenceIds: [] }],
      words: [], limitations: [], evidenceIds: [] }, technical: { duration: 20 },
  } as unknown as ObservationReport;
  const qa = shotDialogueQa(shots, report);
  assert.deepEqual(qa.blocking, [], JSON.stringify(qa.blocking));
  assert.equal(qa.matched, 3);
  assert.ok(qa.warnings.some((w) => /no word timings/i.test(w)));
});

test("a phone-screen insert becomes a voice-over shot instead of a missing character", () => {
  const insert = { ...shot, id: "insert", size: "close" as const, startSeconds: 0, endSeconds: 8,
    description: "Close on the phone screen in Nina's hands: the contact name and a thread of messages under her thumb.",
    cast: [{ id: "character-chef", position: "left", depth: "middle" }], speaker: "character-chef" };
  const face = { ...shot, id: "face", size: "close" as const, startSeconds: 8, endSeconds: 14,
    description: "Medium close on the chef's face, lit by the phone's pale glow.",
    cast: [{ id: "character-chef", position: "left", depth: "middle" }], speaker: "character-chef",
    dialogue: [{ line: "Dinner is ready", startSeconds: 8.5, endSeconds: 10 }] };
  const sceneIn = { ...scene, targetSeconds: 14, shots: [insert, face] } as StudioScenePlan;
  const out = coerceInserts(sceneIn, identity);
  assert.deepEqual(out.shots[0].cast, []);
  assert.equal(out.shots[0].speaker, null);
  assert.equal(out.shots[0].dialogue![0].voice, "CHEF");
  assert.equal(out.shots[1].speaker, "character-chef");
  assert.equal(out.shots[1].cast!.length, 1);
  assert.doesNotThrow(() => bindStudioShots(out, identity));
});
