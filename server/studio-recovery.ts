// Targeted native recovery: reference replacement/adoption, dependency-aware prompt
// invalidation and a read-only recovery plan. This module never renders and never rewrites the
// creative plan. It uses the existing production store, locked-block versions and asset lineage.
import { existsSync } from "node:fs";
import type { Asset, LockedBlock, ProductionRun, ProductionSnapshot } from "./production-types.ts";
import type { ProductionStore } from "./production-store.ts";
import { auditNativeProductionReadiness, type ReadinessIssue, type ReadinessReport } from "./studio-readiness.ts";
import { referencePlaceHead } from "./native-prompt-contract.ts";
import type { StudioState } from "./studio-types.ts";

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const now = () => new Date().toISOString();
const unique = <T>(values: T[]) => [...new Set(values)];
const tokens = (value: string) => clean(value).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);

export type ReferenceRepairProposal = {
  blockId: string;
  blockKey: string;
  blockLabel: string;
  kind: LockedBlock["kind"];
  currentAssetIds: string[];
  currentHash?: string;
  candidateAssetId?: string;
  candidateLabel?: string;
  candidateHash?: string;
  candidatePath?: string;
  action: "adopt" | "generate" | "none";
  compatible: boolean;
  compatibilityReason: string;
  canonicalText?: string;
  canonicalTextReason?: string;
  requiresQa: boolean;
  dependentSceneIds: string[];
  acceptedSceneIds: string[];
  promptIssues: Record<string, ReadinessIssue[]>;
};

export type RecoveryPlan = {
  ok: boolean;
  dryRun: true;
  generatedAt: string;
  studioId: string;
  productionId: string;
  runId: string;
  referenceRepairs: ReferenceRepairProposal[];
  recompileSceneIds: string[];
  independentPromptSceneIds: string[];
  preserveSceneIds: string[];
  validateSceneIds: string[];
  actions: Array<{
    order: number;
    type: "replace_reference" | "recompile_prompts" | "validate" | "preserve" | "resume";
    description: string;
    blockId?: string;
    assetId?: string;
    sceneIds?: string[];
  }>;
  readyToResume: boolean;
  actionable: boolean;
  currentReadinessOk: boolean;
  summary: { repairs: number; recompiles: number; preserved: number; failedReadiness: number };
};

function manifestForScene(run: ProductionRun, studio: StudioState | undefined, index: number): Array<{ picture: number; assetId: string; hash?: string; blockId?: string; key?: string; label?: string; kind?: string }> {
  const runScene = run.scenePlan[index];
  const contract = runScene?.renderConfig?.native_prompt_contract as { manifest?: Array<any> } | undefined;
  const manifest = contract?.manifest ?? runScene?.renderConfig?.reference_manifest
    ?? studio?.scenes[index]?.promptValidation?.manifest ?? [];
  return Array.isArray(manifest) ? manifest.map((row) => ({ ...row, picture: Number(row.picture) })) : [];
}

function blockForManifestRow(snapshot: ProductionSnapshot, row: { blockId?: string; key?: string; assetId?: string }): LockedBlock | undefined {
  if (row.blockId && snapshot.lockedBlocks[row.blockId]) return snapshot.lockedBlocks[row.blockId];
  const key = clean(row.key).toUpperCase();
  return Object.values(snapshot.lockedBlocks).find((block) => block.key.toUpperCase() === key && block.status !== "archived");
}

function dependencyFor(snapshot: ProductionSnapshot, run: ProductionRun, studio: StudioState | undefined, block: LockedBlock) {
  const oldAssetIds = new Set(block.source.assetIds ?? []);
  const dependent: number[] = [];
  const accepted: number[] = [];
  const manifests = new Map<number, ReturnType<typeof manifestForScene>>();
  for (let index = 0; index < run.scenePlan.length; index += 1) {
    const manifest = manifestForScene(run, studio, index);
    manifests.set(index, manifest);
    const uses = manifest.some((row) => (row.blockId && row.blockId === block.id)
      || (row.key && row.key.toUpperCase() === block.key.toUpperCase())
      || (row.assetId && oldAssetIds.has(row.assetId)));
    if (!uses) continue;
    const runScene = run.scenePlan[index];
    if (runScene.status === "approved" || runScene.status === "skipped") accepted.push(index);
    else dependent.push(index);
  }
  return { dependent, accepted, manifests };
}

