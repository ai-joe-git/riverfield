import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h3EncoderOptions } from "../server/h3-text-encoder.ts";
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

test("installed Plato Vision keys are paired with the right donors across H3 variants", () => {
  const directory = mkdtempSync(join(tmpdir(), "riverfield-plato-"));
  try {
    mkdirSync(join(directory,"text_encoders"));
    mkdirSync(join(directory,"clip_projections"));
    const qwen = "qwen3.5_9b_uncensored_w4a8.safetensors";
    const gemma = "gemma4_e2b_it_int8_convrot.safetensors";
    const missingKey = "qwen3.5_2b_bf16.safetensors";
    const wrongGemma = "gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors";
    for (const filename of [qwen,gemma,missingKey,wrongGemma]) writeFileSync(join(directory,"text_encoders",filename),"");
    const vision = (family: string) => `minimax_h3_32b_pk_lora_vision_${family}.safetensors`;
    for (const family of ["qwen3.5_9b","gemma4_e2b","gemma4_12b"]) writeFileSync(join(directory,"clip_projections",vision(family)),"");
    for (const registered of apps.filter(app => app.graph?.h3_platos_key)) {
      const app = structuredClone(registered);
      h3EncoderOptions(app,directory);
      const options = app.inputs.find(field => field.id === "clip_name")!.options!.map(option => option.value);
      assert.ok(options.includes(qwen) && options.includes(gemma),app.id);
      assert.ok(!options.includes(missingKey) && !options.includes(wrongGemma),app.id);
      for (const [donor, family] of [[qwen,"qwen3.5_9b"],[gemma,"gemma4_e2b"]]) {
        const graph = compile(app,donor);
        assert.equal(graph.h3_platos_key.inputs.key_file,vision(family),app.id);
        const connection = graph.h3_platos_key.inputs.clip as [string, number];
        assert.equal(graph[connection[0]].inputs.type,"minimax");
      }
    }
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});
