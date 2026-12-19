// Mandatory H3 SuperPrompt compilation layer (exact V8 flow).
//
// MCP/execution-only H3 creative briefs are compiled with the installed V8 production flow:
// - the selected V8 system guide (node 47 Ref2VA, node 226 shared FL2VA/I2VA/T2VA)
// - the exact V8 output format + production rules from ComfyUI-Riverfield-SuperPrompt
// - the exact RiverfieldEpisodeInstructions system/user prompt construction
// - the raw Qwen3.8-27B TextGenerateV2 generator with the V8 model settings
// - the exact RiverfieldEpisodeJSON envelope parser and SimplePromptBatcher stitching
//
// There is no semantic validation, normalization, dialogue metadata, guard/rewriter, repair or
// retry. The generated V8 production envelope is stitched and passed through unchanged.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { App, Input, Model } from "./registry.ts";
import type { FileValue, Runner } from "./runner.ts";
import { InputError } from "./input-error.ts";
import {
  H3_GUIDE_T2VA, H3_GUIDE_T2VA_SHA256, H3_GUIDE_REF2VA, H3_GUIDE_REF2VA_SHA256,
  H3_GUIDE_NODE_FL2VA_I2V, H3_GUIDE_NODE_REF2VA,
  H3_OUTPUT_FORMAT_SHA256,
  H3_PRODUCTION_RULES, H3_PRODUCTION_RULES_SHA256, SUPERPROMPT_CONTRACT_SHA256,
  SUPERPROMPT_SOURCE,
} from "./superprompt-guides.ts";

export const COMPILER_IMPLEMENTATION = "riverfield-superprompt-compiler";
export const COMPILER_VERSION = "1.0.0";
export const COMPILER_GUIDE_VERSION = `${SUPERPROMPT_SOURCE.name} v${SUPERPROMPT_SOURCE.version} / ${SUPERPROMPT_SOURCE.workflow}`;
export const COMPILER_MODEL = "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors";
export const COMPILER_MAX_OUTPUT_TOKENS = 8192;
export const COMPILER_FPS = 24;
export const COMPILER_REQUEST_PARAMETERS = {
  sampling_mode: "on", temperature: 0.7, top_k: 64, top_p: 0.95, min_p: 0.05,
  repetition_penalty: 1.05, presence_penalty: 0, seed: 0, thinking: false,
  use_default_template: true, mtp: "auto", max_length: COMPILER_MAX_OUTPUT_TOKENS,
} as const;

export type H3CompilerMode = "ref2va" | "t2va" | "i2va" | "fl2va" | "l2va";
const MODE_LABEL: Record<H3CompilerMode, string> = {
  ref2va: "Ref2VA", t2va: "T2VA", i2va: "I2VA", fl2va: "FL2VA", l2va: "L2VA",
};

const REF2VA_MODE_TEXT = "REF2VA: use the supplied image references and the guide's real subject labels. "
  + "In prepend preserve the shared subject_definitions, summary and retention_analysis, then open detailed_description: for the segment timeline. "
  + "Use the actual provided reference mappings; do not invent reference assets. Include recurring character voice identities.";
const SHARED_MODE_TEXT = "T2VA (FL2VA model, no new reference images): begin prepend with integrated_multimodal_description: "
  + "then the art direction, world and character descriptions. Do not invent image alignment instructions or reference placeholders.";

export type CompilerReference = {
  slot: string;
  asset_id?: string;
  production_id?: string;
  label?: string;
  kind?: "image" | "video" | "audio" | string;
  sha256: string;
  bytes: number;
  order?: number;
};

export type CompilationRequest = {
  mode: H3CompilerMode;
  brief: string;
  seconds: number;
  frames: number;
  references: CompilerReference[];
};