function candidateScore(block: LockedBlock, asset: Asset, snapshot: ProductionSnapshot) {
  const blockHead = referencePlaceHead({ picture: 0, assetId: block.id, label: block.label, kind: "setting", key: block.key });
  const assetHead = referencePlaceHead({ picture: 0, assetId: asset.id, label: asset.label, kind: "setting", key: asset.label });
  if (!blockHead || assetHead !== blockHead) return -1;
  const blockTokens = new Set(tokens(`${block.label} ${block.key}`).filter((word) => word.length >= 4));
  const assetTokens = tokens(`${asset.label} ${asset.category}`);
  let score = 1 + assetTokens.filter((word) => blockTokens.has(word)).length;
  if (/environment/i.test(asset.category)) score += 2;
  if (asset.lineage?.qa?.status === "accepted") score += 2;
  if (!asset.lineage) score += 1;
  if (/\b(?:abandoned|ruined|burned|destroyed|nightmare|apocalypse)\b/i.test(asset.label)) score -= 5;
  // A candidate already active on another canonical block is still eligible, but a second live
  // block using the same bytes should be explicit in the plan.
  const usedBy = Object.values(snapshot.lockedBlocks).filter((row) => row.source?.assetIds?.includes(asset.id) && row.id !== block.id);
  if (usedBy.length) score -= 1;
  return score;
}

export function adoptionCandidates(snapshot: ProductionSnapshot, block: LockedBlock): Asset[] {
  if (block.kind !== "SETTING") return [];
  const active = new Set(block.source.assetIds ?? []);
  return Object.values(snapshot.assets)
    .filter((asset) => asset.kind === "image" && asset.path && existsSync(asset.path) && !active.has(asset.id))
    .filter((asset) => /environment/i.test(asset.category) || /playground|hallway|room|street|school|park|house|apartment|store|office|kitchen/i.test(asset.label))
    .map((asset) => ({ asset, score: candidateScore(block, asset, snapshot) }))
    .filter((row) => row.score >= 2)
    .sort((a, b) => b.score - a.score || a.asset.label.localeCompare(b.asset.label))
    .map((row) => row.asset);
}

function promptIssuesFor(readiness: ReadinessReport, sceneId: string): ReadinessIssue[] {
  return readiness.clips.find((clip) => clip.sceneId === sceneId)?.prompt?.issues ?? [];
}

