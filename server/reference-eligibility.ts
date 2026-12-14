// One authoritative eligibility rule for reusing a canonical reference image. It lives in its own
// module so the reference planner, the dependency resolver and the compiler preflight share the
// exact same definition without a circular import.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Asset, LockedBlock, ProductionSnapshot } from "./production-types.ts";

export type ReferenceEligibility = { accepted: boolean; asset?: Asset; reason?: string };

/** The block and asset must exist, be non-stale, carry matching source hashes, pass applicable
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
