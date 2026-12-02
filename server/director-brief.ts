// The user message a Director prompt writer receives for one window.
//
// It is separated from the HTTP route so the pacing contract can be tested without a server:
// every rewritten window carries its own speech budget, not just the global system prompt.
import { detectLanguage, pacingBrief } from "./pacing.ts";

export type SegmentBrief = {
  appName: string;
  index: number;
  total: number;
  timing: string;
  frames: number;
  draft: string;
  context: string;
  references: string;
  productionMemory?: string;
  /** Canonical identity text for this shot. Riverfield re-injects it after the rewrite. */
  locked?: string;
  language?: string;
};

export function segmentRewriteBrief(input: SegmentBrief): string {
  // A window shorter than one native frame is a fixed-duration app, not a Director window:
  // the budget would be meaningless there.
  const budget = input.frames >= 5 ? pacingBrief(input.frames, { language: input.language ?? detectLanguage(input.draft) }) : "";
  return [
    `You are writing segment ${input.index} of ${input.total} for ${input.appName}.`,
    input.timing,
    budget,
    input.productionMemory ? `Canonical production memory (approved facts; do not contradict them):\n${input.productionMemory}` : "",
    input.locked ? `Canonical identity for this shot (verbatim; Riverfield inserts it after your rewrite, so do not repeat, shorten or paraphrase it):\n${input.locked}` : "",
    input.context,
    `Current draft for segment ${input.index}:\n${input.draft}`,
    input.references,
    `Rewrite only segment ${input.index}. Keep the story continuous with the previous scenes, preserve every named subject and spoken line, and return only the production-ready prompt for this segment. Do not add a segment heading or commentary. Do not pad the scene with filler words or silent pauses. Write only the scene-specific action, dialogue and sound; Riverfield inserts the canonical identity itself.`,
  ].filter(Boolean).join("\n\n");
}
