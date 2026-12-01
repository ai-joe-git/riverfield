import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRegistry } from "../server/registry.ts";
import { WRITER_MODES, writerModes, writerSystemPrompt } from "../server/prompt-writer.ts";
import { reviewPlan } from "../server/review-plan.ts";
import { H3DirectorForMode } from "../server/h3-plan.ts";
import { plainBatchValues } from "../server/director-request.ts";

const { apps } = loadRegistry(process.cwd());
const byId = (id: string) => apps.find((app) => app.id === id)!;

test("the writer contract is the enhancer's own system prompt, per mode", () => {
  const writer = byId("prompt-enhancer");
  assert.deepEqual(writerModes(writer), [...WRITER_MODES]);
  const ref2va = writerSystemPrompt(writer, "ref2va")!;
  assert.equal(ref2va.mode, "ref2va");
  assert.match(ref2va.system, /subject_definitions/);
  assert.match(ref2va.system, /retention_analysis/);
  assert.match(ref2va.system, /<Picture N>/);
  const fl2va = writerSystemPrompt(writer, "fl2va")!;
  assert.match(fl2va.system, /Video Prompt Writing Guide/);
  assert.notEqual(ref2va.system, fl2va.system);
  assert.equal(writerSystemPrompt(writer, "nope"), null);
  assert.equal(writerSystemPrompt(byId("h3-piflow-director"), "fl2va"), null, "only the writer app carries the presets");
});

test("review plans are systematic when quick and complete when deep", () => {
  const quick = reviewPlan({ seconds: 12.25 });
  assert.equal(quick.depth, "quick");
  assert.equal(quick.frames.length, 3);
  assert.ok(quick.frames.every((s) => s > 0 && s < 12.25));
  assert.ok(quick.checklist.some((line) => /soundtrack|audio/i.test(line)));
  const deep = reviewPlan({ seconds: 12.25, depth: "deep" });
  assert.equal(deep.depth, "deep");
  assert.equal(deep.frames.length, 9);
  assert.ok(deep.checklist.length > quick.checklist.length);
  assert.ok(deep.checklist.some((line) => /reference/i.test(line)));
  // An unknown duration still yields the contract, with no invented timestamps.
  const unknown = reviewPlan({ depth: "quick" });
  assert.deepEqual(unknown.frames, []);
  assert.equal(unknown.seconds, null);
});

test("automation routes both conditioning modes to the pi-H3 DWD Director", () => {
  assert.equal(H3DirectorForMode.fl2va, "h3-piflow-director");
  assert.equal(H3DirectorForMode.ref2va, "h3-piflow-director");
});

test("a plain batch run writes its own prompts unless the caller restates the enhancer", () => {
  const saved = { production_id: "suite-404", prompt_enhancer: true, flex_mode: "fl2va", segment_windows: "{}" };
  // Nothing supplied: the plan's audited value must not switch the inline writer back on.
  assert.equal("prompt_enhancer" in plainBatchValues(saved, {}, {}), false);
  // An explicit choice is kept in both directions.
  assert.equal(plainBatchValues(saved, { prompt_enhancer: false }, { prompt_enhancer: false }).prompt_enhancer, false);
  assert.equal(plainBatchValues(saved, { prompt_enhancer: true }, { prompt_enhancer: true }).prompt_enhancer, true);
  // Everything else the plan carries still wins.
  const merged = plainBatchValues(saved, { render_profile: "build" }, {});
  assert.equal(merged.production_id, "suite-404");
  assert.equal(merged.flex_mode, "fl2va");
  assert.equal(merged.render_profile, "build");
});
