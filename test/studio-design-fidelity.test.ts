import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deterministicDesignFindings, blockingDesignFindings, designText, parseDesignQa, type DesignFinding } from "../server/studio-design-qa.ts";
import { referencePlan } from "../server/studio-reference-plan.ts";
import { makeLockedBlock } from "../server/locked-blocks.ts";
import type { StudioDesign } from "../server/studio-design.ts";

const fixture = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "it004-commission.json"), "utf8")) as { brief: string; design: StudioDesign };
const brief = fixture.brief;
const design = fixture.design;

const repaired = (): StudioDesign => JSON.parse(JSON.stringify(design)) as StudioDesign;
const repairDesign = () => {
  const next = repaired();
  next.settings[0].description += " The long oak workbench runs along the north wall; the round planter sits at its left end; the brass water dispensing fixture with one nozzle sits at its right end. Their positions are fixed relative to one another, with a central stone aisle across from the bench.";
  const variant = next.settings.find((setting) => setting.key === "GREENHOUSE_BENCH_VIEW")!;
  variant.optional = true;
  return next;
};

test("the exact IT#004 design is caught for omitted fixtures, relationships and optionality", () => {
  const findings = deterministicDesignFindings(brief, design);
  const ids = new Set(findings.map((row) => row.id));
  for (const id of ["fixture-north-wall", "fixture-left-end", "fixture-right-end", "fixture-nozzle", "variant-optional-GREENHOUSE_BENCH_VIEW"])
    assert.ok(ids.has(id), `expected ${id}; got ${[...ids].join(", ")}`);
  assert.ok(!ids.has("critical-flag-WATER_CAPSULE"), "WATER_CAPSULE is already critical");
  assert.ok(blockingDesignFindings(findings).length >= 5);
  assert.match(findings.find((row) => row.id === "fixture-north-wall")?.evidence ?? "", /north wall/i);
});

test("a repaired design passes deterministic fidelity while keeping creative detail", () => {
  const findings = deterministicDesignFindings(brief, repairDesign());
  assert.deepEqual(blockingDesignFindings(findings), []);
  const text = designText(repairDesign());
  assert.match(text, /WATER_CAPSULE .* critical/i);
  assert.match(text, /GREENHOUSE_BENCH_VIEW .* optional/i);
});

test("fixtures are copied into Locked Block metadata and the environment prompt", () => {
  const block = makeLockedBlock("p", {
    kind: "SETTING", key: "GREENHOUSE", label: "Desert Greenhouse",
    text: "A dry rectangular desert greenhouse with a north-wall bench and a central aisle.",
    zones: ["Central Stone Aisle"], fixtures: ["Long Oak Workbench", "Small Round Terracotta Planter", "Brass Water Dispensing Fixture with one nozzle"],
    source: { method: "text" },
  });
  assert.deepEqual(block.fixtures, ["Long Oak Workbench", "Small Round Terracotta Planter", "Brass Water Dispensing Fixture with one nozzle"]);
  const prop = makeLockedBlock("p", { kind: "PROP", key: "WATER_CAPSULE", label: "Water Capsule", text: "A clear glass capsule.", critical: true });
  assert.equal(prop.critical, true);
  const variant = makeLockedBlock("p", { kind: "SETTING", key: "GREENHOUSE_BENCH_VIEW", label: "Bench View", text: "Same room.",
    variantOf: block.id, optional: true });
  assert.equal(variant.optional, true);
  assert.equal(variant.variantOf, block.id);

  const snap = {
    production: { id: "p" }, assets: {},
    lockedBlocks: { [block.id]: { ...block, source: { ...block.source, assetIds: ["asset-room"] } }, [prop.id]: prop, [variant.id]: variant },
  } as any;
  const plan = referencePlan(snap, { cast: [] } as any, { design: repairDesign(), verifyFiles: false });
  const setting = plan.find((job) => job.key === "GREENHOUSE");
  assert.ok(setting);
  assert.match(setting!.prompt, /Fixed fixtures:/);
  assert.match(setting!.prompt, /Long Oak Workbench/);
  assert.match(setting!.prompt, /Brass Water Dispensing Fixture/);
  assert.match(setting!.prompt, /one nozzle/i);
});

test("a long canonical description cannot truncate mandatory fixtures", () => {
  const long = "A weathered desert greenhouse with layered terracotta brickwork and a curved glass roof. ".repeat(40);
  const block = makeLockedBlock("p", {
    kind: "SETTING", key: "GREENHOUSE", label: "Desert Greenhouse", text: long,
    zones: ["Central Stone Aisle"],
    fixtures: ["Long Oak Workbench", "Small Round Terracotta Planter", "Brass Water Dispensing Fixture with one nozzle"],
    source: { method: "text" },
  });
  const snap = { production: { id: "p" }, assets: {}, lockedBlocks: { [block.id]: block } } as any;
  const plan = referencePlan(snap, { cast: [] } as any, { design: repairDesign(), verifyFiles: false });
  const prompt = plan.find((job) => job.key === "GREENHOUSE")!.prompt;
  assert.match(prompt, /Fixed fixtures:/);
  assert.match(prompt, /Long Oak Workbench/);
  assert.match(prompt, /Brass Water Dispensing Fixture with one nozzle/);
  assert.ok(prompt.length <= 2400, `prompt should stay bounded, got ${prompt.length}`);
});

