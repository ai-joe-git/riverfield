// Focused SFX A/B: original Stable Audio 3 prompt path against the native Halogen prompt path,
// with identical audio settings. Qwen4 cannot hear the generated audio, so the reviewer judges
// the prompt only; the audio files and objective measurements are saved for a human/audio pass.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { applyInputs, resolveValues, Runner, type Values } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { localText, resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile, qwen4RequestParameters } from "../server/qwen4-quality.ts";
import { writeWorkspaceCompletion } from "../server/workspace-writer.ts";
import { imageTextBranch, imageTextOutput, imageTextPrompt, rewireImageTextBranch } from "../server/image-text-branches.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

const run = promisify(execFile);
const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const apps = loadRegistry(root).apps;
const app = apps.find((row) => row.id === "sfx")!;
const branch = imageTextBranch("sfx")!;
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "docs", "validation", "halogen-image-ab", `sfx-${stamp}`);
mkdirSync(directory, { recursive: true });

const description = "Rain hammering a tin roof over a quiet attic, close and dry, with slow distant thunder rolling after each gust, a faint wooden creak and water dripping into a metal bucket; no music, no voices.";
const values: Values = { description, category: "SFX", seconds: 8, reprompt: true, seed: 20261213 };
const requirements = ["heavy rain on a tin roof", "close, dry rain texture", "distant slow thunder", "wooden creak and water dripping into a metal bucket", "no music", "no voices", "eight seconds"];

function graphFor(): Record<string, any> {
  const graph = JSON.parse(readFileSync(app.workflowPath!, "utf8")) as Record<string, any>;
  applyInputs(app, resolveValues(app, values), {
    json: graph,
    setInput(node, field, value) { graph[node].inputs = { ...(graph[node].inputs ?? {}), [field]: value }; },
  }, (file) => `asset:${sha(file.bytes).slice(0, 16)}`);
  return graph;
}

