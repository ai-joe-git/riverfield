// Mandatory H3 SuperPrompt compilation layer (exact V8 flow + SuperDirector production pipeline).
//
// H3 creative briefs are compiled with the installed V8 production flow:
// - the selected V8 system guide (node 47 Ref2VA, node 226 shared FL2VA/I2VA/T2VA)
// - the exact V8 output format + production rules from ComfyUI-Riverfield-SuperPrompt
// - the exact RiverfieldEpisodeInstructions system/user prompt construction
// - the raw Qwen3.8-27B TextGenerateV2 generator with the V8 model settings
// - the exact RiverfieldEpisodeJSON envelope parser and SimplePromptBatcher stitching
//
// SuperDirector production pipeline (superprompt=true on the native RiverFlash H3 apps), the
// successful manual experiment reproduced:
// - SuperDirector: ONE Qwen3.8-27B TextGenerateV2 generation turns the complete creative brief
//   plus the production configuration into a shared creative context (artistic direction,
//   permanent characters, recurring environments, common sound direction) and one ordinary
//   creative brief per segment — never native H3 content;
// - SimplePromptBatcher: the identical shared context is combined with each individual segment
//   brief using the exact V8 node format;
// - Original Prompt Generator: each combined brief is processed independently (one generation per
//   segment) with the authoritative, completely unchanged original system prompt
//   (H3_ORIGINAL_SYSTEM_PROMPT_* in superprompt-guides.ts); it responds only by the prompt
//   nothing else, so the output IS the native H3 prompt;
// - RiverFlash executes each native prompt verbatim; the existing lossless assembly produces the
//   final film. Episode planning and native prompt writing are no longer a single generation.
//
// There is no semantic validation, normalization, dialogue metadata, guard/rewriter, repair or
// retry. The generated prompts are passed through unchanged.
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
  H3_ORIGINAL_SYSTEM_PROMPT_REF2VA, H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SHA256, H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SOURCE_FILE,
  H3_ORIGINAL_SYSTEM_PROMPT_SHARED, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SOURCE_FILE,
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
  /** Additive multi-segment production: the exact V8 episode plan (integer total seconds and the
   *  snapped per-clip frame count). One compilation yields every ordered segment prompt together.
   *  Absent = the legacy single-clip request (seconds/frames describe that one clip). */
  production?: {
    episodeSeconds: number; segmentFrames: number; segmentCount: number;
    /** The caller-requested (pre-snap) segment duration, recorded per segment. */
    segmentRequestedSeconds?: number;
  };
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
    /** Legacy episode-envelope flow only: the wrapped system prompt carries the V8 production
     *  rules, output format and contract. The SuperDirector production pipeline sends the
     *  authoritative original system prompt verbatim and has no envelope sections. */
    production_rules_sha256?: string;
    output_format_sha256?: string;
    contract_sha256?: string;
    template_sha256?: string;
    /** Additive provenance for the SuperDirector pipeline: the supplied authoritative system
     *  prompt file sent verbatim to the original Prompt Generator stage. */
    system_prompt_source?: string;
  };
  model: {
    id: string;
    backend: "comfyui-prompt-enhancer-graph";
    max_output_tokens: number;
    request_parameters: Record<string, unknown>;
  };
  brief: string;
  brief_sha256: string;
  compiled_prompt: string;
  compiled_prompt_sha256: string;
  /** Every native segment prompt in production order (single-clip runs: one entry).
   *  compiled_prompt stays the first compiled prompt for compatibility with existing receipts. */
  compiled_prompts?: string[];
  /** Additive marker of the two-stage SuperDirector pipeline (absent on the legacy flow). */
  pipeline?: "superdirector-batcher-prompt-generator";
  /** Additive SuperDirector stage evidence: the ONE creative-planning generation. */
  super_director?: {
    system_prompt_sha256: string;
    user_prompt_sha256: string;
    raw_output: string;
    raw_output_sha256: string;
    raw_output_chars: number;
    shared_context: string;
    shared_context_sha256: string;
    segment_briefs: string[];
    segment_brief_sha256s: string[];
    max_output_tokens: number;
    request_parameters: Record<string, unknown>;
    timing: { model_call_ms: number };
  };
  /** Additive original Prompt Generator stage evidence: one independent generation per segment,
   *  each processing one combined brief with the authoritative unchanged system prompt. The
   *  combined brief is the exact SimplePromptBatcher output (shared context + ", " + segment
   *  brief); the generator input additionally carries the segment's own effective clip duration
   *  as simple factual information ahead of it. */
  prompt_generator?: {
    system_prompt_sha256: string;
    system_prompt_source: string;
    calls: number;
    segments: Array<{
      index: number; combined_brief_sha256: string; generator_input_sha256: string;
      raw_output_sha256: string; raw_output_chars: number;
      compiled_prompt: string; compiled_prompt_sha256: string;
      model_call_ms: number;
    }>;
  };
  raw_output_sha256: string;
  raw_output_chars: number;
  raw_output: string;
  /** Legacy episode-envelope flow only. */
  envelope?: { prepend_sha256: string; clip_sha256: string; append_sha256: string; clip_sha256s?: string[] };
  references: CompilerReference[];
  /** Additive production evidence: one row per compiled segment, in temporal order. */
  segments?: Array<{
    index: number; prompt_sha256: string; prompt_chars: number;
    requested_segment_seconds: number; planned_frames: number; planned_seconds: number;
  }>;
  timeline: {
    requested_seconds: number; frame_count: number; fps: number; compiled_clip_seconds: number;
    clip_count: number; expected_segments: number;
    /** Additive multi-segment production timeline facts. */
    episode_seconds?: number; segment_requested_seconds?: number; segment_duration_seconds?: number;
    final_clip_remaining_seconds?: number; assembled_frame_count?: number; assembled_seconds?: number;
  };
  timing: { compile_ms: number; model_call_ms: number };
  // Flat aliases used by receipts and external inspectors.
  compiler_version: typeof COMPILER_VERSION;
  system_prompt_version: typeof COMPILER_GUIDE_VERSION;
  compiler_model: string;
  compiler_config: Record<string, unknown>;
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

