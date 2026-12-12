import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { referencePlan } from "../server/studio-reference-plan.ts";
import { referenceQaAcceptance } from "../server/reference-qa.ts";
import { referenceAttemptPlan } from "../server/reference-execution.ts";
import type { StudioDesign } from "../server/studio-design.ts";

const fixture = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "it006-design-qa.json"), "utf8")) as { brief: string; designQa: any };
const design = fixture.designQa.finalDesign as StudioDesign;

function snapshot() {
  const blocks: Record<string, any> = {};
  const add = (kind: string, key: string, label: string, text: string, extra: Record<string, unknown> = {}) => {
    const id = `lb-${key.toLowerCase()}`;
    blocks[id] = { id, productionId: "p", kind, key, label, aliases: [], text, hash: `hash-${id}`, version: 1, status: "draft",
      source: { method: "text", assetIds: [], assetHashes: {} }, createdAt: "", createdBy: "test", updatedAt: "", ...extra };
    return id;
  };
  add("STYLE", "STUDIO_STYLE", "production style", design.style);
  for (const entity of design.entities) add("CHARACTER", entity.key, entity.label, entity.description, { entityKind: entity.kind });
  for (const setting of design.settings) add("SETTING", setting.key, setting.label, setting.description,
    { zones: setting.zones, fixtures: setting.fixtures, variantOf: setting.variantOf, optional: setting.optional });
  for (const prop of design.props) add("PROP", prop.key, prop.label, prop.description, { critical: prop.critical });
  return { production: { id: "p" }, lockedBlocks: blocks, assets: {} } as any;
}
const identity = {
  productionTitle: "P", style: design.style, approval: "draft",
  cast: design.entities.map((entity) => ({ key: entity.key, name: entity.label, description: entity.description,
    recurring: true, source: "design" as const, blockId: `lb-${entity.key.toLowerCase()}` })),
  settings: design.settings.map((setting) => ({ key: setting.key, name: setting.label, description: setting.description,
    blockId: `lb-${setting.key.toLowerCase()}` })),
} as any;

test("IT#006 style isolation keeps subject and environment attributes out of unrelated references", () => {
  const jobs = referencePlan(snapshot(), identity, { design, force: true, verifyFiles: false });
  const prompt = (key: string) => jobs.find((job) => job.key === key)?.prompt ?? "";
  const moss = prompt("MOSS");
  const vela = prompt("VELA_6");
  const setting = prompt("GREENHOUSE");
  const style = prompt("STUDIO_STYLE");
  for (const term of ["wheel", "rubber", "greenhouse", "glass roof", "terracotta brick", "stone aisle", "workbench", "planter", "nozzle", "optical eye", "copper shell"])
    assert.ok(!moss.toLowerCase().includes(term), `MOSS prompt leaked ${term}`);
  assert.match(moss, /tree frog/i);
  assert.match(moss, /toe pads/i);
  for (const term of ["greenhouse", "glass roof", "stone aisle", "workbench", "planter", "nozzle", "frog", "frog skin", "golden frog eyes"])
    assert.ok(!vela.toLowerCase().includes(term), `VELA prompt leaked ${term}`);
  assert.match(vela, /three small black rubber wheels/i);
  assert.match(vela, /white stripe/i);
  for (const term of ["tree frog", "frog", "robot", "optical eye", "copper shell", "toe pads"])
    assert.ok(!setting.toLowerCase().includes(term), `SETTING prompt leaked ${term}`);
  assert.match(setting, /workbench/i);
  assert.match(setting, /one nozzle/i);
  for (const term of ["wheel", "frog", "greenhouse", "glass roof", "terracotta brick", "stone aisle", "workbench", "planter", "nozzle"])
    assert.ok(!style.toLowerCase().includes(term), `STYLE prompt leaked ${term}`);
  assert.match(style, /photorealistic/i);
  assert.match(style, /macro/i);
});

