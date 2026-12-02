import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { planSegmentRequest, validatePromptPlan } from "../server/h3-plan.ts";
import { DirectorPlanStore, planSummary } from "../server/plan-store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const E22 = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "e22-prompts.json"), "utf8")) as { prompts: string[] };

test("the E22 request with overlap_frames:0 is still content-sized, not 25 identical 175-frame windows", () => {
  // This is the exact shape SUITE 404 E22 sent: a completed prompt list, an explicit zero overlap,
  // a 180-second target and no segment_seconds.
  const built = planSegmentRequest({ prompts: E22.prompts, overlap_frames: 0, total_seconds: 180 });
  assert.equal(built.adaptive, true, "a zero overlap is the hard-cut default, not a fixed-length override");
  assert.equal(built.windows.length, E22.prompts.length);
  const lengths = built.plan.segmentLengths as number[];
  assert.ok(new Set(lengths).size > 1, `content-sized windows differ by prompt (got ${JSON.stringify(lengths)})`);
  assert.ok(lengths.some((length) => length !== 175), "every window was not forced to the 175-frame default");
  assert.ok(lengths.every((length) => Number.isInteger(length) && length >= 5 && (length - 5) % 17 === 0));
  assert.equal(built.plan.promptValidation.performed, true);
  assert.notEqual(built.plan.promptValidation.status, "not_performed");
});

test("an explicit nonzero overlap or segment_seconds keeps the manual fixed-length escape hatch", () => {
  const fixed = planSegmentRequest({ prompts: E22.prompts, overlap_frames: 22 });
  assert.equal(fixed.adaptive, false);
  const seconds = planSegmentRequest({ prompts: E22.prompts, segment_seconds: 7.3 });
  assert.equal(seconds.adaptive, false);
  assert.deepEqual([...new Set(seconds.windows.map((window) => Number((window as { end?: number }).end) - Number((window as { start?: number }).start)))], [175]);
});

test("a placeholder plan never claims that prompt validation was performed", () => {
  const pending = planSegmentRequest({ prompts: [] });
  assert.equal(pending.plan.promptValidation.performed, false);
  assert.equal(pending.plan.promptValidation.status, "not_performed");
  const placeholder = validatePromptPlan(["Draft"], [{ start: 0, end: 175, prompt: "Draft" }]);
  assert.equal(placeholder.performed, false);
  assert.match(String(placeholder.reason), /placeholder/);
});

test("a stored plan's summary reports the real prompt audit, never a hard-coded not_performed", () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-plan-audit-"));
  try {
    const built = planSegmentRequest({ prompts: E22.prompts, overlap_frames: 0, total_seconds: 180 });
    const store = new DirectorPlanStore(dir);
    const saved = store.save({
      app: "h3-piflow-director", mode: "t2v", windows: built.windows as never,
      frames: built.plan.frames, seconds: built.plan.seconds,
      segmentLengths: built.plan.segmentLengths, overlapFrames: 0,
      pacing: built.plan.pacing, promptValidation: built.plan.promptValidation,
    });
    const summary = planSummary(saved);
    assert.equal((summary.promptValidation as { performed: boolean }).performed, true);
    assert.notEqual((summary.promptValidation as { status: string }).status, "not_performed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