/** The exact V8 system prompt for a conditioning mode: native guide + production rules + mode text.
 *  Shared by the single-clip and multi-segment production request builders. */
function superPromptSystem(mode: H3CompilerMode): { system: string; guideNode: 47 | 226; nativeGuideSha256: string; systemPromptSha256: string } {
  const ref2va = mode === "ref2va";
  const guide = ref2va
    ? { text: H3_GUIDE_REF2VA, sha256: H3_GUIDE_REF2VA_SHA256, node: H3_GUIDE_NODE_REF2VA as 47 }
    : { text: H3_GUIDE_T2VA, sha256: H3_GUIDE_T2VA_SHA256, node: H3_GUIDE_NODE_FL2VA_I2V as 226 };
  const modeText = ref2va ? REF2VA_MODE_TEXT : SHARED_MODE_TEXT;
  const system = "PRODUCTION MODE: use the plain-text output envelope at the end of this system prompt. "
    + "The native guide below determines shot content, not the outer response format.\n\n"
    + guide.text + "\n\n" + H3_PRODUCTION_RULES + "\n\n" + modeText
    + "\nReturn the production envelope only: <<<PREPEND>>> through <<<END>>>.";
  return { system, guideNode: guide.node, nativeGuideSha256: guide.sha256, systemPromptSha256: sha256(system) };
}

/** Exact V8 episode arithmetic (ComfyUI-Riverfield-SuperPrompt RiverfieldEpisodeInstructions):
 *  n = (episode_seconds * FPS + frame_count - 1) // frame_count over integers, every generated clip
 *  is frame_count frames, and the final story beat sits `remaining` seconds into the final clip. */
export function superPromptEpisodePlan(episodeSeconds: number, segmentFrames: number): {
  segmentCount: number; segmentDurationSeconds: number; remainingSeconds: number;
} {
  if (!Number.isInteger(episodeSeconds) || episodeSeconds < 1)
    throw new InputError("H3 compiler requires an integer episode duration in seconds (V8 episode_seconds semantics).");
  if (!Number.isInteger(segmentFrames) || segmentFrames < 5)
    throw new InputError("H3 compiler requires a positive integer frame count.");
  const segmentCount = Math.max(1, Math.floor((episodeSeconds * COMPILER_FPS + segmentFrames - 1) / segmentFrames));
  const segmentDurationSeconds = segmentFrames / COMPILER_FPS;
  return { segmentCount, segmentDurationSeconds, remainingSeconds: episodeSeconds - (segmentCount - 1) * segmentDurationSeconds };
}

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
  const { system, guideNode, nativeGuideSha256, systemPromptSha256 } = superPromptSystem(input.mode);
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
    brief, originalBrief: brief, mode: input.mode, guideNode, nativeGuideSha256, systemPromptSha256,
  };
}

export type PrepareSuperPromptProductionInput = {
  mode: H3CompilerMode;
  brief: string;
  /** Integer total production duration (V8 episode_seconds semantics). */
  episodeSeconds: number;
  /** Snapped native frame count of every segment (nativeFramesForSeconds). */
  segmentFrames: number;
};

/** Legacy V8 episode-envelope request builder — the canonical V8 primitive for compiling one
 *  brief into an N-clip episode envelope. Kept as the source-of-truth reference for the V8
 *  episode arithmetic; the SuperDirector production pipeline (compileRiverFlashProduction) is
 *  the production path and no longer builds episode envelopes. */
