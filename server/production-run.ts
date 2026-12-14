import type { WorkspaceObserver } from "./workspace-observer.ts";
// Durable, resumable production orchestration. The engine owns budget reservations,
// job persistence and state transitions; generation/observation/review work is supplied
// by adapters so the same loop can use the real Riverfield services or mocks in tests.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Candidate, ObservationReport, ProductionRun, ProductionRunBudget, ProductionRunScene } from "./production-types.ts";
import { probeMedia } from "./production-media.ts";
import { nativeH3FrameCount } from "./studio-native.ts";
import type { ProductionStore } from "./production-store.ts";
import { deriveObservedState } from "./observed-state.ts";
import { contextHash, resolveAcceptedObservation } from "./observation-selection.ts";
import { isDeterministicNativeFailure } from "./studio-failure.ts";

export class ProductionRunError extends Error { code: string; constructor(code: string, message: string) { super(message); this.code = code; this.name = code; } }
/** A failure proven to occur before backend admission. It does not consume a GPU render attempt. */
export class ProductionPreAdmissionError extends ProductionRunError {
  constructor(message: string, options?: ErrorOptions) { super("RUN_PRE_ADMISSION_FAILED", message); this.name = "RUN_PRE_ADMISSION_FAILED"; if (options?.cause) this.cause = options.cause; }
}
export type ReservationReconciliation =
  | { state: "retry"; reason?: string }
  | { state: "resubmit"; reason?: string }
  | { state: "submitted"; jobId: string; candidateId?: string }
  | { state: "succeeded"; jobId?: string; candidateId: string }
  | { state: "terminal"; reason: string }
  | { state: "ambiguous"; reason: string };
export type PreparedRender = { revision: number; sceneId: string; values: Record<string, unknown> };
type RunAnalysis = "defer" | WorkspaceObserver;
export type RunContext = { run: ProductionRun; scene: ProductionRunScene; sceneIndex: number; requestKey: string; workspaceObserver?: WorkspaceObserver };
export type RunHandle<T> = { jobId: string; wait(): Promise<T> };
export type RenderResult = { candidateId: string; jobId?: string };
export type ObservationResult = { observationId: string; jobId?: string; report?: ObservationReport; evidenceReferences?: string[] };
export type ReviewResult = { reviewId: string; coverageComplete?: boolean };
export type ValidationResult = { ok: boolean; errors?: string[] };
export type AutonomyVerdict = { action: "accept" | "regenerate" | "stop"; reason?: string; findings?: string[]; /** Bounded prompt repair applied to this scene's windows before it is re-rendered. */ repair?: string };
export type RunAdapters = {
  startRender?(context: RunContext): Promise<RunHandle<RenderResult>>;
  reconcileRender?(jobId: string, context: RunContext): Promise<RenderResult | null>;
  /** Reconcile a durable render reservation that never received a job id. */
  reconcileReservation?(context: RunContext): Promise<ReservationReconciliation | null>;
  startObservation?(context: RunContext): Promise<RunHandle<ObservationResult>>;
  reconcileObservation?(jobId: string, context: RunContext): Promise<ObservationResult | null>;
  validate?(context: RunContext): Promise<ValidationResult>;
  startReview?(context: RunContext): Promise<RunHandle<ReviewResult>>;
  reconcileReview?(jobId: string, context: RunContext): Promise<ReviewResult | null>;
  cancel?(jobId: string, context: RunContext): Promise<void>;
  /** Autonomous draft gate: the studio evaluates evidence-backed QA and accepts or repairs. */
  decide?(context: RunContext): Promise<AutonomyVerdict>;
};

const now = () => new Date().toISOString();
const keyFor = (runId: string, sceneId: string, kind: string, revision = 0) => `run:${runId}:${sceneId}:${kind}:${revision}`;
const clone = <T>(value: T): T => structuredClone(value);
const unique = <T>(values: T[]) => [...new Set(values)];
/** Deterministic technical validation for one native audiovisual clip. No artistic judgement. */
export function nativeClipTechnicalErrors(scene: ProductionRunScene, candidate: Candidate | undefined): string[] {
  if (!candidate) return ["The registered candidate is missing"];
  const errors: string[] = [];
  if (!candidate.sourceRunId) errors.push("The candidate has no source History job");
  if (!candidate.bindings?.some((binding) => binding.sceneId === scene.sceneId)) errors.push(`The candidate is not bound to ${scene.sceneId}`);
  const videos = candidate.outputs.filter((output) => output.type === "video");
  if (videos.length !== 1) errors.push(`Expected exactly one video output, found ${videos.length}`);
  const video = videos[0];
  if (!video) return errors;
  if (!video.path || !existsSync(video.path)) errors.push(`The video file is missing: ${video.path || "(no path)"}`);
  if (video.path && existsSync(video.path) && video.hash) {
    const actual = createHash("sha256").update(readFileSync(video.path)).digest("hex");
    if (actual !== video.hash) errors.push("The video file hash does not match the registered candidate");
  }
  const probe = video.path && existsSync(video.path) ? probeMedia(video.path) : undefined;
  if (!probe?.verified) errors.push("The technical media probe failed");
  if (probe && !probe.audio) errors.push("The clip has no native audio stream");
  const expectedFrames = Number(scene.renderConfig.target_frames) || Math.round(scene.targetDurationSeconds * 24);
  const frames = Number(video.frameCount ?? probe?.frameCount);
  if (!Number.isFinite(frames) || frames !== expectedFrames) errors.push(`Expected ${expectedFrames} video frames, found ${Number.isFinite(frames) ? frames : "none"}`);
  const fps = Number(video.fps ?? probe?.fps);
  if (!Number.isFinite(fps) || Math.abs(fps - 24) > 0.01) errors.push(`Expected 24 fps, found ${Number.isFinite(fps) ? fps : "none"}`);
  const width = Number(video.width ?? probe?.width), height = Number(video.height ?? probe?.height);
  if (!Number.isFinite(width) || width < 640 || !Number.isFinite(height) || height < 352) errors.push("The video dimensions are missing or implausible");
  const duration = Number(video.duration ?? probe?.duration);
  if (Number.isFinite(duration) && Math.abs(duration - expectedFrames / 24) > 0.1) errors.push(`The duration ${duration}s does not match ${expectedFrames} frames at 24 fps`);
  return errors;
}

export function sceneRenderCount(run: ProductionRun, sceneId: string) {
  // Reservations that never reached backend admission are audit records, not GPU attempts.
  const jobs = run.jobs.filter(job => job.sceneId === sceneId && job.kind === "render"
    && (Boolean(job.jobId) || job.status === "submitted" || job.status === "succeeded"));
  return new Set(jobs.map(job => job.jobId || job.requestKey)).size;
}
/** A thrown wait is only terminal when the backend itself reported the job failed. A transport
 * interruption leaves the job submitted, so a resume must reconcile it, not resubmit it. */
