import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { referencePlan } from "../server/studio-reference-plan.ts";
import { sceneReferences } from "../server/studio-references.ts";
import { nativeDependencyGraph } from "../server/studio-dependencies.ts";
import { resolveCast, resolveFranchise } from "../server/studio-identity.ts";
import { referenceStatusOverlay } from "../server/studio-status.ts";
import { explicitCharacterLimits, validateNativeCharacterLimits } from "../server/studio-native.ts";

const block = (id: string, kind: string, key: string, label: string, text = "A complete canonical visual description.", extra: any = {}) => ({
  id, kind, key, label, text, status: "draft", aliases: [], version: 1,
  source: { method: "text", assetIds: [], assetHashes: {} }, ...extra,
});
const image = (id: string) => ({ id, kind: "image", label: id, path: `/tmp/${id}.png`, category: "references" });
const accepted = (id: string, kind: string, key: string, label: string, extra: any = {}) => {
  const asset = image(`asset-${id}`);
  const row = block(id, kind, key, label, "A complete canonical visual description.", extra);
  row.source = { ...row.source, assetIds: [asset.id] };
  return { block: row, asset };
};
const snapshot = (blocks: any[], assets: Record<string, any> = {}) => ({
  production: { id: "p", title: "P" },
  lockedBlocks: Object.fromEntries(blocks.map((row) => [row.id, row])),
  assets,
} as any);
const identity = (key: string, kind: "character" | "setting" | "prop", label = key, extra: any = {}) => ({
  key, kind, label, description: `Canonical ${label} description with enough visual detail for a reference.`, ...extra,
});
const clip = (title: string, characters: string[], location: string, props: string[] = [], brief = "A staged scene with the declared characters.") =>
  ({ title, characters, location, props, seconds: 10, brief });
const plan = (identities: any[], clips: any[]) => ({ title: "P", identities, clips } as any);

function liveFixture() {
  return JSON.parse(readFileSync(new URL("./fixtures/south-park-live-dependencies.json", import.meta.url), "utf8"));
}
const LIVE_RUN = "studio-south-park-suite-404-mxmxdars";
const liveStudio = (fixture: any) => fixture.productionRuns[LIVE_RUN].studio;

function attachAsset(fixture: any, block: any) {
  const assetId = `sim-${block.key}`;
  fixture.assets[assetId] = image(assetId);
  fixture.assets[assetId].label = block.label;
  block.source = { ...block.source, assetIds: [assetId] };
}

function sceneFor(fixture: any, dependency: any, sourceClip: any) {
  return {
    id: `scene-${dependency.index + 1}`, number: dependency.index + 1, act: 1, title: dependency.title,
    location: dependency.setting, environmentKey: dependency.settingBlockKey, declaredOnly: true,
    characters: dependency.characters, propIds: dependency.manifestProps,
    synopsis: sourceClip.brief, action: sourceClip.brief, dialogue: [], shots: [],
    targetSeconds: sourceClip.seconds, transition: "cut", soundscape: "", music: "", status: "planned",
  } as any;
}

test("an ordinary 'Nobody' inside quoted dialogue never selects the Nobody franchise", () => {
  const library = {
    imported: "test",
    characters: [
      { id: "cartman", name: "Eric Cartman", franchise: "South Park", status: "good" },
      { id: "kyle", name: "Kyle Broflovski", franchise: "South Park", status: "good" },
      { id: "butters", name: "Butters Stotch", franchise: "South Park", status: "good" },
      { id: "mackey", name: "Mr. Mackey", franchise: "South Park", status: "good" },
      { id: "hutch", name: "Hutch Mansell", franchise: "Nobody", status: "good" },
    ],
  };
  const brief = `Commission a new original South Park fan episode. Cartman: "Nobody's charging you to have fun, Kyle." Kyle objects.`;
  const resolved = resolveFranchise(brief, library as any, [{ id: "south-park-suite-404", title: "South Park" }]);
  assert.equal(resolved.franchise, "South Park");
  assert.equal(resolved.productionId, "south-park-suite-404", "the explicit franchise continues its existing production");
  assert.ok(!resolved.characters.some((row: any) => row.name === "Hutch Mansell"));
  assert.equal(resolveFranchise(`"Nobody's charging you to have fun, Kyle."`, library as any).franchise, undefined,
    "a quoted line containing an apostrophe is dialogue, not a quoted single-word title");
});

