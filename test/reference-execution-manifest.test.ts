import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSegmentWindows } from "../server/studio.ts";
import { repairSceneRenderConfig } from "../server/production-run.ts";
import { comparisonPrompt } from "../server/observer-prompts.ts";

const identity = {
  cast: [
    { key: "TIK_7", name: "TIK-7", description: "brass robot", recurring: true, source: "design", blockId: "lb-tik" },
    { key: "LUNA_MOTH", name: "Luna Moth", description: "moth", recurring: true, source: "design", blockId: "lb-moth" },
  ],
  settings: [], style: "photoreal", productionTitle: "P", approval: "draft",
} as any;

const refs = {
  assets: ["asset-tik", "asset-moth", "asset-room", "asset-key"],
  byBlock: new Map([["TIK_7", 0], ["LUNA_MOTH", 1], ["lb-tik", 0], ["lb-moth", 1]]),
  settingIndex: 2,
  missing: [],
  pictures: [
    { assetId: "asset-tik", picture: 1, label: "TIK-7", kind: "character", key: "TIK_7", blockId: "lb-tik" },
    { assetId: "asset-moth", picture: 2, label: "Luna Moth", kind: "character", key: "LUNA_MOTH", blockId: "lb-moth" },
    { assetId: "asset-room", picture: 3, label: "Underwater Observatory Room", kind: "setting" },
    { assetId: "asset-key", picture: 4, label: "Copper Winding Key", kind: "prop" },
  ],
} as any;

const scene = {
  id: "s2", number: 2, act: 1, title: "The Copper Key", location: "Ocean Observation Window",
  characters: ["TIK_7", "LUNA_MOTH"], synopsis: "TIK-7 uses the key.", action: "The robot turns the key.",
  dialogue: [], targetSeconds: 20, status: "written",
  prompts: ["integrated_multimodal_description: <Subject 1> is TIK-7 in <Picture 1>. one",
    "integrated_multimodal_description: <Subject 2> is Luna Moth in <Picture 2>. two"],
  shots: [
    { id: "sh1", description: "TIK-7 holds the key.", camera: "medium", cast: [{ id: "lb-tik", name: "TIK-7", position: "center", depth: "foreground" }] },
    { id: "sh2", description: "The moth lands beside the key.", camera: "close", cast: [] },
  ],
} as any;

test("every generation window receives the scene's ordered pictures, not only the setting", () => {
  const built = buildSegmentWindows(scene, [240, 240], identity, "p", refs.assets, refs, 0);
  const spec = JSON.parse(built.segment_windows) as { windows: Array<{ images: number[] }> };
  assert.equal(spec.windows.length, 2);
  // Each window independently carries all four slots; H3 does not remember a previous window.
  for (const window of spec.windows) assert.deepEqual(window.images, [0, 1, 2, 3]);
});

test("a drift repair clause is appended to every window of only the failing scene", () => {
  const built = buildSegmentWindows(scene, [240, 240], identity, "p", refs.assets, refs, 0);
  const repaired = repairSceneRenderConfig({ ...built as any }, "TIK-7 is <Picture 1>; Luna Moth is <Picture 2>.");
  const spec = JSON.parse(repaired.segment_windows as string) as { windows: Array<{ prompt: string }> };
  assert.ok(spec.windows.every((window) => /Canonical identity check/.test(window.prompt)));
  assert.ok(spec.windows.every((window) => /<Picture 1>/.test(window.prompt)));
  // The story text is preserved, never replaced.
  assert.ok(spec.windows[0].prompt.startsWith("integrated_multimodal_description: <Subject 1>"));
});

test("the comparison pass receives the canonical STYLE and identity text", () => {
  const prompt = comparisonPrompt({
    intended: "TIK-7 turns the copper key while the moth watches.",
    canonicalOpening: "",
    observationJson: { visual: { characters: [] }, shots: [], evidence: [] },
    coverage: "3 frames",
    canonical: {
      style: { text: "Premium photorealistic live-action science-fiction film." },
      entities: [
        { label: "TIK-7", kind: "CHARACTER", text: "Palm-sized clockwork robot with aged-brass body and amber eyes." },
        { label: "Luna Moth", kind: "CHARACTER", text: "Pale turquoise-green wings with two eye spots." },
        { label: "Copper Winding Key", kind: "PROP", text: "Small copper key with a circular bow and square socket." },
      ],
    },
  });
  assert.match(prompt, /CANONICAL PRODUCTION DESIGN/);
  assert.match(prompt, /Premium photorealistic live-action science-fiction film\./);
  assert.match(prompt, /Pale turquoise-green wings/);
  assert.match(prompt, /Small copper key/);
  // The rule that separates drift from cinematography must be explicit.
  assert.match(prompt, /different colour, material, proportion, body plan or scale/i);
  assert.match(prompt, /angle, lens, pose, expression or lighting change is NOT drift/i);
});