const terminalJobFailure = (error: unknown) => /LIVE_[A-Z_]+_failed:/.test(String((error as Error)?.message ?? error));

/** A local HTTP/transport hiccup during a wait. The job is still durable and must be reconciled
 *  on the next drive, never turned into a permanent run failure. */
const TRANSIENT_JOB_ERROR = /fetch failed|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|network|EAI_AGAIN|ETIMEDOUT/i;
const transientJobFailure = (error: unknown) => {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  return TRANSIENT_JOB_ERROR.test(`${(error as Error)?.message ?? error} ${cause?.code ?? ""} ${cause?.message ?? ""}`);
};

/** Append a bounded repair clause to every window prompt of one scene. The clause is additive:
 *  it never rewrites the written action, and it is applied only to the failing scene so the rest
 *  of the episode's accepted renders are preserved. */
export function repairSceneRenderConfig(renderConfig: Record<string, unknown>, guidance: string): Record<string, unknown> {
  const clause = ` Canonical identity check for this take: ${guidance.trim().replace(/\s+/g, " ")}`;
  const raw = renderConfig.segment_windows;
  if (typeof raw !== "string") return { ...renderConfig, global_prompt: `${String(renderConfig.global_prompt ?? "")}${clause}` };
  try {
    const spec = JSON.parse(raw) as { windows?: Array<{ prompt?: string }> };
    if (!Array.isArray(spec.windows)) return renderConfig;
    return { ...renderConfig, segment_windows: JSON.stringify({ ...spec,
      windows: spec.windows.map((window) => ({ ...window, prompt: `${String(window.prompt ?? "")}${clause}` })) }) };
  } catch { return renderConfig; }
}

export class ProductionRunEngine {
  private readonly store: ProductionStore;
  private readonly adapters: RunAdapters;
  private readonly actor = { kind: "agent" as const, id: "production-run-engine" };
  private readonly busy = new Map<string, Promise<ProductionRun>>();

  constructor(store: ProductionStore, adapters: RunAdapters = {}) { this.store = store; this.adapters = adapters; }

  private snapshot(productionId: string) { return this.store.snapshot(productionId); }
  private run(productionId: string, runId: string): ProductionRun {
    const run = (this.snapshot(productionId).productionRuns ?? {})[runId];
    if (!run) throw new ProductionRunError("UNKNOWN_PRODUCTION_RUN", `Unknown production run ${runId}`);
    return run;
  }
  private update(productionId: string, run: ProductionRun, patch: Partial<ProductionRun>, key: string): ProductionRun {
    const next = { ...run, ...patch, revision: run.revision + 1, updatedAt: now() };
    this.store.updateProductionRun(productionId, run.id, patch, this.actor, `${key}:${run.revision}`);
    return { ...next, productionId: run.productionId, id: run.id };
  }

  private startActiveClock(budget: ProductionRunBudget): ProductionRunBudget {
    return budget.activeProductionMinutesUsed !== undefined && !budget.activeProductionStartedAt
      ? { ...budget, activeProductionStartedAt: now() } : budget;
  }
  private settleActiveClock(budget: ProductionRunBudget): ProductionRunBudget {
    if (!budget.activeProductionStartedAt) return budget;
    const elapsedMinutes = Math.max(0, Date.now() - Date.parse(budget.activeProductionStartedAt)) / 60_000;
    return {
      ...budget,
      activeProductionMinutesUsed: Number(((budget.activeProductionMinutesUsed ?? 0) + elapsedMinutes).toFixed(4)),
      activeProductionStartedAt: undefined,
    };
  }
  /** Hard reservation before an expensive call. The updated journal is durable first. */
  private reserve(run: ProductionRun, kind: "render" | "observation" | "comparison" | "senior_review", scene: ProductionRunScene): ProductionRun {
    const budget = clone(run.budget);
    const nowMs = Date.now();
    const started = budget.startedAt ? Date.parse(budget.startedAt) : nowMs;
    if (budget.activeProductionMinutesUsed !== undefined) {
      const activeStart = budget.activeProductionStartedAt ? Date.parse(budget.activeProductionStartedAt) : nowMs;
      const activeMs = budget.activeProductionMinutesUsed * 60_000 + Math.max(0, nowMs - activeStart);
      if (activeMs > budget.wallClockMinutes * 60_000) throw new ProductionRunError("RUN_ACTIVE_BUDGET_EXHAUSTED", "Production run active-production budget exhausted");
    } else if (nowMs - started > budget.wallClockMinutes * 60_000) {
      throw new ProductionRunError("RUN_WALL_CLOCK_EXHAUSTED", "Production run wall-clock budget exhausted");
    }
    if (kind === "render") {
      if (budget.rendersUsed >= budget.maxTotalRenders) throw new ProductionRunError("RUN_BUDGET_RENDER_TOTAL", "Total render budget exhausted");
      if (sceneRenderCount(run, scene.sceneId) >= budget.maxRendersPerScene) throw new ProductionRunError("RUN_BUDGET_RENDER_SCENE", `Render budget exhausted for ${scene.sceneId}`);
      budget.rendersUsed += 1;
      scene.attempts += 1;
      if (scene.renderConfig.prompt_enhancer !== false) {
        if (budget.promptEnhancementsUsed >= budget.maxPromptEnhancements) throw new ProductionRunError("RUN_BUDGET_PROMPT_ENHANCER", "Prompt enhancement budget exhausted");
        budget.promptEnhancementsUsed += 1;
      }
    } else if (kind === "observation") {
      if (budget.observationJobsUsed >= budget.maxObservationJobs) throw new ProductionRunError("RUN_BUDGET_OBSERVATION", "Observation job budget exhausted");
      budget.observationJobsUsed += 1;
    } else if (kind === "comparison") {
      if (budget.comparisonCallsUsed >= budget.maxComparisonCalls) throw new ProductionRunError("RUN_BUDGET_COMPARISON", "Comparison budget exhausted");
      budget.comparisonCallsUsed += 1;
    } else {
      if (budget.seniorReviewBatchesUsed >= budget.maxSeniorReviewBatches) throw new ProductionRunError("RUN_BUDGET_SENIOR", "Senior review batch budget exhausted");
      budget.seniorReviewBatchesUsed += 1;
    }
    const reserved = { sceneId: scene.sceneId, kind, jobId: "", requestKey: keyFor(run.id, scene.sceneId, kind, scene.attempts), status: "reserved" as const, reservedAt: now() };
    return this.update(run.productionId, run, { budget, jobs: [...run.jobs, reserved], scenePlan: run.scenePlan.map((item) => item.sceneId === scene.sceneId ? scene : item) }, `run:${run.id}:reserve:${kind}:${scene.sceneId}:${scene.attempts}`);
  }
  private markJob(run: ProductionRun, sceneId: string, kind: string, status: ProductionRun["jobs"][number]["status"], jobId: string): ProductionRun {
    const pending = this.findPending(run, sceneId, kind);
    if (!pending || (pending.jobId && pending.jobId !== jobId)) return run;
    const jobs = run.jobs.map(job => job.requestKey === pending.requestKey ? { ...job, status, jobId } : job);
    return this.update(run.productionId, run, { jobs }, `run:${run.id}:job:${kind}:${sceneId}:${status}:${jobId}`);
  }
  private findPending(run: ProductionRun, sceneId: string, kind: string) { return [...run.jobs].reverse().find((job) => job.sceneId === sceneId && job.kind === kind && (job.status === "reserved" || job.status === "submitted")); }
  private markScene(run: ProductionRun, index: number, patch: Partial<ProductionRunScene>): ProductionRun {
    const plan = run.scenePlan.map((scene, i) => i === index ? { ...scene, ...patch } : scene);
    return this.update(run.productionId, run, { scenePlan: plan }, `run:${run.id}:scene:${index}:${patch.status ?? "update"}`);
  }