async function comfyHistoryText(jobId: string): Promise<string> {
  try {
    const response = await fetch(`http://127.0.0.1:8189/history/${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return "";
    const body = await response.json() as Record<string, { outputs?: Record<string, { text?: string[] }> }>;
    return Object.values(body[jobId]?.outputs ?? {}).flatMap((output) => output.text ?? []).join("\n").trim();
  } catch { return ""; }
}

async function metrics(path: string) {
  try {
    const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration,bit_rate", "-show_entries", "stream=sample_rate,channels", "-of", "json", path]);
    const info = JSON.parse(probe.stdout) as { format?: Record<string, string>; streams?: Array<Record<string, unknown>> };
    const stats = await run("ffmpeg", ["-hide_banner", "-i", path, "-af", "astats=metadata=1:reset=0", "-f", "null", "-"]);
    const rms = /RMS level dB:\s*(-?[\d.]+)/.exec(stats.stderr)?.[1] ?? null;
    const peak = /Peak level dB:\s*(-?[\d.]+)/.exec(stats.stderr)?.[1] ?? null;
    return { duration: Number(info.format?.duration ?? 0), bitRate: Number(info.format?.bit_rate ?? 0),
      sampleRate: Number(info.streams?.[0]?.sample_rate ?? 0), channels: Number(info.streams?.[0]?.channels ?? 0), rmsDb: rms ? Number(rms) : null, peakDb: peak ? Number(peak) : null };
  } catch { return null; }
}

async function render(label: string, transform?: (graph: Record<string, any>) => void) {
  const started = performance.now();
  let submitted: Record<string, any> | null = null;
  const job = await runner.submit(app, values, undefined, (graph) => {
    submitted = graph as Record<string, any>;
    transform?.(submitted);
  });
  await job.wait();
  if (job.status !== "succeeded") throw new Error(`sfx ${label} ended ${job.status}: ${job.error?.message ?? "unknown"}`);
  const files: string[] = [];
  for (const output of job.outputs) {
    if (output.type === "audio" || output.contentType?.startsWith("audio/")) {
      const name = `${label}-${output.name}`;
      await output.toFile(join(directory, name));
      files.push(name);
    }
  }
  const prompt = await comfyHistoryText(job.id);
  return { label, totalMs: performance.now() - started, files, prompt, graph: submitted!, graphSha256: submitted ? sha(JSON.stringify(submitted)) : null,
    metrics: files[0] ? await metrics(join(directory, files[0])) : null, mediaSha256: files.map((file) => ({ file, sha256: sha(readFileSync(join(directory, file))) })) };
}

const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

const rows: Record<string, unknown> = { family: "sfx", directory, description, requirements, settings: values };
let release: (() => Promise<void>) | null = null;
try {
  await runner.ping();
  release = await acquireTextPhase(runner, { staysResident: false, signal: AbortSignal.timeout(180_000) });
  await halogen.ensure();
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  const prompt = imageTextPrompt(graphFor(), branch);
  const textStarted = performance.now();
  const generated = await writeWorkspaceCompletion(writer, { system: prompt.system, prompt: prompt.user, images: [],
    requestParameters: qwen4RequestParameters(qwen4Profile("sfx")), timeoutMs: 30 * 60_000 });
  const nativePrompt = imageTextOutput(branch, String(generated.choice?.message?.content ?? ""));
  const textMs = performance.now() - textStarted;
  writeFileSync(join(directory, "native.prompt.txt"), nativePrompt, "utf8");
  rows.nativePrompt = { prompt: nativePrompt, promptSource: branch.promptSource, systemSha256: sha(prompt.system), userSha256: sha(prompt.user),
    textMs, requestParameters: qwen4RequestParameters(qwen4Profile("sfx")), references: [] };
  await release(); release = null;
  await halogen.stopOwned().catch(() => undefined);

  const original = await render("original", (graph) => {
    const switchNode = branch.evidenceNode ?? branch.toggle.node;
    graph["riverfield_evidence_text"] = { class_type: "PreviewAny", inputs: { source: [switchNode, 0] } };
  });
  writeFileSync(join(directory, "original.prompt.txt"), original.prompt, "utf8");
  rows.original = { prompt: original.prompt || null, graphSha256: original.graphSha256, totalMs: original.totalMs, files: original.files, metrics: original.metrics, mediaSha256: original.mediaSha256 };
  const native = await render("native", (graph) => rewireImageTextBranch(graph, branch, nativePrompt));
  rows.native = { graphSha256: native.graphSha256, totalMs: native.totalMs, files: native.files, metrics: native.metrics, mediaSha256: native.mediaSha256 };
  rows.endToEnd = { originalMs: original.totalMs, nativeMs: textMs + native.totalMs, textMs, renderMs: native.totalMs };

  release = await acquireTextPhase(runner, { staysResident: false, signal: AbortSignal.timeout(180_000) });
  await halogen.ensure();
  const reviewer = await resolveLocalWriter(halogen);
  if (!reviewer) throw new Error("Halogen did not expose the reviewer writer.");
  const system = `You are an independent sound-design prompt reviewer. You cannot hear the audio; judge only the supplied text prompt against the production description. Return one JSON object: {"semantic_fidelity":1-5,"coverage":1-5,"blocking":true|false,"defects":[{"severity":"blocking|warning","description":"..."}],"reasons":["..."]}. Be strict about required sounds and forbidden content.`;
  const review = async (candidate: string, text: string) => {
    const result = await localText(reviewer, { system, prompt: `DESCRIPTION:\n${description}\n\nREQUIRED:\n${requirements.map((row) => `- ${row}`).join("\\n")}\n\nCANDIDATE ${candidate} PROMPT:\n${text || "(missing)"}`, images: [], quality: qwen4Profile("comparison") });
    let parsed: any = null;
    try { parsed = JSON.parse(result.text.slice(result.text.indexOf("{"), result.text.lastIndexOf("}") + 1)); } catch { parsed = null; }
    writeFileSync(join(directory, `review-${candidate}.json`), result.text, "utf8");
    return { candidate, parsed, reasoningTokens: result.receipt?.reasoningTokens ?? null, answerTokens: result.receipt?.answerTokens ?? null };
  };
  rows.reviews = [await review("original", original.prompt), await review("native", nativePrompt)];
} finally {
  if (release) await release().catch(() => undefined);
  await halogen.stopOwned().catch(() => undefined);
}

writeFileSync(join(directory, "results.json"), JSON.stringify(rows, null, 2));
console.log(JSON.stringify({ directory, nativeTextMs: (rows.nativePrompt as any)?.textMs, original: rows.original, native: rows.native, reviews: rows.reviews }, null, 2));
