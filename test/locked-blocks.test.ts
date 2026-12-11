import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProductionStore } from "../server/production-store.ts";
import {
  blockLine, blockStaleness, composeLockedPrompt, enforcePureT2V, isPureT2V, makeLockedBlock,
  missingIdentities, reviseLockedBlock, staleOverlay, validateComposedPrompt, applyLockedBlocks,
  activeBlocks, collectNovelIdentities, inferSelection, unboundSpeakers,
} from "../server/locked-blocks.ts";
import { planDirectorBatches } from "../server/h3-plan.ts";
import { buildProductionContext } from "../server/production-context.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5m0AAAAASUVORK5CYII=", "base64");
const actor = { kind: "human" as const, id: "tester" };

const DIRECTOR = { id: "h3-piflow-director", section: "video", inputs: [
  { id: "flex_mode", type: "select" }, { id: "segment_windows", type: "text" },
  { id: "image1", type: "image" }, { id: "audio1", type: "audio" },
] };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-"));
  mkdirSync(join(dir, "media", "cast"), { recursive: true });
  writeFileSync(join(dir, "media", "cast", "eric.png"), PNG);
  const store = new ProductionStore(dir);
  store.createProduction({ id: "p1", title: "Test production", style: "flat 2D" }, actor);
  store.indexAsset("p1", { id: "a-eric", kind: "image", label: "Eric-cartman", path: join(dir, "media", "cast", "eric.png"), category: "characters" }, actor);
  const blocks = {
    style: store.recordLockedBlock("p1", { kind: "STYLE", key: "STYLE", label: "Style", text: "flat 2D cutout animation with thin black outlines.", isDefault: true }, actor),
    setting: store.recordLockedBlock("p1", { kind: "SETTING", key: "PLAYGROUND", label: "Playground", text: "a snowy playground with a long red brick wall, pines and a cyan sky.", isDefault: true }, actor),
    eric: store.recordLockedBlock("p1", { kind: "CHARACTER", key: "ERIC", label: "Eric", text: "heavy round boy with a turquoise beanie and a red jacket.", source: { method: "asset-analysis", assetIds: ["a-eric"], assetHashes: { "a-eric": store.snapshot("p1").assets["a-eric"].hash! } } }, actor),
    stan: store.recordLockedBlock("p1", { kind: "CHARACTER", key: "STAN", label: "Stan", text: "boy in a blue beanie with a red band.", source: { method: "text" } }, actor),
    bin: store.recordLockedBlock("p1", { kind: "PROP", key: "BIN", label: "Bin", text: "a tall brushed-steel rubbish bin with a black lens.", source: { method: "text" } }, actor),
    camera: store.recordLockedBlock("p1", { kind: "CAMERA", key: "WIDE", label: "Wide", text: "locked medium-wide shot at child eye level.", isDefault: true }, actor),
  };
  return { dir, store, blocks, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const VARIABLE = "integrated_multimodal_description:\n[Shot 1] 0–7.29 seconds.\nEric and Stan look up at the bin.\n\nEric (S1) says, <d>[English] One star?!</d>\n\noverall_soundscape:\nWind over snow.\n\nnon_diegetic_music:\nN/A";

function blocksOf(store: ReturnType<typeof fixture>["store"]) {
  return Object.values(store.snapshot("p1").lockedBlocks).sort((a, b) => a.id.localeCompare(b.id));
}

test("a canonical block has a stable id, hash and a version that only moves on a text change", () => {
  const fx = fixture(); try {
    const eric = Object.values(fx.store.snapshot("p1").lockedBlocks).find((block) => block.key === "ERIC")!;
    assert.ok(eric, "block recorded");
    assert.match(eric.text, /^ERIC — heavy round boy/);
    assert.equal(eric.hash.length, 64);
    assert.equal(eric.version, 1);
    const same = fx.store.recordLockedBlock("p1", { id: eric.id, kind: "CHARACTER", label: eric.label, text: eric.text }, actor);
    assert.equal(same.lockedBlocks[eric.id].version, 1, "same bytes do not bump the version");
    const revised = fx.store.recordLockedBlock("p1", { id: eric.id, kind: "CHARACTER", label: eric.label, text: "heavy round boy with a teal beanie." }, actor);
    assert.equal(revised.lockedBlocks[eric.id].version, 2);
    assert.equal(revised.lockedBlocks[eric.id].status, "draft");
  } finally { fx.cleanup(); }
});

test("a variant is a distinct block and never mutates the canonical base", () => {
  const base = makeLockedBlock("p1", { kind: "CHARACTER", key: "ERIC", label: "Eric", text: "heavy round boy in a red jacket." }, actor);
  const variant = makeLockedBlock("p1", { kind: "CHARACTER", key: "ERIC_WINTER", label: "Eric winter", text: "heavy round boy in a red jacket and a scarf.", variantOf: base.id }, actor);
  assert.notEqual(variant.id, base.id);
  assert.equal(variant.variantOf, base.id);
  assert.equal(base.text, "ERIC — heavy round boy in a red jacket.");
});

test("the composer injects every block verbatim, in the canonical order, after the shot header", () => {
  const fx = fixture(); try {
    const blocks = blocksOf(fx.store);
    const composed = composeLockedPrompt({ variable: VARIABLE, blocks, selection: { characters: ["ERIC", "STAN"], props: ["BIN"] } });
    assert.deepEqual(composed.issues, []);
    const order = ["STYLE, fixed:", "SETTING, fixed:", "CHARACTERS, fixed:", "PROP, fixed:", "CAMERA:"].map((marker) => composed.prompt.indexOf(marker));
    assert.ok(order.every((at) => at > 0), "every section is present");
    assert.deepEqual([...order].sort((a, b) => a - b), order, "STYLE -> SETTING -> CHARACTERS -> PROP -> CAMERA");
    for (const block of composed.used) assert.ok(composed.prompt.includes(block.text), `${block.key} stays verbatim`);
    assert.match(composed.prompt, /Eric and Stan look up at the bin\./);
    assert.match(composed.prompt, /<d>\[English\] One star\?!<\/d>/);
    assert.ok(composed.prompt.indexOf("[Shot 1]") < composed.prompt.indexOf("STYLE, fixed:"), "shot header first");
  } finally { fx.cleanup(); }
});

test("a hand-written prompt that starts with its shot header keeps one header and one field", () => {
  const fx = fixture(); try {
    const blocks = blocksOf(fx.store);
    const raw = "[Shot 1] 0-7.3 seconds. Late-1990s OVA. Eric looks up at the bin.\n\nEric (S1) says, <d>[English] One star?!</d>";
    const composed = composeLockedPrompt({ variable: raw, blocks, selection: { characters: ["ERIC"] } });
    assert.equal(composed.prompt.split("integrated_multimodal_description:").length - 1, 1);
    assert.equal(composed.prompt.split("[Shot 1]").length - 1, 1);
    assert.ok(composed.prompt.indexOf("[Shot 1]") < composed.prompt.indexOf("STYLE, fixed:"));
    assert.ok(composed.prompt.indexOf("CHARACTERS, fixed:") < composed.prompt.indexOf("Eric looks up"), "the canonical cast precedes the action");
    assert.deepEqual(composed.issues, []);
  } finally { fx.cleanup(); }
});

test("a one-line native prompt receives the canonical blocks immediately after [Shot 1]", () => {
  const fx = fixture(); try {
    const blocks = blocksOf(fx.store);
    const raw = "integrated_multimodal_description: [Shot 1] Live-action, cinematic, a wide shot of the playground. Eric looks up at the bin. Eric (S1) says: <d>[English] One star?!</d> overall_soundscape: Room tone. non_diegetic_music: N/A";
    const composed = composeLockedPrompt({ variable: raw, blocks, selection: { characters: ["ERIC"], props: ["BIN"] } });
    const shot = composed.prompt.indexOf("[Shot 1]");
    const style = composed.prompt.indexOf("STYLE, fixed:");
    const action = composed.prompt.indexOf("Live-action, cinematic");
    assert.ok(shot >= 0 && style > shot, "the blocks follow the shot header");
    assert.ok(action > style, "the writer's opening description stays after the canonical blocks");
    assert.deepEqual(composed.issues, []);
  } finally { fx.cleanup(); }
});

test("the composer is idempotent and strips an LLM copy before re-injecting the registry bytes", () => {
  const fx = fixture(); try {
    const blocks = blocksOf(fx.store);
    const selection = { characters: ["ERIC", "STAN"], props: ["BIN"] };
    const first = composeLockedPrompt({ variable: VARIABLE, blocks, selection });
    const second = composeLockedPrompt({ variable: first.prompt, blocks, selection });
    assert.equal(second.prompt, first.prompt, "composing a composed prompt changes nothing");
    const copied = `${VARIABLE}\nSTYLE, fixed: flat 2D cutout animation with thin black outlines.\nCHARACTERS, fixed: ${blockLine(blocks.find((b) => b.key === "ERIC")!)}`;
    const cleaned = composeLockedPrompt({ variable: copied, blocks, selection });
    const count = cleaned.prompt.split("flat 2D cutout animation with thin black outlines.").length - 1;
    assert.equal(count, 1, "the writer's copy is removed, the canonical one remains");
    assert.deepEqual(cleaned.issues, []);
  } finally { fx.cleanup(); }
});

test("only the characters present are injected, and the order does not depend on the caller", () => {
  const fx = fixture(); try {
    const blocks = blocksOf(fx.store);
    const one = composeLockedPrompt({ variable: VARIABLE, blocks, selection: { characters: ["ERIC"] } });
    assert.doesNotMatch(one.prompt, /red band/, "Stan is not in this shot");
    const a = composeLockedPrompt({ variable: VARIABLE, blocks, selection: { characters: ["STAN", "ERIC"] } });
    const b = composeLockedPrompt({ variable: VARIABLE, blocks, selection: { characters: ["ERIC", "STAN"] } });
    assert.equal(a.prompt, b.prompt, "canonical character order is stable");
  } finally { fx.cleanup(); }
});

test("validation catches a missing or duplicated block", () => {
  const fx = fixture(); try {
    const blocks = blocksOf(fx.store);
    const composed = composeLockedPrompt({ variable: VARIABLE, blocks, selection: { characters: ["ERIC"] } });
    const eric = composed.used.find((block) => block.key === "ERIC")!;
    const missing = composed.prompt.replace(eric.text, "");
    assert.ok(validateComposedPrompt(missing, [eric]).some((issue) => /missing/.test(issue)));
    const twice = `${composed.prompt}\n${eric.text}`;
    assert.ok(validateComposedPrompt(twice, [eric]).some((issue) => /more than once/.test(issue)));
  } finally { fx.cleanup(); }
});

test("source assets and versions make a block stale, text blocks never do", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const eric = Object.values(snap.lockedBlocks).find((block) => block.key === "ERIC")!;
    assert.equal(blockStaleness(eric, snap.assets), null);
    // An attach path that did not record a hash leaves unknown provenance, not a false stale.
    const unknown = { ...eric, source: { ...eric.source, assetHashes: {} } };
    assert.equal(blockStaleness(unknown, snap.assets), null);
    const mismatched = { ...eric, source: { ...eric.source, assetHashes: { "a-eric": "deadbeef" } } };
    assert.ok(blockStaleness(mismatched, snap.assets));
    const overlay = staleOverlay([eric], snap.assets, { "a-eric": "deadbeef" });
    assert.equal(overlay[0].status, "stale");
    assert.match(overlay[0].stale!.reason, /changed/);
    const text = makeLockedBlock("p1", { kind: "CHARACTER", key: "KYLE", label: "Kyle", text: "boy in a green ushanka." }, actor);
    assert.equal(blockStaleness(text, snap.assets), null);
  } finally { fx.cleanup(); }
});

