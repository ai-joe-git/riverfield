import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { H3_PLATOS_DONOR } from "../web/js/h3-text-encoder.js";
import type { ApiWorkflow, App } from "./registry.ts";

const keyName = (family: string) => `minimax_h3_32b_pk_lora_vision_${family}.safetensors`;
const defaultKey = keyName("qwen3.8_27b");
const nativeEncoder = "p-h3-image_text_encoder_int8_convrot.safetensors";
const donorFamilies = [
  { key: "qwen3.8_27b", label: "Qwen 3.8 27B", pattern: /^(?:qwen3\.8_27b_(?:w4a8|uncensored_heretic_w4a8_convrot_v2)|huihui-qwen3\.8-27b-abliterated_int8_convrot)\.safetensors$/i },
  ...["0.8", "2", "4", "9"].map(size => ({
    key: `qwen3.5_${size}b`, label: `Qwen 3.5 ${size}B`,
    pattern: new RegExp(`^qwen3\\.5_${size.replace(".", "\\.")}b_(?:bf16|fp16|int8_convrot|w4a8|w4a8_gptq|uncensored_w4a8)\\.safetensors$`, "i"),
  })),
  ...["e2b", "e4b", "12b", "26b_a4b", "31b"].map(size => ({
    key: `gemma4_${size}`, label: `Gemma 4 ${size.toUpperCase()}`,
    pattern: new RegExp(`^gemma4_${size}_(?:it_)?(?:bf16|fp16|int8_convrot|w4a8|it_uncensored_heretic_w4a8|uncensored_heretic_w4a8)\\.safetensors$`, "i"),
  })),
  { key: "inkling2_mini", label: "Inkling 2 Mini", pattern: /^inkling2[_-]mini(?:_(?:bf16|fp16|int8_convrot|w4a8))?\.safetensors$/i },
];

function projectionFor(filename: unknown) {
  if (typeof filename !== "string") return undefined;
  return donorFamilies.find(family => family.pattern.test(filename));
}

/** Only advertise locally paired donors. Keep the bundled choices on remote and fresh installs. */
export function h3EncoderOptions(app: App, modelsRoot = join(process.env.COMFYUI_ROOT ||
    "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI", "models")) {
  const field = app.inputs.find(input => input.id === "clip_name");
  if (!field?.options || !Object.values(app.graph ?? {}).some(node =>
    node.class_type === "PlatosKeyPatchCLIP" && node.inputs.key_file === defaultKey)) return;
  let files: string[] = [];
  try { files = readdirSync(join(modelsRoot, "text_encoders")).sort(); } catch { /* local models are optional */ }
  const builtIn = field.options.filter(option => option.value === field.default || option.value === nativeEncoder);
  const local = files.flatMap(filename => {
    if (builtIn.some(option => option.value === filename)) return [];
    const family = projectionFor(filename);
    if (!family || !existsSync(join(modelsRoot, "clip_projections", keyName(family.key)))) return [];
    return [{ value: filename, label: `${family.label} + Plato’s Key Vision · ${filename.replace(/\.safetensors$/, "")}` }];
  });
  field.options = [...builtIn, ...local];
}

/** Each projected render donor gets its calibrated Vision key. Native encoders bypass the patch. */
export function wireH3TextEncoder(graph: ApiWorkflow): void {
  for (const [patchId, patch] of Object.entries(graph)) {
    if (patch.class_type !== "PlatosKeyPatchCLIP" || patch.inputs.key_file !== defaultKey) continue;
    const source = patch.inputs.clip;
    if (!Array.isArray(source) || source[1] !== 0) continue;
    const loader = graph[source[0]];
    if (loader?.class_type !== "CLIPLoader") continue;
    const family = projectionFor(loader.inputs.clip_name);
    if (family || loader.inputs.clip_name === H3_PLATOS_DONOR) {
      loader.inputs.type = "minimax";
      patch.inputs.key_file = family ? keyName(family.key) : defaultKey;
      continue;
    }
    for (const node of Object.values(graph)) {
      for (const [field, value] of Object.entries(node.inputs)) {
        if (Array.isArray(value) && value[0] === patchId && value[1] === 0) node.inputs[field] = source;
      }
    }
    delete graph[patchId];
  }
}
