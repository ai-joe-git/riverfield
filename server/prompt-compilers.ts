// Model-specific prompt compiler registry and discovery contracts.
//
// The native RiverFlash H3 apps gate compilation behind the explicit SuperPrompt toggle (off/absent
// = the direct generated H3 prompt; on = the explicit Prompt Generator production). The other H3
// video workflows remain mandatory SuperPrompt compiled for MCP submissions. RelayVSR is parameter
// validation only. Other families remain direct-input until their own validated compiler is
// ported; this registry is the extension point so unrelated models never receive H3-specific
// instructions.
import type { App } from "./registry.ts";
import { InputError } from "./input-error.ts";
import { nativeFramesForSeconds } from "./riverflash-backend.ts";
import { COMPILER_FPS, compilerReadiness, COMPILER_GUIDE_VERSION, COMPILER_MODEL, COMPILER_VERSION, superPromptEpisodePlan } from "./superprompt-compiler.ts";

export const H3_SUPERPROMPT_APP_IDS = new Set([
  "h3-ref2va-riverflash",
  "h3-fl2va-riverflash",
  "h3-dwd-director", "h3-dwd-ultraframe", "h3-dwd-t2v", "h3-dwd-i2v", "h3-dwd-flf2v",
  // Hidden legacy ComfyUI H3 video apps are compiled too if invoked internally/directly.
  "h3-piflow-r2v", "h3-piflow-t2v", "h3-piflow-i2v", "h3-piflow-flf2v", "h3-piflow-director",
]);

export type H3CompileMode = "ref2va" | "t2va" | "i2va" | "fl2va" | "l2va";

export type PromptCompilerContract = {
  required: boolean;
  kind: "creative_brief" | "parameter_validation" | "direct_input" | "none";
  compiler_id: string | null;
  compiler_version?: string;
  compiler_model?: string;
  compiler_ready?: boolean;
  compiler_error?: string;
  modes?: H3CompileMode[];
  input_field: string | null;
  accepted_fields: string[];
  contract: string;
  manual_input_role?: "direct_prompt" | null;
  manual_contract?: string;
  guidance: string;
};

export function isH3CompilerApp(app: Pick<App, "id"> | string | undefined | null): boolean {
  const id = typeof app === "string" ? app : app?.id;
  return Boolean(id && H3_SUPERPROMPT_APP_IDS.has(id));
}

export function h3CompilerInput(app: App): string | null {
  for (const id of ["prompt", "global_prompt", "window_prompt"]) {
    if (app.inputs.some((input) => input.id === id)) return id;
  }
  return null;
}

export function h3CompilerMode(app: Pick<App, "id"> | string, values: Record<string, unknown> = {}): H3CompileMode {
  const id = typeof app === "string" ? app : app.id;
  if (id === "h3-fl2va-riverflash") {
    const first = values.first_frame !== undefined && values.first_frame !== null;
    const last = values.last_frame !== undefined && values.last_frame !== null;
    return first && last ? "fl2va" : first ? "i2va" : last ? "l2va" : "t2va";
  }
  if (id === "h3-ref2va-riverflash" || id === "h3-piflow-r2v") return "ref2va";
  if (id === "h3-dwd-t2v" || id === "h3-piflow-t2v") return "t2va";
  if (id === "h3-dwd-i2v" || id === "h3-piflow-i2v") return "i2va";
  if (id === "h3-dwd-flf2v" || id === "h3-piflow-flf2v") return "fl2va";
  if (id === "h3-dwd-director" || id === "h3-piflow-director") {
    return String(values.flex_mode ?? "ref2va") === "fl2va" ? "fl2va" : "ref2va";
  }
  // Any other Ref2VA-capable app with supplied reference pictures uses the Ref2VA grammar;
  // otherwise the shared V8 node 226 guide/T2VA mode is used with no images.
  const images = Object.entries(values).some(([key, value]) => /^image\d+$/.test(key) && value !== undefined && value !== null);
  return images ? "ref2va" : "t2va";
}

