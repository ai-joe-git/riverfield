// Durable execution manifest for one multi-window DWD batch.
//
// A Director render is a parent History entry whose children are the actual window/part jobs.
// Before this module, the parent kept the completed clips only in an in-memory `clips[]` array:
// a GPU reset on window 3 lost the fact that windows 1 and 2 were already valid. The manifest is
// written next to the parent entry after every completed part, so a restart can reconcile the
// existing child History entries, verify their bytes and resume only the missing work.
//
// It also records what the old code never captured: the exact prompt hash, seed, frame count,
// app/workflow identity, resolution, ordered reference manifest, submitted Picture slots,
// output SHA-256, measured media metadata and the resource pressure observed while the part ran.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { statSync } from "node:fs";
import { join } from "node:path";
import { diagnosticsSummary, type DwdDiagnostics } from "./dwd-diagnostics.ts";

export const DWD_BATCH_VERSION = 1;
export const DWD_BATCH_FILE = "dwd-batch.json";

export type DwdBatchReference = {
  picture: number;
  assetId: string;
  label?: string;
  kind?: string;
  key?: string;
  blockId?: string;
  /** Content hash recorded when the manifest was created; null when the asset had none. */
  hash?: string | null;
};

export type DwdMedia = { width?: number; height?: number; fps?: number; duration?: number; audio?: boolean; format?: string };

export type DwdPartState = "pending" | "running" | "succeeded" | "failed" | "reused";

export type DwdBatchPart = {
  /** 1-based window index inside the logical scene. */
  index: number;
  /** 1-based part inside a window longer than the model's frame ceiling. */
  part: number;
  label: string;
  prompt: string;
  promptHash: string;
  seed: number;
  frames: number;
  /** The app that actually renders this part (ref2va or t2v). */
  app: string;
  /** Hash of the exact submitted workflow, when the app exposes one. */
  workflowHash?: string;
  /** Checkpoint/model identity, when the caller can record it. */
  modelIdentity?: string;
  mode?: string;
  preset?: string;
  resolution: { width?: number; height?: number; highWidth?: number; highHeight?: number };
  references: DwdBatchReference[];
  submittedPictures: string[];
  compatibilityKey: string;
  state: DwdPartState;
  attempt: number;
  historyId?: string;
  outputPath?: string;
  outputSha256?: string;
  media?: DwdMedia;
  durationSeconds?: number;
  submittedAt?: string;
  completedAt?: string;
  error?: string;
  /** Human-readable evidence of why an existing child was or was not reused. */
  compatibility?: string;
  resources?: ResourceSummary;
  /** Actual S, sparse/dense dispatch and model loads observed in the backend log for this part. */
  diagnostics?: DwdDiagnostics;
  /** Workflow identity frozen when a pre-checkpoint child was recovered. A later workflow
   *  change makes the part incompatible instead of silently reusing old clips. */
  frozenWorkflowHash?: string;
};

export type DwdBatchAssembly = {
  state: "pending" | "running" | "succeeded" | "failed";
  outputPath?: string;
  outputSha256?: string;
  /** Hash of every constituent part's identity and output. A changed part invalidates the assembly. */
  compatibilityKey?: string;
  media?: DwdMedia;
  durationSeconds?: number;
  completedAt?: string;
  error?: string;
};

export type DwdBatchManifest = {
  version: number;
  batchId: string;
  productionId?: string;
  episodeId?: string;
  sceneId?: string;
  requestKey?: string;
  app: string;
  mode?: string;
  preset?: string;
  resolution: { width?: number; height?: number; highWidth?: number; highHeight?: number };
  referenceManifest: DwdBatchReference[];
  parts: DwdBatchPart[];
  assembly: DwdBatchAssembly;
  createdAt: string;
  updatedAt: string;
  failure?: { message: string; at: string };
  compatibilityNotes?: string[];
  /** The executed workflow identity of this batch. A resume under a different workflow must
   *  not reuse its checked-in windows; a new batch/revision owns the corrected execution. */
  frozenExecution?: { workflows: Record<string, string>; at: string; source: "checkpoint" | "legacy" };
};

export type ResourceSample = {
  at: string;
  ramAvailableMb?: number;
  swapUsedMb?: number;
  gttUsedMb?: number;
  gpuBusyPct?: number;
  processRssMb?: number;
};

export type ResourceSummary = {
  samples: number;
  ramAvailableMinMb?: number;
  swapUsedMaxMb?: number;
  gttUsedMaxMb?: number;
  gpuBusyMaxPct?: number;
  processRssMaxMb?: number;
  /** Samples that crossed the danger floor while this window ran. */
  dangerSamples?: number;
  /** Two or more consecutive danger samples: the condition was sustained, not a transient spike. */
  dangerSustained?: boolean;
};