test("an explicitly named franchise outranks incidental library or production title matches", () => {
  const library = {
    imported: "test",
    characters: [
      { id: "cartman", name: "Eric Cartman", franchise: "South Park", status: "good" },
      { id: "kyle", name: "Kyle Broflovski", franchise: "South Park", status: "good" },
      { id: "butters", name: "Butters Stotch", franchise: "South Park", status: "good" },
      { id: "hutch", name: "Hutch Mansell", franchise: "Nobody", status: "good" },
    ],
  };
  const productions = [{ id: "nobody", title: "Nobody", logline: "A quiet family man." }];
  const brief = `South Park fan episode. Cartman and Kyle argue while Hutch Mansell watches. Cartman: "Nobody's charging you to have fun, Kyle."`;
  const resolved = resolveFranchise(brief, library as any, productions);
  assert.equal(resolved.franchise, "South Park");
  assert.equal(resolved.productionId, undefined, "an unrelated production is not selected by an incidental character name");
});

test("a large franchise roster is context, not a mandatory episode cast", () => {
  const library = {
    imported: "test",
    characters: [
      { id: "cartman", name: "Eric Cartman", franchise: "South Park", status: "good" },
      { id: "kyle", name: "Kyle Broflovski", franchise: "South Park", status: "good" },
      { id: "butters", name: "Butters Stotch", franchise: "South Park", status: "good" },
      { id: "mackey", name: "Mr. Mackey", franchise: "South Park", status: "good" },
      { id: "kenny", name: "Kenny McCormick", franchise: "South Park", status: "good" },
      { id: "randy", name: "Randy Marsh", franchise: "South Park", status: "good" },
      { id: "stan", name: "Stan Marsh", franchise: "South Park", status: "good" },
    ],
  };
  const snap = snapshot([]);
  const cast = resolveCast({ brief: "Kyle and Cartman argue at the playground.", franchise: "South Park", library: library as any, snapshot: snap });
  assert.deepEqual(cast.cast.map((row) => row.key), ["ERIC_CARTMAN", "KYLE_BROFLOVSKI"]);
  assert.ok(!cast.cast.some((row) => ["KENNY_MCCORMICK", "RANDY_MARSH", "STAN_MARSH"].includes(row.key)));
});

test("an explicit four-character episode cast in a larger franchise stays four", () => {
  const library = {
    imported: "test",
    characters: [
      { id: "cartman", name: "Eric Cartman", franchise: "South Park", status: "good" },
      { id: "kyle", name: "Kyle Broflovski", franchise: "South Park", status: "good" },
      { id: "butters", name: "Butters Stotch", franchise: "South Park", status: "good" },
      { id: "mackey", name: "Mr. Mackey", franchise: "South Park", status: "good" },
      { id: "kenny", name: "Kenny McCormick", franchise: "South Park", status: "good" },
      { id: "randy", name: "Randy Marsh", franchise: "South Park", status: "good" },
      { id: "stan", name: "Stan Marsh", franchise: "South Park", status: "good" },
    ],
  };
  const cast = resolveCast({ brief: "Kyle, Cartman, Butters and Mr. Mackey stage a paid-recess scheme.",
    franchise: "South Park", library: library as any, snapshot: snapshot([]) });
  assert.deepEqual(cast.cast.map((row) => row.key),
    ["ERIC_CARTMAN", "KYLE_BROFLOVSKI", "BUTTERS_STOTCH", "MR_MACKEY"]);
});

