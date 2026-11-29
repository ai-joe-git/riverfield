import assert from "node:assert/strict";
import { test } from "node:test";
import { applyInputs, resolveValues } from "../server/runner.ts";
import { directorRequestDefaults } from "../server/director-request.ts";
import { loadRegistry, type App } from "../server/registry.ts";
import { H3_PLATOS_DONOR } from "../web/js/h3-text-encoder.js";

const { apps } = loadRegistry(process.cwd());
const byId = (id: string) => apps.find(app => app.id === id)!;
const convrot = (mode: string) => `minimax_h3_${mode}_pruned_int8_convrot.safetensors`;
const w6a8 = (mode: string) => `minimax_h3_${mode}_pruned_w6a8.safetensors`;
const lynnreal = "minimax_h3_lynnreal_light_vae_int8_convrot.safetensors";

function graphFor(app: App, settings: Record<string, unknown>) {
  const files = Object.fromEntries(app.inputs.filter(field =>
    ["image","video","audio"].includes(field.type) && field.required !== false).map(field =>
    [field.id, {bytes: new Uint8Array([1]), name: "fixture.jpg"}]));
  const draft = { prompt: "A paper boat floats.", global_prompt: "A paper boat floats.", prompt_enhancer: false };
  const values = resolveValues(app, { ...draft, ...files, ...settings }, { draftPrompt: true });
  const graph = structuredClone(app.graph!);
  applyInputs(app, values, {json:graph, setInput:(id,field,value) => {graph[id].inputs[field] = value;}}, () => "fixture");
  return graph;
}

test("all 26 MiniMax video DiT workflows default to the compatible INT8 ConvRot model", () => {
  const affected = apps.flatMap(app => Object.values(app.graph ?? {})
    .filter(node => node.class_type === "UNETLoader" &&
      [convrot("fl2va"),convrot("ref2va")].includes(String(node.inputs.unet_name))).map(node => ({app,node})));
  assert.equal(affected.length,26);
  for (const {app,node} of affected) {
    assert.ok(app.models.some(m => m.file.endsWith(String(node.inputs.unet_name)) && !m.optional), app.id);
    const mode = String(node.inputs.unet_name).includes("fl2va") ? "fl2va" : "ref2va";
    const selector = app.inputs.find(input => input.id === "checkpoint_family" || input.id === "unet_name")!;
    assert.equal(selector.default, selector.id === "checkpoint_family" ? "int8" : convrot(mode), app.id);
    assert.ok(selector.options?.some(option => option.value === (selector.id === "checkpoint_family" ? "w6a8" : w6a8(mode))), app.id);
    const clip = app.inputs.find(field => field.id === "clip_name");
    assert.equal(clip?.default,H3_PLATOS_DONOR,app.id);
    assert.equal(app.graph!.h3_platos_key.class_type,"PlatosKeyPatchCLIP",app.id);
    const vae = app.inputs.find(field => field.id === "vae_name")!;
    if (app.id === "h3-image-edit") {
      assert.equal(vae.default,"p-h3-image_vae_int8_convrot.safetensors");
    } else {
      assert.equal(vae.default,lynnreal,app.id);
      assert.equal(app.graph![vae.bind![0].node].inputs.vae_name,lynnreal,app.id);
    }
  }
});

test("Director render profiles use the same matched INT8 ConvRot, CLIP projection and video VAE", () => {
  for (const id of ["h3-studio-director-flash","pika-studio-director","h3-piflow-director","studio-director"]) {
    const app=byId(id);
    for (const profile of ["build","production"]) {
      const modes = id === "h3-piflow-director" ? ["fl2va"] : ["fl2va","ref2va"];
      for (const mode of modes) {
        const selection = id === "studio-director" ? {unet_name:convrot(mode)} : {flex_mode:mode};
        const graph=graphFor(app,directorRequestDefaults(app,{...selection,render_profile:profile,prompt_enhancer:false}));
        assert.equal(graph["1"].inputs.unet_name,convrot(mode),`${id} ${profile}`);
        assert.equal(graph["1"].class_type,"UNETLoader",id);
        assert.deepEqual(graph["30"].inputs.clip,["h3_platos_key",0],id);
        assert.equal(graph["3"].inputs.vae_name,lynnreal,id);
      }
    }
  }
});

test("Flash loads HyperFlow only when explicitly selected and preserves its native schedule", () => {
  const director=byId("h3-studio-director-flash");
  const native=graphFor(director,{flex_mode:"ref2va",steps:8,render_profile:"build"});
  assert.equal(native["50"].class_type,"BetaSamplingScheduler");
  assert.deepEqual(native.h3_w6_shift.inputs,{model:["1",0],shift_video:12,shift_audio:3});
  for (const mode of ["fl2va","ref2va"]) {
    const graph=graphFor(director,{flex_mode:mode,checkpoint_family:"hyperflow",steps:6,render_profile:"production"});
    assert.equal(graph["1"].class_type,"HyperFlowINT8Loader");
    assert.equal(graph["1"].inputs.unet_name,`minimax_h3_${mode}_hyperflow_flash_int8_convrot.safetensors`);
    assert.equal(graph["50"].class_type,"HyperFlowSigmas");
    assert.equal(graph["50"].inputs.steps,6);
    assert.equal(graph.h3_w6_shift,undefined);
  }
  const clip=byId("h3-video-flash");
  const clipGraph=graphFor(clip,{unet_name:"minimax_h3_fl2va_hyperflow_flash_int8_convrot.safetensors"});
  assert.equal(clipGraph["6"].class_type,"HyperFlowSigmas");
  assert.equal(clipGraph.h3_w6_shift,undefined);
  const w6Flash=graphFor(director,{flex_mode:"fl2va",checkpoint_family:"w6a8"});
  assert.equal(w6Flash["1"].inputs.unet_name,w6a8("fl2va"));
  assert.equal(w6Flash["50"].class_type,"BetaSamplingScheduler");
  const pika=graphFor(byId("pika-studio-director"),{flex_mode:"ref2va",checkpoint_family:"w6a8"});
  assert.equal(pika["1"].inputs.unet_name,w6a8("ref2va"));
  assert.equal(pika["40"].inputs.lora_name,"pika_h3_flex_ref2va_v1_bf16.safetensors");
});
