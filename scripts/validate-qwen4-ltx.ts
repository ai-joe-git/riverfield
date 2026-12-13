// Focused LTX prompt revalidation with one bounded format correction. No ComfyUI baseline and
// no render: the workflow's exact system prompt is preserved and the output contract is checked.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import { writeWorkspacePrompt } from "../server/workspace-writer.ts";
import { ltxCorrection, ltxPromptProblems, ltxSentenceCount } from "../server/output-contracts.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "ltx-prompt-generator")!;
const runner = new Runner();
const halogen = new HalogenRuntime();
const brief = "A lighthouse keeper walks along a storm-battered cliff at dusk, lantern swinging, waves crashing below. One continuous cinematic shot, cold blue wind and warm lantern light.";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const directory = join(root, "docs", "validation", "qwen4-quality", "ltx");
mkdirSync(directory, { recursive: true });

const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

const rows: Record<string, unknown>[] = [];
let release: (() => Promise<void>) | null = null;
try {
  await runner.ping();
  release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  await halogen.ensure();
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  for (const effort of ["high", "xhigh"] as const) {
    const quality = { ...qwen4Profile("ltx"), reasoningEffort: effort };
    const started = performance.now();
    const candidates: string[] = [];
    let raw: any = null;
    try {
      const text = await writeWorkspacePrompt(writer, app, {
        mode: "t2v", prompt: brief, media: {}, imagesFirst: true, quality,
        validateOutput: ltxPromptProblems, outputRepair: ltxCorrection,
        onResponse: (meta) => { raw = meta.rawResponse; const value = String(meta.rawResponse?.choices?.[0]?.message?.content ?? ""); if (value) candidates.push(value); },
        audit: { segment: 1, brief, references: [], save: () => undefined },
      });
      rows.push({ effort, accepted: true, totalMs: performance.now() - started, text, candidates,
        sentences: ltxSentenceCount(text), corrected: candidates.length > 1,
        reasoningTokens: raw?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        answerTokens: raw?.usage?.completion_tokens !== undefined && raw?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? raw.usage.completion_tokens - raw.usage.completion_tokens_details.reasoning_tokens : null,
        promptTokens: raw?.usage?.prompt_tokens ?? null, finishReason: raw?.choices?.[0]?.finish_reason ?? null });
    } catch (error) {
      rows.push({ effort, accepted: false, totalMs: performance.now() - started, error: (error as Error).message, candidates,
        reasoningTokens: raw?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        answerTokens: raw?.usage?.completion_tokens !== undefined && raw?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? raw.usage.completion_tokens - raw.usage.completion_tokens_details.reasoning_tokens : null,
        promptTokens: raw?.usage?.prompt_tokens ?? null, finishReason: raw?.choices?.[0]?.finish_reason ?? null });
    }
    const row = rows.at(-1)!;
    (row.candidates as string[]).forEach((text, index) => writeFileSync(join(directory, `${effort}.candidate-${index + 1}.txt`), text, "utf8"));
  }
  await halogen.stopOwned().catch(() => undefined);
} finally {
  if (release) await release().catch(() => undefined);
}

const report = { schema: 1, createdAt: new Date().toISOString(), app: app.id, mode: "t2v", briefSha256: sha(brief), results: rows };
writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
for (const row of rows)
  console.log(`${row.accepted ? "ACCEPT" : "REJECT"} ${row.effort}: ${Math.round(Number(row.totalMs))} ms, sentences ${row.sentences ?? "?"}, corrected ${row.corrected ?? false}, reasoning ${row.reasoningTokens ?? "?"}, answer ${row.answerTokens ?? "?"}${row.accepted ? "" : `, ${row.error}`}`);
console.log(`Wrote ${directory}`);
