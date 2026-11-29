import { H3_PLATOS_DONOR } from "../web/js/h3-text-encoder.js";
import type { ApiWorkflow } from "./registry.ts";

const keyFile = "minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors";

/** Apply the calibrated key only to its donor. Other native encoders bypass it. */
export function wireH3TextEncoder(graph: ApiWorkflow): void {
  for (const [patchId, patch] of Object.entries(graph)) {
    if (patch.class_type !== "PlatosKeyPatchCLIP" || patch.inputs.key_file !== keyFile) continue;
    const source = patch.inputs.clip;
    if (!Array.isArray(source) || source[1] !== 0) continue;
    const loader = graph[source[0]];
    if (loader?.class_type !== "CLIPLoader") continue;
    if (loader.inputs.clip_name === H3_PLATOS_DONOR) {
      loader.inputs.type = "minimax";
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