export function h3CompilerFrames(app: App, values: Record<string, unknown>): { seconds: number; frames: number } {
  const numberValue = (value: unknown, fallback: number) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const durationDefault = Number(app.inputs.find((input) => input.id === "duration")?.default ?? 5) || 5;
  if (app.id === "h3-ref2va-riverflash" || app.id === "h3-fl2va-riverflash" || app.id === "h3-piflow-r2v") {
    const seconds = numberValue(values.duration, durationDefault);
    return { seconds, frames: nativeFramesForSeconds(seconds) };
  }
  if (app.id.startsWith("h3-dwd-")) {
    if (numberValue(values.frames, 0) > 0) {
      const frames = Math.max(5, Math.round(numberValue(values.frames, 124)));
      return { seconds: numberValue(values.duration, frames / 24), frames };
    }
    const seconds = numberValue(values.duration, durationDefault);
    return { seconds, frames: nativeFramesForSeconds(seconds) };
  }
  if (app.id === "h3-piflow-t2v" || app.id === "h3-piflow-i2v" || app.id === "h3-piflow-flf2v") {
    const seconds = numberValue(values.duration, durationDefault);
    return { seconds, frames: nativeFramesForSeconds(seconds) };
  }
  if (app.id === "h3-piflow-director") {
    const seconds = numberValue(values.duration, durationDefault);
    return { seconds, frames: nativeFramesForSeconds(seconds) };
  }
  const frames = Math.max(5, Math.round(numberValue(values.frames, 124)));
  return { seconds: numberValue(values.duration, frames / 24), frames };
}

export function h3CompilerReferences(app: App, values: Record<string, unknown>): Array<{ slot: string; file: { bytes: Uint8Array; name?: string; type?: string } }> {
  const out: Array<{ slot: string; file: { bytes: Uint8Array; name?: string; type?: string } }> = [];
  for (const input of app.inputs) {
    // First/last frames are endpoint conditioning, never Ref2VA reference pictures.
    if (input.type !== "image" || !/^image\d+$/.test(input.id)) continue;
    const value = values[input.id] as { bytes?: Uint8Array; name?: string; type?: string } | undefined;
    if (value?.bytes instanceof Uint8Array) out.push({ slot: input.id, file: value as { bytes: Uint8Array; name?: string; type?: string } });
  }
  return out;
}

/** True when this app exposes the functional SuperPrompt production toggle (the native
 *  RiverFlash H3 apps). The toggle is a control input, never a ComfyUI binding. */
export function h3SuperpromptToggleAvailable(app: Pick<App, "id" | "inputs">): boolean {
  return isH3CompilerApp(app) && app.inputs.some((input) => input.id === "superprompt");
}

/** The explicit SuperPrompt toggle value a caller supplied (forms and MCP send "true"/"false").
 *  Only an explicit true enables production; on the native RiverFlash H3 apps an absent or false
 *  value takes the direct native prompt path (GUI and MCP alike). */
export function h3SuperpromptRequested(value: unknown): boolean {
  return value === true || value === "true" || value === "1" || value === "on";
}

/** True when this app exposes the explicit SimplePromptBatcher production inputs (the native
 *  RiverFlash H3 apps). Like the SuperPrompt toggle these are control inputs, never ComfyUI
 *  bindings: the caller supplies the shared prepend, the ordered scene briefs (one per line)
 *  and the optional append, and Riverfield combines them with the original node semantics. */
export function h3ExplicitBatcherAvailable(app: Pick<App, "id" | "inputs">): boolean {
  return isH3CompilerApp(app) && app.inputs.some((input) => input.id === "batch_briefs");
}

/** Split the explicit batcher's ordered scene-briefs field: one brief per line, each trimmed;
 *  empty lines carry nothing and are dropped. Technical only — agreement between the brief
 *  count and the segment count derived by the production arithmetic is checked by the caller. */
