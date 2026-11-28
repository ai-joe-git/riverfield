import { renderProfileCapability } from "../web/js/render-profile.js";
import type { App } from "./registry.ts";

export const DIRECTOR_ENHANCER_MODEL = "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors";

type DirectorApp = Pick<App, "id" | "inputs">;

/** MCP render defaults belong at the Riverfield boundary, independent of the calling harness. */
export function directorRequestDefaults(app: DirectorApp, requested: Record<string, unknown>) {
  if (!/(?:^|-)director(?:-|$)/.test(app.id)) return requested;
  const values = { ...requested };
  const input = (id: string) => app.inputs.find(field => field.id === id);
  if (input("prompt_enhancer")) values.prompt_enhancer ??= true;
  const model = input("enhancer_model");
  if (model?.options?.some(option => option.value === DIRECTOR_ENHANCER_MODEL))
    values.enhancer_model ??= DIRECTOR_ENHANCER_MODEL;
  const steps = input("steps");
  if (steps && (steps.options ? steps.options.some(option => option.value === 8) : (steps.min ?? 0) <= 8 && (steps.max ?? 8) >= 8))
    values.steps ??= 8;
  const capability = renderProfileCapability(app);
  const explicitUpscale = values.production_upscale ?? values.upscale;
  const production = values.render_profile === "production" || (values.render_profile == null &&
    (values.production_megapixels != null || Number(values.megapixels) > 0.1 || explicitUpscale === "x2" || explicitUpscale === "x4"));
  if (capability) {
    values.render_profile ??= production ? "production" : "build";
    if (values.render_profile === "production") {
      values.production_megapixels ??= values.megapixels ?? (capability.production_default_megapixels === 0.4 ? 0.4 : 0.3);
      if (capability.upscale) values.production_upscale ??= values.upscale ?? "x2";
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
