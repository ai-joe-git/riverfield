import { test } from "node:test";
import assert from "node:assert/strict";
import { referenceSelection, sceneReferences, sceneSettingBlock } from "../server/studio-references.ts";

const asset = (id: string, label: string, category: string) => ({ id, productionId: "p", kind: "image", label, category, tags: [], path: `/tmp/${id}.png` });
const block = (id: string, kind: string, key: string, label: string, text: string, assets: string[] = [], extra: Record<string, unknown> = {}) => ({
  id, productionId: "p", kind, key, label, aliases: [], text, hash: `hash-${id}`, version: 1, status: "draft",
  source: { method: "text", assetIds: assets, assetHashes: Object.fromEntries(assets.map((a) => [a, `sha-${a}`])) },
  createdAt: "", createdBy: "test", updatedAt: "", ...extra,
});
const scene = (overrides: Record<string, unknown> = {}) => ({
  id: "s1", number: 1, act: 1, title: "The Copper Key", location: "Ocean Observation Window",
  characters: ["TIK_7", "LUNA_MOTH"], synopsis: "TIK-7 uses the copper key while the moth watches.",
  action: "The robot turns the copper key in the hatch.", dialogue: [], targetSeconds: 10,
  shots: [{ id: "sh1", description: "TIK-7 holds the copper key.", camera: "medium", cast: [] }],
  status: "written", ...overrides,
});

function fixture() {
  const blocks: Record<string, unknown> = {};
  for (const row of [
    block("lb-style", "STYLE", "STUDIO_STYLE", "production style", "Photorealistic practical miniature.", ["asset-style"]),
    block("lb-tik", "CHARACTER", "TIK_7", "TIK-7", "A brass clockwork robot with amber eyes.", ["asset-tik"], { entityKind: "robot" }),
    block("lb-moth", "CHARACTER", "LUNA_MOTH", "Luna Moth", "A pale turquoise luna moth.", ["asset-moth"], { entityKind: "creature" }),
    block("lb-room", "SETTING", "OBSERVATORY_ROOM", "Underwater Observatory Room", "A steel room with a circular observation window.", ["asset-room"], { zones: ["Ocean Observation Window", "Maintenance Workbench"] }),
    block("lb-key", "PROP", "COPPER_KEY", "Copper Winding Key", "A small copper key with a circular bow.", ["asset-key"], { entityKind: "object" }),
  ]) blocks[row.id as string] = row;
  const snapshot = {
    production: { id: "p", title: "P", style: "Photorealistic practical miniature." },
    lockedBlocks: blocks,
    assets: Object.fromEntries([
      asset("asset-style", "style", "references"), asset("asset-tik", "TIK-7", "characters"),
      asset("asset-moth", "Luna Moth", "characters"), asset("asset-room", "Room", "environments"),
      asset("asset-key", "Copper Key", "props"),
    ].map((a) => [a.id, a])),
  };
  const identity = {
    cast: [
      { key: "TIK_7", name: "TIK-7", description: "brass robot", recurring: true, source: "design", blockId: "lb-tik" },
      { key: "LUNA_MOTH", name: "Luna Moth", description: "moth", recurring: true, source: "design", blockId: "lb-moth" },
    ],
    settings: [{ key: "OBSERVATORY_ROOM", name: "Underwater Observatory Room", description: "room", blockId: "lb-room" }],
    style: "Photorealistic practical miniature.", productionTitle: "P", approval: "draft",
  };
  return { snapshot: snapshot as any, identity: identity as any };
}

test("a robot, a creature, the environment and the named prop all reach their Picture slots", () => {
  const { snapshot, identity } = fixture();
  const refs = sceneReferences(snapshot, identity, scene() as any);
  assert.deepEqual(refs.assets, ["asset-tik", "asset-moth", "asset-room", "asset-key"]);
  assert.deepEqual(refs.missing, []);
  assert.deepEqual((refs.pictures ?? []).map((picture) => [picture.picture, picture.kind, picture.label]), [
    [1, "character", "TIK-7"], [2, "character", "Luna Moth"], [3, "setting", "Underwater Observatory Room"], [4, "prop", "Copper Winding Key"],
  ]);
  assert.equal(refs.byBlock.get("TIK_7"), 0);
  assert.equal(refs.byBlock.get("lb-moth"), 1);
  assert.equal(refs.settingIndex, 2);
});

test("a scene that does not name the prop does not receive it", () => {
  const { snapshot, identity } = fixture();
  const refs = sceneReferences(snapshot, identity, scene({
    title: "The Jammed Hatch", synopsis: "TIK-7 pulls the hatch.",
    action: "The robot pulls the hatch.", shots: [{ id: "sh1", description: "TIK-7 strains against the hatch.", camera: "wide", cast: [] }],
  }) as any);
  assert.deepEqual(refs.assets, ["asset-tik", "asset-moth", "asset-room"]);
});

