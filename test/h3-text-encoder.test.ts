import assert from "node:assert/strict";
import { test } from "node:test";
import { H3_PLATOS_DONOR, migrateH3Clip } from "../web/js/h3-text-encoder.js";
import { applyInputs, resolveValues } from "../server/runner.ts";
import { loadRegistry, type App } from "../server/registry.ts";

const key = "minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors";
const nativeEncoder = "p-h3-image_text_encoder_int8_convrot.safetensors";
const retired = ["int8_convrot", "nvfp4_awq", "ultra_uncensored_heretic_int8_convrot"]
  .map(variant => `qwen3vl_32b_minimax_h3_${variant}.safetensors`);
const { apps } = loadRegistry(process.cwd());

function compile(app: App, clipName: unknown, clipType?: string) {
  const graph = structuredClone(app.graph!);
  const values = Object.fromEntries(app.inputs.map(input => [input.id, input.default]));
  values.clip_name = clipName;
  if (clipType !== undefined) values.clip_type = clipType;
  applyInputs(app, values, {
    json: graph,
    setInput: (node, field, value) => { graph[node].inputs[field] = value; },
  }, () => "");
  return graph;
}

test("MiniMax 32B render paths use the calibrated patch while native p-H3 remains direct", () => {
  const migrated = apps.filter(app => app.graph?.h3_platos_key?.class_type === "PlatosKeyPatchCLIP");
  assert.equal(migrated.length, 29);
  for (const app of migrated) {
    const field = app.inputs.find(input => input.id === "clip_name")!;
    assert.ok(field.options?.some(option => option.value === H3_PLATOS_DONOR), app.id);
    assert.ok(!field.options?.some(option => retired.includes(String(option.value))), app.id);
    for (const encoder of retired) assert.equal(migrateH3Clip(field, encoder), H3_PLATOS_DONOR);
    const graph = compile(app, H3_PLATOS_DONOR);
    const projection = graph.h3_platos_key;
    const loaderId = field.bind!.find(binding => binding.field === "clip_name")!.node;
    assert.deepEqual(projection.inputs, {
      clip: [loaderId, 0], key_file: key, strength: 1, key_path_override: "",
      apply_to_pooled: false, inject_token0_sink: true,
    }, app.id);
    assert.equal(graph[loaderId].inputs.clip_name, H3_PLATOS_DONOR, app.id);
    assert.equal(graph[loaderId].inputs.type, "minimax", app.id);
    const consumers = Object.keys(graph).filter(id => JSON.stringify(graph[id].inputs.clip) === '["h3_platos_key",0]');
    assert.ok(consumers.length > 0, app.id);
    assert.ok(app.models.some(model => model.dir === "clip_projections" && model.file.endsWith(key)), app.id);
    if (field.options?.some(option => option.value === nativeEncoder)) {
      const native = compile(app, nativeEncoder);
      assert.equal(native.h3_platos_key, undefined, app.id);
      assert.equal(native[loaderId].inputs.clip_name, nativeEncoder, app.id);
      for (const id of consumers) assert.deepEqual(native[id].inputs.clip, [loaderId, 0], app.id);
    }
  }
  const activeMiniMax = apps.flatMap(app => Object.values(app.graph ?? {}))
    .filter(node => node.class_type === "CLIPLoader" && node.inputs.type === "minimax");
  assert.ok(activeMiniMax.every(node => !retired.includes(String(node.inputs.clip_name))));
});

test("existing H3 requests carrying a retired CLIP filename still resolve", () => {
  const video = apps.find(app => app.id === "h3-video")!;
  for (const clip of retired) {
    const resolved = resolveValues(video, { prompt: "A paper boat crosses a pond.", clip_name: clip });
    assert.equal(resolved.clip_name, H3_PLATOS_DONOR);
  }
  const pi = apps.find(app => app.id === "h3-piflow-director")!;
  assert.equal(pi.inputs.find(input => input.id === "clip_name")?.default, H3_PLATOS_DONOR);
  assert.equal(compile(pi, H3_PLATOS_DONOR, "sd3")[2].inputs.type, "minimax");
  assert.equal(migrateH3Clip({ id: "enhancer_model", options: [{value: H3_PLATOS_DONOR}] }, retired[0]), retired[0]);
});
