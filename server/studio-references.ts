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
 *  already owns an environment plate is preferred when two labels tie: the reference image is
 *  the authority, and a text-only twin of the same room must not shadow it. */
export function sceneSettingBlock(snapshot: ProductionSnapshot, scene: StudioScenePlan) {
  const target = new Set(words(scene.location));
  if (!target.size) return undefined;
  let best: { block: NonNullable<ProductionSnapshot["lockedBlocks"]>[string]; score: number; plate: number } | undefined;
  for (const block of Object.values(snapshot.lockedBlocks ?? {})) {
    if (block.kind !== "SETTING") continue;
    const score = words(`${block.label} ${block.key}`).filter((word) => target.has(word)).length;
    if (score < 2) continue;
    const plate = (block.source?.assetIds?.length ?? 0) > 0 ? 1 : 0;
    if (!best || score > best.score || (score === best.score && plate > best.plate)) best = { block, score, plate };
  }
  return best?.block;
}

export type SceneReferences = {
  /** Ordered asset IDs; the H3 Picture slots are image1..imageN in this order. */
  assets: string[];
  byBlock: Map<string, number>;
  settingIndex?: number;
  /** Blocks/objects the production cannot reference yet: the harness must create them. */
  missing: string[];
};

/**
 * Build the scene's reference set from approved images plus the caller's explicit assets.
 * The per-shot slots are selected from `byBlock`, so a two-shot only sees its two characters
 * and the setting, while a scanner insert only sees the prop.
 */
export function sceneReferences(snapshot: ProductionSnapshot, identity: StudioIdentityState, scene: StudioScenePlan, explicit: string[] = []): SceneReferences {
  const cast = castReferenceAssets(snapshot, identity);
  const assets: string[] = [];
  const byBlock = new Map<string, number>();
  const add = (assetId: string | undefined) => {
    if (!assetId || !snapshot.assets[assetId]) return -1;
    const existing = assets.indexOf(assetId);
    if (existing >= 0) return existing;
    assets.push(assetId);
    return assets.length - 1;
  };
  for (const assetId of explicit) add(assetId);
  for (const shot of scene.shots) {
    for (const member of shot.cast ?? []) {
      const ref = cast.get(member.id);
      if (!ref) continue;
      const index = add(ref.assetId);
      if (index >= 0) byBlock.set(member.id, index);
    }
  }
  const setting = sceneSettingBlock(snapshot, scene);
  const settingIndex = setting?.source?.assetIds?.[0] ? add(setting.source.assetIds[0]) : -1;
  const missing: string[] = [];
  if (!setting) missing.push(`SETTING: ${scene.location || "the scene place"}`);
  else if (settingIndex < 0) missing.push(`environment plate: ${setting.label}`);
  return { assets, byBlock, ...(settingIndex >= 0 ? { settingIndex } : {}), missing };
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
