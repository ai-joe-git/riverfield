// Mandatory H3 SuperPrompt compilation layer.
//
// The validated SuperPrompt sources are ported into Riverfield here: the native H3 guides
// (exact text from the installed prompt-enhancer manifest / SuperPrompt Control Center V7
// workflow) and the production envelope contract/parser/output stitching from
// ComfyUI-Riverfield-SuperPrompt v0.4.0 (commit 9c8b33a).
//
// This module never submits video inference and never falls back to the raw creative brief.
// It calls the installed canonical local Qwen3.8-27B prompt-enhancer model through the existing
// local inference gateway, validates the generated native conditioning prompt, and returns the
// exact prompt plus a durable compilation record for the History receipt.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { App, Input, Model } from "./registry.ts";
import type { FileValue, Runner } from "./runner.ts";
import { InputError } from "./input-error.ts";
import { extractDialogueMetadata, dialogueBriefBlock, contractLines } from "./dialogue-metadata.ts";
import { extractRenderedDialogue, validateDialogueContract } from "./dialogue-contract.ts";
import { enforceH3Prompt } from "./h3-prompt-guard.ts";
import {
  H3_GUIDE_T2VA, H3_GUIDE_T2VA_SHA256, H3_GUIDE_I2VA, H3_GUIDE_I2VA_SHA256,
  H3_GUIDE_FL2VA, H3_GUIDE_FL2VA_SHA256, H3_GUIDE_L2VA, H3_GUIDE_L2VA_SHA256,
  H3_GUIDE_REF2VA, H3_GUIDE_REF2VA_SHA256, H3_OUTPUT_FORMAT, H3_OUTPUT_FORMAT_SHA256,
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
const GUIDES: Record<H3CompilerMode, { text: string; sha256: string }> = {
  t2va: { text: H3_GUIDE_T2VA, sha256: H3_GUIDE_T2VA_SHA256 },
  i2va: { text: H3_GUIDE_I2VA, sha256: H3_GUIDE_I2VA_SHA256 },
  fl2va: { text: H3_GUIDE_FL2VA, sha256: H3_GUIDE_FL2VA_SHA256 },
  l2va: { text: H3_GUIDE_L2VA, sha256: H3_GUIDE_L2VA_SHA256 },
  ref2va: { text: H3_GUIDE_REF2VA, sha256: H3_GUIDE_REF2VA_SHA256 },
};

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

export type DialogueInput = { speaker?: string; text: string; language?: string };

export type CompilationRequest = {
  mode: H3CompilerMode;
  brief: string;
  dialogue?: DialogueInput[];
  style?: string;
  continuity?: string;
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
  brief_augmented: string;
  brief_augmented_sha256: string;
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
  normalization: { guard_changed: string[]; dialogue_attribution: string[] };
  validation: { valid: true; dialogue_required: number; dialogue_found: number; picture_count: number };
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
  | "CREATIVE_BRIEF_INVALID"
  | "COMPILER_INVENTED_DIALOGUE";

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
    summary: "Internal mandatory SuperPrompt H3 compiler; not an MCP workflow.",
    workflowPath: COMPILER_WORKFLOW_PATH,
    dir: join(ROOT, "server"),
    inputs: [
      { id: "system_prompt", type: "textarea", label: "SuperPrompt system prompt", required: true, bind: [{ node: "sys", field: "value" }] },
      { id: "prompt", type: "textarea", label: "Production brief", required: true, bind: [{ node: "prompt_source", field: "value" }] },
      { id: "model", type: "select", label: "Compiler model", default: COMPILER_MODEL,
        options: [{ value: COMPILER_MODEL, label: "Qwen3.8 27B Heretic W4A8" }],
        bind: [{ node: "clip", field: "clip_name" }] },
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
  system_prompt_sha256: { ref2va: string; shared_h3: string };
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
    required_for: ["h3-ref2va-riverflash", "h3-dwd-director", "h3-dwd-ultraframe", "h3-dwd-t2v", "h3-dwd-i2v", "h3-dwd-flf2v"],
    compiler_id: "superprompt-h3",
    implementation: COMPILER_IMPLEMENTATION,
    version: COMPILER_VERSION,
    guide_version: COMPILER_GUIDE_VERSION,
    source: SUPERPROMPT_SOURCE,
    model: COMPILER_MODEL,
    backend: "comfyui-prompt-enhancer-graph",
    request_parameters: COMPILER_REQUEST_PARAMETERS,
    system_prompt_sha256: { ref2va: H3_GUIDE_REF2VA_SHA256, shared_h3: H3_GUIDE_T2VA_SHA256 },
    template_sha256: SUPERPROMPT_CONTRACT_SHA256,
    model_file_path: modelPath,
    model_file_available: modelAvailable,
    ...(reasons.length ? { reason: reasons.join("; ") } : {}),
  };
}

export function validateCreativeBrief(brief: string): string {
  const text = String(brief ?? "").replace(/\r\n/g, "\n").trim();
  if (text.length < 12) throw new InputError("creative brief must be at least 12 characters describing the scene, characters, action, dialogue and camera intent.");
  if (text.length > 20000) throw new InputError("creative brief must be at most 20,000 characters.");
  const rawMarkers: Array<[RegExp, string]> = [
    [/<\s*(?:subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music|integrated_multimodal_description)\b/i, "XML-style H3 section tags"],
    [/(?:^|\n)\s*(?:subject_definitions|summary|retention_analysis|overall_soundscape|non_diegetic_music|integrated_multimodal_description)\s*:/i, "preformatted H3 conditioning sections"],
    [/<\s*d\s*>/i, "raw H3 <d> dialogue markup"],
    [/<\s*(?:Subject|Picture|Video|Audio)\s+\d+\s*>/i, "raw H3 reference labels"],
    [/\[Shot\s+\d+\]/i, "preformatted H3 [Shot N] timeline markup"],
    [/<<<\s*(?:PREPEND|PROMPTS|CLIP|APPEND|END)\s*>>>/i, "SuperPrompt output envelope markers"],
    [/\b(?:S\d+)\s*\).{0,80}<\s*d\s*>/i, "preformatted H3 speaker markup"],
  ];
  for (const [pattern, label] of rawMarkers) {
    if (pattern.test(text)) throw new InputError(
      `CREATIVE_BRIEF_REQUIRED: this is preformatted H3 conditioning syntax (${label}). Submit a plain creative brief; Riverfield's mandatory SuperPrompt compiler writes the H3 prompt.`,
      [{ code: "CREATIVE_BRIEF_REQUIRED", field: "prompt", message: `Submit a plain creative brief, not ${label}` }],
    );
  }
  // Encoded payloads (base64 data URLs or pure base64 blobs) that decode to H3 conditioning syntax
  // are rejected just like raw syntax. A normal prose brief is never mistaken for base64.
  const base64Candidates: string[] = [];
  for (const match of text.matchAll(/data:[^;\s]+;base64,([A-Za-z0-9+/=\s]{40,})/gi)) base64Candidates.push(match[1]);
  for (const blob of text.split(/\s+/).filter((token) => token.length >= 40 && token.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(token))) base64Candidates.push(blob);
  for (const candidate of base64Candidates) {
    const decoded = Buffer.from(candidate.replace(/\s+/g, ""), "base64").toString("utf8");
    if (rawMarkers.some(([pattern]) => pattern.test(decoded)) || /integrated_multimodal_description\s*:/i.test(decoded)) {
      throw new InputError(
        "CREATIVE_BRIEF_REQUIRED: the prompt contains a base64-encoded H3 conditioning payload. Submit a plain creative brief; Riverfield's mandatory SuperPrompt compiler writes the H3 prompt.",
        [{ code: "CREATIVE_BRIEF_REQUIRED", field: "prompt", message: "Encoded H3 prompt payloads are rejected" }],
      );
    }
  }
  return text;
}

