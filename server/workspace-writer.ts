import type { App } from "./registry.ts";
import { InputError } from "./input-error.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { applyInputs, resolveValues, type FileValue } from "./runner.ts";
import { extractRequiredDialogue, validateDialogueContract, type RequiredDialogueLine } from "./dialogue-contract.ts";
import { contractLines, type DialogueMetadata } from "./dialogue-metadata.ts";
import { qwen4OutputChars, qwen4RequestParameters, type Qwen4QualityProfile } from "./qwen4-quality.ts";

export const writerSamplingKeys = ["temperature", "top_k", "top_p", "min_p", "repetition_penalty", "presence_penalty", "seed"] as const;
type SamplingKey = typeof writerSamplingKeys[number];
export type WorkspaceWriter = {
  baseUrl: string; model: string; vision?: boolean; reasoningNone?: boolean;
  backend?: "halogen" | "llama.cpp"; sampling?: SamplingKey[];
  enableThinking?: boolean; noStore?: boolean; tokenCap?: number; runtimeVersion?: string;
};
type NativeWriter = {
  app: string; node: string; mode: string; system: string;
  sampling: Record<SamplingKey, number>; sample: boolean; maxTokens: number; thinking: boolean; defaultTemplate: boolean;
  /** TextGenerateV2 `mtp`: auto | off | a pinned depth/tree mode. */
  mtp: unknown;
  nativeModel: unknown;
};
export type WriterReference = { slot: string; assetId?: string; sha256: string; kind: "image" | "audio" };
export type WriterReceipt = {
  segment: number; brief: string; systemPrompt: string; systemSha256: string; userMessage: string;
  references: WriterReference[]; model: string; backend: string; runtimeVersion?: string; workflow: Omit<NativeWriter, "system">;
  requestParameters: Record<string, unknown>; promptCacheKey?: string; differences: string[]; rawResponse: unknown; finalPrompt: string; finalPromptSha256: string;
};
export function writerHash(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

export function validateWorkspaceWriter(value: unknown): WorkspaceWriter {
  const row = value as Partial<WorkspaceWriter> | undefined;
  let url: URL;
  try { url = new URL(String(row?.baseUrl || "")); }
  catch { throw new InputError("Select an active BlackRiver local writer."); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      !url.port || url.username || url.password || url.search || url.hash || !["/v1", "/v1/"].includes(url.pathname) ||
      typeof row?.model !== "string" || !row.model.trim() || row.model.length > 320 || /[\u0000-\u001f\u007f]/.test(row.model))
    throw new InputError("The writer must use the active local OpenAI-compatible engine and an exact model ID.");
  return { baseUrl: url.origin + "/v1", model: row.model, vision: row.vision === true,
    reasoningNone: row.reasoningNone === true,
    ...(row.backend === "halogen" || row.backend === "llama.cpp" ? { backend: row.backend } : {}),
    sampling: writerSamplingKeys.filter(key => Array.isArray(row.sampling) && row.sampling.includes(key)),
    enableThinking: row.enableThinking === true, noStore: row.noStore === true,
    ...(Number.isSafeInteger(row.tokenCap) && row.tokenCap! > 0 ? { tokenCap: row.tokenCap } : {}),
    ...(typeof row.runtimeVersion === "string" ? { runtimeVersion: row.runtimeVersion.slice(0, 120) } : {}),
  };
}

/** Apply the same installed manifest defaults, mode option and graph bindings as Runner.submit. */
export function resolveNativeWriter(app: App, mode: string): NativeWriter {
  const modeInput = app.inputs.find(field => field.id === "prompt_mode")
    ?? app.inputs.find(field => field.type === "select"
      && field.options?.some(option => (option.sets ?? []).some(set => set.field === "value" && /^(sys|system_prompt|enh_sys)$/.test(set.node))));
  if (!modeInput?.options?.some(option => option.value === mode))
    throw new InputError(`${app.id} does not have a native ${mode} prompt preset.`);
  const graph: NonNullable<App["graph"]> = app.workflowPath ? JSON.parse(readFileSync(app.workflowPath, "utf8")) : structuredClone(app.graph ?? {});
  if (Object.values(graph).filter(node => node.class_type === "TextGenerateV2").length !== 1)
    throw new InputError("Riverfield enhancer has no unambiguous system prompt binding.");
  applyInputs(app, resolveValues(app, { [modeInput.id]: mode, prompt: "Workspace prompt" }), {
    json: graph,
    setInput(node, field, value) {
      if (!graph[node]?.inputs) throw new InputError(`Unknown enhancer node ${node}.`);
      graph[node].inputs[field] = value;
    },
  }, file => file);
  const [node, generator] = Object.entries(graph).find(([, item]) => item.class_type === "TextGenerateV2") ?? [];
  if (!node || !generator) throw new InputError("Riverfield enhancer output is not connected to TextGenerateV2.");
  const inputs = generator.inputs;
  const link = inputs.system_prompt;
  const source = Array.isArray(link) && link[1] === 0 ? graph[String(link[0])] : undefined;
  const system = typeof link === "string" ? link
    : source && ["PrimitiveString", "PrimitiveStringMultiline"].includes(source.class_type) ? source.inputs.value : undefined;
  if (typeof system !== "string" || !system.trim()) throw new InputError("Riverfield enhancer has no supported system prompt binding.");
  if (inputs.use_default_template === false)
    throw new InputError("This enhancer disables its native template and cannot be reproduced through the Workspace chat API.");
  const sample = inputs.sampling_mode === "on";
  if (!sample && inputs.sampling_mode !== "off") throw new InputError("Unsupported native TextGenerateV2 sampling mode.");
  const seed = inputs["sampling_mode.seed"];
  const sampling = Object.fromEntries(writerSamplingKeys.map(key => {
    const value = inputs[`sampling_mode.${key}`];
    if (sample && (typeof value !== "number" || !Number.isFinite(value)))
      throw new InputError(`The installed TextGenerateV2 workflow must specify its native ${key}.`);
    return [key, value];
  })) as Record<SamplingKey, number>;
  if (sample && (!Number.isSafeInteger(seed) || Number(seed) < 0)) throw new InputError("The native seed is outside the lossless JavaScript range.");
  if (!Number.isSafeInteger(inputs.max_length) || Number(inputs.max_length) < 1) throw new InputError("Invalid native writer output limit.");
  const clip = Array.isArray(inputs.clip) ? graph[String(inputs.clip[0])] : undefined;
  return { app: app.id, node, mode, system, sampling, sample, maxTokens: Number(inputs.max_length),
    thinking: inputs.thinking === true, defaultTemplate: true, mtp: inputs.mtp ?? "auto",
    nativeModel: clip?.inputs.clip_name ?? clip?.inputs.model_name };
}

export function workspaceSystemPrompt(app: App, mode: string): string {
  return resolveNativeWriter(app, mode).system;
}

export function workspaceWriterParameters(writer: WorkspaceWriter, native: NativeWriter) {
  const differences = ["The active checkpoint, tokenizer, chat template and sampling implementation belong to the local backend. Native ComfyUI token streams and seeded output can differ."];
  const output = Math.min(native.maxTokens, writer.tokenCap ?? native.maxTokens);
  const requestParameters: Record<string, unknown> = { stream: false, max_tokens: output,
    temperature: native.sample ? native.sampling.temperature : 0 };
  if (output !== native.maxTokens) differences.push(`Runtime capped output at ${output} tokens.`);
  const supported = new Set<SamplingKey>(writer.backend === "llama.cpp" ? writerSamplingKeys : writer.sampling?.length ? writer.sampling : ["temperature", "top_p"]);
  if (native.sample) {
    for (const key of writerSamplingKeys) {
      if (supported.has(key)) requestParameters[writer.backend === "llama.cpp" && key === "repetition_penalty" ? "repeat_penalty" : key] = native.sampling[key];
      else differences.push(`${key} is not verified for this backend and was omitted.`);
    }
  }
  if (writer.backend === "llama.cpp") {
    requestParameters.cache_prompt = false;
    requestParameters.chat_template_kwargs = { enable_thinking: native.thinking };
    differences.push("The selected llama.cpp template can ignore enable_thinking. Its repetition window follows the server.");
  } else if (writer.backend === "halogen" && writer.enableThinking) {
    requestParameters.enable_thinking = native.thinking;
  }
  if (!native.thinking && writer.reasoningNone) requestParameters.reasoning_effort = "none";
  if (writer.backend === "halogen") {
    requestParameters.prompt_cache_policy = writer.noStore ? "no_store" : "default";
    if (native.mtp === "off") requestParameters.drafter = "serial";
    else if (native.mtp !== undefined && native.mtp !== "auto")
      differences.push(`Native TextGenerateV2 MTP mode ${String(native.mtp)} has no exact Halogen equivalent; the embedded adaptive MTP head is used.`);
  }
  if (!("chat_template_kwargs" in requestParameters || "enable_thinking" in requestParameters || "reasoning_effort" in requestParameters))
    differences.push("Thinking follows the active backend template because no writing-specific control was verified.");
  return { requestParameters, differences };
}

function imageMime(image: FileValue): string {
  const bytes = Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw new InputError("The local writer accepts PNG, JPEG and WebP reference images.");
}

export function validateWorkspaceImages(writer: WorkspaceWriter, images: FileValue[]) {
  if (images.length && !writer.vision) throw new InputError("The active BlackRiver writer needs image support to use these Riverfield references.");
  if (images.reduce((n, image) => n + image.bytes.byteLength, 0) > 24 * 1024 ** 2)
    throw new InputError("The reference images exceed the local writer's 24 MiB per-segment request limit.");
  return images.map(imageMime);
}

export function workspaceChatContent(writer: WorkspaceWriter, prompt: string, images: FileValue[], options: { imagesFirst?: boolean } = {}) {
  const formats = validateWorkspaceImages(writer, images);
  if (!images.length) return prompt;
  const parts = images.map((image, index) => ({ type: "image_url", image_url: { url: `data:${formats[index]};base64,${Buffer.from(image.bytes).toString("base64")}` } }));
  // The installed ComfyUI Qwen text-encoder template prepends image blocks to the user
  // text (llama_template_images). Callers that must reproduce that graph set imagesFirst.
  return options.imagesFirst
    ? [...parts, { type: "text", text: prompt }]
    : [{ type: "text", text: prompt }, ...parts];
}

export const DEFAULT_WORKSPACE_WRITER_TIMEOUT_MS = 600_000;

export function normalizeWorkspaceText(content: unknown): string {
  if (typeof content !== "string") return "";
  let text = content.replace(/^(?:\s*<think>[\s\S]*?<\/think>)+\s*/i, "").trim();
  if (/^<think>/i.test(text)) return "";
  if (/^(?:`{3,}|~{3,})/.test(text)) {
    const fenced = /^(`{3,}|~{3,})[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/.exec(text);
    if (!fenced || /^(?:`{3,}|~{3,})[ \t]*$/m.test(fenced[2])) return "";
    text = fenced[2].trim();
  }
  return text;
}

/** One OpenAI-compatible completion through the active local writer. Every Riverfield
 *  intelligence path (prompt enhancer, observer, and later analyzers) uses this request shape
 *  instead of carrying its own HTTP client. */
export async function writeWorkspaceCompletion(writer: WorkspaceWriter, input: {
  system: string; prompt: string; images: FileValue[]; requestParameters: Record<string, unknown>;
  signal?: AbortSignal; timeoutMs?: number; imagesFirst?: boolean; promptCacheKey?: string;
}, request = fetch): Promise<{ rawResponse: any; choice: any }> {
  const content = workspaceChatContent(writer, input.prompt, input.images, { imagesFirst: input.imagesFirst });
  const timeoutMs = input.timeoutMs ?? Number(process.env.RIVERFIELD_WORKSPACE_WRITER_TIMEOUT_MS || DEFAULT_WORKSPACE_WRITER_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new Error("RIVERFIELD_WORKSPACE_WRITER_TIMEOUT_MS must be a positive timeout in milliseconds.");
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  const parameters = { ...input.requestParameters };
  if (writer.backend === "halogen" && input.promptCacheKey && parameters.prompt_cache_key === undefined)
    parameters.prompt_cache_key = input.promptCacheKey;
  try {
    const response = await request(writer.baseUrl + "/chat/completions", {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ model: writer.model, ...parameters,
        messages: [{ role: "system", content: input.system }, { role: "user", content }] }),
    });
    if (!response.ok) throw new Error(`BlackRiver's local prompt writer returned HTTP ${response.status}.`);
    const rawResponse = await response.json();
    return { rawResponse, choice: rawResponse?.choices?.[0] };
  } catch (error) {
    if (timeout.aborted && !input.signal?.aborted)
      throw new Error(`BlackRiver's local prompt writer timed out after ${timeoutMs / 1000} seconds.`, { cause: error });
    throw error;
  }
}

export async function writeWorkspacePrompt(writer: WorkspaceWriter, enhancer: App, input: {
  prompt: string; mode: string; media: Record<string, unknown>; signal?: AbortSignal;
  audit?: { segment: number; brief: string; references: WriterReference[]; save: (receipt: WriterReceipt) => void };
  allowedPictures?: number;
  allowedAudios?: number;
  singleLine?: boolean;
  /** The installed ComfyUI Qwen tokenizer prepends images to the user text. */
  imagesFirst?: boolean;
  /** Per-call completeness bound. The default keeps the existing writer contract at 12,000. */
  maxChars?: number;
  /** Optional smaller output budget; never exceeds the native workflow's max_length. */
  maxTokens?: number;
  /** Deterministic family contract; returning problems rejects the prompt before downstream use. */
  validateOutput?: (text: string) => string[];
  /** Official Qwen4 thinking profile. It replaces the ComfyUI workflow's inference controls. */
  quality?: Qwen4QualityProfile;
  /** Authoritative dialogue resolved by Riverfield from the brief and the supplied media. */
  dialogue?: DialogueMetadata;
  /** One bounded repair for a format-only output-contract failure. */
  outputRepair?: (problems: string[], text: string) => string | null;
  /** Audit hook that sees the raw response before a contract rejection. */
  onResponse?: (meta: { rawResponse: any; requestParameters: Record<string, unknown>; model: string; systemSha256: string; userSha256: string }) => void;
  promptCacheKey?: string;
  /** Native H3 accepts its writer's scene formatting. Compare optional quoted words for the audit. */
  h3Dialogue?: string[];
}, request = fetch): Promise<string> {
  const { system, ...workflow } = resolveNativeWriter(enhancer, input.mode);
  const { requestParameters, differences } = workspaceWriterParameters(writer, { system, ...workflow });
  if (input.maxTokens !== undefined) {
    if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens < 1) throw new InputError("Invalid native writer token budget.");
    requestParameters.max_tokens = Math.min(Number(requestParameters.max_tokens ?? input.maxTokens), input.maxTokens);
  }
  if (input.quality) {
    Object.assign(requestParameters, qwen4RequestParameters(input.quality));
    // The embedded MTP head is the checkpoint's drafter; do not let the legacy workflow's
    // `mtp:off` mapping suppress it. Sampling quality is controlled by the Qwen4 profile.
    delete requestParameters.drafter;
    differences.push(`Qwen4 official thinking profile: reasoning_effort=${input.quality.reasoningEffort}, temperature=1.0, top_p=0.95, top_k=20, min_p=0, presence_penalty=0, repetition_penalty=1, thinking on, preserve_thinking on.`);
  }
  if (input.audit?.references.some(reference => reference.kind === "audio"))
    differences.push("The render carries standalone audio. The text writer does not receive audio bytes.");
  if (Object.keys(input.media).some(key => key.startsWith("video")))
    throw new InputError("This local writer path accepts image references. Video reference enhancement needs Riverfield's video-capable enhancer.");
  const images = Object.entries(input.media).filter(([key]) => /^image\d+$/.test(key)).sort(([a], [b]) => Number(a.slice(5)) - Number(b.slice(5))).map(([, value]) => value as FileValue);
  const maxChars = input.maxChars ?? (input.quality ? qwen4OutputChars(input.quality) : 12000);
  if (!Number.isSafeInteger(maxChars) || maxChars < 1)
    throw new Error("The writer's maximum output length must be a positive integer.");
  let prompt = input.prompt;
  let rawResponse: any = null;
  let choice: any = null;
  let text = "";
  for (let attempt = 0; ; attempt += 1) {
    const result = await writeWorkspaceCompletion(writer, {
      system, prompt, images, requestParameters, signal: input.signal,
      ...(input.quality ? { timeoutMs: 30 * 60_000 } : {}),
      imagesFirst: input.imagesFirst, promptCacheKey: input.promptCacheKey,
    }, request);
    rawResponse = result.rawResponse;
    choice = result.choice;
    input.onResponse?.({ rawResponse, requestParameters, model: writer.model, systemSha256: writerHash(system), userSha256: writerHash(prompt) });
    const normalized = normalizeWorkspaceText(choice?.message?.content);
    text = input.singleLine ? normalized.replace(/\s*\r?\n\s*/g, " ") : normalized;
    if (choice?.finish_reason === "length" || !text || text.length > maxChars)
      throw new Error(`BlackRiver's local writer did not return a complete prompt within Riverfield's ${maxChars.toLocaleString("en-US")}-character limit.`);
    validateWriterReferences(text, input.allowedPictures ?? images.length, input.allowedAudios);
    const requiredDialogue = requiredDialogueFor(input);
    const dialogue = validateDialogueContract(text, requiredDialogue);
    if (!dialogue.ok)
      throw new InputError(`The writer violated the spoken-dialogue contract: ${dialogue.problems.join("; ")}. No render was submitted.`);
    const outputProblems = input.validateOutput?.(text) ?? [];
    if (!outputProblems.length) break;
    const repair = attempt === 0 ? input.outputRepair?.(outputProblems, text) : null;
    if (!repair) throw new InputError(`The writer violated its output contract: ${outputProblems.join("; ")}. No render was submitted.`);
    differences.push(`One bounded format correction after: ${outputProblems.join("; ")}.`);
    prompt = `${input.prompt}\n\n${repair}`;
  }
  input.audit?.save({ segment: input.audit.segment, brief: input.audit.brief, systemPrompt: system, systemSha256: writerHash(system),
    userMessage: input.prompt, references: input.audit.references, model: writer.model, backend: writer.backend ?? "openai-compatible",
    runtimeVersion: writer.runtimeVersion, workflow, requestParameters,
    ...(input.promptCacheKey ? { promptCacheKey: input.promptCacheKey } : {}), differences, rawResponse,
    finalPrompt: text, finalPromptSha256: writerHash(text) });
  return text;
}

function requiredDialogueFor(input: { h3Dialogue?: string[]; dialogue?: DialogueMetadata; audit?: { brief: string } }): RequiredDialogueLine[] {
  if (input.dialogue?.cues.length) return contractLines(input.dialogue);
  if (input.h3Dialogue?.length) {
    return input.h3Dialogue.flatMap((line) => {
      const parsed = extractRequiredDialogue(`Dialogue:\n${line}`);
      if (parsed.length) return parsed;
      const match = /^(?:\[([^\]]+)\]\s*)?([\s\S]+)$/.exec(line.trim());
      return match?.[2] ? [{ text: match[2].trim(), ...(match[1] ? { language: match[1].trim() } : {}) }] : [];
    });
  }
  return extractRequiredDialogue(input.audit?.brief ?? "");
}

const leadingLanguage = /^\[[^\]\r\n]+\]\s*/;
const dialogueTag = /<d>([\s\S]*?)<\/d>/gi;

export function nativeDialogueLines(text: string): string[] {
  return [...text.matchAll(dialogueTag)].map(match => match[1].trim());
}

/** Old saved plans wrapped even raw dialogue in native tags. Reopen them as ordinary prose. */
export function plainDirectorDraft(text: string): string {
  return text.replace(dialogueTag, (_, dialogue: string) => `"${dialogue.trim().replace(leadingLanguage, "")}"`);
}

export function validateWriterReferences(text: string, pictures: number, audios?: number) {
  for (const match of text.matchAll(/<(Picture|Audio|Video)\s+(\d+)>/gi)) {
    const kind = match[1].toLowerCase();
    const limit = kind === "picture" ? pictures : kind === "audio" ? audios : 0;
    if (limit !== undefined && (Number(match[2]) < 1 || Number(match[2]) > limit))
      throw new InputError(`${match[0]} does not refer to a supplied segment reference.`);
  }
}