test("pure T2V refuses every reference path and keeps FL2VA", () => {
  assert.equal(isPureT2V({ t2v: true }), true);
  assert.equal(isPureT2V({ mode: "t2v" }), true);
  const clean = enforcePureT2V(DIRECTOR, { t2v: true, flex_mode: "fl2va", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: "x", images: [], audios: [] }], videos: [], audios: [] }) });
  assert.equal(clean.flex_mode, "fl2va");
  assert.equal(clean.t2v, true);
  const file = { bytes: new Uint8Array([1]), name: "eric.png", type: "image/png" };
  assert.throws(() => enforcePureT2V(DIRECTOR, { t2v: true, image1: file }), /forbids the image1/);
  assert.throws(() => enforcePureT2V(DIRECTOR, { t2v: true, flex_mode: "ref2va" }), /forbids Ref2VA/);
  assert.throws(() => enforcePureT2V(DIRECTOR, { t2v: true, segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: "x", images: [0] }] }) }), /images/);
  assert.throws(() => enforcePureT2V(DIRECTOR, { t2v: true, segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: "x", first_frame: 0 }] }) }), /first_frame/);
});

test("applyLockedBlocks composes a real Director request, reports versions and is idempotent", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const values = { production_id: "p1", flex_mode: "fl2va", segment_windows: JSON.stringify({ windows: [
      { start: 0, end: 175, prompt: VARIABLE, images: [], audios: [] },
      { start: 175, end: 350, prompt: VARIABLE, images: [], audios: [] },
    ], videos: [], audios: [] }) };
    const first = applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap });
    assert.equal(first.report.applied, true);
    assert.equal(first.report.mode, "t2v");
    assert.equal(first.report.segments.length, 2);
    assert.ok(first.report.segments[0].used.some((block) => block.key === "ERIC"));
    assert.ok(first.report.segments[0].used.every((block) => block.hash.length === 64 && block.version >= 1));
    const spec = JSON.parse(String(first.values.segment_windows));
    assert.match(spec.windows[0].prompt, /STYLE, fixed:/);
    assert.match(spec.windows[0].prompt, /<d>\[English\] One star\?!<\/d>/);
    assert.equal(spec.windows[0].prompt.split("flat 2D cutout animation with thin black outlines.").length - 1, 1);
    const second = applyLockedBlocks({ app: DIRECTOR, values: first.values as never, snapshot: snap });
    assert.equal(JSON.stringify(second.values), JSON.stringify(first.values));
  } finally { fx.cleanup(); }
});

