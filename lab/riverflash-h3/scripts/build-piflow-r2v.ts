// Build the h3-piflow-r2v REF2VA graph (pi-H3 2/4-step + DWD decode) for the lab.
// Usage:
//   node --experimental-strip-types scripts/build-piflow-r2v.ts --out graph.json \
//     --ref /abs/ref.png --mp 1.0 --steps 2 --seed 42 [--clip ...] [--key ...]
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { loadRegistry } from "/home/zardoz/freefield/server/registry.ts";
import { applyInputs, resolveValues, type FileValue } from "/home/zardoz/freefield/server/runner.ts";
import { wireHyperFlowAlternative } from "/home/zardoz/freefield/server/h3-render-model.ts";
import { wireH3TextEncoder } from "/home/zardoz/freefield/server/h3-text-encoder.ts";

process.chdir("/home/zardoz/freefield");
const args = process.argv.slice(2);
const arg = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const out = resolve(arg("out", "piflow-r2v.json"));
const mp = Number(arg("mp", "1.0"));
const steps = Number(arg("steps", "2"));
const seed = Number(arg("seed", "42"));
const duration = Number(arg("duration", "5"));
const refs: string[] = [];
for (let i = 0; i < args.length; i++) if (args[i] === "--ref" && args[i + 1]) refs.push(args[i + 1]);
const promptFile = arg("prompt-file");
const clip = arg("clip");
const key = arg("key");
const unet = arg("unet");
const prompt = (promptFile ? readFileSync(promptFile, "utf8").trim() : arg("prompt", "A stylized 3D animated chef making dumplings in a warm restaurant kitchen, cinematic, synchronized ambience."))!;

if (!refs.length) throw new Error("--ref is required");
const app = loadRegistry(process.cwd()).apps.find(a => a.id === "h3-piflow-r2v")!;
const refFiles: FileValue[] = refs.map(path => ({ bytes: new Uint8Array(readFileSync(path)), name: basename(path), type: "image/png" }));
const values: Record<string, unknown> = {
  prompt, aspect: "16:9 (Widescreen)", megapixels: mp,
  steps, seed, duration, sla: true, detail: 0.7,
  ...(unet ? { unet_name: unet } : {}),
};
refFiles.forEach((file, i) => { values[`image${i + 1}`] = file; });
if (clip) {
  // clip_name is a select; fall back to the manifest default if the desired
  // encoder is not listed, then inject the exact loader name after validation.
  const field = app.inputs.find(i => i.id === "clip_name");
  if (field?.options?.some(o => String(o.value) === clip)) values.clip_name = clip;
}
const resolved = resolveValues(app, values);
const graph = structuredClone(app.graph) as Record<string, any>;
applyInputs(app, resolved, {
  json: graph,
  setInput(node, field, value) { graph[node].inputs[field] = value; },
}, file => file.name);
if (clip) graph["128"].inputs.clip_name = clip;
if (key) {
  if (!graph.h3_platos_key) throw new Error("graph has no Platos key node");
  graph.h3_platos_key.inputs.key_file = key;
} else {
  wireH3TextEncoder(graph as any);
}
wireHyperFlowAlternative(graph as any);
writeFileSync(out, JSON.stringify({ graph, refNames: refFiles.map(f => f.name) }, null, 2));
console.log(JSON.stringify({ out, nodes: Object.keys(graph).length, mp, steps, seed, refs: refFiles.map(f => f.name), clip: graph["128"].inputs.clip_name, key: graph.h3_platos_key?.inputs?.key_file, unet: graph["127"].inputs.unet_name }, null, 2));