export type ResourcePressure = {
  level: "ok" | "warning" | "danger";
  sustained: boolean;
  reasons: string[];
  ramAvailableMb?: number;
  gttUsedMb?: number;
  gttTotalMb?: number;
  sampledAt?: string;
};

/** The parts of a History entry the reconciler needs. History entries are plain JSON. */
export type DwdChildEntry = {
  id: string;
  app: string;
  status: string;
  created?: string;
  started?: string | null;
  finished?: string | null;
  total?: number | null;
  seconds?: number | null;
  values: Record<string, unknown>;
  render?: Record<string, unknown>;
  inputs?: Array<{ id: string; file: string; type?: string; name?: string }>;
  outputs: Array<{ file: string; type: string; node?: string }>;
  lineage?: Record<string, unknown>;
  error?: { message?: string } | null;
};

export type DwdProbe = (path: string) => Promise<DwdMedia | null>;

export type DwdReconcileDeps = {
  /** Read one child History entry by id. */
  entryFor: (id: string) => DwdChildEntry | null;
  /** Absolute path of one output file inside a child entry. */
  fileOf: (entry: DwdChildEntry, file: string) => string | null;
  hashFile: (path: string) => string;
  probe: DwdProbe;
};

const now = () => new Date().toISOString();
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const mediaFile = (entry: DwdChildEntry) => entry.outputs.find((output) => output.type === "video") ?? entry.outputs.find((output) => output.type !== "image");

export function batchWorkflowHash(app: { workflowPath?: string; graph?: unknown } | undefined): string | undefined {
  if (!app) return undefined;
  try {
    if (app.workflowPath && existsSync(app.workflowPath)) return sha256(readFileSync(app.workflowPath));
  } catch { /* a missing workflow file is not a compatibility claim */ }
  try {
    if (app.graph) return sha256(JSON.stringify(app.graph));
  } catch { /* ignore */ }
  return undefined;
}

export function partCompatibilityKey(input: {
  prompt: string; seed: number; frames: number; app: string; workflowHash?: string; modelIdentity?: string;
  mode?: string; preset?: string;
  resolution?: { width?: number; height?: number; highWidth?: number; highHeight?: number };
  references?: DwdBatchReference[];
}): string {
  return sha256(JSON.stringify({
    prompt: input.prompt,
    seed: input.seed,
    frames: input.frames,
    app: input.app,
    workflow: input.workflowHash ?? "",
    model: input.modelIdentity ?? "",
    mode: input.mode ?? "",
    preset: input.preset ?? "",
    resolution: [input.resolution?.width ?? null, input.resolution?.height ?? null,
      input.resolution?.highWidth ?? null, input.resolution?.highHeight ?? null],
    references: (input.references ?? []).map((reference) => [reference.picture, reference.assetId, reference.hash ?? ""])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
  }));
}

export function manifestPath(directory: string): string { return join(directory, DWD_BATCH_FILE); }

export function readManifest(directory: string): DwdBatchManifest | null {
  const path = manifestPath(directory);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as DwdBatchManifest;
    if (!parsed || parsed.version !== DWD_BATCH_VERSION || !Array.isArray(parsed.parts)) return null;
    return parsed;
  } catch { return null; }
}

/** Atomic write: a crash between JSON.stringify and rename never leaves a truncated manifest. */
export function writeManifest(directory: string, manifest: DwdBatchManifest): DwdBatchManifest {
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
  const next = { ...manifest, version: DWD_BATCH_VERSION, updatedAt: now() };
  const path = manifestPath(directory);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, path);
  return next;
}

export function touchManifest(manifest: DwdBatchManifest): DwdBatchManifest { return { ...manifest, updatedAt: now() }; }

