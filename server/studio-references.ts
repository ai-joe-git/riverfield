// Reference inventory for the Studio's Ref2VA shots.
//
// A reference is the visual authority of a subject (MiniMax H3 guide, Rule 49). The production
// already carries approved character sheets and library images; a scene must reuse them instead
// of asking a text prompt to reinvent a known character. Missing environments and props are
// reported so the harness can create them, never silently rendered as T2V.
import type { ProductionSnapshot } from "./production-types.ts";
import { bindSetting, entityKindFrom, type StudioDesign } from "./studio-design.ts";
import { createHash } from "node:crypto";
import { referenceEligibility } from "./studio-reference-plan.ts";
import { analyzeNativePrompt } from "./native-prompt-contract.ts";
import type { StudioIdentityState, StudioScenePlan } from "./studio-types.ts";

const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const words = (value: string) => norm(value).split(" ").filter((word) => word.length > 3);

export type CastReference = { assetId: string; label: string; source: "turnaround-sheet" | "library" };

/** One approved image per character: the turnaround sheet when it exists, else the library asset. */
export function castReferenceAssets(snapshot: ProductionSnapshot, identity: StudioIdentityState): Map<string, CastReference> {
  const blocks = Object.values(snapshot.lockedBlocks ?? {});
  const out = new Map<string, CastReference>();
  for (const row of identity.cast) {
    if (!row.blockId) continue;
    const block = snapshot.lockedBlocks[row.blockId];
    if (!block) continue;
    const sheet = blocks.find((item) => item.kind === "CHARACTER" && item.key === `${block.key}_TURNAROUND_SHEET`);
    const sheetId = sheet?.source?.assetIds?.[0];
    const libraryId = block.source?.assetIds?.[0];
    const assetId = sheetId && snapshot.assets[sheetId] ? sheetId : libraryId && snapshot.assets[libraryId] ? libraryId : undefined;
    if (assetId) out.set(row.blockId, { assetId, label: row.key, source: sheetId === assetId ? "turnaround-sheet" : "library" });
  }
  return out;
}

/** The SETTING block that names this scene's place, when the production has one. A place that
 *  already owns an environment plate wins over a text-only twin even when the twin's label is a
 *  slightly closer paraphrase: the reference image is the authority, and a shot must not lose its
 *  environment because the writer added a word. A plate must still cover about half the location's
 *  words so an unrelated room cannot be pulled in by a shared town name. */
export function matchingSettingBlock(snapshot: ProductionSnapshot, location: string) {
  const target = new Set(words(location));
  if (!target.size) return undefined;
  const scored = Object.values(snapshot.lockedBlocks ?? {})
    .filter((block) => block.kind === "SETTING")
    .map((block) => ({
      block,
      score: words(`${block.label} ${block.key} ${(block.zones ?? []).join(" ")} ${(block.fixtures ?? []).join(" ")}`).filter((word) => target.has(word)).length,
      plate: (block.source?.assetIds?.length ?? 0) > 0,
      // A design environment owns zones/fixtures; an ad-hoc duplicate has neither.
      designed: (block.zones?.length ?? 0) > 0 || (block.fixtures?.length ?? 0) > 0,
    }))
    .filter((row) => row.score >= 2);
  if (!scored.length) return undefined;
  const needed = Math.max(2, Math.ceil(target.size * 0.5));
  const plates = scored.filter((row) => row.plate && row.score >= needed)
    .sort((a, b) => Number(b.designed) - Number(a.designed) || b.score - a.score);
  if (plates.length) return plates[0].block;
  return scored.sort((a, b) => Number(b.designed) - Number(a.designed) || b.score - a.score || Number(b.plate) - Number(a.plate))[0].block;
}

/** The SETTING block that names this scene's place. Structured design bindings win over text.
 *
 *  Resolution priority for an explicit environmentKey:
 *  1. the requested block itself, when it is eligible (an accepted optional derivative must not
 *     be silently replaced by its parent);
 *  2. the nearest eligible canonical ancestor, only when the requested optional variant is
 *     unavailable or rejected;
 *  3. the requested mandatory block itself, so the preflight reports the unresolved defect.
 */