test("applyLockedBlocks refuses a stale identity unless the caller explicitly allows it", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const values = { production_id: "p1", flex_mode: "fl2va", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: VARIABLE, images: [], audios: [] }], videos: [], audios: [] }) };
    assert.throws(() => applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap, assetHashes: { "a-eric": "deadbeef" } }), /stale/);
    const allowed = applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap, assetHashes: { "a-eric": "deadbeef" }, allowStale: true });
    assert.equal(allowed.report.applied, true);
    assert.ok(allowed.report.segments[0].used.find((block) => block.key === "ERIC")!.status === "stale");
  } finally { fx.cleanup(); }
});

test("applyLockedBlocks leaves image-conditioned, standalone and missing-production runs alone", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const ref = applyLockedBlocks({ app: DIRECTOR, values: { production_id: "p1", flex_mode: "ref2va" }, snapshot: snap });
    assert.equal(ref.report.applied, false);
    assert.match(String(ref.report.skipped), /image-conditioned/);
    const standalone = applyLockedBlocks({ app: DIRECTOR, values: { prompt: VARIABLE }, snapshot: snap });
    assert.match(String(standalone.report.skipped), /no production_id/);
  } finally { fx.cleanup(); }
});

test("missing identities name the actual asset instead of inventing a block", () => {
  const fx = fixture(); try {
    writeFileSync(join(fx.dir, "media", "cast", "kyle.png"), PNG);
    fx.store.indexAsset("p1", { id: "a-kyle", kind: "image", label: "Kyle-broflovski", path: join(fx.dir, "media", "cast", "kyle.png"), category: "characters" }, actor);
    const missing = missingIdentities({ global_prompt: "Eric and Kyle walk into the playground." }, fx.store.snapshot("p1"));
    assert.ok(missing.some((item) => item.assetId === "a-kyle"));
    assert.ok(!missing.some((item) => item.assetId === "a-eric"), "Eric already has a block");
  } finally { fx.cleanup(); }
});

