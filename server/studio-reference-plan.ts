// The visual reference set a new production must own before its first render: one sheet per cast
// entity, one empty master plate per physical environment and one sheet per prop. The STYLE block
// is text-only by default; a visual style image is generated only when explicitly requested.
// The studio builds this plan from its own locked blocks so a harness never has to invent the
// images (or their prompts) in the chat.
//
// T2I creates a new canonical identity. I2I derives a variant (angle, zone view, state, outfit,
// damage) from the accepted canonical parent; it must never be used to seed an unrelated identity.
// A previous version chained every sheet through the style plate: a wrong style plate contaminated
// every character and environment. That blanket chain is deliberately not coming back.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Asset, IdentityAuthority, LockedBlock, ProductionSnapshot, ReferenceRole, ReferenceView } from "./production-types.ts";
import type { StudioIdentityState } from "./studio-types.ts";
import type { StudioDesign, StudioEntityKind } from "./studio-design.ts";
import { nativeReferenceRole, nativeReferenceView, type NativePlan } from "./studio-native.ts";
import { entityKindFrom } from "./studio-design.ts";

export type ReferenceMode = "t2i" | "i2i";
export type ReferenceEditApp = "h3-image" | "h3-image-edit" | "h3-image-edit-minimax";

export type ReferenceJob = {
  blockId: string;
  kind: "STYLE" | "CHARACTER" | "SETTING" | "PROP";
  key: string;
  label: string;
  /** T2I creates the canonical identity; I2I derives from an accepted canonical parent. */
  mode: ReferenceMode;
  app: ReferenceEditApp;
  category: "references" | "characters" | "environments" | "props";
  prompt: string;
  promptVersion: string;
  /** Entity type drives the sheet template and the semantic QA. */
  entityKind?: StudioEntityKind;
  /** The canonical parent(s) for an I2I job, by block id. */
  parentBlockIds?: string[];
  /** Parent assets known at planning time; execution re-resolves from the live snapshot. */
  parentAssetIds?: string[];
  parentHashes?: Record<string, string>;
  /** Ordered job dependency: these jobs must finish before this one. */
  dependencies?: string[];
  /** What the variant changes; everything else must stay canonically consistent. */
  derivative?: { type: "angle" | "zone" | "state" | "variant" | "damage" | "outfit"; description: string };
  /** The canonical root identity this image embodies (own block for T2I, root block for a variant). */
  canonicalBlockId?: string;
  canonicalKey?: string;
  /** The variant block, when this job derives from a canonical root. */
  variantBlockId?: string;
  variantKey?: string;
  /** Set when the job cannot run until a parent exists; the bootstrap fails with this message. */
  blockedReason?: string;
  /** "structural" is permanent (unknown/archived/cycle/self/kind); "missing-parent" is re-evaluated
   *  at execution time because an earlier job in the same bootstrap may generate it. */
  blockedCode?: "structural" | "missing-parent";
  /** An optional view may be skipped and fall back to the canonical environment. */
  optional?: boolean;
  /** The identity authority at planning time; original-unestablished references are evaluated
   *  under the visual-first establishment policy. */
  authority?: "original-unestablished" | "original-established" | "user-constrained" | "franchise" | "derivative";
  /** Explicit user requirements for an original/user-constrained identity. */
  requiredAttributes?: string[];
  /** The representation this job must produce (turnaround, product, multi-view, plate). */
  representation?: ReferenceView;
};

export type ReferenceEligibility = { accepted: boolean; asset?: Asset; reason?: string };

/** One authoritative eligibility rule for reference reuse and bootstrap skipping:
 *  the block and asset must exist, be non-stale, carry matching source hashes, pass applicable
 *  QA, and (for a derived asset) still have its recorded parents. Imported/human-approved legacy
 *  assets without lineage remain eligible. */
