// Visual-first canonical identity establishment.
//
// Before the first accepted image a new original identity is only a design proposal. The first
// structurally valid reference establishes it; afterwards the accepted pixels are the visual
// authority, the original proposal is kept on `source.designIntent` for audit, and every later
// reference or native prompt uses the accepted appearance. Existing franchise, user-supplied and
// derivative identities keep the strict lifecycle.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Asset, LockedBlock, LockedBlockSource, ProductionSnapshot } from "./production-types.ts";
import type { ReferenceJob } from "./studio-reference-plan.ts";

export type ReferenceVerdict = {
  accept: boolean;
  reasons: string[];
  observedAppearance?: string;
};

export function isEstablishingJob(job: ReferenceJob): boolean {
  return job.mode === "t2i" && (job.authority === "original-unestablished" || job.authority === "user-constrained");
}

/** Previously rejected candidates for the same canonical identity, newest first. A candidate is
 *  only considered when its file and source hash are intact; a rejected file may be inspected
 *  again under the current contract, but it is never silently accepted. */
export function rejectedReferenceCandidates(snapshot: ProductionSnapshot, job: ReferenceJob,
  options: { limit?: number; verifyFile?: boolean } = {}): Asset[] {
  const canonicalId = job.canonicalBlockId ?? job.blockId;
  const verifyFile = options.verifyFile !== false;
  return Object.values(snapshot.assets ?? {})
    .filter((asset) => asset.kind === "image" && asset.lineage?.canonicalBlockId === canonicalId
      && asset.lineage?.qa?.status === "rejected" && asset.path)
    .filter((asset) => {
      if (!verifyFile) return true;
      if (!existsSync(asset.path)) return false;
      if (!asset.hash) return true;
      return createHash("sha256").update(readFileSync(asset.path)).digest("hex") === asset.hash;
    })
    .sort((a, b) => String(b.lineage?.derivedAt ?? "").localeCompare(String(a.lineage?.derivedAt ?? "")))
    .slice(0, Math.max(1, options.limit ?? 4));
}

/** The audited transition from rejected to adopted. The historical verdict is preserved. */
export function reinspectedQa(asset: Asset, verdict: ReferenceVerdict, checkedAt: string): NonNullable<Asset["lineage"]>["qa"] {
  const previous = asset.lineage?.qa;
  const observed = verdict.observedAppearance?.trim();
  return {
    status: "accepted", reasons: verdict.reasons, checkedAt,
    ...(observed ? { observedAppearance: observed } : {}),
    reinspectedAt: checkedAt,
    previous: {
      status: previous?.status ?? "unverified",
      ...(previous?.reasons ? { reasons: previous.reasons } : {}),
      ...(previous?.checkedAt ? { checkedAt: previous.checkedAt } : {}),
    },
  };
}

/** Persist an accepted reference as the canonical visual identity without rewriting the authored
 *  text. The initial proposal remains available on designIntent; observedAppearance wins. */
export function acceptedReferenceSource(block: LockedBlock, input: {
  asset: Asset; observedAppearance?: string; prompt: string; appId: string; establishing: boolean;
  parentAssets?: Array<{ id: string; hash?: string }>; at?: string;
}): LockedBlockSource {
  const at = input.at ?? new Date().toISOString();
  const observed = input.observedAppearance?.trim();
  return {
    ...block.source,
    method: "text",
    assetIds: [input.asset.id],
    ...(input.asset.hash ? { assetHashes: { [input.asset.id]: input.asset.hash } } : {}),
    model: input.appId,
    promptVersion: createHash("sha256").update(input.prompt).digest("hex").slice(0, 16),
    ...(input.establishing ? { authority: "original-established" as const,
      establishedAt: block.source?.establishedAt ?? at } : {}),
    ...(block.source?.designIntent ? {} : { designIntent: block.text }),
    ...(observed ? { observedAppearance: observed } : {}),
    ...((input.parentAssets ?? []).length ? {
      parentAssetIds: (input.parentAssets ?? []).map((parent) => parent.id),
      parentHashes: Object.fromEntries((input.parentAssets ?? []).map((parent) => [parent.id, parent.hash ?? ""])),
      derivation: "i2i",
    } : {}),
  };
}
