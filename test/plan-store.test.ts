import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DirectorPlanStore, planSegmentWindows, planSummary, valuesFromPlan } from "../server/plan-store.ts";

function windows() {
  return [
    { start: 0, end: 56, prompt: "Arrival", images: [], audios: [] },
    { start: 56, end: 163, prompt: "A longer exchange with a real line.", images: [], audios: [] },
  ];
}

test("a validated plan is durable and executable without its timeline being retransmitted", () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-plan-"));
  try {
    const store = new DirectorPlanStore(dir);
    const saved = store.save({
      app: "h3-piflow-director", mode: "t2v", productionId: "suite-404", sceneId: "scene",
      windows: windows(), frames: 163, seconds: 163 / 24, overlapFrames: 0, requiredPrompts: 2,
      requiredWords: [{ seconds: 56 / 24, language: "en", unit: "word", min: 5, comfortable: 7, max: 11 },
        { seconds: 107 / 24, language: "en", unit: "word", min: 8, comfortable: 12, max: 20 }],
      pacing: { level: "ok", issues: [] },
    });
    assert.match(saved.id, /^plan_/);
    assert.equal(saved.hash.length, 64);
    assert.equal(store.get(saved.id)?.windows[1].prompt, windows()[1].prompt);
    const summary = planSummary(saved);
    assert.equal(summary.segmentLengths![1], 107);
    assert.equal(summary.segmentFrames, 56);
    assert.equal(JSON.stringify(summary).includes(windows()[0].prompt), false, "the summary never carries the full timeline");
    const values = valuesFromPlan(store.get(saved.id)!, { seed: 7, render_profile: "build" });
    assert.equal(values.segment_count, 2);
    assert.equal(values.production_id, "suite-404");
    assert.equal(JSON.parse(String(values.segment_windows)).windows[1].end, 163);
    assert.throws(() => valuesFromPlan(saved, { global_prompt: "replace everything" }), /owns global_prompt/);
    assert.throws(() => valuesFromPlan(saved, { segment_windows: JSON.stringify({ windows: [] }) }), /owns the timeline/);
    assert.doesNotThrow(() => valuesFromPlan(saved, { segment_windows: planSegmentWindows(saved) }));
    const revised = store.save({ ...saved, windows: windows(), frames: 163, seconds: 163 / 24 }, saved.id);
    assert.equal(revised.revision, 2);
    assert.equal(revised.id, saved.id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an expired or unknown plan cannot be executed", () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-plan-"));
  try {
    const store = new DirectorPlanStore(dir);
    const saved = store.save({ app: "h3-piflow-director", mode: "t2v", windows: windows(), frames: 163, seconds: 163 / 24 });
    assert.equal(store.get("plan_missing"), null);
    assert.equal(store.remove(saved.id), true);
    assert.equal(store.get(saved.id), null);
    assert.throws(() => store.save({ app: "h3", mode: "t2v", windows: [{ start: 0, end: 100, prompt: "x" }], frames: 100, seconds: 4 }), /5 \+ 17\*n/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
