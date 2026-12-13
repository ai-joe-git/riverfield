// Controlled A/B for the first native Halogen integration.
//
// A: the installed ComfyUI Qwen3.8 27B prompt-enhancer graph.
// B: Riverfield's persistent Halogen Qwen4-35B-A3B runtime.
//
// It uses the exact app manifest prompts, the same user briefs and the same reference bytes.
// It never renders video and never downloads or starts a second model. Raw outputs and every
// measured field are written under out/benchmarks/.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner, type FileValue } from "../server/runner.ts";
import { resolveNativeWriter, workspaceChatContent, workspaceWriterParameters } from "../server/workspace-writer.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { localWriterCacheKey, resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";
import { extractRequiredDialogue, validateDialogueContract } from "../server/dialogue-contract.ts";
import { qwen4Profile, qwen4RequestParameters } from "../server/qwen4-quality.ts";

const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "prompt-enhancer");
if (!app) throw new Error("The prompt-enhancer app is not installed.");
const runner = new Runner();
const halogen = new HalogenRuntime();

const image = (path: string, name: string): FileValue => ({ bytes: readFileSync(join(root, path)), name, type: "image/png" });
const Akari = image("out/media/suite404-official/Akari_Character_Sheet.png", "Akari_Character_Sheet.png");
const Daichi = image("out/media/suite404-official/Daichi_Character_Sheet.png", "Daichi_Character_Sheet.png");

const fixtures = [
  {
    id: "t2va",
    mode: "t2va",
    images: {} as Record<string, FileValue>,
    prompt: [
      "A short cinematic scene in a small bakery before sunrise.",
      "The baker, a calm middle-aged woman with flour on her apron, opens the shutters and places a fresh loaf on the wooden counter.",
      "A tired cyclist waits outside in the blue dawn, then steps in when she gestures.",
      'Dialogue: Maya: "First one of the morning is yours."',
      "Keep the dialogue exactly as written. Make the room sound intimate and real.",
    ].join("\n"),
  },
  {
    id: "ref2va",
    mode: "ref2va",
    images: { image1: Akari, image2: Daichi } as Record<string, FileValue>,
    prompt: [
      "Use the two supplied character references in a short, warm scene inside a small neighbourhood café.",
      "<Picture 1> is Akari, the young woman whose face, hair and clothing must stay consistent.",
      "<Picture 2> is Daichi, the young man whose face, hair and clothing must stay consistent.",
      "Akari sits by the window with a cup of tea; Daichi arrives with a folded letter and sits opposite her.",
      'Dialogue: Akari: "You actually came." Daichi: "I said I would."',
      "Keep the dialogue exactly as written. Use both references in the order supplied.",
    ].join("\n"),
  },
];

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const now = () => performance.now();

type Run = {
  backend: "comfyui" | "halogen";
  fixture: string;
  phase: "cold" | "warm" | "warm-different-prompt";
  startedAt: string;
  loadMs: number | null;
  firstProgressMs: number | null;
  firstTokenMs: number | null;
  firstReasoningMs: number | null;
  reasoningTokens: number | null;
  answerTokens: number | null;
  totalMs: number;
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  promptPerSecond: number | null;
  predictedPerSecond: number | null;
  timings: unknown;
  usage: unknown;
  finishReason: string | null;
  errors: string[];
  validity: ReturnType<typeof validity>;
};