export function referenceRepairProposal(snapshot: ProductionSnapshot, run: ProductionRun,
  block: LockedBlock, readiness: ReadinessReport, explicitAssetId?: string): ReferenceRepairProposal {
  const studio = run.studio;
  const dependencies = dependencyFor(snapshot, run, studio, block);
  const candidates = explicitAssetId
    ? [snapshot.assets[explicitAssetId]].filter((asset): asset is Asset => Boolean(asset))
    : adoptionCandidates(snapshot, block);
  const candidate = candidates[0];
  const currentAsset = (block.source.assetIds ?? []).map((id) => snapshot.assets[id]).find(Boolean);
  const candidateCompatible = Boolean(candidate && candidate.kind === "image" && candidate.path && existsSync(candidate.path)
    && referencePlaceHead({ picture: 0, assetId: candidate.id, label: candidate.label, kind: "setting", key: candidate.label })
      === referencePlaceHead({ picture: 0, assetId: block.id, label: block.label, kind: "setting", key: block.key }));
  const planIdentity = run.studio?.creativePlan?.identities?.find((identity) =>
    (block.kind === "SETTING" ? identity.kind === "setting" : block.kind === "CHARACTER" ? identity.kind === "character" : identity.kind === "prop")
    && identity.key.toUpperCase() === block.key.toUpperCase());
  const canonicalText = block.kind === "SETTING" && clean(planIdentity?.description) && clean(planIdentity?.description) !== clean(block.text)
    ? clean(planIdentity?.description) : undefined;
  const promptIssues: Record<string, ReadinessIssue[]> = {};
  for (const index of dependencies.dependent)
    promptIssues[run.scenePlan[index].sceneId] = promptIssuesFor(readiness, run.scenePlan[index].sceneId);
  return {
    blockId: block.id, blockKey: block.key, blockLabel: block.label, kind: block.kind,
    currentAssetIds: block.source.assetIds ?? [], ...(currentAsset?.hash ? { currentHash: currentAsset.hash } : {}),
    ...(candidate ? { candidateAssetId: candidate.id, candidateLabel: candidate.label, candidateHash: candidate.hash,
      candidatePath: candidate.path } : {}),
    action: candidate && candidateCompatible ? "adopt" : "generate",
    compatible: candidateCompatible,
    compatibilityReason: candidate
      ? candidateCompatible
        ? `"${candidate.label}" shares the canonical physical-place head with "${block.label}". Adoption still requires the native reference QA to confirm the essential winter playground identity.`
        : `"${candidate.label}" does not share the canonical physical-place head with "${block.label}".`
      : "No existing environment asset shares the canonical physical-place head; a targeted generation is required.",
    requiresQa: true,
    ...(canonicalText ? { canonicalText,
      canonicalTextReason: "The persisted native creative-plan identity description replaces a stale reusable setting text in the same activation." } : {}),
    dependentSceneIds: dependencies.dependent.map((index) => run.scenePlan[index].sceneId),
    acceptedSceneIds: dependencies.accepted.map((index) => run.scenePlan[index].sceneId),
    promptIssues,
  };
}

/** Read-only recovery plan. It groups all invalid references by canonical block and reuses one
 *  repair per block, then deduplicates every dependent prompt recompilation. */
export function nativeRecoveryPlan(input: {
  snapshot: ProductionSnapshot;
  run: ProductionRun;
  apps?: ReadonlyMap<string, any>;
  explicitAdoption?: Record<string, string>;
}): RecoveryPlan {
  const readiness = auditNativeProductionReadiness({ snapshot: input.snapshot, run: input.run, apps: input.apps });
  const blocks = new Map<string, LockedBlock>();
  for (const clip of readiness.clips) {
    if (clip.accepted) continue;
    for (const issue of clip.references?.issues ?? []) {
      if (!/^CANONICAL_REFERENCE_IDENTITY_MISMATCH|^REFERENCE_MANIFEST_CHANGED/.test(issue.code)) continue;
      const row = issue.picture ? clip.references?.manifest.find((item) => item.picture === issue.picture) : undefined;
      const block = row ? blockForManifestRow(input.snapshot, row) : undefined;
      if (block) blocks.set(block.id, block);
    }
  }
  const repairs = [...blocks.values()].map((block) =>
    referenceRepairProposal(input.snapshot, input.run, block, readiness,
      input.explicitAdoption?.[block.id] ?? input.explicitAdoption?.[block.key]));
  const dependent = new Set(repairs.flatMap((repair) => repair.dependentSceneIds));
  const independent = readiness.clips
    .filter((clip) => !clip.accepted && !dependent.has(clip.sceneId) && !clip.prompt?.ok)
    .map((clip) => clip.sceneId);
  const preserve = readiness.clips.filter((clip) => clip.accepted).map((clip) => clip.sceneId);
  const recompile = unique([...dependent, ...independent]);
  const actions: RecoveryPlan["actions"] = [];
  let order = 1;
  for (const repair of repairs)
    actions.push({ order: order++, type: "replace_reference", description: repair.action === "adopt"
      ? `Adopt ${repair.candidateLabel} as the new active reference for ${repair.blockLabel}; run native reference QA, supersede ${repair.currentAssetIds.join(", ")}${repair.canonicalText ? ", and activate the persisted creative-plan identity description instead of the stale legacy setting text" : ""}.`
      : `Generate one targeted replacement reference for ${repair.blockLabel}${repair.canonicalText ? " using the persisted creative-plan identity description" : ""}.`,
      blockId: repair.blockId, ...(repair.candidateAssetId ? { assetId: repair.candidateAssetId } : {}) });
  if (recompile.length)
    actions.push({ order: order++, type: "recompile_prompts", description: `Recompile ${recompile.length} native prompt(s) with the current canonical manifests and focused contract repair feedback.`, sceneIds: recompile });
  if (preserve.length)
    actions.push({ order: order++, type: "preserve", description: `Preserve accepted scene(s) and their original execution manifests.`, sceneIds: preserve });
  actions.push({ order: order++, type: "validate", description: "Run the deterministic render-readiness audit over every remaining clip.", sceneIds: readiness.clips.filter((clip) => !clip.accepted).map((clip) => clip.sceneId) });
  return {
    ok: readiness.ok, dryRun: true, generatedAt: now(),
    studioId: String(input.run.studio?.studioId ?? input.run.id), productionId: input.run.productionId, runId: input.run.id,
    referenceRepairs: repairs, recompileSceneIds: recompile, independentPromptSceneIds: independent,
    preserveSceneIds: preserve, validateSceneIds: readiness.clips.filter((clip) => !clip.accepted).map((clip) => clip.sceneId),
    actions,
    readyToResume: readiness.ok && repairs.length === 0 && recompile.length === 0,
    actionable: repairs.length > 0 || recompile.length > 0,
    currentReadinessOk: readiness.ok,
    summary: { repairs: repairs.length, recompiles: recompile.length, preserved: preserve.length, failedReadiness: readiness.summary.failed },
  };
}