  private async locked(productionId: string, runId: string, action: () => Promise<ProductionRun>): Promise<ProductionRun> {
    const key = `${productionId}:${runId}`;
    if (this.busy.has(key)) throw new ProductionRunError("RUN_CONCURRENT", "A start/resume operation is already active for this run");
    const operation = action();
    this.busy.set(key, operation);
    try { return await operation; } finally { this.busy.delete(key); }
  }
  previewRender(productionId: string, runId: string): RunContext | null {
    const run = this.run(productionId, runId);
    let sceneIndex = run.currentSceneIndex;
    while (["approved", "skipped"].includes(run.scenePlan[sceneIndex]?.status)) sceneIndex += 1;
    const scene = run.scenePlan[sceneIndex];
    if (!scene || scene.status !== "planned" || scene.reuseCandidateId || this.findPending(run, scene.sceneId, "render")) return null;
    return { run, scene:{...scene,renderContext:this.renderContext(run,sceneIndex)},sceneIndex,requestKey:keyFor(runId,scene.sceneId,"render",scene.attempts+1) };
  }
  private checkPrepared(run: ProductionRun, prepared?: PreparedRender) {
    if(prepared && (run.revision!==prepared.revision || this.previewRender(run.productionId, run.id)?.scene.sceneId!==prepared.sceneId))
      throw new ProductionRunError("WORKSPACE_PROMPT_STALE","The production changed after prompt preparation. Prepare the current scene again.");
  }
  async start(productionId: string, runId: string, prepared?: PreparedRender, analysis?: RunAnalysis): Promise<ProductionRun> {
    return this.locked(productionId, runId, () => this.startUnlocked(productionId, runId, prepared, analysis));
  }
  private async startUnlocked(productionId: string, runId: string, prepared?: PreparedRender, analysis?: RunAnalysis): Promise<ProductionRun> {
    let run = this.run(productionId, runId);
    this.checkPrepared(run, prepared);
    if (["canceled", "completed"].includes(run.status)) throw new ProductionRunError("RUN_NOT_RESUMABLE", `Run ${runId} is ${run.status}`);
    if (run.status === "prepared") run = this.update(productionId, run, { status: "running", stage: "render", budget: this.startActiveClock({ ...run.budget, startedAt: run.budget.startedAt ?? now() }) }, `run:${run.id}:start`);
    return this.advance(productionId, run.id, prepared, analysis);
  }
  async resume(productionId: string, runId: string, prepared?: PreparedRender, analysis?: RunAnalysis): Promise<ProductionRun> {
    return this.locked(productionId, runId, () => this.resumeUnlocked(productionId, runId, prepared, analysis));
  }
  private async resumeUnlocked(productionId: string, runId: string, prepared?: PreparedRender, analysis?: RunAnalysis): Promise<ProductionRun> {
    let run = this.run(productionId, runId);
    this.checkPrepared(run, prepared);
    if (run.status === "awaiting_human") throw new ProductionRunError("RUN_AWAITING_HUMAN", "A human decision is required before resuming");
    if (!["paused", "running", "prepared"].includes(run.status)) throw new ProductionRunError("RUN_NOT_RESUMABLE", `Run ${runId} is ${run.status}`);
    // A scene parked at the human checkpoint is decided, never resumed behind the operator's back.
    // Without this a concurrent resume turns a QA stop into a running run that can never advance.
    if (run.status === "paused" && run.scenePlan[run.currentSceneIndex]?.status === "awaiting_human") return run;
    if (run.status !== "running") run = this.update(productionId, run, { status: "running", budget: this.startActiveClock(run.budget) }, `run:${run.id}:resume`);
    return this.advance(productionId, run.id, prepared, analysis);
  }
  async pause(productionId: string, runId: string): Promise<ProductionRun> {
    const run = this.run(productionId, runId);
    if (["completed", "canceled"].includes(run.status)) throw new ProductionRunError("RUN_NOT_PAUSABLE", `Run ${runId} is ${run.status}`);
    return this.update(productionId, run, { status: "paused", budget: this.settleActiveClock(run.budget) }, `run:${run.id}:pause`);
  }
  async cancel(productionId: string, runId: string): Promise<ProductionRun> {
    const run = this.run(productionId, runId);
    for (const job of run.jobs.filter((item) => ["reserved", "submitted"].includes(item.status) && item.jobId)) {
      await this.adapters.cancel?.(job.jobId, { run, scene: run.scenePlan.find((scene) => scene.sceneId === job.sceneId)!, sceneIndex: run.currentSceneIndex, requestKey: job.requestKey });
    }
    return this.update(productionId, run, { status: "canceled", stage: "awaiting_human", budget: this.settleActiveClock(run.budget) }, `run:${run.id}:cancel`);
  }
  async decide(productionId: string, runId: string, sceneId: string, decision: "approved" | "rejected" | "replace" | "reuse", note = "", observationId?: string, actor: "human" | "studio" = "human"): Promise<ProductionRun> {
    let run = this.run(productionId, runId);
    const index = run.scenePlan.findIndex((scene) => scene.sceneId === sceneId);
    if (index < 0) throw new ProductionRunError("UNKNOWN_RUN_SCENE", `Unknown scene ${sceneId}`);
    const current = run.scenePlan[index];
    // Native clips have no observation checkpoint. Their approval is the registered media plus
    // the deterministic validation already recorded; there is no artistic QA ledger to satisfy.
    if (run.studio?.options.creative === "native" && (decision === "approved" || decision === "reuse")) {
      if (!current.candidateId || !current.validation?.ok || !this.snapshot(productionId).candidates[current.candidateId])
        throw new ProductionRunError("RUN_DECISION_NOT_READY", "Native approval requires the registered candidate and technical validation");
      run = this.markScene(run, index, { status: "approved" });
      run = { ...run, decisions: [...run.decisions, { id: `decision-${Date.now()}`, sceneId, decision, note, actor, at: now() }] };
      this.store.recordProductionRunDecision(productionId, runId, { sceneId, decision, note, actor }, this.actor, `run:${runId}:decision:${sceneId}:${decision}:${actor}`);
      const next = this.run(productionId, runId);
      return this.update(productionId, next, {
        currentSceneIndex: index + 1,
        status: index + 1 >= next.scenePlan.length ? "completed" : "running",
        stage: index + 1 >= next.scenePlan.length ? "completed" : "next_scene",
      }, `run:${next.id}:approve-native:${sceneId}`);
    }
    if ((decision === "approved" || decision === "reuse") && !(
      current.status === "awaiting_human" && current.candidateId && current.observationIds.length &&
      current.validation?.ok && this.snapshot(productionId).candidates[current.candidateId] &&
      this.snapshot(productionId).observations[current.observationIds.at(-1)!]?.report
    )) throw new ProductionRunError("RUN_DECISION_NOT_READY", "Approval requires the current scene candidate, structured observation and completed deterministic validation at the human checkpoint");
    if (index !== run.currentSceneIndex) throw new ProductionRunError("RUN_DECISION_OUT_OF_ORDER", "Human decisions must follow the current ordered scene checkpoint");
    const accepted = decision === "approved" || decision === "reuse"
      ? resolveAcceptedObservation(this.snapshot(productionId), current, observationId) : undefined;
    if (decision === "approved" || decision === "reuse") {
      run = this.markScene(run, index, {
        status: "approved",
        acceptedObservation: {
          observationId: accepted!.observation.id, revision: accepted!.revision, sourceHash: accepted!.sourceHash,
          selection: accepted!.selection, selectedAt: now(), selectedBy: actor,
        },
      });
    } else if (decision === "rejected") run = this.markScene(run, index, { status: "rejected" });
    else run = this.markScene(run, index, { status: "planned", attempts: current.attempts + 1 });
    run = { ...run, decisions: [...run.decisions, { id: `decision-${Date.now()}`, sceneId, decision, note, actor, at: now() }] };
    this.store.recordProductionRunDecision(productionId, runId, { sceneId, decision, note, actor }, this.actor, `run:${runId}:decision:${sceneId}:${decision}:${actor}`);
    run = this.run(productionId, runId);
    if (decision === "approved" || decision === "reuse") {
      const state = deriveObservedState(accepted!.observation.id, accepted!.report);
      const acceptedText = Object.values(state.closing).flat().map((item) => item.description).filter(Boolean).join("; ") || "No observed closing state.";
      const acceptedEvidence = [...new Set([
        ...state.boundaryEvidence.opening.map((item) => `${accepted!.observation.id}:${item.id}`),
        ...state.boundaryEvidence.closing.map((item) => `${accepted!.observation.id}:${item.id}`),
        ...state.events.flatMap((item) => item.evidenceReferences),
      ])];
      run = this.update(productionId, run, {
        currentSceneIndex: index + 1, status: index + 1 >= run.scenePlan.length ? "completed" : "running",
        stage: index + 1 >= run.scenePlan.length ? "completed" : "next_scene",
        budget: this.startActiveClock(run.budget),
        provisionalFacts: run.provisionalFacts.map((fact) => fact.sceneId === sceneId ? {
          ...fact, status: "approved", sourceObservationId: accepted!.observation.id, sourceObservationHash: accepted!.sourceHash,
          previousSourceObservationId: fact.sourceObservationId === accepted!.observation.id ? fact.previousSourceObservationId : fact.sourceObservationId,
          revision: accepted!.revision, text: acceptedText, openingState: state.opening, closingState: state.closing,
          observedEvents: state.events.map((event) => event.description), evidenceReferences: acceptedEvidence,
          uncertainties: [...new Set([...(accepted!.report.uncertainties ?? []), ...state.unknownBoundaryConditions])],
        } : fact),
      }, `run:${run.id}:approve:${sceneId}`);
      return run;
    }
    // Rejection/replacement invalidates downstream provisional assumptions, never media.
    const invalidated = new Set(run.scenePlan.slice(index + 1).map((scene) => scene.sceneId));
    const invalidatedFacts = new Set(run.scenePlan.slice(index).map((scene) => scene.sceneId));
    run = this.update(productionId, run, {
      status: "paused", stage: "awaiting_human",
      scenePlan: run.scenePlan.map((scene, i) => i > index && invalidated.has(scene.sceneId) ? { ...scene, status: "stale" } : scene),
      provisionalFacts: run.provisionalFacts.map((fact) => invalidatedFacts.has(fact.sceneId) ? { ...fact, status: "invalidated" } : fact),
      errors: [...run.errors, ...(invalidated.size ? [`Invalidated provisional assumptions in: ${[...invalidated].join(", ")}`] : [])],
    }, `run:${run.id}:invalidate:${sceneId}`);
    return run;
  }