export function prepareSuperPromptProductionRequest(input: PrepareSuperPromptProductionInput): {
  system: string; user: string; expectedSegments: number; seconds: number; frames: number;
  durationSeconds: number; episodeSeconds: number; remainingSeconds: number;
  brief: string; originalBrief: string;
  mode: H3CompilerMode; guideNode: 47 | 226; nativeGuideSha256: string; systemPromptSha256: string;
} {
  const brief = String(input.brief ?? "").trim();
  if (!brief) throw new InputError("H3 compiler requires a non-empty creative brief.");
  const { segmentCount, segmentDurationSeconds, remainingSeconds } = superPromptEpisodePlan(input.episodeSeconds, input.segmentFrames);
  const ref2va = input.mode === "ref2va";
  const { system, guideNode, nativeGuideSha256, systemPromptSha256 } = superPromptSystem(input.mode);
  const user = [
    "Write the complete ordered production plan for the following brief.",
    `Mode: ${ref2va ? "Ref2VA" : "text-only T2VA"}.`,
    `Requested episode: ${String(input.episodeSeconds)} seconds. Exactly ${segmentCount} clips. `
      + `Every generated clip: ${input.segmentFrames} frames at ${COMPILER_FPS} fps (${segmentDurationSeconds.toFixed(3)} seconds). `
      + `Final story beat at approximately ${remainingSeconds.toFixed(3)} seconds within the final clip; `
      + "hold an intentional ending until that clip ends.",
    "",
    `EPISODE BRIEF:\n${brief}`,
    "",
    `OUTPUT: exactly ${segmentCount} <<<CLIP>>> blocks between <<<PROMPTS>>> and <<<APPEND>>>. `
      + "Begin <<<PREPEND>>> and finish <<<END>>>.",
  ].join("\n");
  return {
    system, user, expectedSegments: segmentCount, seconds: input.episodeSeconds, frames: input.segmentFrames,
    durationSeconds: segmentDurationSeconds, episodeSeconds: input.episodeSeconds, remainingSeconds,
    brief, originalBrief: brief, mode: input.mode, guideNode, nativeGuideSha256, systemPromptSha256,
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

/** Exact V8 SimplePromptBatcher semantics for a production batch: every clip of the batch is
 *  wrapped with the same shared prepend/append (`prepend + ", " + clip + ", " + append`). The
 *  V8 workflow feeds the batch to one inference; Riverfield adapts each ordered segment prompt to
 *  an independent native RiverFlash execution instead of flattening the production into one
 *  generation. Returns one stitched prompt per segment, in temporal order. */
export function stitchSegmentPrompts(envelope: { prepend: string; prompts: string[]; append: string }): string[] {
  return envelope.prompts.map((clip) => stitchProductionPrompt({ prepend: envelope.prepend, prompts: [clip], append: envelope.append }));
}

// ---------------------------------------------------------------------------
// SuperDirector production pipeline (the successful manual experiment, reproduced)
//
//   SuperDirector (ONE generation)      creative brief + production duration
//     -> shared creative context        + one ordinary creative brief per segment
//   SimplePromptBatcher (exact V8 node) the identical shared context combined with each brief
//   Original Prompt Generator (N gens)   each combined brief processed independently with the
//                                        authoritative, completely unchanged original system
//                                        prompt; it "responds only by the prompt nothing else",
//                                        so the output IS the native H3 prompt
//   RiverFlash (N runs)                  each native prompt verbatim, then lossless assembly
//
// SuperDirector never writes native H3 content: no shot syntax, speaker IDs, dialogue tags or
// native multimodal output sections — those are the exclusive responsibility of the original
// Prompt Generator.
// ---------------------------------------------------------------------------

/** The SuperDirector system prompt: creative production planning only. */
export const SUPER_DIRECTOR_SYSTEM_PROMPT = [
  "You are the SuperDirector of a multi-segment native MiniMax H3 production.",
  "You receive one complete creative brief for the whole production and the production configuration (total duration, segment duration, segment count). Every segment renders as one independent native RiverFlash clip, and the clips are assembled in order into the final film.",
  "",
  "You are a storyteller, not a native video prompt writer. The original Prompt Generator is exclusively responsible for the native H3 prompt: shot composition, shot timing, camera movements, speaker numbering, audiovisual synchronization and every native output section. Never write for it.",
  "",
  "Your ONE generation produces exactly two kinds of ordinary creative planning text and nothing else:",
  "1. A shared creative context used identically for every segment.",
  "2. One ordinary creative brief per segment, describing only that segment's local narrative events.",
  "",
  "Hard rules:",
  "- Never write native MiniMax H3 prompt content: no shot syntax ([Shot N], cut timestamps), no speaker IDs ((S1), (S2), (S1,S2)), no dialogue tags (<d>...</d>, [English]), no <Subject N>/<Picture N>/<Video N>/<Audio N> reference labels, and no native output section headers (subject_definitions:, summary:, retention_analysis:, detailed_description:, integrated_multimodal_description:, overall_soundscape:, non_diegetic_music:).",
  "- The shared creative context contains EXCLUSIVELY the permanent production-wide elements: the permanent artistic direction (style, palette, overall atmosphere); the identities of the recurring main characters (characters who appear across the production — their stable physical descriptions and voice identities); the permanent world and environmental characteristics that recur across segments; and the common ambient sound and musical style.",
  "- The shared creative context must NOT contain: temporary or scene-specific characters (a character who participates in only one segment belongs only in that segment's brief); scene-specific props; locations that are only relevant to particular scenes; future narrative events and revelations; character emotional progression across the episode; musical cues tied to future events; camera choreography or shot design.",
  "- Each local segment brief is an ordinary, clear and self-contained description of what happens in that segment: the participating characters, the relevant surroundings, the visible actions, the narrative progression and the intended dialogue or silence.",
  "- Each local brief MUST explicitly state whether its scene contains human dialogue or is silent with respect to human voices. When characters converse, write the actual plausible dialogue explicitly as quoted lines — never merely describe that a conversation occurs. A scene with no human voices is stated as silent, and nothing in the text may suggest or encourage conversation in it.",
  "- Write plain visible facts. Avoid ambiguous or unnecessarily elaborate visual descriptions a video model could interpret literally (for example, \"orange light reflected in her eyes\" produces literally glowing eyes); describe only what is actually visible and audible.",
  "- Avoid unnecessary camera choreography: do not direct cameras, cuts, zooms, angles or shot sizes in the briefs; the original Prompt Generator composes the shots.",
  "- A segment brief is always combined with the shared creative context; it must not re-describe permanent elements already established there, and it may only reference temporary characters, props and locations that belong to that segment.",
  "- Preserve every dialogue line, name, language and on-screen text given in the creative brief verbatim. Where the brief calls for a conversation without providing the exact words, write plausible dialogue explicitly and quote it.",
  "- Cover the whole brief across the segments in order; the final segment carries the story's resolution.",
  "",
  "Output exactly this structure and nothing else:",
  "",
  "<<<SHARED CONTEXT>>>",
  "<the shared creative context>",
  "<<<SEGMENT 1>>>",
  "<segment 1 brief>",
  "<<<SEGMENT 2>>>",
  "<segment 2 brief>",
  "... one <<<SEGMENT k>>> section for every segment of the production ...",
].join("\n");

export type SuperDirectorRequestInput = {
  brief: string;
  episodeSeconds: number;
  segmentSeconds: number;
  segmentCount: number;
  mode: H3CompilerMode;
  referenceCount: number;
};

/** The SuperDirector production request: the complete creative brief plus the production
 *  configuration. Creative planning text only — no episode/native-envelope scaffolding. */
export function buildSuperDirectorUserPrompt(input: SuperDirectorRequestInput): string {
  const brief = String(input.brief ?? "").trim();
  if (!brief) throw new InputError("H3 compiler requires a non-empty creative brief.");
  const modeLine = input.mode === "ref2va"
    ? `Conditioning mode: Ref2VA — ${input.referenceCount} ordered reference picture(s) are supplied to the prompt writer.`
    : `Conditioning mode: text-only (${input.mode.toUpperCase()}) — no reference pictures are supplied to the prompt writer.`;
  return [
    "Write the creative production plan for this production.",
    "",
    `Total production duration: ${input.episodeSeconds} seconds.`,
    `Segment duration: ${input.segmentSeconds} seconds. Segment count: ${input.segmentCount} (each segment renders as one independent native clip of the same duration; the segments are assembled in order into the final film).`,
    modeLine,
    "",
    `CREATIVE BRIEF:\n${brief}`,
    "",
    `OUTPUT: exactly one <<<SHARED CONTEXT>>> section, then exactly ${input.segmentCount} <<<SEGMENT k>>> sections (k = 1..${input.segmentCount}) in production order, and nothing else.`,
  ].join("\n");
}

/** Technical parse of the SuperDirector output: exactly one SHARED CONTEXT section followed by
 *  SEGMENT 1..N in order, no content outside the sections. Each segment brief is flattened to a
 *  single batcher item (the V8 SimplePromptBatcher treats one prompt per line); the shared
 *  context keeps its prose form (the node uses prepend verbatim). Structure failures are the only
 *  failures — no semantic validation. */
export function parseSuperDirectorOutput(rawInput: string, expectedSegments: number): { sharedContext: string; segmentBriefs: string[] } {
  const raw = unwrapOutput(rawInput);
  const marker = /^[ \t]*(?:\*\*)?<<<[ \t]*(SHARED CONTEXT|SEGMENT[ \t]+(\d+))[ \t]*>>>(?:\*\*)?[ \t]*$/gim;
  const marks = [...raw.matchAll(marker)].map((m) => ({
    kind: m[1].toUpperCase().startsWith("SHARED") ? "SHARED" : "SEGMENT",
    index: m[2] ? Number(m[2]) : 0,
    bodyStart: m.index! + m[0].length,
    markerStart: m.index!,
  }));
  const invalid = (message: string) => {
    throw new PromptCompilationError("PROMPT_COMPILER_INVALID", `PROMPT_COMPILER_INVALID: SuperDirector output ${message}`,
      [message], { raw_output_sha256: sha256(rawInput), raw_chars: rawInput.length });
  };
  if (!marks.length) invalid("contains no <<<SHARED CONTEXT>>>/<<<SEGMENT k>>> sections");
  if (marks[0].kind !== "SHARED") invalid("must begin with the <<<SHARED CONTEXT>>> section");
  const segments = marks.slice(1);
  if (segments.length !== expectedSegments) invalid(`has ${segments.length} segment sections, expected ${expectedSegments}`);
  segments.forEach((mark, i) => {
    if (mark.kind !== "SEGMENT" || mark.index !== i + 1) invalid(`section ${i + 2} is not <<<SEGMENT ${i + 1}>>> in production order`);
  });
  if (raw.slice(0, marks[0].markerStart).trim()) invalid("has content before the <<<SHARED CONTEXT>>> marker");
  const bodyOf = (i: number) => raw.slice(marks[i].bodyStart, marks[i + 1] ? marks[i + 1].markerStart : raw.length);
  const flatten = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(" ");
  const sharedContext = bodyOf(0).trim();
  if (!sharedContext) invalid("the shared creative context is empty");
  const segmentBriefs = Array.from({ length: expectedSegments }, (_, i) => {
    const brief = flatten(bodyOf(i + 1));
    if (!brief) invalid(`segment ${i + 1} brief is empty`);
    return brief;
  });
  return { sharedContext, segmentBriefs };
}

/** Exact V8 SimplePromptBatcher combination of the creative briefs: the identical shared context
 *  (prepend) with each individual segment brief (one prompt per line), append empty —
 *  `shared + ", " + brief` per segment. Each combined brief is one self-contained input for one
 *  independent original Prompt Generator generation. */
export function stitchBriefsBatched(sharedContext: string, segmentBriefs: string[]): string[] {
  const prepend = sharedContext.trim();
  return segmentBriefs.map((brief) => `${prepend}${prepend ? ", " : ""}${brief}`);
}

/** Original SimplePromptBatcher node semantics for the explicit manual production path: the
 *  identical shared prepend and optional append wrap every ordered scene brief, comma-joined,
 *  each brief carried in production order. Absent parts drop cleanly (no stray separators). */
export function stitchExplicitBatcherPrompts(prepend: string, segmentBriefs: string[], append?: string): string[] {
  const head = String(prepend ?? "").trim();
  const tail = String(append ?? "").trim();
  return segmentBriefs.map((brief) => [head, String(brief ?? "").trim(), tail].filter((part) => part !== "").join(", "));
}

/** Explicit SimplePromptBatcher production request: the caller's manual shared prepend, ordered
 *  scene briefs and optional append, the authoritative per-clip frame count for the generator's
 *  duration line, and the Ref2VA reference metadata (empty for the shared modes). */
export type ExplicitBatcherCompilationInput = {
  mode: H3CompilerMode;
  prepend: string;
  /** Ordered scene briefs, one per production segment, each non-empty. */
  briefs: string[];
  append?: string;
  /** Snapped native frame count of every segment (the exact V8 frame-grid contract). */
  segmentFrames: number;
  references: CompilerReference[];
  /** Ordered reference files matching references (used only in Ref2VA mode). */
  images: FileValue[];
};

/** The explicit-batcher compilation record: the same technical evidence shape as the automatic
 *  pipeline's Prompt Generator section, plus the exact manual batcher inputs that produced it. */
export type ExplicitBatcherCompilationRecord = {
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
    system_prompt_source: string;
  };
  explicit_batcher: {
    prepend_sha256: string;
    prepend_chars: number;
    brief_count: number;
    brief_sha256s: string[];
    append_sha256: string | null;
    append_chars: number;
    segment_frames: number;
    segment_seconds: number;
    duration_line: string;
  };
  model: {
    id: string;
    backend: "comfyui-prompt-enhancer-graph";
    max_output_tokens: number;
    request_parameters: Record<string, unknown>;
  };
  compiled_prompts: string[];
  compiled_prompt_sha256s: string[];
  /** Additive marker of the explicit manual batcher path: NO SuperDirector generation at all. */
  pipeline: "explicit-batcher-prompt-generator";
  prompt_generator: {
    system_prompt_sha256: string;
    system_prompt_source: string;
    calls: number;
    segments: Array<{
      index: number;
      combined_brief_sha256: string;
      generator_input_sha256: string;
      raw_output_sha256: string;
      raw_output_chars: number;
      compiled_prompt: string;
      compiled_prompt_sha256: string;
      model_call_ms: number;
    }>;
  };
  timing: { model_call_ms: number };
};

/** The explicit SimplePromptBatcher production compilation. The SuperDirector is bypassed
 *  completely: the caller's manual prepend, ordered scene briefs and optional append are combined
 *  with the original node semantics, and each combined brief is processed independently by the
 *  original Prompt Generator with the authoritative, completely unchanged original system prompt
 *  for the conditioning mode, preceded by the segment's own effective clip duration as simple
 *  factual information — the exact deployed stage-3 invocation. Technical checks only (readiness,
 *  aborts, empty output, missing content, transport limits); no semantic validation,
 *  normalization, guard, repair or retry. */
export async function compileExplicitBatcher(input: ExplicitBatcherCompilationInput, runner: Runner,
  signal?: AbortSignal): Promise<{ prompts: string[]; record: ExplicitBatcherCompilationRecord }> {
  const readiness = compilerReadiness();
  if (!readiness.ready) {
    throw new PromptCompilationError("PROMPT_COMPILER_UNAVAILABLE",
      `PROMPT_COMPILER_UNAVAILABLE: ${readiness.reason ?? "the mandatory SuperPrompt compiler is unavailable"}`,
      [readiness.reason ?? "compiler unavailable"], { readiness });
  }
  const briefs = input.briefs.map((brief) => String(brief ?? "").trim());
  if (!briefs.length || briefs.some((brief) => !brief))
    throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      "PROMPT_COMPILER_INVALID: the explicit batcher requires at least one non-empty ordered scene brief.");
  const ref2va = input.mode === "ref2va";
  if (ref2va && input.images.length !== input.references.length)
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      "PROMPT_COMPILER_FAILED: reference metadata and image bytes are out of sync.",
      [`${input.references.length} references, ${input.images.length} image files`]);
  if (ref2va && input.images.length > 9)
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      "PROMPT_COMPILER_FAILED: the V8 Ref2VA guide supports at most 9 ordered reference images per clip.",
      [`received ${input.images.length} images`]);
  const systemPrompt = ref2va ? H3_ORIGINAL_SYSTEM_PROMPT_REF2VA : H3_ORIGINAL_SYSTEM_PROMPT_SHARED;
  const systemPromptSha256 = ref2va ? H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SHA256 : H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256;
  const systemPromptSource = ref2va ? H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SOURCE_FILE : H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SOURCE_FILE;
  const guideNode = ref2va ? H3_GUIDE_NODE_REF2VA : H3_GUIDE_NODE_FL2VA_I2V;
  const combinedBriefs = stitchExplicitBatcherPrompts(input.prepend, briefs, input.append);
  if (combinedBriefs.length !== briefs.length)
    throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      "PROMPT_COMPILER_INVALID: the explicit batcher combination lost a scene brief.");
  const durationLine = `Target video duration: ${(input.segmentFrames / COMPILER_FPS).toFixed(6)} seconds.`;
  const app = superpromptCompilerApp();
  const generatorParameters: Record<string, unknown> = { ...COMPILER_REQUEST_PARAMETERS };
  const prompts: string[] = [];
  const generatorSegments: ExplicitBatcherCompilationRecord["prompt_generator"]["segments"] = [];
  let modelCallMs = 0;
  for (const [index, combined] of combinedBriefs.entries()) {
    const generatorInput = `${durationLine}\n\n${combined}`;
    const callValues: Record<string, unknown> = {
      system_prompt: systemPrompt,
      prompt: generatorInput,
      model: COMPILER_MODEL,
      ...generatorParameters,
    };
    if (ref2va) for (const [i, image] of input.images.entries()) callValues[`image${i + 1}`] = image;
    signal?.throwIfAborted();
    const callStarted = performance.now();
    let raw: string;
    try {
      raw = await runner.generateText(app, callValues, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      const detail = (error as Error).message || String(error);
      throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
        `PROMPT_COMPILER_FAILED: the original Prompt Generator failed for segment ${index + 1} (${detail}). No video inference was started.`,
        [detail], { compiler_model: COMPILER_MODEL, mode: input.mode, stage: "prompt-generator", segment: index + 1 });
    }
    const callMs = Math.round(performance.now() - callStarted);
    modelCallMs += callMs;
    if (!raw?.trim()) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      `PROMPT_COMPILER_INVALID: the original Prompt Generator returned an empty response for segment ${index + 1}. No video inference was started.`);
    const nativePrompt = unwrapOutput(raw);
    if (!nativePrompt) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      `PROMPT_COMPILER_INVALID: the original Prompt Generator returned no prompt content for segment ${index + 1}.`);
    if (nativePrompt.length > 200_000) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      "PROMPT_COMPILER_INVALID: the compiled H3 prompt exceeds transport limits.");
    prompts.push(nativePrompt);
    generatorSegments.push({
      index: index + 1,
      combined_brief_sha256: sha256(combined),
      generator_input_sha256: sha256(generatorInput),
      raw_output_sha256: sha256(raw), raw_output_chars: raw.length,
      compiled_prompt: nativePrompt, compiled_prompt_sha256: sha256(nativePrompt),
      model_call_ms: callMs,
    });
  }
  const appendText = String(input.append ?? "").trim();
  const prependText = String(input.prepend ?? "").trim();
  const record: ExplicitBatcherCompilationRecord = {
    schema: "riverfield-prompt-compilation-v1",
    compiler: {
      id: "superprompt-h3", implementation: COMPILER_IMPLEMENTATION, version: COMPILER_VERSION,
      source: SUPERPROMPT_SOURCE, guide_version: COMPILER_GUIDE_VERSION, mode: input.mode,
      guide_node: guideNode,
      system_prompt_sha256: systemPromptSha256,
      native_guide_sha256: systemPromptSha256,
      system_prompt_source: `${systemPromptSource} (authoritative, unchanged)`,
    },
    explicit_batcher: {
      prepend_sha256: sha256(prependText),
      prepend_chars: prependText.length,
      brief_count: briefs.length,
      brief_sha256s: briefs.map((brief) => sha256(brief)),
      append_sha256: appendText ? sha256(appendText) : null,
      append_chars: appendText.length,
      segment_frames: input.segmentFrames,
      segment_seconds: input.segmentFrames / COMPILER_FPS,
      duration_line: durationLine,
    },
    model: {
      id: COMPILER_MODEL, backend: "comfyui-prompt-enhancer-graph",
      max_output_tokens: COMPILER_MAX_OUTPUT_TOKENS, request_parameters: generatorParameters,
    },
    compiled_prompts: prompts,
    compiled_prompt_sha256s: prompts.map((prompt) => sha256(prompt)),
    pipeline: "explicit-batcher-prompt-generator",
    prompt_generator: {
      system_prompt_sha256: systemPromptSha256,
      system_prompt_source: systemPromptSource,
      calls: prompts.length,
      segments: generatorSegments,
    },
    timing: { model_call_ms: modelCallMs },
  };
  return { prompts, record };
}



