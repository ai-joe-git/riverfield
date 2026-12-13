// Riverfield's native Halogen writer resolution and the shared text/JSON request surface.
// The HTTP client itself lives in workspace-writer.ts; this module only turns a verified
// Halogen status into the existing WorkspaceWriter contract and records compact receipts.
import { validateWorkspaceWriter, writerHash, writerSamplingKeys, writeWorkspaceCompletion,
  type WorkspaceWriter, type WriterReceipt, type WriterReference } from "./workspace-writer.ts";
import type { FileValue } from "./runner.ts";
import type { HalogenRuntime, HalogenStatus } from "./halogen-runtime.ts";
import { qwen4RequestParameters, type Qwen4QualityProfile } from "./qwen4-quality.ts";

/** Native Halogen is opt-out; a missing/invalid BlackRiver selection is reported by the
 *  runtime and never silently replaced by a different checkpoint. */
export function localWriterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !["0", "false", "no", "off"].includes(String(env.RIVERFIELD_HALOGEN ?? "1").toLowerCase());
}

export type LocalWriterReceipt = {
  backend: string;
  model: string;
  runtimeVersion?: string;
  systemSha256: string;
  userSha256: string;
  finalPromptSha256: string;
  references: WriterReference[];
  requestParameters: Record<string, unknown>;
  contextPolicy: "fresh-system+user";
  cachePolicy?: string;
  cacheKey?: string;
  differences: string[];
  finishReason?: string;
  usage?: unknown;
  timings?: unknown;
  cachedTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  answerTokens?: number;
};

export function workspaceWriterFromHalogen(status: HalogenStatus): WorkspaceWriter | null {
  if (!status.ready || !status.identity.ok) return null;
  const health = status.health;
  const supported = new Set(health?.sampling?.implemented ?? []);
  const sampling = writerSamplingKeys.filter((key) => supported.has(key));
  const entry = status.models?.data?.[0];
  return validateWorkspaceWriter({
    baseUrl: `${status.config.apiBase}/v1`,
    model: status.model,
    vision: status.vision || entry?.architecture?.input_modalities?.includes("image") === true,
    backend: "halogen",
    sampling: sampling.length ? sampling : ["temperature", "top_p"],
    enableThinking: Array.isArray(health?.supported) && health.supported.includes("enable_thinking"),
    noStore: false,
    tokenCap: Number(health?.max_tokens_cap || entry?.max_tokens_cap || status.config.context),
    runtimeVersion: status.runtimeVersion,
    reasoningNone: Array.isArray(health?.reasoning_effort_values) && health.reasoning_effort_values.includes("none"),
  });
}

export async function resolveLocalWriter(runtime: HalogenRuntime): Promise<WorkspaceWriter | null> {
  try {
    return workspaceWriterFromHalogen(await runtime.status());
  } catch {
    return null;
  }
}

export function hasNativeVideo(values: Record<string, unknown>): boolean {
  return ["video1", "video2", "video3"].some((slot) => values[slot] !== undefined && values[slot] !== null && values[slot] !== "");
}

/** The prompt-enhancer family is validated for H3 first. LTX uses the same writer contract but
 *  its own specialized prompts, so it stays behind an explicit flag until its A/B is recorded. */
export function localPromptFamilyEnabled(appId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (appId === "prompt-enhancer") return true;
  if (appId === "ltx-prompt-generator") return !["0", "false", "no", "off"].includes(String(env.RIVERFIELD_HALOGEN_LTX ?? "1").toLowerCase());
  return false;
}

/** Standalone text-only prompt writers. Director segments are handled by the caller because a
 *  mixed timeline keeps ComfyUI for video references. */
export function localPromptEnhancerEligible(appId: string, values: Record<string, unknown>): boolean {
  return localPromptFamilyEnabled(appId)
    // An explicit ComfyUI selection must reach the installed native Qwen3.8 graph; it is the
    // canonical working workflow, not a fallback. Halogen remains the default comparison path.
    && values.writer_backend !== "comfyui"
    && typeof values.prompt_mode === "string" && values.prompt_mode.length > 0
    && typeof values.prompt === "string" && values.prompt.trim().length > 0
    && !hasNativeVideo(values);
}

export function localWriterCacheKey(appId: string, mode: string, system: string): string {
  return `riverfield:${appId}:${mode}:${writerHash(system).slice(0, 16)}`;
}