test("a required character with no asset blocks the scene before the GPU", () => {
  const { snapshot, identity } = fixture();
  const refs = sceneReferences(snapshot, identity, scene({ characters: ["TIK_7", "MISSING_BOT"] }) as any);
  assert.ok(refs.missing.some((item) => /character reference: MISSING_BOT/.test(item)));
});

test("more than nine mandatory references is a blocking capacity error", () => {
  const { snapshot, identity } = fixture();
  const many = Array.from({ length: 10 }, (_, index) => `BOT_${index}`);
  for (const key of many) {
    const id = `lb-${key}`;
    snapshot.lockedBlocks[id] = block(id, "CHARACTER", key, key, `Robot ${key}.`, [`asset-${key}`]);
    snapshot.assets[`asset-${key}`] = asset(`asset-${key}`, key, "characters");
    identity.cast.push({ key, name: key, description: "robot", recurring: true, source: "design", blockId: id });
  }
  const refs = sceneReferences(snapshot, identity, scene({ characters: many }) as any);
  assert.ok(refs.missing.some((item) => /reference capacity/.test(item)));
});

test("a generic word never selects a character or a prop by partial name", () => {
  const { snapshot, identity } = fixture();
  snapshot.lockedBlocks["lb-mark"] = block("lb-mark", "CHARACTER", "MARK_STRONG", "Mark Strong", "A stern man in a coat.", ["asset-mark"]);
  snapshot.assets["asset-mark"] = asset("asset-mark", "Mark Strong", "characters");
  identity.cast.push({ key: "MARK_STRONG", name: "Mark Strong", description: "man", recurring: true, source: "design", blockId: "lb-mark" });
  const refs = sceneReferences(snapshot, identity, scene({
    title: "The Position", synopsis: "Mark the exact position of the hatch.", action: "A strong wind rattles the glass.",
    shots: [{ id: "sh1", description: "Mark the position, then brace against the strong wind.", camera: "wide", cast: [] }],
  }) as any);
  assert.ok(!refs.pictures?.some((picture) => picture.label === "Mark Strong"), "ordinary verbs and adjectives are not identities");
});

test("a distinctive creature word still resolves its canonical identity", () => {
  const { snapshot, identity } = fixture();
  const refs = sceneReferences(snapshot, identity, scene({
    title: "The Wing", synopsis: "The moth flutters behind the glass.", action: "A tiny wing peeks out.",
    shots: [{ id: "sh1", description: "The moth watches from the jar.", camera: "close", cast: [] }],
  }) as any);
  assert.ok(refs.pictures?.some((picture) => picture.label === "Luna Moth"));
});

test("a required story prop that cannot fit the Picture slots is a blocking capacity error", () => {
  const { snapshot, identity } = fixture();
  snapshot.lockedBlocks["lb-key"].critical = true;
  for (let index = 0; index < 9; index += 1) {
    const key = `BOT_${index}`;
    snapshot.lockedBlocks[`lb-${key}`] = block(`lb-${key}`, "CHARACTER", key, key, `Robot ${key}.`, [`asset-${key}`]);
    snapshot.assets[`asset-${key}`] = asset(`asset-${key}`, key, "characters");
    identity.cast.push({ key, name: key, description: "robot", recurring: true, source: "design", blockId: `lb-${key}` });
  }
  const refs = sceneReferences(snapshot, identity, scene({ characters: Array.from({ length: 9 }, (_, index) => `BOT_${index}`), synopsis: "They use the copper key." }) as any);
  assert.ok(refs.missing.some((item) => /reference capacity: required prop/.test(item)));
});

test("a common material does not select a prop; the distinctive head does", () => {
  const { snapshot, identity } = fixture();
  snapshot.lockedBlocks["lb-pipe"] = block("lb-pipe", "PROP", "COPPER_PIPE", "Copper Pipe", "A copper pipe.", ["asset-pipe"]);
  snapshot.assets["asset-pipe"] = asset("asset-pipe", "Copper Pipe", "props");
  const refs = sceneReferences(snapshot, identity, scene({
    title: "The Pipe", synopsis: "RUST nudges the copper pipe.", action: "The pipe rolls across the floor.",
    shots: [{ id: "sh1", description: "The copper pipe is on the bench.", camera: "insert", cast: [] }],
  }) as any);
  assert.ok(refs.pictures?.some((picture) => picture.label === "Copper Pipe"));
  assert.ok(!refs.pictures?.some((picture) => picture.label === "Copper Winding Key"), "copper alone is not the key");
});