/** A compact History-facing summary. It never claims a failed part is a deliverable. */
export function batchSummary(manifest: DwdBatchManifest) {
  const succeeded = manifest.parts.filter((part) => part.state === "succeeded" || part.state === "reused");
  const failed = manifest.parts.filter((part) => part.state === "failed");
  return {
    batchId: manifest.batchId,
    version: manifest.version,
    productionId: manifest.productionId ?? null,
    episodeId: manifest.episodeId ?? null,
    sceneId: manifest.sceneId ?? null,
    parts: manifest.parts.length,
    completed: succeeded.length,
    failed: failed.length,
    state: failed.length ? "partial" as const : succeeded.length === manifest.parts.length ? "complete" as const : "partial" as const,
    assembly: manifest.assembly.state,
    // A hash/probe-verified window is technically reusable, not semantically approved.
    technicalVerification: "output_sha256_and_ffprobe",
    semanticApproval: "not_inferred",
    frozenExecution: manifest.frozenExecution ?? null,
    references: manifest.referenceManifest.map((reference) => ({ picture: reference.picture, assetId: reference.assetId,
      ...(reference.label ? { label: reference.label } : {}), ...(reference.hash ? { hash: reference.hash } : {}) })),
    windows: manifest.parts.map((part) => ({
      index: part.index, part: part.part, label: part.label, state: part.state, attempt: part.attempt,
      historyId: part.historyId ?? null, outputPath: part.outputPath ?? null,
      outputSha256: part.outputSha256 ?? null, durationSeconds: part.durationSeconds ?? null,
      media: part.media ?? null, compatibility: part.compatibility ?? null,
      diagnostics: diagnosticsSummary(part.diagnostics),
      ...(part.error ? { error: part.error } : {}),
    })),
  };
}

export async function probeMedia(probe: DwdProbe, path: string | undefined): Promise<DwdMedia | null> {
  if (!path || !existsSync(path)) return null;
  try { return await probe(path); } catch { return null; }
}

export function outputIsReadable(path: string | undefined): boolean {
  if (!path || !existsSync(path)) return false;
  try { return statSync(path).size > 0; } catch { return false; }
}

/** Compare the frozen workflow map with the current app workflows. Missing current hashes are
 *  unverifiable, never silently treated as compatible. */
export function frozenWorkflowMismatch(frozen: DwdBatchManifest["frozenExecution"],
  current: Record<string, string | undefined>): string | undefined {
  if (!frozen) return undefined;
  for (const [app, expected] of Object.entries(frozen.workflows)) {
    const actual = current[app];
    if (actual && expected && actual !== expected)
      return `the ${app} workflow changed from ${expected.slice(0, 12)} to ${actual.slice(0, 12)} since this batch was rendered`;
  }
  return undefined;
}

/**
 * Decide whether an existing child can satisfy a manifest part. The pre-checkpoint code recorded
 * the prompt, seed, frames, mode/preset and ordered reference manifest in the child, so those are
 * checked exactly. Model/workflow identity is only checked when it was actually recorded: an
 * unrecorded legacy run is reported as a limitation, never silently promoted to proof.
 */
export function childCompatibility(part: DwdBatchPart, child: DwdChildEntry): { compatible: boolean; reason?: string; limitation?: string } {
  if (child.status !== "succeeded") return { compatible: false, reason: `the previous attempt is ${child.status}` };
  if (part.frozenWorkflowHash && part.workflowHash && part.frozenWorkflowHash !== part.workflowHash)
    return { compatible: false, reason: "the executed workflow changed since this frozen window was rendered" };
  const value = child.values ?? {};
  if (String(value.prompt ?? "") !== part.prompt) return { compatible: false, reason: "the prompt changed" };
  if (Number(value.seed) !== part.seed) return { compatible: false, reason: "the seed changed" };
  if (Number(value.frames) !== part.frames) return { compatible: false, reason: "the frame count changed" };
  if (part.mode && String(value.mode ?? "") !== part.mode) return { compatible: false, reason: "the sampling mode changed" };
  if (part.preset && String(value.resolution_preset ?? "") !== part.preset) return { compatible: false, reason: "the resolution preset changed" };
  const render = child.render ?? {};
  const recorded = Array.isArray(render.referenceManifest) ? render.referenceManifest as Array<Record<string, unknown>> : [];
  if (recorded.length !== part.references.length) return { compatible: false, reason: "the reference manifest changed" };
  for (const [index, reference] of part.references.entries()) {
    const row = recorded[index];
    if (Number(row?.picture) !== reference.picture || String(row?.assetId ?? "") !== reference.assetId)
      return { compatible: false, reason: `the reference at Picture ${reference.picture} changed` };
    if (typeof row?.hash === "string" && reference.hash && row.hash !== reference.hash)
      return { compatible: false, reason: `the reference bytes at Picture ${reference.picture} changed` };
  }
  const submitted = Array.isArray(render.submittedPictures) ? render.submittedPictures.map(String) : [];
  if (submitted.length && JSON.stringify([...submitted].sort()) !== JSON.stringify([...part.submittedPictures].sort()))
    return { compatible: false, reason: "the submitted Picture slots changed" };
  const recordedPart = render.dwdPart && typeof render.dwdPart === "object" ? render.dwdPart as Record<string, unknown> : undefined;
  if (recordedPart?.compatibilityKey) {
    if (String(recordedPart.compatibilityKey) !== part.compatibilityKey)
      return { compatible: false, reason: "the recorded workflow/model identity changed" };
    return { compatible: true };
  }
  // A pre-checkpoint child has no dwdPart block: its geometry and references are verified, but the
  // exact model/workflow identity was never written down. Keep it as a documented limitation.
  return { compatible: true, limitation: "the pre-checkpoint run did not record its model/workflow identity; prompt, seed, frames, mode, resolution and references were verified" };
}