export function referenceEligibility(snapshot: ProductionSnapshot, block: LockedBlock | undefined,
  options: { verifyFile?: boolean } = {}): ReferenceEligibility {
  if (!block) return { accepted: false, reason: "the canonical block is missing" };
  if (block.kind !== "CHARACTER" && block.kind !== "SETTING" && block.kind !== "PROP" && block.kind !== "STYLE") return { accepted: false, reason: `${block.key} is not a reference-bearing block` };
  if (block.status === "stale") return { accepted: false, reason: `${block.label} is marked stale` };
  if (block.status === "archived") return { accepted: false, reason: `${block.label} is archived` };
  const assetIds = Array.isArray(block.source?.assetIds) ? block.source.assetIds.filter(Boolean) : [];
  if (!assetIds.length) return { accepted: false, reason: `${block.label} has no accepted canonical asset` };
  for (const assetId of assetIds) {
    const asset = snapshot.assets[assetId];
    if (!asset) continue;
    if (asset.kind !== "image") continue;
    if (block.source?.assetHashes?.[assetId] && asset.hash && block.source.assetHashes[assetId] !== asset.hash)
      return { accepted: false, reason: `${block.label}'s recorded source hash no longer matches ${assetId}` };
    const qa = asset.lineage?.qa?.status;
    if (qa === "rejected") return { accepted: false, reason: `${block.label}'s generated asset ${assetId} was rejected by reference QA` };
    if (qa === "stale") return { accepted: false, reason: `${block.label}'s generated asset ${assetId} was invalidated` };
    if (qa === "unverified") return { accepted: false, reason: `${block.label}'s generated asset ${assetId} has no completed reference QA` };
    if (asset.lineage) {
      for (const parentId of asset.lineage.parentAssetIds ?? []) {
        const parent = snapshot.assets[parentId];
        if (!parent) return { accepted: false, reason: `${block.label}'s parent asset ${parentId} is missing` };
        const expected = asset.lineage.parentHashes?.[parentId];
        if (expected && parent.hash && expected !== parent.hash)
          return { accepted: false, reason: `${block.label}'s parent ${parentId} changed after derivation` };
      }
    }
    if (options.verifyFile !== false) {
      if (!asset.path || !existsSync(asset.path)) return { accepted: false, reason: `${block.label}'s accepted file is missing` };
      if (asset.hash) {
        const actual = createHash("sha256").update(readFileSync(asset.path)).digest("hex");
        if (actual !== asset.hash) return { accepted: false, reason: `${block.label}'s accepted file hash does not match` };
      }
    }
    return { accepted: true, asset };
  }
  return { accepted: false, reason: `${block.label}'s accepted asset record is missing` };
}

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const clip = (value: string, max = 2200) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);
/** Reserve room for structured mandatory attributes before clipping prose. */
const clipWithEssentials = (value: string, essentials: string, max = 2200) => {
  const suffix = essentials ? ` ${essentials}` : "";
  return `${clip(value, Math.max(400, max - suffix.length))}${suffix}`;
};
const NO_TEXT = "No text, no letters, no logo, no watermark.";
const NO_CHARACTERS = "No characters, no people, no robots, no machines, no creatures, no story props.";
export const REFERENCE_PROMPT_VERSION = "reference-v3";

/** The image prompts keep the visible craft only: acting, dialogue, sound and story direction
 *  belong in the video prompts, not in a style plate where the model turns them into subjects. */
const ENTITY_CUES = /\b(?:robot|android|droid|machine|seedling|plant|creature|character|battery|ceramic|brushed[- ]metal|three[- ]finger|optical eye|actor|actress)\b/i;
const STORY_CUES = /\b(?:initially|then|afterwards|revives?|wakes?|responds?|reacts?|becomes?|story|scene|narrative|light and energy|energy transfer|in response)\b/i;

/** Visual-only cleanup for a still reference: no audio, dialogue, narration or story beats. */
function visualOnly(value: string): string {
  return clean(String(value ?? "")
    .replace(/\b(?:against|in front of|surrounded by|set against)\s+the\s+[^.;]*?background\b/gi, "")
    .replace(/\b(?:sound|sounds|soundscape|audio|music|narration|dialogue|voice|ambient wind)[^.;]*[.;]?/gi, "")
    .replace(/,\s*with\s+(?=[A-Z])/g, " ")
    .replace(/\bwith\s*\./gi, ".")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;])/g, "$1")
    .replace(/\.{2,}/g, "."));
}
/** Sentences that describe the world, not an entity standing in it. */
function worldText(value: string): string {
  const text = visualOnly(clean(value).replace(/^[A-Z0-9_ ]+ — /, ""));
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) => !ENTITY_CUES.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** Physical appearance only: a reference sheet is not a story beat. */
function appearanceText(value: string): string {
  const text = visualOnly(clean(value));
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) => !STORY_CUES.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** Intrinsic character/prop appearance: scene lighting, lens and staging belong to the shot,
 *  never to an isolated turnaround sheet. Wardrobe, materials, anatomy and features stay. */
function identityAppearanceText(value: string): string {
  const text = visualOnly(clean(value));
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) =>
    !STORY_CUES.test(sentence) && !/\b(?:lighting|lit by|light rakes|raking light|key light|fill light|practical light|window light|lamplight|lamp light|sunlight|dusk|daylight|neon light)\b/i.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** Once an identity has an accepted image, its observed appearance is the visual authority.
 *  The original design intent stays on `source.designIntent` for audit. */
