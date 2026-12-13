import { test } from "node:test";
import assert from "node:assert/strict";
import { bindSetting, settingMatchesLocation, type StudioDesign, type StudioDesignSetting } from "../server/studio-design.ts";
import { referencePlan } from "../server/studio-reference-plan.ts";
import { sceneReferences, sceneSettingBlock, verifyReferenceExecution } from "../server/studio-references.ts";
import { buildSegmentWindows } from "../server/studio.ts";

const master: StudioDesignSetting = {
  key: "LANTERN_ROOM", label: "Mountain Lighthouse Lantern Room",
  description: "Circular stone walls, a panoramic window, a brass beacon and a slate-blue control panel.",
  zones: ["Circular Stone Walls", "Curved Panoramic Window", "Central Rotating Brass Beacon", "Dark Slate-Blue Metal Control Panel", "Low Wooden Bench"],
  fixtures: ["Dark Slate-Blue Metal Control Panel", "Low Wooden Bench"],
};
const other: StudioDesignSetting = { key: "ENGINE_ROOM", label: "Engine Room", description: "A separate engine room.", zones: ["Boiler"], fixtures: [] };
const design: StudioDesign = {
  style: "Premium photorealistic practical miniature cinematography with tactile surfaces.",
  entities: [
    { key: "PIP_9", label: "PIP-9", kind: "robot", description: "Palm-sized ivory robot with electric-blue eyes and three dark metal legs." },
    { key: "RUST", label: "RUST", kind: "animal", description: "Real small red squirrel with copper-red fur and a large bushy tail." },
  ],
  settings: [master, other],
  props: [{ key: "FUSE_CARTRIDGE", label: "Red Ceramic Fuse Cartridge", description: "Short red ceramic cartridge with silver endcaps.", critical: true }],
  constraints: [], dialogueFree: true,
};

const block = (id: string, kind: string, key: string, label: string, text: string, assets: string[] = [], extra: Record<string, unknown> = {}) => ({
  id, productionId: "p", kind, key, label, aliases: [], text, hash: `hash-${id}`, version: 1, status: "draft",
  source: { method: "text", assetIds: assets, assetHashes: Object.fromEntries(assets.map((a) => [a, `sha-${a}`])) },
  createdAt: "", createdBy: "test", updatedAt: "", ...extra,
});
const asset = (id: string, label: string) => ({ id, productionId: "p", kind: "image", label, category: "references", tags: [], path: `/tmp/${id}.png` });

function snapshot() {
  const blocks: Record<string, any> = {};
  for (const row of [
    block("lb-style", "STYLE", "STUDIO_STYLE", "production style", "Premium photorealistic practical miniature.", ["asset-style"]),
    block("lb-pip", "CHARACTER", "PIP_9", "PIP-9", "Palm-sized ivory robot.", ["asset-pip"], { entityKind: "robot" }),
    block("lb-rust", "CHARACTER", "RUST", "RUST", "Red squirrel.", ["asset-rust"], { entityKind: "animal" }),
    block("lb-room", "SETTING", "LANTERN_ROOM", "Mountain Lighthouse Lantern Room", "Circular stone walls and a control panel.", ["asset-room"], { zones: master.zones, fixtures: master.fixtures }),
    // The Integration Test #003B duplicate: a zone disguised as a SETTING, with its own plate.
    block("lb-panel", "SETTING", "LANTERN_ROOM_CONTROL_PANEL_AREA", "Lantern Room Control Panel Area", "The physical geography is fixed.", ["asset-panel"]),
    block("lb-slate", "SETTING", "SLATE_BLUE_CONTROL_PANEL", "Slate-Blue Control Panel", "The physical geography is fixed.", ["asset-slate"]),
    block("lb-engine", "SETTING", "ENGINE_ROOM", "Engine Room", "A separate engine room.", ["asset-engine"], { zones: ["Boiler"] }),
    block("lb-fuse", "PROP", "FUSE_CARTRIDGE", "Red Ceramic Fuse Cartridge", "Short red ceramic cartridge.", ["asset-fuse"], { critical: true }),
  ]) blocks[row.id] = row;
  return {
    production: { id: "p", title: "P", style: design.style },
    lockedBlocks: blocks,
    assets: Object.fromEntries(["style", "pip", "rust", "room", "panel", "slate", "engine", "fuse"].map((name) => [`asset-${name}`, asset(`asset-${name}`, name)])),
  } as any;
}