test("a multi-word identity is not assembled from words distributed across a sentence", () => {
  const { snapshot, identity } = fixture();
  snapshot.lockedBlocks["lb-nova"] = block("lb-nova", "CHARACTER", "NOVA_LANE", "Nova Lane", "A pilot.", ["asset-nova"]);
  snapshot.assets["asset-nova"] = asset("asset-nova", "Nova Lane", "characters");
  identity.cast.push({ key: "NOVA_LANE", name: "Nova Lane", description: "pilot", recurring: true, source: "design", blockId: "lb-nova" });
  const refs = sceneReferences(snapshot, identity, scene({
    title: "The Lane", synopsis: "A nova flares outside while TIK-7 waits in the lane.", action: "Light spills down the lane.",
    shots: [{ id: "sh1", description: "The nova fades; the lane is empty.", camera: "wide", cast: [] }],
  }) as any);
  assert.ok(!refs.pictures?.some((picture) => picture.label === "Nova Lane"));
});

test("an accepted optional variant is used instead of its canonical parent", () => {
  const { snapshot } = fixture();
  snapshot.lockedBlocks["lb-variant"] = block("lb-variant", "SETTING", "BENCH_VIEW", "Bench View", "A closer bench view.",
    ["asset-variant"], { zones: ["Bench Surface"], variantOf: "lb-room", optional: true });
  snapshot.assets["asset-variant"] = asset("asset-variant", "Bench View", "environments");
  const scene = { environmentKey: "BENCH_VIEW", location: "Maintenance Workbench", shots: [] } as any;
  assert.equal(sceneSettingBlock(snapshot, scene)?.id, "lb-variant");
});

test("a rejected optional variant falls back to its eligible canonical parent", () => {
  const { snapshot } = fixture();
  snapshot.lockedBlocks["lb-variant"] = block("lb-variant", "SETTING", "BENCH_VIEW", "Bench View", "A closer bench view.",
    ["asset-variant"], { zones: ["Bench Surface"], variantOf: "lb-room", optional: true });
  snapshot.assets["asset-variant"] = { ...asset("asset-variant", "Bench View", "environments"),
    lineage: { qa: { status: "rejected" } } };
  const scene = { environmentKey: "BENCH_VIEW", location: "Maintenance Workbench", shots: [] } as any;
  assert.equal(sceneSettingBlock(snapshot, scene)?.id, "lb-room");
});

test("a plant standing in a named planter still receives its canonical reference", () => {
  const { snapshot, identity } = fixture();
  snapshot.lockedBlocks["lb-seedling"] = block("lb-seedling", "CHARACTER", "SEEDLING", "Wilted Seedling",
    "A small green seedling planted in a small round terracotta planter.", ["asset-seedling"], { entityKind: "plant" });
  snapshot.assets["asset-seedling"] = asset("asset-seedling", "Wilted Seedling", "characters");
  identity.cast.push({ key: "SEEDLING", name: "Wilted Seedling", recurring: true, source: "design", blockId: "lb-seedling",
    description: "A small green seedling planted in a small round terracotta planter." });
  const design = {
    style: "Photorealistic practical miniature.",
    entities: [{ key: "SEEDLING", label: "Wilted Seedling", kind: "plant", description: "Planted in a terracotta planter." }],
    settings: [{ key: "OBSERVATORY_ROOM", label: "Underwater Observatory Room", description: "room",
      zones: ["Ocean Observation Window"], fixtures: ["Small Round Terracotta Planter", "Maintenance Workbench"] }],
    props: [], constraints: [], dialogueFree: false,
  } as any;
  const refs = sceneReferences(snapshot, identity, scene({
    title: "The Discovery", synopsis: "TIK-7 inspects the dry soil near the planter.",
    action: "The robot rolls to the planter and the moth watches.", characters: ["TIK_7", "LUNA_MOTH"],
    shots: [{ id: "sh1", description: "TIK-7 nudges the planter.", camera: "medium", cast: [] }],
  }) as any, [], design);
  assert.ok(refs.pictures?.some((picture) => picture.label === "Wilted Seedling"), "the seedling is visible through its planter");
  const selection = referenceSelection(refs, { characters: ["TIK_7", "LUNA_MOTH"] });
  assert.ok(selection.characters.includes("SEEDLING"));
});

test("the compiled window selection follows the reference manifest, not the writer's omissions", () => {
  const selection = referenceSelection({
    assets: ["asset-tik", "asset-room"], byBlock: new Map(), missing: [],
    pictures: [{ assetId: "asset-tik", picture: 1, label: "TIK-7", kind: "character", key: "TIK_7" },
      { assetId: "asset-room", picture: 2, label: "Room", kind: "setting", key: "OBSERVATORY_ROOM" }],
  }, { characters: [] });
  assert.deepEqual(selection.characters, ["TIK_7"]);
  assert.equal(selection.setting, "OBSERVATORY_ROOM");
});
