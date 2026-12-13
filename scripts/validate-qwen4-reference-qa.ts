// Reference QA with the official Qwen4 XHIGH profile: a correct candidate and a defective
// candidate (the wrong character's sheet) are both inspected, then the deterministic acceptance
// contract decides. One resident model, fresh independent requests, no correction loop.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import { createLocalObserverComplete } from "../server/local-observer.ts";
import { referenceQaAcceptance } from "../server/reference-qa.ts";
import { REFERENCE_QA_SYSTEM } from "../server/reference-qa-prompts.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

process.env.RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA = "1";
const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const akari = readFileSync(join(root, "out/media/suite404-official/Akari_Character_Sheet.png"));
const daichi = readFileSync(join(root, "out/media/suite404-official/Daichi_Character_Sheet.png"));
const file = (bytes: Buffer, name: string) => ({ bytes: new Uint8Array(bytes), name, type: "image/png" });
const sha = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

const intended = "Anime-style character reference sheet of Akari, a young woman with long dark purple hair and amber eyes, wearing a maroon satin lace-trim slip dress with a matching robe. The sheet shows three full-body views (front, three-quarter, profile), several head studies and expression studies, on a plain neutral background. No other characters and no scenery.";
const job = { kind: "CHARACTER" as const, entityKind: "human" as const, mode: "t2i" as const, label: "Akari", prompt: intended };
const prompt = (description: string) => `CATEGORY: CHARACTER
EXPECTED ENTITY TYPE: human
INTENDED DESCRIPTION:
${description}

ISOLATED TRANSFERABLE STYLE:
Clean 2D anime character sheet, plain neutral background.

The image must show the intended human entity as a reference sheet. A human must keep its own anatomy. No other characters and no scenery.
The entity kind is human.
Return the JSON verdict now.`;

function parseJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

const directory = join(root, "docs", "validation", "qwen4-quality", "reference-qa");
mkdirSync(directory, { recursive: true });
const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

const results: Array<Record<string, unknown>> = [];
let release: (() => Promise<void>) | null = null;
let loadMs: number | null = null;
let started = false;
try {
  console.error("phase: ping");
  await runner.ping();
  console.error("phase: status");
  const before = await halogen.status().catch(() => null);
  console.error("phase: acquire");
  release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  console.error("phase: ensure");
  const t0 = performance.now();
  await halogen.ensure();
  console.error("phase: ready");
  loadMs = performance.now() - t0;
  started = !before?.ready;
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  const complete = createLocalObserverComplete({ halogen, runner, capability: "reference-qa" })!;
  const quality = qwen4Profile("reference-qa");
  for (const [label, bytes, expectedAccept] of [["correct", akari, true], ["defective", daichi, false]] as const) {
    const startedAt = performance.now();
    const result = await complete({ system_prompt: REFERENCE_QA_SYSTEM, prompt: prompt(intended), max_output_tokens: 900,
      temperature: 0.1, top_p: 0.9, top_k: 0, seed: 0, thinking: false, frame1: file(bytes, `${label}.png`) });
    const verdict = parseJson(result.text);
    const check = referenceQaAcceptance({ job, verdict, derived: false });
    results.push({ label, expectedAccept, verdictAccept: verdict?.accept ?? null, deterministicAccept: check.accept,
      correct: check.accept === expectedAccept, reasons: check.reasons, defects: check.defects,
      reasoningTok: result.receipt?.reasoningTokens ?? null, answerTok: result.receipt?.answerTokens ?? null,
      promptTok: result.receipt?.promptTokens ?? null, cachedTok: result.receipt?.cachedTokens ?? null,
      finishReason: result.receipt?.finishReason ?? null, totalMs: performance.now() - startedAt,
      imageSha256: sha(new Uint8Array(bytes)), textSha256: sha(new TextEncoder().encode(result.text)) });
    writeFileSync(join(directory, `${label}.json`), result.text, "utf8");
  }
  writeFileSync(join(directory, "profile.json"), JSON.stringify(quality, null, 2));
} finally {
  if (release) await release().catch(() => undefined);
  await halogen.stopOwned().catch(() => undefined);
}

const report = { schema: 1, createdAt: new Date().toISOString(), loadMs, startedModel: started,
  job: { label: job.label, kind: job.kind, entityKind: job.entityKind, intended, descriptionSha256: sha(new TextEncoder().encode(intended)) },
  results };
writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
for (const row of results)
  console.log(`${row.correct ? "PASS" : "FAIL"} ${row.label}: verdict.accept=${row.verdictAccept} deterministic.accept=${row.deterministicAccept}, reasoning ${row.reasoningTok ?? "?"}, answer ${row.answerTok ?? "?"}, ${Math.round(Number(row.totalMs))} ms`);
console.log(`Wrote ${directory}`);
