// Native Ref2VA creative path: a filmmaker-level clip plan and the installed prompt generator,
// followed by the H3 DWD workflow. There is deliberately no screenplay, shot contract, pacing
// allocator or downstream prompt rewrite between the creative brief and the native prompt.
import { createHash } from "node:crypto";
import type { IdentityAuthority, ReferenceRole, ReferenceView } from "./production-types.ts";

/** The native DWD part is at most 362 frames (15.08 s). A clip is one such part, not a shot. */
export const NATIVE_CLIP_MAX_SECONDS = 15;
export const NATIVE_CLIP_MIN_SECONDS = 3;
export const NATIVE_MAX_CLIPS = 24;

/** H3 samples 17k+5 frames. A requested 7-second clip (168 frames) is rendered as 175 frames. */
export function nativeH3FrameCount(frames: number): number {
  const f = Math.max(22, Math.min(362, Math.round(Number(frames) || 22)));
  const k = Math.max(1, Math.min(21, Math.round((f - 5) / 17)));
  return 17 * k + 5;
}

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
  "style": "the visual medium, palette, light and rendering language for this production; for an existing production keep its canonical style",
  "identities": [
    {
      "key": "STABLE_UPPERCASE_KEY",
      "kind": "character | setting | prop",
      "label": "human-readable name",
      "description": "complete physical visual description: shape, proportions, materials, colours, wardrobe, facial features, geography, light, distinguishing marks",
      "aliases": ["optional alternate names"],
      "entityKind": "human",
      "zones": ["optional setting areas"],
      "fixtures": ["optional fixed setting fixtures"],
      "referenceRole": "required | optional | fixture",
      "referenceView": "turnaround | product | multi-view | plate",
      "critical": false,
      "requiredAttributes": ["only attributes the user explicitly requires"]
    }
  ],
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
- Establish the visual universe BEFORE the clips. For a new original production, or whenever the supplied canonical catalog is empty, identities must define every named character, every environment, and only the props whose specific visual appearance must be preserved. Do not list ordinary objects that the scene merely uses as identities; the native prompt generator can stage those from the brief.
- Separate three independent questions. (1) Narrative importance: does the object matter to the story? That is critical. (2) Visual identity importance: must its specific appearance stay recognizable and consistent? (3) Visual reference dependency: does native generation genuinely need a dedicated reference image? That is referenceRole.
- referenceRole is the reference dependency, not a reward for narrative importance. Characters and settings are "required". A prop is "required" only when its specific appearance carries meaning or continuity: a unique fictional device, a branded product, a distinctive magical object, a specific damaged item that establishes a plot clue, or a user-supplied product reference. An ordinary phone, keys, cup, bottle, takeout container or dish towel is "optional" even when characters use it and even when it matters to the plot. Fixed furniture that belongs to an environment is "fixture" or simply part of the setting.
- critical is true only when the object or action is narratively critical. critical does not make a prop visually reference-worthy and referenceRole does not make it narratively critical.
- referenceView is the representation the reference needs: "turnaround" for characters, "plate" for environments, "product" for a simple prop (ONE clean isolated product image), "multi-view" only when the object genuinely needs several angles. Never impose four views on a simple object.
- Do not list optional props in the clip props array. The brief may still stage them as ordinary scene content.
- requiredAttributes contains only appearance requirements the user explicitly stated (for example "Mia has a centre-parted hairstyle"). Never copy your own flexible design choices into requiredAttributes: hairstyle, eye colour, makeup, mole placement and clothing shades you invented remain flexible.
- A newly invented identity is a design proposal until its first reference image is accepted. Describe it completely, but do not treat every cosmetic choice as an immutable requirement.
- For an existing production or franchise, reuse the catalog keys. Add a new identity only when the story genuinely needs a recurring character, a new environment, or a prop whose specific appearance must stay consistent. Never invent a replacement identity for an existing canonical one.
- Identity kind is exactly character, setting or prop; entityKind is exactly human, robot, plant, animal, creature, object, vehicle or other.
- Identity keys are stable uppercase identifiers. The clip characters, location and props must use the catalog keys or the keys defined in identities. A key is never renumbered or renamed between the plan and the clips. The clip props array lists only reference-bearing props (story-critical or continuity-bearing); ordinary incidental objects (a cup, a dish towel, takeout boxes, a beer bottle, a phone merely handled) belong in the brief as scene content and must not be listed in props.
- style defines the production's visual medium and light. For an existing production, keep its canonical style; do not replace it with a new medium.
- Each clip is ONE independently renderable multishot scene of 3-15 seconds. It may contain several shots and hard cuts. Never split a clip by camera shot.
- Choose clip boundaries by story beats and natural pacing. Do not divide the requested duration into equal parts.
- The brief is the creative instruction for a native Ref2VA prompt generator. The generator handles subject definitions, shot composition, camera movement, dialogue, timing, soundscape and music. Do not write the six-section H3 prompt, a shot list, camera directions, a screenplay JSON, or word-count/pacing targets.
- Use the supplied catalog keys where they fit. For a new original production, establish genuinely new characters, environments and significant props in the identities array with stable keys, labels and complete visual descriptions. Never substitute one canonical identity for another. A new identity is not a reference yet; the Studio persists it and then generates the missing references.
- Dialogue belongs in the brief only where the story genuinely needs a specific line, language or address. Natural silence and reactions are allowed. Do not require constant speech.
- Keep continuity: wardrobe, props, time of day, lighting, geography and the emotional state carry from clip to clip.
- The requested total duration is a planning input, not a math problem. Keep the sum reasonably close without padding or truncating a good story.
- Ground the characters and places in the attached reference images. The images are the visual truth; the catalog text is only an index.
- Return only valid JSON, no markdown fences.`;

export type NativeIdentityDefinition = {
  key: string;
  kind: "character" | "setting" | "prop";
  label: string;
  description: string;
  aliases?: string[];
  entityKind?: string;
  zones?: string[];
  fixtures?: string[];
  critical?: boolean;
  /** Actual image dependency, independent of narrative importance. required: canonical reference
   *  mandatory. optional: ordinary scene content. fixture: part of the environment plate. */
  referenceRole?: ReferenceRole;
  /** The representation for this identity's reference. Props default to one clean product image;
   *  use multi-view only when the object genuinely needs several angles. */
  referenceView?: ReferenceView;
  /** Explicit user requirements for this identity, distinct from flexible design choices. */
  requiredAttributes?: string[];
};

export type NativeClip = {
  title: string;
  seconds: number;
  brief: string;
  characters: string[];
  location: string;
  props: string[];
  continuity?: string;
};

export type NativePlan = { title: string; logline: string; style?: string; identities: NativeIdentityDefinition[]; clips: NativeClip[] };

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
  originalProduction?: boolean;
  catalogEmpty?: boolean;
}): string {
  const rows = (list: Array<{ key: string; name?: string; label?: string; description?: string }>) =>
    list.map((row) => `- ${row.key} — ${row.name ?? row.label ?? row.key}${row.description ? ` — ${row.description.slice(0, 500)}` : ""}`).join("\n") || "- (none)";
  return [
    "COMMISSION:", input.brief.trim(), "",
    `PRODUCTION: ${input.productionTitle}`,
    `REQUESTED TOTAL DURATION: ${input.requestedSeconds} seconds`,
    `PRODUCTION KIND: ${input.originalProduction ? "new original production" : "existing production / franchise"}${input.catalogEmpty ? " (canonical catalog empty)" : ""}`,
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

const identityKey = (value: string) => clean(value).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 64);
const IDENTITY_KINDS = new Set(["character", "setting", "prop"]);
function parseIdentityRows(value: unknown): NativeIdentityDefinition[] {
  const rows = Array.isArray(value) ? value : [];
  const identities: NativeIdentityDefinition[] = [];
  for (const [index, item] of rows.entries()) {
    const row = (item ?? {}) as Record<string, unknown>;
    const kind = clean(row.kind).toLowerCase();
    if (!IDENTITY_KINDS.has(kind)) throw new Error(`NATIVE_PLAN_INVALID: identity ${index + 1} has kind "${kind || "(missing)"}"; use character, setting or prop.`);
    const key = identityKey(clean(row.key) || clean(row.label));
    const label = clean(row.label) || key;
    const description = clean(row.description);
    if (!key) throw new Error(`NATIVE_PLAN_INVALID: identity ${index + 1} has no stable key.`);
    if (description.length < 20) throw new Error(`NATIVE_PLAN_INVALID: identity ${key} needs a complete visual description.`);
    if (identities.some((identity) => identity.key === key)) continue;
    identities.push({ key, kind: kind as NativeIdentityDefinition["kind"], label, description,
      aliases: arrayOfStrings(row.aliases), ...(clean(row.entityKind) ? { entityKind: clean(row.entityKind) } : {}),
      zones: arrayOfStrings(row.zones), fixtures: arrayOfStrings(row.fixtures),
      ...(row.critical === true ? { critical: true } : {}),
      ...(["required", "optional", "fixture"].includes(String(row.referenceRole ?? "").toLowerCase())
        ? { referenceRole: String(row.referenceRole).toLowerCase() as ReferenceRole } : {}),
      ...(["turnaround", "product", "multi-view", "plate"].includes(String(row.referenceView ?? "").toLowerCase())
        ? { referenceView: String(row.referenceView).toLowerCase() as ReferenceView } : {}),
      ...(arrayOfStrings(row.requiredAttributes).length ? { requiredAttributes: arrayOfStrings(row.requiredAttributes) } : {}) });
  }
  return identities;
}

/** The actual image dependency of a definition. New plans carry the creative director's explicit
 *  role. A persisted plan that predates the field defaults props to ordinary scene content:
 *  appearing in a clip, being narratively important, or being flagged `critical` does not by
 *  itself mean the object's specific appearance must be preserved by a dedicated reference. */
export function nativeReferenceRole(definition: NativeIdentityDefinition, clips: NativeClip[]): ReferenceRole {
  void clips;
  if (definition.referenceRole) return definition.referenceRole;
  if (definition.kind === "character" || definition.kind === "setting") return "required";
  if (definition.requiredAttributes?.length) return "required";
  return "optional";
}

/** The representation a reference should use. Characters and environments have canonical forms;
 *  props default to one isolated product image unless the director explicitly asked for more. */
export function nativeReferenceView(definition: NativeIdentityDefinition): ReferenceView {
  if (definition.kind === "character") return "turnaround";
  if (definition.kind === "setting") return "plate";
  return definition.referenceView ?? "product";
}

/** Resolve who owns an identity's appearance. A genuinely new key is an original proposal even
 *  inside a franchise; an established canonical key keeps its strict lifecycle. */
export function nativeIdentityAuthority(input: {
  provenance?: "original" | "franchise" | "existing";
  existing?: IdentityAuthority;
  existingBlock?: boolean;
  hasAcceptedAsset?: boolean;
  requiredAttributes?: string[];
  variant?: boolean;
}): IdentityAuthority {
  if (input.variant) return "derivative";
  if (input.requiredAttributes?.length) return "user-constrained";
  if (input.existing === "original-unestablished" && input.hasAcceptedAsset) return "original-established";
  if (input.existing) return input.existing;
  if (input.hasAcceptedAsset) return input.provenance === "franchise" ? "franchise" : "original-established";
  return "original-unestablished";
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
  return { title: clean(raw.title) || "Studio Production", logline: clean(raw.logline),
    ...(clean(raw.style) ? { style: clean(raw.style) } : {}),
    identities: parseIdentityRows(raw.identities), clips };
}

/** Parse a one-shot identity bootstrap for an already-persisted clip plan. */
export function parseNativeIdentities(text: string): { style?: string; identities: NativeIdentityDefinition[] } {
  const body = String(text ?? "").replace(/```(?:json)?/gi, "").trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("NATIVE_IDENTITIES_INVALID: the identity designer returned no JSON object.");
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>; }
  catch (error) { throw new Error(`NATIVE_IDENTITIES_INVALID: ${(error as Error).message}`); }
  return { ...(clean(raw.style) ? { style: clean(raw.style) } : {}), identities: parseIdentityRows(raw.identities) };
}

