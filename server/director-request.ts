import { renderProfileCapability } from "../web/js/render-profile.js";
import { PI_H3_ADAPTERS, PI_H3_PROFILES, PI_H3_VERSION, migratePiH3AdapterNames } from "../web/js/pi-h3.js";
import type { App } from "./registry.ts";

export const DIRECTOR_ENHANCER_MODEL = "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors";

/** The default video pipeline: pi-H3 1.5 DWD, FL2VA, 0.4 MP, 2 steps, no upscale, no enhancer. */
export const PI_H3_PIPELINE = Object.freeze({
  version: PI_H3_VERSION,
  megapixels: PI_H3_PROFILES.build.megapixels,
  steps: PI_H3_PROFILES.build.steps,
  productionMegapixels: PI_H3_PROFILES.production.megapixels,
  productionSteps: PI_H3_PROFILES.production.steps,
  upscale: "",
  prompt_enhancer: false,
  adapters: PI_H3_ADAPTERS,
});

/**
 * A saved Director batch records the enhancer state the Workspace preparation approved. A
 * plain (unmanaged) run owns its own prompts, so that recorded value only survives when the
 * caller restated it; otherwise the app and the pipeline decides (pi-H3 runs without it).
 */
export function plainBatchValues(
  saved: Record<string, unknown>,
  overrides: Record<string, unknown>,
  supplied: Record<string, unknown>,
) {
  const values = migratePiH3AdapterNames({ ...saved, ...overrides }) as Record<string, unknown>;
  if (supplied.prompt_enhancer === undefined) delete values.prompt_enhancer;
  return values;
}

type DirectorApp = Pick<App, "id" | "inputs">;

/** MCP render defaults belong at the Riverfield boundary, independent of the calling harness. */
export function directorRequestDefaults(app: DirectorApp, requested: Record<string, unknown>) {
  const isDirector = /(?:^|-)director(?:-|$)/.test(app.id);
  const capability = renderProfileCapability(app);
  if (!isDirector && !capability?.profileSteps) return requested;
  const values = { ...requested };
  const input = (id: string) => app.inputs.find(field => field.id === id);
  // Ref2VA is the pipeline default: the caller can reference any approved character, place,
  // prop or voice, and the dedicated checkpoint is selected unless the caller chose one.
  if (input("flex_mode")) values.flex_mode ??= "ref2va";
  // The checkpoint is independent of the mode on this stack: the verified workflow runs
  // Ref2VA conditioning through the FL2VA INT8 ConvRot DiT. Leave the app default in place;
  // a caller may still select the REF2VA checkpoint explicitly.
  // pi-H3 DWD is the default video pipeline and it runs without the inline enhancer: the
  // caller writes the prompts. Every other Director keeps the enhancer unless it is refused.
  const piH3 = app.id.startsWith("h3-piflow-") || app.id.startsWith("h3-dwd-");
  if (input("prompt_enhancer")) values.prompt_enhancer ??= !piH3;
  const model = input("enhancer_model");
  if (isDirector && model?.options?.some(option => option.value === DIRECTOR_ENHANCER_MODEL))
    values.enhancer_model ??= DIRECTOR_ENHANCER_MODEL;
  const steps = input("steps");
  if (steps && (steps.options ? steps.options.some(option => option.value === 8) : (steps.min ?? 0) <= 8 && (steps.max ?? 8) >= 8))
    values.steps ??= 8;
  const explicitUpscale = values.production_upscale ?? values.upscale;
  const production = values.render_profile === "production" || (values.render_profile == null &&
    (values.production_megapixels != null || Number(values.megapixels) > (capability?.build_megapixels ?? 0.1) || explicitUpscale === "x2" || explicitUpscale === "x4"));
  if (capability) {
    values.render_profile ??= production ? "production" : "build";
    if (values.render_profile === "production") {
      values.production_megapixels ??= values.megapixels ?? capability.production_default_megapixels;
      if (capability.upscale) {
        const upscale = explicitUpscale ?? (capability.profileSteps ? capability.production_default_upscale : "x2");
        if (input("production_upscale")) values.production_upscale = upscale;
        else {
          values.upscale = upscale;
          delete values.production_upscale;
        }
      }
    } else {
      // Build & Test is the default tier for the pi-H3 pipeline: 0.4 MP, 2 steps, no upscale.
      if (piH3) {
        if (input("megapixels")) values.megapixels ??= PI_H3_PIPELINE.megapixels;
        if (input("build_megapixels")) values.build_megapixels ??= PI_H3_PIPELINE.megapixels;
        if (input("build_steps")) values.build_steps ??= PI_H3_PIPELINE.steps;
      }
      if (capability.buildAdjustable && values.megapixels !== undefined) values.build_megapixels ??= values.megapixels;
    }
  } else if (input("megapixels")) {
    const resolution = input("megapixels")!;
    values.megapixels = production ? values.production_megapixels ?? values.megapixels ?? 0.3 : values.megapixels ?? Math.max(0.1, resolution.min ?? 0.1);
    if (input("upscale")) values.upscale = production ? explicitUpscale ?? "x2" : "";
    // This Director exposes resolution and upscale directly, without profile fields.
    if (!input("render_profile")) delete values.render_profile;
    if (!input("production_megapixels")) delete values.production_megapixels;
    if (!input("production_upscale")) delete values.production_upscale;
  }
  return values;
}