/** Best-effort extraction of quoted spoken lines from a plain creative brief when the caller
 *  did not supply structured dialogue. Only explicit speech verbs or "Name: \"line\"" forms are
 *  treated as speech, so ordinary quoted titles are not invented into dialogue. */
export function extractQuotedBriefDialogue(brief: string): DialogueInput[] {
  const text = String(brief ?? "");
  if (/<\s*d\s*>/i.test(text) || /(?:^|\n)\s*(?:Dialogue|DIALOGUE|Spoken lines?|VO|Voice[- ]?over)\s*:/i.test(text)) return [];
  const STOP_NAMES = new Set(["The", "A", "An", "Camera", "Scene", "Shot", "Brief", "Style", "Continuity", "Music", "Sound", "Dialogue", "No", "Only", "Then", "Finally", "Meanwhile", "Both", "They", "He", "She", "It", "We", "I", "And", "But"]);
  const languages = "English|French|Spanish|German|Italian|Portuguese|Japanese|Korean|Chinese|Russian|Arabic|Hindi|Thai|Hebrew|Vietnamese|Turkish|Polish|Dutch|Ukrainian";
  const rows: Array<{ at: number; speaker?: string; text: string; language?: string }> = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/\b(?:says|said|asks|asked|replies|replied|whispers|whispered|shouts|shouted|answers|answered|murmurs|murmured|calls|called|adds|added|continues|continued)\b[^\"\u201c\u201d'\n]{0,100}?[\"\u201c']([^\"\u201c\u201d'\n]{1,500})[\"\u201d']/gi)) {
    const at = match.index ?? 0;
    const spoken = match[1].trim();
    if (!spoken) continue;
    const before = text.slice(Math.max(0, at - 260), at);
    const clause = before.split(/[.!?\n]/).filter((part) => part.trim()).at(-1) ?? before;
    const names = [...clause.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g)]
      .map((m) => m[1]).filter((name) => !STOP_NAMES.has(name.split(/\s/)[0]));
    const speaker = names.at(-1);
    const langMatch = new RegExp(`\\b(?:(?:in|speaking)\\s+)?(${languages})\\b`, "i").exec(`${before.slice(-120)} ${match[0]}`);
    const key = `${spoken}|${speaker ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ at, ...(speaker ? { speaker } : {}), text: spoken,
      ...(langMatch ? { language: langMatch[1].charAt(0).toUpperCase() + langMatch[1].slice(1).toLowerCase() } : {}) });
  }
  for (const match of text.matchAll(/(?:^|[\n;])\s*(?:[-*]\s*)?([A-Z][A-Za-z0-9 .'\u2019-]{1,40}?)\s*(?:\(S\d+\))?\s*:\s*[\"\u201c']([^\"\u201c\u201d'\n]{1,500})[\"\u201d']/g)) {
    const at = match.index ?? 0;
    const speaker = match[1].trim();
    const spoken = match[2].trim();
    if (!spoken || STOP_NAMES.has(speaker.split(/\s/)[0])) continue;
    const key = `${spoken}|${speaker}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ at, speaker, text: spoken });
  }
  return rows.sort((a, b) => a.at - b.at).map(({ speaker, text: spoken, language }) => ({
    ...(speaker ? { speaker } : {}), ...(language ? { language } : {}), text: spoken,
  }));
}