test("a non-blocking creative note is allowed; only blocking findings stop the design", () => {
  const note: DesignFinding = { id: "creative-1", severity: "info", category: "style", requirement: "creative latitude", evidence: "commission leaves camera details open", finding: "The designer chose a slightly warmer palette." };
  const parsed = parseDesignQa(JSON.stringify({ verdict: "pass", findings: [note] }));
  assert.equal(parsed.verdict, "pass");
  assert.deepEqual(blockingDesignFindings(parsed.findings), []);
  const blocked = parseDesignQa(JSON.stringify({ verdict: "block", findings: [{ ...note, id: "block-1", severity: "blocking" }] }));
  assert.equal(blockingDesignFindings(blocked.findings).length, 1);
});

test("structured feature fields are merged into the canonical description", async () => {
  const { parseProductionDesign } = await import("../server/studio-design.ts");
  const parsed = parseProductionDesign(JSON.stringify({
    style: "Premium photorealistic practical miniature cinematography with warm desert sunlight and tactile materials.",
    entities: [
      { key: "VELA_6", label: "VELA-6", kind: "robot", description: "Palm-sized non-humanoid robot with a brushed-copper shell and one cyan eye.",
        features: ["one narrow white stripe on the shell", "two arms each ending in three-fingered hands"] },
    ],
    settings: [{ key: "GREENHOUSE", label: "Desert Greenhouse", description: "A dry rectangular greenhouse.", features: ["a long oak workbench on the north wall"] }],
    props: [{ key: "WATER_CAPSULE", label: "Water Capsule", description: "A short transparent glass cylinder.",
      features: ["one cobalt-blue screw cap", "one silver ring at its base"], critical: true }],
    constraints: ["no spoken dialogue", "no narration", "no text overlays", "no logos"], dialogueFree: true,
  }), brief, "The Last Drop");
  assert.match(parsed.entities[0].description, /white stripe/);
  assert.match(parsed.entities[0].description, /three-fingered/);
  assert.match(parsed.settings[0].description, /north wall/);
  assert.match(parsed.props[0].description, /silver ring/);
});

test("a repair regression is detected when a previously correct attribute disappears", async () => {
  const { designRegressionFindings } = await import("../server/studio-design-qa.ts");
  const before = repairDesign();
  const after = repairDesign();
  after.settings[0].description = "A dry rectangular desert greenhouse.";
  after.props = after.props.filter((prop) => prop.key !== "SEEDLING");
  const variant = after.settings.find((setting) => setting.key === "GREENHOUSE_BENCH_VIEW")!;
  variant.optional = false;
  const findings = designRegressionFindings(before, after, brief);
  assert.ok(findings.some((row) => row.id === "regression-setting-GREENHOUSE"), "spatial attribute loss is detected");
  assert.ok(findings.some((row) => /removed prop SEEDLING/.test(row.finding)));
  assert.ok(findings.some((row) => /optional/i.test(row.finding)));
});

test("an extra prop record for an explicitly described planter is not a deterministic blocking finding", () => {
  const next = repairDesign();
  next.props.push({ key: "PLANTER_UNIT", label: "Wilting Seedling Planter", description: "A small round terracotta planter with a wilted seedling.", critical: false });
  const findings = deterministicDesignFindings(brief, next);
  assert.ok(!findings.some((row) => /PLANTER_UNIT/.test(row.finding)));
});

test("fixture enrichment and rephrasing are not regressions, but removal, reversal and count changes are", async () => {
  const { designRegressionFindings } = await import("../server/studio-design-qa.ts");
  const settings = (fixtures: string[], zones: string[] = []) => ({
    ...repairDesign(), settings: [{ ...repairDesign().settings[0], fixtures, zones }, repairDesign().settings[1]],
  });
  // Enrichment: adding the nozzle and keeping the right end is not removal.
  assert.deepEqual(designRegressionFindings(
    settings(["Brass Water Dispensing Fixture (at Right End)"]),
    settings(["Brass Water Dispensing Fixture with One Nozzle (at Right End)"]), brief), []);
  // Equivalent rephrasing of a shorter fixture name.
  assert.deepEqual(designRegressionFindings(
    settings(["Brass Fixture"]),
    settings(["Brass Fixture with One Nozzle"]), brief), []);
  // Actual removal.
  assert.ok(designRegressionFindings(settings(["Brass Fixture"]), settings([]), brief)
    .some((row) => row.id.startsWith("regression-fixtures")));
  // Left to right is a spatial contradiction.
  assert.ok(designRegressionFindings(settings(["Brass Fixture (at Left End)"]), settings(["Brass Fixture (at Right End)"]), brief)
    .some((row) => /position/i.test(row.id)));
  // One nozzle to two is an attribute contradiction.
  assert.ok(designRegressionFindings(settings(["Brass Fixture with One Nozzle"]), settings(["Brass Fixture with Two Nozzles"]), brief)
    .some((row) => /attribute/i.test(row.id)));
  // A dropped zone position is a regression; a rephrased equivalent zone is not.
  assert.deepEqual(designRegressionFindings(settings([], ["Left Bench End"]), settings([], ["Left End Planter Area"]), brief), []);
  assert.ok(designRegressionFindings(settings([], ["Left Bench End"]), settings([], ["Right Bench End"]), brief)
    .some((row) => /zone/i.test(row.id)));
});

