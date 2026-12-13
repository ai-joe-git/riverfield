// Quality-first revalidation of the failed tasks using the official Qwen4 thinking profile.
// One resident model, fresh independent requests, no automatic correction loop.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { resolveNativeWriter, writeWorkspacePrompt, type WriterReceipt } from "../server/workspace-writer.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile, type Qwen4QualityProfile } from "../server/qwen4-quality.ts";
import { dialogueBriefBlock, extractDialogueMetadata, type DialogueMetadata } from "../server/dialogue-metadata.ts";
import { h3PromptProblems, ltxPromptProblems } from "../server/output-contracts.ts";
import { extractRequiredDialogue, validateDialogueContract } from "../server/dialogue-contract.ts";
import { createLocalObserverComplete } from "../server/local-observer.ts";
import { REFERENCE_QA_SYSTEM } from "../server/reference-qa-prompts.ts";
import { referenceQaAcceptance } from "../server/reference-qa.ts";
import { COMPARISON_SYSTEM_PROMPT } from "../server/observer-prompts.ts";
import { designPrompt, parseProductionDesign } from "../server/studio-design.ts";
import { localText } from "../server/local-writer.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

process.env.RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA = "1";
const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const app = loadRegistry(root).apps.find((row) => row.id === "prompt-enhancer")!;
const studioApp = loadRegistry(root).apps.find((row) => row.id === "studio-writer")!;
const ltxApp = loadRegistry(root).apps.find((row) => row.id === "ltx-prompt-generator")!;
const akari = readFileSync(join(root, "out/media/suite404-official/Akari_Character_Sheet.png"));
const daichi = readFileSync(join(root, "out/media/suite404-official/Daichi_Character_Sheet.png"));
const image = (bytes: Buffer, name: string) => ({ bytes: new Uint8Array(bytes), name, type: "image/png" });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

const ref2vaBrief = `Use the two supplied character references in a short, warm scene inside a small neighbourhood café.
<Picture 1> is Akari, the young woman whose face, hair and clothing must stay consistent.
<Picture 2> is Daichi, the young man whose face, hair and clothing must stay consistent.
Akari sits by the window with a cup of tea; Daichi arrives with a folded letter and sits opposite her.
Dialogue: Akari: "You actually came." Daichi: "I said I would."
Keep the dialogue exactly as written. Use both references in the order supplied.`;
const ltxBrief = "A lighthouse keeper walks along a storm-battered cliff at dusk, lantern swinging, waves crashing below. One continuous cinematic shot, cold blue wind and warm lantern light.";
const studioBrief = "A tiny neighbourhood bakery opens at dawn. The baker and a tired cyclist share a quiet first loaf. Warm, intimate, lightly comic, 60 seconds.";
const lockedBrief = `${studioBrief} MANDATORY MEDIUM: gouache on cold-press paper, visible paper grain, hand-painted texture. Absolutely no live-action photography and no 3D render.`;

type Measured = { label: string; totalMs: number; text: string; rawText?: string; error?: string; validity: unknown; receipt?: WriterReceipt | null };
const results: Measured[] = [];

async function writerRun(label: string, target: typeof app, mode: string, brief: string, media: Record<string, unknown>, quality: Qwen4QualityProfile, validateOutput: (text: string) => string[], dialogue?: DialogueMetadata): Promise<Measured> {
  const t0 = performance.now();
  const receipts: WriterReceipt[] = [];
  let rawResponse: any = null;
  let requestParameters: Record<string, unknown> | null = null;
  try {
    const text = await writeWorkspacePrompt(writer!, target, { mode, prompt: dialogue ? `${brief}\n\n${dialogueBriefBlock(dialogue)}` : brief, media, imagesFirst: true, quality,
      ...(dialogue ? { dialogue } : {}),
      maxChars: quality.answerRoom * 6, validateOutput,
      onResponse: (meta) => { rawResponse = meta.rawResponse; requestParameters = meta.requestParameters; },
      audit: { segment: 1, brief, references: [], save: (receipt) => receipts.push(receipt) } });
    return { label, totalMs: performance.now() - t0, text, validity: { accepted: true }, receipt: receipts[0] ?? { rawResponse, requestParameters, usage: rawResponse?.usage } as any };
  } catch (error) {
    const rawText = rawResponse?.choices?.[0]?.message?.content ?? "";
    return { label, totalMs: performance.now() - t0, text: "", ...(rawText ? { rawText } : {}), error: (error as Error).message, validity: { accepted: false }, receipt: { rawResponse, requestParameters, usage: rawResponse?.usage } as any };
  }
}

async function directRun(label: string, work: () => Promise<{ text: string; receipt?: any }>): Promise<Measured> {
  const t0 = performance.now();
  try {
    const result = await work();
    return { label, totalMs: performance.now() - t0, text: result.text, validity: { accepted: true }, receipt: result.receipt ? { rawResponse: null, requestParameters: result.receipt.requestParameters, usage: result.receipt.usage, timings: result.receipt.timings, systemSha256: result.receipt.systemSha256 } as any : null };
  } catch (error) {
    return { label, totalMs: performance.now() - t0, text: "", error: (error as Error).message, validity: { accepted: false } };
  }
}

