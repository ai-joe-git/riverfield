import { test } from "node:test";
import assert from "node:assert/strict";
import { groupShotsIntoWindows, normalizeDialogue, planActs, scaffoldScenes, validateScreenplay } from "../server/studio-plan.ts";
import type { StudioScenePlan } from "../server/studio-types.ts";

const scene = (overrides: Partial<StudioScenePlan> = {}): StudioScenePlan => ({
  id: "prod-e01-sc001", number: 1, act: 1, title: "Pilot", location: "Apartment",
  characters: ["SHELDON"], synopsis: "Sheldon plans a trip.", action: "Sheldon packs a suitcase and argues with Leonard.",
  dialogue: [{ speaker: "SHELDON", line: "I have a system." }],
  shots: [
    { id: "s1", description: "Wide of the apartment", camera: "wide, static" },
    { id: "s2", description: "Sheldon folds a shirt", camera: "insert" },
    { id: "s3", description: "Leonard reacts", camera: "close-up" },
  ],
  targetSeconds: 15, transition: "cut", soundscape: "Room tone.", music: "N/A", status: "written", ...overrides,
});

test("a 30-second sketch and a 30-minute episode share one hierarchy", () => {
  const short = planActs(30);
  assert.equal(short.actCount, 1);
  assert.equal(short.sceneCount, 2);
  assert.ok(short.acts[0].seconds >= 30 && short.acts[0].seconds <= 31);

  const episode = planActs(180);
  assert.equal(episode.actCount, 3);
  assert.ok(episode.sceneCount >= 8 && episode.sceneCount <= 15, `unexpected scene count ${episode.sceneCount}`);
  assert.equal(episode.acts.reduce((sum, act) => sum + act.sceneCount, 0), episode.sceneCount);

  const longform = planActs(1800);
  assert.equal(longform.actCount, 5);
  assert.ok(longform.sceneCount >= 60, `a 30-minute episode needs a real scene plan, got ${longform.sceneCount}`);
  assert.ok(longform.writerChunks.every((chunk) => chunk.to - chunk.from + 1 <= 6), "writer contexts stay bounded");
  assert.equal(longform.writerChunks.at(-1)!.to, longform.sceneCount);
});

test("scaffold ids are deterministic, unique and ordered", () => {
  const scenes = scaffoldScenes(planActs(180), { productionSlug: "the-big-bang-theory" });
  assert.equal(new Set(scenes.map((row) => row.id)).size, scenes.length);
  assert.equal(scenes[0].id, "the-big-bang-theory-e01-sc001");
  assert.equal(scenes[1].number, 2);
  assert.equal(scenes.at(-1)!.number, scenes.length);
});

test("screenplay validation blocks missing action, unknown speakers and duplicate ids", () => {
  const bad = scene({ dialogue: [{ speaker: "NOBODY", line: "Who am I?" }] });
  const validation = validateScreenplay([bad, scene({ id: bad.id, action: "" })], { requestedSeconds: 30, castKeys: ["SHELDON"] });
  assert.equal(validation.performed, true);
  assert.ok(validation.issues.some((issue) => issue.code === "duplicate-id" && issue.blocking));
  assert.ok(validation.issues.some((issue) => issue.code === "no-action" && issue.blocking));
  assert.ok(validation.issues.some((issue) => issue.code === "unknown-speaker" && issue.blocking));
});

test("duration shortfall is reported, never silently padded", () => {
  const validation = validateScreenplay([scene()], { requestedSeconds: 60, castKeys: ["SHELDON"] });
  assert.ok(validation.shortfallSeconds > 0);
  assert.ok(validation.issues.some((issue) => issue.code === "shortfall" && !issue.blocking));
  assert.equal(validation.totalSeconds, 15);
});

test("shots group into native windows no longer than 15 seconds", () => {
  const windows = groupShotsIntoWindows(scene({ targetSeconds: 22, shots: Array.from({ length: 6 }, (_, i) => ({
    id: `s${i}`, description: `beat ${i}`, camera: "close-up",
  })) }));
  assert.equal(windows.length, 2);
  for (const window of windows) assert.ok(window.targetSeconds <= 15.001);
  assert.equal(windows.flatMap((window) => window.shots).length, 6);
});

test("dialogue normalisation keeps exact words and resolves cast keys", () => {
  const lines = normalizeDialogue([
    { speaker: "sheldon", line: "  Bazinga!  " },
    { speaker: "Leonard Hofstadter", line: "No." },
    { speaker: "NARRATOR", line: "" },
  ], ["SHELDON", "LEONARD"]);
  assert.deepEqual(lines, [
    { speaker: "SHELDON", line: "Bazinga!" },
    { speaker: "LEONARD", line: "No." },
  ]);
});

test("a paper-cutout franchise is not given the live-action default style", async () => {
  const { deriveStyle } = await import("../server/studio.ts");
  assert.match(deriveStyle("Create a 45-second South Park episode with a classic paper-cutout look", "South Park", ""), /2D|paper/i);
  assert.match(deriveStyle("a noir thriller in the rain", undefined, ""), /noir|contrast|cinematic/i);
  // An explicit art direction is not a genre: "episode" alone must not force a live-action sitcom.
  const mirror = deriveStyle("Create a full short 1 minute episode of a brand new serie called Dilemna, visually inspired by the universe of Black Mirror in terms of artistic direction and dialogues.", undefined, "");
  assert.match(mirror, /live-action|near-future/i);
  assert.doesNotMatch(mirror, /2D|illustrat/i);
  const nagai = deriveStyle("Create a full short episode of a brand new series called Off, visually inspired by the universe of Hiroshi Nagai's paintings.", undefined, "");
  assert.doesNotMatch(nagai, /sitcom|live-action/i);
  assert.match(nagai, /2D|illustrat|paint/i);
  assert.doesNotMatch(deriveStyle("Create a 30-second comedy episode about a fridge.", undefined, ""), /2D|illustrat/i);
});


test("studio tiers: draft 2+1 at 720p, production 3+1 at 1080p, 2K on request", async () => {
  const { studioRenderTier } = await import("../server/studio.ts");
  const draft = studioRenderTier({ profile: "build", resolution: "" });
  assert.equal(draft.mode, "2+1 Fast (3 steps — Recommended)");
  assert.match(draft.preset, /Fast 720p/);
  assert.deepEqual([draft.width, draft.height], [1280, 704]);
  const production = studioRenderTier({ profile: "production", resolution: "" });
  assert.equal(production.mode, "3+1 Cinema (4 steps — Max Quality)");
  assert.match(production.preset, /Landscape 1080p/);
  assert.deepEqual([production.width, production.height], [1920, 1088]);
  const twoK = studioRenderTier({ profile: "production", resolution: "2k" });
  assert.match(twoK.preset, /Landscape 2K/);
  assert.deepEqual([twoK.width, twoK.height], [2560, 1440]);
});