  async advance(productionId: string, runId: string, prepared?: PreparedRender, analysis?: RunAnalysis): Promise<ProductionRun> {
    try {
      return await this.advanceRunning(productionId, runId, prepared, analysis);
    } catch (error) {
      const run = this.run(productionId, runId);
      if (run.status !== "running") return run;
      if (/WORKER_CRASHED|LIVE_HISTORY_LOST:/.test((error as Error).message)) return this.pauseInterruptedRender(run, error as Error, false);
      // Let the controller's bounded transient retry reconcile the still-submitted job.
      if (transientJobFailure(error)) throw error;
      return this.fail(productionId, run, error as Error);
    }
  }

  private async advanceRunning(productionId: string, runId: string, prepared?: PreparedRender, analysis?: RunAnalysis): Promise<ProductionRun> {
    let run = this.run(productionId, runId);
    if (run.status !== "running") return run;
    let preAdmissionRetries = 0;
    for (let guard = 0; guard < 64; guard += 1) {
      const index = run.currentSceneIndex;
      let scene = run.scenePlan[index];
      if (!scene) {
        run = this.update(productionId, run, { status: "completed", stage: "completed" }, `run:${run.id}:complete`);
        return run;
      }
      if (scene.status === "approved" || scene.status === "skipped") {
        run = this.update(productionId, run, { currentSceneIndex: index + 1, stage: "next_scene" }, `run:${run.id}:next:${index}`);
        continue;
      }
      if (scene.status === "awaiting_human") return run;
      let reservedNow = false;
      if (scene.status === "planned") {
        let renderContext: Record<string, unknown>;
        try { renderContext = this.renderContext(run, index); }
        catch (error) { return this.fail(productionId, run, error as Error); }
        run = this.markScene(run, index, {
          renderContext,
          ...(typeof renderContext.effectiveContextHash === "string" ? { renderContextHash: renderContext.effectiveContextHash } : {}),
        });
        scene = run.scenePlan[index];
        if (scene.reuseCandidateId) {
          const reused = this.snapshot(productionId).candidates[scene.reuseCandidateId];
          if (!reused) return this.fail(productionId, run, new ProductionRunError("RUN_INVALID_CANDIDATE_ADOPTION", `Candidate ${scene.reuseCandidateId} does not exist`));
          run = this.markScene(run, index, { status: scene.observationIds.length ? "observed" : "candidate_registered", candidateId: reused.id });
          continue;
        }
        const pending = this.findPending(run, scene.sceneId, "render");
        if (pending?.jobId) {
          if (!this.adapters.reconcileRender) return this.fail(productionId, run, new ProductionRunError("RUN_RECONCILE_UNAVAILABLE", "A pending render exists but no reconciliation adapter is configured"));
          const result = await this.adapters.reconcileRender(pending.jobId, { run, scene, sceneIndex: index, requestKey: pending.requestKey });
          if (!result) return this.fail(productionId, run, new ProductionRunError("RUN_JOB_NOT_FOUND", `Render job ${pending.jobId} cannot be reconciled; refusing duplicate submission`));
          run = this.markJob(run, scene.sceneId, "render", "succeeded", pending.jobId);
          run = this.markScene(run, index, { status: "candidate_registered", candidateId: result.candidateId });
          continue;
        }
        if (pending && !pending.jobId) {
          if (!this.adapters.reconcileReservation) return this.fail(productionId, run, new ProductionRunError("RUN_RESERVED_WITHOUT_JOB", "A render reservation has no durable job id; refusing to submit a duplicate"));
          let reconciled: ReservationReconciliation | null;
          try { reconciled = await this.adapters.reconcileReservation({ run, scene, sceneIndex: index, requestKey: pending.requestKey }); }
          catch (error) { return this.fail(productionId, run, error as Error); }
          if (!reconciled) return this.fail(productionId, run, new ProductionRunError("RUN_SUBMISSION_AMBIGUOUS", "The render reservation has no job id and its submission state could not be reconciled; refusing a duplicate submission"));
          if (reconciled.state === "retry") {
            const retryError = new ProductionRunError("RUN_PRE_ADMISSION_RETRY", reconciled.reason ?? "The previous submission definitely did not reach backend admission");
            if (preAdmissionRetries >= 1) return this.releasePreAdmissionReservation(run, scene, retryError);
            preAdmissionRetries += 1;
            run = this.releasePreAdmissionReservation(run, scene, retryError, false);
            scene = run.scenePlan[index];
            continue;
          } else if (reconciled.state === "resubmit") {
            // The durable batch exists (possibly with verified parts) but has no live
            // orchestrator. Reuse this exact reservation and submit the same request key.
            reservedNow = true;
          } else if (reconciled.state === "submitted") {
            run = this.markJob(run, scene.sceneId, "render", "submitted", reconciled.jobId);
            run = this.markScene(run, index, { status: "rendering", jobIds: unique([...scene.jobIds, reconciled.jobId]) });
            continue;
          } else if (reconciled.state === "succeeded") {
            run = this.markJob(run, scene.sceneId, "render", "succeeded", reconciled.jobId ?? pending.requestKey);
            run = this.markScene(run, index, { status: "candidate_registered", candidateId: reconciled.candidateId });
            continue;
          } else if (reconciled.state === "terminal") {
            return this.fail(productionId, run, new ProductionRunError("RUN_RENDER_TERMINAL", reconciled.reason));
          } else {
            return this.fail(productionId, run, new ProductionRunError("RUN_SUBMISSION_AMBIGUOUS", reconciled.reason));
          }
        }
        try { run = this.reserve(run, "render", scene); reservedNow = true; } catch (error) { return this.fail(productionId, run, error as Error); }
      }
      if (scene.status === "rendering" || scene.status === "planned") {
        const pending = this.findPending(run, scene.sceneId, "render");
        if (pending?.jobId) {
          if (!this.adapters.reconcileRender) return this.fail(productionId, run, new ProductionRunError("RUN_RECONCILE_UNAVAILABLE", "A pending render exists but no reconciliation adapter is configured"));
          const result = await this.adapters.reconcileRender(pending.jobId, { run, scene, sceneIndex: index, requestKey: pending.requestKey });
          if (!result) return this.fail(productionId, run, new ProductionRunError("RUN_JOB_NOT_FOUND", `Render job ${pending.jobId} cannot be reconciled; refusing duplicate submission`));
          run = this.markJob(run, scene.sceneId, "render", "succeeded", pending.jobId);
          run = this.markScene(run, index, { status: "candidate_registered", candidateId: result.candidateId });
          continue;
        }
        if (pending && !pending.jobId && !reservedNow) return this.fail(productionId, run, new ProductionRunError("RUN_RESERVED_WITHOUT_JOB", "A render reservation has no durable job id; refusing to submit a duplicate"));
        if (!this.adapters.startRender) return this.fail(productionId, run, new ProductionRunError("RUN_RENDER_ADAPTER_MISSING", "No render adapter configured"));
        const renderConfig = prepared?.sceneId === scene.sceneId ? { ...scene.renderConfig, ...prepared.values } : scene.renderConfig;
        let handle;
        try {
          handle = await this.adapters.startRender({ run, scene: { ...scene, renderConfig, status: "rendering" }, sceneIndex: index, requestKey: keyFor(run.id, scene.sceneId, "render", scene.attempts) });
        } catch (error) {
          const current = this.run(productionId, run.id);
          if (current.status !== "running") return current;
          if (error instanceof ProductionPreAdmissionError || /REFERENCE_PREFLIGHT|LIVE_RENDER_PREPARE|DWD_FROZEN_WORKFLOW_MISMATCH|NATIVE_PROMPT_CONTRACT_INVALID/.test((error as Error).message)) {
            // A deterministic prompt/reference contract error will fail identically on every
            // retry. Park it immediately and keep the reservation as audit evidence. Only an
            // ambiguous pre-admission failure gets one bounded retry.
            if (isDeterministicNativeFailure((error as Error).message))
              return this.releasePreAdmissionReservation(current, current.scenePlan[index], error as Error, true);
            if (preAdmissionRetries >= 1) return this.releasePreAdmissionReservation(current, current.scenePlan[index], error as Error);
            preAdmissionRetries += 1;
            run = this.releasePreAdmissionReservation(current, current.scenePlan[index], error as Error, false);
            scene = run.scenePlan[index];
            continue;
          }
          if (/MEMORY_PRESSURE|WORKER_CRASHED|RENDER_ADMISSION_UNAVAILABLE/.test((error as Error).message))
            return this.pauseInterruptedRender(current, error as Error, true);
          return this.fail(productionId, current, error as Error);
        }
        run = this.markJob(run, scene.sceneId, "render", "submitted", handle.jobId);
        run = this.markScene(run, index, { status: "rendering", jobIds: unique([...scene.jobIds, handle.jobId]) });
        let result: Awaited<ReturnType<typeof handle.wait>>;
        try { result = await handle.wait(); }
        catch (error) {
          // A terminal render failure must not stay "submitted": a resume would treat it as an
          // unreconcilable duplicate. A transport interruption keeps the job for reconciliation.
          if (/MEMORY_PRESSURE|WORKER_CRASHED|LIVE_HISTORY_LOST:/.test((error as Error).message))
            return this.pauseInterruptedRender(this.run(productionId, run.id), error as Error, false);
          if (terminalJobFailure(error)) run = this.markJob(run, scene.sceneId, "render", "failed", handle.jobId);
          // A transport failure is not a render verdict: keep the job submitted and let the
          // controller retry/reconcile it instead of parking the whole episode.
          if (transientJobFailure(error)) throw error;
          return this.fail(productionId, run, error as Error);
        }
        const afterRender = this.run(productionId, run.id);
        if (afterRender.status !== "running") return afterRender;
        run = this.markJob(run, scene.sceneId, "render", "succeeded", handle.jobId);
        run = this.markScene(run, index, { status: "candidate_registered", candidateId: result.candidateId });
        continue;
      }
      if (scene.status === "candidate_registered") {
        // The native creative path validates the registered media technically and never runs the
        // artistic observation/comparison/QA architecture. Candidate registration already probes
        // the output bytes; no creative defect loop is part of this architecture.
        if (run.studio?.options.creative === "native") {
          const candidate = scene.candidateId ? this.snapshot(productionId).candidates[scene.candidateId] : undefined;
          const video = candidate?.outputs.find((output) => output.type === "video");
          const probe = video?.path && existsSync(video.path) ? probeMedia(video.path) : undefined;
          const actualFrames = Number(video?.frameCount ?? probe?.frameCount);
          const expectedFrames = Number(scene.renderConfig.target_frames) || Math.round(scene.targetDurationSeconds * 24);
          if (Number.isInteger(actualFrames) && actualFrames !== expectedFrames && nativeH3FrameCount(expectedFrames) === actualFrames) {
            const seconds = actualFrames / 24;
            const scenePlan = run.scenePlan.map((row, i) => i === index ? { ...row, targetDurationSeconds: seconds,
              renderConfig: { ...row.renderConfig, target_frames: actualFrames } } : row);
            const scenes = run.studio?.scenes.map((row, i) => i === index ? { ...row, targetSeconds: seconds, windowSeconds: [seconds] } : row);
            run = this.update(productionId, run, { scenePlan, ...(run.studio && scenes ? { studio: { ...run.studio, scenes } } : {}) },
              `run:${run.id}:native-frame-grid:${scene.sceneId}:${actualFrames}`);
            scene = run.scenePlan[index];
          }
          const errors = nativeClipTechnicalErrors(scene, candidate);
          if (errors.length) return this.fail(productionId, run, new ProductionRunError("RUN_TECHNICAL_VALIDATION_FAILED", errors.join("; ")));
          run = this.markScene(run, index, { status: "validated", validation: { ok: true, errors: [], at: now() } });
          continue;
        }
        if (!scene.observationIds.length) {
          if (analysis === "defer") return this.update(productionId, run, {
            status: "paused", stage: "observation", budget: this.settleActiveClock(run.budget),
          }, `run:${run.id}:workspace-observation:${scene.sceneId}`);
          const pending = this.findPending(run, scene.sceneId, "observation");
          if (pending?.jobId) {
            if (!this.adapters.reconcileObservation) return this.fail(productionId, run, new ProductionRunError("RUN_RECONCILE_UNAVAILABLE", "A pending observation exists but no reconciliation adapter is configured"));
            const result = await this.adapters.reconcileObservation(pending.jobId, { run, scene, sceneIndex: index, requestKey: pending.requestKey });
            if (!result) return this.fail(productionId, run, new ProductionRunError("RUN_JOB_NOT_FOUND", `Observation job ${pending.jobId} cannot be reconciled; refusing duplicate submission`));
            const recoveredJobId = result.jobId;
            if (recoveredJobId && recoveredJobId !== pending.jobId) {
              const jobs = run.jobs.map(job => job.requestKey === pending.requestKey
                ? { ...job, status: "succeeded" as const, jobId: recoveredJobId } : job);
              run = this.update(productionId, run, { jobs }, `run:${run.id}:observation-reconciled:${recoveredJobId}`);
            } else run = this.markJob(run, scene.sceneId, "observation", "succeeded", pending.jobId);
            if (!result.report) return this.fail(productionId, run, new ProductionRunError("RUN_OBSERVATION_REPORT_MISSING", "Observation returned no structured report; provisional state is not created"));
            run = this.markScene(run, index, { status: "observed", observationIds: [result.observationId], ...(result.report.failure ? { errors: [...scene.errors, `Observation incomplete: ${result.report.failure.stage}: ${result.report.failure.message}`] } : {}) });
            run = this.addProvisional(run, scene.sceneId, result);
            continue;
          }
          if (pending && !pending.jobId) return this.fail(productionId, run, new ProductionRunError("RUN_RESERVED_WITHOUT_JOB", "An observation reservation has no durable job id; refusing to submit a duplicate"));
          const observerRefs = scene.observerReferenceAssetIds ?? scene.referenceAssetIds;
          const observerFrames = scene.observationVisualFrames ?? Math.max(1, Math.min(6, 9 - observerRefs.length));
          if (observerRefs.length + observerFrames > 9) return this.fail(productionId, run, new ProductionRunError("RUN_OBSERVATION_IMAGE_BUDGET", `${observerFrames} evidence frames plus ${observerRefs.length} observer references exceed the nine-image workflow capacity; resolve the budget before reserving the observation`));
          const comparisonAlreadyReserved = run.jobs.some((job) => job.sceneId === scene.sceneId && job.kind === "comparison" && ["reserved", "submitted", "succeeded"].includes(job.status));
          if (!comparisonAlreadyReserved) {
            try { run = this.reserve(run, "comparison", scene); } catch (error) { return this.fail(productionId, run, error as Error); }
          }
          try { run = this.reserve(run, "observation", scene); } catch (error) { return this.fail(productionId, run, error as Error); }
          if (!this.adapters.startObservation) return this.fail(productionId, run, new ProductionRunError("RUN_OBSERVATION_ADAPTER_MISSING", "No observation adapter configured"));
          const handle = await this.adapters.startObservation({ run, scene, sceneIndex: index, requestKey: keyFor(run.id, scene.sceneId, "observation", scene.attempts), workspaceObserver: analysis });
          run = this.markJob(run, scene.sceneId, "observation", "submitted", handle.jobId);
          run = this.markScene(run, index, { jobIds: unique([...scene.jobIds, handle.jobId]) });
          let result: Awaited<ReturnType<typeof handle.wait>>;
          try { result = await handle.wait(); }
          catch (error) {
            if (terminalJobFailure(error)) run = this.markJob(run, scene.sceneId, "observation", "failed", handle.jobId);
            if (transientJobFailure(error)) throw error;
            return this.fail(productionId, run, error as Error);
          }
          const afterObservation = this.run(productionId, run.id);
          if (afterObservation.status !== "running") return afterObservation;
          run = this.markJob(run, scene.sceneId, "observation", "succeeded", handle.jobId);
          if (!result.report) return this.fail(productionId, run, new ProductionRunError("RUN_OBSERVATION_REPORT_MISSING", "Observation returned no structured report; provisional state is not created"));
          run = this.markScene(run, index, { status: "observed", observationIds: [result.observationId], ...(result.report.failure ? { errors: [...scene.errors, `Observation incomplete: ${result.report.failure.stage}: ${result.report.failure.message}`] } : {}) });
          run = this.addProvisional(run, scene.sceneId, result);
          continue;
        }
        run = this.markScene(run, index, { status: "observed" });
        continue;
      }
      if (scene.status === "observed") {
        if (!this.adapters.validate) return this.fail(productionId, run, new ProductionRunError("RUN_VALIDATION_ADAPTER_MISSING", "Deterministic validation adapter is required"));
        const validation = await this.adapters.validate({ run, scene, sceneIndex: index, requestKey: keyFor(run.id, scene.sceneId, "validation") });
        if (!validation.ok) return this.fail(productionId, run, new ProductionRunError("RUN_DETERMINISTIC_VALIDATION_FAILED", (validation.errors ?? []).join("; ") || "Deterministic validation failed"));
        run = this.markScene(run, index, { status: "validated", validation: { ok: true, errors: validation.errors ?? [], at: now() } });
        continue;
      }
      if (scene.status === "validated") {
        if (run.autonomy === "draft") {
          // One autonomous scene per advance call: the studio controller updates its progress,
          // records the QA ledger, and resumes. A stop keeps every artifact and media file.
          run = this.markScene(run, index, { status: "awaiting_human" });
          run = this.update(productionId, run, { stage: "deterministic_validation" }, `run:${run.id}:autonomy-check:${scene.sceneId}`);
          if (!this.adapters.decide) return this.fail(productionId, run, new ProductionRunError("RUN_AUTONOMY_GATE_MISSING", "An autonomous draft needs a QA decision adapter"));
          let verdict: AutonomyVerdict;
          try { verdict = await this.adapters.decide({ run, scene: run.scenePlan[index], sceneIndex: index, requestKey: keyFor(run.id, scene.sceneId, "qa", scene.attempts) }); }
          catch (error) { return this.fail(productionId, run, error as Error); }
          if (verdict.action === "accept") {
            run = await this.decide(productionId, runId, scene.sceneId, "approved", verdict.reason ?? "autonomous draft acceptance after evidence-backed QA", undefined, "studio");
            return run;
          }
          if (verdict.action === "regenerate") {
            const repair = verdict.repair?.trim();
            run = this.update(productionId, run, {
              scenePlan: run.scenePlan.map((item, i) => i === index ? {
                ...item, status: "planned", candidateId: undefined, observationIds: [], continuityReviewIds: [],
                ...(repair ? { renderConfig: repairSceneRenderConfig(item.renderConfig, repair) } : {}),
                validation: undefined, errors: [...item.errors, verdict.reason ?? "QA requested a targeted regeneration"],
              } : item),
              provisionalFacts: run.provisionalFacts.map((fact) => fact.sceneId === scene.sceneId ? { ...fact, status: "invalidated" } : fact),
              stage: "render", budget: this.settleActiveClock(run.budget),
            }, `run:${run.id}:autonomy-regenerate:${scene.sceneId}:${scene.attempts}`);
            return run;
          }
          run = this.update(productionId, run, {
            status: "paused", stage: "awaiting_human", budget: this.settleActiveClock(run.budget),
            errors: [...run.errors, verdict.reason ?? `QA could not accept ${scene.sceneId}`],
          }, `run:${run.id}:autonomy-stop:${scene.sceneId}`);
          return run;
        }
        if (scene.seniorReview === true && run.budget.seniorReviewBatchesUsed < run.budget.maxSeniorReviewBatches && this.adapters.startReview) {
          try { run = this.reserve(run, "senior_review", scene); } catch (error) { return this.fail(productionId, run, error as Error); }
          const handle = await this.adapters.startReview({ run, scene, sceneIndex: index, requestKey: keyFor(run.id, scene.sceneId, "review", scene.attempts) });
          run = this.markJob(run, scene.sceneId, "senior_review", "submitted", handle.jobId);
          let result: Awaited<ReturnType<typeof handle.wait>>;
          try { result = await handle.wait(); }
          catch (error) {
            if (terminalJobFailure(error)) run = this.markJob(run, scene.sceneId, "senior_review", "failed", handle.jobId);
            if (transientJobFailure(error)) throw error;
            return this.fail(productionId, run, error as Error);
          }
          const afterReview = this.run(productionId, run.id);
          if (afterReview.status !== "running") return afterReview;
          run = this.markJob(run, scene.sceneId, "senior_review", "succeeded", handle.jobId);
          run = this.markScene(run, index, { status: "awaiting_human", continuityReviewIds: unique([...scene.continuityReviewIds, result.reviewId]), ...(result.coverageComplete === false ? { errors: [...scene.errors, "Senior review coverage is incomplete; no automatic acceptance."] } : {}) });
        } else {
          run = this.markScene(run, index, { status: "awaiting_human" });
        }
        run = this.update(productionId, run, { status: "awaiting_human", stage: "awaiting_human", budget: this.settleActiveClock(run.budget) }, `run:${run.id}:awaiting:${scene.sceneId}`);
        return run;
      }
      return run;
    }
    return this.fail(productionId, run, new ProductionRunError("RUN_LOOP_LIMIT", "Production run exceeded its transition guard"));
  }
  private renderContext(run: ProductionRun, sceneIndex: number): Record<string, unknown> {
    // Native clips have explicit creative continuity and ordered reference images. They have no
    // artistic observation, so the legacy observation-based closing state is not available and
    // must not be required. Use only durable native information: the preceding approved clip,
    // its candidate and technical validation, and the creative plan's continuity note.
    if (run.studio?.options.creative === "native") return this.nativeRenderContext(run, sceneIndex);
    const prior = [...run.scenePlan.slice(0, sceneIndex)].reverse().find((scene) => scene.status === "approved");
    if (!prior) return { priorScene: null, canonical: false, note: "No accepted run-scoped closing state before this scene." };
    const accepted = resolveAcceptedObservation(this.snapshot(run.productionId), prior);
    const state = deriveObservedState(accepted.observation.id, accepted.report);
    const body = {
      priorSceneId: prior.sceneId,
      priorCandidateId: prior.candidateId ?? null,
      priorObservationId: accepted.observation.id,
      priorObservationRevision: accepted.revision,
      priorObservationSourceHash: accepted.sourceHash,
      priorObservationSelection: accepted.selection,
      status: "run-provisional-not-canonical",
      closingState: state.closing,
      persistentState: state.persistent,
      observedEvents: state.events.map((event) => event.description),
      uncertainties: [...new Set([...(accepted.report.uncertainties ?? []), ...state.unknownBoundaryConditions])],
      evidenceReferences: [...new Set([
        ...state.boundaryEvidence.opening.map((item) => `${accepted.observation.id}:${item.id}`),
        ...state.boundaryEvidence.closing.map((item) => `${accepted.observation.id}:${item.id}`),
        ...state.events.flatMap((item) => item.evidenceReferences),
      ])],
    };
    const effectiveContextHash = contextHash(body);
    return { ...body, effectiveContextHash };
  }
  /** Explicit native context: no observation, no provisional facts, no fabricated evidence. */
  private nativeRenderContext(run: ProductionRun, sceneIndex: number): Record<string, unknown> {
    const priorIndex = [...run.scenePlan.slice(0, sceneIndex)].map((scene, index) => ({ scene, index }))
      .reverse().find((row) => row.scene.status === "approved");
    if (!priorIndex) return { architecture: "native", priorScene: null, canonical: false,
      note: "No approved native clip precedes this one; continuity comes from the creative clip plan." };
    const { scene: prior, index } = priorIndex;
    const studioScene = run.studio?.scenes.find((scene) => scene.id === prior.sceneId);
    const priorClip = run.studio?.creativePlan?.clips[index];
    const currentClip = run.studio?.creativePlan?.clips[sceneIndex];
    const body = {
      architecture: "native" as const,
      priorSceneId: prior.sceneId,
      priorCandidateId: prior.candidateId ?? null,
      priorSceneApproved: true,
      priorTechnicalValidation: prior.validation?.ok === true,
      priorClipTitle: studioScene?.title ?? priorClip?.title ?? null,
      priorDurationSeconds: prior.targetDurationSeconds,
      continuity: currentClip?.continuity ?? null,
      status: "native-approved-clip",
      note: "Native continuity comes from the creative clip plan, canonical identities and accepted media. No artistic observation is required.",
    };
    return { ...body, effectiveContextHash: contextHash(body) };
  }

