// Automatic canonical identity initialization for an existing production.
//
// A production can have years of assets and no Locked Block registry. A consistent T2V request
// must not silently proceed with zero identity protection: before the render, Riverfield resolves
// the assets the scene and prompts actually name, reuses an existing (cached) block when its
// source hash matches, and otherwise transcribes the real images through the native observer.
//
// This module is pure orchestration: the caller supplies the analyzer and the store writer, so
// the same path is testable without a GPU and reusable by the Director, production runs and MCP.
import type { Asset, LockedBlock, ProductionSnapshot } from "./production-types.ts";
import { activeBlocks, missingIdentities, slug, type LockedSelection } from "./locked-blocks.ts";
import { analysisAssetKind, type AnalysableKind } from "./locked-block-analysis.ts";

export type LockedBlocksPolicy = "auto" | "require_approved" | "off";
export const LOCKED_BLOCKS_POLICIES: LockedBlocksPolicy[] = ["auto", "require_approved", "off"];

export type LockedBlockAnalysis = { text: string; assetHash: string | null; model: string };
export type LockedBlockRecorder = (input: {
  asset: Asset; kind: AnalysableKind; text: string; assetHash: string | null; model: string;
}) => LockedBlock | undefined;

export type EnsureLockedBlocksInput = {
  snapshot: ProductionSnapshot;
  prompts: string[];
  sceneId?: string;
  policy?: LockedBlocksPolicy;
  /** Safety bound: an automatic run must not analyse an unbounded asset catalogue. */
  maxAssets?: number;
  analyze: (asset: Asset, kind: AnalysableKind, progress: { index: number; total: number }) => Promise<LockedBlockAnalysis>;
  record: LockedBlockRecorder;
  /** A block is fresh when its source hash still matches; default checks status and source ids. */
  isFresh?: (block: LockedBlock, asset: Asset) => boolean;
  onProgress?: (done: number, total: number) => void;
};

export type EnsureLockedBlocksResult = {
  policy: LockedBlocksPolicy;
  targets: string[];
  analyzed: string[];
  cached: string[];
  created: string[];
  warnings: string[];
  incomplete: boolean;
};

const tokens = (value: string) => slug(value).split("-").filter(Boolean);

/** Subject ids in a scene ("lobby-reception") and asset labels ("Suite_404_Lobby_Reception") match by token. */
export function subjectMatchesAsset(subject: string, asset: Asset): boolean {
  const wanted = tokens(subject);
  if (!wanted.length) return false;
  const haystack = new Set([...tokens(asset.label), ...tokens(asset.id), ...(asset.tags ?? []).flatMap(tokens)]);
  return wanted.every((token) => haystack.has(token));
}

/** The label's own subject is the first token: "Daichi_Character_Sheet" owns "daichi". */
export function subjectPrimaryMatch(subject: string, asset: Asset): boolean {
  const wanted = tokens(subject);
  if (!wanted.length) return false;
  const first = tokens(asset.label)[0];
  if (first && first === wanted[0]) return true;
  const id = tokens(asset.id);
  return wanted.length <= id.length && id.slice(-wanted.length).join("-") === wanted.join("-");
}