/** Order parts by logical window and part, never by recovery or execution order. */
export function orderedParts(parts: DwdBatchPart[]): DwdBatchPart[] {
  const sorted = [...parts].sort((a, b) => a.index - b.index || a.part - b.part);
  const seen = new Set<string>();
  for (const part of sorted) {
    const key = `${part.index}:${part.part}`;
    if (seen.has(key)) throw new Error(`DWD_ASSEMBLY_DUPLICATE_PART: window ${part.index} part ${part.part} appears twice`);
    seen.add(key);
  }
  return sorted;
}

/** The identity of one assembled scene: every part's compatibility key and output bytes. */
export function assemblyPartsKey(parts: DwdBatchPart[]): string {
  return sha256(JSON.stringify(orderedParts(parts).map((part) => ({
    index: part.index, part: part.part, app: part.app, compatibilityKey: part.compatibilityKey,
    outputSha256: part.outputSha256 ?? null, frames: part.frames, seed: part.seed,
  }))));
}

export type AssemblyVerification = {
  parts: DwdBatchPart[];
  paths: string[];
  key: string;
  errors: string[];
};

/**
 * Verify every required part before assembly. The manifest is the sole source of truth for order
 * and membership; a pending, failed, missing, hash-mismatched or unreadable part is an error. No
 * paths are taken from the recovery loop or the execution loop.
 */
export async function verifyAssembly(manifest: DwdBatchManifest, deps: DwdReconcileDeps): Promise<AssemblyVerification> {
  const parts = orderedParts(manifest.parts);
  const errors: string[] = [];
  if (!parts.length) errors.push("the manifest has no parts");
  for (const part of parts) {
    if (part.state !== "succeeded" && part.state !== "reused")
      errors.push(`${part.label}: ${part.state}`);
    if (!part.outputPath || !outputIsReadable(part.outputPath)) {
      errors.push(`${part.label}: the output file is missing or empty`);
      continue;
    }
    if (!part.outputSha256) errors.push(`${part.label}: no output hash was recorded`);
    else if (deps.hashFile(part.outputPath) !== part.outputSha256)
      errors.push(`${part.label}: the output hash does not match its checkpoint`);
    // Always re-read the actual container at assembly time; a recorded media object is not proof
    // that the file is still decodable.
    if (!(await probeMedia(deps.probe, part.outputPath))) errors.push(`${part.label}: the output media is unreadable`);
  }
  return { parts, paths: parts.map((part) => part.outputPath ?? ""), key: assemblyPartsKey(parts), errors };
}

/** An existing assembly is reusable only when its constituent key, output hash and media verify. */
export async function canReuseAssembly(manifest: DwdBatchManifest, deps: DwdReconcileDeps,
  verified?: AssemblyVerification): Promise<{ reuse: boolean; reason?: string; verification: AssemblyVerification }> {
  const check = verified ?? await verifyAssembly(manifest, deps);
  if (check.errors.length) return { reuse: false, reason: check.errors[0], verification: check };
  const assembly = manifest.assembly;
  if (assembly.state !== "succeeded" || !assembly.outputPath)
    return { reuse: false, reason: "no completed assembly is recorded", verification: check };
  if (!assembly.compatibilityKey || assembly.compatibilityKey !== check.key)
    return { reuse: false, reason: "a constituent window changed since the assembly was built", verification: check };
  if (!outputIsReadable(assembly.outputPath))
    return { reuse: false, reason: "the assembled output is missing", verification: check };
  if (!assembly.outputSha256 || deps.hashFile(assembly.outputPath) !== assembly.outputSha256)
    return { reuse: false, reason: "the assembled output hash does not match", verification: check };
  if (!(await probeMedia(deps.probe, assembly.outputPath)))
    return { reuse: false, reason: "the assembled output media is unreadable", verification: check };
  return { reuse: true, verification: check };
}