export type CompilationRecord = {
  schema: "riverfield-prompt-compilation-v1";
  compiler: {
    id: "superprompt-h3";
    implementation: typeof COMPILER_IMPLEMENTATION;
    version: typeof COMPILER_VERSION;
    source: typeof SUPERPROMPT_SOURCE;
    guide_version: typeof COMPILER_GUIDE_VERSION;
    mode: H3CompilerMode;
    guide_node: typeof H3_GUIDE_NODE_REF2VA | typeof H3_GUIDE_NODE_FL2VA_I2V;
    system_prompt_sha256: string;
    native_guide_sha256: string;
    production_rules_sha256: string;
    output_format_sha256: string;
    contract_sha256: string;
    template_sha256: string;
  };
  model: {
    id: string;
    backend: "comfyui-prompt-enhancer-graph";
    max_output_tokens: number;
    request_parameters: typeof COMPILER_REQUEST_PARAMETERS;
  };
  brief: string;
  brief_sha256: string;
  compiled_prompt: string;
  compiled_prompt_sha256: string;
  raw_output_sha256: string;
  raw_output_chars: number;
  raw_output: string;
  envelope: { prepend_sha256: string; clip_sha256: string; append_sha256: string };
  references: CompilerReference[];
  timeline: {
    requested_seconds: number; frame_count: number; fps: number; compiled_clip_seconds: number;
    clip_count: 1; expected_segments: 1;
  };
  timing: { compile_ms: number; model_call_ms: number };
  // Flat aliases used by receipts and external inspectors.
  compiler_version: typeof COMPILER_VERSION;
  system_prompt_version: typeof COMPILER_GUIDE_VERSION;
  compiler_model: string;
  compiler_config: typeof COMPILER_REQUEST_PARAMETERS;
  compile_ms: number;
};

export type PromptCompilationErrorCode =
  | "PROMPT_COMPILER_UNAVAILABLE"
  | "PROMPT_COMPILER_FAILED"
  | "PROMPT_COMPILER_INVALID"
  | "CREATIVE_BRIEF_INVALID";