test("planning precedes native dependency generation: no catalog blocker before the clip plan exists", () => {
  const snap = snapshot([
    block("lb-old", "CHARACTER", "OLD_CHARACTER", "Old Character"),
    block("lb-old-place", "SETTING", "OLD_PLACE", "Old Place"),
  ]);
  assert.deepEqual(referencePlan(snap, { cast: [] } as any, { native: true, verifyFiles: false }), []);
  const graph = nativeDependencyGraph(snap, undefined, { verifyFile: false });
  assert.equal(graph.state, "pending");
  assert.deepEqual(graph.jobBlockIds, []);
  const overlay = referenceStatusOverlay({ completed: false, currentBlockers: [],
    preview: { total: 0, ready: false, message: "Native dependency plan pending.", jobs: [] } });
  assert.match(overlay.activeBlockers.join(" "), /Native dependency plan pending/);
});

test("studio_status replaces a stale reference compiler error with the current plan", () => {
  const stale = "Ref2VA cannot render unreferenced subjects: character reference: Mr. Mackey.";
  const overlay = referenceStatusOverlay({ completed: false, currentBlockers: [stale],
    preview: { total: 3, ready: true, jobs: [
      { blockId: "mackey", label: "Mr. Mackey" },
      { blockId: "hall", label: "South Park Elementary Hallway" },
      { blockId: "yard", label: "South Park Elementary playground, at the kiosk" },
    ] } });
  assert.deepEqual(overlay.activeBlockers, [
    "References pending: 3 visual job(s) — Mr. Mackey, South Park Elementary Hallway, South Park Elementary playground, at the kiosk. The STYLE block is text-only and does not require an image.",
  ]);
  const resolved = referenceStatusOverlay({ completed: false, currentBlockers: [stale],
    preview: { total: 0, ready: true, jobs: [] } });
  assert.deepEqual(resolved.activeBlockers, []);
});

test("dozens of historical environment blocks do not become current-episode reference jobs", () => {
  const blocks: any[] = [];
  for (let n = 0; n < 30; n += 1)
    blocks.push(block(`hist-${n}`, "SETTING", `HISTORIC_WAREHOUSE_${n}`, `Historic Warehouse ${n}`));
  blocks.push(block("hall", "SETTING", "HALLWAY", "School Hallway", "A long pale hallway."));
  blocks.push(block("yard", "SETTING", "PLAYGROUND", "School Playground", "A snowy playground with a swing set.",
    { fixtures: ["swing set"] }));
  const p = plan([
    identity("HALLWAY", "setting", "School Hallway"),
    identity("PLAYGROUND", "setting", "School Playground", { fixtures: ["swing set"] }),
  ], [
    clip("One", ["HERO"], "HALLWAY"),
    clip("Two", ["HERO"], "PLAYGROUND"),
  ]);
  const snap = snapshot(blocks);
  const jobs = referencePlan(snap, { cast: [] } as any, { plan: p, verifyFiles: false });
  assert.deepEqual(jobs.map((job) => job.key).sort(), ["HALLWAY", "PLAYGROUND"]);
  const graph = nativeDependencyGraph(snap, p, { verifyFile: false });
  assert.deepEqual(graph.unused, []);
  assert.ok(!graph.jobBlockIds.some((id) => id.startsWith("hist-")));
});

