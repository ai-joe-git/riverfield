// Focused reference-QA A/B. Exact installed REFERENCE_QA_SYSTEM, one candidate character
// sheet, the same JSON contract. No production write and no approval.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { createObserverApp } from "../server/observer-app.ts";
import { DEFAULT_OBSERVER_MODEL_ID, observerModel } from "../server/observer-models.ts";
import { createLocalObserverComplete } from "../server/local-observer.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { REFERENCE_QA_SYSTEM } from "../server/reference-qa-prompts.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

process.env.RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA = "1";
const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const local = createLocalObserverComplete({ halogen, runner, capability: "reference-qa" });
if (!local) throw new Error("The native reference QA is not enabled.");
const model = observerModel(DEFAULT_OBSERVER_MODEL_ID);
const observer = createObserverApp(model);
const path = join(root, "out/media/suite404-official/Akari_Character_Sheet.png");
const bytes = new Uint8Array(readFileSync(path));
const hash = createHash("sha256").update(bytes).digest("hex");
const prompt = `CATEGORY: CHARACTER
EXPECTED ENTITY TYPE: character
INTENDED DESCRIPTION:
Akari, a young woman with long dark purple hair, amber eyes, a maroon satin slip dress and matching robe, shown in a four-view character turnaround on a plain neutral background.
ISOLATED TRANSFERABLE STYLE:
Clean 2D anime character sheet, soft cinematic lighting, accurate materials and palette.
The image must show the intended character entity as a reference sheet. A character must keep its own anatomy. No other characters and no scenery. Return the JSON verdict now.`;

const comfy = async (values: Record<string, unknown>, signal?: AbortSignal) => {
  const { outputs } = await runner.runTexts(observer, values, signal);
  return outputs[0]?.text ?? "";
};

function parse(text: string) {
  const body = text.replace(/```[\s\S]*?```/g, (match) => match.replace(/```(?:json)?/gi, "")).trim();
  const start = body.indexOf("{"), end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return { valid: false, error: "no JSON object" } as const;
  try {
    const value = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
    const required = ["accept", "observed_subject", "observed_type", "matches_description", "matches_style", "background_isolated", "turnaround_consistent", "extra_subjects", "unauthorized_additions", "defects", "evidence", "reasons"];
    const missing = required.filter((key) => !(key in value));
    return { valid: missing.length === 0, missing, accept: value.accept, defects: Array.isArray(value.defects) ? value.defects.length : null,
      reasons: Array.isArray(value.reasons) ? value.reasons.length : null } as const;
  } catch (error) { return { valid: false, error: (error as Error).message } as const; }
}

async function run(label: string, complete: () => Promise<string>) {
  const t0 = performance.now();
  let text = "", error = "";
  try { text = await complete(); } catch (e) { error = (e as Error).message; }
  return { label, totalMs: performance.now() - t0, text, error, validity: parse(text) };
}

const values = { system_prompt: REFERENCE_QA_SYSTEM, prompt, temperature: 0.1, max_output_tokens: 900,
  top_k: 0, top_p: 0.9, seed: 0, thinking: false, frame1: { bytes, name: "Akari_Character_Sheet.png", type: "image/png" } };

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "out", "benchmarks", `halogen-reference-qa-${stamp}`);
mkdirSync(directory, { recursive: true });
const results: unknown[] = [];
let modelStarts = 0;
try {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);
  await runner.ping();
  if (process.env.SKIP_A !== "1") {
    results.push(await run("A-cold", () => comfy(values)));
    results.push(await run("A-warm", () => comfy(values)));
  }
  const before = await halogen.status().catch(() => null);
  const loadStart = performance.now();
  await halogen.ensure();
  const loadMs = performance.now() - loadStart;
  if (!before?.ready) modelStarts++;
  results.push({ label: "B-load", loadMs, modelStarts });
  for (const label of ["B-cold", "B-warm"]) {
    let receipt: { reasoningTokens?: number; answerTokens?: number } | undefined;
    const row = await run(label, async () => {
      const result = await local(values);
      receipt = result.receipt;
      return result.text;
    });
    results.push({ ...row, reasoningTokens: receipt?.reasoningTokens ?? null, answerTokens: receipt?.answerTokens ?? null });
  }
  writeFileSync(join(directory, "results.json"), JSON.stringify({
    schema: 1, createdAt: new Date().toISOString(), systemPromptHash: createHash("sha256").update(REFERENCE_QA_SYSTEM).digest("hex"),
    referenceHash: hash, prompt, loadMs, modelStarts, results,
  }, null, 2));
  console.log(`Wrote ${directory}`);
} finally {
  await halogen.stopOwned().catch(() => undefined);
}