const identity = {
  productionTitle: "P", style: design.style, approval: "draft",
  cast: [
    { key: "PIP_9", name: "PIP-9", description: "robot", recurring: true, source: "design", blockId: "lb-pip" },
    { key: "RUST", name: "RUST", description: "squirrel", recurring: true, source: "design", blockId: "lb-rust" },
  ],
  settings: [
    { key: "LANTERN_ROOM", name: "Mountain Lighthouse Lantern Room", description: "", blockId: "lb-room" },
    { key: "ENGINE_ROOM", name: "Engine Room", description: "", blockId: "lb-engine" },
  ],
} as any;

test("a zone, a fixture and a camera position bind to one canonical environment", () => {
  const room = bindSetting(design.settings, "Lantern Room Control Panel Area");
  assert.equal(room?.setting.key, "LANTERN_ROOM");
  const slate = bindSetting(design.settings, "Slate-Blue Control Panel");
  assert.equal(slate?.setting.key, "LANTERN_ROOM");
  assert.ok(slate?.zone || slate?.fixture);
  const bench = bindSetting(design.settings, "by the low wooden bench");
  assert.equal(bench?.setting.key, "LANTERN_ROOM");
  const reverse = bindSetting(design.settings, "reverse angle from the window");
  assert.equal(reverse?.setting.key, "LANTERN_ROOM");
});

test("distinct physical rooms remain distinct and an unrelated phrase is not guessed", () => {
  assert.equal(bindSetting(design.settings, "Engine Room")?.setting.key, "ENGINE_ROOM");
  assert.equal(bindSetting(design.settings, "Hospital Room"), undefined);
  assert.equal(settingMatchesLocation(master, "a snowy mountain exterior"), false);
});

test("the canonical master setting wins over a duplicate plate and keeps its zone", () => {
  const snap = snapshot();
  const scene = { id: "s1", location: "Lantern Room Control Panel Area", environmentKey: "LANTERN_ROOM", environmentZone: "Dark Slate-Blue Metal Control Panel",
    characters: ["PIP_9", "RUST"], synopsis: "PIP-9 inserts the fuse.", action: "The robot pushes the fuse.", dialogue: [], shots: [], targetSeconds: 20 } as any;
  assert.equal(sceneSettingBlock(snap, scene, design)?.key, "LANTERN_ROOM");
  const refs = sceneReferences(snap, identity, scene, [], design);
  assert.deepEqual(refs.assets, ["asset-pip", "asset-rust", "asset-room", "asset-fuse"]);
  assert.deepEqual(refs.pictures?.map((picture) => [picture.picture, picture.kind, picture.label]), [
    [1, "character", "PIP-9"], [2, "character", "RUST"], [3, "setting", "Mountain Lighthouse Lantern Room"], [4, "prop", "Red Ceramic Fuse Cartridge"],
  ]);
});

test("the reference plan generates one master per canonical environment, not every duplicate", () => {
  const snap = snapshot();
  snap.lockedBlocks["lb-room"].source.assetIds = [];
  snap.lockedBlocks["lb-engine"].source.assetIds = [];
  const jobs = referencePlan(snap, identity, { design, style: design.style, verifyFiles: false });
  const settings = jobs.filter((job) => job.kind === "SETTING");
  assert.deepEqual(settings.map((job) => job.key), ["LANTERN_ROOM", "ENGINE_ROOM"]);
  assert.ok(settings.every((job) => job.mode === "t2i" && job.app === "h3-image"));
  assert.ok(!jobs.some((job) => job.key === "LANTERN_ROOM_CONTROL_PANEL_AREA" || job.key === "SLATE_BLUE_CONTROL_PANEL"));
});

test("a requested variant is an I2I job that depends on its canonical parent", () => {
  const snap = snapshot();
  snap.lockedBlocks["lb-room-reverse"] = block("lb-room-reverse", "SETTING", "LANTERN_ROOM_REVERSE", "Lantern Room Reverse Angle",
    "The same lantern room, seen from behind the beacon.", [], { variantOf: "lb-room" });
  snap.lockedBlocks["lb-room"].source.assetIds = ["asset-room"];
  const withVariant: StudioDesign = { ...design, settings: [...design.settings,
    { key: "LANTERN_ROOM_REVERSE", label: "Lantern Room Reverse Angle", description: "Same room from behind the beacon.",
      zones: master.zones, fixtures: master.fixtures, variantOf: "LANTERN_ROOM", variation: "reverse camera angle across the same room" }] };
  const job = referencePlan(snap, identity, { design: withVariant, style: design.style, verifyFiles: false }).find((row) => row.key === "LANTERN_ROOM_REVERSE");
  assert.ok(job);
  assert.equal(job!.mode, "i2i");
  assert.equal(job!.app, "h3-image-edit");
  assert.deepEqual(job!.parentBlockIds, ["lb-room"]);
  assert.deepEqual(job!.parentAssetIds, ["asset-room"]);
  assert.deepEqual(job!.dependencies, ["LANTERN_ROOM"]);
  assert.equal(job!.blockedReason, undefined);
});