test("the actual persisted South Park plan resolves to four characters and the exact missing dependencies", () => {
  const fixture = liveFixture();
  const studio = liveStudio(fixture);
  const graph = nativeDependencyGraph(fixture, studio.creativePlan, { verifyFile: false });
  assert.equal(graph.state, "ready");
  assert.equal(graph.clips.length, 8);
  const characters = new Set(graph.clips.flatMap((row) => row.characters));
  assert.deepEqual([...characters].sort(), ["BUTTERS_STOTCH", "ERIC_CARTMAN", "KYLE_BROFLOVSKI", "MR_MACKEY"]);
  // The three locations collapse to two physical environments: the hallway and one playground.
  assert.equal(new Set(graph.clips.map((row) => row.settingBlockKey)).size, 2);
  assert.deepEqual(graph.missing.map((row) => row.key).sort(),
    ["MR_MACKEY", "SOUTH_PARK_ELEMENTARY_HALLWAY", "SOUTH_PARK_ELEMENTARY_PLAYGROUND_AT_THE_KIOSK"]);
  assert.deepEqual(graph.reused.map((row) => row.key).sort(), ["BUTTERS_STOTCH", "ERIC_CARTMAN", "KYLE_BROFLOVSKI"]);
  const jobs = referencePlan(fixture, studio.identity, {
    style: studio.options.style, design: studio.design, brief: studio.brief,
    references: studio.options.references, plan: studio.creativePlan, verifyFiles: false,
  });
  assert.deepEqual(jobs.map((job) => job.key).sort(),
    ["MR_MACKEY", "SOUTH_PARK_ELEMENTARY_HALLWAY", "SOUTH_PARK_ELEMENTARY_PLAYGROUND_AT_THE_KIOSK"]);
  assert.equal(jobs.find((job) => job.key === "MR_MACKEY")!.label, "Mr. Mackey");
});

test("reference planning and compiler preflight agree before and after the three real reference jobs", () => {
  const fixture = liveFixture();
  const studio = liveStudio(fixture);
  const before = JSON.stringify(fixture);
  const graph = nativeDependencyGraph(fixture, studio.creativePlan, { verifyFile: false });
  assert.equal(JSON.stringify(fixture), before, "dependency planning never mutates the persisted plan");

  const missing = new Set(graph.missing.map((row) => row.key));
  const clipMissing: string[] = [];
  for (const [index, dependency] of graph.clips.entries()) {
    const refs = sceneReferences(fixture, studio.identity, sceneFor(fixture, dependency, studio.creativePlan.clips[index]), [], undefined);
    clipMissing.push(...refs.missing);
  }
  assert.ok(clipMissing.some((row) => /Mr\. Mackey/.test(row)));
  assert.ok(clipMissing.every((row) => /Mr\. Mackey|South Park Elementary Hallway|South Park Elementary playground, at the kiosk/.test(row)));
  assert.ok(!clipMissing.some((row) => /Kenny|Randy|Stan|Cafeteria|Warehouse|Main Street/.test(row)));

  // Simulate only the three genuinely missing references.
  for (const row of graph.missing) attachAsset(fixture, fixture.lockedBlocks[row.blockId!]);
  const after = nativeDependencyGraph(fixture, studio.creativePlan, { verifyFile: false });
  assert.deepEqual(after.missing, []);
  assert.deepEqual(referencePlan(fixture, studio.identity, {
    style: studio.options.style, design: studio.design, brief: studio.brief,
    references: studio.options.references, plan: studio.creativePlan, verifyFiles: false,
  }), []);
  for (const [index, dependency] of after.clips.entries()) {
    const refs = sceneReferences(fixture, studio.identity, sceneFor(fixture, dependency, studio.creativePlan.clips[index]), [], undefined);
    assert.deepEqual(refs.missing, [], `clip ${index + 1} preflight must be clean`);
    assert.equal(refs.pictures!.length, new Set(dependency.dependencies).size);
  }
});

