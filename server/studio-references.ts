// Reference inventory for the Studio's Ref2VA shots.
//
// A reference is the visual authority of a subject (MiniMax H3 guide, Rule 49). The production
// already carries approved character sheets and library images; a scene must reuse them instead
// of asking a text prompt to reinvent a known character. Missing environments and props are
// reported so the harness can create them, never silently rendered as T2V.
import type { ProductionSnapshot } from "./production-types.ts";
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
      score: words(`${block.label} ${block.key} ${(block.zones ?? []).join(" ")}`).filter((word) => target.has(word)).length,
      plate: (block.source?.assetIds?.length ?? 0) > 0,
    }))
    .filter((row) => row.score >= 2);
  if (!scored.length) return undefined;
  const needed = Math.max(2, Math.ceil(target.size * 0.5));
  const plates = scored.filter((row) => row.plate && row.score >= needed)
    .sort((a, b) => b.score - a.score);
  if (plates.length) return plates[0].block;
  return scored.sort((a, b) => b.score - a.score || Number(b.plate) - Number(a.plate))[0].block;
}

/** The SETTING block that names this scene's place. */
export function sceneSettingBlock(snapshot: ProductionSnapshot, scene: StudioScenePlan) {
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

/** Build the scene's ordered reference set: explicit assets, canonical characters, the setting,
 *  then the props this scene actually uses. Every required character must resolve or the scene is
 *  blocked before the GPU; optional props past the nine native slots are reported, never silently
 *  dropped. */
export function sceneReferences(snapshot: ProductionSnapshot, identity: StudioIdentityState, scene: StudioScenePlan, explicit: string[] = []): SceneReferences {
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
  // adds relevant identities instead of injecting the whole production into every shot.
  const sceneText = [scene.title, scene.synopsis, scene.action, ...(scene.shots ?? []).map((shot) => shot.description)]
    .join(" ").toLowerCase();
  for (const row of identity.cast) {
    if (seenCharacters.has(keyOf(row.key))) continue;
    const block = row.blockId ? snapshot.lockedBlocks[row.blockId] : undefined;
    const tokens = [row.key, row.name, block?.label, ...(block?.aliases ?? [])]
      .flatMap((value) => String(value ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2));
    if (!tokens.some((token) => sceneText.includes(token))) continue;
    seenCharacters.add(keyOf(row.key));
    addCast(row.key);
  }
  const setting = sceneSettingBlock(snapshot, scene);
  const settingIndex = setting?.source?.assetIds?.[0]
    ? add(setting.source.assetIds[0], { label: setting.label, kind: "setting", key: setting.key, blockId: setting.id }) : -1;
  if (!setting) missing.push(`SETTING: ${scene.location || "the scene place"}`);
  else if (settingIndex < 0) missing.push(`environment plate: ${setting.label}`);
  // Props the scene names or describes. An explicit scene.propIds list wins; otherwise the
  // prop's own key words must appear in the scene's visible text.
  const propText = [scene.title, scene.synopsis, scene.action, ...(scene.shots ?? []).map((shot) => shot.description)].join(" ").toLowerCase();
  const propIds = new Set((scene as { propIds?: string[] }).propIds ?? []);
  const propBlocks = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "PROP");
  for (const prop of propBlocks) {
    const words = [prop.label, prop.key.replace(/_/g, " ")].join(" ").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter((word) => word.length > 3 && !PROP_STOP.has(word));
    const named = propIds.has(prop.id) || (words.length > 0 && words.some((word) => propText.includes(word.toLowerCase())));
    if (!named) continue;
    if (assets.length >= 9) { omitted.push(prop.label); continue; }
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