export function canonicalAppearanceText(block: LockedBlock | undefined): string {
  return clean(block?.source?.observedAppearance) || clean(block?.text);
}

/** Transferable medium, palette and surface for an isolated sheet. Cinematic lighting, depth of
 *  field and camera language are deliberately excluded from character/prop references; an
 *  environment plate may retain its intended light because that light belongs to the place. */
const CHARACTER_STYLE_CUE = /\b(?:skin|pores?|complexion|hands?|hair|facial|face|eyes?|eyebrows?|lips?|teeth|makeup|wardrobe|clothing|anatomy|body)\b/i;
const CAMERA_STYLE_CUE = /\b(?:camera|lens|depth of field|framing|close-up|medium shot|wide shot|shot size)\b/i;
const LIGHTING_STYLE_CUE = /\b(?:lighting|lit by|light rakes|raking light|key light|fill light|practical light|window light|lamplight|lamp light|sunlight|dusk|amber|daylight|neon|sunset|shadow|highlight|illuminat)\b/i;

const styleClauses = (profile: StyleProfile) => [profile.medium, profile.palette, profile.surface]
  .filter(Boolean).join(" ").split(/(?<=[.;])\s+|,\s+/).map((clause) => clean(clause)).filter(Boolean);
const nonStagingStyle = (profile: StyleProfile) => styleClauses(profile)
  .filter((clause) => !LIGHTING_STYLE_CUE.test(clause) && !CAMERA_STYLE_CUE.test(clause)).join(", ")
  || clean(profile.palette) || clean(profile.medium)
  || "Photorealistic practical cinematography with coherent materials, naturalistic palette and neutral reference lighting.";

/** Character cosmetics and camera/light staging must not leak into a prop sheet through the
 *  production style. The palette, medium and material response survive; skin, hair, hands, lens
 *  language and scene lighting do not describe a product. */
function propStyleText(profile: StyleProfile): string {
  const subjectWords = new Set(profile.subjectWords ?? []);
  const clauses = styleClauses(profile)
    .filter((clause) => !CHARACTER_STYLE_CUE.test(clause) && !CAMERA_STYLE_CUE.test(clause) && !LIGHTING_STYLE_CUE.test(clause))
    .filter((clause) => !styleTokens(clause).some((word) => subjectWords.has(word)));
  return clauses.join(", ") || clean(profile.palette) || clean(profile.medium)
    || "Photorealistic product reference photography with coherent materials and neutral lighting.";
}

export function referenceStyleText(profile: StyleProfile, kind: "CHARACTER" | "PROP" | "SETTING" | "DERIVATIVE"): string {
  if (kind === "PROP") return propStyleText(profile);
  const base = nonStagingStyle(profile);
  if (kind === "SETTING") return [base, profile.lighting].filter(Boolean).join(" ");
  return base;
}

/** Structured separation: only transferable medium, palette, lighting, surface and camera
 *  language survives into unrelated reference prompts. Subject/environment/fixture clauses are
 *  removed using the production design's own vocabulary, not a growing word blacklist. */
export type StyleProfile = { text: string; medium: string; palette: string; lighting: string; surface: string; camera: string; excluded: string;
  /** Production-specific entity/setting words that must not leak into an unrelated prop sheet. */
  subjectWords?: string[] };
const STYLE_WORDS = new Set(["color", "colour", "colors", "light", "lighting", "image", "film", "camera", "photorealistic", "material", "materials",
  "texture", "palette", "cinematic", "miniature", "render", "rendering", "shot", "frame", "scene", "surface", "quality", "shadow", "shadows",
  "highlight", "highlights", "lens", "lenses", "macro", "depth", "field", "practical", "tactile", "realistic", "naturalistic", "warm", "muted",
  "vibrant", "soft", "deliberate", "slow", "static", "contrast", "grading", "grade", "pan", "pans", "hold", "holds", "motion", "artificial"]);