export function sceneSettingBlock(snapshot: ProductionSnapshot, scene: StudioScenePlan, design?: StudioDesign) {
  if (scene.environmentKey) {
    const block = Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.kind === "SETTING" && row.key === scene.environmentKey);
    if (block) {
      if (referenceEligibility(snapshot, block, { verifyFile: false }).accepted) return block;
      // A canonical parent is a substitute only for an optional derivative. A mandatory variant
      // stays unresolved so the preflight reports the blocking defect instead of silently
      // rendering the wrong room.
      if (block.variantOf && block.optional) {
        let current = block;
        const seen = new Set<string>();
        while (current?.variantOf && !seen.has(current.id)) {
          seen.add(current.id);
          const parent = Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.kind === "SETTING" && (row.id === current.variantOf || row.key === current.variantOf));
          if (!parent) break;
          if (referenceEligibility(snapshot, parent, { verifyFile: false }).accepted) return parent;
          current = parent;
        }
      }
      return block;
    }
  }
  if (design) {
    const binding = bindSetting(design.settings, scene.environmentZone || scene.location);
    // An equally plausible second environment is not a decision; an explicit environmentKey must
    // win, otherwise the scene stays unresolved and the compile preflight blocks it.
    if (binding?.ambiguous) return undefined;
    if (binding) {
      const block = Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.kind === "SETTING" && row.key === binding.setting.key);
      if (block) return block;
    }
  }
  return matchingSettingBlock(snapshot, scene.location);
}

export type ScenePicture = {
  assetId: string;
  /** Native Picture slot, 1-based; the H3 prompt must cite this exact number. */
  picture: number;
  label: string;
  kind: "character" | "setting" | "prop" | "explicit";
  key?: string;
  blockId?: string;
};

export type SceneReferences = {
  /** Ordered asset IDs; the H3 Picture slots are image1..imageN in this order. */
  assets: string[];
  byBlock: Map<string, number>;
  settingIndex?: number;
  /** Blocks/objects the production cannot reference yet: the harness must create them. */
  missing: string[];
  /** The exact ordered mapping persisted with the scene and shown in the inspector. */
  pictures?: ScenePicture[];
  /** Optional props that did not fit the nine native Picture slots. */
  omitted?: string[];
};

const keyOf = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const PROP_STOP = new Set(["THE", "AND", "WITH", "ROOM", "SMALL", "LARGE", "INTO", "FROM", "THAT", "THIS", "ONE", "TWO", "ITS", "FOR", "UNDER", "OVER"]);
/** Words that are ordinary brief/scene vocabulary as well as possible surnames or adjectives.
 *  A single one of these never selects an identity; the full canonical phrase is required. */
const GENERIC_NAME_WORDS = new Set(["mark", "strong", "short", "wood", "winter", "black", "white", "green", "brown", "grey", "gray",
  "silver", "gold", "stone", "young", "old", "small", "large", "big", "little", "red", "blue", "dark", "light", "cold", "warm",
  "robot", "animal", "creature", "character", "machine", "person", "human", "object", "voice", "speaker", "ambient", "room",
  "area", "zone", "panel", "control", "window", "bench", "door"]);