export type CompileH3Input = CompilationRequest & {
  runner: Runner;
  /** Ordered reference files matching input.references (used only in Ref2VA mode). */
  images: FileValue[];
  signal?: AbortSignal;
};

/** Compile a creative brief with the exact V8 SuperPrompt flow. One model call; no validation,
 *  normalization, guard, repair or retry of the generated prompt.
 *
 *  Without `production` this is the legacy single-clip compilation (seconds/frames describe that
 *  one clip). With `production` the FULL brief and the complete segment configuration are compiled
 *  in this ONE execution: the V8 production envelope plus every temporally ordered segment prompt
 *  with global continuity, adapted to independent native RiverFlash executions. `prompts` always
 *  holds every stitched segment prompt in order; `prompt`/`compiled_prompt` remain the first
 *  stitched clip for compatibility with existing receipts and inspectors. */
export async function compileH3Prompt(input: CompileH3Input): Promise<{ prompt: string; prompts: string[]; record: CompilationRecord }> {
  const readiness = compilerReadiness();
  if (!readiness.ready) {
    throw new PromptCompilationError("PROMPT_COMPILER_UNAVAILABLE",
      `PROMPT_COMPILER_UNAVAILABLE: ${readiness.reason ?? "the mandatory SuperPrompt compiler is unavailable"}`,
      [readiness.reason ?? "compiler unavailable"], { readiness });
  }
  if (input.production) return compileRiverFlashProduction(input);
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
      max_output_tokens: COMPILER_MAX_OUTPUT_TOKENS, request_parameters: { ...COMPILER_REQUEST_PARAMETERS },
    },
    brief: prepared.brief,
    brief_sha256: sha256(prepared.brief),
    compiled_prompt: prompt,
    compiled_prompt_sha256: sha256(prompt),
    compiled_prompts: [prompt],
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
    compiler_config: { ...COMPILER_REQUEST_PARAMETERS },
    compile_ms: compileMs,
  };
  return { prompt, prompts: [prompt], record };
}

