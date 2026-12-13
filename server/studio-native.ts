// Native Ref2VA creative path: a filmmaker-level clip plan and the installed prompt generator,
// followed by the H3 DWD workflow. There is deliberately no screenplay, shot contract, pacing
// allocator or downstream prompt rewrite between the creative brief and the native prompt.
import { createHash } from "node:crypto";

/** The native DWD part is at most 362 frames (15.08 s). A clip is one such part, not a shot. */
export const NATIVE_CLIP_MAX_SECONDS = 15;
export const NATIVE_CLIP_MIN_SECONDS = 3;
export const NATIVE_MAX_CLIPS = 24;

/** The installed native prompt generator from the working workflow. The model file and the
 *  sampling policy are part of the creative contract, not a generic "bigger model" choice. */
export const NATIVE_PROMPT_GENERATOR = {
  appId: "prompt-enhancer",
  mode: "ref2va",
  model: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
  maxLength: 2048,
  temperature: 0.7,
  topK: 64,
  topP: 0.95,
  minP: 0.05,
  repetitionPenalty: 1.05,
  thinking: false,
} as const;

/** High-level creative intelligence: a filmmaker plans naturally renderable clips. It does not
 *  write the six-section H3 prompt, the dialogue, or a screenplay contract. */
export const NATIVE_CREATIVE_SYSTEM = `You are Riverfield's creative director and showrunner. You develop one production from a user's commission, using the production's canonical universe and reference images. Think like a filmmaker planning a shoot, not like software filling screenplay fields.

Return ONE JSON object and nothing else:
{
  "title": "episode or clip-set title",
  "logline": "one sentence",
  "clips": [
    {
      "title": "short natural title",
      "seconds": 12,
      "brief": "2-6 natural-language sentences describing the dramatic action, the emotional turn, the staging, and any genuinely necessary dialogue, language or continuity requirement",
      "characters": ["CANONICAL_CHARACTER_KEY"],
      "location": "CANONICAL LOCATION LABEL",
      "props": ["CANONICAL_PROP_KEY"],
      "continuity": "what must stay true from the previous clip"
    }
  ]
}

Rules:
- Each clip is ONE independently renderable multishot scene of 3-15 seconds. It may contain several shots and hard cuts. Never split a clip by camera shot.
- Choose clip boundaries by story beats and natural pacing. Do not divide the requested duration into equal parts.
- The brief is the creative instruction for a native Ref2VA prompt generator. The generator handles subject definitions, shot composition, camera movement, dialogue, timing, soundscape and music. Do not write the six-section H3 prompt, a shot list, camera directions, a screenplay JSON, or word-count/pacing targets.
- Use only the canonical character keys, location labels and prop keys in the supplied catalog. Do not invent a replacement identity, room or object. If the story needs something that has no reference, omit it rather than silently substituting a different canonical asset.
- Dialogue belongs in the brief only where the story genuinely needs a specific line, language or address. Natural silence and reactions are allowed. Do not require constant speech.
- Keep continuity: wardrobe, props, time of day, lighting, geography and the emotional state carry from clip to clip.
- The requested total duration is a planning input, not a math problem. Keep the sum reasonably close without padding or truncating a good story.
- Ground the characters and places in the attached reference images. The images are the visual truth; the catalog text is only an index.
- Return only valid JSON, no markdown fences.`;

export type NativeClip = {
  title: string;
  seconds: number;
  brief: string;
  characters: string[];
  location: string;
  props: string[];
  continuity?: string;
};

export type NativePlan = { title: string; logline: string; clips: NativeClip[] };

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const arrayOfStrings = (value: unknown) => Array.isArray(value) ? value.map(clean).filter(Boolean) : [];