test("each native clip gets its own ordered manifest and never adds an off-screen speaker", () => {
  const fixture = liveFixture();
  const studio = liveStudio(fixture);
  const before = nativeDependencyGraph(fixture, studio.creativePlan, { verifyFile: false });
  for (const row of before.missing) attachAsset(fixture, fixture.lockedBlocks[row.blockId!]);
  const graph = nativeDependencyGraph(fixture, studio.creativePlan, { verifyFile: false });
  const manifests = graph.clips.map((dependency, index) => {
    const refs = sceneReferences(fixture, studio.identity, sceneFor(fixture, dependency, studio.creativePlan.clips[index]), [], undefined);
    return (refs.pictures ?? []).map((picture) => picture.key);
  });
  assert.deepEqual(manifests[0], ["KYLE_BROFLOVSKI", "MR_MACKEY", "SOUTH_PARK_ELEMENTARY_HALLWAY"]);
  assert.deepEqual(manifests[1], ["KYLE_BROFLOVSKI", "ERIC_CARTMAN", "SOUTH_PARK_ELEMENTARY_PLAYGROUND_AT_THE_KIOSK"]);
  // Clip 4 is the snowy-morning staging of the same physical playground: it reuses the canonical plate.
  assert.deepEqual(manifests[3], ["KYLE_BROFLOVSKI", "BUTTERS_STOTCH", "SOUTH_PARK_ELEMENTARY_PLAYGROUND_AT_THE_KIOSK"]);
  assert.deepEqual(manifests[5], ["KYLE_BROFLOVSKI", "MR_MACKEY", "SOUTH_PARK_ELEMENTARY_HALLWAY"]);
  // Clip 5 names Butters only as an off-screen cry. The declared cast is Kyle + Cartman.
  assert.deepEqual(manifests[4], ["KYLE_BROFLOVSKI", "ERIC_CARTMAN", "SOUTH_PARK_ELEMENTARY_PLAYGROUND_AT_THE_KIOSK"]);
  assert.ok(!manifests[4].includes("BUTTERS_STOTCH"));
  assert.ok(graph.clips.every((row) => row.characters.length <= 2), "every clip keeps the two-character staging limit");
});

test("a required derivative reference brings its parent asset dependency first", () => {
  const parent = block("parent", "SETTING", "PLAYGROUND", "School Playground", "A playground with a swing set.",
    { fixtures: ["swing set"] });
  const variant = block("variant", "SETTING", "PLAYGROUND_NIGHT", "School Playground at Night",
    "The same playground under night lighting.", { fixtures: ["swing set"], variants: undefined, variantOf: "parent" });
  const p = plan([identity("PLAYGROUND_NIGHT", "setting", "School Playground at Night", { fixtures: ["swing set"] })],
    [clip("Night", [], "PLAYGROUND_NIGHT")]);
  const snap = snapshot([parent, variant]);
  const graph = nativeDependencyGraph(snap, p, { verifyFile: false });
  assert.deepEqual(graph.jobBlockIds, ["parent", "variant"]);
  const jobs = referencePlan(snap, { cast: [] } as any, { plan: p, verifyFiles: false });
  assert.deepEqual(jobs.map((job) => job.key), ["PLAYGROUND", "PLAYGROUND_NIGHT"]);
  assert.deepEqual(jobs[1].parentBlockIds, ["parent"]);
  assert.deepEqual(jobs[1].dependencies, ["PLAYGROUND"]);
});

test("optional generic props are not mandatory reference jobs", () => {
  const p = plan([
    identity("HERO", "character", "Hero"),
    identity("SMARTPHONE", "prop", "Smartphone", { referenceRole: "optional" }),
  ], [clip("One", ["HERO"], "ROOM", ["SMARTPHONE"])]);
  const snap = snapshot([
    block("hero", "CHARACTER", "HERO", "Hero"),
    block("room", "SETTING", "ROOM", "Room"),
    block("phone", "PROP", "SMARTPHONE", "Smartphone"),
  ]);
  const graph = nativeDependencyGraph(snap, p, { verifyFile: false });
  assert.ok(!graph.missing.some((row) => row.key === "SMARTPHONE"));
  assert.ok(!graph.jobBlockIds.includes("phone"));
  assert.deepEqual(graph.clips[0].manifestProps, []);
  assert.ok(!referencePlan(snap, { cast: [] } as any, { plan: p, verifyFiles: false }).some((job) => job.key === "SMARTPHONE"));
});