/** Normalize explicit dialogue objects and produce the brief + structured metadata. */
export function buildCreativeBrief(request: {
  brief: string;
  dialogue?: DialogueInput[];
  style?: string;
  continuity?: string;
  referenceLabels?: Array<{ slot: string; label?: string; kind?: string }>;
}): { brief: string; augmentedBrief: string; metadata: ReturnType<typeof extractDialogueMetadata>; referenceLines: string[] } {
  const base = validateCreativeBrief(request.brief);
  const displayLines: string[] = [];
  const explicitStrings: string[] = [];
  for (const line of request.dialogue ?? []) {
    const text = String(line?.text ?? "").trim();
    if (!text) continue;
    const speaker = String(line?.speaker ?? "").trim();
    const language = String(line?.language ?? "").trim();
    // Display quotes in the brief; give the deterministic dialogue parser unquoted exact text.
    displayLines.push(`${speaker ? `${speaker}: ` : ""}${language ? `[${language}] ` : ""}"${text.replace(/\r?\n/g, " ")}"`);
    explicitStrings.push(speaker
      ? `${speaker}: ${language ? `[${language}] ` : ""}${text.replace(/\r?\n/g, " ")}`
      : `${language ? `[${language}] ` : ""}${text.replace(/\r?\n/g, " ")}`);
  }
  if (!displayLines.length) {
    const extracted = extractQuotedBriefDialogue(base);
    if (extracted.length) {
      for (const line of extracted) {
        const speaker = String(line.speaker ?? "").trim();
        const language = String(line.language ?? "").trim();
        const spoken = String(line.text ?? "").trim();
        displayLines.push(`${speaker ? `${speaker}: ` : ""}${language ? `[${language}] ` : ""}"${spoken}"`);
        explicitStrings.push(speaker ? `${speaker}: ${language ? `[${language}] ` : ""}${spoken}` : `${language ? `[${language}] ` : ""}${spoken}`);
      }
    }
  }
  const context: string[] = [base];
  if (request.style?.trim()) context.push(`Visual style: ${request.style.trim()}`);
  if (request.continuity?.trim()) context.push(`Continuity: ${request.continuity.trim()}`);
  const labeledReferences = (request.referenceLabels ?? []).filter((row) => row.label);
  const referenceLines = labeledReferences.map((row, index) => `Picture ${index + 1} = ${row.label}`);
  if (referenceLines.length) context.push(`Reference images in attachment order:\n${referenceLines.join("\n")}`);
  let brief = context.join("\n\n");
  if (displayLines.length) {
    brief += `\n\nDialogue (preserve every line, speaker, language and order verbatim):\n${displayLines.map((line) => `- ${line}`).join("\n")}`;
  }
  const media = (request.referenceLabels ?? []).map((row, index) => ({ slot: `image${index + 1}`, name: row.label }));
  const cast = labeledReferences.map((row, index) => ({ name: String(row.label), imageSlot: `image${index + 1}` }));
  const metadata = extractDialogueMetadata({ brief, explicitLines: explicitStrings, media, cast });
  return { brief: base, augmentedBrief: brief, metadata, referenceLines };
}