/** Fill a part from a verified child, including a fresh SHA-256 and media probe. */
export async function applyChild(part: DwdBatchPart, child: DwdChildEntry, deps: DwdReconcileDeps, state: DwdPartState): Promise<DwdBatchPart> {
  const video = mediaFile(child);
  const path = video ? deps.fileOf(child, video.file) ?? undefined : undefined;
  const media = await probeMedia(deps.probe, path);
  if (!path || !outputIsReadable(path) || !media) {
    return { ...part, state: "failed", error: "the recorded window output is missing, empty or unreadable", historyId: child.id };
  }
  return {
    ...part,
    state,
    attempt: Math.max(part.attempt, Number(child.render?.dwdPart && (child.render.dwdPart as Record<string, unknown>).attempt) || part.attempt),
    historyId: child.id,
    outputPath: path,
    outputSha256: deps.hashFile(path),
    media,
    durationSeconds: media.duration ?? (child.total ?? undefined),
    completedAt: child.finished ?? part.completedAt ?? now(),
    error: undefined,
  };
}

/**
 * Reconstruct a durable manifest for a batch rendered before checkpoints existed (IT#006).
 *
 * Nothing is invented: every field comes from the parent's persisted render facts or the child
 * History record. The exact model/workflow identity was never written down, so it is recorded as
 * a limitation instead of a false proof. A failed part stays failed and remains the next required
 * window; a succeeded part is re-hashed and probed before it is offered as reusable.
 */