  private addProvisional(run: ProductionRun, sceneId: string, result: ObservationResult): ProductionRun {
    const scene = run.scenePlan.find((item) => item.sceneId === sceneId);
    if (!scene) return run;
    if (!result.report) return this.update(run.productionId, run, { errors: [...run.errors, `Observation ${result.observationId} has no structured report; provisional facts were not created.`] }, `run:${run.id}:provisional-missing:${sceneId}`);
    const state = deriveObservedState(result.observationId, result.report);
    const text = Object.values(state.closing).flat().map((item) => item.description).filter(Boolean).join("; ") || "No observed closing state.";
    const dialogue = (result.report.dialogue?.utterances ?? []).map((utterance) => utterance.text);
    const evidence = [...new Set([...state.boundaryEvidence.opening.map((item) => `${result.observationId}:${item.id}`), ...state.boundaryEvidence.closing.map((item) => `${result.observationId}:${item.id}`), ...state.events.flatMap((item) => item.evidenceReferences)])];
    return this.update(run.productionId, run, { provisionalFacts: [...run.provisionalFacts, {
      id: `provisional-${sceneId}-${result.observationId}`, sceneId, text, intent: [...scene.intendedEvents],
      openingState: state.opening, closingState: state.closing, observedEvents: state.events.map((event) => event.description),
      dialogueAlignment: dialogue, uncertainties: [...new Set([...(result.report.uncertainties ?? []), ...state.unknownBoundaryConditions])],
      sourceObservationId: result.observationId, sourceObservationHash: result.report.sourceOutputHash, evidenceReferences: evidence, revision: result.report.reportVersion, status: "provisional",
    }] }, `run:${run.id}:provisional:${sceneId}`);
  }
  /** Resolve a reservation proven not to have reached backend admission. The attempt and render
   *  budget are refunded; a failed no-job audit row remains in the job ledger. */
  private releasePreAdmissionReservation(run: ProductionRun, scene: ProductionRunScene, error: Error, pause = true): ProductionRun {
    const pending = [...run.jobs].reverse().find((job) => job.sceneId === scene.sceneId && job.kind === "render"
      && job.status === "reserved" && !job.jobId);
    const jobs = pending
      ? run.jobs.map((job) => job === pending ? { ...job, status: "failed" as const, error: error.message } : job)
      : run.jobs;
    const refundEnhancer = scene.renderConfig.prompt_enhancer !== false && Boolean(pending);
    const nextScene = { ...scene, status: "planned" as const, attempts: Math.max(0, scene.attempts - (pending ? 1 : 0)) };
    const budget = { ...run.budget,
      rendersUsed: Math.max(0, run.budget.rendersUsed - (pending ? 1 : 0)),
      promptEnhancementsUsed: Math.max(0, run.budget.promptEnhancementsUsed - (refundEnhancer ? 1 : 0)) };
    return this.update(run.productionId, run, {
      status: pause ? "paused" : "running", stage: pause ? "awaiting_human" : "render",
      jobs,
      scenePlan: run.scenePlan.map((row) => row.sceneId === scene.sceneId ? nextScene : row),
      budget: pause ? this.settleActiveClock(budget) : budget,
      errors: [...run.errors, error.message],
    }, `run:${run.id}:pre-admission-failed:${scene.sceneId}:${run.revision}`);
  }