function validity(mode: string, text: string, brief: string) {
  const names = mode === "ref2va"
    ? ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"]
    : ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"];
  const positions = names.map((name) => ({ name, at: text.search(new RegExp(`(^|\\n)\\s*${name}\\s*:`, "i")) }));
  const sectionProblems = positions.flatMap(({ name, at }, index) => {
    const problems: string[] = [];
    if (at < 0) problems.push(`missing ${name}`);
    else if (!text.slice(at).replace(new RegExp(`^\\s*${name}\\s*:`, "i"), "").trim()) problems.push(`empty ${name}`);
    if (index > 0 && at >= 0 && positions[index - 1].at >= 0 && at < positions[index - 1].at) problems.push(`${name} out of order`);
    return problems;
  });
  const dialogue = validateDialogueContract(text, extractRequiredDialogue(brief));
  const preamble = /^(sure|here|as an ai|i can)/i.test(text.trim());
  const fenced = /```/.test(text);
  return {
    length: text.length,
    sections: Object.fromEntries(positions.map(({ name, at }) => [name, at >= 0])),
    sectionProblems, dialogue, preamble, fenced, empty: !text.trim(),
    accepted: dialogue.ok && sectionProblems.length === 0 && !preamble && !fenced && !!text.trim(),
  };
}

async function runComfy(fixture: typeof fixtures[number], phase: "cold" | "warm"): Promise<Run> {
  const t0 = now();
  const startedAt = new Date().toISOString();
  const job = await runner.submit(app, { prompt_mode: fixture.mode, prompt: fixture.prompt, ...fixture.images });
  let firstProgressMs: number | null = null;
  let firstTokenMs: number | null = null;
  const eventsAbort = new AbortController();
  const watch = (async () => {
    try {
      for await (const event of job.events(eventsAbort.signal)) {
        if (firstProgressMs === null && event.kind === "progress") firstProgressMs = now() - t0;
        const row = event as unknown as { text?: unknown; data?: unknown };
        if (firstTokenMs === null && typeof row.text === "string" && row.text.trim()) firstTokenMs = now() - t0;
      }
    } catch { /* the job's wait() is authoritative */ }
  })();
  try { await job.wait(); } finally { eventsAbort.abort(); await watch.catch(() => undefined); }
  if (job.status !== "succeeded") throw new Error(`ComfyUI prompt enhancer ended ${job.status}: ${job.error?.message ?? ""}`);
  let text = "";
  for (const output of job.outputs) {
    if (output.type !== "text" && !/\.txt$/i.test(output.name)) continue;
    text = new TextDecoder().decode(await output.toBytes()).trim();
    if (text) break;
  }
  const totalMs = now() - t0;
  return {
    backend: "comfyui", fixture: fixture.id, phase, startedAt, loadMs: null,
    firstProgressMs, firstTokenMs, firstReasoningMs: null, reasoningTokens: null, answerTokens: null, totalMs, text,
    promptTokens: null, completionTokens: null, cachedTokens: null, promptPerSecond: null, predictedPerSecond: null,
    timings: { jobStartedAt: job.startedAt?.toISOString() ?? null, jobCompletedAt: job.completedAt?.toISOString() ?? null },
    usage: null, finishReason: text ? "stop" : null, errors: [], validity: validity(fixture.mode, text, fixture.prompt),
  };
}

async function runHalogen(fixture: typeof fixtures[number], phase: "cold" | "warm" | "warm-different-prompt", prompt: string): Promise<Run> {
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  const native = resolveNativeWriter(app, fixture.mode);
  const quality = qwen4Profile("prompt-writer");
  const requestParameters = qwen4RequestParameters(quality);
  const differences = [`official Qwen4 thinking profile: reasoning_effort=${quality.reasoningEffort}, sampling temperature 1.0/top_p 0.95/top_k 20, thinking and preserve_thinking on`];
  const content = workspaceChatContent(writer, prompt, Object.values(fixture.images), { imagesFirst: true });
  const body = {
    model: writer.model, ...requestParameters, stream: true, stream_options: { include_usage: true },
    prompt_cache_key: localWriterCacheKey(app.id, fixture.mode, native.system),
    messages: [{ role: "system", content: native.system }, { role: "user", content }],
  };
  const startedAt = new Date().toISOString();
  const t0 = now();
  const response = await fetch(writer.baseUrl + "/chat/completions", {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!response.ok || !response.body) throw new Error(`Halogen returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", text = "", firstTokenMs: number | null = null, firstReasoningMs: number | null = null, finishReason: string | null = null;
  let usage: any = null, timings: any = null;
  for (;;) {
    const { value, done } = await reader.read();
    buffer += done ? "\n\n" : decoder.decode(value, { stream: true });
    let split: number;
    while ((split = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let json: any;
        try { json = JSON.parse(payload); } catch { continue; }
        const choice = json?.choices?.[0];
        const reasoningDelta = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning;
        if (typeof reasoningDelta === "string" && reasoningDelta && firstReasoningMs === null) firstReasoningMs = now() - t0;
        const delta = choice?.delta?.content;
        if (typeof delta === "string" && delta) {
          if (firstTokenMs === null) firstTokenMs = now() - t0;
          text += delta;
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (json?.timings) timings = json.timings;
        if (json?.usage) usage = json.usage;
      }
    }
    if (done) break;
  }
  const totalMs = now() - t0;
  const cached = Number(timings?.cache_n ?? usage?.prompt_tokens_details?.cached_tokens ?? 0);
  return {
    backend: "halogen", fixture: fixture.id, phase, startedAt, loadMs: null,
    firstProgressMs: null, firstTokenMs, firstReasoningMs, reasoningTokens: Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0) || null, answerTokens: Number(usage?.completion_tokens ?? 0) > 0 ? Math.max(0, Number(usage.completion_tokens) - Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0)) : null, totalMs, text,
    promptTokens: Number(usage?.prompt_tokens ?? timings?.prompt_n ?? 0) || null,
    completionTokens: Number(usage?.completion_tokens ?? timings?.predicted_n ?? 0) || null,
    cachedTokens: Number.isFinite(cached) ? cached : null,
    promptPerSecond: Number(timings?.prompt_per_second ?? 0) || null,
    predictedPerSecond: Number(timings?.predicted_per_second ?? 0) || null,
    timings: { ...(timings ?? {}), differences }, usage,
    finishReason, errors: [], validity: validity(fixture.mode, text, fixture.prompt),
  };
}

