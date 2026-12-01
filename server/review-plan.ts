// The review contract applied to a finished run.
//
// "Review" here is a measurement, not a claim: the calling agent samples the timestamps this
// plan returns (media frame → its own vision), reads the result, and reports what it actually
// saw. Quick is systematic and cheap; deep is the shot-by-shot pass the user asks for.
export type ReviewDepth = "quick" | "deep";

const QUICK_SAMPLES = [0.12, 0.5, 0.88];
const DEEP_SAMPLES = [0.04, 0.16, 0.29, 0.41, 0.5, 0.62, 0.75, 0.88, 0.96];

const QUICK_CHECKS = [
  "The clip plays from the first to the last frame with no black, frozen or duplicated stretch.",
  "At each sampled frame the subjects, wardrobe, set and lighting match the prompt and do not drift.",
  "The soundtrack is present, intelligible, and synchronized with mouths and on-screen actions.",
];

const DEEP_CHECKS = [
  ...QUICK_CHECKS,
  "Every shot delivers the action its prompt describes, in order, with the requested camera move.",
  "Identity, faces and hands hold across shots; no morphing, extra limbs or melted detail.",
  "Motion is continuous across cuts; no teleporting subject, reversed action or stuck frame.",
  "Supplied references are honoured (when the run used any): identity, layout and props.",
  "Dialogue and ambience stay in sync with the picture for the whole timeline, not only at samples.",
  "No unwanted text, watermark, subtitle or UI artefact appears in frame.",
];

/**
 * Timestamps to inspect and the checklist to answer. `seconds` is the real output duration;
 * a missing or zero duration still yields the first and last sample of an unknown-length clip.
 */
export function reviewPlan({ seconds, depth = "quick" }: { seconds?: number; depth?: ReviewDepth }) {
  const mode: ReviewDepth = depth === "deep" ? "deep" : "quick";
  const total = Number(seconds);
  const known = Number.isFinite(total) && total > 0;
  const samples = mode === "deep" ? DEEP_SAMPLES : QUICK_SAMPLES;
  return {
    depth: mode,
    seconds: known ? Math.round(total * 1000) / 1000 : null,
    frames: samples.map((fraction) => known ? Math.round(total * fraction * 1000) / 1000 : null)
      .filter((value): value is number => value !== null),
    checklist: mode === "deep" ? DEEP_CHECKS : QUICK_CHECKS,
    rule: "Extract each timestamp with media (operation frame), inspect it, and report only what the samples and the soundtrack actually show. Say which checks were not performed.",
  };
}