export class PromptCompilationError extends Error {
  code: PromptCompilationErrorCode;
  issues: string[];
  details: Record<string, unknown>;
  constructor(code: PromptCompilationErrorCode, message: string, issues: string[] = [], details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.issues = issues.length ? issues : [message];
    this.details = details;
  }
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ROOT = resolve(import.meta.dirname, "..");
const COMPILER_WORKFLOW_PATH = join(ROOT, "server", "superprompt-compiler.workflow.api.json");

function imageInput(index: number): Input {
  return {
    id: `image${index}`, type: "image", label: `Picture ${index}`, required: false,
    bind: [{ node: `img${index}`, field: "image" }],
    unlink: [{ node: "gen", field: `images.image${index}` }],
  };
}

/** Internal Riverfield app used only for compiler inference. It is never exposed in workflows. */
export function superpromptCompilerApp(): App {
  const models: Model[] = [{
    repo: "local/Qwen3.8-27B", file: `text_encoders/${COMPILER_MODEL}`, dir: "text_encoders",
    gb: 18, phase: "encode", license: "Apache-2.0", local: true,
  }];
  return {
    id: "superprompt-compiler",
    name: "Riverfield SuperPrompt Compiler (internal)",
    section: "video",
    pack: "prompt-h3",
    status: "ready",
    hidden: true,
    summary: "Internal mandatory V8 SuperPrompt H3 compiler; not an MCP workflow.",
    workflowPath: COMPILER_WORKFLOW_PATH,
    dir: join(ROOT, "server"),
    inputs: [
      { id: "system_prompt", type: "textarea", label: "SuperPrompt system prompt", required: true, bind: [{ node: "sys", field: "value" }] },
      { id: "prompt", type: "textarea", label: "Production brief", required: true, bind: [{ node: "prompt_source", field: "value" }] },
      { id: "model", type: "select", label: "Compiler model", default: COMPILER_MODEL,
        options: [{ value: COMPILER_MODEL, label: "Qwen3.8 27B Heretic W4A8" }],
        bind: [{ node: "clip", field: "clip_name" }] },
      { id: "max_length", type: "number", label: "Max output tokens", default: COMPILER_MAX_OUTPUT_TOKENS,
        bind: [{ node: "gen", field: "max_length" }] },
      { id: "sampling_mode", type: "select", label: "Sampling mode", default: "on",
        options: [{ value: "on", label: "on" }], bind: [{ node: "gen", field: "sampling_mode" }] },
      { id: "temperature", type: "number", label: "Temperature", default: 0.7,
        bind: [{ node: "gen", field: "sampling_mode.temperature" }] },
      { id: "top_k", type: "number", label: "Top K", default: 64,
        bind: [{ node: "gen", field: "sampling_mode.top_k" }] },
      { id: "top_p", type: "number", label: "Top P", default: 0.95,
        bind: [{ node: "gen", field: "sampling_mode.top_p" }] },
      { id: "min_p", type: "number", label: "Min P", default: 0.05,
        bind: [{ node: "gen", field: "sampling_mode.min_p" }] },
      { id: "repetition_penalty", type: "number", label: "Repetition penalty", default: 1.05,
        bind: [{ node: "gen", field: "sampling_mode.repetition_penalty" }] },
      { id: "presence_penalty", type: "number", label: "Presence penalty", default: 0,
        bind: [{ node: "gen", field: "sampling_mode.presence_penalty" }] },
      { id: "seed", type: "seed", label: "Sampling seed", default: 0,
        bind: [{ node: "gen", field: "sampling_mode.seed" }] },
      { id: "thinking", type: "toggle", label: "Thinking", default: false,
        bind: [{ node: "gen", field: "thinking" }] },
      { id: "use_default_template", type: "toggle", label: "Use default template", default: true,
        bind: [{ node: "gen", field: "use_default_template" }] },
      { id: "mtp", type: "select", label: "MTP", default: "auto",
        options: [{ value: "auto", label: "auto" }], bind: [{ node: "gen", field: "mtp" }] },
      ...Array.from({ length: 9 }, (_, i) => imageInput(i + 1)),
    ],
    presets: [],
    outputs: [{ node: "save", type: "text", label: "Compiled conditioning prompt" }],
    models,
  };
}

/** Locate the canonical installed compiler checkpoint when it is on the local filesystem. */
export function compilerModelFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = String(env.RIVERFIELD_PROMPT_COMPILER_MODEL_PATH || "").trim();
  if (explicit) return existsSync(explicit) ? resolve(explicit) : null;
  const dirs = [
    env.COMFYUI_MODELS_DIR ? join(env.COMFYUI_MODELS_DIR, "text_encoders") : "",
    env.RIVERFIELD_COMFY_MODELS_DIR ? join(env.RIVERFIELD_COMFY_MODELS_DIR, "text_encoders") : "",
    join(homedir(), "comfyui-vanilla-gfx1151", "ComfyUI", "models", "text_encoders"),
  ].filter(Boolean).map((dir) => join(dir, COMPILER_MODEL));
  return dirs.find((path) => existsSync(path)) ?? null;
}

export type CompilerReadiness = {
  ready: boolean;
  required_for: string[];
  compiler_id: "superprompt-h3";
  implementation: typeof COMPILER_IMPLEMENTATION;
  version: typeof COMPILER_VERSION;
  guide_version: typeof COMPILER_GUIDE_VERSION;
  source: typeof SUPERPROMPT_SOURCE;
  model: string;
  backend: "comfyui-prompt-enhancer-graph";
  request_parameters: typeof COMPILER_REQUEST_PARAMETERS;
  system_prompt_sha256: { ref2va: string; fl2va_i2v: string; shared_h3: string };
  template_sha256: string;
  model_file_path: string | null;
  model_file_available: boolean | null;
  reason?: string;
};

