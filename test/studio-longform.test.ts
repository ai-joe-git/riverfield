import { test } from "node:test";
import assert from "node:assert/strict";
import { groupShotsIntoWindows, planActs, scaffoldScenes, validateScreenplay } from "../server/studio-plan.ts";
import type { StudioScenePlan } from "../server/studio-types.ts";

test("a 30-minute episode is planned as five acts, ninety scenes and bounded writer contexts", () => {
  const scaffold = planActs(1800);
  assert.equal(scaffold.actCount, 5);
  assert.equal(scaffold.sceneCount, 90);
  assert.equal(scaffold.acts.reduce((sum, act) => sum + act.sceneCount, 0), 90);
  assert.equal(scaffold.writerChunks.length, 15);
  assert.ok(scaffold.writerChunks.every((chunk) => chunk.to - chunk.from + 1 <= 6));
  assert.equal(scaffold.writerChunks.at(-1)!.to, 90);
  const slots = scaffoldScenes(scaffold, { productionSlug: "longform" });
  assert.equal(slots.length, 90);
  assert.equal(new Set(slots.map((slot) => slot.id)).size, 90);
  assert.equal(slots.at(-1)!.number, 90);
});

test("a full 30-minute screenplay validates against its own runtime without padding", () => {
  const scaffold = planActs(1800);
  const slots = scaffoldScenes(scaffold, { productionSlug: "longform" });
  const scenes: StudioScenePlan[] = slots.map((slot, index) => ({
    id: slot.id, number: slot.number, act: slot.act, title: `Scene ${slot.number}`, location: "Apartment",
    characters: ["SHELDON"], synopsis: "A beat advances the episode.", action: "Sheldon crosses the room and reacts to the new problem.",
    dialogue: [{ speaker: "SHELDON", line: "That is not the agreement." }],
    shots: [
      { id: `a${index}`, description: "A wide shot establishes the room.", camera: "wide, static" },
      { id: `b${index}`, description: "Sheldon reacts.", camera: "close-up" },
    ],
    targetSeconds: slot.targetSeconds, transition: index === slots.length - 1 ? "end" : "cut",
    soundscape: "Room tone.", music: "N/A", status: "written",
  }));
  const validation = validateScreenplay(scenes, { requestedSeconds: 1800, castKeys: ["SHELDON"], language: "English" });
  assert.equal(validation.performed, true);
  assert.ok(validation.totalSeconds >= 1800 * 0.85, `the plan covers ${validation.totalSeconds}s`);
  assert.ok(!validation.issues.some((issue) => issue.blocking), JSON.stringify(validation.issues.filter((issue) => issue.blocking)));
  const windows = scenes.flatMap((scene) => groupShotsIntoWindows(scene));
  assert.equal(windows.length, 180, "a 20-second scene splits into two native windows");
  assert.ok(windows.every((window) => window.targetSeconds <= 15.001));
});