export function compactWriterReceipt(receipt: WriterReceipt): LocalWriterReceipt {
  const raw = receipt.rawResponse as { usage?: unknown; timings?: unknown; choices?: Array<{ finish_reason?: string }> } | null | undefined;
  const usage = raw?.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } } | undefined;
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
  const finishReason = raw?.choices?.[0]?.finish_reason;
  return {
    backend: receipt.backend,
    model: receipt.model,
    ...(receipt.runtimeVersion ? { runtimeVersion: receipt.runtimeVersion } : {}),
    systemSha256: receipt.systemSha256,
    userSha256: writerHash(receipt.userMessage),
    finalPromptSha256: receipt.finalPromptSha256,
    references: receipt.references,
    requestParameters: receipt.requestParameters,
    contextPolicy: "fresh-system+user",
    ...(typeof receipt.requestParameters.prompt_cache_policy === "string" ? { cachePolicy: receipt.requestParameters.prompt_cache_policy } : {}),
    ...(receipt.promptCacheKey ? { cacheKey: receipt.promptCacheKey } : {}),
    ...(finishReason ? { finishReason } : {}),
    differences: receipt.differences,
    ...(raw?.usage !== undefined ? { usage: raw.usage } : {}),
    ...(raw?.timings !== undefined ? { timings: raw.timings } : {}),
    ...(usage?.prompt_tokens !== undefined ? { promptTokens: usage.prompt_tokens } : {}),
    ...(usage?.completion_tokens !== undefined ? { completionTokens: usage.completion_tokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(usage?.completion_tokens !== undefined && reasoningTokens !== undefined ? { answerTokens: Math.max(0, usage.completion_tokens - reasoningTokens) } : {}),
    ...(usage?.prompt_tokens_details?.cached_tokens !== undefined ? { cachedTokens: usage.prompt_tokens_details.cached_tokens } : {}),
  };
}

export type LocalTextInput = {
  system: string;
  prompt: string;
  images?: FileValue[];
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  seed?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  thinking?: boolean;
  /** Official Qwen4 thinking profile; replaces the legacy sampling/thinking fields. */
  quality?: Qwen4QualityProfile;
  responseFormat?: Record<string, unknown>;
  cachePolicy?: "default" | "no_store";
  imagesFirst?: boolean;
  promptCacheKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** A general text completion on the same local writer contract. Future intelligence tasks
 *  call this instead of carrying their own OpenAI HTTP client. */
export async function localText(writer: WorkspaceWriter, input: LocalTextInput,
  request: typeof fetch = fetch): Promise<{ text: string; rawResponse: any; choice: any; receipt: LocalWriterReceipt }> {
  const parameters: Record<string, unknown> = input.quality
    ? {
        ...qwen4RequestParameters(input.quality),
        ...(input.responseFormat ? { response_format: input.responseFormat } : {}),
        ...(input.cachePolicy ? { prompt_cache_policy: input.cachePolicy } : {}),
      }
    : {
        stream: false,
        max_tokens: input.maxTokens ?? writer.tokenCap ?? 4096,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.topP !== undefined ? { top_p: input.topP } : {}),
        ...(input.topK !== undefined ? { top_k: input.topK } : {}),
        ...(input.minP !== undefined ? { min_p: input.minP } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
        ...(input.presencePenalty !== undefined ? { presence_penalty: input.presencePenalty } : {}),
        ...(input.repetitionPenalty !== undefined ? { repetition_penalty: input.repetitionPenalty } : {}),
        ...(input.thinking !== undefined && writer.enableThinking ? { enable_thinking: input.thinking } : {}),
        ...(input.thinking === false && writer.reasoningNone ? { reasoning_effort: "none" } : {}),
        ...(input.responseFormat ? { response_format: input.responseFormat } : {}),
        ...(input.cachePolicy ? { prompt_cache_policy: input.cachePolicy } : {}),
      };
  const result = await writeWorkspaceCompletion(writer, {
    system: input.system,
    prompt: input.prompt,
    images: input.images ?? [],
    requestParameters: parameters,
    signal: input.signal,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : input.quality ? { timeoutMs: 30 * 60_000 } : {}),
    imagesFirst: input.imagesFirst,
    promptCacheKey: input.promptCacheKey,
  }, request);
  const text = String(result.choice?.message?.content ?? "");
  const raw = result.rawResponse as { usage?: any; timings?: any } | null | undefined;
  const usage = raw?.usage;
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
  return {
    text, rawResponse: result.rawResponse, choice: result.choice,
    receipt: {
      backend: writer.backend ?? "openai-compatible", model: writer.model,
      ...(writer.runtimeVersion ? { runtimeVersion: writer.runtimeVersion } : {}),
      systemSha256: writerHash(input.system), userSha256: writerHash(input.prompt), finalPromptSha256: writerHash(text),
      references: (input.images ?? []).map((image, index) => ({ slot: `image${index + 1}`, kind: "image" as const, sha256: writerHash(image.bytes) })),
      requestParameters: parameters, contextPolicy: "fresh-system+user",
      ...(input.cachePolicy ? { cachePolicy: input.cachePolicy } : {}),
      ...(input.promptCacheKey ? { cacheKey: input.promptCacheKey } : {}),
      ...(typeof result.choice?.finish_reason === "string" ? { finishReason: result.choice.finish_reason } : {}),
      differences: [],
      ...(raw?.usage !== undefined ? { usage: raw.usage } : {}),
      ...(raw?.timings !== undefined ? { timings: raw.timings } : {}),
      ...(Number.isFinite(usage?.prompt_tokens) ? { promptTokens: Number(usage.prompt_tokens) } : {}),
      ...(Number.isFinite(usage?.completion_tokens) ? { completionTokens: Number(usage.completion_tokens) } : {}),
      ...(Number.isFinite(reasoningTokens) ? { reasoningTokens: Number(reasoningTokens) } : {}),
      ...(Number.isFinite(usage?.completion_tokens) && Number.isFinite(reasoningTokens)
        ? { answerTokens: Math.max(0, Number(usage.completion_tokens) - Number(reasoningTokens)) } : {}),
      ...(Number.isFinite(usage?.prompt_tokens_details?.cached_tokens) ? { cachedTokens: Number(usage.prompt_tokens_details.cached_tokens) } : {}),
    },
  };
}

export async function localJson(writer: WorkspaceWriter, input: LocalTextInput & {
  schema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
}, request: typeof fetch = fetch): Promise<{ value: unknown; text: string; rawResponse: any }> {
  const responseFormat = input.schema
    ? { type: "json_schema", json_schema: { name: input.schema.name, schema: input.schema.schema, strict: input.schema.strict !== false } }
    : { type: "json_object" };
  const result = await localText(writer, { ...input, responseFormat }, request);
  try {
    return { value: JSON.parse(result.text), text: result.text, rawResponse: result.rawResponse };
  } catch (error) {
    throw new Error(`The local writer returned invalid JSON: ${(error as Error).message}`);
  }
}