test("a variant whose canonical parent has no accepted asset is an actionable blocker, never T2I", () => {
  const snap = snapshot();
  snap.lockedBlocks["lb-room"].source.assetIds = [];
  snap.lockedBlocks["lb-room-reverse"] = block("lb-room-reverse", "SETTING", "LANTERN_ROOM_REVERSE", "Lantern Room Reverse Angle",
    "The same lantern room.", [], { variantOf: "lb-room" });
  const withVariant: StudioDesign = { ...design, settings: [...design.settings,
    { key: "LANTERN_ROOM_REVERSE", label: "Lantern Room Reverse Angle", description: "Same room.",
      zones: [], fixtures: [], variantOf: "LANTERN_ROOM", variation: "reverse angle" }] };
  const job = referencePlan(snap, identity, { design: withVariant, style: design.style, verifyFiles: false }).find((row) => row.key === "LANTERN_ROOM_REVERSE");
  assert.equal(job?.mode, "i2i");
  assert.match(job?.blockedReason ?? "", /no accepted canonical asset/);
  assert.notEqual(job?.app, "h3-image");
});

test("an accepted derivative is reused, not regenerated", () => {
  const snap = snapshot();
  snap.lockedBlocks["lb-room-reverse"] = block("lb-room-reverse", "SETTING", "LANTERN_ROOM_REVERSE", "Lantern Room Reverse Angle",
    "The same lantern room.", ["asset-reverse"], { variantOf: "lb-room" });
  snap.assets["asset-reverse"] = asset("asset-reverse", "reverse");
  const withVariant: StudioDesign = { ...design, settings: [...design.settings,
    { key: "LANTERN_ROOM_REVERSE", label: "Lantern Room Reverse Angle", description: "Same room.",
      zones: [], fixtures: [], variantOf: "LANTERN_ROOM", variation: "reverse angle" }] };
  const jobs = referencePlan(snap, identity, { design: withVariant, style: design.style, verifyFiles: false });
  assert.ok(!jobs.some((job) => job.key === "LANTERN_ROOM_REVERSE"));
});

test("the plan is not silently truncated at twelve references", () => {
  const snap = snapshot();
  const many = Array.from({ length: 15 }, (_, index) => ({
    key: `ROOM_${index}`, label: `Room ${index}`, description: `A distinct room number ${index}.`, zones: [`Bay ${index}`], fixtures: [],
  }));
  const big: StudioDesign = { ...design, settings: [...design.settings, ...many] };
  for (const setting of many) snap.lockedBlocks[`lb-${setting.key}`] = block(`lb-${setting.key}`, "SETTING", setting.key, setting.label, setting.description);
  const jobs = referencePlan(snap, identity, { design: big, style: design.style, verifyFiles: false });
  assert.ok(jobs.length > 12, `expected more than 12 jobs, got ${jobs.length}`);
});

test("window reference remapping keeps exact Picture bindings", () => {
  const snap = snapshot();
  const scene = { id: "s1", number: 1, act: 1, title: "Fuse", location: "Lantern Room", environmentKey: "LANTERN_ROOM",
    characters: ["PIP_9", "RUST"], synopsis: "The robot inserts the fuse.", action: "PIP-9 pushes the fuse.",
    dialogue: [], targetSeconds: 20, status: "written",
    prompts: ["<Subject 1> (PIP-9) in <Picture 1>; <Subject 2> (RUST) in <Picture 2>; <Picture 3> is the room; <Picture 4> is the fuse.",
      "<Picture 3> again; <Picture 4> again."],
    shots: [{ id: "sh1", description: "PIP-9 and RUST at the control panel.", camera: "wide", cast: [] }] } as any;
  const refs = sceneReferences(snap, identity, scene, [], design);
  const built = buildSegmentWindows(scene, [240, 240], identity, "p", refs.assets, refs, 0);
  const spec = JSON.parse(built.segment_windows) as { windows: Array<{ images: number[]; prompt: string }> };
  assert.equal(spec.windows.length, 2);
  for (const window of spec.windows) assert.deepEqual(window.images, [0, 1, 2, 3]);
  assert.match(spec.windows[0].prompt, /<Picture 4>/);
});

