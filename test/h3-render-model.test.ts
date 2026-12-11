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

test("all 32 generic MiniMax video DiT workflows default to the compatible INT8 ConvRot model", () => {
  const affected = apps.flatMap(app => Object.values(app.graph ?? {})
    .filter(node => node.class_type === "UNETLoader" &&
      [convrot("fl2va"),convrot("ref2va")].includes(String(node.inputs.unet_name))).map(node => ({app,node})));
  assert.equal(affected.length,32);
  for (const {app,node} of affected) {
    assert.ok(app.models.some(m => m.file.endsWith(String(node.inputs.unet_name)) && !m.optional), app.id);
    const mode = String(node.inputs.unet_name).includes("fl2va") ? "fl2va" : "ref2va";
    const selector = app.inputs.find(input => input.id === "checkpoint_family" || input.id === "unet_name");
    if (!selector) {
      // The DWD UltraFrame apps pin the verified Ref2VA INT8 checkpoint in the graph itself;
      // there is no checkpoint selector to assert, but the PLATO key must still be present.
      assert.ok(Object.values(app.graph ?? {}).some((node) => node.class_type === "PlatosKeyPatchCLIP"), app.id);
      continue;
    }
    assert.equal(selector.default, selector.id === "checkpoint_family" ? "int8" : convrot(mode), app.id);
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

test("Director render profiles use the matched DiT, CLIP projection and video VAE", () => {
  for (const id of ["h3-studio-director-flash","pika-studio-director","h3-piflow-director","studio-director"]) {
    const app=byId(id);
    for (const profile of ["build","production"]) {
      const modes = ["fl2va","ref2va"];
      for (const mode of modes) {
        const selection = id === "studio-director" ? {unet_name:convrot(mode)} : {flex_mode:mode};
        const graph=graphFor(app,directorRequestDefaults(app,{...selection,render_profile:profile,prompt_enhancer:false}));
        const flash = id === "h3-studio-director-flash";
        // The verified pi-H3 workflow runs Ref2VA conditioning through the FL2VA INT8 ConvRot
        // DiT; the REF2VA checkpoint remains an explicit option but is not the default.
        const expected = id === "h3-piflow-director" ? convrot("fl2va") : convrot(mode);
        assert.equal(graph["1"].inputs.unet_name, flash ? `minimax_h3_${mode}_hyperflow_flash_int8_convrot.safetensors` : expected, `${id} ${profile}`);
        assert.equal(graph["1"].class_type, flash ? "HyperFlowINT8Loader" : "UNETLoader", id);
        assert.deepEqual(graph["30"].inputs.clip,["h3_platos_key",0],id);
        assert.equal(graph["3"].inputs.vae_name,lynnreal,id);
      }
    }
  }
});

test("Flash Director fixes its mode-specific HyperFlow checkpoint and the 4/6/8-step schedule", () => {
  const director = byId("h3-studio-director-flash");
  assert.ok(!director.inputs.some(input => ["unet_name", "checkpoint_family"].includes(input.id)));
  for (const mode of ["fl2va", "ref2va"]) for (const steps of [4, 6, 8]) {
    const graph = graphFor(director, {flex_mode:mode, checkpoint_family:"w6a8", unet_name:w6a8(mode), steps, render_profile:"production"});
    assert.equal(graph["1"].class_type, "HyperFlowINT8Loader");
    assert.equal(graph["1"].inputs.unet_name, `minimax_h3_${mode}_hyperflow_flash_int8_convrot.safetensors`);
    assert.equal(graph["50"].class_type, "HyperFlowSigmas");
    assert.equal(graph["50"].inputs.steps, steps);
    assert.ok(!Object.values(graph).some(node => /LoraLoader|SigmaShift|BetaSamplingScheduler/.test(node.class_type)));
  }
  const clip = byId("h3-video-flash");
  const clipGraph = graphFor(clip, {unet_name:"minimax_h3_fl2va_hyperflow_flash_int8_convrot.safetensors"});
  assert.equal(clipGraph["6"].class_type, "HyperFlowSigmas");
  assert.equal(clipGraph.h3_w6_shift, undefined);
  const pika=graphFor(byId("pika-studio-director"),{flex_mode:"ref2va",checkpoint_family:"w6a8"});
  assert.equal(pika["1"].inputs.unet_name,w6a8("ref2va"));
  assert.equal(pika["40"].inputs.lora_name,"pika_h3_flex_ref2va_v1_bf16.safetensors");
});

test("pi-H3 profiles default to the 0.4 MP / 2 step pipeline and 0.97 MP / 4 steps in Production", () => {
  for (const id of ["h3-piflow-director", "h3-piflow-flf2v", "h3-piflow-i2v", "h3-piflow-t2v"]) {
    const app = byId(id);
    const size = id.endsWith("-director") ? "41" : "30";
    const defaults = graphFor(app, directorRequestDefaults(app, {}));
    assert.equal(defaults[size].inputs.megapixels, .4);
    assert.equal(defaults["39:36"].inputs.value, 2);
    assert.equal(defaults.vsr_unet, undefined);
    const production = graphFor(app, directorRequestDefaults(app, {render_profile:"production"}));
    assert.equal(production[size].inputs.megapixels, .97);
    assert.equal(production["39:36"].inputs.value, 4);
    assert.equal(production.vsr_unet, undefined);
    const custom = graphFor(app, directorRequestDefaults(app, {render_profile:"production", production_megapixels:1.12, steps:2, production_upscale:"x2"}));
    assert.equal(custom[size].inputs.megapixels, 1.12);
    assert.equal(custom["39:36"].inputs.value, 2);
    assert.ok(custom.vsr_unet, id);
    const build = graphFor(app, {render_profile:"build", build_megapixels:.25, build_steps:4});
    assert.equal(build[size].inputs.megapixels, .25);
    // The default pipeline writes its own prompts: no inline enhancer.
    if (app.inputs.some(i => i.id === "prompt_enhancer")) {
      // The GUI keeps the built-in writer on; only the MCP path writes the prompts itself.
      assert.equal(app.inputs.find(i => i.id === "prompt_enhancer")!.default, true);
      assert.equal(directorRequestDefaults(app, {}).prompt_enhancer, false);
      assert.equal(graphFor(app, directorRequestDefaults(app, {})).enh_gen, undefined);
    }
    assert.equal(build["39:36"].inputs.value, 4);
    // A saved Director project also persists the graph's generic `steps` (2). The profile
    // select must win, or Production silently renders two steps whatever the UI shows.
    const savedProduction = graphFor(app, directorRequestDefaults(app, {render_profile:"production", production_steps:4, steps:2}));
    assert.equal(savedProduction["39:36"].inputs.value, 4);
    const savedBuild = graphFor(app, directorRequestDefaults(app, {render_profile:"build", build_steps:4, steps:2}));
    assert.equal(savedBuild["39:36"].inputs.value, 4);
    // ... and the profile field still wins when it is the smaller number.
    assert.equal(graphFor(app, directorRequestDefaults(app, {render_profile:"production", production_steps:2, steps:4}))["39:36"].inputs.value, 2);
  }
});


test("pi-H3 uses the verified FL2VA checkpoint and attention settings", () => {
  const app = byId("h3-piflow-director");
  assert.equal(app.inputs.find(i => i.id === "unet_name")?.default, convrot("fl2va"));
  assert.equal(app.graph!["1"].inputs.unet_name, convrot("fl2va"));
  assert.equal(app.inputs.find(i => i.id === "dense_steps")?.default, "22,24,31-36,38-42,49");
  assert.equal(app.graph!["42"].inputs.dense_steps, "22,24,31-36,38-42,49");
  assert.equal(app.graph!["42"].inputs.sparsity_ratio, 0.7);
});