/** The SuperDirector production pipeline (the successful manual experiment, reproduced):
 *  1. SuperDirector — ONE Qwen3.8-27B TextGenerateV2 generation turns the complete creative brief
 *     plus the production configuration into a shared creative context and one ordinary creative
 *     brief per segment. It never writes native H3 content.
 *  2. SimplePromptBatcher — the identical shared context is combined with each individual segment
 *     brief using the exact V8 node format (`prepend + ", " + prompt`, append empty).
 *  3. Original Prompt Generator — each combined brief is processed independently (one generation
 *     per segment) with the authoritative, completely unchanged original system prompt for the
 *     conditioning mode; it "responds only by the prompt nothing else", so the output IS the
 *     native H3 prompt.
 *  4. RiverFlash executes each resulting native prompt verbatim (orchestrator), then the existing
 *  lossless assembly produces the final film.
 *  No episode envelope, no native-prompt stitching, no semantic validation, no repair loops;
 *  only technical failures: unavailable compiler, generator failure, empty output, structurally
 *  invalid SuperDirector output, or transport limits. */
async function compileRiverFlashProduction(input: CompileH3Input): Promise<{ prompt: string; prompts: string[]; record: CompilationRecord }> {
  const production = input.production!;
  const segmentCount = production.segmentCount;
  const ref2va = input.mode === "ref2va";
  const brief = String(input.brief ?? "").trim();
  if (!brief) throw new InputError("H3 compiler requires a non-empty creative brief.");
  if (input.images.length !== input.references.length)
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      "PROMPT_COMPILER_FAILED: reference metadata and image bytes are out of sync.",
      [`${input.references.length} references, ${input.images.length} image files`]);
  if (ref2va && input.images.length > 9) throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
    "PROMPT_COMPILER_FAILED: the V8 Ref2VA guide supports at most 9 ordered reference images per clip.",
    [`received ${input.images.length} images`]);
  // The authoritative, immutable original system prompt for the conditioning mode, sent verbatim.
  const systemPrompt = ref2va ? H3_ORIGINAL_SYSTEM_PROMPT_REF2VA : H3_ORIGINAL_SYSTEM_PROMPT_SHARED;
  const systemPromptSha256 = ref2va ? H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SHA256 : H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256;
  const systemPromptSource = ref2va ? H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SOURCE_FILE : H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SOURCE_FILE;
  const guideNode = ref2va ? H3_GUIDE_NODE_REF2VA : H3_GUIDE_NODE_FL2VA_I2V;
  // The SuperDirector planning generation carries the shared context plus one brief per segment,
  // so its transport budget scales with the segment count (V8 max 32768); the sampling settings
  // are the unchanged V8 configuration. One native prompt per Prompt Generator call fits the V8
  // 8192-token budget.
  const directorMaxOutputTokens = Math.min(32768, Math.max(COMPILER_MAX_OUTPUT_TOKENS, segmentCount * 2048));
  const directorParameters: Record<string, unknown> = directorMaxOutputTokens === COMPILER_MAX_OUTPUT_TOKENS
    ? { ...COMPILER_REQUEST_PARAMETERS }
    : { ...COMPILER_REQUEST_PARAMETERS, max_length: directorMaxOutputTokens };
  const generatorParameters: Record<string, unknown> = { ...COMPILER_REQUEST_PARAMETERS };
  const app = superpromptCompilerApp();
  const started = performance.now();
  let modelCallMs = 0;

  // Stage 1 — SuperDirector: ONE creative-planning generation for the whole production.
  const directorUser = buildSuperDirectorUserPrompt({
    brief, episodeSeconds: production.episodeSeconds,
    segmentSeconds: production.segmentRequestedSeconds ?? production.segmentFrames / COMPILER_FPS,
    segmentCount, mode: input.mode, referenceCount: input.references.length,
  });
  const directorStarted = performance.now();
  let directorRaw: string;
  try {
    directorRaw = await input.runner.generateText(app, {
      system_prompt: SUPER_DIRECTOR_SYSTEM_PROMPT,
      prompt: directorUser,
      model: COMPILER_MODEL,
      ...directorParameters,
    }, input.signal);
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const detail = (error as Error).message || String(error);
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      `PROMPT_COMPILER_FAILED: the SuperDirector generation failed (${detail}). No video inference was started.`,
      [detail], { compiler_model: COMPILER_MODEL, mode: input.mode, stage: "super-director" });
  }
  const directorMs = Math.round((performance.now() - directorStarted) * 10) / 10;
  modelCallMs += directorMs;
  if (!directorRaw?.trim()) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
    "PROMPT_COMPILER_INVALID: the SuperDirector returned an empty response. No video inference was started.");
  const plan = parseSuperDirectorOutput(directorRaw, segmentCount);
  // Stage 2 — SimplePromptBatcher: the identical shared context with each individual brief.
  const combinedBriefs = stitchBriefsBatched(plan.sharedContext, plan.segmentBriefs);

  // Stage 3 — the original Prompt Generator: one independent generation per combined brief with
  // the authoritative unchanged system prompt; the output IS the native H3 prompt. The manual
  // Prompt Generator workflow has no duration input (its Duration node feeds only the video
  // conditioning and episode nodes), so each invocation receives its OWN effective clip duration as
  // simple factual information ahead of the combined brief — never the full episode duration.
  const effectiveSegmentSeconds = (production.segmentFrames / COMPILER_FPS).toFixed(6);
  const prompts: string[] = [];
  const generatorSegments: NonNullable<CompilationRecord["prompt_generator"]>["segments"] = [];
  let firstGeneratorRaw = "";
  for (const [index, combined] of combinedBriefs.entries()) {
    const generatorInput = `Target video duration: ${effectiveSegmentSeconds} seconds.\n\n${combined}`;
    const callValues: Record<string, unknown> = {
      system_prompt: systemPrompt,
      prompt: generatorInput,
      model: COMPILER_MODEL,
      ...generatorParameters,
    };
    if (ref2va) for (const [i, image] of input.images.entries()) callValues[`image${i + 1}`] = image;
    const callStarted = performance.now();
    let raw: string;
    try {
      raw = await input.runner.generateText(app, callValues, input.signal);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      const detail = (error as Error).message || String(error);
      throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
        `PROMPT_COMPILER_FAILED: the original Prompt Generator failed for segment ${index + 1} (${detail}). No video inference was started.`,
        [detail], { compiler_model: COMPILER_MODEL, mode: input.mode, stage: "prompt-generator", segment: index + 1 });
    }
    const callMs = Math.round((performance.now() - callStarted) * 10) / 10;
    modelCallMs += callMs;
    if (!raw?.trim()) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      `PROMPT_COMPILER_INVALID: the original Prompt Generator returned an empty response for segment ${index + 1}. No video inference was started.`);
    const nativePrompt = unwrapOutput(raw);
    if (!nativePrompt) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      `PROMPT_COMPILER_INVALID: the original Prompt Generator returned no prompt content for segment ${index + 1}.`);
    if (nativePrompt.length > 200_000) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      "PROMPT_COMPILER_INVALID: the compiled H3 prompt exceeds transport limits.");
    if (index === 0) firstGeneratorRaw = raw;
    prompts.push(nativePrompt);
    generatorSegments.push({
      index: index + 1,
      combined_brief_sha256: sha256(combined),
      generator_input_sha256: sha256(generatorInput),
      raw_output_sha256: sha256(raw), raw_output_chars: raw.length,
      compiled_prompt: nativePrompt, compiled_prompt_sha256: sha256(nativePrompt),
      model_call_ms: callMs,
    });
  }
  const prompt = prompts[0];
  const compileMs = Math.round((performance.now() - started) * 10) / 10;
  const record: CompilationRecord = {
    schema: "riverfield-prompt-compilation-v1",
    compiler: {
      id: "superprompt-h3", implementation: COMPILER_IMPLEMENTATION, version: COMPILER_VERSION,
      source: SUPERPROMPT_SOURCE, guide_version: COMPILER_GUIDE_VERSION, mode: input.mode,
      guide_node: guideNode,
      system_prompt_sha256: systemPromptSha256,
      native_guide_sha256: systemPromptSha256,
      system_prompt_source: `${systemPromptSource} (authoritative, unchanged)`,
    },
    model: {
      id: COMPILER_MODEL, backend: "comfyui-prompt-enhancer-graph",
      max_output_tokens: COMPILER_MAX_OUTPUT_TOKENS, request_parameters: generatorParameters,
    },
    brief,
    brief_sha256: sha256(brief),
    compiled_prompt: prompt,
    compiled_prompt_sha256: sha256(prompt),
    compiled_prompts: prompts,
    pipeline: "superdirector-batcher-prompt-generator",
    super_director: {
      system_prompt_sha256: sha256(SUPER_DIRECTOR_SYSTEM_PROMPT),
      user_prompt_sha256: sha256(directorUser),
      raw_output: directorRaw,
      raw_output_sha256: sha256(directorRaw),
      raw_output_chars: directorRaw.length,
      shared_context: plan.sharedContext,
      shared_context_sha256: sha256(plan.sharedContext),
      segment_briefs: plan.segmentBriefs,
      segment_brief_sha256s: plan.segmentBriefs.map((segmentBrief) => sha256(segmentBrief)),
      max_output_tokens: directorMaxOutputTokens,
      request_parameters: directorParameters,
      timing: { model_call_ms: directorMs },
    },
    prompt_generator: {
      system_prompt_sha256: systemPromptSha256,
      system_prompt_source: systemPromptSource,
      calls: prompts.length,
      segments: generatorSegments,
    },
    raw_output_sha256: sha256(firstGeneratorRaw),
    raw_output_chars: firstGeneratorRaw.length,
    raw_output: firstGeneratorRaw,
    references: input.references.map((ref, index) => ({
      slot: ref.slot, ...(ref.asset_id ? { asset_id: ref.asset_id } : {}),
      ...(ref.production_id ? { production_id: ref.production_id } : {}),
      ...(ref.label ? { label: ref.label } : {}), ...(ref.kind ? { kind: ref.kind } : {}),
      order: index + 1, sha256: ref.sha256, bytes: ref.bytes,
    })),
    segments: prompts.map((native, index) => ({
      index: index + 1, prompt_sha256: sha256(native), prompt_chars: native.length,
      requested_segment_seconds: production.segmentRequestedSeconds ?? production.segmentFrames / COMPILER_FPS,
      planned_frames: production.segmentFrames,
      planned_seconds: production.segmentFrames / COMPILER_FPS,
    })),
    timeline: {
      requested_seconds: production.episodeSeconds,
      frame_count: production.segmentFrames, fps: COMPILER_FPS,
      compiled_clip_seconds: production.segmentFrames / COMPILER_FPS,
      clip_count: segmentCount, expected_segments: segmentCount,
      episode_seconds: production.episodeSeconds,
      segment_requested_seconds: production.segmentRequestedSeconds ?? production.segmentFrames / COMPILER_FPS,
      segment_duration_seconds: production.segmentFrames / COMPILER_FPS,
      final_clip_remaining_seconds: superPromptEpisodePlan(production.episodeSeconds, production.segmentFrames).remainingSeconds,
      assembled_frame_count: segmentCount * production.segmentFrames,
      assembled_seconds: (segmentCount * production.segmentFrames) / COMPILER_FPS,
    },
    timing: { compile_ms: compileMs, model_call_ms: Math.round(modelCallMs * 10) / 10 },
    compiler_version: COMPILER_VERSION,
    system_prompt_version: COMPILER_GUIDE_VERSION,
    compiler_model: COMPILER_MODEL,
    compiler_config: generatorParameters,
    compile_ms: compileMs,
  };
  return { prompt, prompts, record };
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