/** Identity bootstrap for an existing persisted plan (the initial plan response predates
 *  the identity field). It never retells or changes the story. */
export const NATIVE_IDENTITY_SYSTEM = `You are Riverfield's canonical identity designer. You receive an existing clip plan and the production's current canonical catalog. Define the minimal visual universe the plan requires, without changing the story, the clip order, the clip durations or the dialogue.

Return ONE JSON object:
{
  "style": "the production's visual medium, palette, light and rendering language",
  "identities": [
    { "key": "STABLE_UPPERCASE_KEY", "kind": "character", "label": "name",
      "description": "complete physical visual description: shape, proportions, materials, colours, wardrobe, face, geography, light, distinguishing marks",
      "aliases": [], "entityKind": "human",
      "zones": [], "fixtures": [], "referenceRole": "required | optional | fixture",
      "referenceView": "turnaround | product | multi-view | plate", "critical": false,
      "requiredAttributes": ["only attributes the user explicitly requires"] }
  ]
}

Rules:
- Define every named character and every environment used by the plan.
- Define a prop only when its specific visual appearance must remain recognizable and consistent. A prop that is merely used by the story, even an important one, remains ordinary scene content when its exact appearance does not need continuity. Fixed furniture belongs to the environment description.
- referenceRole is the actual image dependency. Characters and settings are "required"; a visually distinctive or continuity-bearing prop is "required"; an ordinary prop is "optional"; fixed furniture/installations are "fixture". Narrative importance (critical) is a separate question and never by itself creates a reference dependency.
- referenceView is "turnaround" for characters, "plate" for environments, "product" for a simple prop or "multi-view" only when several angles are genuinely needed.
- requiredAttributes contains only appearance requirements the user explicitly stated; never copy your own flexible design choices into it.
- Reuse the catalog keys and descriptions for identities that already exist. Never replace a canonical identity.
- Use stable uppercase keys and the same names/keys the plan uses for characters, locations and significant props.
- kind is exactly character, setting or prop; entityKind is exactly human, robot, plant, animal, creature, object, vehicle or other.
- Descriptions are visual only, never plot summaries. Return only JSON.`;