export type ReferenceCommitResult = {
  blockId: string;
  identityKey: string;
  previousAssetIds: string[];
  activeAssetId: string;
  activeHash?: string;
  adopted: boolean;
  invalidatedSceneIds: string[];
  preservedSceneIds: string[];
  blockVersion: number;
  recoveryCommandKey: string;
};

/** Activate one replacement/adopted asset after QA. All writes happen only after QA acceptance.
 *  The previous block asset and bytes remain in the store and are marked superseded. */
export async function commitReferenceReplacement(input: {
  store: ProductionStore;
  productionId: string;
  runId: string;
  blockId: string;
  newAssetId: string;
  reason: string;
  adoptionSource?: string;
  /** The current persisted creative-plan identity description. When it is richer than the
   *  legacy block text, it becomes the active canonical text in the same atomic activation. */
  canonicalText?: string;
  canonicalTextReason?: string;
  actor: { kind: "agent" | "human" | "system"; id: string };
  commandKey: string;
  qa: (asset: Asset, block: LockedBlock) => Promise<{ accept: boolean; reasons: string[]; observedAppearance?: string }>;
}): Promise<ReferenceCommitResult> {
  const snapshot = input.store.snapshot(input.productionId);
  const run = snapshot.productionRuns?.[input.runId];
  if (!run) throw new Error(`UNKNOWN_PRODUCTION_RUN: ${input.runId}`);
  if (run.status === "running") throw new Error("REFERENCE_REPAIR_REQUIRES_PAUSE: pause the Studio before replacing a canonical reference.");
  const pending = (run.jobs ?? []).filter((job) => job.kind === "render" && (job.status === "reserved" || job.status === "submitted"));
  if (pending.length) throw new Error("REFERENCE_REPAIR_RESERVATION_PENDING: a render reservation exists; reconcile it before replacing a reference.");
  const block = snapshot.lockedBlocks[input.blockId];
  if (!block) throw new Error(`UNKNOWN_LOCKED_BLOCK: ${input.blockId}`);
  const asset = snapshot.assets[input.newAssetId];
  if (!asset || asset.kind !== "image" || !asset.path || !existsSync(asset.path))
    throw new Error(`REPLACEMENT_ASSET_INVALID: ${input.newAssetId} is not a readable image asset.`);
  if ((block.source.assetIds ?? []).includes(asset.id))
    throw new Error("REFERENCE_ALREADY_ACTIVE: the requested asset is already the active reference.");
  const previousAssetIds = [...(block.source.assetIds ?? [])];
  const qa = await input.qa(asset, block);
  if (!qa.accept)
    throw new Error(`REFERENCE_QA_REJECTED: ${asset.label}: ${qa.reasons.join("; ") || "the native reference QA rejected the replacement"}`);
  const at = now();
  const nextHistory = [...(block.source.referenceHistory ?? []), {
    assetId: asset.id, ...(asset.hash ? { hash: asset.hash } : {}), activatedAt: at, reason: clean(input.reason),
    previousAssetIds, supersededAssetIds: previousAssetIds,
    adoptedFrom: input.adoptionSource ?? asset.adoptionSource ?? asset.sourceRunId ?? "production-catalog",
    commandKey: input.commandKey,
  }];
  const oldSource = block.source;
  let blockCommitted = false;
  try {
    // Mark the old bytes superseded and the replacement active. No bytes are moved or deleted.
    for (const oldId of previousAssetIds) {
      const old = input.store.snapshot(input.productionId).assets[oldId];
      if (!old) continue;
      input.store.updateAsset(input.productionId, oldId, {
        tags: unique([...old.tags, "superseded-reference", `superseded-by:${asset.id}`]),
        referenceStatus: "superseded", supersededBy: asset.id, supersededAt: at, supersededReason: clean(input.reason),
      }, input.actor, `${input.commandKey}:supersede:${oldId}`);
    }
    input.store.updateAsset(input.productionId, asset.id, {
      tags: unique([...asset.tags, "active-reference", `active-for:${block.key}`]),
      referenceStatus: "active", ...(previousAssetIds[0] ? { replacesAssetId: previousAssetIds[0] } : {}),
      adoptedBy: input.actor.id, adoptedAt: at, adoptedReason: clean(input.reason),
      adoptionSource: input.adoptionSource ?? "existing-production-asset",
      referenceQa: { status: "accepted", reasons: qa.reasons, checkedAt: at,
        ...(qa.observedAppearance ? { observedAppearance: qa.observedAppearance } : {}), source: "adoption" },
    }, input.actor, `${input.commandKey}:activate:${asset.id}`);
    const canonicalText = clean(input.canonicalText);
    const textChanged = Boolean(canonicalText) && canonicalText !== block.text;
    const updated = input.store.recordLockedBlock(input.productionId, {
      id: block.id, kind: block.kind, key: block.key, label: block.label,
      text: textChanged ? canonicalText : block.text,
      aliases: block.aliases, ...(block.entityKind ? { entityKind: block.entityKind } : {}),
      ...(block.zones?.length ? { zones: block.zones } : {}), ...(block.fixtures?.length ? { fixtures: block.fixtures } : {}),
      ...(block.critical ? { critical: block.critical } : {}), ...(block.optional ? { optional: block.optional } : {}),
      source: { ...block.source, assetIds: [asset.id], assetHashes: { [asset.id]: asset.hash ?? "" },
        supersededAssetIds: unique([...(block.source.supersededAssetIds ?? []), ...previousAssetIds]),
        referenceHistory: nextHistory, referenceReason: clean(input.reason), referenceVersion: nextHistory.length,
        ...(textChanged ? { designIntent: canonicalText,
          identityTextHistory: [...(block.source.identityTextHistory ?? []), { text: block.text, hash: block.hash,
            reason: clean(input.canonicalTextReason) || clean(input.reason), at, commandKey: input.commandKey }] } : {}) }
    }, input.actor, input.commandKey);
    blockCommitted = true;
    const invalidated = invalidateReferenceDependents({ store: input.store, productionId: input.productionId, runId: input.runId,
      blockId: block.id, previousAssetIds, replacementAssetId: asset.id, reason: clean(input.reason), commandKey: input.commandKey });
    return {
      blockId: block.id, identityKey: block.key, previousAssetIds, activeAssetId: asset.id,
      ...(asset.hash ? { activeHash: asset.hash } : {}), adopted: true,
      invalidatedSceneIds: invalidated.invalidatedSceneIds, preservedSceneIds: invalidated.preservedSceneIds,
      blockVersion: updated.lockedBlocks[block.id]?.version ?? block.version + 1, recoveryCommandKey: input.commandKey,
    };
  } catch (error) {
    if (blockCommitted) {
      // Best-effort rollback: restore the previous active reference and remove the activation tags.
      try {
        input.store.recordLockedBlock(input.productionId, { id: block.id, kind: block.kind, key: block.key, label: block.label,
          text: block.text, aliases: block.aliases, ...(block.entityKind ? { entityKind: block.entityKind } : {}),
          ...(block.zones?.length ? { zones: block.zones } : {}), ...(block.fixtures?.length ? { fixtures: block.fixtures } : {}),
          source: oldSource }, input.actor, `${input.commandKey}:rollback-block`);
        for (const oldId of previousAssetIds) {
          const old = input.store.snapshot(input.productionId).assets[oldId];
          if (old) input.store.updateAsset(input.productionId, oldId, { tags: old.tags.filter((tag) => tag !== "superseded-reference" && !tag.startsWith("superseded-by:")),
            referenceStatus: "active" }, input.actor, `${input.commandKey}:rollback:${oldId}`);
        }
        const replacement = input.store.snapshot(input.productionId).assets[asset.id];
        if (replacement) input.store.updateAsset(input.productionId, asset.id, {
          tags: replacement.tags.filter((tag) => tag !== "active-reference" && !tag.startsWith("active-for:")),
        }, input.actor, `${input.commandKey}:rollback:${asset.id}`);
      } catch { /* the original error is the actionable one; the event log preserves both attempts */ }
    }
    throw error;
  }
}