const clean = (value: unknown) => String(value ?? "").trim();
const fmt = (value: number) => {
  const fixed = Number(value).toFixed(3);
  return fixed.replace(/\.?0+$/, "") || "0";
};

function modeInstruction(mode: H3CompilerMode): string {
  if (mode === "ref2va") {
    return (
      "REF2VA: use the supplied image references and the guide's real subject labels. " +
      "In prepend preserve the shared subject_definitions, summary and retention_analysis, then open detailed_description: for the segment timeline. " +
      "Use the actual provided reference mappings; do not invent reference assets. Include recurring character voice identities."
    );
  }
  if (mode === "t2va") {
    return (
      "T2VA (FL2VA model, no new reference images): begin prepend with integrated_multimodal_description: " +
      "then the art direction, world and character descriptions. Do not invent image alignment instructions or reference placeholders."
    );
  }
  return (
    `${MODE_LABEL[mode]} (H3 model with supplied image anchors per the native guide): begin prepend with integrated_multimodal_description: ` +
    `and follow the native guide's ${MODE_LABEL[mode]} anchor rules exactly. Use only the supplied reference pictures; never invent reference assets.`
  );
}

export function prepareSuperPromptRequest(input: {
  mode: H3CompilerMode; brief: string; seconds: number; frames: number;
  referenceLabels?: Array<{ slot: string; label?: string; kind?: string }>;
  dialogue?: DialogueInput[];
}): {
  system: string; user: string; expectedSegments: number; seconds: number; frames: number;
  durationSeconds: number; brief: string; augmentedBrief: string; metadata: ReturnType<typeof extractDialogueMetadata>;
  originalBrief: string;
  nativeGuideSha256: string; systemPromptSha256: string;
} {
  if (!Number.isInteger(input.frames) || input.frames < 5) throw new InputError("H3 compiler requires a positive integer frame count.");
  const requested = Number(input.seconds);
  if (!Number.isFinite(requested) || requested <= 0) throw new InputError("H3 compiler requires a positive duration in seconds.");
  // A workflow submission renders exactly one clip. Keep the SuperPrompt production contract
  // while capping the requested episode length to the actual clip so expected_segments is 1.
  const clipSeconds = input.frames / COMPILER_FPS;
  const episodeSeconds = Math.min(requested, clipSeconds);
  const n = Math.max(1, Math.ceil((episodeSeconds * COMPILER_FPS - 1e-6) / input.frames));
  if (n !== 1) throw new InputError(`H3 compiler single-clip request resolved to ${n} segments; adjust duration/frames.`);
  const duration = input.frames / COMPILER_FPS;
  const remaining = episodeSeconds - (n - 1) * duration;
  const originalBrief = validateCreativeBrief(input.brief);
  const built = buildCreativeBrief({
    brief: input.brief, dialogue: input.dialogue,
    referenceLabels: input.referenceLabels,
  });
  const guide = GUIDES[input.mode];
  const modeText = modeInstruction(input.mode);
  const system = "PRODUCTION MODE: use the plain-text output envelope at the end of this system prompt. "
    + "The native guide below determines shot content, not the outer response format.\n\n"
    + guide.text + "\n\n" + H3_PRODUCTION_RULES + "\n\n" + modeText
    + "\nReturn the production envelope only: <<<PREPEND>>> through <<<END>>>.";
  const dialogueMetadata = built.metadata;
  const dialogueBlock = dialogueBriefBlock(dialogueMetadata);
  const user = [
    "Write the complete ordered production plan for the following brief.",
    `Mode: ${input.mode === "ref2va" ? "Ref2VA" : input.mode === "t2va" ? "text-only T2VA" : MODE_LABEL[input.mode]}.`,
    `Requested episode: ${fmt(episodeSeconds)} seconds. Exactly ${n} clips. `
      + `Every generated clip: ${input.frames} frames at ${COMPILER_FPS} fps (${duration.toFixed(3)} seconds). `
      + `Final story beat at approximately ${remaining.toFixed(3)} seconds within the final clip; `
      + "hold an intentional ending until that clip ends.",
    "",
    `EPISODE BRIEF:\n${built.augmentedBrief}`,
    ...(dialogueBlock ? ["", dialogueBlock] : []),
    "",
    `OUTPUT: exactly ${n} <<<CLIP>>> blocks between <<<PROMPTS>>> and <<<APPEND>>>. Begin <<<PREPEND>>> and finish <<<END>>>.`,
    "Use only the characters, dialogue, reference assets and narrative events in the brief and supplied images. Do not invent new dialogue, characters or events.",
  ].join("\n");
  return {
    system, user, expectedSegments: n, seconds: episodeSeconds, frames: input.frames,
    durationSeconds: duration, brief: built.augmentedBrief, augmentedBrief: built.augmentedBrief,
    metadata: dialogueMetadata, originalBrief,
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

export function stitchProductionPrompt(envelope: { prepend: string; prompts: string[]; append: string }): string {
  // Exact SimplePromptBatcher behavior used by SuperPrompt V7 (comma+space separators).
  const clip = envelope.prompts[0];
  return `${envelope.prepend}${envelope.prepend ? ", " : ""}${clip}${envelope.append ? ", " : ""}${envelope.append}`;
}

const SECTION_NAMES: Record<H3CompilerMode, string[]> = {
  ref2va: ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"],
  t2va: ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"],
  i2va: ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"],
  fl2va: ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"],
  l2va: ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"],
};

/** Insert the authoritative `<Subject N> (Sx)` speaker anchor when the compiler emitted the
 *  exact line but omitted its speaker ID. Only unambiguous metadata matches are touched; wrong
 *  text, wrong IDs, extra lines or missing lines still fail validation. */
export function normalizeDialogueAttribution(prompt: string, metadata: ReturnType<typeof extractDialogueMetadata>): { prompt: string; changed: string[] } {
  let next = String(prompt ?? "");
  const changed: string[] = [];
  const cues = metadata.cues.filter((cue) => cue.speakerId && cue.text);
  if (!cues.length) return { prompt: next, changed };
  for (const cue of cues) {
    let found: RegExpMatchArray | undefined;
    const block = /<d>([\s\S]*?)<\/d>/gi;
    for (const match of next.matchAll(block)) {
      const inner = match[1].replace(/^\s*\[[^\]]+\]\s*/, "").trim();
      if (inner === cue.text.trim()) { found = match; break; }
    }
    if (!found) continue;
    const at = found.index ?? 0;
    const before = next.slice(Math.max(0, at - 800), at);
    const clauseStart = Math.max(before.lastIndexOf("."), before.lastIndexOf("\n"), before.lastIndexOf("!"), before.lastIndexOf("?")) + 1;
    const clause = before.slice(clauseStart);
    const label = cue.subject ?? (cue.picture ? `<Picture ${cue.picture}>` : (cue.speaker ?? "Speaker"));
    const hasExpectedId = new RegExp(`\\(${cue.speakerId}\\)`).test(clause);
    const hasAnyId = /\(S\d+(?:,S\d+)*\)/.test(clause);
    const hasLabel = clause.includes(label);
    if (hasExpectedId && hasLabel) continue;
    const insertion = `${label} (${cue.speakerId}) says: `;
    next = next.slice(0, at) + insertion + next.slice(at);
    changed.push(`line ${cue.order}: speaker ${cue.speakerId} and ${label} anchored before <d>`);
  }
  return { prompt: next, changed };
}

export function validateCompiledH3Prompt(input: {
  prompt: string; mode: H3CompilerMode; metadata: ReturnType<typeof extractDialogueMetadata>;
  referenceCount: number;
}): { valid: true; dialogue_required: number; dialogue_found: number; picture_count: number } {
  const text = input.prompt;
  const issues: string[] = [];
  const sections = SECTION_NAMES[input.mode];
  let cursor = -1;
  const positions: number[] = [];
  for (const section of sections) {
    const at = text.indexOf(`${section}:`);
    positions.push(at);
    if (at < 0) issues.push(`missing section ${section}`);
    else if (at < cursor) issues.push(`section ${section} is out of order`);
    else cursor = at;
  }
  const first = positions[0];
  if (first >= 0 && text.slice(0, first).trim()) issues.push(`unexpected text before ${sections[0]}`);
  for (const [index, section] of sections.entries()) {
    if (positions[index] < 0) continue;
    const start = positions[index] + section.length + 1;
    const next = positions.slice(index + 1).find((at) => at > positions[index]) ?? text.length;
    if (!text.slice(start, next).trim()) issues.push(`empty section ${section}`);
  }
  if (/<\s*(?:subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music|integrated_multimodal_description)\b/i.test(text))
    issues.push("the compiled prompt contains XML-style section tags instead of native H3 fields");
  if (!/\[Shot\s+1\]/.test(text)) issues.push("missing [Shot 1] timeline marker");
  if (/```/.test(text)) issues.push("the compiled prompt contains a code fence");
  if (/(?:^|\n)\s*#{1,6}\s+/.test(text)) issues.push("the compiled prompt contains a Markdown heading");
  const pictureRefs = [...text.matchAll(/<Picture\s+(\d+)>/g)].map((m) => Number(m[1]));
  for (const picture of pictureRefs) {
    if (picture < 1 || picture > Math.max(0, input.referenceCount))
      issues.push(`reference <Picture ${picture}> is outside the ${input.referenceCount} supplied reference image(s)`);
  }
  const rendered = extractRenderedDialogue(text);
  const required = input.metadata.cues.length;
  if (required > 0) {
    const contract = validateDialogueContract(text, contractLines(input.metadata));
    if (!contract.ok) issues.push(...contract.problems);
  } else if (rendered.length > 0) {
    throw new PromptCompilationError("COMPILER_INVENTED_DIALOGUE",
      `COMPILER_INVENTED_DIALOGUE: the brief specifies no spoken dialogue, but the compiler emitted ${rendered.length} spoken line(s); no video was submitted.`,
      rendered.map((line) => `${line.speakerId ?? "?"}: ${line.text.slice(0, 80)}`), { compiled_prompt_sha256: sha256(text) });
  }
  if (issues.length) {
    throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
      `PROMPT_COMPILER_INVALID: the compiled H3 prompt failed validation: ${issues.join("; ")}`,
      issues, { compiled_prompt_sha256: sha256(text) });
  }
  return { valid: true, dialogue_required: required, dialogue_found: rendered.length, picture_count: pictureRefs.length };
}

export type CompileH3Input = CompilationRequest & {
  runner: Runner;
  /** Ordered reference files matching input.references. */
  images: FileValue[];
  signal?: AbortSignal;
};

/** Compile a creative brief into the exact H3 conditioning prompt. Throws on any failure. */
export async function compileH3Prompt(input: CompileH3Input): Promise<{ prompt: string; record: CompilationRecord }> {
  const readiness = compilerReadiness();
  if (!readiness.ready) {
    throw new PromptCompilationError("PROMPT_COMPILER_UNAVAILABLE",
      `PROMPT_COMPILER_UNAVAILABLE: ${readiness.reason ?? "the mandatory SuperPrompt compiler is unavailable"}`,
      [readiness.reason ?? "compiler unavailable"], { readiness });
  }
  const prepared = prepareSuperPromptRequest({
    mode: input.mode, brief: input.brief, dialogue: input.dialogue,
    seconds: input.seconds, frames: input.frames,
    referenceLabels: input.references.map((ref) => ({ slot: ref.slot, label: ref.label, kind: ref.kind })),
  });
  const started = performance.now();
  if (input.images.length !== input.references.length)
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      "PROMPT_COMPILER_FAILED: reference metadata and image bytes are out of sync.",
      [`${input.references.length} references, ${input.images.length} image files`]);
  if (input.images.length > 9) throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
    "PROMPT_COMPILER_FAILED: the H3 compiler supports at most 9 ordered reference images per clip.",
    [`received ${input.images.length} images`]);
  const app = superpromptCompilerApp();
  const callValues: Record<string, unknown> = {
    system_prompt: prepared.system,
    prompt: prepared.user,
    model: COMPILER_MODEL,
  };
  for (const [index, image] of input.images.entries()) callValues[`image${index + 1}`] = image;
  const callStarted = performance.now();
  let raw: string;
  try {
    raw = await input.runner.generateText(app, callValues as Record<string, unknown>, input.signal);
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const detail = (error as Error).message || String(error);
    throw new PromptCompilationError("PROMPT_COMPILER_FAILED",
      `PROMPT_COMPILER_FAILED: the mandatory SuperPrompt compiler failed (${detail}). No video inference was started.`,
      [detail], { compiler_model: COMPILER_MODEL, mode: input.mode });
  }
  const callMs = Math.round((performance.now() - callStarted) * 10) / 10;
  if (!raw?.trim()) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
    "PROMPT_COMPILER_INVALID: the compiler returned an empty response. No video inference was started.");
  const envelope = parseProductionEnvelope(raw, prepared.expectedSegments);
  const prompt = stitchProductionPrompt(envelope);
  if (prompt.length > 200_000) throw new PromptCompilationError("PROMPT_COMPILER_INVALID",
    "PROMPT_COMPILER_INVALID: the compiled H3 prompt exceeds transport limits.");
  // Restore the authoritative speaker anchor when the compiler emitted the exact line without
  // its `(Sx)`, then apply the hard H3 invariants and validate the final conditioning text.
  const normalized = normalizeDialogueAttribution(prompt, prepared.metadata);
  const guarded = enforceH3Prompt(normalized.prompt);
  const finalPrompt = guarded.prompt;
  const validation = validateCompiledH3Prompt({
    prompt: finalPrompt, mode: input.mode, metadata: prepared.metadata, referenceCount: input.references.length,
  });
  const compileMs = Math.round((performance.now() - started) * 10) / 10;
  const record: CompilationRecord = {
    schema: "riverfield-prompt-compilation-v1",
    compiler: {
      id: "superprompt-h3", implementation: COMPILER_IMPLEMENTATION, version: COMPILER_VERSION,
      source: SUPERPROMPT_SOURCE, guide_version: COMPILER_GUIDE_VERSION, mode: input.mode,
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
    brief: prepared.originalBrief,
    brief_sha256: sha256(prepared.originalBrief),
    brief_augmented: prepared.augmentedBrief,
    brief_augmented_sha256: sha256(prepared.augmentedBrief),
    compiled_prompt: finalPrompt,
    compiled_prompt_sha256: sha256(finalPrompt),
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
    normalization: { guard_changed: guarded.changed, dialogue_attribution: normalized.changed },
    validation,
    compiler_version: COMPILER_VERSION,
    system_prompt_version: COMPILER_GUIDE_VERSION,
    compiler_model: COMPILER_MODEL,
    compiler_config: COMPILER_REQUEST_PARAMETERS,
    compile_ms: compileMs,
  };
  return { prompt: finalPrompt, record };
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
