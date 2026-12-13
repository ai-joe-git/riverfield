// Focused LTX prompt-writer A/B. Exact installed LTX system prompt, same brief, same sampling.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { resolveNativeWriter, writeWorkspacePrompt, writerHash, type WriterReceipt } from "../server/workspace-writer.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { ltxCorrection, ltxPromptProblems } from "../server/output-contracts.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

process.env.RIVERFIELD_HALOGEN_LTX = "1";
const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "ltx-prompt-generator")!;
const runner = new Runner();
const halogen = new HalogenRuntime();
const brief = "A lighthouse keeper walks along a storm-battered cliff at dusk, lantern swinging, waves crashing below. One continuous cinematic shot, cold blue wind and warm lantern light.";
const mode = "t2v";

function validity(text: string) {
  const sentences = (text.match(/[.!?](?:\s|$)/g) ?? []).length;
  return { length: text.length, sentences, paragraph: text.trim().split(/\n+/).length === 1,
    preamble: /^(sure|here|as an ai|i can)/i.test(text.trim()), fenced: /```/.test(text),
    accepted: sentences >= 4 && sentences <= 8 && !/```/.test(text) && !/^(sure|here|as an ai|i can)/i.test(text.trim()) };
}

async function comfy(label: string) {
  const t0 = performance.now();
  const text = await runner.generateText(app, { prompt_mode: mode, prompt: brief });
  return { label, totalMs: performance.now() - t0, text, validity: validity(text) };
}

async function halogenRun(label: string, writer: NonNullable<Awaited<ReturnType<typeof resolveLocalWriter>>>) {
  const t0 = performance.now();
  const receipts: WriterReceipt[] = [];
  const candidates: string[] = [];
  let text = "", error = "";
  try {
    text = await writeWorkspacePrompt(writer, app, { mode, prompt: brief, media: {}, imagesFirst: true,
      promptCacheKey: `riverfield:ltx:${mode}:${writerHash(resolveNativeWriter(app, mode).system).slice(0, 16)}`,
      validateOutput: ltxPromptProblems,
      outputRepair: ltxCorrection,
      quality: qwen4Profile("ltx"),
      onResponse: (meta) => { const value = String(meta.rawResponse?.choices?.[0]?.message?.content ?? ""); if (value) candidates.push(value); },
      audit: { segment: 1, brief, references: [], save: (receipt) => receipts.push(receipt) } });
  } catch (e) { error = (e as Error).message; }
  return { label, totalMs: performance.now() - t0, text, error, candidates, validity: text ? validity(text) : null,
    receipt: receipts[0] ? { systemSha256: receipts[0].systemSha256, userMessage: receipts[0].userMessage,
      maxTokens: receipts[0].requestParameters.max_tokens, finishReason: (receipts[0].rawResponse as any)?.choices?.[0]?.finish_reason,
      reasoningTokens: (receipts[0].rawResponse as any)?.usage?.completion_tokens_details?.reasoning_tokens,
      answerTokens: (receipts[0].rawResponse as any)?.usage?.completion_tokens } : null };
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "out", "benchmarks", `halogen-ltx-${stamp}`);
mkdirSync(directory, { recursive: true });
const results: unknown[] = [];
let modelStarts = 0;
try {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);
  await runner.ping();
  results.push(await comfy("A-cold"));
  results.push(await comfy("A-warm"));
  const before = await halogen.status().catch(() => null);
  const release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  try {
    const loadStart = performance.now();
    await halogen.ensure();
    const loadMs = performance.now() - loadStart;
    if (!before?.ready) modelStarts++;
    const writer = await resolveLocalWriter(halogen);
    if (!writer) throw new Error("Halogen did not expose the target writer.");
    results.push({ label: "B-load", loadMs, modelStarts });
    results.push(await halogenRun("B-cold", writer));
    results.push(await halogenRun("B-warm", writer));
  } finally {
    await release().catch(() => undefined);
    await halogen.stopOwned().catch(() => undefined);
  }
  for (const row of results as any[])
    (row.candidates ?? []).forEach((text: string, index: number) => writeFileSync(join(directory, `${row.label}.candidate-${index + 1}.txt`), text, "utf8"));
  writeFileSync(join(directory, "results.json"), JSON.stringify({
    schema: 1, createdAt: new Date().toISOString(), app: app.id, mode, brief,
    systemSha256: writerHash(resolveNativeWriter(app, mode).system), results,
  }, null, 2));
  console.log(`Wrote ${directory}`);
} finally {
  await halogen.stopOwned().catch(() => undefined);
}
