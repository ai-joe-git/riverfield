// Build the h3-piflow-director FL2VA graph (pi-H3 2/4-step + DWD) for one segment.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadRegistry } from "/home/zardoz/freefield/server/registry.ts";
import { applyInputs, resolveValues } from "/home/zardoz/freefield/server/runner.ts";

process.chdir("/home/zardoz/freefield");
const args = process.argv.slice(2);
const arg = (name: string, fallback?: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const out = resolve(arg("out", "piflow-director.json"));
const frames = Number(arg("frames", "362"));
const mp = Number(arg("mp", "0.4"));
const steps = Number(arg("steps", "2"));
const seed = Number(arg("seed", "42"));
const duration = Number(arg("duration", "15.08"));
const promptFile = arg("prompt-file");
const prompt = (promptFile ? readFileSync(promptFile, "utf8").trim() : arg("prompt", "A quiet hotel lobby at night, cinematic."))!;
const app = loadRegistry(process.cwd()).apps.find(a => a.id === "h3-piflow-director")!;
const spec = { windows: [{ start: 0, end: frames, prompt, images: [], audios: [] }], videos: [], audios: [] };
const values: Record<string, unknown> = {
  flex_mode: "fl2va", segment_windows: JSON.stringify(spec), global_prompt: prompt,
  duration, segment_count: 1, prompt_enhancer: false, steps, seed,
  aspect: "16:9 (Widescreen)", megapixels: mp, render_profile: mp > 0.1 ? "production" : "build",
  ...(mp > 0.1 ? { production_megapixels: mp, production_upscale: "" } : {}),
  unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
  clip_name: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
  vae_name: "minimax_h3_lynnreal_light_vae_int8_convrot.safetensors",
  sla_enabled: true, h3_cache: false,
};
const resolved = resolveValues(app, values);
const graph = structuredClone(app.graph) as Record<string, any>;
applyInputs(app, resolved, { json: graph, setInput(node, field, value) { graph[node].inputs[field] = value; } }, file => file.name);
writeFileSync(out, JSON.stringify({ graph, values: resolved }, null, 2));
console.log(JSON.stringify({ out, nodes: Object.keys(graph).length, frames, mp, steps, seed, unet: graph["1"].inputs.unet_name, steps_node: graph["39:36"].inputs, vae: graph["3"].inputs }, null, 2));
