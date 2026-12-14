// Live adapters for the durable production-run engine. They delegate to the already-running
// Riverfield HTTP service: the same app runner, prompt enhancer, History, candidate registration,
// ObservationManager and inference queue. This module never implements a second workflow.
import { directorRequestDefaults } from "./director-request.ts";
import type { App } from "./registry.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { ProductionPreAdmissionError, type AutonomyVerdict, type ReservationReconciliation, type RunAdapters, type RunContext, type RunHandle, type RenderResult, type ObservationResult, type ValidationResult } from "./production-run.ts";
import type { ObservationReport, ProductionRunScene } from "./production-types.ts";
import type { FileValue, Values } from "./runner.ts";
import { H3DirectorForMode, planH3 } from "./h3-plan.ts";
import { currentVideoApp } from "./retired-apps.ts";
import { deriveObservedState, propFamily, propState } from "./observed-state.ts";
import { classifyContinuityTransition } from "./continuity-analysis.ts";

type Snapshot = any;
const DEFAULT_PRODUCTION_JOB_TIMEOUT_MS = 48 * 60 * 60 * 1000;

export function productionJobTimeoutMs() {
  const timeout = Number(process.env.RIVERFIELD_PRODUCTION_JOB_TIMEOUT_MS || DEFAULT_PRODUCTION_JOB_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeout) || timeout <= 0)
    throw new Error("RIVERFIELD_PRODUCTION_JOB_TIMEOUT_MS must be a positive timeout in milliseconds.");
  return timeout;
}
const LIVE_REQUEST_TIMEOUT_MS = 60_000;

class LiveServiceError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`LIVE_SERVICE_${status}: ${detail}`);
    this.status = status;
  }
}

export function productionTrackingStatus(message: string) {
  if (/^LIVE_(HISTORY|OBSERVATION)_TIMEOUT:/.test(message)) return "timeout";
  if (/^LIVE_(HISTORY|OBSERVATION)_LOST:/.test(message)) return "lost";
  return "failed";
}
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function stateFixture(map: Record<string, any[]>) {
  const all = Object.values(map).flat();
  const text = all.map((item) => String(item?.description ?? "")).join(" ");
  const wetness = /\bwet\b|damp|soaked/i.test(text) ? "wet" as const : /\bdry\b/i.test(text) ? "dry" as const : "unknown" as const;
  const props: Record<string, "present" | "absent" | "unknown"> = {};
  const propStates: Record<string, string> = {};
  for (const item of [...(map.prop_presence_possession_condition ?? [])]) {
    const description = String(item?.description ?? "");
    const name = propFamily(description);
    if (!name) continue;
    props[name] = /not visible|absent|missing/i.test(description) ? "absent" : "present";
    if (props[name] === "present") propStates[name] = propState(description);
  }
  const location = String((map.location_and_position ?? [])[0]?.description ?? "");
  return { characters: [], ...(location ? { location } : {}), wetness, props, propStates };
}

export type LiveRunAdapterOptions = {
  baseUrl: string; apps?: ReadonlyMap<string, App>; fetchImpl?: typeof fetch; pollMs?: number; maxWaitMs?: number;
  /** Autonomous draft gate supplied by the studio controller. */
  decide?: (context: RunContext) => Promise<AutonomyVerdict>;
  beforeRender?: (context: RunContext, app: string, values: Values) => Promise<(() => void) | undefined>;
  workerRunLost?: (id: string) => Promise<boolean>;
};