test("the delivered duration criterion is explicit and within five percent", async () => {
  const { requestedDurationCriterion } = await import("../server/studio.ts");
  assert.equal(requestedDurationCriterion(60, 60), "pass");
  assert.equal(requestedDurationCriterion(60, 57), "pass");
  assert.equal(requestedDurationCriterion(60, 63), "pass");
  assert.equal(requestedDurationCriterion(60, 52.25), "fail");
  assert.equal(requestedDurationCriterion(60, Number.NaN), "fail");
});

test("the conditioning preflight rejects manifest, prompt and submitted-slot discrepancies", () => {
  const manifest = [{ picture: 1, assetId: "a" }, { picture: 2, assetId: "b" }, { picture: 3, assetId: "c" }];
  assert.deepEqual(verifyReferenceExecution(manifest, { images: [0, 1, 2], prompt: "<Picture 1> <Picture 2> <Picture 3>" }, ["image1", "image2", "image3"]), []);
  assert.deepEqual(verifyReferenceExecution(manifest, { images: [0, 1, 2], prompt: "<Picture 1> <Picture 2) <Picture 3]" }, ["image1", "image2", "image3"]), [],
    "a native prompt's malformed closing delimiter is still a real association");
  assert.ok(verifyReferenceExecution(manifest, { images: [0, 1], prompt: "<Picture 1> <Picture 2> <Picture 3>" }, ["image1", "image2"])
    .some((error) => /outside|no submitted image3|supplies no image3/.test(error)));
  assert.ok(verifyReferenceExecution(manifest, { images: [0, 1, 2], prompt: "<Picture 1> <Picture 4>" }, ["image1", "image2", "image3"])
    .some((error) => /no such Picture/.test(error)));
  assert.ok(verifyReferenceExecution(manifest, { images: [0, 1, 2], prompt: "<Picture 1> <Picture 2>" }, ["image1", "image2", "image3"])
    .some((error) => /never associates/.test(error)));
  assert.ok(verifyReferenceExecution(manifest, { images: [0, 1, 2], prompt: "<Picture 1> <Picture 2> <Picture 3>" }, ["image1", "image2"])
    .some((error) => /no submitted image3/.test(error)));
  assert.deepEqual(verifyReferenceExecution([], { images: [], prompt: "" }), []);
});

test("derivative QA rejects geography drift and unverified parent comparison", async () => {
  const { referenceQaAcceptance } = await import("../server/reference-qa.ts");
  const job = { kind: "SETTING" as const, mode: "i2i" as const };
  assert.equal(referenceQaAcceptance({ job, derived: true, verdict: {
    accept: true, matches_description: true, parent_match: true, observed_type: "environment", extra_subjects: [], unauthorized_additions: [], defects: [], reasons: [] } }).accept, true);
  // Different angle / lighting is permitted, so the parent match stays true.
  assert.equal(referenceQaAcceptance({ job, derived: true, verdict: {
    accept: true, matches_description: true, parent_match: true, observed_type: "environment", extra_subjects: [], unauthorized_additions: [], defects: [], reasons: ["reverse angle"] } }).accept, true);
  // A different room must be rejected even when the standalone description matches.
  const drifted = referenceQaAcceptance({ job, derived: true, verdict: {
    accept: true, matches_description: true, parent_match: false, observed_type: "environment", extra_subjects: [], unauthorized_additions: [], defects: [], reasons: ["different room"] } });
  assert.equal(drifted.accept, false);
  assert.ok(drifted.reasons.some((reason) => /geography|parent/i.test(reason)));
  // A missing parent comparison is unverified, not a pass.
  const unverified = referenceQaAcceptance({ job, derived: true, verdict: {
    accept: true, matches_description: true, observed_type: "environment", extra_subjects: [], unauthorized_additions: [], defects: [], reasons: [] } });
  assert.equal(unverified.accept, false);
  assert.ok(unverified.reasons.some((reason) => /comparison was not performed/i.test(reason)));
});