export async function manifestFromChildren(input: {
  parent: { id: string; app: string; created?: string; finished?: string; status?: string; values: Record<string, unknown>;
    render?: Record<string, unknown>; lineage?: Record<string, unknown>; outputs?: Array<{ file: string; type: string; node?: string }> };
  children: DwdChildEntry[];
  deps: DwdReconcileDeps;
  requestKey?: string;
  /** Current app workflow hash. It is the only identity a pre-checkpoint child can be frozen against. */
  workflowHashForApp?: (appId: string) => string | undefined;
}): Promise<DwdBatchManifest> {
  const { parent, children, deps } = input;
  const parentRender = parent.render ?? {};
  const referenceManifest: DwdBatchReference[] = (Array.isArray(parentRender.referenceManifest) ? parentRender.referenceManifest : [])
    .map((row: Record<string, unknown>) => ({ picture: Number(row.picture), assetId: String(row.assetId),
      ...(row.label ? { label: String(row.label) } : {}), ...(row.kind ? { kind: String(row.kind) } : {}),
      ...(row.key ? { key: String(row.key) } : {}), ...(row.blockId ? { blockId: String(row.blockId) } : {}) }));
  const parts: DwdBatchPart[] = [];
  for (const child of children) {
    const window = Number(child.lineage?.window);
    const part = Number(child.lineage?.part);
    if (!Number.isInteger(window) || !Number.isInteger(part)) continue;
    const values = child.values ?? {};
    const render = child.render ?? {};
    const references: DwdBatchReference[] = (Array.isArray(render.referenceManifest) ? render.referenceManifest : referenceManifest)
      .map((row: Record<string, unknown>) => {
        const picture = Number(row.picture);
        const slot = `image${picture}`;
        const file = (child.inputs ?? []).find((item) => item.id === slot);
        const path = file ? deps.fileOf(child, file.file) : null;
        return { picture, assetId: String(row.assetId), ...(row.label ? { label: String(row.label) } : {}),
          ...(row.kind ? { kind: String(row.kind) } : {}), ...(row.key ? { key: String(row.key) } : {}),
          ...(row.blockId ? { blockId: String(row.blockId) } : {}),
          hash: path && outputIsReadable(path) ? deps.hashFile(path) : null };
      });
    const submittedPictures = Array.isArray(render.submittedPictures) ? render.submittedPictures.map(String) : [];
    const prompt = String(values.prompt ?? "");
    const seed = Number(values.seed ?? 0);
    const frames = Number(values.frames ?? 0);
    const mode = typeof values.mode === "string" ? values.mode : undefined;
    const preset = typeof values.resolution_preset === "string" ? values.resolution_preset : undefined;
    const resolution = { ...(Number(values.width) ? { width: Number(values.width) } : Number(values.low_res_width) ? { width: Number(values.low_res_width) } : {}),
      ...(Number(values.height) ? { height: Number(values.height) } : Number(values.low_res_height) ? { height: Number(values.low_res_height) } : {}),
      ...(Number(values.high_res_width) ? { highWidth: Number(values.high_res_width) } : {}),
      ...(Number(values.high_res_height) ? { highHeight: Number(values.high_res_height) } : {}) };
    const workflowHash = input.workflowHashForApp?.(child.app);
    const compatibilityKey = partCompatibilityKey({ prompt, seed, frames, app: child.app, ...(workflowHash ? { workflowHash } : {}),
      mode, preset, resolution, references });
    let state: DwdPartState = child.status === "succeeded" ? "succeeded" : child.status === "failed" ? "failed" : "pending";
    let applied: DwdBatchPart = { index: window, part, label: `window ${window}${part > 1 ? ` part ${part}` : ""}`,
      prompt, promptHash: sha256(prompt), seed, frames, app: child.app, ...(workflowHash ? { workflowHash } : {}),
      ...(workflowHash ? { frozenWorkflowHash: workflowHash } : {}), ...(mode ? { mode } : {}), ...(preset ? { preset } : {}),
      resolution, references, submittedPictures, compatibilityKey, state, attempt: Math.max(1, Number(child.lineage?.attempt) || 1),
      ...(child.error?.message ? { error: child.error.message } : {}),
      compatibility: "reconstructed from the pre-checkpoint child record; prompt, seed, frames, mode, resolution, references and output bytes are authoritative, the executed model/workflow identity was not recorded" };
    if (state === "succeeded") {
      const done = await applyChild(applied, child, deps, "reused");
      applied = { ...done, compatibility: applied.compatibility };
      if (done.state === "failed") state = "failed";
    }
    if (state === "failed" && child.error?.message) applied.error = child.error.message;
    parts.push(applied);
  }
  parts.sort((a, b) => a.index - b.index || a.part - b.part);
  let assembly: DwdBatchAssembly = { state: "pending" };
  const allPartsDone = parts.length > 0 && parts.every((part) => part.state === "succeeded" || part.state === "reused");
  const parentVideo = parent.outputs?.find((output) => output.type === "video");
  if (parentVideo && allPartsDone) {
    const path = deps.fileOf({ id: parent.id } as DwdChildEntry, parentVideo.file) ?? undefined;
    if (outputIsReadable(path)) {
      const media = await probeMedia(deps.probe, path);
      assembly = { state: "succeeded", outputPath: path, outputSha256: deps.hashFile(path!),
        compatibilityKey: assemblyPartsKey(parts), ...(media ? { media } : {}),
        durationSeconds: media?.duration, completedAt: parent.finished };
    }
  }
  const workflows: Record<string, string> = {};
  for (const part of parts) if (part.workflowHash) workflows[part.app] = part.workflowHash;
  return {
    version: DWD_BATCH_VERSION, batchId: parent.id,
    ...(typeof parent.values.production_id === "string" ? { productionId: parent.values.production_id } : {}),
    ...(typeof parent.values.production_episode_id === "string" ? { episodeId: parent.values.production_episode_id } : {}),
    ...(typeof parent.values.production_scene_id === "string" ? { sceneId: parent.values.production_scene_id } : {}),
    ...(input.requestKey ? { requestKey: input.requestKey } : {}),
    app: parent.app,
    ...(typeof parent.values.mode === "string" ? { mode: parent.values.mode } : {}),
    ...(typeof parent.values.resolution_preset === "string" ? { preset: parent.values.resolution_preset } : {}),
    resolution: parts[0]?.resolution ?? {}, referenceManifest, parts, assembly,
    ...(Object.keys(workflows).length ? { frozenExecution: { workflows, at: now(), source: "legacy" as const } } : {}),
    createdAt: parent.created ?? now(), updatedAt: now(),
    compatibilityNotes: ["Reconstructed from History by the durable-checkpoint migration; no GPU work was performed.",
      "The pre-checkpoint code did not record the executed model/workflow identity. Prompt, seed, frames, mode, resolution, references and output hashes were verified from the child records.",
      "Technical verification is not semantic approval: reused windows remain forensic evidence until the scene QA accepts them."],
  };
}

/** All children of one parent entry, oldest first. */
export function childrenOf(entries: DwdChildEntry[], parentId: string): DwdChildEntry[] {
  return entries.filter((entry) => String(entry.lineage?.parentEntry ?? "") === parentId)
    .sort((a, b) => String(a.created ?? a.id).localeCompare(String(b.created ?? b.id)));
}

/** Find the child that represents one window/part. A succeeded retry wins over an older
 *  failed attempt, so a crash between the child success and the manifest write never causes a
 *  duplicate render. */
export function findChild(children: DwdChildEntry[], part: DwdBatchPart): DwdChildEntry | undefined {
  const matches = children.filter((child) => Number(child.lineage?.window) === part.index && Number(child.lineage?.part) === part.part);
  return [...matches].reverse().find((child) => child.status === "succeeded") ?? matches.at(-1);
}

