// Text-only compatibility pass for the migrated image/audio prompt branches. It runs each
// branch's exact system and user prompt on Halogen, applies the branch's output contract, and
// never submits an image or audio render.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { applyInputs, isFileValue, resolveValues, Runner, type FileValue, type Values } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile, qwen4RequestParameters } from "../server/qwen4-quality.ts";
import { writeWorkspaceCompletion } from "../server/workspace-writer.ts";
import { IMAGE_TEXT_BRANCHES, imageTextOutput, imageTextPrompt, type ImageTextBranch } from "../server/image-text-branches.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

const root = repoRoot();
const apps = loadRegistry(repoRoot()).apps;
const runner = new Runner();
const halogen = new HalogenRuntime();
const reference = readFileSync(join(root, "out/media/suite404-official/Akari_Character_Sheet.png"));
const referenceFile = (name: string): FileValue => ({ bytes: new Uint8Array(reference), name, type: "image/png" });
const brief = "A quiet morning kitchen with a copper kettle on a wooden table, soft window light, a small ceramic cup, realistic materials and a calm, warm mood.";
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const directory = join(root, "docs", "validation", "qwen4-quality", "image-branches");
mkdirSync(directory, { recursive: true });

function prepared(app: (typeof apps)[number]): { graph: Record<string, any>; values: Values } {
  const graph = JSON.parse(readFileSync(app.workflowPath!, "utf8")) as Record<string, any>;
  const values: Values = Object.fromEntries(app.inputs.filter((input) => input.default !== undefined).map((input) => [input.id, input.default]));
  for (const input of app.inputs) {
    if (values[input.id] !== undefined || !input.required) continue;
    if (input.type === "image") values[input.id] = referenceFile(`${input.id}.png`);
    else if (input.type === "toggle") values[input.id] = true;
    else if (input.options?.length) values[input.id] = input.options[0].value;
    else if (input.type === "number") values[input.id] = 1;
    else values[input.id] = brief;
  }
  if (app.inputs.some((input) => input.id === "prompt")) values.prompt = brief;
  if (app.inputs.some((input) => input.id === "description")) values.description = "A short, warm coffee-shop ambience with cups, a quiet room and a soft door bell.";
  applyInputs(app, resolveValues(app, values), {
    json: graph,
    setInput(node, field, value) { graph[node].inputs = { ...(graph[node].inputs ?? {}), [field]: value }; },
  }, () => "asset");
  return { graph, values };
}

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
  for (const [id, branch] of Object.entries(IMAGE_TEXT_BRANCHES) as Array<[string, ImageTextBranch]>) {
    const app = apps.find((row) => row.id === id);
    if (!app?.workflowPath) continue;
    const { graph, values } = prepared(app);
    let prompt: { system: string; user: string };
    try { prompt = imageTextPrompt(graph, branch); }
    catch (error) { rows.push({ app: id, family: branch.family, accepted: false, error: (error as Error).message }); continue; }
    const images = (branch.media ?? []).map((input) => values[input]).filter(isFileValue);
    const quality = qwen4Profile(branch.family === "sfx" ? "sfx" : "image-prompt");
    const started = performance.now();
    let raw: any = null;
    try {
      const result = await writeWorkspaceCompletion(writer, {
        system: prompt.system, prompt: prompt.user, images, requestParameters: qwen4RequestParameters(quality),
        imagesFirst: images.length > 0, timeoutMs: 30 * 60_000,
      });
      raw = result.rawResponse;
      const text = imageTextOutput(branch, String(result.choice?.message?.content ?? ""));
      rows.push({ app: id, family: branch.family, accepted: true, totalMs: performance.now() - started, text,
        systemSha256: sha(prompt.system), userSha256: sha(prompt.user), systemChars: prompt.system.length, userChars: prompt.user.length,
        images: images.map((image) => sha(image.bytes)), extract: branch.extract.kind,
        reasoningTokens: raw?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        answerTokens: raw?.usage?.completion_tokens !== undefined && raw?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? raw.usage.completion_tokens - raw.usage.completion_tokens_details.reasoning_tokens : null,
        finishReason: raw?.choices?.[0]?.finish_reason ?? null });
      writeFileSync(join(directory, `${id}.txt`), text, "utf8");
    } catch (error) {
      rows.push({ app: id, family: branch.family, accepted: false, totalMs: performance.now() - started, error: (error as Error).message,
        systemChars: prompt.system.length, userChars: prompt.user.length, images: images.length });
    }
  }
  await halogen.stopOwned().catch(() => undefined);
} finally {
  if (release) await release().catch(() => undefined);
}

const report = { schema: 1, createdAt: new Date().toISOString(), briefSha256: sha(brief), results: rows };
writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
for (const row of rows)
  console.log(`${row.accepted ? "ACCEPT" : "REJECT"} ${row.app} (${row.family}): ${Math.round(Number(row.totalMs ?? 0))} ms, reasoning ${row.reasoningTokens ?? "?"}, answer ${row.answerTokens ?? "?"}${row.accepted ? `, ${String(row.text).length} chars` : `, ${row.error}`}`);
console.log(`Wrote ${directory}`);
