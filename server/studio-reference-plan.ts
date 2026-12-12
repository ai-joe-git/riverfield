// The reference set a new production must own before its first render: one style plate, one
// sheet per cast entity, one empty master plate per physical environment and one sheet per prop.
// The studio builds this plan from its own locked blocks so a harness never has to invent the
// images (or their prompts) in the chat.
//
// T2I creates a new canonical identity. I2I derives a variant (angle, zone view, state, outfit,
// damage) from the accepted canonical parent; it must never be used to seed an unrelated identity.
// A previous version chained every sheet through the style plate: a wrong style plate contaminated
// every character and environment. That blanket chain is deliberately not coming back.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Asset, LockedBlock, ProductionSnapshot } from "./production-types.ts";
import type { StudioIdentityState } from "./studio-types.ts";
import type { StudioDesign, StudioEntityKind } from "./studio-design.ts";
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
const STORY_CUES = /\b(?:initially|then|afterwards|revives?|wakes?|moves?|responds?|reacts?|appears?|becomes?|story|scene|narrative|light and energy|energy transfer|in response)\b/i;

/** Sentences that describe the world, not an entity standing in it. */
function worldText(value: string): string {
  const text = clean(value).replace(/^[A-Z0-9_ ]+ — /, "");
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) => !ENTITY_CUES.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** Physical appearance only: a reference sheet is not a story beat. */
function appearanceText(value: string): string {
  const text = clean(value);
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) => !STORY_CUES.test(sentence));
  return clean(kept.join(" ")) || text;
}

function visualStyle(value: string): string {
  const text = clean(value);
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) =>
    !/\b(?:acting|narrative|dialogue|wordless|sound|music|servo|story|character|emotion|performance|voice|audience|scene)\b/i.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** One still that fixes the medium, palette and light of the production, anchored to its world. */
function stylePrompt(text: string, world?: string) {
  const craft = visualStyle(text).split(/(?<=[.!?])\s+/).filter((sentence) => !ENTITY_CUES.test(sentence)).join(" ");
  const place = worldText(world ?? "");
  return clip(`${clean(craft)} An empty establishing frame of the production's world${place ? `: ${place}` : ""}. Architecture, landscape and light only. ${NO_CHARACTERS} ${NO_TEXT}`);
}

