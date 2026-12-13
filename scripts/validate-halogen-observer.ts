// Small controlled A/B for the next intelligence family: the observer's single-image identity
// transcription used by Locked Block analysis. Exact system prompt, exact analysis prompt,
// exact image bytes, same token budget. No video and no production write.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { analyzeAsset, analysisPrompt, type AnalysisComplete } from "../server/locked-block-analysis.ts";
import { createObserverApp } from "../server/observer-app.ts";
import { DEFAULT_OBSERVER_MODEL_ID, observerModel } from "../server/observer-models.ts";
import { createLocalObserverComplete } from "../server/local-observer.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { Runner } from "../server/runner.ts";
import { repoRoot } from "../server/registry.ts";
import { hashFile } from "../server/production-media.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";
import type { Asset } from "../server/production-types.ts";

process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const model = observerModel(DEFAULT_OBSERVER_MODEL_ID);
const observer = createObserverApp(model);
const local = createLocalObserverComplete({ halogen, runner, capability: "asset" });
if (!local) throw new Error("The native Halogen observer is not enabled.");
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function asset(id: string, label: string, path: string): Asset {
  const absolute = join(root, path);
  return { id, productionId: "halogen-observer-validation", kind: "image", label, path: absolute,
    hash: hashFile(absolute), category: "characters", tags: [], createdAt: new Date().toISOString(), createdBy: "validation" };
}

const akari = asset("akari", "Akari character sheet", "out/media/suite404-official/Akari_Character_Sheet.png");
const daichi = asset("daichi", "Daichi character sheet", "out/media/suite404-official/Daichi_Character_Sheet.png");

const comfyComplete: AnalysisComplete = async (values, signal) => {
  const { outputs } = await runner.runTexts(observer, values, signal);
  return { text: outputs[0]?.text ?? "" };
};

function validity(text: string) {
  return {
    length: text.length,
    empty: !text.trim(),
    listOrHeading: /(^|\n)\s*(?:[-*#]|\d+[.)])\s/.test(text),
    preamble: /^(sure|here|as an ai|i can)/i.test(text.trim()),
    namesTheSubject: /\bakari\b|\bdaichi\b/i.test(text),
    paragraph: text.trim().split(/\n+/).length === 1,
  };
}

async function run(label: string, target: Asset, complete: AnalysisComplete) {
  const t0 = performance.now();
  let receipt: unknown;
  const wrapped: AnalysisComplete = async (values, signal) => {
    const result = await complete(values, signal);
    receipt = (result as { receipt?: unknown }).receipt;
    return result;
  };
  const result = await analyzeAsset({ asset: target, kind: "CHARACTER", model: model.id, complete: wrapped });
  const totalMs = performance.now() - t0;
  console.log(`${label}: ${Math.round(totalMs)} ms, ${result.text.length} chars`);
  return { label, asset: target.id, totalMs, text: result.text, validity: validity(result.text), receipt, model: result.model };
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "out", "benchmarks", `halogen-observer-${stamp}`);
mkdirSync(directory, { recursive: true });
const results: unknown[] = [];
let modelStarts = 0;
try {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);
  await runner.ping();
  results.push(await run("A-cold", akari, comfyComplete));
  results.push(await run("A-warm", akari, comfyComplete));
  const before = await halogen.status().catch(() => null);
  const loadStart = performance.now();
  await halogen.ensure();
  const loadMs = performance.now() - loadStart;
  if (!before?.ready) modelStarts++;
  results.push({ label: "B-load", loadMs, modelStarts });
  results.push(await run("B-cold", akari, local as AnalysisComplete));
  results.push(await run("B-warm", akari, local as AnalysisComplete));
  results.push(await run("B-different-image", daichi, local as AnalysisComplete));
  writeFileSync(join(directory, "results.json"), JSON.stringify({
    schema: 1, createdAt: new Date().toISOString(), model: model.id, promptHash: sha(analysisPrompt("CHARACTER")),
    referenceHashes: { akari: akari.hash, daichi: daichi.hash }, loadMs, modelStarts, results,
  }, null, 2));
  console.log(`Wrote ${directory}`);
} finally {
  await halogen.stopOwned().catch(() => undefined);
}
