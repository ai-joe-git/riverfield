import type { Asset, ProductionSnapshot } from "./production-types.ts";
import { referenceEligibility, type ReferenceJob } from "./studio-reference-plan.ts";

export type ReferenceAuditRow = { blockId: string; assetId?: string; accepted: boolean };

/** Resolve a job's parents at execution time. A planning-time "missing-parent" is not thrown:
 *  the master may have been accepted earlier in this same bootstrap. Only structural errors are
 *  permanent. The canonical root asset is resolved separately for multi-level chains. */
export function resolveReferenceParents(input: {
  job: ReferenceJob;
  snapshot: ProductionSnapshot;
  audit?: ReferenceAuditRow[];
  eligibility?: (snapshot: ProductionSnapshot, block: any) => { accepted: boolean; asset?: Asset; reason?: string };
}): { parents: Asset[]; error?: string; structural?: boolean; canonicalAssetId?: string } {
  const { job, snapshot } = input;
  if (job.blockedCode === "structural") return { parents: [], error: job.blockedReason ?? "structural reference dependency error", structural: true };
  if (job.mode !== "i2i") return { parents: [] };
  const eligible = input.eligibility ?? ((snap: ProductionSnapshot, block: any) => referenceEligibility(snap, block));
  const audit = input.audit ?? [];
  const parents: Asset[] = [];
  for (const parentId of job.parentBlockIds ?? []) {
    const block = snapshot.lockedBlocks[parentId] ?? Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.key === parentId);
    const current = eligible(snapshot, block);
    const audited = audit.filter((row) => row.blockId === block?.id && row.accepted && row.assetId).at(-1)?.assetId;
    const asset = current.asset ?? (audited ? snapshot.assets[audited] : undefined);
    if (!asset?.path) {
      return { parents, error: job.blockedReason ?? `REFERENCE_PARENT_MISSING: ${job.label} needs an eligible canonical parent before it can be derived.` };
    }
    parents.push(asset);
  }
  const root = job.canonicalBlockId
    ? snapshot.lockedBlocks[job.canonicalBlockId] ?? Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.key === job.canonicalKey)
    : undefined;
  const canonicalAssetId = root ? eligible(snapshot, root).asset?.id : parents[0]?.id;
  return { parents, ...(canonicalAssetId ? { canonicalAssetId } : {}) };
}

/** Bounded repair order: p-H3 Image Edit first, then MiniMax H3 Image Edit as a last resort.
 *  Every attempt uses the original eligible parent, never the rejected derivative. */
export function referenceAttemptPlan(primary: string, alternate?: string, primaryAttempts = 2): string[] {
  const attempts = Array.from({ length: Math.max(1, primaryAttempts) }, () => primary);
  if (alternate && alternate !== primary) attempts.push(alternate);
  return attempts;
}
