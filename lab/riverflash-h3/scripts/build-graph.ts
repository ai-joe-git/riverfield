// Build an exact Riverfield H3 graph for the isolated ComfyUI lab.
// Usage:
//   node --experimental-strip-types scripts/build-graph.ts --out graph.json \
//     --mode fl2va|ref2va --frames 175 --mp 0.1 --steps 8 --seed 42 \
//     [--ref /absolute/image.png] [--clip qwen...|p-h3...] [--sla on|off]
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { loadRegistry } from "/home/zardoz/freefield/server/registry.ts";
import { applyInputs, resolveValues, type FileValue } from "/home/zardoz/freefield/server/runner.ts";
import { wireH3TextEncoder } from "/home/zardoz/freefield/server/h3-text-encoder.ts";
import { wireHyperFlowAlternative } from "/home/zardoz/freefield/server/h3-render-model.ts";

process.chdir("/home/zardoz/freefield");
const args = process.argv.slice(2);
const arg = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const out = resolve(arg("out", "graph.json"));
const mode = arg("mode", "fl2va") as "fl2va" | "ref2va";
const frames = Number(arg("frames", "175"));
const mp = Number(arg("mp", "0.1"));
const steps = Number(arg("steps", "8"));
const seed = Number(arg("seed", "42"));
const clip = arg("clip", "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors")!;
const checkpoint = arg("checkpoint", "int8")!;
const profile = arg("profile", mp > 0.1 ? "production" : "build")!;
const key = arg("key");
const unet = arg("unet");
const sla = arg("sla", "on") === "on";
const refs: string[] = [];
for (let i = 0; i < args.length; i++) if (args[i] === "--ref" && args[i + 1]) refs.push(args[i + 1]);
const promptFile = arg("prompt-file");
const prompt = (promptFile ? readFileSync(promptFile, "utf8").trim() : arg("prompt", "A quiet hotel lobby at night. A woman in a maroon dress walks toward reception. Soft ambient room tone."))!;

const app = loadRegistry(process.cwd()).apps.find(a => a.id === "h3-studio-director-flash")!;
const values: Record<string, unknown> = {
  flex_mode: mode,
  render_profile: profile,
  megapixels: mp,
  ...(profile === "production" ? { production_megapixels: mp, production_upscale: "" } : {}),
  steps,
  seed,
  ...(app.inputs.find(i => i.id === "clip_name")?.options?.some(o => String(o.value) === clip) ? { clip_name: clip } : {}),
  checkpoint_family: checkpoint,
  prompt_enhancer: false,
  sla,
  global_prompt: prompt,
  segment_windows: JSON.stringify({
    windows: [{ start: 0, end: frames, prompt, images: mode === "ref2va" ? refs.map((_, i) => i) : [], audios: [] }],
    videos: [], audios: [],
  }),
};
const refFiles: FileValue[] = refs.map(path => ({ bytes: new Uint8Array(readFileSync(path)), name: basename(path), type: "image/png" }));
if (mode === "ref2va") {
  if (!refFiles.length) throw new Error("--ref is required for ref2va");
  refFiles.forEach((file, i) => { values[`image${i + 1}`] = file; });
}
const resolved = resolveValues(app, values);
const graph = structuredClone(app.graph) as Record<string, any>;
applyInputs(app, resolved, {
  json: graph,
  setInput(node, field, value) { graph[node].inputs[field] = value; },
}, file => file.name);
if (!app.inputs.find(i => i.id === "clip_name")?.options?.some(o => String(o.value) === clip)) graph["2"].inputs.clip_name = clip;
if (unet) graph["1"] = { class_type: "UNETLoader", inputs: { unet_name: unet, weight_dtype: "default" } };
if (key) {
  if (!graph.h3_platos_key) throw new Error("--key requires the Platos key node");
  graph.h3_platos_key.inputs.key_file = key;
} else {
  wireH3TextEncoder(graph as any);
}
wireHyperFlowAlternative(graph as any);
if (graph["1"]?.class_type !== "HyperFlowINT8Loader") {
  graph["50"] = { class_type: "BetaSamplingScheduler", inputs: { steps, model: ["42", 0], alpha: 0.5, beta: 0.7 } };
}
writeFileSync(out, JSON.stringify({ graph, values: { ...resolved }, refNames: refFiles.map(f => f.name) }, null, 2));
console.log(JSON.stringify({ out, nodes: Object.keys(graph).length, mode, frames, mp, steps, sla, refs: refFiles.map(f => f.name), clip }, null, 2));