/** Entity-aware turnaround: a robot keeps its mechanical anatomy, a plant keeps its botany. */
function characterPrompt(label: string, text: string, styleText: string, kind: StudioEntityKind) {
  const description = appearanceText(text) || label;
  const style = visualStyle(styleText);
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
function settingPrompt(label: string, text: string, styleText: string, fixtures: string[] = [], zones: string[] = []) {
  const description = worldText(text) || label;
  const essentials = [
    zones.length ? `Areas: ${zones.join(", ")}.` : "",
    fixtures.length ? `Fixed fixtures: ${fixtures.join(", ")}. Preserve their exact positions and spatial relationships inside this one room.` : "",
  ].filter(Boolean).join(" ");
  return clipWithEssentials(`Empty environment plate: ${description}. Show the architecture, ground, furniture and light sources named in the description. No people, no characters, no creatures, no vehicles, no text, no logo. ${visualStyle(styleText)}`, essentials);
}

function propPrompt(label: string, text: string, styleText: string) {
  const description = clean(text) || label;
  return clip(`Prop reference sheet on a plain pale background: ${description}. Four views of the SAME object — front, three-quarter, profile and top — one identical scale, material and colour in every view. No characters, no scenery. ${visualStyle(styleText)} ${NO_TEXT}`);
}

/** A derived view/state preserves the parent's geography and unrelated features. */
function derivativePrompt(parentLabel: string, label: string, text: string, styleText: string, variation: string, kind: "SETTING" | "CHARACTER" | "PROP",
  parentFixtures: string[] = [], parentZones: string[] = []) {
  const description = kind === "SETTING" ? worldText(text) : appearanceText(text);
  const subject = kind === "SETTING" ? "environment" : kind === "CHARACTER" ? "character" : "object";
  const essentials = kind === "SETTING" ? [
    parentZones.length ? `Parent areas: ${parentZones.join(", ")}.` : "",
    parentFixtures.length ? `Parent fixtures that must remain: ${parentFixtures.join(", ")}. Do not add, duplicate or move them.` : "",
  ].filter(Boolean).join(" ") : "";
  return clipWithEssentials(`Derive one new ${subject} reference of ${parentLabel} from the supplied canonical image: ${variation}. `
    + `Keep the same physical geography, architecture, materials, colours, proportions, fixture positions, doors, windows and lighting logic as the parent. `
    + `Change only what the variation asks for. This is ${label}. ${description}. ${visualStyle(styleText)} ${kind === "SETTING" ? NO_CHARACTERS : "No scenery, no other characters."} ${NO_TEXT}`, essentials);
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
export function referencePlan(snapshot: ProductionSnapshot, studio: Pick<StudioIdentityState, "cast">,
  options: { force?: boolean; style?: string; design?: StudioDesign; editApp?: Exclude<ReferenceEditApp, "h3-image">; verifyFiles?: boolean } = {}): ReferenceJob[] {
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
  const jobs: ReferenceJob[] = [];
  const accepted = (block: LockedBlock) => !options.force && eligible(block).accepted;

  if (style && !stylePlate) {
    jobs.push({ blockId: style.id, kind: "STYLE", key: style.key, label: style.label, mode: "t2i", app: "h3-image",
      category: "references", promptVersion: REFERENCE_PROMPT_VERSION, prompt: stylePrompt(styleText, masterSetting?.text),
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
    const canonicalKind = block.kind;
    if (block.kind === "CHARACTER" && !castBlocks.has(block.id)) return undefined;
    if (block.kind === "SETTING" && canonicalSettings && !canonicalSettings.has(block.key)) return undefined;
    const variation = clean(options.design?.settings.find((setting) => setting.key === block.key)?.variation
      ?? options.design?.entities.find((entity) => entity.key === block.key)?.variation
      ?? options.design?.props.find((prop) => prop.key === block.key)?.variation) || "a new view of the same subject";
    let parentBlock: LockedBlock | undefined;
    const promptFor = (kind: StudioEntityKind | "SETTING" | "PROP", parentLabel: string, withVariation: boolean) => {
      if (kind === "SETTING") return withVariation
        ? derivativePrompt(parentLabel, block.label, block.text, styleText, variation, "SETTING", parentBlock?.fixtures, parentBlock?.zones)
        : settingPrompt(block.label, block.text, styleText, block.fixtures, block.zones);
      if (kind === "PROP") return withVariation ? derivativePrompt(parentLabel, block.label, block.text, styleText, variation, "PROP") : propPrompt(block.label, block.text, styleText);
      return withVariation ? derivativePrompt(parentLabel, block.label, block.text, styleText, variation, "CHARACTER")
        : characterPrompt(block.label, block.text, styleText, kind);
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
        ...(optional ? { optional: true } : {}),
        ...(blockedReason ? { blockedReason, blockedCode: structural ? "structural" as const : "missing-parent" as const } : {}) };
    }
    if (block.kind === "CHARACTER") {
      const kind = (block.entityKind as StudioEntityKind | undefined) ?? options.design?.entities.find((entity) => entity.key === block.key)?.kind ?? entityKindFrom("", block.label, block.text);
      return { blockId: block.id, kind: "CHARACTER", key: block.key, label: block.label, mode: "t2i", app: "h3-image",
        category: "characters", entityKind: kind, promptVersion: REFERENCE_PROMPT_VERSION, prompt: promptFor(kind, block.label, false),
        canonicalBlockId: block.id, canonicalKey: block.key };
    }
    if (block.kind === "PROP") return { blockId: block.id, kind: "PROP", key: block.key, label: block.label, mode: "t2i", app: "h3-image",
      category: "props", entityKind: "object", promptVersion: REFERENCE_PROMPT_VERSION, prompt: propPrompt(block.label, block.text, styleText),
      canonicalBlockId: block.id, canonicalKey: block.key };
    if (block.kind === "SETTING") return { blockId: block.id, kind: "SETTING", key: block.key, label: block.label, mode: "t2i", app: "h3-image",
      category: "environments", promptVersion: REFERENCE_PROMPT_VERSION, prompt: settingPrompt(block.label, block.text, styleText, block.fixtures, block.zones),
      canonicalBlockId: block.id, canonicalKey: block.key };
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