export function nativeIdentityPrompt(input: { plan: NativePlan;
  cast: Array<{ key: string; name: string; description?: string }>;
  settings: Array<{ key: string; label: string; description?: string }>;
  props: Array<{ key: string; label: string; description?: string }>; }): string {
  return [
    "EXISTING CLIP PLAN (do not change it):",
    JSON.stringify({ title: input.plan.title, logline: input.plan.logline, style: input.plan.style, clips: input.plan.clips }, null, 2),
    "",
    "CURRENT CANONICAL CATALOG:",
    "CHARACTERS:", ...input.cast.map((row) => `- ${row.key} — ${row.name}${row.description ? ` — ${row.description}` : ""}`),
    "SETTINGS:", ...input.settings.map((row) => `- ${row.key} — ${row.label}${row.description ? ` — ${row.description}` : ""}`),
    "PROPS:", ...input.props.map((row) => `- ${row.key} — ${row.label}${row.description ? ` — ${row.description}` : ""}`),
    "",
    "Every character, location and prop key listed by the clip plan must have a definition. Incidental objects belong in the brief, not in the props array; do not add keys the plan does not use.",
    "Return the style and the complete identity definitions the plan needs. Return only JSON.",
  ].join("\n");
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

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const numberFrom = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const key = clean(value).toLowerCase();
  if (/^\d+$/.test(key)) return Number(key);
  return NUMBER_WORDS[key];
};