test("structured reference QA rejects cross-entity contamination and accepted contradictions", () => {
  const mossJob = { kind: "CHARACTER" as const, entityKind: "animal" as const, mode: "t2i" as const };
  const contaminated = referenceQaAcceptance({ job: mossJob, derived: false, verdict: {
    accept: true, matches_description: true, observed_type: "animal", background_isolated: false,
    extra_subjects: ["greenhouse environment panel"], unauthorized_additions: ["mechanical wheels on hind limbs"], defects: [],
    reasons: ["Correct animal anatomy", "Four angles", "Plain pale background"],
  } });
  assert.equal(contaminated.accept, false);
  assert.equal(contaminated.contradictory, false);
  const positiveOnly = referenceQaAcceptance({ job: mossJob, derived: false, verdict: {
    accept: false, matches_description: true, observed_type: "animal", background_isolated: true,
    turnaround_consistent: true, extra_subjects: [], unauthorized_additions: [], defects: [], reasons: ["Correct animal anatomy", "Four consistent angles"],
  } });
  assert.equal(positiveOnly.accept, false);
  assert.equal(positiveOnly.contradictory, true);
  const clean = referenceQaAcceptance({ job: mossJob, derived: false, verdict: {
    accept: true, matches_description: true, observed_type: "animal", background_isolated: true,
    turnaround_consistent: true, extra_subjects: [], unauthorized_additions: [], defects: [], reasons: ["Correct"],
  } });
  assert.equal(clean.accept, true);
  const styleJob = { kind: "STYLE" as const, mode: "t2i" as const };
  assert.equal(referenceQaAcceptance({ job: styleJob, derived: false, verdict: {
    accept: true, matches_description: true, observed_type: "environment", background_isolated: false,
    extra_subjects: [], unauthorized_additions: ["four black wheels under the workbench"], defects: [], reasons: ["Good style"],
  } }).accept, false);
  const velaJob = { kind: "CHARACTER" as const, entityKind: "robot" as const, mode: "t2i" as const };
  assert.equal(referenceQaAcceptance({ job: velaJob, derived: false, verdict: {
    accept: true, matches_description: true, observed_type: "robot", background_isolated: false,
    extra_subjects: ["greenhouse environment panel"], unauthorized_additions: [], defects: [], reasons: ["Correct robot"],
  } }).accept, false);
});

test("canonical T2I gets bounded repair attempts; I2I keeps its own strategy", () => {
  assert.deepEqual(referenceAttemptPlan("h3-image", undefined, 2), ["h3-image", "h3-image"]);
  assert.deepEqual(referenceAttemptPlan("h3-image-edit", "h3-image-edit-minimax", 2),
    ["h3-image-edit", "h3-image-edit", "h3-image-edit-minimax"]);
});

test("an incomplete or empty QA verdict is unverified, never accepted", () => {
  const job = { kind: "CHARACTER" as const, entityKind: "animal" as const, mode: "t2i" as const };
  const empty = referenceQaAcceptance({ job, derived: false, verdict: {} });
  assert.equal(empty.accept, false);
  assert.equal(empty.incomplete, true);
  const partial = referenceQaAcceptance({ job, derived: false, verdict: {
    accept: true, observed_type: "animal", matches_description: true, background_isolated: true,
  } });
  assert.equal(partial.accept, false);
  assert.equal(partial.incomplete, true);
  const complete = referenceQaAcceptance({ job, derived: false, verdict: {
    accept: true, observed_type: "animal", matches_description: true, background_isolated: true,
    turnaround_consistent: true, extra_subjects: [], unauthorized_additions: [], defects: [],
  } });
  assert.equal(complete.accept, true);
  assert.equal(complete.incomplete, false);
});

test("an accepted replacement transitions a stale block back to draft and becomes eligible", async () => {
  const { makeLockedBlock, reviseLockedBlock } = await import("../server/locked-blocks.ts");
  const { referenceEligibility } = await import("../server/studio-reference-plan.ts");
  const stale = makeLockedBlock("p", { kind: "CHARACTER", key: "MOSS", label: "MOSS", text: "A green tree frog.",
    status: "stale", fixtures: [], source: { method: "text", assetIds: [] } });
  const replaced = reviseLockedBlock(stale, { status: "draft", stale: null,
    source: { method: "text", assetIds: ["asset-new"], assetHashes: { "asset-new": "sha-new" } } },
    { kind: "system", id: "test" });
  assert.equal(replaced.status, "draft");
  assert.equal(replaced.stale, undefined);
  assert.equal(replaced.text, stale.text);
  const snapshot = { production: { id: "p" }, lockedBlocks: { [replaced.id]: replaced },
    assets: { "asset-new": { id: "asset-new", productionId: "p", kind: "image", label: "MOSS", path: "/tmp/moss.png", hash: "sha-new", category: "characters", tags: [], createdAt: "", createdBy: "test" } } } as any;
  assert.equal(referenceEligibility(snapshot, replaced, { verifyFile: false }).accepted, true);
  const staleAgain = reviseLockedBlock(replaced, { status: "stale", source: { assetIds: [], assetHashes: {} } }, { kind: "system", id: "test" });
  snapshot.lockedBlocks[replaced.id] = staleAgain;
  assert.equal(referenceEligibility(snapshot, staleAgain, { verifyFile: false }).accepted, false);
});