test("a single-shot T2V prompt is composed too, and an image editor is never touched", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const single = { id: "h3-piflow-t2v", section: "video", inputs: [{ id: "prompt", type: "textarea" }, { id: "duration", type: "number" }] };
    const out = applyLockedBlocks({ app: single, values: { production_id: "p1", prompt: VARIABLE, duration: 15 }, snapshot: snap });
    assert.equal(out.report.applied, true);
    assert.match(String(out.values.prompt), /STYLE, fixed:/);
    const off = applyLockedBlocks({ app: DIRECTOR, values: { production_id: "p1", flex_mode: "fl2va", locked_blocks_policy: "off", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: VARIABLE, images: [], audios: [] }] }) }, snapshot: snap });
    assert.equal(off.report.applied, false);
    assert.match(String(off.report.skipped), /off/);
    assert.doesNotMatch(String(off.values.segment_windows), /STYLE, fixed:/, "off leaves the caller's prompt untouched");
    const editor = { id: "h3-image-edit", section: "image", inputs: [{ id: "prompt", type: "textarea" }, { id: "image1", type: "image" }] };
    const untouched = applyLockedBlocks({ app: editor, values: { production_id: "p1", prompt: VARIABLE }, snapshot: snap });
    assert.equal(untouched.report.applied, false);
  } finally { fx.cleanup(); }
});