const normalizeAlias = (value: string) => String(value ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();
const hasWord = (text: string, word: string) => new RegExp(`(?:^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`).test(text);
/** A complete alias or a distinctive token with word boundaries. Never a generic shared word. */
function aliasMatches(text: string, value: string): boolean {
  const words = normalizeAlias(value).split(/\s+/).filter((word) => word.length > 2);
  if (!words.length) return false;
  if (words.length === 1) return !GENERIC_NAME_WORDS.has(words[0]) && hasWord(text, words[0]);
  const phrase = new RegExp(`(?:^|[^a-z0-9])${words.join("\\s+")}(?:$|[^a-z0-9])`);
  // Multi-word aliases must be contiguous. Words distributed across a sentence are prose, not
  // an identity ("Mark ... Strong wind").
  return phrase.test(text);
}

/** Build the scene's ordered reference set: explicit assets, canonical characters, the setting,
 *  then the props this scene actually uses. Every required character must resolve or the scene is
 *  blocked before the GPU; optional props past the nine native slots are reported, never silently
 *  dropped. */
export function sceneReferences(snapshot: ProductionSnapshot, identity: StudioIdentityState, scene: StudioScenePlan, explicit: string[] = [], design?: StudioDesign): SceneReferences {
  // A native clip declares its visible participants and its environment. Its manifest is exact:
  // scanning prose for more characters or props would pull an off-screen speaker, a historical
  // identity or an incidental object into a two-character H3 shot.
  const declaredOnly = scene.declaredOnly === true;
  const cast = castReferenceAssets(snapshot, identity);
  const assets: string[] = [];
  const byBlock = new Map<string, number>();
  const pictures: ScenePicture[] = [];
  const missing: string[] = [];
  const omitted: string[] = [];
  const add = (assetId: string | undefined, meta: Omit<ScenePicture, "assetId" | "picture">): number => {
    if (!assetId || !snapshot.assets[assetId]) return -1;
    const existing = assets.indexOf(assetId);
    if (existing >= 0) { byBlock.set(meta.key ?? "", existing); if (meta.blockId) byBlock.set(meta.blockId, existing); return existing; }
    assets.push(assetId);
    pictures.push({ assetId, picture: assets.length, ...meta });
    return assets.length - 1;
  };
  for (const assetId of explicit) add(assetId, { label: snapshot.assets[assetId]?.label ?? assetId, kind: "explicit" });
  const rowByKey = new Map<string, StudioIdentityState["cast"][number]>();
  for (const row of identity.cast) {
    const block = row.blockId ? snapshot.lockedBlocks[row.blockId] : undefined;
    for (const alias of [row.key, row.name, block?.label, ...(block?.aliases ?? [])].filter(Boolean)) rowByKey.set(keyOf(String(alias)), row);
  }
  const addCast = (value: string): boolean => {
    const row = rowByKey.get(keyOf(value)) ?? identity.cast.find((item) => item.blockId === value || keyOf(item.key) === keyOf(value));
    if (!row) { missing.push(`character reference: ${value}`); return false; }
    const ref = row.blockId ? cast.get(row.blockId) : undefined;
    if (!ref) { missing.push(`character reference: ${row.name || row.key}`); return false; }
    const index = add(ref.assetId, { label: row.name || row.key, kind: "character", key: row.key, ...(row.blockId ? { blockId: row.blockId } : {}) });
    if (index < 0) { missing.push(`character reference: ${row.name || row.key}`); return false; }
    byBlock.set(row.key, index);
    if (row.blockId) byBlock.set(row.blockId, index);
    return true;
  };
  const seenCharacters = new Set<string>();
  for (const character of scene.characters ?? []) {
    const normalized = keyOf(character);
    if (!normalized || seenCharacters.has(normalized)) continue;
    seenCharacters.add(normalized);
    addCast(character);
  }
  for (const shot of scene.shots ?? []) for (const member of shot.cast ?? []) {
    if (!member?.id || seenCharacters.has(keyOf(member.id))) continue;
    seenCharacters.add(keyOf(member.id));
    addCast(member.id);
  }
  // A character the scene or a shot names is on screen even when the structured cast forgot it.
  // Match the canonical label/key/alias tokens only, never a generic role like "robot", so this
  // adds relevant identities instead of injecting the whole production into every shot. Native
  // clips never take this path: their participants are exactly the plan's declared cast.
  const sceneText = normalizeAlias([scene.title, scene.synopsis, scene.action, ...(scene.shots ?? []).map((shot) => shot.description)].join(" "));
  if (!declaredOnly) for (const row of identity.cast) {
    if (seenCharacters.has(keyOf(row.key))) continue;
    const block = row.blockId ? snapshot.lockedBlocks[row.blockId] : undefined;
    const aliases = [row.key.replace(/_/g, " "), row.name, block?.label, ...(block?.aliases ?? [])].filter(Boolean) as string[];
    if (!aliases.some((alias) => aliasMatches(sceneText, alias))) continue;
    seenCharacters.add(keyOf(row.key));
    addCast(row.key);
  }
  // A non-human subject that is physically present through a named setting fixture must keep its
  // canonical reference even when the writer forgot it in `characters`. A seedling planted in the
  // terracotta planter is on screen whenever the planter is; a traditional character-name match
  // can never find it. Only a distinctive fixture word shared by the design and the scene text
  // qualifies, so an unrelated room or a generic material never drags an identity in.
  const fixtureText = design
    ? normalizeAlias(design.settings.flatMap((setting) => [...(setting.zones ?? []), ...(setting.fixtures ?? [])]).join(" "))
    : "";
  if (fixtureText && !declaredOnly) {
    const designKind = new Map((design?.entities ?? []).map((entity) => [entity.key, entity.kind]));
    for (const row of identity.cast) {
      if (seenCharacters.has(keyOf(row.key)) || row.recurring === false) continue;
      const block = row.blockId ? snapshot.lockedBlocks[row.blockId] : undefined;
      const kind = entityKindFrom(block?.entityKind ?? designKind.get(row.key), row.name ?? row.key,
        `${row.description ?? ""} ${block?.text ?? ""}`);
      // Humans keep the stricter alias rule; objects are props with their own binding pass.
      if (kind === "human" || kind === "object") continue;
      const description = normalizeAlias(`${row.description ?? ""} ${block?.text ?? ""}`);
      const shared = words(description).filter((word) => word.length >= 4 && !GENERIC_NAME_WORDS.has(word)
        && hasWord(fixtureText, word) && hasWord(sceneText, word));
      if (!shared.length) continue;
      seenCharacters.add(keyOf(row.key));
      addCast(row.key);
    }
  }
  const setting = sceneSettingBlock(snapshot, scene, design);
  const settingIndex = setting?.source?.assetIds?.[0]
    ? add(setting.source.assetIds[0], { label: setting.label, kind: "setting", key: setting.key, blockId: setting.id }) : -1;
  if (!setting) missing.push(`SETTING: ${scene.location || "the scene place"}`);
  else if (settingIndex < 0) missing.push(`environment plate: ${setting.label}`);
  // Props the scene names or describes. An explicit scene.propIds list wins; otherwise the
  // prop's own key words must appear in the scene's visible text.
  const propText = normalizeAlias([scene.title, scene.synopsis, scene.action, ...(scene.shots ?? []).map((shot) => shot.description)].join(" "));
  const propIds = new Set([...(scene.propIds ?? []), ...((scene as { propIds?: string[] }).propIds ?? [])]
    .map((value) => String(value).toUpperCase().replace(/[^A-Z0-9]+/g, "_")));
  // Incidental props and fixed furniture are staged from the scene text or the environment
  // plate. They are never mandatory reference dependencies. A critical prop always resolves.
  const propBlocks = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "PROP"
    && block.source?.referenceRole !== "fixture"
    && block.source?.referenceRole !== "optional");
  const propWordOwners = new Map<string, number>();
  for (const block of propBlocks) {
    const words = new Set(normalizeAlias(`${block.label} ${block.key.replace(/_/g, " ")}`).split(/\s+/)
      .filter((word) => word.length >= 4 && !GENERIC_NAME_WORDS.has(word)));
    for (const word of words) propWordOwners.set(word, (propWordOwners.get(word) ?? 0) + 1);
  }
  if (declaredOnly) {
    // The dependency graph already decided which props belong in this manifest. An explicitly
    // declared, accepted optional prop may be attached; it simply never creates a job by itself.
    const declaredProps = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "PROP" && block.status !== "archived");
    for (const value of propIds) {
      const prop = declaredProps.find((block) => block.id === value || block.key === value);
      if (!prop) { missing.push(`prop reference: ${value}`); continue; }
      const assetId = prop.source?.assetIds?.[0];
      if (!assetId || !snapshot.assets[assetId]) { missing.push(`prop reference: ${prop.label}`); continue; }
      add(assetId, { label: prop.label, kind: "prop", key: prop.key, blockId: prop.id });
    }
  } else for (const prop of propBlocks) {
    const labelWords = normalizeAlias(prop.label).split(/\s+/).filter((word) => word.length > 0 && !PROP_STOP.has(word.toUpperCase()));
    const keyWords = normalizeAlias(prop.key.replace(/_/g, " ")).split(/\s+/).filter((word) => word.length > 0 && !PROP_STOP.has(word.toUpperCase()));
    const words = [...new Set([...labelWords, ...keyWords])];
    const head = keyWords.at(-1) ?? labelWords.at(-1) ?? "";
    const present = words.filter((word) => !GENERIC_NAME_WORDS.has(word) && hasWord(propText, word));
    const unambiguous = present.filter((word) => word.length >= 4 && propWordOwners.get(word) === 1);
    // Explicit canonical binding wins. Otherwise: a contiguous label/key phrase, a distinctive
    // head noun plus one more distinctive word, or a one-word prop's distinctive head. A common
    // material/colour alone never selects a prop.
    const named = propIds.has(prop.id) || propIds.has(prop.key)
      || aliasMatches(propText, prop.label) || aliasMatches(propText, prop.key.replace(/_/g, " "))
      || (head && hasWord(propText, head) && (words.length === 1 || present.length >= 2))
      || unambiguous.length > 0;
    if (!named) continue;
    if (assets.length >= 9) {
      // A story-critical prop is mandatory; an optional contextual prop may be reported omitted.
      if (prop.critical) missing.push(`reference capacity: required prop ${prop.label} does not fit the nine Picture slots`);
      else omitted.push(prop.label);
      continue;
    }
    const assetId = prop.source?.assetIds?.[0];
    if (!assetId || !snapshot.assets[assetId]) { missing.push(`prop reference: ${prop.label}`); continue; }
    add(assetId, { label: prop.label, kind: "prop", key: prop.key, blockId: prop.id });
  }
  if (assets.length > 9) {
    // Characters and the setting are mandatory; a scene that cannot fit them is not renderable.
    missing.push(`reference capacity: ${assets.length} mandatory references exceed the nine Picture slots`);
  }
  return { assets, byBlock, ...(settingIndex >= 0 ? { settingIndex } : {}), missing, pictures, omitted };
}