let writer: Awaited<ReturnType<typeof resolveLocalWriter>> = null;
let release: (() => Promise<void>) | null = null;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "docs", "validation", "qwen4-quality");
mkdirSync(directory, { recursive: true });
let health: unknown = null;
let cache: unknown = null;
let loadMs: number | null = null;
let modelStarts = 0;

try {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);
  await runner.ping();
  const before = await halogen.status().catch(() => null);
  release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  const loadStart = performance.now();
  await halogen.ensure();
  loadMs = performance.now() - loadStart;
  if (!before?.ready) modelStarts++;
  health = await halogen.health(5000);
  writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");

  const high = qwen4Profile("prompt-writer");
  const xhigh = { ...high, reasoningEffort: "xhigh" as const };
  const ref2vaDialogue = extractDialogueMetadata({ brief: ref2vaBrief, media: [
    { slot: "image1", name: "Akari_Character_Sheet.png" }, { slot: "image2", name: "Daichi_Character_Sheet.png" }] });
  results.push(await writerRun("ref2va-high", app, "ref2va", ref2vaBrief, { image1: image(akari, "Akari.png"), image2: image(daichi, "Daichi.png") }, high,
    (text) => [...h3PromptProblems("ref2va", text), ...validateDialogueContract(text, ref2vaDialogue.cues.map((cue) => ({ speaker: cue.speaker, speakerId: cue.speakerId, picture: cue.picture, subject: cue.subject, language: cue.language, text: cue.text }))).problems], ref2vaDialogue));
  results.push(await writerRun("ref2va-xhigh", app, "ref2va", ref2vaBrief, { image1: image(akari, "Akari.png"), image2: image(daichi, "Daichi.png") }, xhigh,
    (text) => [...h3PromptProblems("ref2va", text), ...validateDialogueContract(text, ref2vaDialogue.cues.map((cue) => ({ speaker: cue.speaker, speakerId: cue.speakerId, picture: cue.picture, subject: cue.subject, language: cue.language, text: cue.text }))).problems], ref2vaDialogue));
  results.push(await writerRun("ltx-high", ltxApp, "t2v", ltxBrief, {}, qwen4Profile("ltx"), ltxPromptProblems));
  results.push(await writerRun("studio-open-high", studioApp, "design", designPrompt(studioBrief, "First Loaf", 60), {}, qwen4Profile("studio"), () => []));
  results.push(await writerRun("studio-locked-xhigh", studioApp, "design", designPrompt(lockedBrief, "First Loaf", 60), {}, { ...qwen4Profile("studio"), reasoningEffort: "xhigh" }, () => []));

  const local = createLocalObserverComplete({ halogen, runner, capability: "reference-qa" })!;
  const qaIntended = "Anime-style character reference sheet of Akari, a young woman with long dark purple hair and amber eyes, wearing a maroon satin lace-trim slip dress with a matching robe. The sheet shows three full-body views (front, three-quarter, profile), several head and expression studies, on a plain neutral background. No other characters and no scenery.";
  const qaJob = { kind: "CHARACTER" as const, entityKind: "human" as const, mode: "t2i" as const, label: "Akari", prompt: qaIntended };
  const qaPrompt = (description: string) => `CATEGORY: CHARACTER\nEXPECTED ENTITY TYPE: human\nINTENDED DESCRIPTION:\n${description}\nISOLATED TRANSFERABLE STYLE:\nClean 2D anime character sheet, plain neutral background.\nThe image must show the intended human entity as a reference sheet. A human must keep its own anatomy. No other characters and no scenery.\nThe entity kind is human.\nReturn the JSON verdict now.`;
  const inspect = (label: string, bytes: Buffer, expectedAccept: boolean) => directRun(label, async () => {
    const result = await local({ system_prompt: REFERENCE_QA_SYSTEM, prompt: qaPrompt(qaIntended), max_output_tokens: 900, temperature: 0.1, top_p: 0.9, top_k: 0, seed: 0, thinking: false, frame1: image(bytes, label) });
    const check = referenceQaAcceptance({ job: qaJob, verdict: parseJson(result.text), derived: false });
    return { ...result, validity: { accepted: check.accept, expected: expectedAccept, verdictAccept: parseJson(result.text)?.accept ?? null, reasons: check.reasons } };
  });
  results.push(await inspect("reference-qa-correct-xhigh", akari, true));
  results.push(await inspect("reference-qa-defective-xhigh", daichi, false));
  results.push(await directRun("visual-comparison-xhigh", async () => {
    const result = await localText(writer!, {
      system: COMPARISON_SYSTEM_PROMPT,
      prompt: "INTENDED: Akari, long dark purple hair, maroon slip dress, single character sheet on a plain background.\nOBSERVED: the supplied candidate is Daichi, short dark hair, white shirt and dark trousers.\nEVIDENCE: two character sheets are supplied. Return the required JSON comparison and identify the identity mismatch.",
      images: [image(akari, "Akari.png"), image(daichi, "Daichi.png")],
      quality: qwen4Profile("comparison"), imagesFirst: true,
    });
    return result;
  }));
} finally {
  try { cache = await fetch("http://127.0.0.1:8731/cache").then((r) => r.json()); } catch {}
  if (release) await release().catch(() => undefined);
  await halogen.stopOwned().catch(() => undefined);
}