test("revising a block never silently reorders or shortens another one", () => {
  const base = makeLockedBlock("p1", { kind: "CHARACTER", key: "ERIC", label: "Eric", text: "heavy round boy in a red jacket." }, actor);
  const revised = reviseLockedBlock(base, { text: "heavy round boy in a red jacket and a teal beanie." }, actor);
  assert.equal(revised.version, 2);
  assert.notEqual(revised.hash, base.hash);
  assert.match(revised.text, /^ERIC — /);
  assert.equal(base.version, 1, "the input block is not mutated");
});

test("a capacity split keeps one episode seed across every batch", () => {
  const plan = planDirectorBatches({
    productionId: "p1", seed: 4242,
    segments: [
      { seconds: 5, brief: "Eric looks up.", dialogue: [], imageAssetIds: ["a1"], audioAssetIds: [] },
      { seconds: 5, brief: "Stan looks up.", dialogue: [], imageAssetIds: ["a2"], audioAssetIds: [] },
    ],
  }, { image: 1, audio: 1 });
  assert.ok(plan.batches.length >= 2, "one image per batch forces a split");
  assert.equal(plan.seed, 4242);
  for (const batch of plan.batches) assert.equal(batch.values.seed, 4242, "the seed is an episode-wide decision, not a batch decision");
});

test("canonical memory lists the locked identities without duplicating their text", () => {
  const fx = fixture(); try {
    const context = buildProductionContext(fx.store.snapshot("p1"), { maxChars: 4000 });
    assert.ok(context.lockedBlocks.some((block) => block.key === "ERIC"));
    assert.match(context.text, /LOCKED IDENTITY BLOCKS/);
    assert.match(context.text, /ERIC \(CHARACTER, v1, draft/);
    assert.doesNotMatch(context.text, /heavy round boy with a turquoise beanie/,
      "the bytes travel through the composer, not the narrative context");
  } finally { fx.cleanup(); }
});

// --- Typed identity bindings: the SUITE 404 E22 failures -------------------------------------

test("a prompt naming Akari never injects the Yumi block that shares a filename token", () => {
  const yumi = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "YUMI_AKARI_FRIEND_CHARACTER_SHEET", label: "Yumi Akari Friend Character Sheet", text: "young woman in a mustard cardigan." }, actor);
  const kuroda = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "KURODA_MANAGER_CHARACTER_SHEET", label: "Kuroda Manager Character Sheet", text: "hotel manager in a maroon suit." }, actor);
  const composed = composeLockedPrompt({ variable: "Akari holds a floor plan beside the blank wall.", blocks: [yumi, kuroda] });
  assert.deepEqual(composed.used.filter((block) => block.kind === "CHARACTER"), []);
  assert.doesNotMatch(composed.prompt, /mustard cardigan/);
  assert.doesNotMatch(composed.prompt, /maroon suit/);
});

test("generic words such as control or bathroom never summon unrelated props", () => {
  const bathroom = makeLockedBlock("suite-404", { kind: "PROP", key: "BATHROOM_TOILET_CONTROL_PROP", label: "Bathroom Toilet Control Prop", text: "a wall panel with two chrome levers." }, actor);
  const passion = makeLockedBlock("suite-404", { kind: "PROP", key: "PASSION_MAX_CONTROL_PANEL_PROP", label: "Passion Max Control Panel Prop", text: "a brushed panel with a red lever." }, actor);
  const composed = composeLockedPrompt({ variable: "A dim maintenance control room with breaker panels and a mop bucket.", blocks: [bathroom, passion] });
  assert.deepEqual(composed.used.filter((block) => block.kind === "PROP"), []);
  assert.doesNotMatch(composed.prompt, /chrome levers|red lever/);
});

test("a place is matched by its distinctive name, never a production number or a generic modifier", () => {
  const elevator = makeLockedBlock("suite-404", { kind: "SETTING", key: "SUITE_404_ELEVATOR_INTERIOR_MASTER", label: "Suite 404 Elevator Interior Master", text: "a mauve paneled elevator car with brushed-metal doors." }, actor);
  const hallway = makeLockedBlock("suite-404", { kind: "SETTING", key: "SUITE_404_HALLWAY_MASTER", label: "Suite 404 Hallway Master", text: "a narrow hotel corridor with maroon doors." }, actor);
  const diner = makeLockedBlock("suite-404", { kind: "SETTING", key: "SUITE_404_LATE_NIGHT_DINER_MASTER", label: "Suite 404 Late Night Diner Master", text: "a diner with cream walls and beige tiles." }, actor);
  const blocks = [elevator, hallway, diner];
  // "Late-1990s" and "at night" are ordinary prose, not the diner; the parlor has no block at all.
  assert.equal(inferSelection("A neon-lit pachinko parlor at night, late-1990s hand-painted OVA.", blocks).setting, undefined);
  assert.equal(inferSelection("A tracking shot down the narrow hotel hallway.", blocks).setting, hallway.id);
  // A production with one place still pins it; a production with several never guesses.
  assert.equal(inferSelection("A neon-lit pachinko parlor.", [elevator]).setting, elevator.id);
});

