import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { applyInputs, resolveValues } from "../server/runner.ts";
import { directorRequestDefaults } from "../server/director-request.ts";
import { loadRegistry, type App } from "../server/registry.ts";
import {
  PI_H3_ADAPTERS, PI_H3_LEGACY_ADAPTERS, PI_H3_PROFILES, PI_H3_VERSION,
  migratePiH3AdapterNames, migratePiH3AdapterNamesInPlace, piH3AdapterForSteps, piH3GraphAudit, piH3PipelineMetadata,
} from "../web/js/pi-h3.js";

const { apps } = loadRegistry(process.cwd());
const byId = (id: string) => apps.find((app) => app.id === id)!;
const PIFLOW = ["h3-piflow-director", "h3-piflow-flf2v", "h3-piflow-i2v", "h3-piflow-r2v", "h3-piflow-t2v"];
const OLD = Object.keys(PI_H3_LEGACY_ADAPTERS);

function graphFor(app: App, settings: Record<string, unknown>) {
  const files = Object.fromEntries(app.inputs.filter((field) =>
    ["image", "video", "audio"].includes(field.type) && field.required !== false).map((field) =>
    [field.id, { bytes: new Uint8Array([1]), name: "fixture.jpg" }]));
  const draft = { prompt: "A paper boat floats.", global_prompt: "A paper boat floats.", prompt_enhancer: false };
  const values = resolveValues(app, { ...draft, ...files, ...settings }, { draftPrompt: true });
  const graph = structuredClone(app.graph!);
  applyInputs(app, values, { json: graph, setInput: (id, field, value) => { graph[id].inputs[field] = value; } }, () => "fixture");
  return graph;
}

test("pi-H3 1.5 is the only adapter release in every pi-H3 manifest and workflow", () => {
  assert.equal(PI_H3_VERSION, "1.5");
  for (const id of PIFLOW) {
    const app = byId(id);
    assert.match(app.name, /^(?:\[Parked\] )?pi-H3 1\.5/, `${id}: display name`);
    for (const name of Object.values(PI_H3_ADAPTERS))
      assert.ok(app.models.some((model) => model.file.endsWith(name)), `${id}: manifest must declare ${name}`);
    for (const old of OLD)
      assert.ok(!app.models.some((model) => model.file.endsWith(old)), `${id}: manifest still declares ${old}`);
    const serialized = JSON.stringify(app.graph);
    assert.ok(serialized.includes(PI_H3_ADAPTERS[2]), `${id}: 2-step graph adapter`);
    assert.ok(serialized.includes(PI_H3_ADAPTERS[4]), `${id}: 4-step graph adapter`);
    for (const old of OLD) assert.ok(!serialized.includes(old), `${id}: graph still names ${old}`);
    const audit = piH3GraphAudit(app.graph);
    assert.deepEqual(audit.issues, [], `${id}: ${audit.issues.join("; ")}`);
    assert.equal(audit.version, "1.5");
  }
  const pack = JSON.parse(readFileSync("packs/video-h3-piflow.json", "utf8"));
  for (const name of Object.values(PI_H3_ADAPTERS))
    assert.ok(pack.models.some((model: { file: string }) => model.file.endsWith(name)), `pack must declare ${name}`);
  for (const old of OLD)
    assert.ok(!pack.models.some((model: { file: string }) => model.file.endsWith(old)), `pack still declares ${old}`);
});