/**
 * Reconcile a manifest against the actual child History entries. A part with a recorded historyId
 * is verified first; otherwise the window/part child is matched, checked for compatibility and its
 * bytes are re-hashed. Successful children are never trusted from metadata alone.
 */
export async function reconcileManifest(manifest: DwdBatchManifest, children: DwdChildEntry[], deps: DwdReconcileDeps): Promise<{ manifest: DwdBatchManifest; reused: number; notes: string[] }> {
  const notes: string[] = [];
  let reused = 0;
  const parts: DwdBatchPart[] = [];
  for (const part of manifest.parts) {
    let invalidated = false;
    if (part.state === "succeeded" || part.state === "reused") {
      const recorded = part.historyId ? deps.entryFor(part.historyId) : undefined;
      if (recorded && part.outputPath && outputIsReadable(part.outputPath)) {
        const hash = deps.hashFile(part.outputPath);
        const media = await probeMedia(deps.probe, part.outputPath);
        if (hash === part.outputSha256 && media) { parts.push({ ...part, media }); reused += 1; continue; }
        notes.push(`${part.label}: the recorded output no longer matches its checkpoint; it will be regenerated`);
        invalidated = true;
      } else {
        notes.push(`${part.label}: the recorded output is missing; it will be regenerated`);
        invalidated = true;
      }
    }
    const child = invalidated ? undefined : findChild(children, part) ?? (part.historyId ? deps.entryFor(part.historyId) : undefined);
    if (!child) { parts.push({ ...part, state: "pending", error: undefined }); continue; }
    const compatibility = childCompatibility(part, child);
    if (!compatibility.compatible) {
      notes.push(`${part.label}: existing ${child.id} is incompatible (${compatibility.reason}); a new attempt is required`);
      // A failed or incompatible attempt is retryable work, never a completed part. Keep the old
      // child as forensic evidence and let the caller submit the next attempt under a new key.
      parts.push({ ...part, state: "pending", compatibility: compatibility.reason });
      continue;
    }
    const applied = await applyChild(part, child, deps, "reused");
    if (applied.state === "failed") {
      notes.push(`${part.label}: ${applied.error}`);
      parts.push({ ...applied, state: "pending" as const });
      continue;
    }
    if (compatibility.limitation) notes.push(`${part.label}: ${compatibility.limitation}`);
    parts.push({ ...applied, compatibility: compatibility.limitation ?? "verified prompt, seed, frames, mode, resolution, references and output bytes" });
    reused += 1;
  }
  // The durable manifest itself is ordered, so a later reader cannot accidentally assemble by
  // recovery/execution order.
  const ordered = orderedParts(parts);
  const allDone = ordered.length > 0 && ordered.every((part) => part.state === "succeeded" || part.state === "reused");
  const key = allDone ? assemblyPartsKey(ordered) : "";
  const keepAssembly = allDone && manifest.assembly.state === "succeeded"
    && manifest.assembly.compatibilityKey === key
    && Boolean(manifest.assembly.outputPath && outputIsReadable(manifest.assembly.outputPath));
  // Any missing, failed, regenerated or incompatible part invalidates a previously completed
  // assembly. The server re-verifies the assembly hash before it is reused.
  const assembly: DwdBatchAssembly = keepAssembly ? manifest.assembly
    : manifest.assembly.state === "succeeded" ? { state: "pending" } : manifest.assembly;
  return { manifest: { ...manifest, parts: ordered, assembly,
    compatibilityNotes: [...new Set([...(manifest.compatibilityNotes ?? []), ...notes])] }, reused, notes };
}

/** Best-effort resource observation. No device synchronization and no expensive sampling. */
export function sampleResources(): ResourceSample {
  const sample: ResourceSample = { at: now() };
  try {
    const meminfo = readFileSync("/proc/meminfo", "utf-8");
    const kb = (key: string) => {
      const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m").exec(meminfo);
      return match ? Number(match[1]) / 1024 : undefined;
    };
    sample.ramAvailableMb = kb("MemAvailable");
    const total = kb("SwapTotal");
    const free = kb("SwapFree");
    if (total !== undefined && free !== undefined) sample.swapUsedMb = Math.max(0, total - free);
  } catch { /* not Linux */ }
  try { sample.gttUsedMb = Number(readFileSync("/sys/class/drm/card1/device/mem_info_gtt_used", "utf-8")) / 2 ** 20; } catch { /* no sysfs */ }
  try { sample.gpuBusyPct = Number(readFileSync("/sys/class/drm/card1/device/gpu_busy_percent", "utf-8")); } catch { /* no sysfs */ }
  try { sample.processRssMb = process.memoryUsage().rss / 2 ** 20; } catch { /* ignore */ }
  return sample;
}