/** The per-window identity selection implied by the actual reference manifest. The compiler and
 *  the window builder must declare the same on-screen identities, so a reference that execution
 *  attaches (for example a plant bound through the planter it stands in) is never invisible to
 *  the prompt composer just because the writer's `characters` array omitted it. */
export function referenceSelection(refs: SceneReferences | undefined, fallback: { characters: string[]; setting?: string }) {
  const pictures = refs?.pictures ?? [];
  if (!pictures.length)
    return { characters: [...fallback.characters], ...(fallback.setting ? { setting: fallback.setting } : {}), style: "STUDIO_STYLE" as const };
  const characters = [...new Set(pictures.filter((picture) => picture.kind === "character" && picture.key).map((picture) => String(picture.key)))];
  const setting = pictures.find((picture) => picture.kind === "setting" && picture.key)?.key;
  return { characters, ...(setting ? { setting } : {}), style: "STUDIO_STYLE" as const };
}

/** The Picture slots for one shot: its cast, the scene setting and the explicit reference assets. */
export function shotReferenceSlots(scene: SceneReferences, shot: StudioScenePlan["shots"][number], explicitCount = 0): number[] {
  const slots = new Set<number>();
  for (let i = 0; i < explicitCount && i < scene.assets.length; i += 1) slots.add(i);
  for (const member of shot.cast ?? []) {
    const index = scene.byBlock.get(member.id);
    if (index !== undefined) slots.add(index);
  }
  if (scene.settingIndex !== undefined) slots.add(scene.settingIndex);
  return [...slots].sort((a, b) => a - b);
}