/** Invalidate only unaccepted prompts/manifests that depend on the replaced asset. Accepted clips
 *  and unrelated prompts keep their exact execution representations. */
export function invalidateReferenceDependents(input: {
  store: ProductionStore;
  productionId: string;
  runId: string;
  blockId: string;
  previousAssetIds: string[];
  replacementAssetId: string;
  reason: string;
  commandKey: string;
}): { invalidatedSceneIds: string[]; preservedSceneIds: string[] } {
  const snapshot = input.store.snapshot(input.productionId);
  const run = snapshot.productionRuns?.[input.runId];
  if (!run) throw new Error(`UNKNOWN_PRODUCTION_RUN: ${input.runId}`);
  const studio = run.studio;
  if (!studio) throw new Error("NO_STUDIO_STATE");
  const changed = new Set(input.previousAssetIds);
  const at = now();
  const invalidatedSceneIds: string[] = [];
  const preservedSceneIds: string[] = [];
  const nextScenes = studio.scenes.map((scene, index) => {
    const runScene = run.scenePlan[index];
    if (!runScene) return scene;
    if (runScene.status === "approved" || runScene.status === "skipped") {
      if (manifestForScene(run, studio, index).some((row) => (row.blockId === input.blockId) || (row.assetId && changed.has(row.assetId))))
        preservedSceneIds.push(scene.id);
      return scene;
    }
    const manifest = manifestForScene(run, studio, index);
    const dependent = manifest.some((row) => (row.blockId === input.blockId) || (row.assetId && changed.has(row.assetId)));
    if (!dependent) return scene;
    invalidatedSceneIds.push(scene.id);
    const previousRevision = scene.promptRevision ?? (scene.promptHistory?.length ?? 0) + 1;
    const history = scene.rawPrompt && scene.prompts?.[0] ? {
      revision: previousRevision,
      rawPrompt: scene.rawPrompt,
      rawPromptHash: scene.rawPromptHash ?? "",
      effectivePrompt: scene.prompts[0],
      effectivePromptHash: scene.effectivePromptHash ?? "",
      ...(scene.promptValidation ? { promptValidation: scene.promptValidation } : {}),
      ...(scene.promptValidation?.manifest ? { referenceManifest: scene.promptValidation.manifest } : {}),
      at, reason: clean(input.reason), status: "invalidated" as const,
    } : undefined;
    const promptHistory = history && !(scene.promptHistory ?? []).some((row) => row.revision === history.revision && row.effectivePromptHash === history.effectivePromptHash)
      ? [...(scene.promptHistory ?? []), history] : (scene.promptHistory ?? []);
    return {
      ...scene,
      promptState: "stale" as const,
      ...(history ? { promptHistory } : {}),
      promptInvalidation: {
        reason: clean(input.reason), at, changedAssetIds: [...changed],
        ...(input.previousAssetIds[0] ? { previousAssetId: input.previousAssetIds[0] } : {}),
        replacementAssetId: input.replacementAssetId,
      },
    };
  });
  const scenePlan = run.scenePlan.map((scene, index) => {
    if (!invalidatedSceneIds.includes(studio.scenes[index]?.id ?? "")) return scene;
    const renderConfig = { ...(scene.renderConfig ?? {}) };
    delete renderConfig.global_prompt;
    delete renderConfig.segment_windows;
    delete renderConfig.native_prompt_contract;
    delete renderConfig.reference_manifest;
    delete renderConfig.identity_manifest;
    return {
      ...scene, status: "planned" as const, candidateId: undefined, validation: undefined,
      referenceAssetIds: [],
      errors: unique([...(scene.errors ?? []), `REFERENCE_REPLACED: ${input.reason}`]),
      renderConfig,
    };
  });
  input.store.updateProductionRun(input.productionId, input.runId, {
    status: "paused", stage: "awaiting_human",
    scenePlan,
    studio: { ...studio, scenes: nextScenes,
      progress: { ...studio.progress, stage: "needs_attention", message: `Reference replaced for ${input.blockId}; ${invalidatedSceneIds.length} dependent prompt(s) invalidated` },
      recovery: { ...(studio.recovery ?? { attempts: 0, maxAttempts: 2 }),
        referenceRepairs: (studio.recovery?.referenceRepairs ?? 0) + 1,
        lastAction: "reference_replacement", lastReason: clean(input.reason), updatedAt: at },
    },
  }, { kind: "agent", id: "studio-recovery" }, `${input.commandKey}:invalidate`);
  return { invalidatedSceneIds, preservedSceneIds };
}