test("typed bindings distinguish on-screen characters, off-screen speakers and mentions", () => {
  const kuroda = makeLockedBlock("p1", { kind: "CHARACTER", key: "KURODA", label: "Kuroda", text: "hotel manager in a maroon suit." }, actor);
  const voice = makeLockedBlock("p1", { kind: "VOICE", key: "KURODA_VOICE", label: "Kuroda voice", text: "KURODA — smooth theatrical baritone.", variantOf: kuroda.id }, actor);
  const yumi = makeLockedBlock("p1", { kind: "CHARACTER", key: "YUMI", label: "Yumi", text: "young woman in a mustard cardigan." }, actor);
  const composed = composeLockedPrompt({
    variable: "Kuroda (S1) says from the wings: <d>[English] Exactly. That is the mystery.</d> Yumi is only mentioned.",
    blocks: [kuroda, voice, yumi],
    selection: { characters: [], speakers: ["KURODA"], mentioned: ["YUMI"] },
  });
  assert.deepEqual(composed.used.filter((block) => block.kind === "CHARACTER"), [], "the off-screen speaker has no visible body");
  assert.ok(composed.used.some((block) => block.kind === "VOICE" && block.key === "KURODA_VOICE"), "the voice identity is still supplied");
  assert.deepEqual(composed.speakers, [kuroda.id]);
  assert.deepEqual(composed.mentioned, [yumi.id]);
  assert.doesNotMatch(composed.prompt, /mustard cardigan/);
  assert.deepEqual(composed.issues, []);
});

test("an unresolved typed binding is reported, never mapped to a similarly named block", () => {
  const yumi = makeLockedBlock("p1", { kind: "CHARACTER", key: "YUMI", label: "Yumi", text: "young woman in a mustard cardigan." }, actor);
  const composed = composeLockedPrompt({ variable: "Akari holds a floor plan.", blocks: [yumi], selection: { characters: ["AKARI"] } });
  assert.deepEqual(composed.used.filter((block) => block.kind === "CHARACTER"), []);
  assert.ok(composed.issues.some((issue) => /characters binding "AKARI" does not name a canonical block/.test(issue)));
  const ambiguous = [
    makeLockedBlock("p1", { kind: "PROP", key: "CONTROL_A", label: "Control A", text: "first panel." }, actor),
    makeLockedBlock("p1", { kind: "PROP", key: "CONTROL_B", label: "Control B", text: "second panel." }, actor),
  ];
  assert.ok(composeLockedPrompt({ variable: "A panel.", blocks: ambiguous, selection: { props: ["CONTROL"] } }).issues.some((issue) => /ambiguous/.test(issue)));
});

test("a novel recurring identity gets its own stable block instead of an existing identity", () => {
  const mascotProp = makeLockedBlock("suite-404", { kind: "PROP", key: "HOTEL_MASCOT_DISPLAY_PROP", label: "Hotel Mascot Display Prop", text: "a mannequin of the hotel mascot in the lobby." }, actor);
  const takeshi = { kind: "CHARACTER" as const, key: "TAKESHI", label: "Takeshi", text: "lanky hotel inspector in a beige trench coat and horn-rimmed glasses.", recurring: true };
  const first = composeLockedPrompt({ variable: "Takeshi inspects the corridor.", blocks: [mascotProp], selection: { characters: ["TAKESHI"], novel: [takeshi] }, productionId: "suite-404" });
  assert.equal(first.issues.length, 0);
  assert.ok(first.used.some((block) => block.key === "TAKESHI" && block.kind === "CHARACTER"));
  assert.doesNotMatch(first.prompt, /mannequin of the hotel mascot/);
  const second = composeLockedPrompt({ variable: "Takeshi writes on his clipboard.", blocks: [mascotProp], selection: { characters: ["TAKESHI"], novel: [takeshi] }, productionId: "suite-404" });
  const a = first.used.find((block) => block.key === "TAKESHI")!;
  const b = second.used.find((block) => block.key === "TAKESHI")!;
  assert.equal(a.id, b.id, "the novel identity is stable across windows");
  assert.equal(a.hash, b.hash, "and its canonical bytes do not drift");
});

