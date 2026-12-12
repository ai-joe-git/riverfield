import { test } from "node:test";
import assert from "node:assert/strict";
import { referencePlan } from "../server/studio-reference-plan.ts";
import { matchingSettingBlock } from "../server/studio-references.ts";

const block = (id: string, kind: string, key: string, text: string, assets: string[] = []) => ({
  id, kind, key, label: key.replace(/_/g, " "), text, status: "draft", isDefault: kind === "STYLE",
  source: { method: "text", assetIds: assets, assetHashes: {} },
});

function snapshot(blocks: any[], assets: Record<string, any> = {}) {
  return { production: { id: "off" }, lockedBlocks: Object.fromEntries(blocks.map((b) => [b.id, b])), assets } as any;
}

test("a new production plans character, environment and prop references; STYLE stays text-only", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Flat painted 1980s illustration, lavender sky, orange sun."),
    block("lb-kei", "CHARACTER", "KEI", "A young man in a dark school jacket."),
    block("lb-radio", "CHARACTER", "RADIO", "A vintage car radio with a painted face."),
    block("lb-car", "SETTING", "CAR", "The interior of a parked sedan."),
    block("lb-extra", "CHARACTER", "EXTRA", "Someone not in the cast."),
  ]);
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }, { key: "RADIO", blockId: "lb-radio" }] } as any, { verifyFiles: false });
  assert.deepEqual(plan.map((job) => job.key), ["KEI", "RADIO", "CAR"], "text-only STYLE is not a mandatory image job");
  assert.ok(plan.every((job) => job.kind !== "STYLE"));
  assert.ok(plan.every((job) => job.app === "h3-image"));
  assert.equal(plan.find((job) => job.key === "KEI")!.category, "characters");
  assert.match(plan.find((job) => job.key === "KEI")!.prompt, /four views|front/i);
  const setting = plan.find((job) => job.key === "CAR")!;
  assert.equal(setting.category, "environments");
  assert.match(setting.prompt, /^Empty environment plate/);
  assert.match(setting.prompt, /No people/i);
});

test("an explicitly requested visual style reference still generates a STYLE job", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Flat painted 1980s illustration, lavender sky, orange sun."),
    block("lb-kei", "CHARACTER", "KEI", "A young man in a dark school jacket."),
  ]);
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any, { styleReference: true, verifyFiles: false });
  assert.equal(plan[0].kind, "STYLE");
  assert.equal(plan[0].app, "h3-image");
  assert.match(plan[0].prompt, /non-narrative visual style reference/i);
});

test("an existing style plate is not an edit base: references are text-to-image", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Flat painted 1980s illustration.", ["asset-style"]),
    block("lb-kei", "CHARACTER", "KEI", "A young man in a dark school jacket."),
  ], { "asset-style": { id: "asset-style", kind: "image", path: "/tmp/style.png" } });
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any, { verifyFiles: false });
  assert.deepEqual(plan.map((job) => job.key), ["KEI"]);
  assert.equal(plan[0].app, "h3-image");
});

test("blocks that already own a reference are not regenerated", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Style.", ["asset-style"]),
    block("lb-kei", "CHARACTER", "KEI", "A young man.", ["asset-kei"]),
    block("lb-car", "SETTING", "CAR", "A car interior.", ["asset-car"]),
  ], { "asset-style": { id: "asset-style", kind: "image" }, "asset-kei": { id: "asset-kei", kind: "image" }, "asset-car": { id: "asset-car", kind: "image" } });
  assert.deepEqual(referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any, { verifyFiles: false }), []);
});

test("force regenerates a reference that already exists", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Style.", ["asset-style"]),
    block("lb-kei", "CHARACTER", "KEI", "A young man.", ["asset-kei"]),
  ], { "asset-style": { id: "asset-style", kind: "image", path: "/tmp/style.png" }, "asset-kei": { id: "asset-kei", kind: "image", path: "/tmp/kei.png" } });
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any, { force: true, verifyFiles: false, styleReference: true });
  assert.deepEqual(plan.map((job) => job.key), ["STUDIO_STYLE", "KEI"]);
  assert.equal(plan[0].app, "h3-image");
  assert.equal(plan[1].app, "h3-image");
});

test("the authored medium wins over a transcribed plate", () => {
  const snap = snapshot([block("lb-style", "STYLE", "STUDIO_STYLE", "A road, a sun, a blue rectangle.")]);
  const plan = referencePlan(snap, { cast: [] } as any, { style: "Flat painted 1980s illustration, lavender sky.", verifyFiles: false, styleReference: true });
  assert.match(plan[0].prompt, /Flat painted 1980s illustration/);
  assert.doesNotMatch(plan[0].prompt, /blue rectangle/);
});


test("non-human entities keep their own anatomy in the sheet prompt", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Photorealistic orbital greenhouse, amber and blue, film grain."),
    { ...block("lb-robo", "CHARACTER", "ROBO_1", "A small rounded ivory ceramic robot with two cyan eyes and three fingers."), entityKind: "robot" },
    { ...block("lb-seed", "CHARACTER", "SEEDLING", "A tiny green seedling in a transparent planter."), entityKind: "plant" },
    block("lb-man", "CHARACTER", "PILOT", "A tired pilot in a grey flight suit."),
    block("lb-prop", "PROP", "PLANTER", "A transparent cylindrical planter."),
  ]);
  const plan = referencePlan(snap, { cast: [{ key: "ROBO_1", blockId: "lb-robo" }, { key: "SEEDLING", blockId: "lb-seed" }, { key: "PILOT", blockId: "lb-man" }] } as any, { verifyFiles: false });
  const robot = plan.find((job) => job.key === "ROBO_1")!;
  assert.equal(robot.entityKind, "robot");
  assert.match(robot.prompt, /mechanical|robot/i);
  assert.match(robot.prompt, /no human|no clothing/i);
  const plant = plan.find((job) => job.key === "SEEDLING")!;
  assert.equal(plant.entityKind, "plant");
  assert.match(plant.prompt, /botanical|plant|seedling/i);
  const human = plan.find((job) => job.key === "PILOT")!;
  assert.equal(human.entityKind, "human");
  assert.match(human.prompt, /outfit/i);
  const prop = plan.find((job) => job.key === "PLANTER")!;
  assert.equal(prop.category, "props");
  assert.match(prop.prompt, /^Prop reference sheet/i);
});

test("no painted-illustration tail is appended to a live-action style", () => {
  const snap = snapshot([block("lb-style", "STYLE", "STUDIO_STYLE", "Photorealistic near-future orbital greenhouse, warm amber against cold blue, subtle grain.")]);
  const plan = referencePlan(snap, { cast: [] } as any, { verifyFiles: false, styleReference: true });
  assert.doesNotMatch(plan[0].prompt, /Painted illustration/i);
  assert.match(plan[0].prompt, /Photorealistic/);
});


test("a designed environment covers its named zones", () => {
  const green = { ...block("lb-green", "SETTING", "ORBITAL_GREENHOUSE", "Orbital Greenhouse with an observation window and dormant benches."),
    zones: ["Observation Window", "Dormant Plant Benches"] };
  const snap = snapshot([green]);
  assert.equal(matchingSettingBlock(snap, "Observation Window")?.id, "lb-green");
  assert.equal(matchingSettingBlock(snap, "Dormant Plant Benches")?.id, "lb-green");
  assert.equal(matchingSettingBlock(snap, "Maintenance Dock"), undefined);
});