export function compilerReadiness(env: NodeJS.ProcessEnv = process.env): CompilerReadiness {
  const disabled = ["0", "false", "no", "off"].includes(String(env.RIVERFIELD_PROMPT_COMPILER ?? "1").toLowerCase());
  const workflowAvailable = existsSync(COMPILER_WORKFLOW_PATH);
  const modelPath = compilerModelFile(env);
  let modelAvailable: boolean | null = modelPath ? true : null;
  if (env.RIVERFIELD_PROMPT_COMPILER_MODEL_PATH && !modelPath) modelAvailable = false;
  const reasons: string[] = [];
  if (disabled) reasons.push("RIVERFIELD_PROMPT_COMPILER is disabled");
  if (!workflowAvailable) reasons.push(`compiler workflow is missing: ${COMPILER_WORKFLOW_PATH}`);
  if (modelAvailable === false) reasons.push(`compiler model file is missing: ${env.RIVERFIELD_PROMPT_COMPILER_MODEL_PATH}`);
  return {
    ready: reasons.length === 0,
    required_for: ["h3-ref2va-riverflash", "h3-fl2va-riverflash", "h3-dwd-director", "h3-dwd-ultraframe", "h3-dwd-t2v", "h3-dwd-i2v", "h3-dwd-flf2v"],
    compiler_id: "superprompt-h3",
    implementation: COMPILER_IMPLEMENTATION,
    version: COMPILER_VERSION,
    guide_version: COMPILER_GUIDE_VERSION,
    source: SUPERPROMPT_SOURCE,
    model: COMPILER_MODEL,
    backend: "comfyui-prompt-enhancer-graph",
    request_parameters: COMPILER_REQUEST_PARAMETERS,
    system_prompt_sha256: { ref2va: H3_GUIDE_REF2VA_SHA256, fl2va_i2v: H3_GUIDE_T2VA_SHA256, shared_h3: H3_GUIDE_T2VA_SHA256 },
    template_sha256: SUPERPROMPT_CONTRACT_SHA256,
    model_file_path: modelPath,
    model_file_available: modelAvailable,
    ...(reasons.length ? { reason: reasons.join("; ") } : {}),
  };
}

/** Transport-level check only: non-empty and within the existing request size limit. No semantic
 *  inspection of H3 syntax, dialogue, sections or encoded payloads is performed. */
export function validateCreativeBrief(brief: string): string {
  const text = String(brief ?? "");
  if (!text.trim()) throw new InputError("CREATIVE_BRIEF_REQUIRED: creative brief must not be empty.", [{ code: "CREATIVE_BRIEF_REQUIRED", field: "prompt", message: "creative brief is required" }]);
  if (text.length > 200_000) throw new InputError("creative brief must be at most 200,000 characters.");
  return text;
}

export type PrepareSuperPromptRequestInput = {
  mode: H3CompilerMode;
  brief: string;
  seconds: number;
  frames: number;
};

/** Recreate the exact V8 RiverfieldEpisodeRequest + RiverfieldEpisodeInstructions prompts.
 *  The single requested clip uses episode_seconds = min(requested, snapped clip seconds) and
 *  frame_count = the snapped clip frames, so V8's expected_segments formula yields exactly 1. */