/** Preflight the actual conditioning contract before an expensive GPU submission. The manifest,
 *  each window's ordered images array and the prompt's <Picture N> citations must agree. */
export type NativeExecutionContract = {
  version?: number;
  promptHash?: string;
  rawPromptHash?: string;
  manifest?: Array<{ picture: number; assetId: string; hash?: string; label?: string; kind?: string; key?: string }>;
  validation?: { ok?: boolean; issues?: Array<{ code: string; message: string }> };
  mode?: string;
};

export function verifyReferenceExecution(
  manifest: Array<{ picture: number; assetId: string; label?: string; hash?: string; kind?: string; key?: string }>,
  window: { images?: Array<number | string>; prompt?: string; first_frame?: number | null; last_frame?: number | null },
  fileSlots?: string[],
  options: { nativeContract?: NativeExecutionContract; allowStandalonePictures?: boolean } = {},
): string[] {
  const errors: string[] = [];
  if (!manifest.length) return errors;
  const pictures = new Set(manifest.map((row) => row.picture));
  if (pictures.size !== manifest.length) errors.push("the reference manifest has duplicate Picture numbers");
  const images = Array.isArray(window.images) ? window.images : [];
  if (!images.length) errors.push("the window supplies no reference image even though the manifest is not empty");
  for (const raw of images) {
    const index = Number(raw);
    if (!Number.isInteger(index) || index < 0 || index >= manifest.length)
      errors.push(`window image index ${String(raw)} is outside the ${manifest.length}-picture manifest`);
  }
  const submitted = new Set(images.map((raw) => Number(raw)));
  if (options.nativeContract) {
    const contract = options.nativeContract;
    if (contract.validation?.ok !== true)
      errors.push("the compiled native prompt contract is not validated");
    if (contract.promptHash && contract.promptHash !== createHash("sha256").update(String(window.prompt ?? "")).digest("hex"))
      errors.push("the submitted effective prompt does not match the compiled prompt hash");
    if (contract.manifest) {
      const changed = contract.manifest.length !== manifest.length || contract.manifest.some((row, index) => {
        const actual = manifest[index];
        return !actual || row.picture !== actual.picture || row.assetId !== actual.assetId
          || (row.hash ?? null) !== (actual.hash ?? null);
      });
      if (changed) errors.push("the ordered reference manifest or an image hash changed after compilation");
    }
    const analysis = analyzeNativePrompt(String(window.prompt ?? ""), manifest, {
      allowStandalonePictures: options.allowStandalonePictures === true,
      window, ...(fileSlots ? { fileSlots } : {}),
    });
    for (const issue of analysis.issues) errors.push(`${issue.code}: ${issue.message}`);
    return [...new Set(errors)];
  }
  // Legacy prompts predate the native contract. They keep the historical tolerant delimiter
  // preflight, but they are not marked as native-contract validated.
  const cited = new Set([...String(window.prompt ?? "").matchAll(/<\s*Picture\s+(\d+)\s*(?:>|\)|\]|\})/gi)].map((match) => Number(match[1])));
  for (const picture of cited) if (!pictures.has(picture))
    errors.push(`the prompt cites <Picture ${picture}> but the manifest has no such Picture`);
  for (const picture of pictures) if (!submitted.has(picture - 1))
    errors.push(`the manifest carries <Picture ${picture}> but the window supplies no image${picture} slot`);
  for (const picture of pictures) if (!cited.has(picture))
    errors.push(`the manifest carries <Picture ${picture}> but the prompt never associates it with a subject`);
  if (fileSlots) {
    for (const raw of images) {
      const index = Number(raw);
      if (!fileSlots.includes(`image${index + 1}`))
        errors.push(`window image index ${String(raw)} has no submitted image${index + 1} file`);
    }
  }
  return [...new Set(errors)];
}