test("a costume change is a distinct variant, never a rewritten base identity", () => {
  const base = makeLockedBlock("p1", { kind: "CHARACTER", key: "TAKESHI", label: "Takeshi", text: "lanky inspector in a beige trench coat." }, actor);
  const costume = makeLockedBlock("p1", { kind: "CHARACTER", key: "TAKESHI_MASCOT_COSTUME", label: "Takeshi mascot costume", text: "lanky inspector inside the hotel mascot costume, headpiece removed.", variantOf: base.id }, actor);
  const composed = composeLockedPrompt({ variable: "The inspector removes the mascot head.", blocks: [base, costume], selection: { characters: ["TAKESHI"], variants: { [base.id]: costume.id } } });
  assert.ok(composed.prompt.includes("headpiece removed"));
  assert.doesNotMatch(composed.prompt, /beige trench coat/);
  assert.equal(base.text, "TAKESHI — lanky inspector in a beige trench coat.");
});

test("a production-level style contradiction is refused before a GPU run", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const live = "integrated_multimodal_description:\n[Shot 1] 0–7.29 seconds.\nLive-action, cinematic, a medium two-shot. Eric looks up.";
    const values = { production_id: "p1", flex_mode: "fl2va", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: live, images: [], audios: [] }], videos: [], audios: [] }) };
    assert.throws(() => applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap }), /STYLE_CONFLICT/);
    const audited = applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap, allowStyleConflict: true });
    assert.equal(audited.report.applied, true);
    assert.equal(audited.report.style?.status, "conflict");
    assert.ok(audited.report.style?.conflicts.some((conflict) => conflict.source === "prompt"));
  } finally { fx.cleanup(); }
});

test("an authorized style change needs a canonical STYLE block that already matches it", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const live = "integrated_multimodal_description:\n[Shot 1] 0–7.29 seconds.\nLive-action, cinematic. Eric looks up.";
    const values = { production_id: "p1", flex_mode: "fl2va", style_mode: "user_override", style_request: "anime",
      segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: live, images: [], audios: [] }], videos: [], audios: [] }) };
    assert.throws(() => applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap }), /STYLE_CONFLICT/,
      "a live-action prompt is still wrong in an authorized anime production");
    const animePrompt = live.replace("Live-action, cinematic", "Anime, hand-drawn cel animation");
    const accepted = applyLockedBlocks({ app: DIRECTOR, values: { ...values, segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: animePrompt, images: [], audios: [] }], videos: [], audios: [] }) }, snapshot: snap });
    assert.equal(accepted.report.style?.authorized, true);
    assert.equal(accepted.report.style?.status, "ok");
  } finally { fx.cleanup(); }
});

test("the run report is compact: block identity by id/hash, not a second copy of every block", () => {
  const fx = fixture(); try {
    const snap = fx.store.snapshot("p1");
    const values = { production_id: "p1", flex_mode: "fl2va", segment_windows: JSON.stringify({ windows: [
      { start: 0, end: 175, prompt: VARIABLE, images: [], audios: [] },
    ], videos: [], audios: [] }) };
    const out = applyLockedBlocks({ app: DIRECTOR, values, snapshot: snap });
    const segment = out.report.segments[0];
    assert.equal(segment.promptSha256.length, 64);
    assert.ok(segment.promptChars > 0);
    assert.ok(segment.pacing.comfortable > 0);
    for (const used of segment.used) assert.equal("text" in used, false, "block text is never duplicated into the job record");
    assert.ok(segment.used.some((block) => block.key === "STYLE" && block.hash.length === 64));
  } finally { fx.cleanup(); }
});

