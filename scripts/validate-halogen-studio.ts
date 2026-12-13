// Focused contract A/B for the Studio writer family: exact studio-writer `design` prompt,
// same commission, same output contract. No production, render or scene is created.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { designPrompt, parseProductionDesign } from "../server/studio-design.ts";
import { createLocalStudioComplete } from "../server/local-studio.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

process.env.RIVERFIELD_HALOGEN_STUDIO = "1";
const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "studio-writer")!;
const runner = new Runner();
const halogen = new HalogenRuntime();
const local = createLocalStudioComplete({ halogen, runner, app });
if (!local) throw new Error("The native Studio writer is not enabled.");
const brief = "A tiny neighbourhood bakery opens at dawn. The baker and a tired cyclist share a quiet first loaf. Warm, intimate, lightly comic, 60 seconds.";
const title = "First Loaf";
const prompt = designPrompt(brief, title, 60);

function validity(text: string) {
  try {
    const design = parseProductionDesign(text, brief, title);
    return { valid: true, title: design.title, entities: design.entities.length, settings: Object.keys(design.settings ?? {}).length };
  } catch (error) {
    return { valid: false, error: (error as Error).message };
  }
}

async function run(label: string, complete: () => Promise<string>) {
  const t0 = performance.now();
  let text = "", error = "";
  try { text = await complete(); } catch (e) { error = (e as Error).message; }
  return { label, totalMs: performance.now() - t0, text, error, validity: text ? validity(text) : null };
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "out", "benchmarks", `halogen-studio-${stamp}`);
mkdirSync(directory, { recursive: true });
const results: unknown[] = [];
let modelStarts = 0;
try {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);
  await runner.ping();
  results.push(await run("A-cold", () => runner.generateText(app, { mode: "design", prompt })));
  results.push(await run("A-warm", () => runner.generateText(app, { mode: "design", prompt })));
  const before = await halogen.status().catch(() => null);
  const loadStart = performance.now();
  await halogen.ensure();
  const loadMs = performance.now() - loadStart;
  if (!before?.ready) modelStarts++;
  results.push({ label: "B-load", loadMs, modelStarts });
  results.push(await run("B-cold", () => local({ mode: "design", prompt, maxTokens: 3000 })));
  results.push(await run("B-warm", () => local({ mode: "design", prompt, maxTokens: 3000 })));
  writeFileSync(join(directory, "results.json"), JSON.stringify({
    schema: 1, createdAt: new Date().toISOString(), app: app.id, mode: "design", brief, title, prompt, loadMs, modelStarts, results,
  }, null, 2));
  console.log(`Wrote ${directory}`);
} finally {
  await halogen.stopOwned().catch(() => undefined);
}
