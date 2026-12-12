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