export function lockedBlockTargets(snapshot: ProductionSnapshot, prompts: string[], sceneId?: string): Asset[] {
  const scene = sceneId ? snapshot.scenes.find((item) => item.id === sceneId) : undefined;
  const subjects = scene ? [...(scene.characterIds ?? []), ...(scene.locationIds ?? [])] : [];
  const blocks = activeBlocks(snapshot);
  const generic = new Set(["suite", "asset", "character", "location", "master", "model", "sheet", "reference", "concept"]);
  const named = missingIdentities({ global_prompt: prompts.join("\n") }, snapshot, blocks)
    .filter((item) => !generic.has(String(item.label).split(/[^a-z0-9]+/i)[0]?.toLowerCase() ?? ""));
  const namedIds = new Set(named.map((item) => item.assetId));
  const candidates = Object.values(snapshot.assets ?? {}).filter((asset) => {
    const category = String(asset.category ?? "").toLowerCase();
    return /^(characters|environments|props|style)/.test(category) && Boolean(analysisAssetKind(asset));
  });
  const selected = new Set<string>();
  for (const subject of subjects) {
    const matches = candidates.filter((asset) => subjectMatchesAsset(subject, asset));
    const primary = matches.filter((asset) => subjectPrimaryMatch(subject, asset));
    for (const asset of primary.length ? primary : matches) selected.add(asset.id);
  }
  // Prompt matching fills in extra props or an unscoped production, but a scene subject with a
  // primary sheet never pulls in a different character whose label happens to share a token.
  for (const asset of candidates) if (namedIds.has(asset.id)) selected.add(asset.id);
  const targets = candidates.filter((asset) => selected.has(asset.id));
  // Stable order: characters, environments, props, then label. The order is the analysis order.
  const rank = (asset: Asset) => /^char/.test(String(asset.category)) ? 0 : /^(env|loc)/.test(String(asset.category)) ? 1 : /^prop/.test(String(asset.category)) ? 2 : 3;
  return targets.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

function existingBlock(snapshot: ProductionSnapshot, asset: Asset, kind: AnalysableKind): LockedBlock | undefined {
  return Object.values(snapshot.lockedBlocks ?? {})
    .filter((block) => block.status !== "archived" && block.kind === kind && !block.variantOf && block.source.assetIds.includes(asset.id))
    .sort((a, b) => b.version - a.version)[0];
}

/** Analyze only what is missing; never rewrite an existing canonical description automatically. */
export async function ensureLockedBlocks(input: EnsureLockedBlocksInput): Promise<EnsureLockedBlocksResult> {
  const policy = input.policy ?? "auto";
  const result: EnsureLockedBlocksResult = { policy, targets: [], analyzed: [], cached: [], created: [], warnings: [], incomplete: false };
  if (policy === "off") return result;
  const maxAssets = Math.max(1, Math.min(64, input.maxAssets ?? 24));
  const targets = lockedBlockTargets(input.snapshot, input.prompts, input.sceneId);
  result.targets = targets.map((asset) => asset.id);
  if (!targets.length) {
    result.warnings.push("No canonical character, environment or prop asset was resolved for this request; there is no identity text to initialize.");
    return result;
  }
  if (targets.length > maxAssets) {
    result.incomplete = true;
    throw new Error(`LOCKED_BLOCKS_TOO_MANY: ${targets.length} assets would need identity analysis, above the automatic limit of ${maxAssets}. Run locked_blocks analyze in batches, or narrow the scene, then retry.`);
  }
  const fresh = input.isFresh ?? ((block: LockedBlock, asset: Asset) => block.source.assetIds.includes(asset.id) && block.status !== "stale");
  let done = 0;
  for (const asset of targets) {
    const kind = analysisAssetKind(asset);
    if (!kind) continue;
    const existing = existingBlock(input.snapshot, asset, kind);
    if (existing && fresh(existing, asset)) {
      result.cached.push(asset.id);
      done += 1;
      input.onProgress?.(done, targets.length);
      continue;
    }
    let analysis: LockedBlockAnalysis;
    try {
      analysis = await input.analyze(asset, kind, { index: done + 1, total: targets.length });
    } catch (error) {
      throw new Error(`LOCKED_BLOCK_INIT_FAILED: ${asset.label}: ${(error as Error).message}`, { cause: error });
    }
    const block = input.record({ asset, kind, text: analysis.text, assetHash: analysis.assetHash, model: analysis.model });
    result.analyzed.push(asset.id);
    if (block) { result.created.push(block.id); result.warnings.push(`Locked block ${block.key} was created as a draft from ${asset.label}; approve it before a strict run.`); }
    done += 1;
    input.onProgress?.(done, targets.length);
  }
  return result;
}

/** True when a pure-T2V request names a production identity that has no usable block yet. */
export function needsLockedBlockInitialization(input: {
  snapshot: ProductionSnapshot;
  prompts: string[];
  sceneId?: string;
  policy?: LockedBlocksPolicy;
  isFresh?: (block: LockedBlock, asset: Asset) => boolean;
}): boolean {
  if ((input.policy ?? "auto") === "off") return false;
  if (!Object.values(input.snapshot.assets ?? {}).some((asset) => Boolean(analysisAssetKind(asset)))) return false;
  const targets = lockedBlockTargets(input.snapshot, input.prompts, input.sceneId);
  if (!targets.length) return false;
  const blocks = activeBlocks(input.snapshot);
  return targets.some((asset) => {
    const kind = analysisAssetKind(asset);
    if (!kind) return false;
    const existing = existingBlock(input.snapshot, asset, kind);
    if (!existing) return true;
    if (existing.status === "stale") return true;
    return input.isFresh ? !input.isFresh(existing, asset) : false;
  });
}

/** The selection a production scene implies, for callers that do not hand-write identities. */
export function sceneSelection(snapshot: ProductionSnapshot, sceneId?: string): LockedSelection | undefined {
  const scene = sceneId ? snapshot.scenes.find((item) => item.id === sceneId) : undefined;
  if (!scene) return undefined;
  const blocks = activeBlocks(snapshot);
  const asAsset = (block: LockedBlock): Asset => ({
    id: block.source.assetIds[0] ?? block.id, label: block.label, category: block.kind,
    tags: block.aliases, productionId: block.productionId, kind: "image", path: "", createdAt: "", createdBy: "",
  } as Asset);
  const inScene = (block: LockedBlock, subjects: string[]) => subjects.some((subject) => {
    const asset = asAsset(block);
    const matches = subjectMatchesAsset(subject, asset);
    return matches && (subjectPrimaryMatch(subject, asset) || !blocks.some((other) => other.kind === block.kind && subjectPrimaryMatch(subject, asAsset(other))));
  });
  const characters = blocks.filter((block) => block.kind === "CHARACTER" && inScene(block, scene.characterIds ?? [])).map((block) => block.id);
  const settings = blocks.filter((block) => block.kind === "SETTING" && inScene(block, scene.locationIds ?? [])).map((block) => block.id);
  return {
    ...(characters.length ? { characters } : {}),
    ...(settings.length ? { setting: settings[0] } : {}),
  };
}