for (const [index, row] of results.entries()) {
  const stem = `run-${String(index + 1).padStart(2, "0")}-${row.label}`;
  writeFileSync(join(directory, `${stem}.txt`), row.text || row.error || "", "utf8");
  if (row.rawText) writeFileSync(join(directory, `${stem}.rejected.txt`), row.rawText, "utf8");
}
function parseJson(text: string): any | null {
  const body = text.replace(/```[\s\S]*?```/g, (match) => match.replace(/```(?:json)?/gi, "")).trim();
  const start = body.indexOf("{"), end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)); } catch { return null; }
}
function semanticValidity(label: string, text: string): unknown {
  if (label.startsWith("reference-qa")) {
    const value = parseJson(text);
    if (!value) return { valid: false, error: "no JSON" };
    const required = ["accept", "observed_subject", "observed_type", "matches_description", "matches_style", "background_isolated", "extra_subjects", "unauthorized_additions", "defects", "evidence", "reasons"];
    const missing = required.filter((key) => !(key in value));
    const expectedAccept = label.includes("correct");
    const check = referenceQaAcceptance({ job: { kind: "CHARACTER", entityKind: "human", mode: "t2i" }, verdict: value, derived: false });
    return { valid: missing.length === 0 && check.accept === expectedAccept, missing, accept: value.accept, deterministicAccept: check.accept, defects: Array.isArray(value.defects) ? value.defects.length : null };
  }
  if (label.startsWith("visual-comparison")) {
    const value = parseJson(text);
    if (!value) return { valid: false, error: "no JSON" };
    return { valid: true, keys: Object.keys(value).slice(0, 12) };
  }
  if (label.startsWith("studio-")) {
    try { const design = parseProductionDesign(text, studioBrief, "First Loaf"); const style = design.style.toLowerCase();
      const lockedStyle = label.includes("locked") ? /gouache|watercol|paint/.test(style) && !/live-action|photograph|3d render/.test(style) : undefined;
      return { valid: true, entities: design.entities.length, style: design.style.slice(0, 220), ...(lockedStyle === undefined ? {} : { lockedStyle }) }; }
    catch (error) { return { valid: false, error: (error as Error).message }; }
  }
  return { valid: !/^(sure|here|as an ai|i can)/i.test(text.trim()) && !/```/.test(text) };
}

const report = { schema: 1, createdAt: new Date().toISOString(), loadMs, modelStarts, health, cache,
  officialSources: ["https://huggingface.co/Qwen/Qwen4-35B-A3B", "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF", "https://huggingface.co/Quat3rnion/Qwen4-35B-A3B-abliterated-Halogen", "https://github.com/peonist-ai/halogen-flash-server"],
  profiles: { high: qwen4Profile("prompt-writer"), xhigh: { ...qwen4Profile("prompt-writer"), reasoningEffort: "xhigh" } },
  results: results.map((row) => ({ label: row.label, totalMs: row.totalMs, error: row.error, validity: row.validity, semanticValidity: row.error ? { valid: false, rejectedBeforeDownstream: true } : semanticValidity(row.label, row.text),
    textSha256: sha(row.text), textLength: row.text.length,
    reasoningTokens: (row.receipt as any)?.reasoningTokens ?? (row.receipt?.rawResponse as any)?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    answerTokens: (row.receipt as any)?.answerTokens ?? (() => { const u = (row.receipt?.rawResponse as any)?.usage; return u?.completion_tokens !== undefined && u?.completion_tokens_details?.reasoning_tokens !== undefined ? Math.max(0, u.completion_tokens - u.completion_tokens_details.reasoning_tokens) : null; })(),
    promptTokens: (row.receipt as any)?.promptTokens ?? (row.receipt?.rawResponse as any)?.usage?.prompt_tokens ?? null,
    cachedTokens: (row.receipt as any)?.cachedTokens ?? (row.receipt?.rawResponse as any)?.usage?.prompt_tokens_details?.cached_tokens ?? null,
    finishReason: (row.receipt as any)?.finishReason ?? (row.receipt?.rawResponse as any)?.choices?.[0]?.finish_reason ?? null,
    requestParameters: row.receipt?.requestParameters ?? null })) };
writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
for (const row of report.results)
  console.log(`${row.error ? "REJECT" : "ACCEPT"} ${row.label}: ${Math.round(row.totalMs)} ms, reasoning ${row.reasoningTokens ?? "?"}, answer ${row.answerTokens ?? "?"}, ${row.error ?? ""}`);
console.log(`Wrote ${directory}`);