export class LiveProductionRunAdapters implements RunAdapters {
  private readonly baseUrl: string;
  private readonly apps?: ReadonlyMap<string, App>;
  private readonly doFetch: typeof fetch;
  private readonly pollMs: number;
  private readonly maxWaitMs: number;
  private readonly beforeRender?: LiveRunAdapterOptions["beforeRender"];
  private readonly workerRunLost?: LiveRunAdapterOptions["workerRunLost"];
  private readonly decideHandler?: (context: RunContext) => Promise<AutonomyVerdict>;
  constructor(options: LiveRunAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apps = options.apps;
    this.doFetch = options.fetchImpl ?? fetch;
    this.pollMs = options.pollMs ?? 800;
    this.maxWaitMs = options.maxWaitMs ?? productionJobTimeoutMs();
    this.decideHandler = options.decide;
    this.beforeRender = options.beforeRender;
    this.workerRunLost = options.workerRunLost;
    if (!Number.isSafeInteger(this.maxWaitMs) || this.maxWaitMs <= 0) throw new RangeError("Invalid production job tracking timeout.");
  }
  async decide(context: RunContext): Promise<AutonomyVerdict> {
    if (!this.decideHandler) throw new Error("LIVE_AUTONOMY_GATE_MISSING: no studio QA gate is configured");
    return this.decideHandler(context);
  }
  private async request(path: string, init?: RequestInit): Promise<any> {
    let response: Response;
    try {
      response = await this.doFetch(`${this.baseUrl}${path}`, { ...init, signal: init?.signal ?? AbortSignal.timeout(LIVE_REQUEST_TIMEOUT_MS) });
    } catch (error) {
      const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
      const detail = [ (error as Error)?.message ?? String(error), cause?.code, cause?.message ].filter(Boolean).join(" / ");
      throw new Error(`LIVE_REQUEST_FAILED ${init?.method ?? "GET"} ${path}: ${detail}`, { cause: error });
    }
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (!response.ok) throw new LiveServiceError(response.status, body?.error || body?.message || String(text).slice(0, 300));
    return body;
  }
  private async snapshot(productionId: string): Promise<Snapshot> { return this.request(`/api/productions/${encodeURIComponent(productionId)}`); }
  private async waitJob(kind: "HISTORY" | "OBSERVATION", id: string): Promise<any> {
    const deadline = Date.now() + this.maxWaitMs;
    const route = kind === "HISTORY" ? "history" : "observation-jobs";
    while (Date.now() < deadline) {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(LIVE_REQUEST_TIMEOUT_MS, deadline - Date.now())));
      let job;
      try {
        job = await this.request(`/api/${route}/${encodeURIComponent(id)}`, { signal });
      } catch (error) {
        if (error instanceof LiveServiceError && error.status === 404) {
          if (kind === "HISTORY" && !(this.workerRunLost && await this.workerRunLost(id))) {
            // A mere 404 does not prove a job never started or is no longer on the worker.
            throw new Error(`LIVE_HISTORY_UNCONFIRMED: Riverfield has no saved job ${id}; verify the queue before retrying.`, { cause: error });
          }
          throw new Error(`LIVE_${kind}_LOST: Riverfield has no saved job ${id}.`, { cause: error });
        }
        if (!signal.aborted) throw error;
      }
      if (job && ["succeeded", "failed", "canceled", "expired"].includes(job.status)) return job;
      if (kind === "HISTORY" && this.workerRunLost && await this.workerRunLost(id))
        throw new Error("WORKER_CRASHED: ComfyUI exited during this render.");
      if (job?.status === "lost") throw new Error(`LIVE_${kind}_LOST: ${job.error?.message || job.error || id}`);
      const remaining = deadline - Date.now();
      if (remaining > 0) await sleep(Math.min(this.pollMs, remaining));
    }
    throw new Error(`LIVE_${kind}_TIMEOUT: Job ${id} could not be confirmed within ${this.maxWaitMs / 1000} seconds. Check the backend queue before resuming.`);
  }
  private async candidateForRun(snapshot: Snapshot, runId: string, sceneId: string): Promise<any | undefined> {
    return Object.values(snapshot.candidates ?? {}).find((candidate: any) => candidate.sourceRunId === runId && candidate.bindings?.some((binding: any) => binding.sceneId === sceneId));
  }
  private async registerCandidate(context: RunContext, historyId: string): Promise<RenderResult> {
    const snapshot = await this.snapshot(context.run.productionId);
    const existing = await this.candidateForRun(snapshot, historyId, context.scene.sceneId);
    if (existing) return { candidateId: existing.id };
    // One candidate per render attempt: a retried scene must never collide with its predecessor.
    const attemptKey = historyId.split("-").at(-1) ?? String(context.scene.attempts);
    const baseId = `run-${context.run.id}-${context.scene.sceneId}-${attemptKey}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    // Long run/scene identifiers must not collide after truncation.
    const candidateId = `${baseId.slice(0, 106)}-${sha256(baseId).slice(0, 12)}`;
    const frames = Math.max(5, Number(context.scene.renderConfig.target_frames) || Math.round(context.scene.targetDurationSeconds * 24));
    const body = {
      id: candidateId, label: `${context.run.title} / ${context.scene.title}`, runId: historyId,
      bindings: [{ id: `${candidateId}-b001`, sceneId: context.scene.sceneId, segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: frames }],
    };
    const result = await this.request(`/api/productions/${encodeURIComponent(context.run.productionId)}/candidates`, {
      method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "production-run-live" }, body: JSON.stringify(body),
    });
    const created = result.candidates?.[candidateId]
      ?? Object.values(result.candidates ?? {}).find((candidate: any) => candidate.sourceRunId === historyId && candidate.bindings?.some((binding: any) => binding.sceneId === context.scene.sceneId))
      ?? (Object.values(result.candidates ?? {}).length === 1 ? Object.values(result.candidates ?? {})[0] : undefined);
    if (!created) throw new Error("LIVE_CANDIDATE_REGISTRATION_FAILED");
    return { candidateId: (created as any).id };
  }
  private scenePrompt(context: RunContext, snapshot: Snapshot): string {
    const scene = context.scene;
    const productionStyle = String(snapshot.production?.style ?? "");
    const prior = scene.renderContext ?? {};
    const stateMap = (value: unknown) => Array.isArray(value) ? value : [];
    const descriptions = (value: unknown) => stateMap(value).map((item: any) => String(item?.description ?? "")).filter(Boolean);
    const compactPrior = prior && Object.keys(prior).length ? {
      priorSceneId: prior.priorSceneId,
      priorCandidateId: prior.priorCandidateId,
      priorObservationId: prior.priorObservationId,
      priorObservationRevision: prior.priorObservationRevision,
      priorObservationSourceHash: prior.priorObservationSourceHash,
      priorObservationSelection: prior.priorObservationSelection,
      effectiveContextHash: prior.effectiveContextHash,
      status: prior.status,
      closing: descriptions((prior.closingState as any)?.location_and_position).slice(0, 3),
      characterAppearance: descriptions((prior.persistentState as any)?.character_identity).slice(0, 6),
      wardrobe: descriptions((prior.persistentState as any)?.wardrobe).slice(0, 6),
      persistentLocation: descriptions((prior.persistentState as any)?.location_and_position).slice(0, 3),
      persistentProps: descriptions((prior.persistentState as any)?.prop_presence_possession_condition).slice(0, 8),
      environmental: descriptions((prior.persistentState as any)?.environmental_state).slice(0, 3),
      observedEvents: stateMap(prior.observedEvents).slice(-8),
      uncertainties: stateMap(prior.uncertainties).slice(0, 8),
      evidenceReferences: stateMap(prior.evidenceReferences).slice(0, 8),
    } : { note: "No prior accepted run-scoped closing state is available." };
    const priorText = JSON.stringify(compactPrior);
    return [
      `Scene objective: ${scene.objective}`,
      `Intended events (intent only, not observed facts): ${scene.intendedEvents.join(" ")}`,
      ...(scene.dialogueRequirements.length ? [`Dialogue requirements (English): ${scene.dialogueRequirements.join(" ")}`] : []),
      ...(productionStyle ? [`Visual style: ${productionStyle}`] : []),
      `Transition requirement: ${scene.intendedTransition}`,
      "Cinematic coverage requirement: use at least three purposeful shot changes in this 15-second scene whenever justified by the action. Favor distinct framing, reaction close-ups, prop inserts, meaningful character movement, expressive anime acting and deliberate comic timing. Do not deliver the entire scene as one static two-shot or two near-identical compositions.",
      ...(scene.props?.length ? [`Prop identities (track state and possession; never invent an asset association): ${scene.props.map((prop) => `${prop.id}: ${prop.label} (${prop.persistence}); ${prop.description}; state=${prop.state}${prop.possession ? `; possession=${prop.possession}` : ""}`).join(" | ")}`] : []),
      ...(scene.voiceRequirements?.length ? [`Voice requirements (include offscreen speakers; do not omit): ${scene.voiceRequirements.map((voice) => `${voice.speaker}${voice.offscreen ? " [offscreen]" : ""}: ${voice.description}`).join(" | ")}`] : []),
      `Run-scoped provisional context from the preceding accepted scene (not canonical): ${priorText}`,
    ].join("\n");
  }
  async renderRequest(context: RunContext): Promise<{ app: string; values: Values; files: Record<string,FileValue> }> {
    const snapshot = await this.snapshot(context.run.productionId);
    return buildProductionRenderRequest(snapshot, context.scene, context.run.productionId, this.apps, this.scenePrompt(context, snapshot));
  }
  async startRender(context: RunContext): Promise<RunHandle<RenderResult>> {
    let prepared: Awaited<ReturnType<LiveProductionRunAdapters["renderRequest"]>>;
    try { prepared = await this.renderRequest(context); }
    catch (error) { throw new ProductionPreAdmissionError(`LIVE_RENDER_PREPARE: ${(error as Error).message}`, { cause: error }); }
    const { app, values, files } = prepared;
    const form = new FormData();
    form.append("request_id",context.requestKey);
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      form.append(key, typeof value === "string" ? value : typeof value === "boolean" ? String(value) : JSON.stringify(value));
    }
    for(const [slot,file] of Object.entries(files)) form.append(slot,new Blob([Buffer.from(file.bytes)],{type:file.type}),file.name);
    const unlock = await this.beforeRender?.(context, app, values);
    let entry;
    try {
      entry = await this.request(`/api/apps/${encodeURIComponent(app)}/run`, {
        method: "POST", headers: { "x-riverfield-actor": "production-run-live" }, body: form,
      });
    } catch (error) {
      unlock?.();
      // A deterministic validation rejection happens before backend admission. A generic 5xx
      // without a pre-admission code is ambiguous and must be reconciled through History.
      if (error instanceof LiveServiceError && (error.status === 400 || error.status === 409 || error.status === 422
        || /REFERENCE_PREFLIGHT|DWD_FROZEN_WORKFLOW_MISMATCH|LIVE_RENDER_PREPARE/.test(error.message)))
        throw new ProductionPreAdmissionError(error.message, { cause: error });
      throw error;
    }
    const result = (async () => {
      try {
        const history = await this.waitJob("HISTORY", entry.id);
        if (history.status !== "succeeded") {
          const code = history.error?.code || (/MEMORY_PRESSURE|WORKER_CRASHED/.exec(history.error?.message || "")?.[0]);
          if (code) throw new Error(`${code}: ${history.error?.message || entry.id}`);
          if (this.workerRunLost && await this.workerRunLost(entry.id)) throw new Error("WORKER_CRASHED: ComfyUI exited during this render.");
          throw new Error(`LIVE_RENDER_${history.status}: ${history.error?.message || history.error || entry.id}`);
        }
        return await this.registerCandidate(context, entry.id);
      } finally { unlock?.(); }
    })();
    void result.catch(() => {});
    return { jobId: entry.id, wait: () => result };
  }
  async reconcileReservation(context: RunContext): Promise<ReservationReconciliation> {
    // The request key is the durable identity for a submission that may have lost its response.
    let entries: any[] = [];
    try {
      const result = await this.request(`/api/history?request_id=${encodeURIComponent(context.requestKey)}`);
      entries = Array.isArray(result?.entries) ? result.entries : [];
    } catch (error) {
      return { state: "ambiguous", reason: `History lookup failed: ${(error as Error).message}` };
    }
    const entry = entries.find((row) => row?.requestKey === context.requestKey) ?? entries[0];
    if (!entry) return { state: "retry", reason: "No durable History entry exists for this request key" };
    const status = String(entry.status ?? "");
    const batch = entry.render?.dwdBatch;
    if (status === "succeeded") {
      const snapshot = await this.snapshot(context.run.productionId);
      const existing = await this.candidateForRun(snapshot, entry.id, context.scene.sceneId);
      if (existing) return { state: "succeeded", jobId: entry.id, candidateId: existing.id };
      const registered = await this.registerCandidate(context, entry.id);
      return { state: "succeeded", jobId: entry.id, candidateId: registered.candidateId };
    }
    if (status === "running" && entry.job) return { state: "submitted", jobId: entry.id };
    // A DWD parent has no direct backend job. Re-submit the same request key: the server either
    // returns the already-active batch or restarts its durable manifest loop and reuses verified
    // completed parts. This is not a pre-admission refund.
    if (batch && ["starting", "queued", "running"].includes(status)) return { state: "resubmit", reason: `History ${entry.id} has a durable batch manifest` };
    if (status === "starting" || status === "queued") return { state: "ambiguous", reason: `History ${entry.id} is ${status} without a job or batch manifest` };
    if (["failed", "canceled", "expired", "lost"].includes(status)) {
      const completed = Number(batch?.completed ?? 0);
      const noWork = !entry.job && !(entry.outputs ?? []).length && completed === 0;
      if (noWork) return { state: "retry", reason: `History ${entry.id} ended ${status} before backend admission` };
      if (completed > 0) return { state: "resubmit", reason: `History ${entry.id} has ${completed} verified completed part(s) to recover` };
      return { state: "terminal", reason: `History ${entry.id} ended ${status}` };
    }
    return { state: "ambiguous", reason: `History ${entry.id} is ${status || "unknown"}` };
  }
  async reconcileRender(jobId: string, context: RunContext): Promise<RenderResult | null> {
    const snapshot = await this.snapshot(context.run.productionId);
    const existing = await this.candidateForRun(snapshot, jobId, context.scene.sceneId);
    if (existing) return { candidateId: existing.id };
    if (this.workerRunLost && await this.workerRunLost(jobId)) throw new Error("WORKER_CRASHED: ComfyUI exited during this render.");
    const history = await this.waitJob("HISTORY", jobId);
    if (history.status !== "succeeded") {
      // A multi-window DWD batch that failed after some windows succeeded is durable. Resubmit
      // the SAME request key: the server reopens the parent, reuses only verified windows and
      // renders the missing/failed ones. A batch with no recoverable window is not retried here.
      const batch = history.render?.dwdBatch;
      if (batch && batch.state === "partial" && Number(batch.completed) > 0 && Number(batch.failed) > 0) {
        const retry = await this.startRender(context);
        return retry.wait();
      }
      return null;
    }
    return this.registerCandidate(context, jobId);
  }
  async startObservation(context: RunContext): Promise<RunHandle<ObservationResult>> {
    if (!context.scene.candidateId) throw new Error("LIVE_OBSERVATION_CANDIDATE_MISSING");
    // The Fast workflow has nine image slots total. Reference sheets occupy slots too;
    // request only the visual frames that fit instead of failing after rendering.
    const observerRefs = context.scene.observerReferenceAssetIds ?? context.scene.referenceAssetIds;
    const visualFrames = context.scene.observationVisualFrames ?? Math.max(1, Math.min(6, 9 - observerRefs.length));
    if (observerRefs.length + visualFrames > 9) throw new Error("LIVE_OBSERVATION_IMAGE_CAPACITY: references plus visual frames exceed nine slots");
    const job = await this.request(`/api/productions/${encodeURIComponent(context.run.productionId)}/observation-jobs`, {
      method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "production-run-live" },
      body: JSON.stringify({ sceneId: context.scene.sceneId, candidateId: context.scene.candidateId,
        ...(context.run.studio?.options.textTasks ? { studio_id: context.run.id } : {}), profile: "fast", bindingIds: undefined, options: { visualFrames, buildMode: context.run.profile === "build", dialogueFree: context.run.studio?.design?.dialogueFree === true }, referenceAssetIds: observerRefs, requestKey: context.requestKey, workspace_observer: context.workspaceObserver }),
    });
    return { jobId: job.id, wait: async () => {
      const done = await this.waitJob("OBSERVATION", job.id);
      if (done.status !== "succeeded" || !done.observationId) throw new Error(`LIVE_OBSERVATION_${done.status}: ${done.error || job.id}`);
      const observations = await this.request(`/api/productions/${encodeURIComponent(context.run.productionId)}/scenes/${encodeURIComponent(context.scene.sceneId)}/observations`);
      const observation = (observations.observations ?? []).find((item: any) => item.id === done.observationId);
      if (!observation?.report) throw new Error("LIVE_OBSERVATION_REPORT_MISSING");
      return { jobId: job.id, observationId: observation.id, report: observation.report as ObservationReport };
    } };
  }
  async reconcileObservation(jobId: string, context: RunContext): Promise<ObservationResult | null> {
    let done;
    try { done = await this.waitJob("OBSERVATION", jobId); }
    catch (error) {
      // The observer cannot outlive a Riverfield web restart. Re-observe the
      // already rendered candidate when its previous observation was lost.
      if (context.run.studio?.options.textTasks && /^LIVE_OBSERVATION_LOST:/.test((error as Error).message)) {
        const retry = await this.startObservation({ ...context, requestKey: `${context.requestKey}:restart:${jobId}` });
        return retry.wait();
      }
      throw error;
    }
    if (done.status !== "succeeded" || !done.observationId) return null;
    const observations = await this.request(`/api/productions/${encodeURIComponent(context.run.productionId)}/scenes/${encodeURIComponent(context.scene.sceneId)}/observations`);
    const observation = (observations.observations ?? []).find((item: any) => item.id === done.observationId);
    if (context.run.studio?.options.textTasks &&
        /Cannot safely release ComfyUI models|invalid JSON|OBSERVER_OUTPUT_INVALID/i.test(observation?.report?.failure?.message || "")) {
      const retry = await this.startObservation({ ...context, requestKey: `${context.requestKey}:release:${jobId}` });
      return retry.wait();
    }
    return observation?.report ? { observationId: observation.id, report: observation.report } : null;
  }
  async validate(context: RunContext): Promise<ValidationResult> {
    if (!context.scene.observationIds.length) return { ok: false, errors: ["No observation is recorded for deterministic validation"] };
    const observations = await this.request(`/api/productions/${encodeURIComponent(context.run.productionId)}/scenes/${encodeURIComponent(context.scene.sceneId)}/observations`);
    const observation = (observations.observations ?? []).find((item: any) => item.id === context.scene.observationIds.at(-1));
    if (!observation?.report) return { ok: false, errors: ["Structured observation is missing"] };
    if (observation.report.failure) return { ok: false, errors: [`Observation incomplete: ${observation.report.failure.stage}: ${observation.report.failure.message}`] };
    const state = deriveObservedState(observation.id, observation.report);
    if (!Object.values(state.opening).flat().length && !Object.values(state.closing).flat().length) return { ok: false, errors: ["Observation has no usable opening or closing evidence"] };
    const prior = context.run.provisionalFacts.filter((fact) => fact.status === "approved").at(-1);
    if (prior) {
      const transition = classifyContinuityTransition(stateFixture(prior.closingState as Record<string, any[]>), stateFixture(state.opening as Record<string, any[]>));
      if (transition.classification === "confirmed_contradiction") return { ok: false, errors: transition.reasons };
      return { ok: true, ...(transition.classification === "insufficient_evidence" ? { errors: transition.reasons.map((reason) => `uncertainty: ${reason}`) } : {}) };
    }
    return { ok: true };
  }
  async startReview(): Promise<RunHandle<any>> { throw new Error("LIVE_SENIOR_REVIEW_NOT_CONFIGURED: reconcile and budget a prepared baseline before enabling Senior Review"); }
  async cancel(jobId: string, context: RunContext): Promise<void> {
    await this.request(`/api/history/${encodeURIComponent(jobId)}/cancel`, { method: "POST" }).catch(async () => {
      await this.request(`/api/observation-jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" }).catch(() => undefined);
    });
  }
}