test("a new episode reuses the franchise catalog without multiplying previous reference jobs", () => {
  const catalog: any[] = [];
  for (let n = 0; n < 40; n += 1)
    catalog.push(block(`old-${n}`, "SETTING", `OLD_PLACE_${n}`, `Old Place ${n}`));
  const acceptedHero = accepted("hero", "CHARACTER", "HERO", "Hero");
  const acceptedRoom = accepted("room", "SETTING", "ROOM", "Room");
  const p = plan([
    identity("HERO", "character", "Hero"),
    identity("NEW_FRIEND", "character", "New Friend"),
    identity("ROOM", "setting", "Room"),
  ], [clip("New episode", ["HERO", "NEW_FRIEND"], "ROOM")]);
  const snap = snapshot([acceptedHero.block, acceptedRoom.block, block("friend", "CHARACTER", "NEW_FRIEND", "New Friend"), ...catalog],
    { [acceptedHero.asset.id]: acceptedHero.asset, [acceptedRoom.asset.id]: acceptedRoom.asset });
  const jobs = referencePlan(snap, { cast: [] } as any, { plan: p, verifyFiles: false });
  assert.deepEqual(jobs.map((job) => job.key), ["NEW_FRIEND"]);
  const graph = nativeDependencyGraph(snap, p, { verifyFile: false });
  assert.deepEqual(graph.reused.map((row) => row.key).sort(), ["HERO", "ROOM"]);
});

test("existing canonical character images are reused, never regenerated", () => {
  const fixture = liveFixture();
  const studio = liveStudio(fixture);
  const graph = nativeDependencyGraph(fixture, studio.creativePlan, { verifyFile: false });
  for (const key of ["ERIC_CARTMAN", "KYLE_BROFLOVSKI", "BUTTERS_STOTCH"])
    assert.ok(graph.reused.some((row) => row.key === key), `${key} is reused`);
  assert.ok(!referencePlan(fixture, studio.identity, { plan: studio.creativePlan, verifyFiles: false })
    .some((job) => ["ERIC_CARTMAN", "KYLE_BROFLOVSKI", "BUTTERS_STOTCH"].includes(job.key)));
});

test("legacy productions without a native plan keep their cast/design reference behavior", () => {
  const snap = snapshot([
    block("style", "STYLE", "STYLE", "Style", "Flat painted illustration."),
    block("hero", "CHARACTER", "HERO", "Hero"),
    block("extra", "CHARACTER", "EXTRA", "Extra"),
    block("room", "SETTING", "ROOM", "Room"),
  ]);
  const jobs = referencePlan(snap, { cast: [{ key: "HERO", blockId: "hero" }] } as any, { verifyFiles: false });
  assert.deepEqual(jobs.map((job) => job.key).sort(), ["HERO", "ROOM"]);
  assert.ok(!jobs.some((job) => job.key === "EXTRA"), "a character outside the legacy cast is not generated");
});

test("an explicit two-character limit is carried into native validation", () => {
  const brief = "Use a maximum of two visible characters per shot and two distinct speaking characters per independently rendered clip.";
  assert.deepEqual(explicitCharacterLimits(brief), { visible: 2, speaking: 2 });
  const ok = plan([identity("A", "character"), identity("B", "character")],
    [clip("One", ["A", "B"], "ROOM", [], 'A: "Hello." B: "Hi."')]);
  assert.doesNotThrow(() => validateNativeCharacterLimits(ok, { visible: 2, speaking: 2 }));
  const crowded = plan([identity("A", "character"), identity("B", "character"), identity("C", "character")],
    [clip("One", ["A", "B", "C"], "ROOM")]);
  assert.throws(() => validateNativeCharacterLimits(crowded, { visible: 2 }), /NATIVE_CONSTRAINT_VIOLATION/);
  const extraSpeaker = plan([identity("A", "character"), identity("B", "character")],
    [clip("One", ["A", "B"], "ROOM", [], 'A: "Hello." C: "Hi."')]);
  assert.throws(() => validateNativeCharacterLimits(extraSpeaker, { speaking: 2 }), /NATIVE_CONSTRAINT_VIOLATION/);
});