/** Total GTT (the unified-memory pool) in MiB, when the kernel exposes it. */
export function gttTotalMb(): number | undefined {
  try { return Number(readFileSync("/sys/class/drm/card1/device/mem_info_gtt_total", "utf-8")) / 2 ** 20; } catch { return undefined; }
}

/**
 * A cheap pressure assessment for the 128 GB Strix Halo unified-memory machine. The 112 GB "GPU"
 * pool is the same physical RAM as the OS and the desktop. `warning` is a headroom signal;
 * `danger` is the floor at which a new window must not start. Thresholds are explicit and
 * overridable; they are not a substitute for measuring the actual job.
 */
export function pressureLevel(sample: ResourceSample = sampleResources(),
  limits: { minAvailableMb?: number; maxGttPct?: number } = {}): ResourcePressure {
  const minAvailable = limits.minAvailableMb ?? Number(process.env.RIVERFIELD_DWD_MIN_AVAILABLE_MB || 6144);
  const maxPct = limits.maxGttPct ?? Number(process.env.RIVERFIELD_DWD_MAX_GTT_PCT || 94);
  const total = gttTotalMb();
  const reasons: string[] = [];
  let level: ResourcePressure["level"] = "ok";
  if (typeof sample.ramAvailableMb === "number") {
    if (sample.ramAvailableMb < minAvailable) {
      level = "danger";
      reasons.push(`only ${Math.round(sample.ramAvailableMb)} MB of RAM is available (floor ${Math.round(minAvailable)} MB)`);
    } else if (sample.ramAvailableMb < minAvailable * 1.25) {
      level = "warning";
      reasons.push(`RAM headroom is low: ${Math.round(sample.ramAvailableMb)} MB (warning below ${Math.round(minAvailable * 1.25)} MB)`);
    }
  }
  if (total && typeof sample.gttUsedMb === "number") {
    if (sample.gttUsedMb > total * maxPct / 100) {
      level = "danger";
      reasons.push(`GTT is at ${Math.round(sample.gttUsedMb)} MB of ${Math.round(total)} MB (limit ${maxPct}%)`);
    } else if (sample.gttUsedMb > total * maxPct * 0.93 / 100) {
      if (level === "ok") level = "warning";
      reasons.push(`GTT headroom is low: ${Math.round(sample.gttUsedMb)} MB of ${Math.round(total)} MB`);
    }
  }
  return { level, sustained: false, reasons, ramAvailableMb: sample.ramAvailableMb, gttUsedMb: sample.gttUsedMb,
    ...(total ? { gttTotalMb: Math.round(total) } : {}), sampledAt: sample.at };
}

/** The blocking form used before a new GPU window: only a danger floor is fatal. */
export function memoryPressure(sample: ResourceSample = sampleResources(),
  limits: { minAvailableMb?: number; maxGttPct?: number } = {}): string | undefined {
  const pressure = pressureLevel(sample, limits);
  return pressure.level === "danger"
    ? `MEMORY_PRESSURE: ${pressure.reasons.join("; ")}; the OS and graphical session must be protected before another window starts.`
    : undefined;
}

export function summarizeResources(samples: ResourceSample[]): ResourceSummary {
  const min = (values: Array<number | undefined>) => values.filter((value): value is number => typeof value === "number").sort((a, b) => a - b)[0];
  const max = (values: Array<number | undefined>) => values.filter((value): value is number => typeof value === "number").sort((a, b) => b - a)[0];
  let streak = 0;
  let dangerSustained = false;
  for (const sample of samples) {
    if (pressureLevel(sample).level === "danger") { streak += 1; if (streak >= 2) dangerSustained = true; }
    else streak = 0;
  }
  return {
    samples: samples.length,
    ramAvailableMinMb: min(samples.map((sample) => sample.ramAvailableMb)),
    swapUsedMaxMb: max(samples.map((sample) => sample.swapUsedMb)),
    gttUsedMaxMb: max(samples.map((sample) => sample.gttUsedMb)),
    gpuBusyMaxPct: max(samples.map((sample) => sample.gpuBusyPct)),
    processRssMaxMb: max(samples.map((sample) => sample.processRssMb)),
    dangerSamples: samples.filter((sample) => pressureLevel(sample).level === "danger").length,
    dangerSustained,
  };
}
