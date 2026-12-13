// Native Halogen completion for the Studio writer family.
//
// The installed studio-writer app still owns every mode's exact system prompt and output
// contract. This adapter resolves the local writer at execution time: it never captures an
// unavailable backend during server initialization and it never falls back to a ComfyUI
// autoregressive model. A missing configuration, disabled Halogen or identity mismatch is an
// explicit HALOGEN_UNAVAILABLE failure.
import { existsSync, readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import type { App } from "./registry.ts";
import type { Runner } from "./runner.ts";
import { comfyWorkerStaysResident } from "./comfy-mode.ts";
import { acquireTextPhase } from "./text-phase.ts";
import { HalogenRuntime } from "./halogen-runtime.ts";
import { localText, localWriterEnabled, resolveLocalWriter, type LocalWriterReceipt } from "./local-writer.ts";
import { writeWorkspacePrompt, writerHash, type WriterReceipt } from "./workspace-writer.ts";
import { qwen4OutputChars, qwen4Profile, type Qwen4TaskClass } from "./qwen4-quality.ts";
import type { StudioWriteMode } from "./studio-writer.ts";
import type { StudioCompletion, StudioIntelligenceReceipt, StudioIntelligenceTask } from "./studio-intelligence.ts";

export type LocalStudioComplete = (request: {
  mode: StudioWriteMode; prompt: string; maxTokens?: number; model?: string; signal?: AbortSignal;
}) => Promise<StudioCompletion>;

export type LocalStudioText = (request: {
  task: StudioIntelligenceTask; system: string; prompt: string; maxTokens?: number; images?: string[]; signal?: AbortSignal;
}) => Promise<StudioCompletion>;

/** Fail closed with an actionable diagnosis. This is deliberately not a boolean probe. */
export function assertStudioHalogen(halogen: HalogenRuntime): void {
  if (!localWriterEnabled())
    throw new Error("HALOGEN_UNAVAILABLE: RIVERFIELD_HALOGEN is disabled. Autonomous Studio intelligence requires the persistent Halogen writer.");
  const studioSetting = String(process.env.RIVERFIELD_HALOGEN_STUDIO ?? "").toLowerCase();
  if (["0", "false", "no", "off", "legacy"].includes(studioSetting))
    throw new Error("HALOGEN_UNAVAILABLE: RIVERFIELD_HALOGEN_STUDIO is explicitly disabled. Remove it or set it to 1; legacy ComfyUI Studio writers are not a fallback.");
  const error = halogen.configurationError();
  if (error)
    throw new Error(`HALOGEN_UNAVAILABLE: the managed Halogen launch configuration is invalid: ${error}. Repair BlackRiver's owned launch selection; the Studio did not fall back to ComfyUI.`);
}

function duration(started: number) { return Math.max(0, Math.round((performance.now() - started) * 10) / 10); }

function receiptFromWriter(receipt: WriterReceipt, task: StudioIntelligenceTask, started: number): StudioIntelligenceReceipt {
  const raw = receipt.rawResponse as { usage?: any; choices?: Array<{ finish_reason?: string }> } | null | undefined;
  const usage = raw?.usage;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  return {
    task, backend: receipt.backend, model: receipt.model,
    ...(receipt.runtimeVersion ? { runtimeVersion: receipt.runtimeVersion } : {}),
    at: new Date().toISOString(), ms: duration(started),
    systemSha256: receipt.systemSha256, userSha256: writerHash(receipt.userMessage),
    ...(Number.isFinite(usage?.prompt_tokens) ? { promptTokens: Number(usage.prompt_tokens) } : {}),
    ...(Number.isFinite(usage?.completion_tokens) ? { completionTokens: Number(usage.completion_tokens) } : {}),
    ...(Number.isFinite(reasoning) ? { reasoningTokens: Number(reasoning) } : {}),
    ...(Number.isFinite(usage?.completion_tokens) && Number.isFinite(reasoning)
      ? { answerTokens: Math.max(0, Number(usage.completion_tokens) - Number(reasoning)) } : {}),
    ...(raw?.choices?.[0]?.finish_reason ? { finishReason: raw.choices[0].finish_reason } : {}),
    requestParameters: receipt.requestParameters,
    references: receipt.references.map((reference) => ({ slot: reference.slot, sha256: reference.sha256 })),
  };
}

function receiptFromLocal(receipt: LocalWriterReceipt, task: StudioIntelligenceTask, started: number): StudioIntelligenceReceipt {
  return {
    task, backend: receipt.backend, model: receipt.model,
    ...(receipt.runtimeVersion ? { runtimeVersion: receipt.runtimeVersion } : {}),
    at: new Date().toISOString(), ms: duration(started),
    systemSha256: receipt.systemSha256, userSha256: receipt.userSha256,
    ...(receipt.promptTokens !== undefined ? { promptTokens: receipt.promptTokens } : {}),
    ...(receipt.completionTokens !== undefined ? { completionTokens: receipt.completionTokens } : {}),
    ...(receipt.reasoningTokens !== undefined ? { reasoningTokens: receipt.reasoningTokens } : {}),
    ...(receipt.answerTokens !== undefined ? { answerTokens: receipt.answerTokens } : {}),
    ...(receipt.finishReason ? { finishReason: receipt.finishReason } : {}),
    requestParameters: receipt.requestParameters,
    references: receipt.references.map((reference) => ({ slot: reference.slot, sha256: reference.sha256 })),
  };
}

const MODE_TASK: Record<StudioWriteMode, StudioIntelligenceTask> = {
  outline: "screenplay_outline", outline_silent: "screenplay_outline",
  repair: "screenplay_repair", revise: "screenplay_revise",
  design: "production_design", design_qa: "production_design_qa",
  design_adjudicate: "design_adjudicate", design_patch: "design_patch",
};

const TASK_CLASS: Record<StudioIntelligenceTask, Qwen4TaskClass> = {
  style_direction: "studio", production_design: "studio", production_design_qa: "studio-review",
  design_adjudicate: "studio-review", design_patch: "studio-review", screenplay_outline: "studio",
  screenplay_repair: "studio-repair", screenplay_revise: "studio-repair", creative_plan: "studio",
  identity_bootstrap: "studio",
  h3_prompt: "prompt-writer",
  asset_analysis: "observer", qa_observation: "visual", reference_qa: "reference-qa",
  comparison: "comparison", continuity: "continuity",
};

function imageFile(path: string) {
  const bytes = readFileSync(path);
  const extension = extname(path).toLowerCase();
  return { bytes: new Uint8Array(bytes), name: basename(path),
    type: extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : extension === ".webp" ? "image/webp" : "image/png" };
}

export function createLocalStudioComplete({ halogen, runner, app }: {
  halogen: HalogenRuntime; runner: Runner; app: App;
}): LocalStudioComplete {
  return async (request) => {
    if (!app) throw new Error("HALOGEN_UNAVAILABLE: the studio-writer app is not installed.");
    const started = performance.now();
    assertStudioHalogen(halogen);
    const release = await acquireTextPhase(runner, { signal: request.signal, staysResident: comfyWorkerStaysResident() });
    try {
      await halogen.ensure(request.signal);
      const writer = await resolveLocalWriter(halogen);
      if (!writer) throw new Error("HALOGEN_UNAVAILABLE: Halogen is not serving the validated Qwen4 writer. The Studio did not fall back to ComfyUI.");
      const task = MODE_TASK[request.mode];
      const quality = qwen4Profile(task === "production_design" || task === "screenplay_outline" ? "studio"
        : task === "screenplay_repair" || task === "screenplay_revise" ? "studio-repair" : "studio-review");
      const receipts: WriterReceipt[] = [];
      const text = await writeWorkspacePrompt(writer, app, {
        mode: request.mode, prompt: request.prompt, media: {}, quality, maxChars: qwen4OutputChars(quality),
        signal: request.signal,
        audit: { segment: 1, brief: request.prompt, references: [], save: (receipt) => receipts.push(receipt) },
      });
      return { text, receipt: receiptFromWriter(receipts[0]!, task, started) };
    } finally {
      await release().catch(() => undefined);
    }
  };
}

/** Exact system/user prompt execution for tasks that are not a studio-writer mode. */
export function createLocalStudioText({ halogen, runner }: { halogen: HalogenRuntime; runner: Runner }): LocalStudioText {
  return async (request) => {
    const started = performance.now();
    assertStudioHalogen(halogen);
    const images = (request.images ?? []).filter((path) => existsSync(path)).map(imageFile);
    const release = await acquireTextPhase(runner, { signal: request.signal, staysResident: comfyWorkerStaysResident() });
    try {
      await halogen.ensure(request.signal);
      const writer = await resolveLocalWriter(halogen);
      if (!writer) throw new Error("HALOGEN_UNAVAILABLE: Halogen is not serving the validated Qwen4 writer. The Studio did not fall back to ComfyUI.");
      const quality = qwen4Profile(TASK_CLASS[request.task]);
      const result = await localText(writer, {
        system: request.system, prompt: request.prompt, images, quality,
        imagesFirst: images.length > 0, signal: request.signal,
      });
      return { text: result.text, receipt: receiptFromLocal(result.receipt, request.task, started) };
    } finally {
      await release().catch(() => undefined);
    }
  };
}