test("an orphan, self-parented, cyclic or incompatible variant is a blocker, never T2I", () => {
  const withSetting = (key: string, extra: Record<string, unknown> = {}) => {
    const snap = snapshot();
    snap.lockedBlocks[`lb-${key.toLowerCase()}`] = block(`lb-${key.toLowerCase()}`, "SETTING", key, `Room ${key}`, "The same room.", [], extra);
    return snap;
  };
  const designWith = (key: string, extra: Record<string, unknown> = {}) => ({ ...design, settings: [...design.settings,
    { key, label: key, description: "Same room.", zones: [], fixtures: [], ...extra }] } as StudioDesign);

  const orphan = withSetting("ORPHAN", { variantOf: "NOT_A_REAL_PARENT" });
  const orphanJob = referencePlan(orphan, identity, { design: designWith("ORPHAN", { variantOf: "NOT_A_REAL_PARENT" }), style: design.style, verifyFiles: false })
    .find((job) => job.key === "ORPHAN");
  assert.equal(orphanJob?.mode, "i2i");
  assert.match(orphanJob?.blockedReason ?? "", /does not exist/);
  assert.notEqual(orphanJob?.app, "h3-image");

  const self = withSetting("SELF", { variantOf: "lb-self" });
  const selfJob = referencePlan(self, identity, { design: designWith("SELF", { variantOf: "SELF" }), style: design.style, verifyFiles: false })
    .find((job) => job.key === "SELF");
  assert.match(selfJob?.blockedReason ?? "", /own canonical parent|cyclic/);

  const a = withSetting("A", { variantOf: "lb-b" });
  a.lockedBlocks["lb-b"] = block("lb-b", "SETTING", "B", "Room B", "The same room.", [], { variantOf: "lb-a" });
  const cycleJobs = referencePlan(a, identity, { design: designWith("A", { variantOf: "B" }), style: design.style, verifyFiles: false });
  assert.ok(cycleJobs.some((job) => job.key === "A" && /cyclic/.test(job.blockedReason ?? "")));

  const mixed = withSetting("MIXED", { variantOf: "lb-pip" });
  const mixedJob = referencePlan(mixed, identity, { design: designWith("MIXED", { variantOf: "PIP_9" }), style: design.style, verifyFiles: false })
    .find((job) => job.key === "MIXED");
  assert.match(mixedJob?.blockedReason ?? "", /cannot be mixed|cannot mix/);
});

test("a derivative carries the canonical root identifiers, not its own", () => {
  const snap = snapshot();
  snap.lockedBlocks["lb-room-reverse"] = block("lb-room-reverse", "SETTING", "LANTERN_ROOM_REVERSE", "Lantern Room Reverse",
    "The same room.", [], { variantOf: "lb-room" });
  const withVariant: StudioDesign = { ...design, settings: [...design.settings,
    { key: "LANTERN_ROOM_REVERSE", label: "Lantern Room Reverse", description: "Same room.", zones: [], fixtures: [],
      variantOf: "LANTERN_ROOM", variation: "reverse angle" }] };
  const job = referencePlan(snap, identity, { design: withVariant, style: design.style, verifyFiles: false }).find((row) => row.key === "LANTERN_ROOM_REVERSE")!;
  assert.equal(job.canonicalBlockId, "lb-room");
  assert.equal(job.canonicalKey, "LANTERN_ROOM");
  assert.equal(job.variantBlockId, "lb-room-reverse");
  assert.equal(job.variantKey, "LANTERN_ROOM_REVERSE");
});

test("rejected, stale, unverified and hash-mismatched generated assets are not eligible", async () => {
  const { referenceEligibility } = await import("../server/studio-reference-plan.ts");
  const make = (qa: string | undefined, extra: Record<string, unknown> = {}) => {
    const snap = snapshot();
    snap.lockedBlocks["lb-room"].source.assetIds = ["asset-room"];
    snap.lockedBlocks["lb-room"].source.assetHashes = { "asset-room": "sha-asset-room" };
    snap.assets["asset-room"] = { ...asset("asset-room", "room"), kind: "image", hash: "sha-asset-room",
      ...(qa ? { lineage: { canonicalBlockId: "lb-room", canonicalKey: "LANTERN_ROOM", parentAssetIds: [], parentHashes: {},
        derivation: "t2i", prompt: "", promptVersion: "v", qa: { status: qa } } } : {}), ...extra };
    return snap;
  };
  assert.equal(referenceEligibility(make(undefined), make(undefined).lockedBlocks["lb-room"], { verifyFile: false }).accepted, true);
  for (const qa of ["rejected", "stale", "unverified"])
    assert.equal(referenceEligibility(make(qa), make(qa).lockedBlocks["lb-room"], { verifyFile: false }).accepted, false, qa);
  const mismatch = make("accepted");
  mismatch.lockedBlocks["lb-room"].source.assetHashes = { "asset-room": "other" };
  assert.equal(referenceEligibility(mismatch, mismatch.lockedBlocks["lb-room"], { verifyFile: false }).accepted, false);
  const stale = make("accepted");
  stale.lockedBlocks["lb-room"].status = "stale";
  assert.equal(referenceEligibility(stale, stale.lockedBlocks["lb-room"], { verifyFile: false }).accepted, false);
});