export function parseBatchBriefs(text: string): string[] {
  return String(text ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
}

export type H3ProductionPlan = {
  /** Total production duration exactly as the caller requested it. */
  requestedTotalSeconds: number;
  /** Integer episode seconds handed to the V8 compiler (int()/episode_seconds semantics; capped
   *  to the snapped clip duration when the plan resolves to a single segment). */
  episodeSeconds: number;
  /** Segment duration exactly as requested (pre-snap). */
  segmentRequestedSeconds: number;
  /** Snapped native frame count of every segment (the exact V8 frame-grid contract). */
  segmentFrames: number;
  /** Actual snapped duration of every segment: segmentFrames / 24. */
  segmentDurationSeconds: number;
  /** Authoritative segment count derived by Riverfield, never trusted from the client. */
  segmentCount: number;
  /** V8 final-story-beat timing inside the final clip. */
  finalClipRemainingSeconds: number;
  assembledFrames: number;
  assembledSeconds: number;
};

/** Derive the complete multi-segment production plan from the total duration and the segment
 *  duration, with the exact V8 episode arithmetic. `duration` is the total production duration
 *  when the SuperPrompt toggle is on; `segment_duration` is the requested length of every
 *  segment. The segment count is calculated here and a client-supplied `segment_count` must
 *  agree with it. */
export function h3ProductionPlan(app: Pick<App, "id">, values: Record<string, unknown>): H3ProductionPlan {
  const totalRaw = Number(values.duration);
  const segmentRaw = Number(values.segment_duration ?? 10);
  if (!Number.isFinite(totalRaw) || totalRaw <= 0)
    throw new InputError("duration: expected a positive total production duration in seconds.");
  if (!Number.isFinite(segmentRaw) || segmentRaw <= 0)
    throw new InputError("segment_duration: expected a positive segment duration in seconds.");
  // V8 RiverfieldEpisodeRequest casts episode_seconds with int(): honor integer total semantics.
  const episodeSeconds = Math.max(1, Math.trunc(totalRaw));
  const segmentFrames = nativeFramesForSeconds(segmentRaw);
  const { segmentCount } = superPromptEpisodePlan(episodeSeconds, segmentFrames);
  const supplied = values.segment_count === undefined || values.segment_count === null || values.segment_count === ""
    ? undefined : Math.trunc(Number(values.segment_count));
  if (supplied !== undefined && (!Number.isFinite(supplied) || supplied !== segmentCount))
    throw new InputError(`segment_count is derived by Riverfield: ${totalRaw}s at ${segmentRaw}s segments resolves to ${segmentCount} segment(s), not ${String(values.segment_count)}.`);
  const segmentDurationSeconds = segmentFrames / COMPILER_FPS;
  // A single-segment plan caps to the actual snapped clip duration, exactly like the legacy
  // single-clip compiler request; a multi-segment plan uses the integer total.
  const plannedEpisode = segmentCount === 1 ? Math.min(episodeSeconds, segmentDurationSeconds) : episodeSeconds;
  const { remainingSeconds } = superPromptEpisodePlan(plannedEpisode, segmentFrames);
  return {
    requestedTotalSeconds: totalRaw,
    episodeSeconds: plannedEpisode,
    segmentRequestedSeconds: segmentRaw,
    segmentFrames,
    segmentDurationSeconds,
    segmentCount,
    finalClipRemainingSeconds: remainingSeconds,
    assembledFrames: segmentCount * segmentFrames,
    assembledSeconds: (segmentCount * segmentFrames) / COMPILER_FPS,
  };
}

export function promptCompilerContractForApp(app: Pick<App, "id" | "section" | "inputs">): PromptCompilerContract {
  if (isH3CompilerApp(app)) {
    const readiness = compilerReadiness();
    const inputField = h3CompilerInput(app as App);
    return {
      required: true,
      kind: "creative_brief",
      compiler_id: "superprompt-h3",
      compiler_version: COMPILER_VERSION,
      compiler_model: COMPILER_MODEL,
      compiler_ready: readiness.ready,
      ...(readiness.reason ? { compiler_error: readiness.reason } : {}),
      modes: app.id === "h3-dwd-t2v" || app.id === "h3-piflow-t2v" ? ["t2va"]
        : app.id === "h3-dwd-i2v" || app.id === "h3-piflow-i2v" ? ["i2va"]
        : app.id === "h3-dwd-flf2v" || app.id === "h3-piflow-flf2v" ? ["fl2va"]
        : app.id === "h3-fl2va-riverflash" ? ["t2va", "i2va", "l2va", "fl2va"]
        : ["ref2va", "t2va"],
      input_field: inputField,
      accepted_fields: ["prompt", "creative_brief"],
      contract: "creative_brief",
      manual_input_role: "direct_prompt",
      manual_contract: "direct_prompt",
      guidance: "Riverfield is an execution engine: the external LLM is the director. "
        + "The native RiverFlash H3 apps expose the SuperPrompt toggle as their ONLY compile gate (GUI and MCP alike). "
        + "superprompt=false or absent: prompt is the direct generated H3 prompt, submitted byte-for-byte as one clip without "
        + "the compiler or rewriting. "
        + "superprompt=true: explicit Prompt Generator production — supply the manual SimplePromptBatcher inputs: batch_prepend "
        + "(shared prepend), batch_briefs (ordered scene briefs, exactly one plain scene brief per line) and optional "
        + "batch_append; a single clip uses the prompt field as one scene brief. Configure production through duration (TOTAL "
        + "production duration) and segment_duration (requested segment length); segment_count is derived by Riverfield (a "
        + "supplied value must agree). The original batcher semantics combine the shared prepend/append with each ordered "
        + "brief, and each combined brief is fed VERBATIM into one independent original Prompt Generator generation: the "
        + "authoritative original system prompt (supplied TXT file — ref2va minimax h3 sytem.txt for Ref2VA with the ordered "
        + "reference images, fl2va et t2v et i2v minimax.txt for the shared modes with none — exact bytes, header lines, "
        + "whitespace and final instructions included; never a ComfyUI workflow node extract) sent byte-for-byte under the "
        + "manual generation parameters — no internal creative director, no injected instructions, no normalization. Each "
        + "native H3 prompt is then executed verbatim by RiverFlash through the "
        + "existing sequential segment renders and lossless ordered assembly. The brief count must agree with the derived "
        + "segment count; compile_only=true records the generated native prompts in the run's compilation receipt and text "
        + "outputs without launching any video render. "
        + "The other H3 video apps keep the legacy mandatory V8 SuperPrompt flow for MCP submissions: pass a plain creative "
        + "brief in prompt or creative_brief.brief; the raw Qwen3.8-27B TextGenerateV2 generator with V8 model settings, "
        + "guide node 47 (Ref2VA) or node 226 (FL2VA/I2VA/T2VA), the exact RiverfieldEpisodeInstructions prompt and "
        + "production envelope compile it, and the generated prompts are passed through unchanged. "
        + "No semantic validation, normalization, guard, repair or retry is applied on any path; "
        + "the receipt records inputs, raw outputs, compiled prompts, guide hashes, settings and timings.",
    };
  }
  if (app.id === "relayvsr-upscale") {
    return {
      required: false,
      kind: "parameter_validation",
      compiler_id: "relayvsr-parameter-validation",
      input_field: null,
      accepted_fields: [],
      contract: "no_generative_prompt",
      guidance: "This workflow has no prompt input and does not rewrite prompts. Pass the video reference asset through reference_assets (slot video) and choose the matching x2/x4 DIT + Flash VAE pair, detail 0..1 and seed through workflow_parameters. "
        + "Riverfield validates the model pair and parameter ranges only; no generative prompt or H3 SuperPrompt is applied.",
    };
  }
  const promptInputs = app.inputs.filter((input) => ["prompt", "global_prompt", "style", "lyrics", "text", "description"].includes(input.id)).map((input) => input.id);
  if (!promptInputs.length) {
    return {
      required: false, kind: "none", compiler_id: null, input_field: null, accepted_fields: [],
      contract: "no_prompt", guidance: "No generative prompt is required for this workflow; its declared parameters are validated.",
    };
  }
  return {
    required: false,
    kind: "direct_input",
    compiler_id: null,
    input_field: promptInputs.includes("prompt") ? "prompt" : promptInputs[0],
    accepted_fields: promptInputs,
    contract: "direct_prompt",
    guidance: "This workflow accepts its declared prompt/style/text field directly. No H3 SuperPrompt compiler is applied to unrelated model families; "
      + "a model-specific compiler can be registered later without changing the six-tool MCP surface.",
  };
}

export function promptCompilerDiscovery(): {
  h3_superprompt: ReturnType<typeof compilerReadiness>;
  contracts: Record<string, string>;
} {
  return {
    h3_superprompt: compilerReadiness(),
    contracts: {
      "h3-video": "the native RiverFlash H3 apps use the SuperPrompt toggle as their only compile gate: off/absent = the direct generated H3 prompt submitted byte-for-byte without the compiler; on = explicit Prompt Generator production where the manual SimplePromptBatcher inputs (shared prepend, ordered scene briefs one per line, optional append) are combined with the original node semantics and each combined brief is compiled independently by the original Prompt Generator with the authoritative original system prompt (the supplied TXT files — exact bytes, header lines, whitespace and final instructions included — never a workflow-node extract) and the manual generation parameters, the native prompts are executed verbatim by RiverFlash with lossless ordered assembly, and an optional compile-only mode records the native prompts without rendering; the other H3 apps keep the mandatory legacy V8 SuperPrompt flow (guide nodes 47/226 + production envelope) via raw Qwen3.8-27B TextGenerateV2; generated prompts passed through unchanged on every path",
      "relayvsr-upscale": "parameter validation only; no generative prompt",
      "image/audio/ltx/utility": "direct declared inputs; family-specific compiler slots reserved, not applied cross-family",
    },
  };
}

export { COMPILER_GUIDE_VERSION };
