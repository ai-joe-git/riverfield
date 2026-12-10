import { test } from "node:test";
import assert from "node:assert/strict";
import { referencePlan } from "../server/studio-reference-plan.ts";

const block = (id: string, kind: string, key: string, text: string, assets: string[] = []) => ({
  id, kind, key, label: key.replace(/_/g, " "), text, status: "draft", isDefault: kind === "STYLE",
  source: { method: "text", assetIds: assets, assetHashes: {} },
});

function snapshot(blocks: any[], assets: Record<string, any> = {}) {
  return { production: { id: "off" }, lockedBlocks: Object.fromEntries(blocks.map((b) => [b.id, b])), assets } as any;
}

test("a new production plans one style plate, then sheets and empty plates from it", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Flat painted 1980s illustration, lavender sky, orange sun."),
    block("lb-kei", "CHARACTER", "KEI", "A young man in a dark school jacket."),
    block("lb-radio", "CHARACTER", "RADIO", "A vintage car radio with a painted face."),
    block("lb-car", "SETTING", "CAR", "The interior of a parked sedan."),
    block("lb-extra", "CHARACTER", "EXTRA", "Someone not in the cast."),
  ]);
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }, { key: "RADIO", blockId: "lb-radio" }] } as any);
  assert.equal(plan[0].kind, "STYLE");
  assert.equal(plan[0].app, "h3-image");
  assert.deepEqual(plan.slice(1).map((job) => job.key), ["KEI", "RADIO", "CAR"]);
  assert.ok(plan.slice(1).every((job) => job.app === "h3-image-edit"));
  assert.equal(plan.find((job) => job.key === "KEI")!.category, "characters");
  assert.match(plan.find((job) => job.key === "KEI")!.prompt, /four views|front/i);
  const setting = plan.find((job) => job.key === "CAR")!;
  assert.equal(setting.category, "environments");
  assert.match(setting.prompt, /^Empty environment plate/);
  assert.match(setting.prompt, /No people/i);
});

test("an existing style plate is the edit base for every other reference", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Flat painted 1980s illustration.", ["asset-style"]),
    block("lb-kei", "CHARACTER", "KEI", "A young man in a dark school jacket."),
  ], { "asset-style": { id: "asset-style", path: "/tmp/style.png" } });
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any);
  assert.deepEqual(plan.map((job) => job.key), ["KEI"]);
  assert.equal(plan[0].app, "h3-image-edit");
});

test("blocks that already own a reference are not regenerated", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Style.", ["asset-style"]),
    block("lb-kei", "CHARACTER", "KEI", "A young man.", ["asset-kei"]),
    block("lb-car", "SETTING", "CAR", "A car interior.", ["asset-car"]),
  ], { "asset-style": { id: "asset-style" }, "asset-kei": { id: "asset-kei" }, "asset-car": { id: "asset-car" } });
  assert.deepEqual(referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any), []);
});

test("force regenerates a reference that already exists", () => {
  const snap = snapshot([
    block("lb-style", "STYLE", "STUDIO_STYLE", "Style.", ["asset-style"]),
    block("lb-kei", "CHARACTER", "KEI", "A young man.", ["asset-kei"]),
  ], { "asset-style": { id: "asset-style", path: "/tmp/style.png" }, "asset-kei": { id: "asset-kei", path: "/tmp/kei.png" } });
  const plan = referencePlan(snap, { cast: [{ key: "KEI", blockId: "lb-kei" }] } as any, { force: true });
  assert.deepEqual(plan.map((job) => job.key), ["STUDIO_STYLE", "KEI"]);
  assert.equal(plan[0].app, "h3-image");
  assert.equal(plan[1].app, "h3-image-edit");
});

test("the authored medium wins over a transcribed plate", () => {
  const snap = snapshot([block("lb-style", "STYLE", "STUDIO_STYLE", "A road, a sun, a blue rectangle.")]);
  const plan = referencePlan(snap, { cast: [] } as any, { style: "Flat painted 1980s illustration, lavender sky." });
  assert.match(plan[0].prompt, /Flat painted 1980s illustration/);
  assert.doesNotMatch(plan[0].prompt, /blue rectangle/);
});