const styleTokens = (value: string) => [...new Set(String(value ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").split(/\s+/)
  .filter((word) => word.length >= 4 && !STYLE_WORDS.has(word)))];
export function subjectVocabulary(design?: StudioDesign): Set<string> {
  const words = new Set<string>();
  for (const entity of design?.entities ?? []) for (const word of styleTokens(`${entity.label} ${entity.description}`)) words.add(word);
  for (const setting of design?.settings ?? []) for (const word of styleTokens(`${setting.label} ${setting.description} ${(setting.zones ?? []).join(" ")} ${(setting.fixtures ?? []).join(" ")}`))
    if (!["area", "areas", "zone", "zones", "fixture", "fixtures"].includes(word)) words.add(word);
  for (const prop of design?.props ?? []) for (const word of styleTokens(`${prop.label} ${prop.description}`)) words.add(word);
  return words;
}
const hasSubject = (clause: string, subject: Set<string>) => styleTokens(clause).some((word) => subject.has(word));
export function styleProfile(styleText: string, design?: StudioDesign): StyleProfile {
  const subject = subjectVocabulary(design);
  const medium: string[] = []; const palette: string[] = []; const lighting: string[] = []; const surface: string[] = []; const camera: string[] = []; const excluded: string[] = [];
  const sentences = clean(styleText).split(/(?<=[.!?])\s+/).map((row) => row.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    if (/\bpalette\b|\bcolour|\bcolor|\bsaturation|\bgrading\b|\bgrade\b|\bmuted\b|\bvibrant\b/.test(lower) && !/\bwheel|\brobot|\bfrog|\bcharacter|\bcreature|\bworkbench|\bplanter|\bnozzle|\baisle\b|\bglass roof\b|\bbrick wall/.test(lower)) {
      palette.push(sentence);
      continue;
    }
    // A colon or ", with" introduces a list of subject-specific examples. Keep the generic
    // lead only; the examples ("matte rubber wheels", "dry cracked soil", "golden frog eyes")
    // belong to their own reference, never to a shared style.
    const leadMatch = /^([\s\S]*?)(?::|,\s*with\b)/i.exec(sentence);
    const head = (leadMatch?.[1] ?? sentence).trim();
    const clauses = head.split(/\s*[:;]\s*|,\s*(?=and\s+|[a-z]+\s+[a-z]+\s+[a-z]+)/).map((row) => row.trim()).filter(Boolean);
    const kept = clauses.filter((clause) => !hasSubject(clause, subject));
    if (!kept.length) { excluded.push(sentence); continue; }
    const text = kept.join(", ").replace(/,\s*$/, "").trim();
    if (/\blight|\blighting|\bsunlight|\bshadow|\bhighlight|\billuminat|\bcontrast\b|\bdusk\b|\bamber\b|\blamps?\b|\bpracticals?\b|\bdaylight\b|\bnight\b|\bsunset\b/.test(lower)) lighting.push(text);
    else if (/\bcamera|lens|macro|depth of field|framing|pan\b|perspective|composition\b/.test(lower)) camera.push(text);
    else if (/\btactile|\bmaterial|\bsurface|\btexture|\bweathered|\bsmooth|\bmatte|\bgloss|\bgrain\b/.test(lower)) surface.push(text);
    else if (/\bphotorealistic|\bcinematography|\brender|\bfilm|\bminiature|\bpractical|\banimation|\billustration|\b3d|\bcgi\b/.test(lower)) medium.push(text);
    else if (!hasSubject(sentence, subject)) medium.push(text);
    else excluded.push(sentence);
  }
  const sections = [medium.join(" "), palette.join(" "), lighting.join(" "), surface.join(" "), camera.join(" ")].map((row) => clean(row)).filter(Boolean);
  const text = sections.map((row) => /[.!?]$/.test(row) ? row : `${row}.`).join(" ");
  return { text: clean(text) || "Photorealistic practical miniature cinematography with coherent materials, naturalistic lighting and a deliberate camera language.",
    medium: medium.join(" "), palette: palette.join(" "), lighting: lighting.join(" "), surface: surface.join(" "), camera: camera.join(" "), excluded: excluded.join(" "),
    subjectWords: [...subject] };
}

/** One still that fixes the medium, palette and light of the production, anchored to its world. */
function stylePrompt(profile: StyleProfile) {
  return clip(`A non-narrative visual style reference demonstrating only transferable qualities. ${profile.text} Show a neutral material and light study with colour grading, surface response and lens character. ${NO_CHARACTERS} No specific architecture, environment geometry, furniture or props. ${NO_TEXT}`);
}

/** Entity-aware turnaround: a robot keeps its mechanical anatomy, a plant keeps its botany. */
function characterPrompt(label: string, text: string, profile: StyleProfile, kind: StudioEntityKind) {
  const description = identityAppearanceText(text) || label;
  const style = referenceStyleText(profile, "CHARACTER");
  const template: Record<string, string> = {
    robot: `Reference sheet of the SAME robot from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its mechanical construction: the described body shape, materials, panel lines, joints, eyes or sensors, hands or manipulators, battery indicator and wear. No human skin, no human face, no clothing, no hair, no human anatomy. ${description}`,
    plant: `Botanical reference sheet of the SAME plant or seedling from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its species, stem, leaves, roots, pot or planter and scale. No human anatomy, no face, no clothing, no arms or legs. ${description}`,
    animal: `Reference sheet of the SAME animal from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its species anatomy, fur or feathers, markings, proportions and distinguishing features. No clothing, no human anatomy. ${description}`,
    creature: `Reference sheet of the SAME creature from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its anatomy, surface, proportions, limbs and distinguishing features exactly as described. ${description}`,
    human: `Character reference sheet on a plain pale background: ${description}. Four views of the SAME character — front, three-quarter, profile and back — one identical outfit and one identical proportion in every view, evenly lit.`,
    vehicle: `Reference sheet of the SAME vehicle from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its shape, materials, markings and distinguishing features. ${description}`,
    object: `Object reference sheet on a plain pale background: ${description}. Four views of the SAME object — front, three-quarter, profile and back — one identical scale and material in every view.`,
    other: `Reference sheet on a plain pale background: ${description}. Four consistent views of the SAME subject — front, three-quarter, profile and back — one identical proportion in every view.`,
  };
  return clip(`${template[kind] ?? template.other} ${style} No other characters, no scenery. ${NO_TEXT}`);
}

/** An empty place: the designed architecture and light, never an accidental character. */
function settingPrompt(label: string, text: string, profile: StyleProfile, fixtures: string[] = [], zones: string[] = []) {
  const description = worldText(text) || label;
  const style = referenceStyleText(profile, "SETTING");
  const essentials = [
    zones.length ? `Areas: ${zones.join(", ")}.` : "",
    fixtures.length ? `Fixed fixtures: ${fixtures.join(", ")}. Preserve their exact positions and spatial relationships inside this one room.` : "",
  ].filter(Boolean).join(" ");
  return clipWithEssentials(`Empty environment plate: ${description}. Show the architecture, ground, furniture and light sources named in the description. No people, no characters, no creatures, no vehicles, no text, no logo. ${style}`, essentials);
}

function propPrompt(label: string, text: string, profile: StyleProfile, representation: ReferenceView = "multi-view") {
  const description = (identityAppearanceText(text) || label).replace(/[.!?]+$/, "");
  const style = referenceStyleText(profile, "PROP");
  if (representation === "product") {
    return clip(`Isolated product reference on a plain pale background: ${description}. ONE clean three-quarter view of the SAME object, the whole object in frame, one consistent scale, material and colour. Neutral reference-sheet lighting. No characters, no hands, no people, no scenery, no other objects. ${style} ${NO_TEXT}`);
  }
  return clip(`Prop reference sheet on a plain pale background: ${description}. Four views of the SAME object — front, three-quarter, profile and top — one identical scale, material and colour in every view. Neutral reference-sheet lighting. No characters, no scenery. ${style} ${NO_TEXT}`);
}

/** A derived view/state preserves the parent's geography and unrelated features. */
function derivativePrompt(parentLabel: string, label: string, text: string, profile: StyleProfile, variation: string, kind: "SETTING" | "CHARACTER" | "PROP",
  parentFixtures: string[] = [], parentZones: string[] = [], representation: ReferenceView = "multi-view") {
  const description = kind === "SETTING" ? worldText(text) : identityAppearanceText(text);
  const style = referenceStyleText(profile, kind === "SETTING" ? "SETTING" : kind === "PROP" ? "PROP" : "CHARACTER");
  const subject = kind === "SETTING" ? "environment" : kind === "CHARACTER" ? "character" : "object";
  const viewRule = kind === "PROP" && representation === "product"
    ? "One clean isolated product view is enough; do not add an unrelated turnaround or extra subjects."
    : "";
  const essentials = kind === "SETTING" ? [
    parentZones.length ? `Parent areas: ${parentZones.join(", ")}.` : "",
    parentFixtures.length ? `Parent fixtures that must remain: ${parentFixtures.join(", ")}. Do not add, duplicate or move them.` : "",
  ].filter(Boolean).join(" ") : "";
  return clipWithEssentials(`Derive one new ${subject} reference of ${parentLabel} from the supplied canonical image: ${variation}. `
    + `Keep the same physical geography, architecture, materials, colours, proportions, fixture positions, doors, windows and lighting logic as the parent. `
    + `Change only what the variation asks for. This is ${label}. ${description}. ${style} ${viewRule} ${kind === "SETTING" ? NO_CHARACTERS : "No scenery, no other characters."} ${NO_TEXT}`, essentials);
}

/** Canonical setting keys the design owns. Without a design, every registered SETTING is canonical. */
function canonicalSettingKeys(snapshot: ProductionSnapshot, design?: StudioDesign): Set<string> | undefined {
  if (!design?.settings.length) return undefined;
  return new Set(design.settings.map((setting) => setting.key));
}

/**
 * Ordered jobs for the production's missing references. The style plate comes first because it is
 * the visual anchor of the production; every canonical job carries the canonical description and
 * style. Variants depend on their accepted parent and never fall back to T2I.
 */
const referenceRoleOf = (block: LockedBlock): ReferenceRole | undefined => block.source?.referenceRole;
const jobAuthority = (block: LockedBlock): IdentityAuthority | undefined =>
  block.variantOf ? "derivative" : block.source?.authority;

export function referencePlan(snapshot: ProductionSnapshot, studio: Pick<StudioIdentityState, "cast">,
  options: { force?: boolean; style?: string; design?: StudioDesign; editApp?: Exclude<ReferenceEditApp, "h3-image">; verifyFiles?: boolean;
    brief?: string; styleReference?: boolean; references?: string[]; plan?: NativePlan } = {}): ReferenceJob[] {
  const blocks = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.status !== "archived");
  const allBlocks = Object.values(snapshot.lockedBlocks ?? {});
  const castBlocks = new Set(studio.cast.map((row) => row.blockId).filter((value): value is string => !!value));
  const style = blocks.find((block) => block.kind === "STYLE" && clean(block.text));
  // A transcribed plate describes one image, not the production: the authored medium wins.
  const styleText = clean(options.style) || (style ? clean(style.text) : "") || clean(options.design?.style);
  const verifyFile = options.verifyFiles !== false;
  const eligible = (block: LockedBlock | undefined) => referenceEligibility(snapshot, block, { verifyFile });
  const stylePlate = !options.force && style ? eligible(style).asset : undefined;
  const canonicalSettings = canonicalSettingKeys(snapshot, options.design);
  const byId = new Map(allBlocks.map((block) => [block.id, block]));
  const byKey = new Map(allBlocks.map((block) => [block.key, block]));
  const masterSetting = blocks.find((block) => block.kind === "SETTING" && clean(block.text) && !block.variantOf);
  const baseProfile = styleProfile(styleText, options.design);
  const productionWords = new Set(baseProfile.subjectWords ?? []);
  for (const block of allBlocks) for (const word of styleTokens(`${block.label} ${block.key.replace(/_/g, " ")}`)) productionWords.add(word);
  const profile: StyleProfile = { ...baseProfile, subjectWords: [...productionWords] };
  const jobs: ReferenceJob[] = [];
  const accepted = (block: LockedBlock) => !options.force && eligible(block).accepted;

  // A text-only STYLE block is the normal case: it carries the canonical artistic direction and
  // feeds the isolated StyleProfile. An image is generated only when a visual style reference was
  // explicitly requested. A supplied style asset is reused, never regenerated unnecessarily.
  const suppliedStyle = (options.references ?? []).map((assetId) => snapshot.assets[assetId]).find((asset) =>
    asset && (/style/i.test(asset.label) || (asset.category === "references" && /style/i.test(asset.label))));
  const explicitStyle = options.styleReference === true
    || /(?:style\s+(?:plate|image|reference|board|sheet)|visual\s+style\s+reference|reference\s+image\s+for\s+(?:the\s+)?style)/i.test(options.brief ?? "")
    || Boolean(suppliedStyle);
  if (style && !stylePlate && explicitStyle && !suppliedStyle) {
    jobs.push({ blockId: style.id, kind: "STYLE", key: style.key, label: style.label, mode: "t2i", app: "h3-image",
      category: "references", promptVersion: REFERENCE_PROMPT_VERSION, prompt: stylePrompt(profile),
      canonicalBlockId: style.id, canonicalKey: style.key });
  }

  const parentFor = (block: LockedBlock) => block.variantOf ? byId.get(block.variantOf) ?? byKey.get(block.variantOf) : undefined;
  /** Resolve the canonical root and validate the whole parent chain (missing, archived,
   *  incompatible kind, self-parent, cycle). */
  const rootOf = (block: LockedBlock): { root?: LockedBlock; parent?: LockedBlock; error?: string } => {
    if (!block.variantOf) return { root: block };
    const first = parentFor(block);
    if (!first) return { error: `${block.label} declares a variant of ${block.variantOf}, but that canonical parent does not exist.` };
    if (first.id === block.id) return { error: `${block.label} declares itself as its own canonical parent.` };
    if (first.status === "archived") return { error: `${block.label}'s canonical parent ${first.label} is archived.` };
    if (first.kind !== block.kind) return { error: `${block.label} is a ${block.kind} variant of a ${first.kind}; entity kinds cannot be mixed.` };
    const seen = new Set<string>([block.id]);
    let current = first;
    while (current.variantOf) {
      if (seen.has(current.id)) return { error: `${block.label}'s variant chain is cyclic (${[...seen].join(" -> ")} -> ${current.id}).` };
      seen.add(current.id);
      const next = parentFor(current);
      if (!next) return { error: `${block.label}'s variant chain reaches missing parent ${current.variantOf}.` };
      if (next.status === "archived") return { error: `${block.label}'s variant chain reaches archived parent ${next.label}.` };
      if (next.kind !== block.kind) return { error: `${block.label}'s variant chain mixes ${block.kind} with ${next.kind}.` };
      current = next;
    }
    return { root: current, parent: first };
  };
  const depthOf = (block: LockedBlock): number => {
    const seen = new Set<string>();
    let current = block; let depth = 0;
    while (current.variantOf && !seen.has(current.id)) {
      seen.add(current.id); depth += 1;
      const parent = parentFor(current);
      if (!parent) break;
      current = parent;
    }
    return depth;
  };
  const editApp = options.editApp ?? "h3-image-edit";
  const make = (block: LockedBlock): ReferenceJob | undefined => {
    if (accepted(block)) return undefined;
    if (block.kind !== "CHARACTER" && block.kind !== "PROP" && block.kind !== "SETTING") return undefined;
    // Incidental objects and fixed furniture are scene content or environment geography, not
    // mandatory reference assets. Narrative importance (critical) never overrides the role.
    // Legacy blocks without a role keep the strict original behavior.
    const definition = options.plan?.identities.find((row) => {
      const kind = row.kind === "character" ? "CHARACTER" : row.kind === "setting" ? "SETTING" : "PROP";
      return kind === block.kind && row.key.toUpperCase().replace(/[^A-Z0-9]+/g, "_") === block.key.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    });
    const role = definition ? nativeReferenceRole(definition, options.plan!.clips) : referenceRoleOf(block);
    if (role === "fixture" || role === "optional") return undefined;
    const canonicalKind = block.kind;
    const representation: ReferenceView = block.kind === "CHARACTER" ? "turnaround"
      : block.kind === "SETTING" ? "plate" : definition ? nativeReferenceView(definition) : block.source?.referenceView ?? "multi-view";
    if (block.kind === "CHARACTER" && !castBlocks.has(block.id)) return undefined;
    if (block.kind === "SETTING" && canonicalSettings && !canonicalSettings.has(block.key)) return undefined;
    const variation = clean(options.design?.settings.find((setting) => setting.key === block.key)?.variation
      ?? options.design?.entities.find((entity) => entity.key === block.key)?.variation
      ?? options.design?.props.find((prop) => prop.key === block.key)?.variation) || "a new view of the same subject";
    let parentBlock: LockedBlock | undefined;
    const promptFor = (kind: StudioEntityKind | "SETTING" | "PROP", parentLabel: string, withVariation: boolean) => {
      const appearance = canonicalAppearanceText(block);
      if (kind === "SETTING") return withVariation
        ? derivativePrompt(parentLabel, block.label, appearance, profile, variation, "SETTING", parentBlock?.fixtures, parentBlock?.zones, representation)
        : settingPrompt(block.label, appearance, profile, block.fixtures, block.zones);
      if (kind === "PROP") return withVariation
        ? derivativePrompt(parentLabel, block.label, appearance, profile, variation, "PROP", [], [], representation)
        : propPrompt(block.label, appearance, profile, representation);
      return withVariation ? derivativePrompt(parentLabel, block.label, appearance, profile, variation, "CHARACTER", [], [], representation)
        : characterPrompt(block.label, appearance, profile, kind);
    };
    if (block.variantOf) {
      const chain = rootOf(block);
      const root = chain.root ?? block;
      const parent = chain.parent ?? parentFor(block);
      parentBlock = parent;
      const parentCheck = parent ? eligible(parent) : { accepted: false as const, reason: "the canonical parent is missing" };
      const parentAssets = parentCheck.asset ? [parentCheck.asset] : [];
      const parentHashes = Object.fromEntries(parentAssets.map((asset) => [asset.id, asset.hash ?? ""]));
      const kind = block.kind === "CHARACTER"
        ? (block.entityKind as StudioEntityKind | undefined) ?? options.design?.entities.find((entity) => entity.key === block.key)?.kind ?? entityKindFrom("", block.label, block.text)
        : block.kind;
      const structural = Boolean(chain.error);
      const blockedReason = chain.error
        ?? (!parentCheck.accepted ? `${block.label} is a variant of ${parent?.label ?? block.variantOf}, but ${parent?.label ?? block.variantOf} has no eligible canonical asset (${parentCheck.reason ?? "unknown reason"}).` : undefined);
      const optional = options.design?.settings.find((setting) => setting.key === block.key)?.optional === true
        || options.design?.entities.find((entity) => entity.key === block.key)?.optional === true
        || options.design?.props.find((prop) => prop.key === block.key)?.optional === true;
      return { blockId: block.id, kind: canonicalKind, key: block.key, label: block.label, mode: "i2i" as const, app: editApp,
        category: canonicalKind === "CHARACTER" ? "characters" : canonicalKind === "SETTING" ? "environments" : "props",
        promptVersion: REFERENCE_PROMPT_VERSION, prompt: promptFor(kind as StudioEntityKind | "SETTING" | "PROP", parent?.label ?? root.label, true),
        ...(parent ? { parentBlockIds: [parent.id], dependencies: [parent.key] } : {}),
        parentAssetIds: parentAssets.map((asset) => asset.id), parentHashes,
        canonicalBlockId: root.id, canonicalKey: root.key, variantBlockId: block.id, variantKey: block.key,
        derivative: { type: "variant", description: variation },
        representation,
        ...(optional ? { optional: true } : {}),
        authority: "derivative",
        ...(block.source?.requiredAttributes?.length ? { requiredAttributes: [...block.source.requiredAttributes] } : {}),
        ...(blockedReason ? { blockedReason, blockedCode: structural ? "structural" as const : "missing-parent" as const } : {}) };
    }
    if (block.kind === "CHARACTER") {
      const kind = (block.entityKind as StudioEntityKind | undefined) ?? options.design?.entities.find((entity) => entity.key === block.key)?.kind ?? entityKindFrom("", block.label, block.text);
      return { blockId: block.id, kind: "CHARACTER", key: block.key, label: block.label, mode: "t2i", app: "h3-image",
        category: "characters", entityKind: kind, promptVersion: REFERENCE_PROMPT_VERSION, prompt: promptFor(kind, block.label, false),
        representation, canonicalBlockId: block.id, canonicalKey: block.key, ...(jobAuthority(block) ? { authority: jobAuthority(block) } : {}),
        ...(block.source?.requiredAttributes?.length ? { requiredAttributes: [...block.source.requiredAttributes] } : {}) };
    }
    if (block.kind === "PROP") return { blockId: block.id, kind: "PROP", key: block.key, label: block.label, mode: "t2i", app: "h3-image",
      category: "props", entityKind: "object", promptVersion: REFERENCE_PROMPT_VERSION, prompt: propPrompt(block.label, canonicalAppearanceText(block), profile, representation),
      representation, canonicalBlockId: block.id, canonicalKey: block.key, ...(jobAuthority(block) ? { authority: jobAuthority(block) } : {}),
      ...(block.source?.requiredAttributes?.length ? { requiredAttributes: [...block.source.requiredAttributes] } : {}) };
    if (block.kind === "SETTING") return { blockId: block.id, kind: "SETTING", key: block.key, label: block.label, mode: "t2i", app: "h3-image",
      category: "environments", promptVersion: REFERENCE_PROMPT_VERSION, prompt: settingPrompt(block.label, canonicalAppearanceText(block), profile, block.fixtures, block.zones),
      representation, canonicalBlockId: block.id, canonicalKey: block.key, ...(jobAuthority(block) ? { authority: jobAuthority(block) } : {}),
      ...(block.source?.requiredAttributes?.length ? { requiredAttributes: [...block.source.requiredAttributes] } : {}) };
    return undefined;
  };

  // Topological order by variant depth: a canonical root always precedes its descendants.
  const ordered = [...blocks].sort((a, b) => depthOf(a) - depthOf(b) || Number(Boolean(a.variantOf)) - Number(Boolean(b.variantOf)));
  for (const block of ordered) {
    const job = make(block);
    if (job) jobs.push(job);
  }
  return jobs;
}