export function prepareSuperPromptRequest(input: PrepareSuperPromptRequestInput): {
  system: string; user: string; expectedSegments: 1; seconds: number; frames: number;
  durationSeconds: number; episodeSeconds: number; remainingSeconds: number;
  brief: string; originalBrief: string;
  mode: H3CompilerMode; guideNode: 47 | 226; nativeGuideSha256: string; systemPromptSha256: string;
} {
  if (!Number.isInteger(input.frames) || input.frames < 5) throw new InputError("H3 compiler requires a positive integer frame count.");
  const requested = Number(input.seconds);
  if (!Number.isFinite(requested) || requested <= 0) throw new InputError("H3 compiler requires a positive duration in seconds.");
  const brief = String(input.brief ?? "").trim();
  if (!brief) throw new InputError("H3 compiler requires a non-empty creative brief.");
  const clipSeconds = input.frames / COMPILER_FPS;
  // V8 RiverfieldEpisodeRequest requires an integer episode_seconds; for a single Riverfield
  // clip we cap to the actual snapped clip duration so RiverfieldEpisodeInstructions yields 1 clip.
  const episodeSeconds = Math.min(requested, clipSeconds);
  const n = Math.max(1, Math.floor((episodeSeconds * COMPILER_FPS + input.frames - 1) / input.frames));
  if (n !== 1) throw new InputError(`H3 compiler single-clip request resolved to ${n} segments; adjust duration/frames.`);
  const duration = input.frames / COMPILER_FPS;
  const remaining = episodeSeconds - (n - 1) * duration;
  const ref2va = input.mode === "ref2va";
  const guide = ref2va
    ? { text: H3_GUIDE_REF2VA, sha256: H3_GUIDE_REF2VA_SHA256, node: H3_GUIDE_NODE_REF2VA as 47 }
    : { text: H3_GUIDE_T2VA, sha256: H3_GUIDE_T2VA_SHA256, node: H3_GUIDE_NODE_FL2VA_I2V as 226 };
  const modeText = ref2va ? REF2VA_MODE_TEXT : SHARED_MODE_TEXT;
  const system = "PRODUCTION MODE: use the plain-text output envelope at the end of this system prompt. "
    + "The native guide below determines shot content, not the outer response format.\n\n"
    + guide.text + "\n\n" + H3_PRODUCTION_RULES + "\n\n" + modeText
    + "\nReturn the production envelope only: <<<PREPEND>>> through <<<END>>>.";
  const user = [
    "Write the complete ordered production plan for the following brief.",
    `Mode: ${ref2va ? "Ref2VA" : "text-only T2VA"}.`,
    `Requested episode: ${String(episodeSeconds)} seconds. Exactly ${n} clips. `
      + `Every generated clip: ${input.frames} frames at ${COMPILER_FPS} fps (${duration.toFixed(3)} seconds). `
      + `Final story beat at approximately ${remaining.toFixed(3)} seconds within the final clip; `
      + "hold an intentional ending until that clip ends.",
    "",
    `EPISODE BRIEF:\n${brief}`,
    "",
    `OUTPUT: exactly ${n} <<<CLIP>>> blocks between <<<PROMPTS>>> and <<<APPEND>>>. `
      + "Begin <<<PREPEND>>> and finish <<<END>>>.",
  ].join("\n");
  return {
    system, user, expectedSegments: 1, seconds: episodeSeconds, frames: input.frames,
    durationSeconds: duration, episodeSeconds, remainingSeconds: remaining,
    brief, originalBrief: brief, mode: input.mode, guideNode: guide.node,
    nativeGuideSha256: guide.sha256, systemPromptSha256: sha256(system),
  };
}