test("equally plausible environments are ambiguous, not iteration order", () => {
  const twinA: StudioDesignSetting = { key: "ROOM_A", label: "Control Room A", description: "A room.", zones: ["Control Panel"], fixtures: ["Control Panel"] };
  const twinB: StudioDesignSetting = { key: "ROOM_B", label: "Control Room B", description: "Another room.", zones: ["Control Panel"], fixtures: ["Control Panel"] };
  const binding = bindSetting([twinA, twinB], "the control panel");
  assert.equal(binding?.ambiguous, true);
  assert.deepEqual(binding?.candidates?.map((candidate) => candidate.key).sort(), ["ROOM_A", "ROOM_B"]);
  const snap = snapshot();
  const ambiguousDesign: StudioDesign = { ...design, settings: [twinA, twinB] };
  const scene = { id: "s1", location: "the control panel", characters: [], synopsis: "", action: "", dialogue: [], shots: [], targetSeconds: 10 } as any;
  assert.equal(sceneSettingBlock(snap, scene, ambiguousDesign), undefined, "no silent room selection");
  const explicit = { ...scene, environmentKey: "ROOM_B" };
  assert.equal(sceneSettingBlock(snap, explicit, ambiguousDesign)?.key ?? "missing", "missing", "explicit key needs its own block; no fallback guess");
});

test("a dependent variant resolves a master accepted earlier in the same bootstrap", async () => {
  const { resolveReferenceParents, referenceAttemptPlan } = await import("../server/reference-execution.ts");
  const { referenceEligibility } = await import("../server/studio-reference-plan.ts");
  const snap = snapshot();
  snap.lockedBlocks["lb-room"].source.assetIds = [];
  snap.lockedBlocks["lb-room-reverse"] = block("lb-room-reverse", "SETTING", "LANTERN_ROOM_REVERSE", "Lantern Room Reverse",
    "The same room.", [], { variantOf: "lb-room" });
  const designWith: StudioDesign = { ...design, settings: [...design.settings,
    { key: "LANTERN_ROOM_REVERSE", label: "Lantern Room Reverse", description: "Same room.", zones: [], fixtures: [],
      variantOf: "LANTERN_ROOM", variation: "reverse angle" }] };
  const job = referencePlan(snap, identity, { design: designWith, style: design.style, verifyFiles: false })
    .find((row) => row.key === "LANTERN_ROOM_REVERSE")!;
  // Planning time: the master has no asset yet, so the variant is a temporary missing-parent job.
  assert.equal(job.blockedCode, "missing-parent");
  // Execution time: the master was accepted earlier in the same bootstrap.
  snap.assets["asset-room"] = { ...asset("asset-room", "room"), kind: "image", path: "/tmp/asset-room.png", hash: "sha-asset-room" };
  snap.lockedBlocks["lb-room"].source = { method: "text", assetIds: ["asset-room"], assetHashes: { "asset-room": "sha-asset-room" } };
  const resolved = resolveReferenceParents({ job, snapshot: snap, audit: [{ blockId: "lb-room", assetId: "asset-room", accepted: true }],
    eligibility: (s, b) => referenceEligibility(s, b, { verifyFile: false }) });
  assert.equal(resolved.error, undefined);
  assert.deepEqual(resolved.parents.map((parent) => parent.id), ["asset-room"]);
  assert.equal(resolved.canonicalAssetId, "asset-room");
  // Bounded repair order: p-H3 twice, then MiniMax once, always from the original parent.
  assert.deepEqual(referenceAttemptPlan("h3-image-edit", "h3-image-edit-minimax", 2),
    ["h3-image-edit", "h3-image-edit", "h3-image-edit-minimax"]);
});

