// Official Qwen4 thinking-mode profile for Riverfield intelligence tasks.
//
// Source: Qwen/Qwen4-35B-A3B model card (thinking mode: temperature 1.0, top_p 0.95,
// top_k 20, min_p 0.0, presence_penalty 0.0, repetition_penalty 1.0; reasoning_effort
// high is the default, xhigh is for quality-critical tasks) and the installed Halogen
// 0.23.1 API, which applies `reasoning_effort`, `enable_thinking`, `preserve_thinking`,
// `max_tokens` and `max_thinking_tokens` through the native Qwen4 chat template.
//
// The original ComfyUI workflow still owns the task instructions and output contract. These
// profiles replace only inference-time sampling, thinking and budget controls.

export type Qwen4ReasoningEffort = "high" | "xhigh";
export type Qwen4TaskClass =
  | "prompt-writer" | "observer" | "reference-qa" | "visual" | "comparison" | "continuity"
  | "studio" | "studio-review" | "studio-repair" | "ltx" | "image-prompt" | "sfx";

export type Qwen4QualityProfile = {
  task: Qwen4TaskClass;
  description: string;
  temperature: number;
  topP: number;
  topK: number;
  minP: number;
  presencePenalty: number;
  repetitionPenalty: number;
  enableThinking: true;
  preserveThinking: true;
  reasoningEffort: Qwen4ReasoningEffort;
  /** Total budget for reasoning + final answer, as the installed API defines it. */
  maxTokens: number;
  /** Requested reasoning cap; the server also reserves its answer room from maxTokens. */
  maxThinkingTokens: number;
  /** The server's default final-answer reservation, 15% of maxTokens (min 1024). */
  answerRoom: number;
  seed: number;
};

const BASE = {
  temperature: 1.0 as const, topP: 0.95 as const, topK: 20, minP: 0.0, presencePenalty: 0.0,
  repetitionPenalty: 1.0, enableThinking: true as const, preserveThinking: true as const, seed: 0,
};

const profiles: Record<Qwen4TaskClass, Omit<Qwen4QualityProfile, "answerRoom">> = {
  "prompt-writer": { ...BASE, task: "prompt-writer", reasoningEffort: "high", maxTokens: 57_344, maxThinkingTokens: 32_768,
    description: "H3/T2VA/Ref2VA prompt writing; high reasoning, ample final-answer room." },
  observer: { ...BASE, task: "observer", reasoningEffort: "high", maxTokens: 57_344, maxThinkingTokens: 32_768,
    description: "Asset and identity transcription; high reasoning." },
  "reference-qa": { ...BASE, task: "reference-qa", reasoningEffort: "xhigh", maxTokens: 73_728, maxThinkingTokens: 49_152,
    description: "Independent reference-image QA; xhigh reasoning." },
  visual: { ...BASE, task: "visual", reasoningEffort: "xhigh", maxTokens: 73_728, maxThinkingTokens: 49_152,
    description: "Independent visual observation; xhigh reasoning." },
  comparison: { ...BASE, task: "comparison", reasoningEffort: "xhigh", maxTokens: 73_728, maxThinkingTokens: 49_152,
    description: "Candidate-vs-intent comparison; xhigh reasoning." },
  continuity: { ...BASE, task: "continuity", reasoningEffort: "xhigh", maxTokens: 98_304, maxThinkingTokens: 65_536,
    description: "Senior continuity review; xhigh reasoning and the largest answer room." },
  studio: { ...BASE, task: "studio", reasoningEffort: "high", maxTokens: 73_728, maxThinkingTokens: 49_152,
    description: "Studio design, outline and screenplay writing; high reasoning." },
  "studio-review": { ...BASE, task: "studio-review", reasoningEffort: "xhigh", maxTokens: 73_728, maxThinkingTokens: 49_152,
    description: "Studio design QA, adjudication and patch review; xhigh reasoning." },
  "studio-repair": { ...BASE, task: "studio-repair", reasoningEffort: "xhigh", maxTokens: 73_728, maxThinkingTokens: 49_152,
    description: "Studio repair and revision; xhigh reasoning." },
  ltx: { ...BASE, task: "ltx", reasoningEffort: "high", maxTokens: 40_960, maxThinkingTokens: 24_576,
    description: "LTX prompt writing; high reasoning, 4-8 sentence answer contract." },
  "image-prompt": { ...BASE, task: "image-prompt", reasoningEffort: "high", maxTokens: 57_344, maxThinkingTokens: 32_768,
    description: "Image prompt expansion; high reasoning." },
  sfx: { ...BASE, task: "sfx", reasoningEffort: "high", maxTokens: 57_344, maxThinkingTokens: 32_768,
    description: "Compatible audio/SFX prompt writing; high reasoning." },
};

export function qwen4Profile(task: Qwen4TaskClass): Qwen4QualityProfile {
  const profile = profiles[task];
  return { ...profile, answerRoom: Math.max(1024, Math.floor(profile.maxTokens * 0.15)) };
}

/** Request fields understood by the installed Halogen 0.23.1 API. */
export function qwen4RequestParameters(profile: Qwen4QualityProfile): Record<string, unknown> {
  return {
    stream: false,
    temperature: profile.temperature,
    top_p: profile.topP,
    top_k: profile.topK,
    min_p: profile.minP,
    presence_penalty: profile.presencePenalty,
    repetition_penalty: profile.repetitionPenalty,
    enable_thinking: profile.enableThinking,
    preserve_thinking: profile.preserveThinking,
    reasoning_effort: profile.reasoningEffort,
    max_tokens: profile.maxTokens,
    max_thinking_tokens: profile.maxThinkingTokens,
    seed: profile.seed,
  };
}

export function qwen4OutputChars(profile: Qwen4QualityProfile): number {
  // The final answer room is the only content Riverfield may consume. Six characters per
  // token is a generous bound for English prompts and JSON; it is not a generation cap.
  return Math.max(12_000, profile.answerRoom * 6);
}