function guardResources(stage: string) {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`[${stage}] RAM available ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT used ${Math.round(sample.gttUsedMb ?? 0)} MB, pressure ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe memory pressure before ${stage}: ${pressure.reasons.join("; ")}`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "out", "benchmarks", `halogen-prompt-enhancer-${stamp}`);
mkdirSync(directory, { recursive: true });
const results: Run[] = [];
let modelStarts = 0;

try {
  guardResources("preflight");
  await runner.ping();
  const wake = await runner.wakeWorkspace().catch(() => ({ managed: false }));
  console.log(`ComfyUI: ${JSON.stringify(wake)}`);
  for (const fixture of fixtures) {
    for (const phase of ["cold", "warm"] as const) {
      console.log(`A ${fixture.id} ${phase}...`);
      const run = await runComfy(fixture, phase);
      results.push(run);
      writeFileSync(join(directory, `A-${fixture.id}-${phase}.txt`), run.text, "utf8");
      console.log(`A ${fixture.id} ${phase}: ${Math.round(run.totalMs)} ms, ${run.validity.length} chars`);
    }
  }

  guardResources("before Halogen");
  const releaseText = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  try {
    const before = await halogen.status().catch(() => null);
    const loadStart = now();
    const status = await halogen.ensure();
    const loadMs = now() - loadStart;
    if (!before?.ready) modelStarts++;
    console.log(`B started model ${modelStarts} time(s); ready in ${Math.round(loadMs)} ms; model ${status.model}`);
    for (const [index, fixture] of fixtures.entries()) {
      const plan: Array<{ phase: "cold" | "warm" | "warm-different-prompt"; prompt: string }> = [
        { phase: index === 0 ? "cold" : "warm", prompt: fixture.prompt },
        { phase: "warm", prompt: fixture.prompt },
        { phase: "warm-different-prompt", prompt: `${fixture.prompt}\n\nContinuity note: keep the same cast and location, but make the final moment quieter.` },
      ];
      for (const step of plan) {
        console.log(`B ${fixture.id} ${step.phase}...`);
        const run = await runHalogen(fixture, step.phase, step.prompt);
        run.loadMs = step.phase === "cold" ? loadMs : null;
        results.push(run);
        writeFileSync(join(directory, `B-${fixture.id}-${step.phase}.txt`), run.text, "utf8");
        console.log(`B ${fixture.id} ${step.phase}: ${Math.round(run.totalMs)} ms, TTFT ${run.firstTokenMs === null ? "?" : Math.round(run.firstTokenMs)} ms, cached ${run.cachedTokens ?? "?"} tokens`);
      }
    }
    writeFileSync(join(directory, "health.json"), JSON.stringify(await halogen.health(), null, 2));
    writeFileSync(join(directory, "cache.json"), JSON.stringify(await fetch(`${status.config.apiBase}/cache`).then((r) => r.json()).catch(() => null), null, 2));
  } finally {
    await releaseText().catch((error) => console.error(`text phase release: ${(error as Error).message}`));
    await halogen.stopOwned().catch((error) => console.error(`Halogen stop: ${(error as Error).message}`));
  }
  guardResources("after Halogen");
  writeFileSync(join(directory, "results.json"), JSON.stringify({
    schema: 1, createdAt: new Date().toISOString(), app: app.id, systemHashes: Object.fromEntries(fixtures.map((f) => [f.id, sha(resolveNativeWriter(app, f.mode).system)])),
    references: Object.fromEntries(Object.entries({ Akari, Daichi }).map(([name, file]) => [name, sha(file.bytes)])),
    modelStarts, results,
  }, null, 2));
  console.log(`Wrote ${directory}`);
} catch (error) {
  writeFileSync(join(directory, "results.json"), JSON.stringify({ schema: 1, error: (error as Error).message, modelStarts, results }, null, 2));
  await halogen.stopOwned().catch(() => undefined);
  throw error;
}