test("Build & Test compiles the 1.5 2-step adapter and Production the 1.5 4-step adapter", () => {
  for (const id of ["h3-piflow-director", "h3-piflow-flf2v", "h3-piflow-i2v", "h3-piflow-t2v"]) {
    const app = byId(id);
    const size = id.endsWith("-director") ? "41" : "30";
    const build = graphFor(app, directorRequestDefaults(app, { render_profile: "build" }));
    assert.equal(build[size].inputs.megapixels, PI_H3_PROFILES.build.megapixels, `${id}: build MP`);
    assert.equal(build["39:36"].inputs.value, PI_H3_PROFILES.build.steps, `${id}: build steps`);
    assert.equal(build["39:2"].inputs.adapter_name, PI_H3_PROFILES.build.adapter, `${id}: build adapter`);
    assert.equal(build["39:34"].inputs.adapter_name, PI_H3_PROFILES.production.adapter, `${id}: 4-step adapter`);
    assert.deepEqual(piH3GraphAudit(build).issues, []);
    const buildMeta = directorRequestDefaults(app, { render_profile: "build" });
    assert.equal(piH3PipelineMetadata(app, buildMeta)?.selected_adapter, PI_H3_ADAPTERS[2]);

    const production = graphFor(app, directorRequestDefaults(app, { render_profile: "production" }));
    assert.equal(production[size].inputs.megapixels, PI_H3_PROFILES.production.megapixels, `${id}: production MP`);
    assert.equal(production["39:36"].inputs.value, PI_H3_PROFILES.production.steps, `${id}: production steps`);
    assert.equal(production["39:34"].inputs.adapter_name, PI_H3_PROFILES.production.adapter, `${id}: production adapter`);
    assert.deepEqual(piH3GraphAudit(production).issues, []);
    const productionMeta = directorRequestDefaults(app, { render_profile: "production" });
    assert.equal(piH3PipelineMetadata(app, productionMeta)?.selected_adapter, PI_H3_ADAPTERS[4]);
  }
});

test("the Director's 6-step mode keeps the 1.5 4-step adapter and the official sampler contract", () => {
  const app = byId("h3-piflow-director");
  const six = graphFor(app, directorRequestDefaults(app, { render_profile: "production", production_steps: 6 }));
  assert.equal(six["39:36"].inputs.value, 6);
  assert.equal(six["39:34"].inputs.adapter_name, PI_H3_ADAPTERS[4]);
  const audit = piH3GraphAudit(six);
  assert.deepEqual(audit.issues, []);
  assert.equal(audit.scheduler?.inputs.final_step_size_scale, 0.6);
  assert.equal(audit.scheduler?.inputs.min_raw_t, 0);
  assert.equal(six[String((audit.scheduler?.inputs.max_raw_t as unknown[] | undefined)?.[0])].inputs.expression, "0.96 if a > 2 else 0.93");
  assert.equal(audit.shifts?.inputs.shift_video, 12);
  assert.equal(audit.shifts?.inputs.shift_audio, 3);
  assert.equal(piH3AdapterForSteps(6), PI_H3_ADAPTERS[4]);
});

test("a legacy pi-H3 1.0 adapter name is migrated at execution, never in historical records", () => {
  const legacy = {
    adapter: "pi_h3_2step_dwd_adapter_int8_convrot.safetensors",
    nested: { four: "loras/pi_h3_4step_dwd_adapter_int8_convrot.safetensors" },
    list: ["pi_h3_2step_dwd_adapter_int8_convrot.safetensors"],
    prompt: "A paper boat floats.",
  };
  const migrated = migratePiH3AdapterNames(structuredClone(legacy));
  const text = JSON.stringify(migrated);
  for (const old of OLD) assert.ok(!text.includes(old), `still names ${old}`);
  assert.ok(text.includes(PI_H3_ADAPTERS[2]));
  assert.ok(text.includes(PI_H3_ADAPTERS[4]));
  assert.equal(migrated.prompt, legacy.prompt, "unrelated text is untouched");
  // The migration helper is pure; the source object is never mutated.
  assert.equal(legacy.adapter, "pi_h3_2step_dwd_adapter_int8_convrot.safetensors");
  // The graph path is in place and runs after preset values are applied.
  const graph = { "39:2": { inputs: { adapter_name: "pi_h3_2step_dwd_adapter_int8_convrot.safetensors" } } };
  migratePiH3AdapterNamesInPlace(graph);
  assert.equal(graph["39:2"].inputs.adapter_name, PI_H3_ADAPTERS[2]);
});

test("the installed pi-H3 1.5 adapters are discoverable when the ComfyUI directory is exposed", (t) => {
  const root = process.env.RIVERFIELD_MANAGED_COMFY_DIR || process.env.COMFYUI_DIR || process.env.COMFYUI_ROOT;
  if (!root) { t.skip("set RIVERFIELD_MANAGED_COMFY_DIR to audit the installed ComfyUI adapters"); return; }
  const loras = join(root, "models", "loras");
  for (const name of Object.values(PI_H3_ADAPTERS)) {
    const file = join(loras, name);
    assert.ok(existsSync(file), `missing ${file}`);
    assert.ok(statSync(file).size > 1_000_000_000, `${name} is not the full adapter`);
  }
  // The old 1.0 files may stay on disk for historical runs; they are not selected any more.
});