test("structural dependency errors still block at execution time", async () => {
  const { resolveReferenceParents } = await import("../server/reference-execution.ts");
  const snap = snapshot();
  snap.lockedBlocks["lb-orphan"] = block("lb-orphan", "SETTING", "ORPHAN", "Orphan", "A room.", [], { variantOf: "MISSING" });
  const designWith: StudioDesign = { ...design, settings: [...design.settings,
    { key: "ORPHAN", label: "Orphan", description: "A room.", zones: [], fixtures: [], variantOf: "MISSING", variation: "angle" }] };
  const job = referencePlan(snap, identity, { design: designWith, style: design.style, verifyFiles: false }).find((row) => row.key === "ORPHAN")!;
  assert.equal(job.blockedCode, "structural");
  const resolved = resolveReferenceParents({ job, snapshot: snap });
  assert.equal(resolved.structural, true);
  assert.match(resolved.error ?? "", /does not exist/);
});

test("a multi-level chain keeps the canonical root asset in lineage", async () => {
  const { resolveReferenceParents } = await import("../server/reference-execution.ts");
  const { referenceEligibility } = await import("../server/studio-reference-plan.ts");
  const snap = snapshot();
  snap.lockedBlocks["lb-room"].source.assetIds = ["asset-room"];
  snap.assets["asset-room"] = { ...asset("asset-room", "room"), kind: "image", path: "/tmp/room.png", hash: "sha-asset-room" };
  snap.lockedBlocks["lb-mid"] = block("lb-mid", "SETTING", "LANTERN_MID", "Mid", "The same room.", ["asset-mid"], { variantOf: "lb-room" });
  snap.assets["asset-mid"] = { ...asset("asset-mid", "mid"), kind: "image", path: "/tmp/mid.png", hash: "sha-asset-mid" };
  snap.lockedBlocks["lb-leaf"] = block("lb-leaf", "SETTING", "LANTERN_LEAF", "Leaf", "The same room.", [], { variantOf: "lb-mid" });
  const designWith: StudioDesign = { ...design, settings: [...design.settings,
    { key: "LANTERN_MID", label: "Mid", description: "Same room.", zones: [], fixtures: [], variantOf: "LANTERN_ROOM", variation: "mid" },
    { key: "LANTERN_LEAF", label: "Leaf", description: "Same room.", zones: [], fixtures: [], variantOf: "LANTERN_MID", variation: "leaf" }] };
  const job = referencePlan(snap, identity, { design: designWith, style: design.style, verifyFiles: false }).find((row) => row.key === "LANTERN_LEAF")!;
  assert.equal(job.canonicalKey, "LANTERN_ROOM");
  const resolved = resolveReferenceParents({ job, snapshot: snap,
    eligibility: (s, b) => referenceEligibility(s, b, { verifyFile: false }) });
  assert.equal(resolved.error, undefined);
  assert.deepEqual(resolved.parents.map((parent) => parent.id), ["asset-mid"]);
  assert.equal(resolved.canonicalAssetId, "asset-room");
});

test("an optional variant with no accepted derivative falls back to the canonical environment", () => {
  const snap = snapshot();
  snap.lockedBlocks["lb-room"].source = { method: "text", assetIds: ["asset-room"], assetHashes: { "asset-room": "sha-asset-room" } };
  snap.assets["asset-room"] = { ...asset("asset-room", "room"), kind: "image", path: "/tmp/room.png", hash: "sha-asset-room" };
  snap.lockedBlocks["lb-room-reverse"] = block("lb-room-reverse", "SETTING", "LANTERN_ROOM_REVERSE", "Lantern Room Reverse",
    "The same room.", [], { variantOf: "lb-room", optional: true });
  const scene = { id: "s1", location: "Lantern Room Reverse", environmentKey: "LANTERN_ROOM_REVERSE",
    characters: [], synopsis: "", action: "", dialogue: [], shots: [], targetSeconds: 10 } as any;
  assert.equal(sceneSettingBlock(snap, scene, design)?.key, "LANTERN_ROOM");
  const mandatory = { ...scene, environmentKey: "LANTERN_ROOM_REVERSE" };
  snap.lockedBlocks["lb-room-reverse"].optional = false;
  assert.equal(sceneSettingBlock(snap, mandatory, design)?.key, "LANTERN_ROOM_REVERSE");
});