/** Complete provenance and invalidation for a reference that the existing generation bootstrap
 *  has already rendered, QA-accepted and attached to its block. It does not re-run QA. */
export function finalizeReferenceActivation(input: {
  store: ProductionStore;
  productionId: string;
  runId: string;
  blockId: string;
  previousAssetIds: string[];
  reason: string;
  commandKey: string;
  canonicalText?: string;
  canonicalTextReason?: string;
}): ReferenceCommitResult {
  const snapshot = input.store.snapshot(input.productionId);
  const block = snapshot.lockedBlocks[input.blockId];
  if (!block) throw new Error(`UNKNOWN_LOCKED_BLOCK: ${input.blockId}`);
  const activeAssetId = block.source.assetIds?.[0];
  if (!activeAssetId) throw new Error("REFERENCE_ACTIVATION_MISSING: the generated block has no active asset.");
  const asset = snapshot.assets[activeAssetId];
  if (!asset) throw new Error(`REFERENCE_ACTIVATION_MISSING: asset ${activeAssetId}`);
  const at = now();
  const previousAssetIds = input.previousAssetIds.filter((id) => id !== activeAssetId);
  for (const oldId of previousAssetIds) {
    const old = snapshot.assets[oldId];
    if (!old) continue;
    input.store.updateAsset(input.productionId, oldId, {
      tags: unique([...old.tags, "superseded-reference", `superseded-by:${asset.id}`]),
      referenceStatus: "superseded", supersededBy: asset.id, supersededAt: at, supersededReason: clean(input.reason),
    }, { kind: "agent", id: "studio-recovery" }, `${input.commandKey}:supersede:${oldId}`);
  }
  input.store.updateAsset(input.productionId, asset.id, {
    tags: unique([...asset.tags, "active-reference", `active-for:${block.key}`]),
    referenceStatus: "active", ...(previousAssetIds[0] ? { replacesAssetId: previousAssetIds[0] } : {}),
    adoptedAt: at, adoptedReason: clean(input.reason), adoptionSource: "native-reference-generation",
    ...(asset.lineage?.qa ? { referenceQa: { status: asset.lineage.qa.status === "accepted" ? "accepted" as const : "rejected" as const,
      reasons: asset.lineage.qa.reasons ?? [], checkedAt: asset.lineage.qa.checkedAt ?? at,
      ...(asset.lineage.qa.observedAppearance ? { observedAppearance: asset.lineage.qa.observedAppearance } : {}), source: "generation" as const } } : {}),
  }, { kind: "agent", id: "studio-recovery" }, `${input.commandKey}:activate:${asset.id}`);
  const updated = input.store.snapshot(input.productionId).lockedBlocks[block.id];
  const canonicalText = clean(input.canonicalText);
  const textChanged = Boolean(canonicalText) && canonicalText !== updated.text;
  input.store.recordLockedBlock(input.productionId, {
    id: updated.id, kind: updated.kind, key: updated.key, label: updated.label,
    text: textChanged ? canonicalText : updated.text,
    aliases: updated.aliases, ...(updated.entityKind ? { entityKind: updated.entityKind } : {}),
    ...(updated.zones?.length ? { zones: updated.zones } : {}), ...(updated.fixtures?.length ? { fixtures: updated.fixtures } : {}),
    source: { ...updated.source,
      ...(textChanged ? { designIntent: canonicalText,
        identityTextHistory: [...(updated.source.identityTextHistory ?? []), { text: updated.text, hash: updated.hash,
          reason: clean(input.canonicalTextReason) || clean(input.reason), at, commandKey: input.commandKey }] } : {}),
      supersededAssetIds: unique([...(updated.source.supersededAssetIds ?? []), ...previousAssetIds]),
      referenceHistory: [...(updated.source.referenceHistory ?? []), {
        assetId: asset.id, ...(asset.hash ? { hash: asset.hash } : {}), activatedAt: at, reason: clean(input.reason),
        previousAssetIds, supersededAssetIds: previousAssetIds, adoptedFrom: "native-reference-generation", commandKey: input.commandKey,
      }],
      referenceReason: clean(input.reason), referenceVersion: [...(updated.source.referenceHistory ?? []), {
        assetId: asset.id, ...(asset.hash ? { hash: asset.hash } : {}), activatedAt: at, reason: clean(input.reason),
        previousAssetIds, supersededAssetIds: previousAssetIds, adoptedFrom: "native-reference-generation", commandKey: input.commandKey,
      }].length },
  }, { kind: "agent", id: "studio-recovery" }, `${input.commandKey}:history`);
  const invalidated = invalidateReferenceDependents({
    store: input.store, productionId: input.productionId, runId: input.runId, blockId: block.id,
    previousAssetIds, replacementAssetId: asset.id, reason: clean(input.reason), commandKey: input.commandKey,
  });
  return {
    blockId: block.id, identityKey: block.key, previousAssetIds, activeAssetId: asset.id,
    ...(asset.hash ? { activeHash: asset.hash } : {}), adopted: false,
    invalidatedSceneIds: invalidated.invalidatedSceneIds, preservedSceneIds: invalidated.preservedSceneIds,
    blockVersion: input.store.snapshot(input.productionId).lockedBlocks[block.id]?.version ?? block.version + 1,
    recoveryCommandKey: input.commandKey,
  };
}
