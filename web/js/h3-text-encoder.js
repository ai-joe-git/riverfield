// The native p-H3 encoder and the projected Qwen donor have different CLIP contracts.
export const H3_PLATOS_DONOR = "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors";

const legacy = /^qwen3vl_32b_minimax_h3_(?:int8_convrot|nvfp4_awq|ultra_uncensored_heretic_int8_convrot)\.safetensors$/;

export function migrateH3Clip(input, value) {
  if (input?.id === "clip_name" && typeof value === "string" && legacy.test(value) &&
      input.options?.some(option => option.value === H3_PLATOS_DONOR)) return H3_PLATOS_DONOR;
  return value;
}
