// Shared identity and receipt for one Studio intelligence request. Every Studio task records
// which backend actually answered, its checkpoint/runtime, token accounting and latency; the
// receipt is durable in StudioState.intelligence.
export type StudioIntelligenceTask =
  | "style_direction" | "production_design" | "production_design_qa" | "design_adjudicate"
  | "design_patch" | "screenplay_outline" | "screenplay_repair" | "screenplay_revise" | "creative_plan" | "identity_bootstrap"
  | "h3_prompt" | "asset_analysis" | "qa_observation" | "reference_qa" | "comparison" | "continuity";

export type StudioIntelligenceReceipt = {
  task: StudioIntelligenceTask;
  backend: string;
  model: string;
  runtimeVersion?: string;
  at: string;
  ms: number;
  systemSha256?: string;
  userSha256?: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  answerTokens?: number;
  finishReason?: string;
  requestParameters?: Record<string, unknown>;
  references?: Array<{ slot: string; sha256: string }>;
};

export type StudioCompletion = { text: string; receipt: StudioIntelligenceReceipt };