/** Explicit user staging limits written in the commission prose. Narrow on purpose: only a
 *  clear maximum/count phrase is a structured constraint, never an incidental number. */
export function explicitCharacterLimits(brief: string): { visible?: number; speaking?: number } {
  const text = clean(brief);
  const visible = numberFrom(
    /(?:maximum|max(?:imum)?|at most|no more than|up to)\s+(?:of\s+)?([a-z]+|\d+)\s+(?:visible\s+)?(?:characters?|people|figures)\s+(?:per|in any|in a|on)\s+(?:shot|frame|clip)/i.exec(text)?.[1]
    ?? /(?:maximum|max(?:imum)?|at most|no more than|up to)\s+(?:of\s+)?([a-z]+|\d+)\s+visible\s+(?:characters?|people|figures)/i.exec(text)?.[1]);
  const speaking = numberFrom(
    /([a-z]+|\d+)\s+(?:distinct\s+)?speaking\s+(?:characters?|speakers?|voices?)/i.exec(text)?.[1]
    ?? /(?:maximum|max(?:imum)?|at most|no more than|up to|only)\s+(?:of\s+)?([a-z]+|\d+)\s+(?:distinct\s+)?speaking\s+(?:characters?|speakers?|voices?)/i.exec(text)?.[1]);
  return { ...(visible ? { visible } : {}), ...(speaking ? { speaking } : {}) };
}

/** Deterministic validation of explicit user limits only. It never judges artistic staging and
 *  never runs for a commission that did not request a limit. */
export function validateNativeCharacterLimits(plan: NativePlan,
  limits: { visible?: number; speaking?: number }): void {
  if (!limits.visible && !limits.speaking) return;
  for (const [index, clip] of plan.clips.entries()) {
    if (limits.visible && clip.characters.length > limits.visible)
      throw new Error(`NATIVE_CONSTRAINT_VIOLATION: clip ${index + 1} (${clip.title}) declares ${clip.characters.length} visible characters; the commission allows at most ${limits.visible}. Split the clip; do not add or merge dialogue.`);
    if (!limits.speaking) continue;
    const speakers = new Set(clip.characters.map((key) => clean(key).toUpperCase()));
    for (const match of clip.brief.matchAll(/(?:^|[\s.!?])([A-Z][A-Za-z0-9.'-]*(?:\s+[A-Z][A-Za-z0-9.'-]*)?)\s*:\s*["\u201c]/g)) {
      const name = clean(match[1]).toUpperCase();
      if (!/^(?:SCENE|CLIP|CUT|INT|EXT|TITLE)\b/.test(name)) speakers.add(name);
    }
    if (speakers.size > limits.speaking)
      throw new Error(`NATIVE_CONSTRAINT_VIOLATION: clip ${index + 1} (${clip.title}) has ${speakers.size} distinct speakers; the commission allows at most ${limits.speaking}. Split the clip; do not add or merge dialogue.`);
  }
}