test("IT#006 reviewer findings are adjudicated: reasoning dumps and satisfied claims cannot block", async () => {
  const { adjudicateDesignFindings } = await import("../server/studio-design-qa.ts");
  const it006 = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "it006-design-qa.json"), "utf8")) as { brief: string; designQa: any };
  const design = it006.designQa.finalDesign as StudioDesign;
  const step = it006.designQa.history.at(-1);
  const findings = step.findings.filter((row: DesignFinding) => row.severity === "blocking");
  const adjudicated = await adjudicateDesignFindings({ design, brief: it006.brief, findings });
  assert.equal(adjudicated.filter((row) => row.severity === "blocking").length, 0,
    JSON.stringify(adjudicated.filter((row) => row.severity === "blocking")));
  assert.ok(adjudicated.some((row) => row.id === "vela-arms-count" && row.adjudication === "advisory"));
  assert.ok(adjudicated.some((row) => row.id === "vela-wheel-count" && row.adjudication === "advisory"));
});

test("adjudication keeps a genuine omission blocking and rejects a satisfied claim", async () => {
  const { adjudicateDesignFindings } = await import("../server/studio-design-qa.ts");
  const it006 = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "it006-design-qa.json"), "utf8")) as { brief: string; designQa: any };
  const design = JSON.parse(JSON.stringify(it006.designQa.finalDesign)) as StudioDesign;
  const capsule = design.props.find((prop) => prop.key === "WATER_CAPSULE")!;
  capsule.description = "A transparent short glass cylinder with a cobalt-blue cap.";
  const omission: DesignFinding = { id: "cap-ring", severity: "blocking", category: "prop",
    requirement: "the capsule has a silver ring at its base", evidence: "one silver ring at its base", field: "props[WATER_CAPSULE].description",
    finding: "The capsule description omits the silver ring.", repair: "Restore the silver ring." };
  const satisfied: DesignFinding = { id: "wheel-claim", severity: "blocking", category: "entity",
    requirement: "three small black rubber wheels", evidence: "three small black rubber wheels", field: "entities[VELA_6].description",
    finding: "The three wheels are present but I am concerned about the wording.", repair: "None." };
  const adjudicated = await adjudicateDesignFindings({ design, brief: it006.brief, findings: [omission, satisfied] });
  assert.equal(adjudicated.find((row) => row.id === "cap-ring")?.severity, "blocking");
  assert.notEqual(adjudicated.find((row) => row.id === "wheel-claim")?.severity, "blocking");
});

test("structured findings are patched without rewriting unrelated design fields", async () => {
  const { deterministicDesignPatches, applyDesignPatches } = await import("../server/studio-design-qa.ts");
  const design = repairDesign();
  design.settings.find((setting) => setting.key === "GREENHOUSE_BENCH_VIEW")!.optional = false;
  design.settings.find((setting) => setting.key === "GREENHOUSE_BENCH_VIEW")!.variantOf = undefined;
  const before = JSON.stringify(design.settings[0]);
  const findings: DesignFinding[] = [
    { id: "variant-parent-GREENHOUSE_BENCH_VIEW", severity: "blocking", category: "variant", requirement: "GREENHOUSE_BENCH_VIEW derives from GREENHOUSE", evidence: "variantOf GREENHOUSE", finding: "variantOf missing" },
    { id: "variant-optional-GREENHOUSE_BENCH_VIEW", severity: "blocking", category: "variant", requirement: "the view is optional", evidence: "optional variant", finding: "optional missing" },
  ];
  const patched = deterministicDesignPatches(design, findings);
  assert.equal(patched.covered.size, 2);
  const variant = patched.design.settings.find((setting) => setting.key === "GREENHOUSE_BENCH_VIEW")!;
  assert.equal(variant.variantOf, "GREENHOUSE");
  assert.equal(variant.optional, true);
  assert.equal(JSON.stringify(patched.design.settings[0]), before, "unrelated fields are byte-for-byte unchanged");
  const applied = applyDesignPatches(patched.design, [{ path: "settings[GREENHOUSE].fixtures", value: ["Oak Workbench"] }]);
  assert.deepEqual(applied.settings[0].fixtures, ["Oak Workbench"]);
  assert.equal(applied.settings[1].optional, true);
});