export function buildProductionRenderRequest(snapshot: Snapshot, scene: ProductionRunScene,
  productionId: string, apps?: ReadonlyMap<string, App>, fallbackPrompt = ""):
  { app: string; values: Values; files: Record<string, FileValue> } {
  const refs = scene.referenceAssetIds.map((assetId) => snapshot.assets?.[assetId]).filter(Boolean);
  if (refs.length !== scene.referenceAssetIds.length) throw new Error("LIVE_REFERENCE_ASSET_MISSING");
  for (const asset of refs) {
    if (!asset.path || !existsSync(asset.path)) throw new Error(`LIVE_REFERENCE_FILE_MISSING: ${asset.id}`);
    if (asset.hash && sha256(readFileSync(asset.path)) !== asset.hash) throw new Error(`LIVE_REFERENCE_HASH_MISMATCH: ${asset.id}`);
  }
  const prompt = String(scene.renderConfig.global_prompt ?? fallbackPrompt);
  if (!prompt.trim()) throw new Error("LIVE_PROMPT_MISSING");
  const targetFrames = Number(scene.renderConfig.target_frames);
  const targetSeconds = Number.isFinite(targetFrames) && targetFrames > 0 ? targetFrames / 24 : scene.targetDurationSeconds;
  // A production planned under a parked engine keeps its scenes; only the engine changes.
  const selectedApp = currentVideoApp(scene.selectedApp);
  const isPi = selectedApp === H3DirectorForMode.fl2va;
  const pureT2V = scene.renderConfig.conditioning === "t2v" || scene.renderConfig.t2v === true;
  // Pure T2V: the reference assets are semantic sources only. No image, endpoint, video or
  // reference-audio file is ever attached, even when the scene names canonical identities.
  const attached = pureT2V || (isPi && !scene.renderConfig.segment_windows) ? [] : refs;
  const windows = scene.renderConfig.segment_windows ?? planH3({
    seconds: targetSeconds, prompts: [prompt], images: attached.map((_, index) => index),
  }).segment_windows;
  if (isPi && scene.renderConfig.requireOpeningFrame) {
    const spec = typeof windows === "string" ? JSON.parse(windows) : windows;
    if (!spec || typeof spec !== "object" || !("windows" in spec) || !Array.isArray(spec.windows) ||
        !spec.windows.length || spec.windows.some((window: { first_frame?: number } | null) => !Number.isInteger(window?.first_frame)))
      throw new Error("Assign an opening frame to every I2V window before rendering.");
  }
  const executionManifest = (Array.isArray(scene.renderConfig.reference_manifest) ? scene.renderConfig.reference_manifest as any[] : [])
    .map((row) => ({ ...row, hash: row.hash ?? snapshot.assets?.[row.assetId]?.hash }));
  const values: Values = {
    ...scene.renderConfig,
    reference_manifest: executionManifest,
    render_profile: scene.profile,
    ...(scene.renderConfig.production_upscale === "none" ? { production_upscale: "" } : {}),
    production_id: productionId,
    production_scene_id: scene.sceneId, global_prompt: prompt, prompt_enhancer: scene.renderConfig.prompt_enhancer !== false, segment_windows: windows,
    // The app input is flex_mode; a ref2va scene that only carries `conditioning` used to fall
    // back to the fl2va default and silently ignore its reference pictures.
    ...(pureT2V ? { pure_t2v: true } : { flex_mode: scene.renderConfig.flex_mode === "fl2va" || scene.renderConfig.conditioning === "fl2va" ? "fl2va" : "ref2va" }),
  };
  const files = Object.fromEntries(attached.map((asset: any, index: number) => [`image${index+1}`, {bytes:new Uint8Array(readFileSync(asset.path)),name:basename(asset.path),type:"image/png"}]));
  const app = apps?.get(selectedApp);
  return { app: selectedApp, values: app ? directorRequestDefaults(app, values) as Values : values, files };
}