const THINK_OPEN = String.fromCharCode(60) + "think" + String.fromCharCode(62);
const THINK_CLOSE = String.fromCharCode(60) + "/think" + String.fromCharCode(62);
function unwrapOutput(raw: string): string {
  let text = String(raw ?? "").trim().replace(/^\ufeff/, "").trim();
  if (text.startsWith(THINK_OPEN) && text.includes(THINK_CLOSE)) {
    const close = text.indexOf(THINK_CLOSE);
    text = text.slice(close + THINK_CLOSE.length).trim();
  }
  const fence = /^```(?:json|text|plaintext)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  return fence ? fence[1].trim() : text;
}

/** Exact V8 RiverfieldEpisodeJSON parser: JSON or delimited production envelope, code fence,
 *  leading think block, and unambiguous [Shot 1] fallback when CLIP markers are omitted. */
export function parseProductionEnvelope(rawInput: string, expectedSegments: number): { prepend: string; prompts: string[]; append: string } {
  const raw = unwrapOutput(rawInput);
  try {
    let data: unknown;
    if (raw.startsWith("{")) {
      data = JSON.parse(raw);
    } else {
      const marker = /^[ \t]*(?:\*\*)?<<<[ \t]*(PREPEND|PROMPTS|CLIP|APPEND|END)[ \t]*>>>(?:\*\*)?[ \t]*$/gim;
      const marks = [...raw.matchAll(marker)].map((m) => ({ kind: m[1].toUpperCase(), start: m.index!, end: m.index! + m[0].length }));
      const kinds = marks.map((m) => m.kind);
      if (kinds.length < 4 || kinds[0] !== "PREPEND" || kinds[1] !== "PROMPTS" ||
          kinds[kinds.length - 2] !== "APPEND" || kinds[kinds.length - 1] !== "END" ||
          kinds.slice(2, -2).some((kind) => kind !== "CLIP"))
        throw new Error(`invalid envelope marker order: ${kinds.slice(0, 24).join(", ")} (expected PREPEND, PROMPTS, CLIP(s), APPEND, END)`);
      if (raw.slice(0, marks[0].start).trim() || raw.slice(marks[marks.length - 1].end).trim())
        throw new Error("unexpected text outside the production envelope");
      const chunks = marks.slice(0, -1).map((mark, i) => raw.slice(mark.end, marks[i + 1].start).trim());
      let clips: string[];
      if (kinds.length > 4) {
        if (chunks[1]) throw new Error("unexpected content before the first CLIP marker");
        clips = chunks.slice(2, -1);
      } else {
        const body = chunks[1];
        const starts = [...body.matchAll(/^[ \t]*\[Shot 1\]/gm)];
        if (!starts.length || body.slice(0, starts[0].index).trim())
          throw new Error("missing CLIP separators and no unambiguous [Shot 1] lines");
        clips = starts.map((match, i) => body.slice(match.index!, i + 1 < starts.length ? starts[i + 1].index! : body.length).trim());
      }
      data = { prepend: chunks[0], prompts: clips, append: chunks[chunks.length - 1] };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("expected an envelope object");
    const record = data as Record<string, unknown>;
    if (Object.keys(record).sort().join(",") !== "append,prepend,prompts") throw new Error("expected exactly prepend, prompts, append");
    const prepend = record.prepend, prompts = record.prompts, append = record.append;
    if (typeof prepend !== "string" || !prepend.trim() || typeof append !== "string" || !append.trim())
      throw new Error("prepend and append must be nonempty strings");
    if (!Array.isArray(prompts) || prompts.length !== expectedSegments)
      throw new Error(`expected ${expectedSegments} clips, got ${Array.isArray(prompts) ? prompts.length : "not an array"}`);
    const lines = prompts.map((line, index) => {
      if (typeof line !== "string" || !line.trim()) throw new Error(`clip ${index + 1} is empty or not a string`);
      const flattened = line.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).join(" ");
      if (!flattened.startsWith("[Shot 1]")) throw new Error(`clip ${index + 1} must start with [Shot 1]`);
      return flattened;
    });
    return { prepend: prepend.trim(), prompts: lines, append: append.trim() };
  } catch (error) {
    throw new PromptCompilationError("PROMPT_COMPILER_INVALID", `PROMPT_COMPILER_INVALID: ${(error as Error).message}`,
      [(error as Error).message], { raw_output_sha256: sha256(rawInput), raw_chars: rawInput.length });
  }
}

/** Exact SimplePromptBatcher single-clip stitching: prepend + ", " + clip + ", " + append. */
export function stitchProductionPrompt(envelope: { prepend: string; prompts: string[]; append: string }): string {
  const clip = envelope.prompts[0];
  return `${envelope.prepend}${envelope.prepend ? ", " : ""}${clip}${envelope.append ? ", " : ""}${envelope.append}`;
}

export type CompileH3Input = CompilationRequest & {
  runner: Runner;
  /** Ordered reference files matching input.references (used only in Ref2VA mode). */
  images: FileValue[];
  signal?: AbortSignal;
};

/** Compile a creative brief with the exact V8 SuperPrompt flow. One model call; no validation,
 *  normalization, guard, repair or retry of the generated prompt. */
export async function compileH3Prompt(input: CompileH3Input): Promise<{ prompt: string; record: CompilationRecord }> {
  const readiness = compilerReadiness();
  if (!readiness.ready) {
    throw new PromptCompilationError("PROMPT_COMPILER_UNAVAILABLE",
      `PROMPT_COMPILER_UNAVAILABLE: ${readiness.reason ?? "the mandatory SuperPrompt compiler is unavailable"}`,
      [readiness.reason ?? "compiler unavailable"], { readiness });
  }
  const prepared = prepareSuperPromptRequest({
    mode: input.mode, brief: input.brief, seconds: input.seconds, frames: input.frames,
  });
  const started = performance.now();
  if (input.images.length !== input.references.length)
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      "PROMPT_COMPILER_FAILED: reference metadata and image bytes are out of sync.",
      [`${input.references.length} references, ${input.images.length} image files`]);
  const ref2va = input.mode === "ref2va";
  if (ref2va && input.images.length > 9) throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
    "PROMPT_COMPILER_FAILED: the V8 Ref2VA guide supports at most 9 ordered reference images per clip.",
    [`received ${input.images.length} images`]);
  const app = superpromptCompilerApp();
  const callValues: Record<string, unknown> = {
    system_prompt: prepared.system,
    prompt: prepared.user,
    model: COMPILER_MODEL,
    ...COMPILER_REQUEST_PARAMETERS,
  };
  if (ref2va) for (const [index, image] of input.images.entries()) callValues[`image${index + 1}`] = image;
  const callStarted = performance.now();
  let raw: string;
  try {
    raw = await input.runner.generateText(app, callValues as Record<string, unknown>, input.signal);
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const detail = (error as Error).message || String(error);
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      `PROMPT_COMPILER_FAILED: the mandatory V8 SuperPrompt generator failed (${detail}). No video inference was started.`,
      [detail], { compiler_model: COMPILER_MODEL, mode: input.mode });
  }
  const callMs = Math.round((performance.now() - callStarted) * 10) / 10;
  if (!raw?.trim()) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
    "PROMPT_COMPILER_INVALID: the compiler returned an empty response. No video inference was started.");
  const envelope = parseProductionEnvelope(raw, prepared.expectedSegments);
  const prompt = stitchProductionPrompt(envelope);
  if (prompt.length > 200_000) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
    "PROMPT_COMPILER_INVALID: the compiled H3 prompt exceeds transport limits.");
  const compileMs = Math.round((performance.now() - started) * 10) / 10;
  const record: CompilationRecord = {
    schema: "riverfield-prompt-compilation-v1",
    compiler: {
      id: "superprompt-h3", implementation: COMPILER_IMPLEMENTATION, version: COMPILER_VERSION,
      source: SUPERPROMPT_SOURCE, guide_version: COMPILER_GUIDE_VERSION, mode: input.mode,
      guide_node: prepared.guideNode,
      system_prompt_sha256: prepared.systemPromptSha256,
      native_guide_sha256: prepared.nativeGuideSha256,
      production_rules_sha256: H3_PRODUCTION_RULES_SHA256,
      output_format_sha256: H3_OUTPUT_FORMAT_SHA256,
      contract_sha256: SUPERPROMPT_CONTRACT_SHA256,
      template_sha256: SUPERPROMPT_CONTRACT_SHA256,
    },
    model: {
      id: COMPILER_MODEL, backend: "comfyui-prompt-enhancer-graph",
      max_output_tokens: COMPILER_MAX_OUTPUT_TOKENS, request_parameters: COMPILER_REQUEST_PARAMETERS,
    },
    brief: prepared.brief,
    brief_sha256: sha256(prepared.brief),
    compiled_prompt: prompt,
    compiled_prompt_sha256: sha256(prompt),
    raw_output_sha256: sha256(raw),
    raw_output_chars: raw.length,
    raw_output: raw,
    envelope: {
      prepend_sha256: sha256(envelope.prepend), clip_sha256: sha256(envelope.prompts[0]), append_sha256: sha256(envelope.append),
    },
    references: input.references.map((ref, index) => ({
      slot: ref.slot, ...(ref.asset_id ? { asset_id: ref.asset_id } : {}),
      ...(ref.production_id ? { production_id: ref.production_id } : {}),
      ...(ref.label ? { label: ref.label } : {}), ...(ref.kind ? { kind: ref.kind } : {}),
      order: index + 1, sha256: ref.sha256, bytes: ref.bytes,
    })),
    timeline: {
      requested_seconds: input.seconds, frame_count: input.frames, fps: COMPILER_FPS,
      compiled_clip_seconds: prepared.durationSeconds, clip_count: 1, expected_segments: 1,
    },
    timing: { compile_ms: compileMs, model_call_ms: callMs },
    compiler_version: COMPILER_VERSION,
    system_prompt_version: COMPILER_GUIDE_VERSION,
    compiler_model: COMPILER_MODEL,
    compiler_config: COMPILER_REQUEST_PARAMETERS,
    compile_ms: compileMs,
  };
  return { prompt, record };
}

export function compilationErrorBody(error: PromptCompilationError) {
  return {
    error: error.message,
    status: 422,
    code: error.code,
    issues: error.issues.map((message) => ({ code: error.code, field: "prompt", message })),
    retryable: false,
    details: error.details,
  };
}
