// Focused Ref2VA revalidation with authoritative dialogue metadata.
// One resident model, fresh independent requests, HIGH and XHIGH, no correction loop.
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
import { writeWorkspacePrompt } from "../server/workspace-writer.ts";
import { h3PromptProblems } from "../server/output-contracts.ts";
import { dialogueBriefBlock, extractDialogueMetadata } from "../server/dialogue-metadata.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "prompt-enhancer")!;
const runner = new Runner();
const halogen = new HalogenRuntime();
const akari = readFileSync(join(root, "out/media/suite404-official/Akari_Character_Sheet.png"));
const daichi = readFileSync(join(root, "out/media/suite404-official/Daichi_Character_Sheet.png"));
const image = (bytes: Buffer, name: string) => ({ bytes: new Uint8Array(bytes), name, type: "image/png" });
const brief = `Use the two supplied character references in a short, warm scene inside a small neighbourhood café.
<Picture 1> is Akari, the young woman whose face, hair and clothing must stay consistent.
<Picture 2> is Daichi, the young man whose face, hair and clothing must stay consistent.
Akari sits by the window with a cup of tea; Daichi arrives with a folded letter and sits opposite her.
Dialogue: Akari: "You actually came." Daichi: "I said I would."
Keep the dialogue exactly as written. Use both references in the order supplied.`;
const media = { image1: image(akari, "Akari_Character_Sheet.png"), image2: image(daichi, "Daichi_Character_Sheet.png") };
const metadata = extractDialogueMetadata({ brief, media: [
  { slot: "image1", name: "Akari_Character_Sheet.png" }, { slot: "image2", name: "Daichi_Character_Sheet.png" },
] });
const userPrompt = `${brief}\n\n${dialogueBriefBlock(metadata)}`;
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const directory = join(root, "docs", "validation", "qwen4-quality", "ref2va-metadata");
mkdirSync(directory, { recursive: true });

const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

type Row = Record<string, unknown>;
const rows: Row[] = [];
let release: (() => Promise<void>) | null = null;
let loadMs: number | null = null;
try {
  await runner.ping();
  const before = await halogen.status().catch(() => null);
  release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  const t0 = performance.now();
  await halogen.ensure();
  loadMs = performance.now() - t0;
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  for (const effort of ["high", "xhigh"] as const) {
    const quality = { ...qwen4Profile("prompt-writer"), reasoningEffort: effort };
    const started = performance.now();
    let raw: any = null;
    let rawText = "";
    try {
      const text = await writeWorkspacePrompt(writer, app, {
        mode: "ref2va", prompt: userPrompt, media, imagesFirst: true, quality,
        maxChars: quality.answerRoom * 6, dialogue: metadata,
        validateOutput: (value) => h3PromptProblems("ref2va", value),
        onResponse: (meta) => { raw = meta.rawResponse; rawText = String(meta.rawResponse?.choices?.[0]?.message?.content ?? ""); },
        audit: { segment: 1, brief, references: [], save: () => undefined },
      });
      rows.push({ effort, accepted: true, totalMs: performance.now() - started, text,
        reasoningTokens: raw?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        answerTokens: raw?.usage?.completion_tokens !== undefined && raw?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? raw.usage.completion_tokens - raw.usage.completion_tokens_details.reasoning_tokens : null,
        promptTokens: raw?.usage?.prompt_tokens ?? null, cachedTokens: raw?.usage?.prompt_tokens_details?.cached_tokens ?? null,
        finishReason: raw?.choices?.[0]?.finish_reason ?? null });
    } catch (error) {
      rows.push({ effort, accepted: false, totalMs: performance.now() - started, error: (error as Error).message,
        reasoningTokens: raw?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        answerTokens: raw?.usage?.completion_tokens !== undefined && raw?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? raw.usage.completion_tokens - raw.usage.completion_tokens_details.reasoning_tokens : null,
        promptTokens: raw?.usage?.prompt_tokens ?? null, finishReason: raw?.choices?.[0]?.finish_reason ?? null });
    }
    if (rawText) writeFileSync(join(directory, `${effort}.candidate.txt`), rawText, "utf8");
  }
} finally {
  if (release) await release().catch(() => undefined);
  await halogen.stopOwned().catch(() => undefined);
}

for (const row of rows) {
  const stem = String(row.effort);
  writeFileSync(join(directory, `${stem}.txt`), String(row.accepted ? row.text : row.error ?? ""), "utf8");
}
const report = { schema: 1, createdAt: new Date().toISOString(), loadMs, modelStarts: 1,
  briefSha256: sha(brief), userMessageSha256: sha(userPrompt), dialogueCommand: metadata.cues,
  dialogueBlock: dialogueBriefBlock(metadata), results: rows,
  textSha256: rows.map((row) => ({ effort: row.effort, textSha256: row.text ? sha(String(row.text)) : null })) };
writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
for (const row of rows)
  console.log(`${row.accepted ? "ACCEPT" : "REJECT"} ${row.effort}: ${Math.round(Number(row.totalMs))} ms, reasoning ${row.reasoningTokens ?? "?"}, answer ${row.answerTokens ?? "?"}${row.accepted ? "" : `, ${row.error}`}`);
console.log(`Wrote ${directory}`);
