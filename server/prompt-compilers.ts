// Model-specific prompt compiler registry and discovery contracts.
//
// H3 video workflows are mandatory SuperPrompt compiled. RelayVSR is parameter validation only.
// Other families remain direct-input until their own validated compiler is ported; this registry
// is the extension point so unrelated models never receive H3-specific instructions.
import type { App } from "./registry.ts";
import { nativeFramesForSeconds } from "./riverflash-backend.ts";
import { compilerReadiness, COMPILER_GUIDE_VERSION, COMPILER_MODEL, COMPILER_VERSION } from "./superprompt-compiler.ts";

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
      guidance: "MCP / execution-only submissions: pass a plain creative brief in prompt or creative_brief.brief. "
        + "Riverfield runs the exact V8 SuperPrompt flow with the raw Qwen3.8-27B TextGenerateV2 generator and V8 model settings, "
        + "selects guide node 47 (Ref2VA) when reference images are supplied or guide node 226 (FL2VA/I2VA/T2VA) with no images, "
        + "builds the exact RiverfieldEpisodeInstructions prompt, parses the V8 production envelope, stitches it with SimplePromptBatcher "
        + "and the generated prompt is passed through unchanged. No semantic validation, normalization, guard, repair or retry is applied; "
        + "the receipt records brief, raw output, compiled prompt, guide/envelope hashes, settings and timings. "
        + "The app prompt field for manual GUI / /api/apps/:id/run is the direct generated H3 prompt, submitted byte-for-byte without the compiler or rewriting.",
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
      "h3-video": "mandatory V8 SuperPrompt flow (guide nodes 47/226 + production envelope) via raw Qwen3.8-27B TextGenerateV2; generated prompt stitched and passed through unchanged; manual GUI prompt is direct H3 input",
      "relayvsr-upscale": "parameter validation only; no generative prompt",
      "image/audio/ltx/utility": "direct declared inputs; family-specific compiler slots reserved, not applied cross-family",
    },
  };
}

export { COMPILER_GUIDE_VERSION };