test("missing identity detection matches the asset's own name, not a shared token", () => {
  const fx = fixture(); try {
    writeFileSync(join(fx.dir, "media", "cast", "yumi.png"), PNG);
    fx.store.indexAsset("p1", { id: "a-yumi", kind: "image", label: "Yumi_Akari_Friend_Character_Sheet", path: join(fx.dir, "media", "cast", "yumi.png"), category: "characters" }, actor);
    writeFileSync(join(fx.dir, "media", "cast", "bathroom.png"), PNG);
    fx.store.indexAsset("p1", { id: "a-bathroom", kind: "image", label: "Bathroom_Toilet_Control_Prop", path: join(fx.dir, "media", "cast", "bathroom.png"), category: "props" }, actor);
    const missing = missingIdentities({ global_prompt: "Akari points into the maintenance control room." }, fx.store.snapshot("p1"));
    assert.ok(!missing.some((item) => item.assetId === "a-yumi"), "Akari is not the Yumi asset");
    assert.ok(!missing.some((item) => item.assetId === "a-bathroom"), "a control room is not the bathroom panel");
  } finally { fx.cleanup(); }
});

test("declared novel identities are collected with their scene/episode scope", () => {
  const values = { production_id: "suite-404", production_scene_id: "e22-sc01", production_episode_id: "e22",
    segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: "Takeshi enters.",
      identities: { characters: ["TAKESHI"], novel: [{ kind: "CHARACTER", key: "TAKESHI", label: "Takeshi", text: "lanky inspector.", recurring: true }] } }] }) };
  const collected = collectNovelIdentities(values);
  assert.equal(collected.length, 1);
  assert.equal(collected[0].sceneId, "e22-sc01");
  assert.equal(collected[0].episodeId, "e22");
  assert.equal(collected[0].identity.key, "TAKESHI");
});

test("a scene-scoped novel identity never leaks into another scene", () => {
  const fx = fixture(); try {
    fx.store.recordLockedBlock("p1", { kind: "CHARACTER", key: "TAKESHI", label: "Takeshi", text: "lanky inspector.",
      source: { method: "text", sceneId: "scene-a" } }, actor);
    const snap = fx.store.snapshot("p1");
    const inA = activeBlocks(snap, { sceneId: "scene-a" });
    const inB = activeBlocks(snap, { sceneId: "scene-b" });
    assert.ok(inA.some((block) => block.key === "TAKESHI"));
    assert.ok(!inB.some((block) => block.key === "TAKESHI"));
  } finally { fx.cleanup(); }
});

test("a newly named recurring speaker is surfaced until it has its own identity", () => {
  const kuroda = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "KURODA", label: "Kuroda", text: "hotel manager in a maroon suit." }, actor);
  const prompt = "Takeshi (S8) says: <d>[English] I have been living in the maintenance room for a year.</d> Kuroda says: <d>[English] Of course you have.</d>";
  assert.deepEqual(unboundSpeakers([prompt], [kuroda]), ["Takeshi"]);
  const takeshi = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "TAKESHI", label: "Takeshi", text: "lanky inspector in a beige trench coat." }, actor);
  assert.deepEqual(unboundSpeakers([prompt], [kuroda, takeshi]), [], "a declared identity is bound");
  const composed = composeLockedPrompt({ variable: prompt, blocks: [kuroda], selection: { characters: ["KURODA"] } });
  assert.deepEqual(unboundSpeakers([prompt], [...[kuroda], ...composed.novel]), ["Takeshi"]);
});

test("a mascot prop never makes the mascot performer look bound, and costume identities stay distinct", () => {
  const kuroda = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "KURODA", label: "Kuroda", text: "hotel manager in a maroon suit." }, actor);
  const mascotProp = makeLockedBlock("suite-404", { kind: "PROP", key: "HOTEL_MASCOT_DISPLAY_PROP", label: "Hotel Mascot Display Prop", text: "a cream plush mascot displayed in the lobby." }, actor);
  const prompt = "The mascot inspector (S8) waddles in. The mascot says in a muffled voice (S8): <d>[English] I am Inspector Tanaka.</d> Takeshi says: <d>[English] I have lived here for a year.</d>";
  const found = unboundSpeakers([prompt], [kuroda, mascotProp]);
  assert.ok(found.includes("mascot inspector") || found.includes("mascot"), "the mascot performer is a speaker identity");
  assert.ok(found.includes("Takeshi"), "the person inside the costume is a separate identity");
  const mascot = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "MASCOT_INSPECTOR", label: "Mascot inspector", text: "enormous cream plush mascot in a beige trench coat and tiny sunglasses." }, actor);
  const takeshi = makeLockedBlock("suite-404", { kind: "CHARACTER", key: "TAKESHI", label: "Takeshi", text: "sweaty man in a hotel uniform with flattened hair." }, actor);
  assert.deepEqual(unboundSpeakers([prompt], [kuroda, mascotProp, mascot, takeshi]), []);
});