/** The planner sees the universe, not a pre-chewed screenplay. */
export function nativePlanPrompt(input: {
  brief: string; productionTitle: string; requestedSeconds: number;
  cast: Array<{ key: string; name: string; description?: string }>;
  settings: Array<{ key: string; label: string; description?: string }>;
  props: Array<{ key: string; label: string; description?: string }>;
  style?: string;
  previousEpisodes?: Array<{ title: string; logline?: string }>;
  attachedPictures?: Array<{ slot: number; label: string }>;
}): string {
  const rows = (list: Array<{ key: string; name?: string; label?: string; description?: string }>) =>
    list.map((row) => `- ${row.key} — ${row.name ?? row.label ?? row.key}${row.description ? ` — ${row.description.slice(0, 500)}` : ""}`).join("\n") || "- (none)";
  return [
    "COMMISSION:", input.brief.trim(), "",
    `PRODUCTION: ${input.productionTitle}`,
    `REQUESTED TOTAL DURATION: ${input.requestedSeconds} seconds`,
    `CLIP LIMITS: ${NATIVE_CLIP_MIN_SECONDS}-${NATIVE_CLIP_MAX_SECONDS} seconds per clip; a clip is a multishot scene, not a camera shot.`,
    "",
    "CANONICAL CHARACTERS:", rows(input.cast),
    "",
    "CANONICAL LOCATIONS:", rows(input.settings),
    "",
    "CANONICAL PROPS:", rows(input.props),
    "",
    ...(input.style ? ["PRODUCTION STYLE:", input.style.trim(), ""] : []),
    ...(input.previousEpisodes?.length ? ["PREVIOUS EPISODES:", ...input.previousEpisodes.map((episode) =>
      `- ${episode.title}${episode.logline ? ` — ${episode.logline}` : ""}`), ""] : []),
    ...(input.attachedPictures?.length ? ["ATTACHED REFERENCE IMAGES (visual truth, in this order):",
      ...input.attachedPictures.map((picture) => `Picture ${picture.slot} = ${picture.label}`), ""] : []),
    "Write the clip plan now as one JSON object. Return only JSON.",
  ].join("\n");
}

/** Parse the planner's JSON without inventing a fallback plan. */
export function parseNativePlan(text: string, requestedSeconds: number): NativePlan {
  const body = String(text ?? "").replace(/```(?:json)?/gi, "").trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("NATIVE_PLAN_INVALID: the creative director returned no JSON object.");
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>; }
  catch (error) { throw new Error(`NATIVE_PLAN_INVALID: ${(error as Error).message}`); }
  const rows = Array.isArray(raw.clips) ? raw.clips : [];
  if (!rows.length) throw new Error("NATIVE_PLAN_INVALID: the creative director returned no clips.");
  if (rows.length > NATIVE_MAX_CLIPS) throw new Error(`NATIVE_PLAN_INVALID: ${rows.length} clips exceeds the ${NATIVE_MAX_CLIPS}-clip limit.`);
  const clips: NativeClip[] = rows.map((item, index) => {
    const row = (item ?? {}) as Record<string, unknown>;
    const seconds = Number(row.seconds);
    const brief = clean(row.brief);
    const location = clean(row.location);
    if (!Number.isFinite(seconds) || seconds < NATIVE_CLIP_MIN_SECONDS || seconds > NATIVE_CLIP_MAX_SECONDS)
      throw new Error(`NATIVE_PLAN_INVALID: clip ${index + 1} is ${seconds || "missing"}s; each clip must be ${NATIVE_CLIP_MIN_SECONDS}-${NATIVE_CLIP_MAX_SECONDS}s.`);
    if (brief.length < 20) throw new Error(`NATIVE_PLAN_INVALID: clip ${index + 1} has no usable brief.`);
    if (!location) throw new Error(`NATIVE_PLAN_INVALID: clip ${index + 1} has no canonical location.`);
    return { title: clean(row.title) || `Clip ${index + 1}`, seconds, brief, location,
      characters: arrayOfStrings(row.characters), props: arrayOfStrings(row.props),
      ...(clean(row.continuity) ? { continuity: clean(row.continuity) } : {}) };
  });
  const total = clips.reduce((sum, clip) => sum + clip.seconds, 0);
  if (total < requestedSeconds * 0.5 || total > requestedSeconds * 1.3)
    throw new Error(`NATIVE_PLAN_INVALID: the clips total ${total.toFixed(2)}s for a ${requestedSeconds}s commission; the plan is outside the 50-130% planning window.`);
  return { title: clean(raw.title) || "Studio Production", logline: clean(raw.logline), clips };
}

export function nativePromptKey(input: {
  brief: string; seconds: number; images: Array<{ slot: string; sha256: string }>;
  appId: string; mode: string; model: string; maxLength: number; systemSha256: string;
}): string {
  return createHash("sha256").update(JSON.stringify({ version: 1, ...input })).digest("hex");
}

const REQUIRED_SECTIONS = ["subject_definitions", "summary", "retention_analysis",
  "detailed_description", "overall_soundscape", "non_diegetic_music"] as const;

/** Structural technical check only. The prompt is never rewritten or repaired here. */
export function nativePromptProblems(text: string): string[] {
  const body = String(text ?? "").trim();
  const problems: string[] = [];
  if (body.length < 200) problems.push("the generated prompt is too short");
  let cursor = -1;
  for (const section of REQUIRED_SECTIONS) {
    const at = body.indexOf(`${section}:`);
    if (at < 0) problems.push(`missing section ${section}`);
    else if (at < cursor) problems.push(`section ${section} is out of order`);
    else cursor = at;
  }
  return problems;
}