  private pauseInterruptedRender(run: ProductionRun, error: Error, beforeSubmission: boolean): ProductionRun {
    if (run.status !== "running") return run;
    const scene = run.scenePlan[run.currentSceneIndex];
    if (!scene) return this.fail(run.productionId, run, error);
    const key = keyFor(run.id, scene.sceneId, "render", scene.attempts);
    const jobs = beforeSubmission
      ? run.jobs.map(job => job.requestKey === key && job.status === "reserved" && !job.jobId
        ? { ...job, status: "failed" as const, error: error.message } : job)
      : run.jobs.map(job => job.requestKey === key ? { ...job, status: "failed" as const, error: error.message } : job);
    const undone = beforeSubmission
      ? run.jobs.filter(job => job.requestKey === key && job.status === "reserved" && !job.jobId).length : 0;
    const nextScene = { ...scene, status: "planned" as const,
      ...(beforeSubmission ? { attempts: Math.max(0, scene.attempts - undone) } : {}) };
    return this.update(run.productionId, run, {
      status: "paused", stage: "render", jobs,
      scenePlan: run.scenePlan.map((row, i) => i === run.currentSceneIndex ? nextScene : row),
      budget: this.settleActiveClock({ ...run.budget, rendersUsed: Math.max(0, run.budget.rendersUsed - undone),
        promptEnhancementsUsed: Math.max(0, run.budget.promptEnhancementsUsed - (scene.renderConfig.prompt_enhancer !== false ? undone : 0)) }),
      errors: [...run.errors, error.message],
    }, `run:${run.id}:render-paused:${run.revision}`);
  }

  private fail(productionId: string, run: ProductionRun, error: Error): ProductionRun {
    return this.update(productionId, run, { status: "paused", stage: "awaiting_human", budget: this.settleActiveClock(run.budget), errors: [...run.errors, error.message] }, `run:${run.id}:fail:${Date.now()}`);
  }
}
