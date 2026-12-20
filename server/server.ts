import { checkedProductionScope, productionAssetInput, productionImageValues, productionSlug, type ProductionAssetScope, type RenderProductionScope } from "./production-assets.ts";
import { archiveProductionOutputs } from "./production-output.ts";
import { studioTextTasks, taskFile } from "./studio-text-tasks.ts";
import { REFERENCE_PROMPT_VERSION, referenceEligibility, referencePlan, referenceStyleText, styleProfile, type ReferenceJob } from "./studio-reference-plan.ts";
import { nativeIdentityAuthority, nativeReferenceRole, nativeReferenceView } from "./studio-native.ts";
import { acceptedReferenceSource, isEstablishingJob, rejectedReferenceCandidates, reinspectedQa } from "./reference-identity.ts";
import { referenceStatusOverlay } from "./studio-status.ts";
import { referenceAttemptPlan, resolveReferenceParents } from "./reference-execution.ts";
import { designPrompt, parseProductionDesign, type StudioDesign } from "./studio-design.ts";
import { adjudicateDesignFindings, blockingDesignFindings, designQaPrompt, designRegressionFindings, designRepairPrompt, deterministicDesignFindings, mergeDesignFindings, parseDesignQa, type DesignFinding, type DesignReviewStep } from "./studio-design-qa.ts";
import { verifyReferenceExecution } from "./studio-references.ts";
import { auditNativeProductionReadiness } from "./studio-readiness.ts";
import { referenceIdentityProblem, referencePlaceHead } from "./native-prompt-contract.ts";
import { adoptionCandidates, commitReferenceReplacement, finalizeReferenceActivation, nativeRecoveryPlan, referenceRepairProposal } from "./studio-recovery.ts";
import { referenceQaAcceptance } from "./reference-qa.ts";
import { comfyWorkerStaysResident } from "./comfy-mode.ts";
import { directorRequestDefaults } from "./director-request.ts";
import { resolutionFor } from "../web/js/render-profile.js";
import { assertTrustedReferences } from "./asset-audit.ts";
// @ts-ignore Shared browser/server mode resolver.
import { H3_ENDPOINT_CAPACITY, directorConditioningMode, endpointInput, libraryImageSlot } from "../web/js/director-mode.js";
import { directorWriterMedia, directorWriterMode } from "./director-writer-media.ts";
import { validateWorkspaceObserver } from "./workspace-observer.ts";
// Minimal HTTP API for the web UI. Node's built-in http plus the Fetch API types; no framework.
//   GET    /api/apps                         catalog (what the UI needs to draw cards and forms)
//   GET    /api/apps/:id/workflow            the app's ComfyUI workflow in API format, as a download (open it in ComfyUI)
//   POST   /api/apps/:id/run                 multipart form: one field per input id, optional "preset"
//                                            → 202 with the history entry; the run continues in the background
//   GET    /api/history[?app=id]             every run started here, newest first (out/history/)
//   GET    /api/history/:id                  one run, with live progress while it is going
//   GET    /api/history/:id/files/:file      its inputs and outputs (byte ranges)
//   GET    /api/history/:id/preview          the latest live preview frame, when the backend sends them
//   POST   /api/history/:id/cancel           ask the backend to stop it
//   DELETE /api/history/:id                  forget it (and its files)
//   GET    /api/gpu[?device=1]               is the backend warm? (never wakes it; device=1 adds VRAM in use, only when warm)
//   POST   /api/gpu/wake                     start the GPU container now, while you prepare inputs
//   POST   /api/gpu/restart                  stop and relaunch the managed ComfyUI worker
//   GET    /api/gpu/workspace                managed worker state (running, parked, port)
//   GET    /api/jobs/:id[/outputs/:oid]      raw SDK job view (kept for scripts)
//   GET    /api/flags                        lab examples marked "mediocre" from the UI (lab/flags.json)
//   POST   /api/flags                        JSON { key, mediocre, note? }: mark or unmark one example
//   GET    /api/directors/:app               durable Director project (timeline + media metadata)
//   PUT    /api/directors/:app               save a Director's editable values
//   POST   /api/directors/:app/media/:slot   store one picture/clip/sound for that timeline
//   DELETE /api/directors/:app/media/:slot   remove it
// Everything else is served from web/ when it exists (with byte ranges, so videos seek everywhere).
// Hosted (server/guard.ts): RIVERFIELD_PASSCODE closes every route behind a passcode, RIVERFIELD_MAX_RUNS_PER_DAY and
// RIVERFIELD_MAX_ACTIVE cap the runs (429 past them), lab marks become read-only and uploads are capped at
// RIVERFIELD_MAX_UPLOAD_MB, and each visitor sees only their own runs. Hosted or not, requests from other sites are
// refused (guard.ts foreign()). RIVERFIELD_OUT moves out/ (history, the run count), RIVERFIELD_HOST the listening address.
// web/examples/ holds one example per app, written by lab/publish.py; /api/apps carries it along.
import { validateWorkspaceWriter, validateWriterReferences, writeWorkspaceCompletion, writeWorkspacePrompt, writerHash, validateWorkspaceImages, resolveNativeWriter, nativeDialogueLines, plainDirectorDraft, type WorkspaceWriter, type WriterReceipt } from "./workspace-writer.ts";
import { HalogenRuntime } from "./halogen-runtime.ts";
import { compactWriterReceipt, hasNativeVideo, localPromptEnhancerEligible, localPromptFamilyEnabled, localWriterCacheKey, localWriterEnabled, resolveLocalWriter, type LocalWriterReceipt } from "./local-writer.ts";
import { acquireTextPhase } from "./text-phase.ts";
import { createLocalObserverComplete, type ObserverCapability } from "./local-observer.ts";
import { assertStudioHalogen, createLocalStudioComplete, createLocalStudioText } from "./local-studio.ts";
import { REFERENCE_QA_SYSTEM, REFERENCE_QA_ESTABLISH_SYSTEM, REFERENCE_DERIVATIVE_QA_SYSTEM } from "./reference-qa-prompts.ts";
import { ltxCorrection, writerOutputProblems } from "./output-contracts.ts";
import { qwen4Profile, qwen4RequestParameters } from "./qwen4-quality.ts";
import { imageTextBranch, imageTextEnabled, imageTextOutput, imageTextPrompt, rewireImageTextBranch, toggleRequested, type ImageTextBranch } from "./image-text-branches.ts";
import { applyH3OptimizedGraph, createH3OptimizedPlan, h3OptimizedProfile, h3OptimizedProfileSelected, shouldApplyH3OptimizedProfile, verifyH3OptimizedGraph, verifyH3OptimizedRuntime, type H3OptimizedPlan } from "./h3-optimized-profile.ts";
import { extractRequiredDialogue, validateDialogueContract } from "./dialogue-contract.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, normalize } from "node:path";
import { loadRegistry, repoRoot, isFileInput, type App } from "./registry.ts";
import { applyInputs, explainSubmitError, InputError, isFileValue, resolveValues, Runner, type FileValue, type Values } from "./runner.ts";
import { MAX_WRITER_CHUNK, DEFAULT_WRITER_CHUNK, verifyWriterAssembly, writerChunk, writerModes, writerSystemPrompt } from "./prompt-writer.ts";
import { History, replayableRequest, type Entry } from "./history.ts";
import { DirectorStore } from "./director-store.ts";
import { Flags } from "./flags.ts";
import { DOOR_HTML, foreign, Guard, plainHttpToIp } from "./guard.ts";
import { InferenceQueue } from "./inference-queue.ts";
import { RiverfieldAgent } from "./agent.ts";
import { exportConversation } from "./agent-export.ts";
import { StudioMcp } from "./agent-mcp.ts";
import { discoverModels } from "./model-discovery.ts";
import { build as studioMcpServer } from "../mcp/server.ts";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {MediaTools, command, imageThumb, probe, videoPoster, type AssemblyAudio, type AssemblyAudioTrack} from "./media.ts";
import {NativeRuntime} from "./native-runtime.ts";
import {complete,type Provider} from "./agent-providers.ts";
import {projectTool} from "./agent-project.ts";
import {askTool} from "./production.ts";
import {inputErrorBody} from "./input-error.ts";
import { guardH3Values, isH3App, MAX_VOICE_REFERENCE_SECONDS } from "./h3-prompt-guard.ts";
import {defaultDirectorForm} from "./director-form.ts";
import {directorBatchInput,planDirectorBatches,directorDurations,planDirectorSegments,directorPromptMode,validatePromptPlan} from "./h3-plan.ts";
import { segmentRewriteBrief } from "./director-brief.ts";
import { dialogueBriefBlock, extractDialogueMetadata, type DialogueMetadata } from "./dialogue-metadata.ts";
import { DirectorPlanStore, planSummary, valuesFromPlan, type DirectorPlanInput } from "./plan-store.ts";
import { ProductionStore, ProductionError, type CreateAssetBuildInput, type CreateEpisodeInput, type CreateSceneInput, type CreateSeasonInput, type IndexAssetInput, type ProposeCanonInput, type RegisterCandidateInput, type RegisterObservationInput } from "./production-store.ts";
import { buildProductionContext } from "./production-context.ts";
import { hashFile, probeMedia, productionMediaRoots, resolveMediaPath } from "./production-media.ts";
import { LOCKED_BLOCK_KINDS, type Actor, type ProductionSnapshot } from "./production-types.ts";
import { ObservationManager, type StartObservationInput } from "./observation.ts";
import { chooseObserverRoute, parseObserverMode } from "./observer-routing.ts";
import { runSeniorContinuityReview } from "./continuity-supervisor.ts";
import { buildRunQaExpectations, evaluateObservationReport } from "./run-qa.ts";
import { ProductionRunEngine } from "./production-run.ts";
import { LiveProductionRunAdapters, productionJobTimeoutMs, productionTrackingStatus } from "./production-run-live.ts";
import { WorkspaceProduction, workspaceFingerprint, verifyWorkspaceGraph, verifyWorkspaceReferences, workspacePreparationPreview, workspacePromptHashes } from "./workspace-production.ts";
import { planProductionRun } from "./production-run-plan.ts";
import { StudioService } from "./studio.ts";
import { ObservationError } from "./observation-evidence.ts";
import { BackendLogTap, summarizeDiagnostics, type DiagnosticEvent } from "./dwd-diagnostics.ts";
import { applyChild, batchSummary, batchWorkflowHash, canReuseAssembly, frozenWorkflowMismatch, gttTotalMb, manifestFromChildren, memoryPressure, partCompatibilityKey,
  pressureLevel, readManifest, reconcileManifest, sampleResources, summarizeResources, verifyAssembly, writeManifest,
  type DwdBatchManifest, type DwdBatchPart, type DwdBatchReference, type DwdChildEntry, type DwdMedia,
  type ResourceSample } from "./dwd-batch.ts";
import { DEFAULT_OBSERVER_MODEL_ID, discoverObserverModels, observerModel } from "./observer-models.ts";
import { createObserverApp } from "./observer-app.ts";
import { LOCKED_BLOCK_ANALYSIS_PROMPT_VERSION, LOCKED_BLOCK_ANALYSIS_VERSION, analysisAssetKind, analysisCacheMatches, analyzeAsset, analyzeAssetsIntoStore, blockIdentityFor, type AnalysisComplete, type AnalysableKind } from "./locked-block-analysis.ts";
import { ensureLockedBlocks, needsLockedBlockInitialization, type EnsureLockedBlocksResult, type LockedBlocksPolicy } from "./locked-block-init.ts";
import { LOCKED_BLOCK_PROTOCOL_VERSION, activeBlocks, applyLockedBlocks, blockLine, collectNovelIdentities, composeLockedPrompt, enforcePureT2V, isPureT2V, makeLockedBlock, missingIdentities, staleOverlay, type LockedBlockReport, type LockedSelection } from "./locked-blocks.ts";
import { OBSERVER_PROFILES } from "./observer-profiles.ts";
import { P6_REFERENCE_WARNING, applyAssetCorrections, auditAssetCatalogue, buildAssetCorrectionBatch, readAssetCorrectionApplications, readAssetCorrectionDecisions, recordAssetCorrectionDecision } from "./asset-audit.ts";
import {parseNativeHelp,speculativeTypes} from "./native-options.ts";
import {productionRequestFromPreview,renderMetadataFor,renderProfileCapability} from "./render-profile.ts";
import {checkRiverFlashExecutionAvailability, closeAllRiverFlashJobs, finalizeRiverFlashReceipt, forgetRiverFlashJob, isRiverFlashApp, nativeRiverFlashJob, resolveRiverFlashExecution, riverFlashAppReadiness, riverFlashDetailedProbe, RIVERFLASH_ADAPTER_VERSION, RIVERFLASH_PINNED_REVISION, startRiverFlashJob, type RiverFlashExecutionPlan} from "./riverflash-backend.ts";
import { compileExplicitBatcher, compileH3Prompt, compilerReadiness, COMPILER_IMPLEMENTATION, COMPILER_MODEL, COMPILER_VERSION, PromptCompilationError, type CompilationRequest, type CompilerReference, type ExplicitBatcherCompilationInput } from "./superprompt-compiler.ts";
import { h3CompilerFrames, h3CompilerInput, h3CompilerMode, h3CompilerReferences, h3ExplicitBatcherAvailable, h3ProductionPlan, h3SuperpromptRequested, h3SuperpromptToggleAvailable, isH3CompilerApp, parseBatchBriefs, promptCompilerContractForApp, promptCompilerDiscovery, type H3ProductionPlan } from "./prompt-compilers.ts";
import { buildDurationContract, contractForOutput, durationContractFailure, type DurationPolicy } from "./duration-contract.ts";

const root = repoRoot();
const INTERNAL_SECRET = process.env.RIVERFIELD_INTERNAL_SECRET || process.env.RIVERFIELD_TOKEN || "riverfield-local-internal";
const INTERNAL_TRANSPORT_FIELDS = ["__riverfield_execution_only", "__riverfield_prompt_b64", "__riverfield_creative_brief", "__riverfield_reference_manifest", "__riverfield_audio_duration_policy"];
const isTrustedInternal = (req: IncomingMessage) => String(req.headers["x-riverfield-internal"] || "") === INTERNAL_SECRET;
const isTrustedMcp = (req: IncomingMessage) => isTrustedInternal(req) && String(req.headers["x-riverfield-mcp"] || "") === "1";
type PendingCompilation = {
  promptInputId: string;
  request: CompilationRequest;
  images: FileValue[];
  /** Additive: present when the SuperPrompt toggle is on. The ONE compilation yields every
   *  ordered segment prompt; the orchestrator then renders each segment independently. */
  production?: H3ProductionPlan;
  /** Additive: present for explicit SimplePromptBatcher production — the caller's manual shared
   *  prepend, ordered scene briefs (one per line) and optional append. When present the
   *  SuperDirector is bypassed completely and compileExplicitBatcher runs instead. */
  explicitBatcher?: ExplicitBatcherCompilationInput;
};
const { apps, problems } = loadRegistry(root);
for (const p of problems.filter((x) => x.severity === "error")) console.error(`[registry] ${p.app}: ${p.message}`);
const byId = new Map(apps.map((a) => [a.id, a]));
/** Registry facts used to validate a production plan; no workflow or model data leaves the server. */
const studioApps = () => [...byId.values()].map(a => ({ id: a.id, name: a.name, section: a.section, status: a.status,
  inputs: a.inputs.map(i => ({ id: i.id, type: i.type, options: i.options?.map(o => ({ value: o.value })) })) }));

// VRAM verdicts from tools/catalog.py (optional: the UI just shows less without it)
type VramRow = { id: string; whole_gb: number; largest_phase_gb: number; verdict_24gb: string; measured_peak_gb: number | null };
const vramFile = join(root, "docs", "vram-map.json");
const vram = new Map<string, VramRow>(
  existsSync(vramFile) ? (JSON.parse(readFileSync(vramFile, "utf-8")).apps as VramRow[]).map((r) => [r.id, r]) : [],
);
let runner: Runner | null = null;
const getRunner = () => (runner ??= new Runner());
const inference = new InferenceQueue();
const runControllers = new Map<string, AbortController>();
type PromptJob = {
  id: string; appId: string; status: "running" | "succeeded" | "failed";
  values?: Values; error?: string; progress: { done: number; total: number };
  startedAt: string; finishedAt?: string;
  /** Native writer evidence and why ComfyUI was used instead, when it was. */
  writer?: LocalWriterReceipt[]; fallbackReason?: string;
};
const promptJobs = new Map<string, PromptJob>();

type LockedAnalysisJob = {
  id: string;
  productionId: string;
  assetIds: string[];
  model: string;
  force: boolean;
  status: "queued" | "running" | "succeeded" | "partial" | "failed" | "canceled";
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress: { done: number; total: number; assetId?: string };
  results: Array<Record<string, unknown>>;
  warnings: string[];
  error?: string;
  requestKey: string;
};
const lockedAnalysisJobs = new Map<string, LockedAnalysisJob>();
const lockedAnalysisControllers = new Map<string, AbortController>();
const publicAnalysisJob = (job: LockedAnalysisJob) => ({
  ...job,
  results: job.results.map((item) => {
    const block = item.block as { key?: string; status?: string } | undefined;
    const { block: _block, ...rest } = item;
    return { ...rest, ...(block?.key ? { key: block.key, blockStatus: block.status } : {}) };
  }),
});
/** The observer's isolated completion: native Halogen when configured, otherwise the
 *  installed ComfyUI observer graph. A configured Halogen failure is reported, never hidden. */
async function observerTextComplete(observer: App, values: Record<string, unknown>, signal: AbortSignal | undefined, capability: ObserverCapability): Promise<{ text: string }> {
  const local = createLocalObserverComplete({ halogen, runner: getRunner(), capability });
  if (!local)
    throw new Error(`HALOGEN_REQUIRED: the native ${capability} observer is unavailable (flag or writer disabled). Legacy ComfyUI observers are not a fallback.`);
  return local(values, signal);
}

/** The existing studio-writer app is the authority for every mode prompt. The local adapter
 *  only replaces its backend when the Studio family's validation gate is enabled. */
async function studioWriterText(mode: string, prompt: string, maxTokens?: number, model?: string): Promise<string> {
  const app = byId.get("studio-writer");
  if (!app) throw new InputError("studio-writer is not installed");
  assertStudioHalogen(halogen);
  const local = createLocalStudioComplete({ halogen, runner: getRunner(), app });
  const result = await local({ mode: mode as import("./studio-writer.ts").StudioWriteMode, prompt, ...(maxTokens ? { maxTokens } : {}), ...(model ? { model } : {}) });
  return result.text;
}

function startLockedAnalysisJob(productionId: string, input: { assetIds: string[]; kind?: AnalysableKind; blockId?: string; model?: string; force?: boolean; requestKey?: string }): LockedAnalysisJob {
  const model = observerModel(String(input.model ?? "").trim() || DEFAULT_OBSERVER_MODEL_ID);
  const requestKey = input.requestKey || `locked-analysis:${productionId}:${[...input.assetIds].sort().join(",")}:${model.id}:${input.force ? 1 : 0}`;
  for (const job of lockedAnalysisJobs.values())
    if (job.requestKey === requestKey && !["failed", "canceled"].includes(job.status)) return job;
  const id = `lbjob-${randomUUID()}`;
  const job: LockedAnalysisJob = {
    id, productionId, assetIds: input.assetIds, model: model.id, force: input.force === true,
    status: "queued", createdAt: new Date().toISOString(), progress: { done: 0, total: input.assetIds.length },
    results: [], warnings: [], requestKey,
  };
  lockedAnalysisJobs.set(id, job);
  const controller = new AbortController();
  lockedAnalysisControllers.set(id, controller);
  void (async () => {
    job.status = "running";
    job.startedAt = new Date().toISOString();
    try {
      const observer = createObserverApp(model);
      const complete: AnalysisComplete = (values, signal) => observerTextComplete(observer, values, signal, "asset");
      const analysis = await analyzeAssetsIntoStore({
        productions, productionId, assetIds: job.assetIds, ...(input.kind ? { kind: input.kind } : {}),
        ...(input.blockId ? { blockId: input.blockId } : {}),
        model: model.id, complete, force: job.force, signal: controller.signal,
        onProgress: (done, total, assetId) => { job.progress = { done, total, assetId }; },
      });
      job.results = analysis.results as unknown as Array<Record<string, unknown>>;
      job.warnings = analysis.warnings;
      const errors = analysis.results.filter((item) => item.error);
      job.status = controller.signal.aborted ? "canceled" : errors.length ? (analysis.results.some((item) => !item.error) ? "partial" : "failed") : "succeeded";
      if (errors.length) job.error = `${errors.length}/${analysis.results.length} asset(s) failed: ${errors.map((item) => item.assetId).join(", ")}`;
    } catch (error) {
      job.status = controller.signal.aborted ? "canceled" : "failed";
      job.error = controller.signal.aborted ? "Canceled by the user; completed blocks are retained." : (error as Error).message;
    } finally {
      job.finishedAt = new Date().toISOString();
      lockedAnalysisControllers.delete(id);
    }
  })();
  return job;
}
const draftsAllowed = process.env.RIVERFIELD_DRAFTS === "1";
const outDir = process.env.RIVERFIELD_OUT || join(root, "out");
const guard = Guard.fromEnv(join(outDir, "limits.json"));
const maxUploadMb = Number(process.env.RIVERFIELD_MAX_UPLOAD_MB || (guard.hosted ? 100 : 0));
const host = process.env.RIVERFIELD_HOST || "127.0.0.1";
const origins = {
  loopbackOnly: ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host),
  allowedHosts: (process.env.RIVERFIELD_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
};

// the backend scales to zero 10 minutes after its last request (infra/modal_app.py scaledown_window).
// lastContact only moves on real work (a run, a wake): status checks must not keep the GPU alive.
const WARM_MS = 9 * 60 * 1000;
let lastContact = 0;
let waking: { since: number; error?: string } | null = null;
const contact = () => { lastContact = Date.now(); };
const history = new History(join(outDir, "history"), {
  onContact: contact,
  appInfo: (id) => {
    const app = apps.find((a) => a.id === id);
    if (!app) return undefined;
    const graph = app.graph ?? {};
    return { outputs: app.outputs.map((o) => o.node), nodes: Object.keys(graph).length, classOf: (n) => graph[n]?.class_type ?? null };
  },
  frames: (jobId, signal) => {
    const native = nativeRiverFlashJob(jobId);
    return native ? native.frames(signal) : getRunner().frames(jobId, signal);
  },
  recheck: async (jobId) => nativeRiverFlashJob(jobId) ?? await getRunner().jobs().get(jobId),
});
const flags = new Flags(join(root, "lab", "flags.json"), apps);
const directors = new DirectorStore(outDir, byId);
const productions = new ProductionStore(outDir, { mediaRoots: productionMediaRoots(outDir) });
const plans = new DirectorPlanStore(outDir);
let observationManager: ObservationManager | null = null;
const snapshotAsset = (snap: ProductionSnapshot, assetId: string) => snap.assets[assetId];
let productionRunEngine: ProductionRunEngine | null = null;
const liveProductionRuns = () => new LiveProductionRunAdapters({ baseUrl: studioURL, apps: byId });
const productionRuns = () => productionRunEngine ??= new ProductionRunEngine(productions, liveProductionRuns());
const workspaceProduction = new WorkspaceProduction(outDir);
const usesWorkspaceEnhancer = (app: App | undefined, value: unknown) =>
  !!app?.inputs.some(field => field.id === "prompt_enhancer") && value !== false;
const observations = () => observationManager ??= new ObservationManager({
  outDir, productions, inference: inference.run, runner: getRunner(),
  mediaRoots: productionMediaRoots(outDir), whisperApp: byId.get("whisper-turbo"),
  localComplete: async (values, signal) => {
    const complete = createLocalObserverComplete({ halogen, runner: getRunner(), capability: "visual" });
    if (!complete) throw new Error("The native Halogen visual observer is disabled.");
    return complete(values, signal);
  },
  localComparisonComplete: async (values, signal) => {
    const complete = createLocalObserverComplete({ halogen, runner: getRunner(), capability: "comparison" });
    if (!complete) throw new Error("The native Halogen comparison observer is disabled.");
    return complete(values, signal);
  },
});
const studioURL=`http://127.0.0.1:${process.env.PORT||3000}`;
const mcpURL=process.env.RIVERFIELD_AGENT_MCP_URL||`${studioURL}/mcp`;
const native=new NativeRuntime(join(outDir,"native-runtime"));
const nativeLoads=new Set<AbortController>();
const halogen=new HalogenRuntime();
const prepareNative=async(p:Provider,signal:AbortSignal)=>{
  if(!p.runtimeProfile){await native.unload();return p;}
  const profile=native.get(p.runtimeProfile!);
  if(native.status().phase!=="ready"||native.status().profile!==profile.id){
    if(process.env.COMFY_BASE_URL&&["127.0.0.1","localhost","[::1]"].includes(new URL(process.env.COMFY_BASE_URL).hostname))await getRunner().release(signal);
  }
  return {...p,...await native.load(profile.id,signal)};
};
/** Stop the managed LLM without waiting behind unrelated GPU work when it is already idle. */
async function unloadNative(label="Unload native agent"){
  const pendingLoad=nativeLoads.size>0;
  for(const controller of nativeLoads)controller.abort(new Error("Native model loading canceled by user"));
  native.cancelLoading();
  if(!pendingLoad&&native.status().phase==="unloaded")return native.status();
  return inference.run(label,()=>native.unload());
}
const agent=new RiverfieldAgent(outDir,root,inference.run,()=>new StudioMcp(mcpURL),complete,prepareNative);
const media=new MediaTools(outDir,root);
let studioService: StudioService | null = null;
const studioRenderPreflight = new Map<string, Awaited<ReturnType<typeof ensureLockedBlocksForRun>>>();
const studio = () => studioService ??= new StudioService({
  store: productions, runner: getRunner(), apps: byId, outDir,
  localComplete: (() => {
    const app = byId.get("studio-writer");
    return app ? createLocalStudioComplete({ halogen, runner: getRunner(), app }) : undefined;
  })(),
  localText: createLocalStudioText({ halogen, runner: getRunner() }),
  historyEntry: (id) => history.get(id),
  liveAdapters: (decide) => new LiveProductionRunAdapters({
    baseUrl: studioURL, apps: byId, decide,
    beforeRender: async (context, appId, values) => {
      if (guard.hosted || !context.run.studio?.options.textTasks) return;
      const app = byId.get(appId);
      if (!app) throw new InputError("Unknown Studio render app");
      const initialization = await ensureLockedBlocksForRun(app, values, undefined, context.run.id);
      const release = await studioTextTasks.beginRender(context.run.id);
      try {
        if (productions.snapshot(context.run.productionId).productionRuns[context.run.id]?.status !== "running")
          throw new Error("The Studio is no longer running.");
        const runner = getRunner();
        await runner.release();
        const studioProfile = productions.snapshot(context.run.productionId).productionRuns[context.run.id]?.studio?.options.profile;
        await runner.admitRender(appId, studioProfile);
      } catch (error) { release(); throw error; }
      studioRenderPreflight.set(context.requestKey, initialization);
      return () => { studioRenderPreflight.delete(context.requestKey); release(); };
    },
    workerRunLost: async id => {
      const entry = history.get(id);
      if (entry?.status === "succeeded") return false;
      const gpu = await gpuStatus();
      const exit = typeof gpu.last_worker_exit?.at === "string" ? Date.parse(gpu.last_worker_exit.at) : NaN;
      if (entry) return exit >= Date.parse(entry.created);
      const parts = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(\d{3})-[a-f0-9]{4}$/.exec(id);
      if (!parts || gpu.inference_active !== false) return false;
      const [, year, month, day, hour, minute, second, millis] = parts;
      const created = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.${millis}Z`);
      return exit >= created;
    },
  }),
  concatMany: (paths, plannedFrames) => media.concatMany(paths, plannedFrames),
  concatFallback: async (paths) => {
    const result = await media.run({ operation: "concat", paths });
    if (!("outputs" in result) || !result.outputs?.length) throw new Error("The concat fallback produced no video output.");
    return { id: result.id, outputs: result.outputs };
  },
  masterAudio: (source) => media.masterStudioAudio(source),
  archive: archiveProductionOutputs,
  log: (message) => console.log("[studio]", message),
});
function localAccess(req:IncomingMessage){
  if(!["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress||""))throw new InputError("Agent configuration and embedded MCP require a local connection");
  if(!["127.0.0.1","localhost","[::1]"].includes(new URL(`http://${req.headers.host}`).hostname))throw new InputError("Use a localhost URL for local studio controls");
  if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)throw new InputError("Cross-origin studio requests are not permitted");
}

/** Loopback or a private LAN address: what a same-network browser may read. */
const PRIVATE_V4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|127\.)/;
function isPrivateHost(value: string) {
  const host = value.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host === "" || PRIVATE_V4.test(host)
    || /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe80:/i.test(host);
}
/** Reads that must work from another machine on the same network, without exposing them to the internet. */
function lanAccess(req: IncomingMessage) {
  const remote = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const host = new URL(`http://${req.headers.host}`).hostname;
  if (!isPrivateHost(remote) || !isPrivateHost(host))
    throw new InputError("This control is available on the local machine or the same private network");
  if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)
    throw new InputError("Cross-origin studio requests are not permitted");
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".obj": "model/obj", ".stl": "model/stl",
  ".ply": "model/ply", ".fbx": "application/octet-stream", ".usdz": "model/vnd.usdz+zip",
  ".spz": "application/octet-stream",
};

// one example per app (lab/publish.py); read on every catalog request so a new publish shows up without a restart
const examplesFile = join(root, "web", "examples", "index.json");
function loadExamples(): Record<string, unknown> {
  try {
    return existsSync(examplesFile) ? (JSON.parse(readFileSync(examplesFile, "utf-8")).apps ?? {}) : {};
  } catch {
    return {};
  }
}

const runnable = (a: App) => Boolean(a.workflowPath || a.riverflash) && (a.status === "ready" || draftsAllowed);

function publicApp(a: App) {
  const riverflashReadiness = a.riverflash ? riverFlashAppReadiness(a) : null;
  const riverflashModels = new Map((riverflashReadiness?.models ?? []).map((model) => [`${model.dir}/${model.file}`, model]));
  const promptContract = promptCompilerContractForApp(a);
  const ready = runnable(a) && (!a.riverflash || riverflashReadiness?.ready === true)
    && (!promptContract.required || promptContract.compiler_ready !== false);
  return {
    requestExample:(()=>{const p=join(a.dir,"request-example.json");return existsSync(p)?JSON.parse(readFileSync(p,"utf8")):null})(),
    id: a.id, name: a.name, section: a.section, summary: a.summary ?? "", status: a.status, pack: a.pack,
    rating: a.rating ?? null, rating_note: a.rating_note ?? null,
    runnable: runnable(a), ready,
    layout: a.layout ?? null,
    panel_title: a.panel_title ?? null,
    /** explicit Build & Test / Production contract, derived from this app's own inputs */
    renderProfile: renderProfileCapability(a),
    higgsfield_feature: a.higgsfield_feature ?? null,
    modes: a.modes ?? null,
    mode_label: a.mode_label ?? null,
    inputs: a.inputs.map(({ bind: _bind, options, ...rest }) => ({
      ...rest, ...(options ? { options: options.map(({ sets: _sets, ...o }) => o) } : {}),
    })),
    presets: (a.presets ?? []).map((p) => ({ id: p.id, label: p.label })),
    outputs: a.outputs.map((o) => ({ type: o.type, label: o.label ?? null })),
    models: a.models.map((m) => {
      const name = m.file.split("/").pop();
      const native = riverflashModels.get(`${m.dir}/${name}`);
      return {
        name, repo: m.repo, gb: m.gb, license: m.license ?? null,
        gated: Boolean(m.gated), optional: Boolean(m.optional),
        local: native ? native.available : Boolean(m.local), phase: m.phase,
        ...(native ? { available: native.available, required: !native.optional, bytes: native.bytes, file: native.relative } : {}),
      };
    }),
    vram: vram.has(a.id) ? {
      whole_gb: vram.get(a.id)!.whole_gb, largest_phase_gb: vram.get(a.id)!.largest_phase_gb,
      verdict: vram.get(a.id)!.verdict_24gb, measured_gb: vram.get(a.id)!.measured_peak_gb,
    } : null,
    credits: a.credits ?? [],
    notes: a.notes ?? null,
    source: a.source ?? null,
    riverflash: a.riverflash ? { ...a.riverflash, pinned_revision: RIVERFLASH_PINNED_REVISION, availability: riverflashReadiness } : null,
    prompt_contract: promptContract,
  };
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A file from disk, honouring Range so <video> can seek. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string, cache = "no-cache") {
  const size = statSync(file).size;
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`,
      "accept-ranges": "bytes", "cache-control": cache });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes", "cache-control": cache });
  if (req.method === "HEAD") return res.end();
  return createReadStream(file).pipe(res);
}

async function toRequest(req: IncomingMessage,limitMb=maxUploadMb): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).byteLength;
    if (limitMb && size > limitMb * 2 ** 20) throw new InputError(`uploads are limited to ${limitMb} MB here`);
    chunks.push(c as Buffer);
  }
  return new Request(`http://local${req.url}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
}

async function readValues(app: App, request: Request, preparedForm?: FormData): Promise<{ values: Values; preset?: string; requestKey?:string }> {
  const form = preparedForm ?? await request.formData();
  const values: Values = {};
  for (const input of app.inputs) {
    const v = form.get(input.id);
    if (v === null) continue;
    if (isFileInput(input)) {
      if (typeof v === "string") throw new InputError(`${input.id}: expected a file upload`);
      values[input.id] = { bytes: new Uint8Array(await v.arrayBuffer()), name: v.name, type: v.type };
    } else {
      values[input.id] = v;
    }
  }
  const modeValues={...Object.fromEntries(app.inputs.filter(i=>i.default!==undefined).map(i=>[i.id,i.default])),...values};
  for (const [slot,file] of form.entries()) {
    if (!libraryImageSlot(slot) || app.inputs.some(i=>i.id===slot)) continue;
    if (!endpointInput(app,slot,modeValues) || typeof file==="string") throw new InputError(`Unsupported endpoint file ${slot}`);
    values[slot]={bytes:new Uint8Array(await file.arrayBuffer()),name:file.name,type:file.type};
  }
  const preset = form.get("preset");
  const key=form.get("request_id");if(key!==null&&(typeof key!=="string"||!key.length||key.length>200))throw new InputError("Invalid idempotency key");
  return { values, preset: typeof preset === "string" && preset ? preset : undefined,requestKey:typeof key==="string"?key:undefined };
}

function workspaceAssetIds(form: FormData): Record<string, string> {
  const raw = form.get("workspace_asset_ids");
  if (raw === null) return {};
  try {
    const value = JSON.parse(String(raw));
    if (value && !Array.isArray(value) && typeof value === "object" && Object.entries(value).every(
      ([slot, id]) => /^(image(?:[1-9]|[1-9]\d|1[01]\d|12[0-8])|audio[1-3]|video[1-3])$/.test(slot) && typeof id === "string" && id.length <= 160)) return value;
  } catch { /* use consistent input error */ }
  throw new InputError("Invalid preparation asset identities.");
}

async function jobView(id: string) {
  const job = await getRunner().jobs().get(id);
  return {
    id: job.id,
    status: job.status,
    error: job.error ?? null,
    outputs: job.outputs.map((o) => ({ id: o.id, node: o.nodeId, name: o.name, type: o.type, url: `/api/jobs/${job.id}/outputs/${o.id}` })),
  };
}

/**
 * Optional, context-aware Director preflight. It rewrites each Material Planner
 * segment in order, feeding the previous enhanced scenes into the next writer
 * call. The inline workflow enhancer is deliberately switched off afterwards so
 * the same prompt is not enhanced twice.
 */
async function enhanceDirectorValues(app: App, values: Values, runner: Runner | undefined, enhancer: App, only?: number, onProgress?: (done: number, total: number) => void, writer?: WorkspaceWriter, signal?: AbortSignal, audit?: { segments: WriterReceipt[]; assetIds: Record<string, string>; checkpoint: () => void }, lockedBlocks?: Array<import("./production-types.ts").LockedBlock>, writerOptions?: { imagesFirst?: boolean; maxChars?: number; promptCacheKey?: string }): Promise<Values> {
  const next: Values = { ...values };
  type Target =
    | { kind: "windows"; spec: any; prompts: string[] }
    | { kind: "lines"; lines: string[]; prompts: string[] }
    | { kind: "prompt"; prompts: string[] }
    | { kind: "global"; prompts: string[] };
  let target: Target | null = null;
  let starts: number[] = [];
  if (typeof next.segment_windows === "string" && next.segment_windows.trim()) {
    try {
      const spec = JSON.parse(next.segment_windows);
      if (Array.isArray(spec?.windows) && spec.windows.length) {
        target = { kind: "windows", spec, prompts: spec.windows.map((w: any) => String(w.prompt ?? "")) };
        starts = spec.windows.map((w: any) => Number(w.start) / 24);
      }
    } catch { /* let the normal validator explain bad JSON */ }
  }
  if (!target && typeof next.segment_prompts === "string" && next.segment_prompts.trim()) {
    const lines = next.segment_prompts.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length) target = { kind: "lines", lines, prompts: lines };
  }
  if (!target && typeof next.prompt === "string" && next.prompt.trim()) {
    target = { kind: "prompt", prompts: [next.prompt] };
  }
  if (!target) target = { kind: "global", prompts: [String(next.global_prompt ?? "")] };
  if (!target.prompts.some((p) => p.trim())) return next;

  const flexMode = directorConditioningMode(next);
  const ltx = app.id.startsWith("ltx-");
  const simpleH3 = Boolean(writer && !ltx);
  const selected = target.prompts.map((_, i) => directorWriterMedia(next,
    target!.kind === "windows" ? target!.spec.windows[i] : undefined, audit?.assetIds));
  if (writer) for (const [index, item] of selected.entries()) {
    if (flexMode === "fl2va" && item.pictures && !item.frames.length)
      throw new InputError(`Segment ${index + 1} assigns Ref2VA pictures to the FL2VA render mode.`);
    if (Object.keys(item.media).some(slot => slot.startsWith("video")))
      throw new InputError("The active Workspace writer accepts images. Use the native video-capable enhancer for video references.");
    const images = Object.values(item.media) as import("./runner.ts").FileValue[];
    // Check every segment before starting the first inference.
    validateWorkspaceImages(writer, images);
    if (item.pictures > enhancer.inputs.filter(field => /^image[1-9]$/.test(field.id)).length)
      throw new InputError(`Segment ${index + 1} exceeds this standalone writer's image slots.`);
    validateWriterReferences(target.prompts[index].trim() || String(next.global_prompt ?? ""), item.pictures,
      next.audio_mode === "locked" ? 0 : item.audios);
  }
  const MAX_CONTEXT_CHARS = 14000;
  const clipPrompt = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;
  // Bounded recall: older prompts are trimmed, not semantically summarized yet.
  const contextFor = (list: string[]): string => {
    if (!list.length) return "";
    const recent = list.slice(-4);
    const earlier = list.slice(0, -4);
    const parts: string[] = [];
    if (earlier.length) parts.push(`Earlier scenes (compact; preserve continuity):\n${earlier.map((p, n) => `[Segment ${n + 1}] ${clipPrompt(p, 320)}`).join("\n")}`);
    if (recent.length) parts.push(`Recent scenes (full):\n${recent.map((p, n) => `[Segment ${list.length - recent.length + n + 1}] ${clipPrompt(p, 1800)}`).join("\n\n")}`);
    const text = parts.join("\n\n");
    return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}\n…` : text;
  };
  let productionMemory = "";
  const productionId = String(next.production_id ?? "").trim();
  if (productionId && !simpleH3) {
    try {
      const sceneId = String(next.production_scene_id ?? "").trim();
      productionMemory = buildProductionContext(productions.snapshot(productionId), sceneId ? { sceneId } : {}).text;
    } catch (error) {
      throw new InputError(`Production memory: ${(error as Error).message}`);
    }
  }
  const model = String(next.enhancer_model || enhancer.inputs.find((input) => input.id === "model")?.default || "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors");
  const order = only === undefined ? target.prompts.map((_, i) => i) : [only];
  if (order.some((i) => !Number.isInteger(i) || i < 0 || i >= target.prompts.length)) {
    throw new InputError(`Prompt enhancer segment must be between 0 and ${target.prompts.length - 1}`);
  }
  const done: string[] = [];
  for (const i of order) {
    const draft = target.prompts[i].trim() || String(next.global_prompt ?? "").trim();
    if (!draft) continue;
    const selection = selected[i];
    const { media, references, pictures, audios } = selection;
    const mode=directorWriterMode(next,selection,target.kind==="windows"?target.spec.windows[i]:undefined,ltx);
    let prompt = plainDirectorDraft(draft);
    if (!simpleH3) {
      const start = starts[i] ?? 0;
      const frames = target.kind === "windows"
        ? Math.max(0, Number(target.spec.windows[i].end) - Number(target.spec.windows[i].start))
        : Math.round(Number(next.duration ?? 0) * 24);
      const end = target.kind === "windows" ? Number(target.spec.windows[i].end) / 24 : null;
      const timing = end !== null ? `Starts at ${start.toFixed(2)} s and lasts ${(end - start).toFixed(2)} s.` : "";
      // For Generate all, each new scene sees the scenes already rewritten in this run.
      // For one segment, it sees the earlier prompts already in the timeline.
      const previous = only === undefined ? done : target.prompts.slice(0, i).filter(Boolean);
      const suppliedContext = target.kind === "prompt" ? String(next.prompt_context ?? "").trim() : "";
      const supplied = contextFor(suppliedContext ? [suppliedContext] : []);
      const refsHint = selection.descriptions.length
        ? `References in this segment's local encoder order. Use these labels exactly: ${selection.descriptions.join("; ")}.`
        : "This segment has no Picture or Audio reference labels.";
      const context = previous.length
        ? `Previous scenes, in order (use them for continuity; do not repeat them):\n${contextFor(previous)}`
        : supplied
          ? `Previous scenes, in order (use them for continuity; do not repeat them):\n${supplied}`
          : "This is the first scene in the timeline; there is no previous scene.";
      // The writer sees the canonical identities so it can stage them, but Riverfield injects
      // the exact bytes afterwards. This is context, never an instruction to copy the block.
      const lockedBrief = lockedBlocks?.length
        ? composeLockedPrompt({ variable: draft, blocks: lockedBlocks }).used.map(blockLine).join("\n")
        : "";
      prompt = segmentRewriteBrief({ appName: app.name, index: i + 1, total: target.prompts.length, timing, frames,
        draft, context, references: refsHint, productionMemory, ...(lockedBrief ? { locked: lockedBrief } : {}) });
    }
    signal?.throwIfAborted();
    const plannedDialogue = target.kind === "windows" ? target.spec.windows[i]?.dialogue : undefined;
    const dialogue = ltx ? undefined : dialogueMetadataFor(draft, media,
      Array.isArray(plannedDialogue) && plannedDialogue.every(line => typeof line === "string") ? plannedDialogue : undefined);
    const saved = audit?.segments.find(receipt => receipt.segment === i + 1);
    if (saved) {
      const { system, ...workflow } = resolveNativeWriter(enhancer, mode);
      if (saved.userMessage !== prompt || saved.systemPrompt !== system || JSON.stringify(saved.workflow) !== JSON.stringify(workflow))
        throw new InputError("A saved segment no longer matches its native writer inputs. Start a new preparation.");
      const savedDialogue = validateDialogueContract(saved.finalPrompt, dialogue?.cues.length
        ? dialogue.cues.map((cue) => ({ speaker: cue.speaker, speakerId: cue.speakerId, picture: cue.picture,
          subject: cue.subject, language: cue.language, text: cue.text }))
        : extractRequiredDialogue(saved.brief));
      const savedOutput = writerOutputProblems(enhancer.id, mode, saved.finalPrompt);
      if (!savedDialogue.ok || savedOutput.length)
        throw new InputError(`The saved prompt no longer satisfies the writer contract: ${[...savedDialogue.problems, ...savedOutput].join("; ")}. Start a new preparation.`);
    }
    const h3Dialogue = simpleH3
      ? Array.isArray(plannedDialogue) && plannedDialogue.every(line => typeof line === "string") ? plannedDialogue : nativeDialogueLines(draft)
      : undefined;
    if (!saved && !writer && process.env.RIVERFIELD_STUDIO_LEGACY !== "1")
      throw new InputError("HALOGEN_REQUIRED: the Director prompt writer is unavailable. Autonomous Studio prompt compilation requires Halogen; legacy ComfyUI writers are not a fallback.");
    const text = saved?.finalPrompt ?? (writer ? await writeWorkspacePrompt(writer, enhancer, {
      prompt: dialogue ? withDialogueMetadata(prompt, dialogue) : prompt, mode, media, signal, h3Dialogue,
      singleLine: target.kind === "lines", allowedPictures: pictures, allowedAudios: next.audio_mode === "locked" ? 0 : audios,
      validateOutput: (value) => writerOutputProblems(enhancer.id, mode, value),
      quality: qwen4Profile(enhancer.id === "ltx-prompt-generator" ? "ltx" : "prompt-writer"),
      ...(enhancer.id === "ltx-prompt-generator" ? { outputRepair: ltxCorrection } : {}),
      ...(dialogue ? { dialogue } : {}),
      ...(writerOptions ?? {}),
      ...(audit ? { audit: { segment: i + 1, brief: draft, references, save: (receipt: WriterReceipt) => {
        audit.segments.push(receipt);
        audit.checkpoint();
      } } } : {}),
    }) : await runner!.generateText(enhancer, { ...media, prompt_mode: mode, model, prompt }, signal));
    if (!text) throw new Error(`Prompt enhancer returned an empty segment ${i + 1}`);
    target.prompts[i] = text;
    done.push(text);
    onProgress?.(done.length, order.length);
  }

  if (target.kind === "windows") {
    target.prompts.forEach((prompt, i) => { target!.spec.windows[i].prompt = prompt; });
    next.segment_windows = JSON.stringify(target.spec);
  } else if (target.kind === "lines") {
    next.segment_prompts = target.prompts.join("\n");
  } else if (target.kind === "prompt") {
    next.prompt = target.prompts[0];
  } else {
    next.global_prompt = target.prompts[0];
  }
  return next;
}

/** Load the durable Director media into FileValues for a prompt-only enhancement request. */
function directorMediaValues(app: App, appId: string, rawValues: Record<string,unknown> = {}): Values {
  const out: Values = {};
  // Sequential Director keeps its media in browser-local state and has no DirectorStore slots.
  if (!app.inputs.some((input) => input.id === "segment_windows")) return out;
  const modeValues={...Object.fromEntries(app.inputs.filter(i=>i.default!==undefined).map(i=>[i.id,i.default])),...rawValues};
  let assigned: Set<string> | undefined;
  if (app.inputs.some(i=>i.id==="segment_count") && directorConditioningMode(modeValues)==="fl2va") {
    try {const spec=JSON.parse(String(rawValues.segment_windows||"{}"));assigned=new Set(spec.windows.flatMap((w:any)=>[w.first_frame,w.last_frame].filter(Number.isInteger).map((i:number)=>`image${i+1}`)));} catch {}
  }
  const stored=directors.view(appId)?.media||{};
  const inputs=[...app.inputs.filter(isFileInput),...Object.keys(stored).filter(slot=>libraryImageSlot(slot)&&!app.inputs.some(i=>i.id===slot)).map(slot=>({id:slot,type:"image"}))];
  for (const input of inputs) {
    if (!/^(image|video|audio)\d+$/.test(input.id)) continue;
    if (assigned && input.type==="image" && !assigned.has(input.id)) continue;
    const file = directors.mediaPath(appId, input.id);
    if (!file) continue;
    out[input.id] = {
      bytes: new Uint8Array(readFileSync(file)),
      name: file.split("/").pop() || input.id,
      type: input.type === "image" ? "image/png" : input.type === "video" ? "video/mp4" : "audio/wav",
    };
  }
  return out;
}

/** Resolve the dialogue metadata Riverfield can prove from the authored brief, the planned
 *  lines and the supplied reference filenames. Nothing here is inferred from the images. */
function dialogueMetadataFor(brief: string, media: Record<string, unknown>, explicitLines?: string[]): DialogueMetadata {
  const images = Object.entries(media)
    .filter(([slot]) => /^image\d+$/.test(slot))
    .sort(([a], [b]) => Number(a.slice(5)) - Number(b.slice(5)))
    .map(([slot, value]) => ({ slot, ...(typeof (value as { name?: unknown }).name === "string" ? { name: (value as { name: string }).name } : {}) }));
  return extractDialogueMetadata({ brief, explicitLines, media: images });
}

function withDialogueMetadata(prompt: string, metadata: DialogueMetadata): string {
  const block = dialogueBriefBlock(metadata);
  return block ? `${prompt}\n\n${block}` : prompt;
}

function localPromptMaxChars(): number {
  const value = Number(process.env.RIVERFIELD_HALOGEN_PROMPT_MAX_CHARS || 32_000);
  return Number.isSafeInteger(value) && value > 0 ? value : 32_000;
}

type NativeWriterSession = { writer: WorkspaceWriter; release: () => Promise<void>;
  run: <T>(work: () => Promise<T>) => Promise<T>; cacheKey: string } | { fallbackReason: string };

/** One text-phase lease for a whole group of consecutive writer calls. The Halogen model stays
 *  loaded across them; only ComfyUI's cached models are released and its text lease closed. */
async function beginNativeWriter({ signal, appId, mode, system }: { signal?: AbortSignal; appId: string; mode: string; system: string }): Promise<NativeWriterSession> {
  if (!localWriterEnabled()) return { fallbackReason: "RIVERFIELD_HALOGEN is disabled" };
  let release: import("./text-phase.ts").TextPhaseRelease | undefined;
  try {
    release = await acquireTextPhase(getRunner(), { signal, staysResident: comfyWorkerStaysResident() });
    await halogen.ensure(signal);
    const writer = await resolveLocalWriter(halogen);
    if (!writer) {
      await release().catch(() => undefined);
      return { fallbackReason: "Halogen is not serving the target model" };
    }
    return { writer, release, run: release.run, cacheKey: localWriterCacheKey(appId, mode, system) };
  } catch (error) {
    if (release) await release().catch(() => undefined);
    return { fallbackReason: (error as Error).message || String(error) };
  }
}

type ImageTextResult = { branch: ImageTextBranch; text: string; model: string; rawResponse: any;
  requestParameters: Record<string, unknown>; systemSha256: string; userSha256: string;
  references: Array<{ slot: string; name?: string; sha256: string }>;
  renderReferences: Array<{ slot: string; name?: string; sha256: string }>; reasoningTokens?: number; answerTokens?: number };

/** Run one image/audio prompt-expansion branch on the resident Halogen writer. The workflow's
 *  exact system and user prompts are read from its final graph; no new instruction is invented. */
async function generateImageText(app: App, values: Values, branch: ImageTextBranch, signal?: AbortSignal): Promise<ImageTextResult | { fallbackReason: string }> {
  if (!app.workflowPath) return { fallbackReason: `${app.id} has no workflow` };
  let prompt: { system: string; user: string };
  try {
    const graph = JSON.parse(readFileSync(app.workflowPath, "utf8")) as Record<string, any>;
    applyInputs(app, resolveValues(app, values), {
      json: graph,
      setInput(node, field, value) { if (!graph[node]) graph[node] = { class_type: "Unknown", inputs: {} }; graph[node].inputs = { ...(graph[node].inputs ?? {}), [field]: value }; },
    }, () => "asset");
    prompt = imageTextPrompt(graph, branch);
  } catch (error) {
    return { fallbackReason: `prompt preview: ${(error as Error).message}` };
  }
  const images = (branch.media ?? []).map((id) => values[id]).filter(isFileValue);
  const references = (branch.media ?? []).flatMap((slot) => {
    const value = values[slot];
    return isFileValue(value) ? [{ slot, ...(value.name ? { name: value.name } : {}), sha256: writerHash(value.bytes) }] : [];
  });
  const renderReferences = Object.entries(values).flatMap(([slot, value]) =>
    isFileValue(value) && /^(image|style|photo|reference)/i.test(slot)
      ? [{ slot, ...(value.name ? { name: value.name } : {}), sha256: writerHash(value.bytes) }] : []);
  const session = await beginNativeWriter({ signal, appId: app.id, mode: branch.family, system: prompt.system });
  if ("fallbackReason" in session) return { fallbackReason: session.fallbackReason };
  try {
    const quality = qwen4Profile(branch.family === "sfx" ? "sfx" : "image-prompt");
    const requestParameters = qwen4RequestParameters(quality);
    const { rawResponse, choice } = await writeWorkspaceCompletion(session.writer, {
      system: prompt.system, prompt: prompt.user, images, requestParameters, signal,
      timeoutMs: 30 * 60_000, imagesFirst: images.length > 0,
    });
    if (choice?.finish_reason === "length")
      throw new Error(`The local ${branch.family} prompt writer hit its token limit; the render was not submitted.`);
    const text = imageTextOutput(branch, String(choice?.message?.content ?? ""));
    const usage = rawResponse?.usage as { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } } | undefined;
    const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
    const answerTokens = usage?.completion_tokens !== undefined && reasoningTokens !== undefined ? Math.max(0, usage.completion_tokens - reasoningTokens) : undefined;
    return { branch, text, model: session.writer.model, rawResponse, requestParameters,
      systemSha256: writerHash(prompt.system), userSha256: writerHash(prompt.user), references, renderReferences,
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}), ...(answerTokens !== undefined ? { answerTokens } : {}) };
  } finally {
    await session.release().catch(() => undefined);
  }
}

function nativeWriterOptions(session: { cacheKey: string }) {
  return { imagesFirst: true, maxChars: localPromptMaxChars(), promptCacheKey: session.cacheKey };
}

/** Nested observer/QA work must join the writer's text group, never open a second lease. */
function runWriterSession(session: { run?: (work: () => Promise<Values>) => Promise<Values> } | null | undefined, work: () => Promise<Values>): Promise<Values> {
  return session?.run ? session.run(work) : work();
}

/**
 * Start a prompt-only Qwen job without holding a browser request open for minutes.
 * The browser polls prompt-jobs/:id; the job itself has no deadline. No video renderer
 * is submitted. This is intentionally separate from the synchronous /prompts endpoint
 * retained for compatibility with scripts.
 */
function startPromptJob(app: App, rawValues: Record<string, unknown>, index: number | undefined, all: boolean): PromptJob {
  const id = randomUUID();
  const job: PromptJob = { id, appId: app.id, status: "running", progress: { done: 0, total: all ? 1 : 1 }, startedAt: new Date().toISOString() };
  promptJobs.set(id, job);
  // Keep the in-memory job table bounded without ever touching generation work.
  if (promptJobs.size > 64) {
    for (const [key, old] of promptJobs) if (old.status !== "running") { promptJobs.delete(key); break; }
  }
  const enhancer = byId.get(app.id.startsWith("ltx-") ? "ltx-prompt-generator" : "prompt-enhancer");
  const values: Values = { ...rawValues, ...directorMediaValues(app, app.id, rawValues) };
  void (async () => {
    try {
      await inference.run(app.name, async () => {
        if (!enhancer) throw new Error("Prompt enhancer app is not installed");
        if (all) {
          let total = 1;
          if (typeof values.segment_windows === "string" && values.segment_windows.trim()) {
            try {
              const windows = (JSON.parse(values.segment_windows) as { windows?: unknown[] }).windows;
              if (Array.isArray(windows) && windows.length) total = windows.length;
            } catch { /* let the enhancer report the invalid timeline */ }
          } else if (typeof values.segment_prompts === "string") {
            total = Math.max(1, values.segment_prompts.split(/\r?\n/).filter((line) => line.trim()).length);
          }
          job.progress.total = total;
        }
        const mode = String(values.prompt_mode ?? (values.flex_mode === "ref2va" ? "ref2va" : "t2va"));
        let session: NativeWriterSession | null = null;
        // Video references stay on ComfyUI for this first integration. Only a timeline with no
        // native video input is eligible for the local Halogen writer.
        if (!hasNativeVideo(values as Record<string, unknown>) && localPromptFamilyEnabled(enhancer.id)) {
          const system = resolveNativeWriter(enhancer, mode).system;
          session = await beginNativeWriter({ appId: app.id, mode, system });
        }
        if (session && "fallbackReason" in session) {
          job.fallbackReason = session.fallbackReason;
        }
        const active = session && "writer" in session ? session : null;
        const receipts: WriterReceipt[] = [];
        try {
          const enhanced = await runWriterSession(active, () => enhanceDirectorValues(app, values, getRunner(), enhancer, index, (done, total) => {
            job.progress = { done, total: Math.max(1, total) };
          }, active?.writer, undefined, { segments: receipts, assetIds: {}, checkpoint: () => {} },
          lockedContext(String(values.production_id ?? ""))?.blocks,
          active ? nativeWriterOptions(active) : undefined));
          for (const [key,value] of Object.entries(enhanced)) if (value && typeof value==="object" && "bytes" in value) delete enhanced[key];
          const composedPreview = lockedRunConsistency(app, enhanced);
          job.values = composedPreview.values;
          if (receipts.length) job.writer = receipts.map(compactWriterReceipt);
          job.status = "succeeded";
        } finally {
          if (active) await active.release().catch(() => undefined);
        }
      });
      job.finishedAt = new Date().toISOString();
    } catch (error) {
      job.status = "failed";
      job.error = (error as Error).message || String(error);
      job.finishedAt = new Date().toISOString();
    }
  })();
  return job;
}

/** Reconcile completed scoped output before returning its job receipt. */
const REFERENCE_STATUS_DONE = new Set(["succeeded", "failed", "canceled", "expired", "lost"]);
const referenceBootstraps = new Map<string, { startedAt: string; total: number; done: number; current: string; error?: string; finishedAt?: string;
  audit: Array<{ label: string; blockId: string; historyId?: string; assetId?: string; accepted: boolean; reasons?: string[];
    defects?: unknown[]; unsupportedDefects?: unknown[]; contradictory?: boolean; incomplete?: boolean; skipped?: boolean }> }>();

type NativeRecoveryJob = {
  id: string;
  kind: "reference" | "recompile" | "recover";
  studioId: string;
  startedAt: string;
  done: number;
  total: number;
  current: string;
  error?: string;
  finishedAt?: string;
  result?: unknown;
  next?: string;
};
const nativeRecoveryJobs = new Map<string, NativeRecoveryJob>();
const nativeRecoveryActive = new Set<string>();

/** Build a new production's missing references with the image apps, attach each one to its
 *  locked block, then resume the studio. It runs in the background so no chat turn has to stay
 *  open while four images render. */

function referenceJson(text: string): Record<string, unknown> | null {
  const body = String(text ?? "").replace(/```[\s\S]*?```/g, (match) => match.replace(/```(?:json)?/gi, "")).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>; } catch { return null; }
}

async function inspectReference(job: ReferenceJob, assetPath: string, styleText: string,
  parents: Array<{ path: string; label: string }> = [], design?: import("./studio-design.ts").StudioDesign): Promise<{ accept: boolean; reasons: string[]; observed: string;
    observedAppearance?: string; defects: unknown[]; contradictory: boolean; incomplete: boolean; unsupportedDefects: unknown[];
    backgroundIsolated?: boolean; extraSubjects: string[]; unauthorizedAdditions: string[] }> {
  if (!assetPath || !existsSync(assetPath)) return { accept: false, reasons: ["the generated file is missing"], observed: "", defects: [], contradictory: false, incomplete: false, unsupportedDefects: [], extraSubjects: [], unauthorizedAdditions: [] };
  const file = (path: string) => ({ bytes: new Uint8Array(readFileSync(path)), name: basename(path),
    type: path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg" });
  const derived = job.mode === "i2i" && parents.length > 0;
  const establishing = !derived && (job.authority === "original-unestablished" || job.authority === "user-constrained");
  const parentFiles = parents.filter((parent) => parent.path && existsSync(parent.path)).slice(0, 8).map((parent) => file(parent.path));
  const profile = styleProfile(styleText, design);
  const isolatedStyle = establishing ? referenceStyleText(profile, job.kind === "SETTING" ? "SETTING" : job.kind === "PROP" ? "PROP" : "CHARACTER") : profile.text;
  const expectedType = job.kind === "STYLE" ? "style study" : job.kind === "SETTING" ? "empty environment" : job.entityKind ?? job.kind.toLowerCase();
  const categoryRule = job.kind === "STYLE"
    ? "The image must be a non-narrative visual style study demonstrating only transferable medium, palette, lighting, surface and camera language. It must contain no environment geometry, architecture, furniture, characters, creatures, robots, props or wheels."
    : job.kind === "SETTING"
      ? "The image must be an empty environment plate: architecture, ground, furniture and light only; no people, characters or creatures."
      : job.kind === "PROP"
        ? (job.representation === "product"
          ? "The image must show ONE isolated product view of the intended object on a plain background. One clean three-quarter view is correct; four views are not required. No characters, no hands, no people, no scenery and no other objects."
          : "The image must show the intended prop/object on a plain background, with the requested multiple views, no characters and no scenery.")
        : `The image must show the intended ${expectedType} entity as a reference sheet. A ${expectedType} must keep its own anatomy: never a human for a robot or a plant, and never clothing or human anatomy on a non-human. No other characters and no scenery.`;
  if (derived && parentFiles.length !== parents.length)
    return { accept: false, reasons: [`the canonical parent image is missing for ${job.label}`], observed: "", defects: [], contradictory: false, incomplete: false, unsupportedDefects: [], extraSubjects: [], unauthorizedAdditions: [] };
  const derivativeRule = derived
    ? `\n\nThis is a DERIVATIVE. The first ${parentFiles.length} image(s) are the accepted canonical parent(s). The last image is the generated derivative. Permitted transformation: ${job.derivative?.description ?? "a new view/state of the same subject"}. Compare the two: the geography, architecture, fixture positions, materials and identity must match the parent; only the permitted angle, zone, state or variation may change.`
    : "";
  const representationRule = job.kind === "PROP"
    ? (job.representation === "product"
      ? "\n\nREPRESENTATION: ONE clean isolated product image. Do not require four panels or a turnaround; a single clear product view with the whole object is the correct contract."
      : "\n\nREPRESENTATION: multiple consistent views of the SAME object are required.")
    : "";
  const establishingRule = establishing
    ? `\n\nTHIS IS A NEW ORIGINAL IDENTITY. The intended description is a creative design proposal, not an immutable visual identity. A reference sheet is correct with neutral, even lighting; scene-specific dusk/amber light, depth of field, camera position and staging are NOT identity requirements. Flexible cosmetic choices (hairstyle or bangs, eye colour, minor facial features, makeup, mole placement, clothing shades, incidental materials) are warnings, not blocking. Reject only for a wrong entity type/species, inconsistent turnaround identity, extra subject, non-isolated background, unauthorized addition, severe structural defect, or a missing explicit REQUIRED ATTRIBUTE. matches_description is advisory. Describe the actual visible appearance in observed_appearance.`
    : "";
  const required = (job.requiredAttributes ?? []).map((value) => cleanText(value)).filter(Boolean);
  const basePrompt = `CATEGORY: ${job.kind}\nAUTHORITY: ${job.authority ?? "legacy/strict"}\nEXPECTED ENTITY TYPE: ${expectedType}\nINTENDED DESCRIPTION:\n${cleanText(job.prompt)}\n${required.length ? `\nEXPLICIT REQUIRED ATTRIBUTES (blocking if missing):\n${required.map((value) => `- ${value}`).join("\n")}\n` : ""}\nISOLATED TRANSFERABLE STYLE:\n${cleanText(isolatedStyle)}\n\n${categoryRule}${representationRule}${derivativeRule}${establishingRule}\n${job.kind === "CHARACTER" ? `The entity kind is ${expectedType}.` : ""}\nReturn the JSON verdict now.`;
  const images: Record<string, unknown> = {};
  parentFiles.forEach((image, index) => { images[`frame${index + 1}`] = image; });
  images[`frame${parentFiles.length + 1}`] = file(assetPath);
  const system = establishing ? REFERENCE_QA_ESTABLISH_SYSTEM : derived ? REFERENCE_DERIVATIVE_QA_SYSTEM : REFERENCE_QA_SYSTEM;
  const observer = createObserverApp(observerModel(DEFAULT_OBSERVER_MODEL_ID));
  const runInspection = async (prompt: string) => {
    const { text } = await observerTextComplete(observer, {
      system_prompt: system, prompt, temperature: 0.1, max_output_tokens: 900, top_k: 0, top_p: 0.9, seed: 0, thinking: false, ...images,
    }, undefined, "reference-qa");
    return { text, verdict: referenceJson(text) };
  };
  const first = await runInspection(basePrompt);
  let verdict = first.verdict;
  if (!verdict) return { accept: false, reasons: [`the reference inspector returned no JSON verdict: ${cleanText(first.text).slice(0, 200)}`], observed: "", defects: [], contradictory: false, incomplete: true, unsupportedDefects: [], extraSubjects: [], unauthorizedAdditions: [] };
  let check = referenceQaAcceptance({ job, verdict, derived });
  if (check.contradictory || check.incomplete || check.unsupportedDefects.length) {
    // A rejection with only positive reasons is not usable evidence; an incomplete verdict is
    // unverified. Reinspect once with an explicit completeness/defect audit.
    const audit = `${basePrompt}\n\nINSPECTION AUDIT: the previous verdict was ${check.incomplete ? "incomplete (missing mandatory fields)" : "a rejection with only positive reasons and no concrete defect"}. Return EVERY mandatory field: accept, observed_subject, observed_appearance, observed_type, matches_description, background_isolated, turnaround_consistent (CHARACTER), extra_subjects, unauthorized_additions, defects (with severity and essential), and parent_match for derivatives. Check background isolation, extra environment panels, unauthorized mechanical or biological additions (for example wheels on a natural animal), extra subjects, turnaround consistency and canonical fixture fidelity. If a concrete blocking defect exists, report region, expected and observed. If none exists, return accept:true. Do not invent a defect.`;
    const second = await runInspection(audit);
    if (second.verdict) {
      verdict = second.verdict;
      check = referenceQaAcceptance({ job, verdict, derived });
      if (check.contradictory) check = { ...check, reasons: [...check.reasons, "reinspection also returned a rejection without a concrete defect"] };
      if (check.incomplete) check = { ...check, reasons: [...check.reasons, "reinspection also returned an incomplete mandatory QA verdict"] };
    }
  }
  // A generated setting plate must actually establish the declared physical place. The QA
  // inspector's own observed appearance is deterministic evidence; this prevents accepting a
  // street, office or unrelated room as the playground the prompt asked for.
  if (check.accept && job.kind === "SETTING") {
    const head = referencePlaceHead({ picture: 0, assetId: job.blockId, label: job.label, kind: "setting", key: job.key });
    const problem = referenceIdentityProblem(head, check.observedAppearance);
    if (problem) check = { ...check, accept: false, reasons: [...check.reasons, problem] };
  }
  return { accept: check.accept, reasons: check.reasons, observed: cleanText(verdict.observed_subject),
    ...(check.observedAppearance ? { observedAppearance: check.observedAppearance } : {}),
    defects: check.defects, contradictory: check.contradictory, incomplete: check.incomplete, unsupportedDefects: check.unsupportedDefects,
    backgroundIsolated: check.backgroundIsolated, extraSubjects: check.extraSubjects, unauthorizedAdditions: check.unauthorizedAdditions };
}

function referenceProgressPath(productionId: string, studioId: string) {
  return join(outDir, "productions", productionId, `reference-bootstrap-${studioId}.json`);
}
function saveReferenceProgress(productionId: string, studioId: string, progress: unknown) {
  try { mkdirSync(dirname(referenceProgressPath(productionId, studioId)), { recursive: true });
    writeFileSync(referenceProgressPath(productionId, studioId), JSON.stringify(progress, null, 2)); } catch { /* best effort */ }
}

/** Reconcile native identity metadata on a production whose plan predates the authority/role
 *  fields. It never creates identities, rewrites text, deletes history or generates images. */
function reconcileNativeIdentityMetadata(productionId: string, state: import("./studio-types.ts").StudioState) {
  const plan = state.creativePlan;
  if (!plan?.identities?.length) return productions.snapshot(productionId);
  let snapshot = productions.snapshot(productionId);
  const normalize = (value: unknown) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  const provenance = state.provenance ?? (state.identity.franchise ? "franchise" : "original");
  for (const definition of plan.identities) {
    const kind = definition.kind === "character" ? "CHARACTER" : definition.kind === "setting" ? "SETTING" : "PROP";
    const wanted = normalize(definition.key);
    const block = Object.values(snapshot.lockedBlocks ?? {}).find((entry) => entry.kind === kind
      && entry.status !== "archived" && normalize(entry.key) === wanted);
    if (!block) continue;
    const role = nativeReferenceRole(definition, plan.clips);
    const view = nativeReferenceView(definition);
    const accepted = referenceEligibility(snapshot, block, { verifyFile: true }).accepted;
    const authority = nativeIdentityAuthority({ provenance, existing: block.source?.authority,
      existingBlock: true, hasAcceptedAsset: accepted, requiredAttributes: definition.requiredAttributes,
      variant: Boolean(block.variantOf) });
    const required = definition.requiredAttributes ?? [];
    const unchanged = block.source?.authority === authority && block.source?.referenceRole === role
      && block.source?.referenceView === view && Boolean(block.source?.designIntent)
      && (!required.length || JSON.stringify(block.source?.requiredAttributes ?? []) === JSON.stringify(required))
      && (!accepted || Boolean(block.source?.establishedAt));
    if (unchanged) continue;
    snapshot = productions.recordLockedBlock(productionId, { id: block.id, kind: block.kind, key: block.key, label: block.label,
      text: block.text,
      source: { ...block.source, authority, referenceRole: role, referenceView: view,
        ...(required.length ? { requiredAttributes: [...required] } : {}),
        ...(block.source?.designIntent ? {} : { designIntent: block.text }),
        ...(accepted && !block.source?.establishedAt ? { establishedAt: block.updatedAt } : {}) } },
      { kind: "system", id: "studio-references" }, `studio-ref:metadata:${productionId}:${block.id}:${authority}:${role}`);
  }
  return snapshot;
}

function bootstrapStudioReferences(studioId: string, options: { force?: boolean; onlyBlockIds?: string[]; resume?: boolean;
  reason?: string; commandKey?: string; textOverrides?: Record<string, string> } = {}): { started: boolean; total: number; running: boolean } {
  const status = studio().status(studioId);
  const productionId = String(status.productionId ?? "");
  const runId = String(status.runId ?? "");
  if (!productionId || !runId) throw new InputError("Unknown studio");
  const targeted = Boolean(options.onlyBlockIds?.length);
  if (targeted) {
    if (!["paused", "awaiting_human", "prepared"].includes(String(status.status ?? "")))
      throw new InputError("REFERENCE_REPAIR_REQUIRES_PAUSE: stop the running Studio before a targeted reference repair.");
  } else if (String(status.stage) !== "needs_attention")
    throw new InputError("The studio is not paused for references. Poll studio_status first.");
  const active = referenceBootstraps.get(studioId);
  if (active && !active.finishedAt) return { started: false, total: active.total, running: true };
  let snapshot = productions.snapshot(productionId);
  const state = snapshot.productionRuns[runId]?.studio;
  if (!state) throw new InputError("This studio run has no identity state");
  if (state.options.creative === "native") snapshot = reconcileNativeIdentityMetadata(productionId, state);
  // A native commission must plan before it can know its mandatory references. Do not turn the
  // accumulated catalog into a generation queue while planning is still pending.
  if (state.options.creative === "native" && !state.creativePlan)
    throw new InputError("NATIVE_DEPENDENCIES_PENDING: the native creative plan does not exist yet. Resume the Studio through creative planning first; reference generation starts only after the clip plan is persisted.");
  const planSnapshot = options.textOverrides
    ? { ...snapshot, lockedBlocks: Object.fromEntries(Object.entries(snapshot.lockedBlocks).map(([id, block]) =>
        [id, options.textOverrides![id] ? { ...block, text: options.textOverrides![id] } : block])) }
    : snapshot;
  const basePlan = referencePlan(planSnapshot, state.identity, { force: options.force === true, style: state.options.style, design: state.design, brief: state.brief, references: state.options.references, plan: state.creativePlan, native: state.options.creative === "native" });
  const plan = options.onlyBlockIds?.length
    ? basePlan.filter((job) => options.onlyBlockIds!.includes(job.blockId) || options.onlyBlockIds!.includes(job.key))
    : basePlan;
  if (options.onlyBlockIds?.length && !plan.length)
    throw new InputError(`REFERENCE_JOB_NOT_FOUND: no reference-generation job exists for ${options.onlyBlockIds.join(", ")}. Inspect the block's active asset and identity first.`);
  const previousAssets = new Map(plan.map((job) => [job.blockId, snapshot.lockedBlocks[job.blockId]?.source?.assetIds ?? []]));
  if (!plan.length && !options.onlyBlockIds?.length && state.options.creative === "native" && state.creativePlan && !state.identity.cast.length)
    throw new InputError("NATIVE_IDENTITIES_PENDING: resume the Studio once. The native creative plan is persisted; the resume establishes its identity blocks, then action references generates the missing sheets, plates and props and resumes the same production.");
  if (!plan.length) {
    // A native production with no mandatory reference jobs is ready. Continue through the same
    // durable resume path instead of stranding the run in a zero-job reference state.
    if (state.options.creative === "native" && state.identity.cast.length) {
      const progress: { startedAt: string; total: number; done: number; current: string; error?: string; finishedAt?: string;
        audit: Array<{ label: string; blockId: string; historyId?: string; assetId?: string; accepted: boolean; reasons?: string[];
          defects?: unknown[]; unsupportedDefects?: unknown[]; contradictory?: boolean; incomplete?: boolean; skipped?: boolean;
          reinspected?: boolean; previous?: string }> } =
        { startedAt: new Date().toISOString(), total: 0, done: 0, current: "no mandatory references", audit: [] };
      referenceBootstraps.set(studioId, progress);
      saveReferenceProgress(productionId, studioId, progress);
      void (async () => {
        try {
          if (options.resume !== false) await studio().control(studioId, productionId, "resume");
          progress.finishedAt = new Date().toISOString();
        } catch (error) {
          progress.error = (error as Error).message;
          progress.finishedAt = new Date().toISOString();
          console.error(`[studio references] ${studioId}: ${progress.error}`);
        } finally {
          saveReferenceProgress(productionId, studioId, progress);
        }
      })();
      return { started: true, total: 0, running: true };
    }
    return { started: false, total: 0, running: false };
  }
  const progress: { startedAt: string; total: number; done: number; current: string; error?: string; finishedAt?: string;
    audit: Array<{ label: string; blockId: string; historyId?: string; assetId?: string; accepted: boolean; reasons?: string[];
      defects?: unknown[]; unsupportedDefects?: unknown[]; contradictory?: boolean; incomplete?: boolean; skipped?: boolean;
      reinspected?: boolean; previous?: string }> } =
    { startedAt: new Date().toISOString(), total: plan.length, done: 0, current: plan[0].label, audit: [] };
  referenceBootstraps.set(studioId, progress);
  void (async () => {
    try {
      const styleBlock = Object.values(productions.snapshot(productionId).lockedBlocks ?? {}).find((block) => block.kind === "STYLE" && cleanText(block.text));
      const styleText = cleanText(styleBlock?.text) || cleanText(state.design?.style) || cleanText(state.options.style);
      const isolatedStyle = styleProfile(styleText, state.design).text;
      for (const job of plan) {
        progress.current = job.label;
        const current = productions.snapshot(productionId);
        const block = current.lockedBlocks[job.blockId];
        if (!block) throw new Error(`The block for ${job.label} disappeared.`);
        if (!options.force && referenceEligibility(current, block).accepted) { progress.done += 1; continue; }
        // Resolve parents at execution time. A planning-time "missing-parent" is not fatal when
        // the canonical master was generated earlier in this same bootstrap.
        const resolved = resolveReferenceParents({ job, snapshot: current, audit: progress.audit });
        if (resolved.error) {
          if (job.optional) {
            progress.audit.push({ label: job.label, blockId: job.blockId, accepted: false, reasons: [resolved.error], skipped: true });
            progress.done += 1;
            saveReferenceProgress(productionId, studioId, progress);
            continue;
          }
          throw new Error(`REFERENCE_PARENT_INVALID: ${resolved.error}`);
        }
        const parentAssets = resolved.parents.map((asset) => ({ id: asset.id, path: asset.path, label: asset.label, ...(asset.hash ? { hash: asset.hash } : {}) }));
        const primaryApp = byId.get(job.app);
        if (!primaryApp) throw new Error(`The image app ${job.app} is not installed.`);
        const alternate = job.mode === "i2i" && job.app !== "h3-image-edit-minimax" && byId.get("h3-image-edit-minimax")
          ? "h3-image-edit-minimax" : undefined;
        const attemptApps = job.mode === "i2i" ? referenceAttemptPlan(job.app, alternate, 2) : referenceAttemptPlan(job.app, undefined, 2);
        let prompt = job.prompt;
        let accepted = false;
        let reasons: string[] = [];
        let entryId: string | undefined;
        let assetId: string | undefined;
        let usedApp = primaryApp;
        let acceptedPrompt = job.prompt;
        // Visual-first recovery: an original identity's earlier rejected candidates are inspected
        // again under the current establishment contract before any fresh generation. This is an
        // audited reinspection, never a manual override of the historical verdict.
        if (isEstablishingJob(job)) {
          const candidates = rejectedReferenceCandidates(productions.snapshot(productionId), job);
          for (const candidate of candidates) {
            const verdict = await inspectReference(job, candidate.path, isolatedStyle,
              parentAssets.map((parent) => ({ path: parent.path, label: parent.label })), state.design);
            progress.audit.push({ label: job.label, blockId: job.blockId, historyId: candidate.sourceRunId, assetId: candidate.id,
              accepted: verdict.accept, reasons: verdict.reasons, defects: verdict.defects, unsupportedDefects: verdict.unsupportedDefects,
              contradictory: verdict.contradictory, incomplete: verdict.incomplete, reinspected: true, previous: "rejected" });
            saveReferenceProgress(productionId, studioId, progress);
            if (!verdict.accept) continue;
            const checkedAt = new Date().toISOString();
            productions.updateAsset(productionId, candidate.id, { lineageQa: reinspectedQa(candidate, verdict, checkedAt) },
              { kind: "system", id: "studio-references" }, `studio-ref:reinspect:${studioId}:${job.blockId}:${candidate.id}`);
            accepted = true;
            acceptedPrompt = candidate.lineage?.prompt ?? job.prompt;
            assetId = candidate.id;
            entryId = candidate.sourceRunId;
            usedApp = byId.get(candidate.lineage?.editApp ?? job.app) ?? primaryApp;
            break;
          }
        }
        for (let attempt = 0; attempt < attemptApps.length && !accepted; attempt += 1) {
          const app = byId.get(attemptApps[attempt]) ?? primaryApp;
          usedApp = app;
          const values: Record<string, unknown> = job.mode === "i2i"
            ? { prompt, expand: false, ...(app.inputs.some((input) => input.id === "resize") ? { resize: false } : {}),
                ...Object.fromEntries(parentAssets.slice(0, Math.max(1, app.inputs.filter((input) => input.type === "image").length)).map((parent, index) => [index === 0 ? "image" : `image_${index + 1}`,
                  { bytes: new Uint8Array(readFileSync(parent.path)), name: basename(parent.path),
                    type: parent.path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg" }])) }
            : { prompt, expand: false, resolution: 2, steps: 6,
                aspect: job.kind === "CHARACTER" || job.kind === "PROP" ? "1:1 (Square)" : "16:9 (Widescreen)" };
          const lineage = {
            canonicalBlockId: job.canonicalBlockId ?? job.blockId, canonicalKey: job.canonicalKey ?? job.key,
            ...(job.variantBlockId ? { variantBlockId: job.variantBlockId, variantKey: job.variantKey } : {}),
            ...(resolved.canonicalAssetId ? { canonicalAssetId: resolved.canonicalAssetId } : parentAssets[0] ? { canonicalAssetId: parentAssets[0].id } : {}),
            parentAssetIds: parentAssets.map((parent) => parent.id),
            parentHashes: Object.fromEntries(parentAssets.map((parent) => [parent.id, parent.hash ?? ""])),
            derivation: job.mode === "i2i" ? (job.kind === "SETTING" ? "angle" as const : "variant" as const) : "t2i" as const,
            ...(app.id !== "h3-image" ? { editApp: app.id } : {}),
            prompt, promptVersion: job.promptVersion,
            qa: { status: "unverified" as const, checkedAt: new Date().toISOString() },
            scope: { productionId, ...(state.episodeId ? { episodeId: state.episodeId } : {}) },
            derivedAt: new Date().toISOString(),
          };
          const entry = startRun(app, values, undefined, `studio-ref:${studioId}:${job.blockId}:${attempt}:${Date.now()}`, undefined,
            { production: { productionId, ...(state.episodeId ? { episodeId: state.episodeId } : {}),
              asset: { productionId, label: job.label, category: job.category }, lineage },
              render: { referencePrompt: prompt, referenceKind: job.kind, referenceMode: job.mode,
                referencePromptVersion: job.promptVersion, referenceParentAssetIds: parentAssets.map((parent) => parent.id),
                referenceAttempt: attempt + 1, referenceApp: app.id } });
          entryId = entry.id;
          let finished = history.get(entry.id);
          for (let i = 0; finished && !REFERENCE_STATUS_DONE.has(finished.status) && i < 600; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            finished = history.get(entry.id);
          }
          if (!finished || finished.status !== "succeeded") throw new Error(`${job.label}: ${finished?.error?.message ?? finished?.status ?? "the run was lost"}`);
          const indexed = indexProductionRun(finished);
          assetId = indexed.production_assets?.[0]?.id;
          if (!assetId) throw new Error(`${job.label} rendered, but its file was not archived (${indexed.asset_registration_error ?? "no asset id"}).`);
          const asset = productions.snapshot(productionId).assets[assetId];
          const verdict = await inspectReference(job, asset?.path ?? "", isolatedStyle,
            parentAssets.map((parent) => ({ path: parent.path, label: parent.label })), state.design);
          progress.audit.push({ label: job.label, blockId: job.blockId, historyId: entry.id, assetId, accepted: verdict.accept,
            reasons: verdict.reasons, defects: verdict.defects, unsupportedDefects: verdict.unsupportedDefects,
            contradictory: verdict.contradictory, incomplete: verdict.incomplete });
          saveReferenceProgress(productionId, studioId, progress);
          if (assetId) productions.updateAsset(productionId, assetId, { lineageQa: {
            status: verdict.accept ? "accepted" : "rejected", reasons: verdict.reasons, checkedAt: new Date().toISOString(),
            ...(verdict.observedAppearance ? { observedAppearance: verdict.observedAppearance } : {}),
          } }, { kind: "system", id: "studio-references" }, `studio-ref:qa:${studioId}:${job.blockId}:${assetId}:${attempt}`);
          if (verdict.accept) { accepted = true; acceptedPrompt = prompt; break; }
          reasons = verdict.reasons;
          const groundedDefects = (verdict.defects ?? []).filter((defect: any) => defect.grounded !== false);
          const defects = groundedDefects.map((defect: any) =>
            `${defect.region || "image"}: observed ${defect.observed || "a deviation"}${defect.expected ? `; contract requires ${defect.expected}` : ""}`);
          const correction = defects.length
            ? defects.join("; ")
            : verdict.contradictory || (verdict.unsupportedDefects ?? []).length
              ? "the previous rejection had no grounded concrete defect. Regenerate strictly from the canonical reference contract: exactly the intended subject or style study, plain neutral background, no environment panel, no unrelated objects, anatomy or invented requirements."
              : reasons.join("; ");
          prompt = `${job.prompt}\n\nCORRECTION: The previous attempt was rejected: ${correction}. ${job.mode === "i2i" ? "Keep the original canonical parent exactly; change only the requested variation, and do not add, duplicate or move any fixture." : "Keep only the intended subject and its own required attributes; remove every unrelated object, environment panel and cross-entity attribute."}`;
        }
        if (!accepted) {
          if (job.optional) {
            progress.audit.push({ label: job.label, blockId: job.blockId, accepted: false, reasons, skipped: true });
            progress.done += 1;
            saveReferenceProgress(productionId, studioId, progress);
            continue;
          }
          const code = job.mode === "t2i" ? "REFERENCE_CANONICAL_UNRESOLVED" : "REFERENCE_VARIANT_UNRESOLVED";
          throw new Error(`${code}: ${job.label}: reference QA rejected ${attemptApps.length} attempt(s): ${reasons.join("; ")}`);
        }
        const asset = productions.snapshot(productionId).assets[assetId!];
        if (!asset) throw new Error(`${job.label}: the accepted asset disappeared.`);
        const after = productions.snapshot(productionId).lockedBlocks[job.blockId];
        const previousAsset = after.source?.assetIds?.[0];
        // The accepted image establishes the visual identity: keep the observed appearance as the
        // authority, preserve the original design intent for audit, and never let the initial
        // proposal keep competing with the accepted pixels.
        productions.recordLockedBlock(productionId, { id: after.id, kind: after.kind, key: after.key, label: after.label, text: after.text,
          status: "draft", stale: null,
          source: acceptedReferenceSource(after, { asset, observedAppearance: asset.lineage?.qa?.observedAppearance,
            prompt: acceptedPrompt, appId: usedApp.id, establishing: isEstablishingJob(job), parentAssets }) },
          { kind: "system", id: "studio-references" }, `studio-ref:${studioId}:${job.blockId}:${asset.id}`);
        // A changed canonical parent invalidates every descendant variant: they must be re-derived,
        // never silently kept as if the parent had not changed.
        if (previousAsset && previousAsset !== asset.id) {
          // Every descendant, not only direct children: a chain A <- B <- C must invalidate B and C.
          const all = Object.values(productions.snapshot(productionId).lockedBlocks);
          const pending = [after.id, after.key];
          const seen = new Set<string>();
          while (pending.length) {
            const parent = pending.shift()!;
            for (const variant of all.filter((row) => row.variantOf === parent && !seen.has(row.id))) {
              seen.add(variant.id);
              productions.recordLockedBlock(productionId, { id: variant.id, kind: variant.kind, key: variant.key, label: variant.label,
                text: variant.text, status: "stale", source: { ...variant.source, assetIds: [], assetHashes: {} } },
                { kind: "system", id: "studio-references" }, `studio-ref:${studioId}:${variant.id}:parent-changed:${asset.id}`);
              pending.push(variant.id, variant.key);
            }
          }
        }
        progress.done += 1;
        saveReferenceProgress(productionId, studioId, progress);
      }
      if (options.onlyBlockIds?.length) {
        for (const [blockId, previous] of previousAssets) {
          const after = productions.snapshot(productionId).lockedBlocks[blockId];
          const active = after?.source?.assetIds?.[0];
          if (active && !previous.includes(active))
            finalizeReferenceActivation({ store: productions, productionId, runId, blockId, previousAssetIds: previous,
              reason: options.reason ?? "targeted reference repair",
              commandKey: options.commandKey ?? `studio-ref-repair:${studioId}:${blockId}:${active}`,
              ...(options.textOverrides?.[blockId] ? { canonicalText: options.textOverrides[blockId],
                canonicalTextReason: "Persisted native creative-plan identity description replaced a stale legacy setting text" } : {}) });
        }
      }
      if (options.resume !== false && !options.onlyBlockIds?.length) await studio().control(studioId, productionId, "resume");
      progress.finishedAt = new Date().toISOString();
      saveReferenceProgress(productionId, studioId, progress);
    } catch (error) {
      progress.error = (error as Error).message;
      progress.finishedAt = new Date().toISOString();
      saveReferenceProgress(productionId, studioId, progress);
      console.error(`[studio references] ${studioId}: ${progress.error}`);
    }
  })();
  return { started: true, total: plan.length, running: true };
}

const cleanText = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const uniqueBy = <T>(values: T[], key: (value: T) => string) => {
  const seen = new Set<string>();
  return values.filter((value) => { const id = key(value); if (seen.has(id)) return false; seen.add(id); return true; });
};

function creativeIdentityText(state: any, block: any): string | undefined {
  const identity = state.creativePlan?.identities?.find((row: any) =>
    (block.kind === "SETTING" ? row.kind === "setting" : block.kind === "CHARACTER" ? row.kind === "character" : row.kind === "prop")
    && String(row.key ?? "").toUpperCase() === block.key.toUpperCase());
  const description = cleanText(identity?.description);
  return block.kind === "SETTING" && description && description !== cleanText(block.text) ? description : undefined;
}

function referenceRepairJob(snapshot: any, state: any, block: any): ReferenceJob {
  const styleText = cleanText(state.identity?.style) || cleanText(state.options?.style) || cleanText(state.design?.style);
  const jobs = referencePlan(snapshot, state.identity, { force: true, style: styleText, design: state.design,
    brief: state.brief, references: state.options?.references, plan: state.creativePlan, verifyFiles: false,
    native: state.options?.creative === "native" });
  return jobs.find((job) => job.blockId === block.id || job.key === block.key) ?? {
    blockId: block.id, kind: block.kind, key: block.key, label: block.label, mode: "t2i", app: "h3-image",
    category: block.kind === "CHARACTER" ? "characters" : block.kind === "SETTING" ? "environments" : "props",
    promptVersion: REFERENCE_PROMPT_VERSION, prompt: block.text, canonicalBlockId: block.id, canonicalKey: block.key,
  };
}

async function adoptStudioReference(input: {
  studioId: string; productionId: string; runId: string; blockId: string; newAssetId: string;
  reason: string; commandKey: string;
}) {
  const snapshot = productions.snapshot(input.productionId);
  const run = snapshot.productionRuns?.[input.runId];
  const state = run?.studio;
  const block = snapshot.lockedBlocks[input.blockId];
  const asset = snapshot.assets[input.newAssetId];
  if (!run || !state) throw new InputError("Unknown studio run");
  if (!block) throw new InputError(`Unknown canonical block ${input.blockId}`);
  if (!asset || asset.kind !== "image" || !asset.path || !existsSync(asset.path))
    throw new InputError(`REPLACEMENT_ASSET_INVALID: ${input.newAssetId} is not a readable image asset.`);
  if ((block.source.assetIds ?? []).includes(asset.id)) {
    const readiness = auditNativeProductionReadiness({ snapshot, run, apps: byId });
    return { alreadyActive: true, blockId: block.id, identityKey: block.key, activeAssetId: asset.id, readiness };
  }
  // The native creative plan owns the current episode's identity description. A legacy block may
  // carry a generic placeholder ("the established setting"); use the persisted plan description
  // for the replacement QA and activate it with the new reference in the same transaction.
  const canonicalText = creativeIdentityText(state, block);
  const repairBlock = canonicalText ? { ...block, text: canonicalText } : block;
  const repairSnapshot = canonicalText ? { ...snapshot, lockedBlocks: { ...snapshot.lockedBlocks, [block.id]: repairBlock } } : snapshot;
  const job = referenceRepairJob(repairSnapshot, state, repairBlock);
  const styleText = cleanText(state.identity?.style) || cleanText(state.options?.style) || cleanText(state.design?.style);
  const verdict = await inspectReference(job, asset.path, styleText, [], state.design);
  if (!verdict.accept)
    throw new InputError(`REFERENCE_QA_REJECTED: ${asset.label}: ${verdict.reasons.join("; ") || "the native reference QA rejected the replacement"}. The previous canonical reference was not changed.`);
  const result = await commitReferenceReplacement({
    store: productions, productionId: input.productionId, runId: input.runId, blockId: block.id, newAssetId: asset.id,
    reason: input.reason, adoptionSource: asset.lineage ? "production-asset-adoption" : "library-reference-adoption",
    ...(canonicalText ? { canonicalText, canonicalTextReason: "Persisted native creative-plan identity description replaced a stale legacy setting text" } : {}),
    actor: { kind: "agent", id: "studio-reference-repair" }, commandKey: input.commandKey,
    qa: async () => ({ accept: verdict.accept, reasons: verdict.reasons, observedAppearance: verdict.observedAppearance }),
  });
  const next = productions.snapshot(input.productionId);
  const readiness = auditNativeProductionReadiness({ snapshot: next, run: next.productionRuns[input.runId], apps: byId });
  return { ...result, readiness };
}


function indexProductionRun(entry: import("./history.ts").Entry, owner?: string) {
  if (guard.hosted || entry.status !== "succeeded" || !entry.finished || !entry.production?.productionId) return {};
  try {
    const snapshot = productions.snapshot(entry.production.productionId);
    const scope = checkedProductionScope(snapshot, entry.production);
    let assets = entry.productionAssetIds?.map(id => snapshot.assets[id]).filter(Boolean);
    if (!assets) {
      const files = entry.outputs.map(output => ({ ...output, path: history.file(entry.id, output.file, owner ?? entry.owner) ?? "" }));
      assets = archiveProductionOutputs(productions, outDir, scope, entry.id, entry.app, files,
        String(entry.values.production_build_id ?? "") || undefined);
      history.setProductionAssets(entry, assets.map(asset => asset.id));
    }
    return { production_assets: assets.map(({id, kind, label, category, tags, path}) => ({id, kind, label, category, tags, path})) };
  } catch (error) {
    return { asset_registration_error: (error as Error).message };
  }
}

/**
 * Persist a window's declared new identities before composition, so the same identity is reused
 * for every later segment of the scene/episode instead of being re-invented or mapped onto an
 * unrelated block. Never rewrites an existing key: a silent collision is an error.
 */
function persistNovelIdentities(values: Values) {
  const productionId = String(values.production_id ?? "").trim();
  if (!productionId) return undefined;
  const declared = collectNovelIdentities(values as Record<string, unknown>);
  if (!declared.length) return undefined;
  let snapshot = productions.snapshot(productionId);
  const created: string[] = [];
  const reused: string[] = [];
  for (const { identity, sceneId, episodeId } of declared) {
    if (identity.recurring === false) continue;
    const key = String(identity.key ?? identity.label).trim().toUpperCase().replace(/\s+/g, "_");
    const existing = Object.values(snapshot.lockedBlocks ?? {}).find((block) =>
      block.kind === identity.kind && !block.variantOf && (block.key === key || block.label.toLowerCase() === identity.label.toLowerCase()));
    if (existing) {
      reused.push(existing.id);
      const candidate = makeLockedBlock(productionId, { kind: identity.kind, key, label: identity.label, text: identity.text,
        source: { method: "text" } }, { kind: "system", id: "novel-identity" });
      if (existing.hash !== candidate.hash)
        throw new InputError(`NOVEL_IDENTITY_CONFLICT: ${identity.label} already has canonical block ${existing.key}. Use a variant instead of rewriting it.`, [{ code: "NOVEL_IDENTITY_CONFLICT", field: "segment_windows", message: "a recurring identity cannot be silently replaced" }]);
      continue;
    }
    snapshot = productions.recordLockedBlock(productionId, {
      kind: identity.kind, key, label: identity.label, text: identity.text,
      source: { method: "text", ...(sceneId ? { sceneId } : {}), ...(episodeId ? { episodeId } : {}) },
    }, { kind: "system", id: "novel-identity" }, `novel:${productionId}:${key}`);
    const block = Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.kind === identity.kind && row.key === key);
    if (block) created.push(block.id);
  }
  return { created, reused };
}

/** Post-generation QA: resolve the run's candidate, start the native observer when asked, evaluate once recorded. */
function qualityAssuranceForRun(entry: import("./history.ts").Entry, owner: string | undefined, start: boolean) {
  const productionId = String(entry.production?.productionId ?? entry.values.production_id ?? "").trim();
  const sceneId = String(entry.production?.sceneId ?? entry.values.production_scene_id ?? "").trim();
  if (!productionId || !sceneId) return { status: "unavailable", checksNotPerformed: [
    "The run is not scoped to a production scene, so no candidate observation can be attached.",
  ] };
  if (entry.status !== "succeeded") return { status: "blocked", reason: `run is ${entry.status}, not succeeded`, checksNotPerformed: ["Only a succeeded render can be observed."] };
  let snapshot = productions.snapshot(productionId);
  if (!snapshot.scenes.some((scene) => scene.id === sceneId))
    return { status: "unavailable", checksNotPerformed: [`Scene ${sceneId} was removed from the production.`] };
  const scene = snapshot.scenes.find((item) => item.id === sceneId);
  let candidate = Object.values(snapshot.candidates ?? {}).find((item) =>
    item.sourceRunId === entry.id && item.bindings?.some((binding) => binding.sceneId === sceneId));
  if (!candidate) {
    if (!start) return { status: "not_started", action: { method: "POST", note: "Start the native observation for this run." },
      checksNotPerformed: ["No candidate observation exists for this run yet."] };
    const windows = (() => {
      const raw = entry.values.segment_windows;
      try { return ((typeof raw === "string" ? JSON.parse(raw) : raw)?.windows ?? []) as Array<{ end?: number; prompt?: string }>; } catch { return []; }
    })();
    const candidateId = `qa-${entry.id}`.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 120);
    const outputs = entry.outputs.map((output) => {
      const path = history.file(entry.id, output.file, owner) ?? "";
      const probe = output.type === "video" && path ? probeMedia(path) : null;
      return { type: output.type as "video" | "image" | "audio" | "text" | "file", file: output.file, name: output.name, path,
        ...(path ? { hash: hashFile(path) } : {}), ...(probe?.fps ? { fps: probe.fps } : {}),
        ...(probe?.frameCount ? { frameCount: probe.frameCount } : {}), ...(probe?.duration ? { duration: probe.duration } : {}) };
    });
    const video = outputs.find((output) => output.type === "video");
    const frames = Math.max(5, Number(windows.at(-1)?.end) || video?.frameCount || 175);
    snapshot = productions.registerCandidate(productionId, {
      id: candidateId, label: `${entry.app} ${entry.id}`, source: "history", sourceRunId: entry.id, app: entry.app,
      prompt: String(windows[0]?.prompt ?? entry.values.global_prompt ?? ""),
      outputs, render: entry.render,
      bindings: [{ id: `${candidateId}-b001`, sceneId, timelineStartFrame: 0, timelineEndFrame: frames, segmentIndex: 0, runId: entry.id }],
    }, { kind: "system", id: "quality-assurance" }, `qa-candidate:${entry.id}:${sceneId}`);
    candidate = Object.values(snapshot.candidates ?? {}).find((item) => item.id === candidateId);
  }
  if (!candidate) return { status: "unavailable", checksNotPerformed: ["Candidate registration failed."] };
  const observationsForCandidate = Object.values(snapshot.observations ?? {})
    .filter((observation) => observation.candidateId === candidate!.id && observation.report)
    .sort((a, b) => Number(a.revision ?? 0) - Number(b.revision ?? 0) || a.createdAt.localeCompare(b.createdAt));
  const latest = observationsForCandidate.at(-1);
  if (latest?.report) {
    const expectations = buildRunQaExpectations(entry.values, entry.render);
    const qa = evaluateObservationReport(latest.report, expectations);
    return { status: qa.status, phase: "complete", candidateId: candidate.id,
      observationId: latest.id, observedAt: latest.createdAt,
      qa, checksNotPerformed: qa.missingChecks };
  }
  if (!start) return { status: "pending", candidateId: candidate.id, checksNotPerformed: ["No completed observation is recorded yet."] };
  const referenceAssetIds: string[] = [];
  const visualFrames = 6;
  const job = observations().start(productionId, {
    sceneId, candidateId: candidate.id, profile: "fast",
    options: { visual: true, asr: true, comparison: true, visualFrames },
    referenceAssetIds, requestKey: `qa:${entry.id}:${candidate.id}`,
  }, { kind: "system", id: "quality-assurance" });
  return { status: "started", candidateId: candidate.id, jobId: job.id,
    observer: { requested: "auto", mode: "auto", note: "auto falls back to Riverfield's native observer and Whisper Turbo" },
    checksNotPerformed: ["QA is running; read get_observation_job / quality-assurance again after it finishes."] };
}

/** Load only the production data the identity layer needs, with current source hashes. */
function lockedContext(productionId: string) {
  if (!productionId) return undefined;
  let snapshot: ReturnType<typeof productions.snapshot>;
  try { snapshot = productions.snapshot(productionId); } catch { return undefined; }
  if (!Object.keys(snapshot.lockedBlocks ?? {}).length) return undefined;
  const hashes: Record<string, string | null> = {};
  for (const block of Object.values(snapshot.lockedBlocks)) for (const assetId of block.source.assetIds) {
    if (assetId in hashes) continue;
    const asset = snapshot.assets[assetId];
    hashes[assetId] = asset?.path && existsSync(asset.path) ? hashFile(asset.path) : null;
  }
  return { snapshot, blocks: staleOverlay(activeBlocks(snapshot), snapshot.assets, hashes) };
}

function lockedRunConsistency(app: App, values: Values) {
  const productionId = typeof values.production_id === "string" ? values.production_id.trim() : "";
  const context = lockedContext(productionId);
  if (!context) return { values };
  return applyLockedBlocks({ app, values: values as Record<string, unknown>, snapshot: context.snapshot }) as { values: Values; report?: LockedBlockReport };
}

/** Compose the prepared prompt strings and hash exactly what the graph will receive. */
function composePreparedPrompts(app: App, values: Values, patch: Record<string, unknown>, segments: { segment: number }[]) {
  const final = resolveValues(app, { ...values, ...patch, prompt_enhancer: false });
  const consistency = lockedRunConsistency(app, final);
  const composed = consistency.values;
  for (const key of ["segment_windows", "segment_prompts", "prompt", "global_prompt"])
    if (typeof composed[key] === "string" && composed[key] !== final[key]) patch[key] = composed[key];
  workspacePromptHashes(composed, segments as never);
  enforceLockedApproval(consistency.report, composed);
  return { patch, values: composed, report: consistency.report };
}

function lockedBlockPolicy(values: Values): LockedBlocksPolicy {
  const value = String(values.locked_blocks_policy ?? "auto");
  return value === "require_approved" || value === "off" ? value : "auto";
}

function promptTexts(values: Values): string[] {
  const raw = values.segment_windows;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const spec = JSON.parse(raw) as { windows?: Array<{ prompt?: unknown }> };
      if (Array.isArray(spec.windows)) return spec.windows.map((window) => String(window?.prompt ?? ""));
    } catch { /* a malformed timeline is reported later by the validator */ }
  }
  const single = String(values.global_prompt ?? values.prompt ?? "").trim();
  return single ? [single] : [];
}

/** Pure T2V includes the explicit flag and the effective FL2VA-with-no-media shape. */
function effectivelyPureT2V(app: App, values: Values): boolean {
  if (isPureT2V(values as Record<string, unknown>)) return true;
  if (String(values.flex_mode ?? "") === "ref2va") return false;
  const media = app.inputs.filter((input) => ["image", "video", "audio"].includes(input.type));
  if (media.some((input) => Boolean(values[input.id]))) return false;
  const hasTimeline = app.inputs.some((input) => input.id === "segment_windows");
  if (!hasTimeline && app.inputs.some((input) => input.id === "prompt") && media.length === 0) return true;
  if (String(values.flex_mode ?? "") !== "fl2va") return false;
  const raw = values.segment_windows;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const spec = JSON.parse(raw) as { windows?: Array<{ images?: unknown[]; audios?: unknown[]; first_frame?: unknown; last_frame?: unknown }> };
      if (Array.isArray(spec.windows) && spec.windows.some((window) => (window.images?.length ?? 0) > 0 ||
        (window.audios?.length ?? 0) > 0 || window.first_frame != null || window.last_frame != null)) return false;
    } catch { return false; }
  }
  return true;
}

/** The production identity work a run needs before it can claim consistency. */
function autoInitContext(app: App, values: Values) {
  if (!effectivelyPureT2V(app, values)) return undefined;
  const productionId = String(values.production_id ?? "").trim();
  if (!productionId) return undefined;
  const policy = lockedBlockPolicy(values);
  if (policy === "off") return undefined;
  let snapshot: ReturnType<typeof productions.snapshot>;
  try { snapshot = productions.snapshot(productionId); } catch { return undefined; }
  const sceneId = String(values.production_scene_id ?? "").trim() || undefined;
  const prompts = promptTexts(values);
  const isFresh = (block: import("./production-types.ts").LockedBlock, asset: import("./production-types.ts").Asset) => {
    if (block.status === "stale") return false;
    const hash = asset.path && existsSync(asset.path) ? hashFile(asset.path) : null;
    return Boolean(hash) && block.source.assetHashes[asset.id] === hash;
  };
  if (!needsLockedBlockInitialization({ snapshot, prompts, sceneId, policy, isFresh })) return undefined;
  return { productionId, sceneId, policy, prompts, snapshot };
}

/** Analyze only the missing identities, through the same native observer the production UI uses. */
async function ensureLockedBlocksForRun(app: App, values: Values, onProgress?: (done: number, total: number) => void, studioId?: string): Promise<(EnsureLockedBlocksResult & { model: string }) | undefined> {
  const context = autoInitContext(app, values);
  if (!context) return undefined;
  const model = observerModel(String(values.locked_blocks_model ?? "").trim() || DEFAULT_OBSERVER_MODEL_ID);
  const observer = createObserverApp(model);
  // A long production can name more characters/sets than the old 24-asset guard. The observer
  // analyses are bounded by the explicit maximum; a transient worker restart is retried instead
  // of failing the whole render.
  const complete = async (input: Record<string, unknown>, signal?: AbortSignal, progress?: { index: number; total: number }) => {
    if (studioId) {
      const image = taskFile(input.frame1, join(outDir, "studio-text-tasks"));
      const text = await studioTextTasks.request({
        productionId: context.productionId, studioId, kind: "asset_analysis", progress,
        system: String(input.system_prompt ?? ""), prompt: String(input.prompt ?? ""),
        images: image ? [image] : [], audio: [], videos: [],
        ...(input.max_output_tokens ? { maxTokens: Number(input.max_output_tokens) } : {}),
        responseFormat: "text", signal,
      });
      return { text };
    }
    const local = createLocalObserverComplete({ halogen, runner: getRunner(), capability: "asset" });
    if (!local)
      throw new Error("HALOGEN_REQUIRED: the native locked-identity observer is unavailable. Legacy ComfyUI observers are not a fallback.");
    return local(input, signal);
  };
  const result = await ensureLockedBlocks({
    snapshot: context.snapshot, prompts: context.prompts, sceneId: context.sceneId, policy: context.policy,
    maxAssets: 64,
    analyze: async (asset, kind, progress) => {
      const analysis = await analyzeAsset({ asset, kind, model: model.id, complete: (input, signal) => complete(input, signal, progress) });
      return { text: analysis.text, assetHash: analysis.assetHash, model: model.id };
    },
    record: ({ asset, kind, text, assetHash, model: usedModel }) => {
      const existing = Object.values(context.snapshot.lockedBlocks ?? {})
        .find((block) => block.kind === kind && !block.variantOf && block.source.assetIds.includes(asset.id));
      const identity = existing ? { key: existing.key, label: existing.label } : blockIdentityFor(asset);
      const next = productions.recordLockedBlock(context.productionId, {
        ...(existing ? { id: existing.id } : {}), kind, key: identity.key, label: identity.label, text,
        source: { method: "asset-analysis", assetIds: [asset.id], assetHashes: { [asset.id]: assetHash ?? "" },
          analysisVersion: LOCKED_BLOCK_ANALYSIS_VERSION, model: usedModel, promptVersion: LOCKED_BLOCK_ANALYSIS_PROMPT_VERSION },
      }, { kind: "system", id: "locked-blocks-auto" }, `locked-auto:${asset.id}:${assetHash ?? ""}`);
      return Object.values(next.lockedBlocks).find((block) => block.kind === kind && block.source.assetIds.includes(asset.id));
    },
    isFresh: (block, asset) => {
      const hash = asset.path && existsSync(asset.path) ? hashFile(asset.path) : null;
      return block.status !== "stale" && analysisCacheMatches(block, asset, hash, model.id);
    },
    ...(onProgress ? { onProgress } : {}),
  });
  return { ...result, model: model.id };
}

function enforceLockedApproval(report: LockedBlockReport | undefined, values: Values) {
  if (!report || lockedBlockPolicy(values) !== "require_approved") return;
  if (report.unapproved.length)
    throw new InputError(`LOCKED_BLOCKS_NOT_APPROVED: approve ${report.unapproved.join(", ")} before rendering under the require_approved policy.`, [{ code: "LOCKED_BLOCKS_NOT_APPROVED", field: "production_id", message: "draft identity blocks are not allowed" }]);
}

type DwdWindow = { prompt?: string; start?: number; end?: number; frames?: number; seconds?: number; seed?: number;
  images?: Array<number | string>; sources?: Record<string, import("./runner.ts").FileValue> };

const DWD_REFERENCE_APP = "h3-dwd-ultraframe";
const DWD_TEXT_APP = "h3-dwd-t2v";
const DWD_BUILD_APP = "h3-dwd-build";
const DWD_BUILD_TEXT_APP = "h3-dwd-t2v-build";
const DWD_DIRECTOR_APP = "h3-dwd-director";
const DWD_CUSTOM_PRESET = "Custom (use Low-Res & High-Res below)";
const DWD_TERMINAL = new Set(["succeeded", "failed", "canceled", "expired", "lost"]);

const DWD_MAX_FRAMES = 362;

/** The same geometry the Director panel previews: multiples of 32 with DWD's 512 px floor. */
function dwdDimensions(megapixels: number, aspect: string) {
  const native = resolutionFor(aspect, megapixels, 32, 512);
  return native ? { width: native.width, height: native.height, megapixels: native.megapixels } : { width: 896, height: 512, megapixels: 0.44 };
}

const DWD_BUILD_MODE = "1+1 Draft (2 steps — Ultra-Fast)";
// Production is 2 denoise steps plus the single upscale step (2+1), at 0.97 MP. The 3+1
// four-step schedule is never implicit: only an explicit 3+1 request selects it.
const DWD_PRODUCTION_MODE = "2+1 Fast (3 steps — Recommended)";
const DWD_FOUR_STEP_MODE = "3+1 Cinema (4 steps — Max Quality)";

/** The "(1920x1088 <- 1344x768)" suffix of the node's preset labels: high first, then low. */
function dwdPresetDims(preset: string) {
  const match = /(\d+)x(\d+)\s*<-\s*(\d+)x(\d+)/.exec(preset);
  if (!match) return undefined;
  const high = { width: Number(match[1]), height: Number(match[2]) };
  const low = { width: Number(match[3]), height: Number(match[4]) };
  const megapixels = (d: { width: number; height: number }) => d.width * d.height / 1048576;
  return { low: { ...low, megapixels: megapixels(low) }, high: { ...high, megapixels: megapixels(high) } };
}

function dwdRenderOptions(values: Values) {
  const profile = String(values.render_profile ?? "");
  const modeValue = typeof values.mode === "string" ? values.mode : "";
  const presetValue = typeof values.resolution_preset === "string" ? values.resolution_preset : "";
  // The Director panel owns mode + resolution (the node's own presets); the Studio owns the
  // build/production tiers. A GUI run therefore carries mode/resolution_preset; a studio run does not.
  const custom = Boolean(modeValue || presetValue);
  const explicit = /steps/i.test(modeValue) ? modeValue : "";
  const fourStep = explicit === DWD_FOUR_STEP_MODE || values.dwd_four_steps === true || values.dwd_four_steps === "true";
  const aspect = String(values.aspect ?? "16:9 (Widescreen)");
  // Build & Test is a direct two-step render at the 0.4 MP working size, with no upscale at all.
  if (!custom && profile === "build") {
    const low = dwdDimensions(Number(values.build_megapixels) > 0 ? Number(values.build_megapixels) : 0.4, aspect);
    return { custom: false, build: true, mode: DWD_BUILD_MODE, profile: "build", preset: "", low, high: undefined, dims: low };
  }
  const mode = fourStep ? DWD_FOUR_STEP_MODE : explicit || DWD_PRODUCTION_MODE;
  const declared = profile === "production" ? "production" : profile === "build" ? "build" : "legacy";
  if (custom) {
    const named = presetValue && presetValue !== DWD_CUSTOM_PRESET ? presetValue : "";
    if (named) {
      const parsed = dwdPresetDims(named);
      return { custom: true, build: false, mode, profile: declared, preset: named, low: undefined, high: undefined,
        dims: parsed?.low, out: parsed?.high };
    }
    const low = Number(values.low_res_width) > 0 && Number(values.low_res_height) > 0
      ? { width: Number(values.low_res_width), height: Number(values.low_res_height),
          megapixels: Number(values.low_res_width) * Number(values.low_res_height) / 1048576 }
      : dwdDimensions(0.4, aspect);
    const high = Number(values.high_res_width) > 0 && Number(values.high_res_height) > 0
      ? { width: Number(values.high_res_width), height: Number(values.high_res_height),
          megapixels: Number(values.high_res_width) * Number(values.high_res_height) / 1048576 }
      : dwdDimensions(0.97, aspect);
    return { custom: true, build: false, mode, profile: declared, preset: DWD_CUSTOM_PRESET, low, high, dims: low, out: high };
  }
  // Production is 2+1: the same 0.4 MP base, then the upscale and its single refinement step.
  const low = dwdDimensions(Number(values.build_megapixels) > 0 ? Number(values.build_megapixels) : 0.4, aspect);
  const highMegapixels = Number(values.megapixels) > 0 ? Number(values.megapixels)
    : Number(values.production_megapixels) > 0 ? Number(values.production_megapixels) : 0.97;
  const high = dwdDimensions(highMegapixels, aspect);
  return { custom: false, build: false, mode, profile: profile === "production" ? "production" : "legacy",
    preset: DWD_CUSTOM_PRESET, low, high, dims: low, out: high };
}

/** One window references pictures by their Material Planner index (or by an explicit slot). */
function dwdWindowFiles(window: DwdWindow, values: Values): Record<string, import("./runner.ts").FileValue> {
  const out: Record<string, import("./runner.ts").FileValue> = {};
  const add = (key: string | undefined) => {
    if (!key) return;
    const value = values[key];
    if (!value || typeof value !== "object" || !(value as import("./runner.ts").FileValue).bytes) return;
    out[`image${Object.keys(out).length + 1}`] = value as import("./runner.ts").FileValue;
  };
  for (const [slot, value] of Object.entries(window.sources ?? {})) {
    if (value && typeof value === "object" && (value as import("./runner.ts").FileValue).bytes) {
      out[`image${Object.keys(out).length + 1}`] = value;
    }
  }
  for (const item of Array.isArray(window.images) ? window.images : []) {
    if (typeof item === "number") add(`image${item + 1}`);
    else add(String(item));
  }
  return out;
}

/** MiniMax H3 only samples 17k+5 frames (22..362); the build graph has no config node to snap it. */
function dwdSnapFrames(frames: number): number {
  const f = Math.max(22, Math.min(DWD_MAX_FRAMES, Math.round(frames)));
  const k = Math.max(1, Math.min(21, Math.round((f - 5) / 17)));
  return 17 * k + 5;
}

function dwdWindowFrames(window: DwdWindow): number {
  const range = Number(window.end) - Number(window.start);
  if (Number.isFinite(range) && range >= 5) return Math.round(range);
  if (Number(window.frames) >= 5) return Math.round(Number(window.frames));
  if (Number(window.seconds) > 0) return Math.round(Number(window.seconds) * 24);
  return 124;
}

function dwdWindows(values: Values): DwdWindow[] {
  let spec: unknown;
  try { spec = typeof values.segment_windows === "string" ? JSON.parse(values.segment_windows) : values.segment_windows; }
  catch { throw new InputError("segment_windows is not valid JSON"); }
  const windows = (spec as { windows?: unknown })?.windows;
  if (!Array.isArray(windows)) throw new InputError("segment_windows carries no windows");
  return windows as DwdWindow[];
}

function dwdChildEntry(row: Entry): DwdChildEntry {
  return { id: row.id, app: row.app, status: row.status, created: row.created, started: row.started, finished: row.finished,
    total: row.total, seconds: row.seconds, values: row.values as Record<string, unknown>, render: row.render as Record<string, unknown> | undefined,
    inputs: row.inputs, outputs: row.outputs, ...(row.lineage ? { lineage: row.lineage } : {}), error: row.error };
}

/**
 * Start (or durably resume) a multi-window DWD run and return its history entry at once.
 *
 * A parent History entry owns the full segment_windows and the ordered reference manifest; each
 * window/part is a child History entry. Every completed part is written to `dwd-batch.json` before
 * the next one starts, so a GPU reset, a web restart or an operating-system crash never discards a
 * valid window. A retry with the same requestKey reopens the same parent and reuses only children
 * whose prompt, seed, frames, mode, resolution, references and output bytes still verify.
 */
const activeDwdBatches = new Set<string>();
function startDwdBatch(app: App, values: Values, requestKey?: string, owner?: string,
  meta?: { render?: Record<string, unknown>; lineage?: Record<string, unknown> }) {
  const options = dwdRenderOptions(values);
  const buildTier = options.build;
  const referenceApp = byId.get(buildTier ? DWD_BUILD_APP : DWD_REFERENCE_APP);
  const textApp = byId.get(buildTier ? DWD_BUILD_TEXT_APP : DWD_TEXT_APP);
  if (!referenceApp) throw new InputError(buildTier ? "h3-dwd-build is not installed" : "h3-dwd-ultraframe is not installed");
  const windows = dwdWindows(values);
  if (!windows.length) throw new InputError("The timeline has no windows to render");
  const pureText = values.pure_t2v === true || values.pure_t2v === "true";
  const hasReferenceWindow = !pureText && windows.some((window) => Object.keys(dwdWindowFiles(window, values)).some((slot) => /^image\d+$/.test(slot)));
  const batchH3Profile = !buildTier && hasReferenceWindow && h3OptimizedProfileSelected()
    ? { id: h3OptimizedProfile().id, templateSha256: h3OptimizedProfile().graph.sha256 } : undefined;
  if (windows.length > 128) throw new InputError("At most 128 windows per run");
  // One durable parent per request key. A failed parent is reopened instead of creating a second
  // batch that would duplicate every window still on the GPU queue.
  const previous = requestKey ? history.findRequest(requestKey, owner) : undefined;
  if (previous && previous.app !== app.id) throw new InputError("This idempotency key belongs to another app");
  if (previous && !["failed", "canceled", "lost"].includes(previous.status) && activeDwdBatches.has(previous.id)) return history.view(previous);
  // A batch is frozen to the workflows that actually rendered its verified windows. A workflow
  // change (for example the dense-backend correction) must not silently reuse those clips.
  if (previous) {
    const previousDirectory = history.directory(previous.id);
    const previousManifest = previousDirectory ? readManifest(previousDirectory) : null;
    const previousH3 = previousManifest?.h3Profile;
    if (batchH3Profile && previousH3 && (previousH3.id !== batchH3Profile.id || previousH3.templateSha256 !== batchH3Profile.templateSha256))
      throw new InputError(`DWD_FROZEN_WORKFLOW_MISMATCH: the H3 optimized profile changed (${previousH3.id} -> ${batchH3Profile.id}). Start a new batch or revision.`);
    if (batchH3Profile && !previousH3 && (previousManifest?.parts ?? []).some((part) => part.state === "succeeded" || part.state === "reused"))
      throw new InputError("DWD_FROZEN_WORKFLOW_MISMATCH: the recovered batch predates the H3 optimized profile. Start a new batch or revision.");
    if (previousH3 && !batchH3Profile && (previousManifest?.parts ?? []).some((part) => part.state === "succeeded" || part.state === "reused"))
      throw new InputError("DWD_FROZEN_WORKFLOW_MISMATCH: the recovered batch used the H3 optimized profile but the current request selected the standard graph. Start a new batch or revision.");
    const appIds = new Set([
      ...Object.keys(previousManifest?.frozenExecution?.workflows ?? {}),
      ...(previousManifest?.parts ?? []).filter((part) => part.frozenWorkflowHash).map((part) => part.app),
    ]);
    const current: Record<string, string | undefined> = {};
    for (const appId of appIds) {
      const target = byId.get(appId);
      current[appId] = target ? batchWorkflowHash(target) : undefined;
    }
    const mismatch = frozenWorkflowMismatch(previousManifest?.frozenExecution, current);
    if (mismatch) throw new InputError(`DWD_FROZEN_WORKFLOW_MISMATCH: ${mismatch}. The recovered windows stay frozen; start a new batch or revision for the corrected execution.`);
    for (const part of previousManifest?.parts ?? []) {
      const currentHash = current[part.app];
      if (part.frozenWorkflowHash && currentHash && part.frozenWorkflowHash !== currentHash)
        throw new InputError(`DWD_FROZEN_WORKFLOW_MISMATCH: ${part.label} was rendered with the ${part.app} workflow ${part.frozenWorkflowHash.slice(0, 12)}, but the installed workflow is ${currentHash.slice(0, 12)}. The recovered windows stay frozen; start a new batch or revision.`);
    }
  }
  const referenceManifest: DwdBatchReference[] = ((meta?.render?.referenceManifest ?? []) as Array<Record<string, unknown>>)
    .map((row) => ({ picture: Number(row.picture), assetId: String(row.assetId),
      ...(row.label ? { label: String(row.label) } : {}), ...(row.kind ? { kind: String(row.kind) } : {}),
      ...(row.key ? { key: String(row.key) } : {}), ...(row.blockId ? { blockId: String(row.blockId) } : {}),
      ...(typeof row.hash === "string" ? { hash: row.hash } : {}) }));
  // Hash the actual submitted bytes, not a label: the manifest must detect a replaced reference.
  const submittedHash = (slot: string): string | null => {
    const value = (values as Record<string, unknown>)[slot];
    return value && typeof value === "object" && (value as { bytes?: Uint8Array }).bytes instanceof Uint8Array
      ? createHash("sha256").update((value as { bytes: Uint8Array }).bytes).digest("hex") : null;
  };
  const baseSeed = Number(values.seed ?? 4015) || 4015;
  // Build the exact part topology before touching the GPU. A prompt/seed/reference change only
  // invalidates the parts whose compatibility key changed.
  const planned: DwdBatchPart[] = [];
  for (const [index, window] of windows.entries()) {
    const prompt = String(window.prompt ?? "").trim();
    if (!prompt) throw new Error(`Window ${index + 1} has no prompt`);
    const files = values.pure_t2v === true || values.pure_t2v === "true" ? {} : dwdWindowFiles(window, values);
    if (values.pure_t2v !== true && values.pure_t2v !== "true") {
      const manifest = (meta?.render?.referenceManifest ?? []) as Array<{ picture: number; assetId: string; label?: string; hash?: string; kind?: string; key?: string }>;
      const nativeContract = meta?.render?.nativePromptContract as import("./studio-references.ts").NativeExecutionContract | undefined;
      const preflight = verifyReferenceExecution(manifest, window, Object.keys(files), { nativeContract });
      if (preflight.length) throw new Error(`REFERENCE_PREFLIGHT: window ${index + 1}: ${preflight.join("; ")}`);
    }
    const target = Object.keys(files).length ? referenceApp : textApp;
    if (!target) throw new Error("Neither h3-dwd-ultraframe nor h3-dwd-t2v is installed");
    const framesTotal = Math.max(22, Math.min(DWD_MAX_FRAMES * 16, dwdWindowFrames(window)));
    const submittedPictures = Object.keys(files).filter((slot) => /^image\d+$/.test(slot))
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
    const references = submittedPictures.length
      ? referenceManifest.map((reference) => ({ ...reference, hash: submittedHash(`image${reference.picture}`) }))
      : [];
    const resolution = buildTier
      ? { width: options.low!.width, height: options.low!.height }
      : { ...(options.low ? { width: options.low.width, height: options.low.height } : {}),
          ...(options.high ? { highWidth: options.high.width, highHeight: options.high.height } : {}) };
    const workflowHash = batchWorkflowHash(target);
    const modelIdentity = [values.model, values.checkpoint, values.unet_name, values.dit_model]
      .filter((value) => typeof value === "string" && value.trim()).join("|") || undefined;
    let part = 0;
    for (let left = framesTotal; left > 0; left -= DWD_MAX_FRAMES) {
      part += 1;
      const frames = dwdSnapFrames(Math.min(DWD_MAX_FRAMES, left));
      const seed = (Number(window.seed ?? baseSeed) + index * 97 + part) % 281474976710656;
      const partH3Profile = target.id === DWD_REFERENCE_APP && submittedPictures.length ? batchH3Profile : undefined;
      const compatibilityKey = partCompatibilityKey({ prompt, seed, frames, app: target.id, workflowHash,
        ...(modelIdentity ? { modelIdentity } : {}), ...(partH3Profile ? { profile: `${partH3Profile.id}:${partH3Profile.templateSha256}` } : {}),
        mode: options.mode, preset: options.preset, resolution, references });
      planned.push({ index: index + 1, part, label: `window ${index + 1}${framesTotal > DWD_MAX_FRAMES ? ` part ${part}` : ""}`,
        prompt, promptHash: createHash("sha256").update(prompt).digest("hex"), seed, frames, app: target.id,
        ...(workflowHash ? { workflowHash } : {}), ...(modelIdentity ? { modelIdentity } : {}),
        ...(partH3Profile ? { h3Profile: partH3Profile } : {}),
        mode: options.mode, ...(options.preset ? { preset: options.preset } : {}), resolution, references,
        submittedPictures, compatibilityKey, state: "pending", attempt: 0 });
    }
  }

  // Validation is complete. Only now may a durable parent be created or reopened; a preflight
  // rejection must not leave a queued History entry with no backend work.
  const entry = previous ? history.reopen(previous.id)! : history.start(app, { ...values, mode: options.mode }, undefined, requestKey, owner, meta ?? {});
  history.setRender(entry, { profile: options.profile,
    ...(batchH3Profile ? { h3Profile: batchH3Profile } : {}),
    mode: buildTier ? "direct 2 steps (no upscale)" : options.mode, windows: windows.length,
    ...(options.dims ? { generation: { width: options.dims.width, height: options.dims.height,
      megapixels: Math.round(options.dims.megapixels * 100) / 100 } } : {}) });
  // The card says "In queue" until the first window is actually submitted, then mirrors that
  // window's progress; between windows it returns to the queue instead of showing a stale bar.
  history.setQueue(entry.id, 1);

  const frozenWorkflows: Record<string, string> = {};
  for (const part of planned) if (part.workflowHash) frozenWorkflows[part.app] = part.workflowHash;
  const directory = history.directory(entry.id)!;
  let manifest = readManifest(directory);
  if (!manifest) {
    manifest = { version: 1, batchId: entry.id,
      ...(typeof values.production_id === "string" ? { productionId: values.production_id } : {}),
      ...(typeof values.production_episode_id === "string" ? { episodeId: values.production_episode_id } : {}),
      ...(typeof values.production_scene_id === "string" ? { sceneId: values.production_scene_id } : {}),
      ...(requestKey ? { requestKey } : {}), app: app.id, mode: options.mode, ...(options.preset ? { preset: options.preset } : {}),
      resolution: planned[0]?.resolution ?? {}, referenceManifest, ...(batchH3Profile ? { h3Profile: batchH3Profile } : {}), parts: planned, assembly: { state: "pending" },
      ...(Object.keys(frozenWorkflows).length ? { frozenExecution: { workflows: frozenWorkflows, ...(batchH3Profile ? { profile: batchH3Profile } : {}), at: new Date().toISOString(), source: "checkpoint" as const } } : {}),
      createdAt: entry.created, updatedAt: entry.created };
  } else {
    const prior = new Map(manifest.parts.map((part) => [`${part.index}:${part.part}`, part]));
    manifest = { ...manifest, app: app.id, mode: options.mode, ...(options.preset ? { preset: options.preset } : {}),
      resolution: planned[0]?.resolution ?? manifest.resolution, referenceManifest,
      parts: planned.map((part) => {
        const old = prior.get(`${part.index}:${part.part}`);
        if (!old || old.compatibilityKey !== part.compatibilityKey) return part;
        return { ...part, state: old.state, attempt: old.attempt, historyId: old.historyId, outputPath: old.outputPath,
          outputSha256: old.outputSha256, media: old.media, durationSeconds: old.durationSeconds, completedAt: old.completedAt,
          compatibility: old.compatibility, resources: old.resources, diagnostics: old.diagnostics,
          ...(old.frozenWorkflowHash ? { frozenWorkflowHash: old.frozenWorkflowHash } : {}) };
      }) };
  }
  manifest = writeManifest(directory, manifest);

  const childEntry = (id: string): DwdChildEntry | null => { const row = history.entry(id); return row ? dwdChildEntry(row) : null; };
  const deps = { entryFor: childEntry, fileOf: (row: DwdChildEntry, file: string) => history.file(row.id, file),
    hashFile, probe: async (path: string) => { const measured = await probe(path); return { width: measured.width, height: measured.height, fps: measured.fps,
      duration: measured.duration, audio: measured.audio, format: measured.format } satisfies DwdMedia; } };

  // Diagnostic profiling is opt-in: normal production pays only the cheap 2 s /proc sample.
  const profiling = process.env.RIVERFIELD_DWD_PROFILE === "1";
  const profileData: Record<string, ResourceSample[]> = {};
  const writeProfile = () => {
    if (!profiling) return;
    try { writeFileSync(join(directory, "dwd-batch-profile.json"), JSON.stringify({ batchId: entry.id, parts: profileData }, null, 2)); }
    catch (error) { console.warn(`[dwd] profile write failed: ${(error as Error).message}`); }
  };
  // Read-only local log tap: the H3/SLA nodes already print the actual sequence length, the
  // sparse/dense dispatch and every model load. It is a no-op when the log is absent/remote.
  const logTap = new BackendLogTap();
  const diagnosticEvents: DiagnosticEvent[] = [];
  activeDwdBatches.add(entry.id);
  void (async () => {
    const partsTotal = manifest!.parts.length;
    let partsDone = 0;
    const persist = (next: DwdBatchManifest) => { manifest = writeManifest(directory, next); history.setRender(entry, { dwdBatch: batchSummary(manifest) }); };
    try {
      // Recover every valid child before submitting anything: this also covers a crash between a
      // child success and the manifest write, a web restart and the pre-checkpoint IT#006 runs.
      const children = history.children(entry.id).map((row) => childEntry(row.id)).filter((row): row is DwdChildEntry => Boolean(row));
      const reconciled = await reconcileManifest(manifest!, children, deps);
      persist(reconciled.manifest);
      logTap.poll(); // establish the tail offset before the first window is submitted
      partsDone = reconciled.manifest.parts.filter((part) => part.state === "succeeded" || part.state === "reused").length;
      for (const part of reconciled.manifest.parts) {
        if (part.state === "succeeded" || part.state === "reused") continue;
        if (history.canceled(entry.id)) { const canceled = new Error("canceled"); canceled.name = "Canceled"; throw canceled; }
        const target = byId.get(part.app);
        if (!target) throw new Error(`The ${part.app} window app is no longer installed`);
        // A fatal GPU/context error quarantines the worker. Do not submit another window into the
        // same failed device; the queue's message says what must be restarted.
        const blocked = inference.snapshot().blocked;
        if (blocked) throw new Error(blocked);
        // Protect the OS and the desktop: the "GPU" memory on this machine is the same physical
        // RAM. This is a cheap check, not a device synchronization.
        const pressure = memoryPressure();
        if (pressure) throw new Error(pressure);
        const window = windows[part.index - 1];
        const files = values.pure_t2v === true || values.pure_t2v === "true" ? {} : dwdWindowFiles(window, values);
        // A fatal GPU reset must not turn into an infinite retry loop. After the configured number
        // of attempts the part stays failed and the batch requires a human decision.
        const maxAttempts = Number(process.env.RIVERFIELD_DWD_MAX_ATTEMPTS || 3);
        if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error("RIVERFIELD_DWD_MAX_ATTEMPTS must be a positive integer");
        if (part.attempt >= maxAttempts) throw new Error(`DWD_RETRY_LIMIT: ${part.label} already failed ${part.attempt} time(s); restart the worker and inspect it before another attempt.`);
        const attempt = part.attempt + 1;
        const diagnosticStart = diagnosticEvents.length;
        history.begin(entry);
        const running: DwdBatchPart = { ...part, state: "running", attempt, submittedAt: new Date().toISOString(), error: undefined };
        persist({ ...manifest!, parts: manifest!.parts.map((row) => row.index === part.index && row.part === part.part ? running : row) });
        const baseKey = `${requestKey ?? entry.id}-w${part.index}p${part.part}`;
        // Never overwrite a failed/incompatible child: a retry gets its own request key so the old
        // attempt stays as inspectable forensic evidence.
        const occupied = history.findRequest(baseKey, owner);
        const childKey = occupied ? `${baseKey}-r${attempt}` : baseKey;
        // Build & Test: one direct two-step pass at the working size, no upscale stage.
        const childValues: Values = buildTier
          ? { prompt: part.prompt, frames: part.frames, seed: part.seed, width: part.resolution.width, height: part.resolution.height,
              ...(Object.keys(files).length ? files : {}) }
          : { prompt: part.prompt, frames: part.frames, mode: options.mode, seed: part.seed,
              resolution_preset: options.preset,
              ...(options.low && options.high ? { low_res_width: options.low.width, low_res_height: options.low.height,
                high_res_width: options.high.width, high_res_height: options.high.height } : {}),
              ...(Object.keys(files).length ? files : {}) };
        const child = startRun(target, childValues, undefined, childKey, owner,
          { lineage: { parentEntry: entry.id, requestKey: requestKey ?? entry.id, window: part.index, part: part.part, ...(attempt > 1 ? { attempt } : {}) },
            // Every window carries the same authoritative manifest so its History record and
            // inspector show the exact ordered pictures that conditioning used. The dwdPart block
            // is the durable checkpoint key, recorded even when the caller supplied no render meta.
            render: { ...(meta?.render ?? {}), referenceManifest: part.references, window: part.index, part: part.part,
              submittedPictures: Object.keys(files).filter((slot) => /^image\d+$/.test(slot)),
              dwdPart: { compatibilityKey: part.compatibilityKey, attempt, promptHash: part.promptHash, app: part.app } } });
        // Sample the machine while the child runs. Cheap /proc and sysfs reads; no GPU sync.
        const resourceSamples: ResourceSample[] = [];
        let pressurePause: string | undefined;
        const sampler = setInterval(() => {
          resourceSamples.push(sampleResources());
          diagnosticEvents.push(...logTap.poll());
          if (resourceSamples.length > 900) resourceSamples.shift();
        }, profiling ? 500 : 2000);
        try {
          for (;;) {
            if (history.canceled(entry.id)) {
              runControllers.get(child.id)?.abort();
              const canceled = new Error("canceled"); canceled.name = "Canceled"; throw canceled;
            }
            const done = history.get(child.id);
            history.mirrorProgress(entry.id, child.id);
            if (!done) throw new Error(`${part.label}: the render record disappeared`);
            if (DWD_TERMINAL.has(done.status)) {
              if (done.status !== "succeeded") throw new Error(`${part.label}: ${done.error?.message ?? done.status}`);
              const row = childEntry(child.id);
              if (!row) throw new Error(`${part.label}: the child record is unreadable`);
              const applied = await applyChild(running, row, deps, "succeeded");
              if (applied.state === "failed") throw new Error(`${part.label}: ${applied.error}`);
              applied.resources = summarizeResources(resourceSamples);
              applied.diagnostics = summarizeDiagnostics(diagnosticEvents.slice(diagnosticStart));
              if (applied.resources.dangerSustained)
                pressurePause = `MEMORY_PRESSURE: ${part.label} sustained dangerous RAM/GTT pressure (min ${Math.round(applied.resources.ramAvailableMinMb ?? 0)} MB available, peak GTT ${Math.round(applied.resources.gttUsedMaxMb ?? 0)} MB); the batch pauses before the next window.`;
              profileData[`${part.index}:${part.part}`] = resourceSamples.slice();
              writeProfile();
              persist({ ...manifest!, parts: manifest!.parts.map((item) => item.index === part.index && item.part === part.part ? applied : item) });
              partsDone += 1;
              if (partsDone < partsTotal) history.setQueue(entry.id, 1);
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 2000));
          }
        } catch (error) {
          const message = (error as Error).message;
          const failed = { ...running, state: "failed" as const, error: message, historyId: child.id, completedAt: new Date().toISOString(),
            resources: summarizeResources(resourceSamples),
            diagnostics: summarizeDiagnostics(diagnosticEvents.slice(diagnosticStart)) };
          profileData[`${part.index}:${part.part}`] = resourceSamples.slice();
          writeProfile();
          persist({ ...manifest!, parts: manifest!.parts.map((item) => item.index === part.index && item.part === part.part ? failed : item),
            failure: { message, at: new Date().toISOString() } });
          throw error;
        } finally { clearInterval(sampler); }
        // The window is safely finished and its output is checkpointed. Only now may a sustained
        // pressure condition stop the batch; a GPU kernel is never interrupted mid-flight.
        if (pressurePause) throw new Error(pressurePause);
      }
      // The final durable manifest is the sole source of assembly order and membership. It is
      // sorted by window/part and every output is re-hashed and re-probed, so recovering W1 and
      // W3 while regenerating W2 can never assemble [W1, W3, W2].
      const durable = readManifest(directory) ?? manifest!;
      const verified = await verifyAssembly(durable, deps);
      if (verified.errors.length) throw new Error(`DWD_ASSEMBLY_INVALID: ${verified.errors.join("; ")}`);
      const previousAssembly = await canReuseAssembly(durable, deps, verified);
      let output: { path?: string } | undefined;
      if (previousAssembly.reuse) {
        output = { path: durable.assembly.outputPath! };
      } else {
        // Concatenate only the verified, ordered paths. A changed constituent part changes the
        // compatibility key, so a stale assembled file is never reused.
        persist({ ...manifest!, assembly: { state: "running" } });
        const assembled = verified.paths.length === 1 ? { path: verified.paths[0] }
          : (await media.concatMany(verified.paths)).outputs[0];
        output = assembled;
        if (!output?.path) throw new Error("The assembled run produced no video");
        const measured = await probe(output.path).catch(() => null);
        persist({ ...manifest!, assembly: { state: "succeeded", outputPath: output.path,
          outputSha256: hashFile(output.path), compatibilityKey: verified.key,
          ...(measured ? { media: { width: measured.width, height: measured.height, fps: measured.fps,
            duration: measured.duration, audio: measured.audio, format: measured.format } } : {}),
          durationSeconds: measured?.duration, completedAt: new Date().toISOString() } });
      }
      const measured = await probe(output!.path!).catch(() => null);
      history.setRender(entry, { ...(measured ? { output: { width: measured.width, height: measured.height,
        megapixels: Math.round(measured.width * measured.height / 1048576 * 100) / 100, duration: measured.duration, audio: measured.audio } } : {}),
        ...(!options.dims && measured ? { generation: { width: measured.width, height: measured.height,
          megapixels: Math.round(measured.width * measured.height / 1048576 * 100) / 100 } } : {}),
        dwdBatch: batchSummary(manifest!) });
      history.finishWith(entry, [output!.path!]);
      contact();
    } catch (error) {
      const message = (error as Error).message;
      manifest = writeManifest(directory, { ...manifest!, failure: { message, at: new Date().toISOString() } });
      history.setRender(entry, { dwdBatch: batchSummary(manifest) });
      if ((error as Error).name === "Canceled" || history.canceled(entry.id)) history.fail(entry, "Canceled", "canceled");
      else history.fail(entry, message);
      contact();
    } finally {
      activeDwdBatches.delete(entry.id);
    }
  })();
  return history.view(entry);
}

/** The standalone Prompt Enhancer app: one system prompt, one user prompt, ordered images. */
async function runStandalonePromptEnhancer(app: App, values: Values, signal?: AbortSignal):
  Promise<{ text: string; writer: LocalWriterReceipt[] } | { fallbackReason: string }> {
  const mode = String(values.prompt_mode);
  const prompt = String(values.prompt);
  const enhancerSystem = resolveNativeWriter(app, mode).system;
  const session = await beginNativeWriter({ signal, appId: app.id, mode, system: enhancerSystem });
  if ("fallbackReason" in session) return { fallbackReason: session.fallbackReason };
  try {
    const media = Object.fromEntries(Object.entries(values).filter(([key]) => /^image[1-9]$/.test(key)));
    const references = Object.entries(media)
      .sort(([a], [b]) => Number(a.slice(5)) - Number(b.slice(5)))
      .map(([slot, value]) => ({ slot, kind: "image" as const, sha256: writerHash((value as { bytes: Uint8Array }).bytes) }));
    const receipts: WriterReceipt[] = [];
    const isLtx = app.id === "ltx-prompt-generator";
    const dialogue = isLtx ? undefined : dialogueMetadataFor(prompt, media);
    const userPrompt = dialogue ? withDialogueMetadata(prompt, dialogue) : prompt;
    const text = await writeWorkspacePrompt(session.writer, app, {
      prompt: userPrompt, mode, media, imagesFirst: true, maxChars: localPromptMaxChars(), promptCacheKey: session.cacheKey,
      validateOutput: (value) => writerOutputProblems(app.id, mode, value),
      quality: qwen4Profile(isLtx ? "ltx" : "prompt-writer"),
      ...(isLtx ? { outputRepair: ltxCorrection } : {}),
      ...(dialogue ? { dialogue } : {}),
      audit: { segment: 1, brief: prompt, references, save: (receipt) => receipts.push(receipt) },
    });
    return { text, writer: receipts.map(compactWriterReceipt) };
  } finally {
    await session.release().catch(() => undefined);
  }
}

/** Submit in the background; the entry tells the UI how it goes. */
/** Memory admission is an execution-time concern. Queued jobs wait here, inside the existing
 *  one-at-a-time inference scheduler, and retry without reloading models. */
const MEMORY_RETRY_MS = (process.env.RIVERFIELD_MEMORY_RETRY_MS || "2000,4000,8000,15000")
  .split(",").map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 10);
const MEMORY_RETRY_DELAYS = MEMORY_RETRY_MS.length ? MEMORY_RETRY_MS : [2000, 4000, 8000, 15000];
const isMemoryAdmission = (error: unknown) => {
  const e = error as { code?: string; message?: string; status?: number };
  return e?.code === "MEMORY_PRESSURE" || e?.code === "RENDER_ADMISSION_UNAVAILABLE"
    || /MEMORY_PRESSURE|RENDER_ADMISSION_UNAVAILABLE|render needs \d+ MiB/i.test(String(e?.message ?? error));
};
/** Compact, honest reason for a refused admission (gateway code + its measurement detail), so
 *  "Waiting for GPU memory" tells the operator exactly what holds the memory — an external model
 *  server, resident ComfyUI models, low headroom — instead of stalling silently. */
const memoryAdmissionStage = (error: unknown): string => {
  const e = error as { code?: string; message?: string };
  const code = typeof e?.code === "string" && e.code ? e.code : "MEMORY_PRESSURE";
  let detail = String(e?.message ?? "").trim();
  if (detail.startsWith(`${code}:`)) detail = detail.slice(code.length + 1).trim();
  if (!detail) detail = "the gateway refused render admission";
  return `Waiting for GPU memory (${code}: ${detail.slice(0, 240)})`;
};
async function waitForMemoryAdmission(signal: AbortSignal, attempt: number) {
  const delay = MEMORY_RETRY_DELAYS[Math.min(attempt, MEMORY_RETRY_DELAYS.length - 1)];
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const stop = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); resolve(); };
    timer = setTimeout(stop, delay);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  signal.throwIfAborted();
}
type SubmittedJob = {
  job: import("./history.ts").JobLike;
  execution: RiverFlashExecutionPlan | null;
  nativeJob: import("./riverflash-backend.ts").RiverFlashJob | null;
};
async function submitWithMemoryAdmission(input: {
  app: App; values: Values; preset?: string;
  verifyGraph?: (graph: App["graph"]) => void; verifyRuntime?: () => Promise<void>;
  entry: Entry; signal: AbortSignal; admit?: boolean;
}): Promise<SubmittedJob> {
  // A Studio-preflight render already admitted with its own profile just before startRun.
  const h3Video = input.admit !== false && !guard.hosted && input.app.section === "video" && input.app.id.includes("h3");
  const riverExecution = resolveRiverFlashExecution(input.app, input.values, (id) => byId.get(id));
  const native = riverExecution?.backend === "riverflash";
  const needsAdmission = native ? (input.admit !== false && !guard.hosted) : h3Video;
  let attempt = 0;
  for (;;) {
    input.signal.throwIfAborted();
    if (needsAdmission) {
      try {
        await getRunner().admitRender(riverExecution?.backend === "comfyui" ? riverExecution.targetAppId : input.app.id);
      } catch (error) {
        if (!isMemoryAdmission(error)) throw error;
        history.setQueue(input.entry.id, 0);
        history.setProgressStage(input.entry.id, memoryAdmissionStage(error), attempt, 0);
        await waitForMemoryAdmission(input.signal, attempt++);
        continue;
      }
    }
    try {
      if (riverExecution?.backend === "riverflash") {
        // The existing gateway admission has confirmed RAM/GTT headroom and no text lease.
        // Release any cached ComfyUI models before launching the native HIP process; the
        // one-at-a-time InferenceQueue prevents overlap with ComfyUI or text inference.
        await getRunner().release(input.signal);
        const nativeJob = await startRiverFlashJob({
          app: input.app, plan: riverExecution, values: input.values, entry: input.entry,
          outDir, signal: input.signal,
        });
        history.setQueue(input.entry.id, null);
        return { job: nativeJob, execution: riverExecution, nativeJob };
      }
      const target = riverExecution?.backend === "comfyui" ? byId.get(riverExecution.targetAppId) : input.app;
      if (!target) throw new InputError(`RIVERFLASH_COMFYUI_UNAVAILABLE: target app ${riverExecution?.backend === "comfyui" ? riverExecution.targetAppId : input.app.id} is not installed.`);
      const job = await getRunner().submit(target, riverExecution?.backend === "comfyui" ? riverExecution.values : input.values,
        input.preset, input.verifyGraph, input.verifyRuntime);
      history.setQueue(input.entry.id, null);
      return { job, execution: riverExecution, nativeJob: null };
    } catch (error) {
      if (!needsAdmission || !isMemoryAdmission(error)) throw error;
      history.setQueue(input.entry.id, 0);
      history.setProgressStage(input.entry.id, memoryAdmissionStage(error), attempt, 0);
      await waitForMemoryAdmission(input.signal, attempt++);
    }
  }
}
function startRun(app: App, values: Values, preset?: string, requestKey?: string, owner?: string, meta?: {render?:Record<string,unknown>;lineage?:Record<string,unknown>;production?:RenderProductionScope}, options: { pureT2V?: boolean; compilation?: PendingCompilation; executionOnly?: boolean; durationPolicy?: DurationPolicy } = {}) {
  if(requestKey){
    const old=history.findRequest(requestKey, owner);
    if(old){
      if(old.app!==app.id)throw new InputError("Idempotency key belongs to another app");
      // Only an active or succeeded entry is the same request. A terminal failure must get a
      // fresh attempt key, otherwise the failed History record is returned without submitting.
      if(replayableRequest(old))return history.view(old);
      requestKey=history.retryKey(requestKey, owner);
    }
  }
  const entry = history.start(app, values, preset, requestKey, owner, meta);
  const controller = new AbortController();
  runControllers.set(entry.id, controller);
  void (async () => {
    try {
      await inference.run(app.name, async () => {
        let runValues = values;
        if (options.compilation) {
          const pending = options.compilation;
          history.begin(entry);
          history.setProgressStage(entry.id, "Compiling H3 conditioning prompt (SuperPrompt)", 0, 1);
          const compileStartTime = performance.now();
          let modelMs = 0;
          try {
            // The local Qwen3.8 compiler uses the shared gateway. Park Halogen first so the text
            // model and the video engine never compete for unified memory.
            await native.unload();
            await halogen.parkForComfy(controller.signal);
            const compiled = await compileH3Prompt({ ...pending.request, images: pending.images, runner: getRunner(), signal: controller.signal });

            modelMs = compiled.record.timing.model_call_ms;
            history.setCompilation(entry, compiled.record as unknown as Record<string, unknown>);
            runValues = {
              ...values,
              [pending.promptInputId]: compiled.prompt,
              ...(app.inputs.some((input) => input.id === "prompt_enhancer") ? { prompt_enhancer: false } : {}),
            };
            history.updateValues(entry, runValues);
            history.setProgressStage(entry.id, "H3 conditioning prompt compiled", 1, 1);
          } catch (error) {
            const failure = error instanceof PromptCompilationError ? {
              schema: "riverfield-prompt-compilation-v1", status: "failed", code: error.code, error: error.message,
              issues: error.issues, details: error.details, brief: pending.request.brief,
              compiler_implementation: COMPILER_IMPLEMENTATION, compiler_version: COMPILER_VERSION,
              compiler_model: COMPILER_MODEL, mode: pending.request.mode,
              timing: { compile_ms: Math.round((performance.now() - compileStartTime) * 10) / 10, model_call_ms: modelMs },
            } : {
              schema: "riverfield-prompt-compilation-v1", status: "failed", error: (error as Error).message || String(error),
              brief: pending.request.brief, compiler_implementation: COMPILER_IMPLEMENTATION,
              compiler_version: COMPILER_VERSION, compiler_model: COMPILER_MODEL, mode: pending.request.mode,
            };
            history.setCompilation(entry, failure);
            throw error;
          }
        }
        // The standalone native Prompt Enhancer is text-only. A video reference or an
        // unavailable runtime keeps the existing ComfyUI graph.
        if (!options.compilation && localPromptEnhancerEligible(app.id, runValues as Record<string, unknown>)) {
          const local = await runStandalonePromptEnhancer(app, values, controller.signal);
          if (!("fallbackReason" in local)) {
            history.completeText(entry, local.text, { writer: local.writer, node: "halogen" });
            contact();
            return;
          }
          history.setRender(entry, { localWriter: { backend: "halogen", fallbackReason: local.fallbackReason } });
        }
        await native.unload();
        await halogen.parkForComfy(controller.signal);
        // New recurring identities declared by the plan become durable before the first compose,
        // so every later segment reuses the same bytes and hash.
        const novelIdentities = options.executionOnly ? undefined : persistNovelIdentities(runValues);
        if (novelIdentities) entry.render = { ...(entry.render ?? {}), novelIdentities };
        // Existing productions may predate the registry. A consistent T2V run must not proceed
        // with zero identity protection: analyze only the named assets, reuse cached blocks, and
        // fail clearly if the native observer cannot provide them.
        const initialization = options.executionOnly ? undefined : (requestKey && studioRenderPreflight.has(requestKey)
          ? studioRenderPreflight.get(requestKey)
          : await ensureLockedBlocksForRun(app, runValues, (done, total) =>
              history.setProgressStage(entry.id, "Preparing locked identity blocks", done, total)));
        if (initialization) {
          entry.render = { ...(entry.render ?? {}), lockedBlocksInitialization: initialization };
          history.updateValues(entry, runValues);
        }
        const enhancer = byId.get(app.id.startsWith("ltx-") ? "ltx-prompt-generator" : "prompt-enhancer");
        if (!options.compilation && enhancer && app.inputs.some((input) => input.id === "prompt_enhancer") && runValues.prompt_enhancer === true) {
          history.setPreparationProgress(entry.id, 0, 0);
          const mode = String(runValues.prompt_mode ?? (runValues.flex_mode === "ref2va" ? "ref2va" : "t2va"));
          let session: NativeWriterSession | null = null;
          if (!hasNativeVideo(runValues as Record<string, unknown>) && localPromptFamilyEnabled(enhancer.id)) {
            session = await beginNativeWriter({ signal: controller.signal, appId: app.id, mode, system: resolveNativeWriter(enhancer, mode).system });
            if ("fallbackReason" in session)
              history.setRender(entry, { localWriter: { backend: "halogen", fallbackReason: session.fallbackReason } });
          }
          const active = session && "writer" in session ? session : null;
          const writerBlocks = lockedContext(String(values.production_id ?? ""))?.blocks;
          try {
            runValues = await runWriterSession(active, () => enhanceDirectorValues(app, runValues, getRunner(), enhancer, undefined,
              (done, total) => history.setPreparationProgress(entry.id, done, total), active?.writer, controller.signal, undefined, writerBlocks,
              active ? nativeWriterOptions(active) : undefined));
          } finally {
            if (active) await active.release().catch(() => undefined);
          }
          history.updateValues(entry, runValues);
        }
        // Image/audio prompt expansion runs before the render graph is submitted. The graph's
        // own specialized prompt chain is preserved; only its autoregressive node is replaced.
        let imageText: ImageTextResult | null = null;
        const h3Profile: H3OptimizedPlan | null = shouldApplyH3OptimizedProfile(app.id, runValues as Record<string, unknown>) ? createH3OptimizedPlan() : null;
        if (h3Profile) history.setRender(entry, { ...(entry.render ?? {}), h3Profile: { id: h3Profile.id, templateSha256: h3Profile.templateSha256, status: "pending" } });
        const textBranch = imageTextBranch(app.id);
        if (textBranch && imageTextEnabled(app.id) && toggleRequested(runValues as Record<string, unknown>, textBranch)) {
          const generated = await generateImageText(app, runValues, textBranch, controller.signal);
          if ("fallbackReason" in generated) {
            history.setRender(entry, { ...(entry.render ?? {}), imageText: { backend: "comfyui", fallbackReason: generated.fallbackReason } });
          } else {
            imageText = generated;
            history.setRender(entry, { ...(entry.render ?? {}), imageText: {
              backend: "halogen", family: generated.branch.family, promptSource: generated.branch.promptSource,
              model: generated.model, systemSha256: generated.systemSha256, userSha256: generated.userSha256,
              textSha256: writerHash(generated.text), references: generated.references, renderReferences: generated.renderReferences,
              requestParameters: generated.requestParameters,
              ...(generated.reasoningTokens !== undefined ? { reasoningTokens: generated.reasoningTokens } : {}),
              ...(generated.answerTokens !== undefined ? { answerTokens: generated.answerTokens } : {}) } });
          }
        }
        // Riverfield owns the canonical identity bytes: enforce pure T2V, strip any copy an LLM
        // produced, then inject the registry's exact text after every rewriting pass.
        if (options.pureT2V || isPureT2V(runValues as Record<string, unknown>)) runValues = enforcePureT2V(app, runValues as Record<string, unknown>) as Values;
        if (!options.executionOnly) {
          const consistency = lockedRunConsistency(app, runValues);
          runValues = consistency.values;
          enforceLockedApproval(consistency.report, runValues);
          if (consistency.report?.applied || consistency.report?.missing.length || consistency.report?.warnings.length) {
            entry.render = { ...(entry.render ?? {}), lockedBlocks: consistency.report };
            history.updateValues(entry, runValues);
          }
        }
        // Verify the node inputs after native binding and preset application, before submission.
        const prepared = entry.render?.workspacePreparation as {
          preparationId: string; prompts: ReturnType<typeof workspacePromptHashes>;
        } | undefined;
        // Final GPU handoff: the writer phase above may have reloaded Halogen after the earlier
        // park. The render must start only after Halogen is verified gone and its GTT is released.
        await halogen.parkForComfy(controller.signal);
        controller.signal.throwIfAborted();
        const submitted = await submitWithMemoryAdmission({
          app, values: { ...runValues, prompt_enhancer: false }, preset, entry, signal: controller.signal,
          admit: !(requestKey && studioRenderPreflight.has(requestKey)),
          verifyGraph: prepared || imageText || h3Profile ? graph => {
            if (prepared) verifyWorkspaceGraph(app, runValues, graph, prepared.prompts);
            if (imageText) rewireImageTextBranch(graph as Record<string, any>, imageText.branch, imageText.text);
            if (h3Profile) {
              applyH3OptimizedGraph(graph as Record<string, any>, h3Profile);
              const checked = verifyH3OptimizedGraph(graph as Record<string, any>);
              if (!checked.ok) throw new Error(`H3_OPTIMIZED_GRAPH_INVALID: ${checked.problems.join("; ")}`);
            }
          } : undefined,
          verifyRuntime: h3Profile ? () => verifyH3OptimizedRuntime(getRunner(), h3Profile) : undefined,
        });
        const { job, execution, nativeJob } = submitted;
        if (h3Profile?.applied)
          history.setRender(entry, { ...(entry.render ?? {}), h3Profile: { id: h3Profile.id, templateSha256: h3Profile.templateSha256,
            nonce: h3Profile.nonce, guard: h3Profile.guardId, release: h3Profile.releaseId,
            graphSha256: h3Profile.graphSha256, normalizedSha256: h3Profile.normalizedSha256, status: "submitted" } });
        const following = history.follow(entry, job);
        if (prepared) workspaceProduction.linkRender(entry.id, prepared.preparationId, prepared.prompts, job.id);
        if(controller.signal.aborted) await history.cancel(entry.id);
        contact();
        try {
          await following;
          let done = history.entry(entry.id);
          // Requested-vs-actual duration contract (max_duration vs exact durations/frames). This
          // records coverage/tolerance and applies the explicit policy; it never touches output bytes.
          if (done?.status === "succeeded") {
            const mediaOutput = done.outputs.find((output) => output.type === "video" || output.type === "audio");
            if (mediaOutput) {
              const outputPath = history.file(entry.id, mediaOutput.file, owner);
              if (!outputPath) {
                const message = `DURATION_CONTRACT_INVALID: output ${mediaOutput.file} is missing on disk.`;
                history.fail(done, message, "failed", { code: "DURATION_CONTRACT_INVALID", issues: [message] });
                done = history.entry(entry.id);
              } else {
                try {
                  const contract = await contractForOutput({
                    app, values: runValues as Record<string, unknown>, path: outputPath,
                    file: mediaOutput.file, type: mediaOutput.type, policy: options.durationPolicy,
                  });
                  history.setDurationContract(done, contract as unknown as Record<string, unknown>);
                  done = history.entry(entry.id);
                  const failure = durationContractFailure(contract);
                  if (failure && done) {
                    history.fail(done, failure.message, "failed", failure);
                    done = history.entry(entry.id);
                  }
                } catch (error) {
                  const message = `DURATION_CONTRACT_INVALID: could not measure ${mediaOutput.file}: ${(error as Error).message}`;
                  history.fail(done!, message, "failed", { code: "DURATION_CONTRACT_INVALID", issues: [message] });
                  done = history.entry(entry.id);
                }
              }
            }
          }
          if (app.riverflash && execution) {
            try {
              const receipt = await finalizeRiverFlashReceipt({ app, execution, values: { ...runValues, prompt_enhancer: false },
                entry: done ?? entry, outDir, job, nativeJob, jobId: job.id });
              if (receipt && done) {
                history.setReceipt(done, { ...receipt,
                  compilation: done.compilation ?? entry.compilation ?? null,
                  duration_contract: done.duration_contract ?? null });
                done = history.entry(entry.id);
              }
            } catch (error) { console.warn(`[${app.id}] receipt: ${(error as Error).message}`); }
          } else if (options.compilation && done?.status === "succeeded" && !done.receipt) {
            const targetAppId = execution?.backend === "comfyui" ? execution.targetAppId : app.id;
            const effective = execution?.backend === "comfyui" ? execution.values : runValues;
            const scalar = Object.fromEntries(Object.entries(effective).filter(([, value]) =>
              typeof value === "string" || typeof value === "number" || typeof value === "boolean"));
            history.setReceipt(done, {
              schema: "riverfield-generation-receipt-v1", engine: "comfyui", backend: "comfyui",
              app: targetAppId, requested_app: app.id, workflow: targetAppId,
              engine_revision: null, adapter_version: null,
              parameters: { ...scalar, prompt_sha256: createHash("sha256").update(String(effective[options.compilation.promptInputId] ?? "")).digest("hex") },
              requested_parameters: Object.fromEntries(Object.entries(runValues).filter(([, value]) =>
                typeof value === "string" || typeof value === "number" || typeof value === "boolean")),
              effective_parameters: scalar,
              model_configuration: Object.fromEntries(Object.entries(scalar).filter(([key]) =>
                /model|unet|clip|vae|adapter|lora|steps|sampler|schedule|shift|cfg|quant|profile/i.test(key))),
              outputs: done.outputs, compilation: done.compilation ?? null,
              duration_contract: done.duration_contract ?? null,
              status: done.status, finished: done.finished,
            });
            done = history.entry(entry.id);
          }
          if (nativeJob) { nativeJob.dispose(); forgetRiverFlashJob(nativeJob.id); }
          done = history.entry(entry.id);
          if(done?.status==="succeeded") indexProductionRun(done, owner);
          if(done?.status==="failed")throw new Error(done.error?.message||"Workflow failed");
        } finally {
          if (nativeJob) { nativeJob.dispose(); forgetRiverFlashJob(nativeJob.id); }
        }
      },controller.signal,position=>history.setQueue(entry.id,position));
    } catch (e) {
      const explained = explainSubmitError(app, e);
      const message = explained ?? (e as Error).message ?? String(e);
      console.error(`[${app.id}] ${message}`);
      const extra = e instanceof PromptCompilationError ? { code: e.code, issues: e.issues, details: e.details } : {};
      if(history.get(entry.id)?.status!=="failed")history.fail(entry, message, controller.signal.aborted?"canceled":"failed", extra);
    } finally { runControllers.delete(entry.id); }
  })();
  return history.view(entry);
}

/** One rendered segment of a SuperPrompt production, recorded on the parent run. */
type RiverFlashSegmentRecord = {
  index: number;
  history_id: string;
  file: string;
  prompt_sha256: string;
  prompt_chars: number;
  requested_segment_seconds: number;
  planned_frames: number;
  planned_seconds: number;
  actual_seconds: number | null;
  actual_frames: number | null;
  engine_revision: string | null;
  status: "succeeded";
};
const RIVERFLASH_PRODUCTION_TERMINAL = new Set(["succeeded", "failed", "canceled", "expired", "lost"]);
const productionCanceled = () => { const error = new Error("Canceled"); error.name = "Canceled"; return error; };

/** Multi-segment SuperPrompt production for the native RiverFlash H3 apps:
 *  1. ONE exact V8 SuperPrompt compilation of the whole creative brief plus the complete segment
 *     configuration yields every temporally ordered segment prompt with global continuity;
 *  2. each segment renders as an independent native RiverFlash run (its own History entry, receipt,
 *     duration contract and output), sequentially through the existing admission/execution path;
 *  3. the ordered segments are assembled losslessly with the existing Riverfield concat assembly
 *     (MediaTools.concatMany) into the final film, which becomes this run's output.
 *  SuperPrompt is never called per segment, briefs are never split, and the production is never
 *  flattened into one long generation. */
function startRiverFlashProduction(app: App, values: Values, pending: PendingCompilation, plan: H3ProductionPlan,
  preset?: string, requestKey?: string, owner?: string,
  meta?: { render?: Record<string, unknown>; lineage?: Record<string, unknown>; production?: RenderProductionScope },
  options: { durationPolicy?: DurationPolicy; compileOnly?: boolean } = {}) {
  const entry = history.start(app, values, preset, requestKey, owner, meta);
  // The server derives the segment count authoritatively; record the derived value on the run.
  history.updateValues(entry, { segment_count: plan.segmentCount });
  const controller = new AbortController();
  runControllers.set(entry.id, controller);
  void (async () => {
    const segments: RiverFlashSegmentRecord[] = [];
    try {
      controller.signal.throwIfAborted();
      // The explicit SimplePromptBatcher path bypasses the SuperDirector completely: the ONE
      // compilation combines the caller's manual prepend, ordered scene briefs and optional append
      // with the original node semantics, and sends each combined brief independently through the
      // original Prompt Generator. The automatic path keeps the SuperDirector pipeline unchanged.
      const explicitBatcher = pending.explicitBatcher ?? null;
      const compileLabel = explicitBatcher ? "explicit SimplePromptBatcher" : "SuperPrompt";
      const productionMode = explicitBatcher ? "explicit-batcher-production" : "superprompt-multi-segment";
      // Phase 1 — one compilation for the entire production.
      let prompts: string[] = [];
      await inference.run(`${app.name} — ${compileLabel} compilation`, async () => {
        history.begin(entry);
        history.setProgressStage(entry.id, `Compiling H3 production brief (${compileLabel})`, 0, 1);
        const compileStarted = performance.now();
        let modelMs = 0;
        try {
          // The local Qwen3.8 compiler uses the shared gateway. Park Halogen first so the text
          // model and the video engine never compete for unified memory.
          await native.unload();
          await halogen.parkForComfy(controller.signal);
          const compiled = explicitBatcher
            ? await compileExplicitBatcher(explicitBatcher, getRunner(), controller.signal)
            : await compileH3Prompt({
              ...pending.request,
              production: pending.production ? {
                episodeSeconds: pending.production.episodeSeconds,
                segmentFrames: pending.production.segmentFrames,
                segmentCount: pending.production.segmentCount,
                segmentRequestedSeconds: pending.production.segmentRequestedSeconds,
              } : undefined,
              images: pending.images, runner: getRunner(), signal: controller.signal,
            });
          modelMs = compiled.record.timing.model_call_ms;
          history.setCompilation(entry, compiled.record as unknown as Record<string, unknown>);
          prompts = compiled.prompts;
          history.setProgressStage(entry.id, "H3 production prompts compiled", 1, 1);
        } catch (error) {
          const failure = error instanceof PromptCompilationError ? {
            schema: "riverfield-prompt-compilation-v1", status: "failed", code: error.code, error: error.message,
            issues: error.issues, details: error.details, brief: pending.request.brief,
            compiler_implementation: COMPILER_IMPLEMENTATION, compiler_version: COMPILER_VERSION,
            compiler_model: COMPILER_MODEL, mode: pending.request.mode,
            timing: { compile_ms: Math.round((performance.now() - compileStarted) * 10) / 10, model_call_ms: modelMs },
          } : {
            schema: "riverfield-prompt-compilation-v1", status: "failed", error: (error as Error).message || String(error),
            brief: pending.request.brief, compiler_implementation: COMPILER_IMPLEMENTATION,
            compiler_version: COMPILER_VERSION, compiler_model: COMPILER_MODEL, mode: pending.request.mode,
          };
          history.setCompilation(entry, failure);
          throw error;
        } finally {
          // SuperPrompt just loaded the compiler model into ComfyUI. Hand the GPU back through
          // the existing gateway release before any native segment asks for admission, and
          // re-park Halogen. Best-effort: admission still guards the handoff and now reports
          // exactly what holds the memory instead of stalling silently.
          try { await getRunner().release(controller.signal); }
          catch (error) { console.warn(`[${app.id}] production: ComfyUI release after SuperPrompt: ${(error as Error).message}`); }
          try { await halogen.parkForComfy(controller.signal); }
          catch (error) { console.warn(`[${app.id}] production: Halogen park after SuperPrompt: ${(error as Error).message}`); }
        }
      }, controller.signal, (position) => history.setQueue(entry.id, position));
      if (prompts.length !== plan.segmentCount)
        throw new Error(`RIVERFLASH_PRODUCTION_INVALID: the ${explicitBatcher ? "explicit batcher" : "SuperPrompt"} compilation returned ${prompts.length} segment prompt(s) for a ${plan.segmentCount}-segment plan. No video inference was started.`);
      // Compile-only: record the generated native prompts (compilation receipt + one text output
      // per segment) and complete the run without launching any video render.
      if (options.compileOnly) {
        history.setProgressStage(entry.id, "Compile-only production complete", 1, 1);
        history.completeTexts(entry, prompts, {});
        const compiledEntry = history.entry(entry.id);
        if (compiledEntry?.status === "succeeded") {
          const receipt: Record<string, unknown> = {
            schema: "riverfield-generation-receipt-v1",
            status: "succeeded",
            production: {
              mode: explicitBatcher ? "explicit-batcher-compile-only" : "superdirector-compile-only",
              compilations: 1,
              requested_total_seconds: plan.requestedTotalSeconds,
              episode_seconds: plan.episodeSeconds,
              segment_requested_seconds: plan.segmentRequestedSeconds,
              segment_frames: plan.segmentFrames,
              segment_seconds: plan.segmentDurationSeconds,
              segment_count: plan.segmentCount,
              final_clip_remaining_seconds: plan.finalClipRemainingSeconds,
              assembled_frames: 0,
              assembled_seconds: 0,
            },
            segments: [],
            output: null,
            compilation: compiledEntry.compilation ?? null,
            timings: {
              started_at: compiledEntry.started, finished_at: compiledEntry.finished,
              wall_ms: compiledEntry.started && compiledEntry.finished ? Math.max(0, Math.round((new Date(compiledEntry.finished).getTime() - new Date(compiledEntry.started).getTime()) / 10) / 10) : null,
            },
          };
          history.setReceipt(compiledEntry, receipt);
        }
        contact();
        return;
      }
      // The production plan/progress is published on the run as it advances, so the GUI, console
      // and MCP job tool can report the execution phase and "Segment k/N" through the existing
      // incremental interface without ever rebuilding a job.
      const productionRender = (completed: number, assembly?: Record<string, unknown>) => ({
        riverFlashProduction: {
          mode: productionMode,
          requested_total_seconds: plan.requestedTotalSeconds,
          episode_seconds: plan.episodeSeconds,
          segment_requested_seconds: plan.segmentRequestedSeconds,
          segment_frames: plan.segmentFrames,
          segment_seconds: plan.segmentDurationSeconds,
          segment_count: plan.segmentCount,
          completed_segments: completed,
          final_clip_remaining_seconds: plan.finalClipRemainingSeconds,
          assembled_frames: plan.assembledFrames,
          assembled_seconds: plan.assembledSeconds,
          ...(assembly ? { assembly } : {}),
          segments,
        },
      });
      // Phase 2 — independent native RiverFlash executions, strictly in production order.
      for (let index = 0; index < plan.segmentCount; index += 1) {
        controller.signal.throwIfAborted();
        if (history.canceled(entry.id)) throw productionCanceled();
        history.setRender(entry, productionRender(index));
        const childKey = `${requestKey ?? entry.id}-segment-${index + 1}`;
        const childValues: Values = {
          ...values,
          [pending.promptInputId]: prompts[index],
          duration: plan.segmentRequestedSeconds,
          superprompt: false,
          prompt_enhancer: false,
        };
        const child = startRun(app, childValues, preset, childKey, owner, {
          lineage: { parentEntry: entry.id, ...(requestKey ? { requestKey } : {}), segment: index + 1, of: plan.segmentCount },
          render: { riverFlashSegment: { index: index + 1, of: plan.segmentCount, parent: entry.id, requestedTotalSeconds: plan.requestedTotalSeconds } },
        }, { executionOnly: true, ...(options.durationPolicy ? { durationPolicy: options.durationPolicy } : {}) });
        for (;;) {
          if (history.canceled(entry.id)) { runControllers.get(child.id)?.abort(); throw productionCanceled(); }
          const done = history.get(child.id, owner);
          // Fold the segment's live progress into the parent's overall production progress:
          // the bar shows the production fraction and the stage names the current segment, so
          // a segment's internal percentage is never presented as a whole-production figure.
          // While the segment waits for admission the parent shows that phase instead.
          const waiting = Boolean(done && (done.status === "queued" || done.queue !== null));
          history.setProductionSegmentProgress(entry.id, index + 1, plan.segmentCount, done?.progress ?? null,
            waiting ? `Waiting for GPU memory — segment ${index + 1}/${plan.segmentCount}`
              : `Segment ${index + 1}/${plan.segmentCount} — RiverFlash native HIP`);
          if (!done) throw new Error(`segment ${index + 1}/${plan.segmentCount}: the render record disappeared`);
          if (RIVERFLASH_PRODUCTION_TERMINAL.has(done.status)) {
            if (done.status !== "succeeded") throw new Error(`segment ${index + 1}/${plan.segmentCount}: ${done.error?.message ?? done.status}`);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
          contact();
        }
        const childEntry = history.entry(child.id);
        const video = childEntry?.outputs.find((output) => output.type === "video");
        if (!childEntry || !video) throw new Error(`segment ${index + 1}/${plan.segmentCount}: the render produced no video`);
        const segmentPath = history.file(child.id, video.file, owner ?? childEntry.owner);
        if (!segmentPath) throw new Error(`segment ${index + 1}/${plan.segmentCount}: output ${video.file} is missing on disk`);
        // Per-stream measurement (video frame count and the video track's own duration), never
        // a duration-derived frame estimate.
        const measured = await riverFlashDetailedProbe(segmentPath).catch(() => null);
        const childReceipt = (childEntry.receipt ?? null) as Record<string, unknown> | null;
        segments.push({
          index: index + 1, history_id: child.id, file: video.file,
          prompt_sha256: createHash("sha256").update(prompts[index]).digest("hex"),
          prompt_chars: prompts[index].length,
          requested_segment_seconds: plan.segmentRequestedSeconds,
          planned_frames: plan.segmentFrames,
          planned_seconds: plan.segmentDurationSeconds,
          actual_seconds: measured?.duration ?? null,
          actual_frames: measured?.frameCount ?? null,
          engine_revision: typeof childReceipt?.engine_revision === "string" ? childReceipt.engine_revision : null,
          status: "succeeded",
        });
        history.setProgressStage(entry.id, `Segment ${index + 1}/${plan.segmentCount} rendered`, index + 1, plan.segmentCount);
        contact();
      }
      // Phase 3 — the existing Riverfield assembly: ordered lossless concat of the segment clips.
      history.setProgressStage(entry.id, plan.segmentCount > 1 ? "Assembling rendered segments" : "Finalizing production", 1, 1);
      const paths: string[] = [];
      for (const record of segments) {
        const path = history.file(record.history_id, record.file, owner);
        if (!path) throw new Error(`segment ${record.index}: output ${record.file} is missing on disk`);
        paths.push(path);
      }
      let finalPath: string;
      if (paths.length === 1) {
        // A single-segment production is already the final film; copying keeps one code path.
        finalPath = paths[0];
      } else {
        const assembled = await media.concatMany(paths, segments.map((record) => record.planned_frames));
        finalPath = assembled.outputs[0]?.path ?? "";
        if (!finalPath) throw new Error("The assembled production produced no video");
      }
      const measured = await probe(finalPath);
      // Honest per-stream record: the video track's own frame count and duration (never a
      // duration-derived frame estimate), plus the container and audio measurements.
      const detailed = await riverFlashDetailedProbe(finalPath).catch(() => null);
      const contract = buildDurationContract({
        app, values: { ...values, duration: plan.requestedTotalSeconds },
        actualSeconds: measured.duration,
        output: { file: "out-01.mp4", type: "video" },
        ...(options.durationPolicy ? { policy: options.durationPolicy } : {}),
        ...(measured.fps ? { fpsHint: measured.fps } : {}),
        productionPlan: {
          requestedSeconds: plan.requestedTotalSeconds,
          segmentRequestedSeconds: plan.segmentRequestedSeconds,
          segmentFrames: plan.segmentFrames,
          segmentCount: plan.segmentCount,
          expectedFrames: plan.assembledFrames,
          expectedSeconds: plan.assembledSeconds,
        },
      });
      history.setRender(entry, productionRender(segments.length, {
        mode: paths.length > 1 ? "concat-copy" : "single-segment",
        frames: detailed?.frameCount ?? null,
        seconds: detailed?.duration ?? measured.duration,
        container_seconds: measured.duration,
        audio_seconds: detailed?.audioDuration ?? null,
        width: measured.width, height: measured.height,
        fps: measured.fps, audio: measured.audio, format: measured.format ?? null,
      }));
      history.finishWith(entry, [finalPath]);
      let done = history.entry(entry.id);
      if (done) {
        history.setDurationContract(done, contract as unknown as Record<string, unknown>);
        done = history.entry(entry.id);
      }
      const failure = durationContractFailure(contract);
      if (failure && done) {
        history.fail(done, failure.message, "failed", failure);
        done = history.entry(entry.id);
      }
      if (app.riverflash && done) {
        try {
          const finalOutputPath = history.file(entry.id, "out-01.mp4", owner);
          const compilation = (done.compilation ?? null) as { timing?: { compile_ms?: number } } | null;
          const firstReceipt = segments.length ? history.entry(segments[0].history_id)?.receipt : null;
          const receipt: Record<string, unknown> = {
            schema: "riverfield-generation-receipt-v1",
            engine: "riverflash-native",
            backend: "riverflash-native",
            profile: app.riverflash.profile,
            adapter_version: RIVERFLASH_ADAPTER_VERSION,
            engine_revision: typeof (firstReceipt as { engine_revision?: unknown } | null)?.engine_revision === "string"
              ? (firstReceipt as { engine_revision: string }).engine_revision : null,
            production: {
              mode: productionMode,
              ...(explicitBatcher ? { batcher_compilations: 1 } : { superprompt_compilations: 1 }),
              requested_total_seconds: plan.requestedTotalSeconds,
              episode_seconds: plan.episodeSeconds,
              segment_requested_seconds: plan.segmentRequestedSeconds,
              segment_frames: plan.segmentFrames,
              segment_seconds: plan.segmentDurationSeconds,
              segment_count: plan.segmentCount,
              final_clip_remaining_seconds: plan.finalClipRemainingSeconds,
              assembled_frames: plan.assembledFrames,
              assembled_seconds: plan.assembledSeconds,
            },
            parameters: Object.fromEntries(Object.entries(values).filter(([, value]) =>
              typeof value === "string" || typeof value === "number" || typeof value === "boolean")),
            inputs: {
              brief_sha256: compilation ? (done.compilation as { brief_sha256?: string } | null)?.brief_sha256 ?? null : null,
              segment_prompts: segments.map((record) => ({ index: record.index, prompt_sha256: record.prompt_sha256, prompt_chars: record.prompt_chars })),
            },
            segments,
            output: finalOutputPath ? {
              file: "out-01.mp4", history_id: entry.id,
              bytes: statSync(finalOutputPath).size, sha256: hashFile(finalOutputPath),
              metadata: { width: measured.width, height: measured.height, fps: measured.fps, duration: measured.duration, audio: measured.audio, format: measured.format ?? null },
            } : null,
            compilation: done.compilation ?? null,
            duration_contract: done.duration_contract ?? null,
            timings: {
              created_at: done.created, started_at: done.started, finished_at: done.finished,
              superprompt_compile_ms: compilation?.timing?.compile_ms ?? null,
              wall_ms: done.started && done.finished ? Math.max(0, Math.round((new Date(done.finished).getTime() - new Date(done.started).getTime()) / 10) / 10) : null,
            },
            status: done.status,
            ...(done.error?.message ? { error: done.error.message } : {}),
          };
          history.setReceipt(done, receipt);
          done = history.entry(entry.id);
        } catch (error) { console.warn(`[${app.id}] production receipt: ${(error as Error).message}`); }
      }
      if (done?.status === "succeeded") indexProductionRun(done, owner);
      if (done?.status === "failed") throw new Error(done.error?.message || "Production failed");
      contact();
    } catch (error) {
      const message = (error as Error).message;
      console.error(`[${app.id}] ${message}`);
      const extra = error instanceof PromptCompilationError ? { code: error.code, issues: error.issues, details: error.details } : {};
      if (history.get(entry.id)?.status !== "failed") history.fail(entry, message, controller.signal.aborted ? "canceled" : "failed", extra);
      contact();
    } finally { runControllers.delete(entry.id); }
  })();
  return history.view(entry);
}

const DONE = ["succeeded", "failed", "canceled", "expired", "lost"];
// runs accepted whose upload is still being read count too, so two requests at once cannot both pass MAX_ACTIVE
let admitting = 0;
const activeRuns = () => history.list(undefined, 50).filter((e) => !DONE.includes(e.status)).length + admitting;

// A light rolling window (one sample every 30 s) so the UI/MCP can distinguish a transient spike
// from sustained dangerous pressure. It never interrupts a GPU kernel and never starts a worker.
const resourceHistory: ResourceSample[] = [];
const resourceMonitor = setInterval(() => {
  try { resourceHistory.push(sampleResources()); if (resourceHistory.length > 20) resourceHistory.shift(); }
  catch { /* best effort */ }
}, 30_000);
resourceMonitor.unref?.();

function resourceHealth() {
  const latest = resourceHistory.at(-1) ?? sampleResources();
  const current = pressureLevel(latest);
  const recent = resourceHistory.slice(-3);
  let streak = 0;
  let sustained = false;
  for (const sample of recent) {
    if (pressureLevel(sample).level === "danger") { streak += 1; if (streak >= 2) sustained = true; }
    else streak = 0;
  }
  return { ...current, sustained, samples: resourceHistory.length };
}

async function gpuStatus(withDevice = false) {
  const configured = Boolean(process.env.COMFY_BASE_URL);
  const host = configured ? (guard.hosted ? "Modal" : new URL(process.env.COMFY_BASE_URL!).host) : null;
  const running = activeRuns();
  const queue = inference.snapshot();
  const pressure = resourceHealth();
  const base = { configured, host, scheduler_busy: Boolean(queue.active) || queue.waiting.length > 0,
    inference_blocked: queue.blocked, pressure,
    worker_health: queue.blocked ? "quarantined" : !configured ? "unconfigured" : "unknown",
    last_contact: lastContact ? new Date(lastContact).toISOString() : null,
    waking: waking ? { seconds: Math.round((Date.now() - waking.since) / 1000), error: waking.error ?? null } : null,
    running, demo: guard.hosted ? guard.status(running) : null };
  // only on request. Looking still never starts a GPU: /riverfield/status reads the worker's
  // /system_stats and fails when it is parked. It does NOT require a recent job first, so the
  // monitor can show VRAM as soon as the worker is up (a restart used to look permanently cold).
  const metrics = { ram_available_mb: null as number | null, gtt_used_mb: null as number | null, model_server_rss_mb: null as number | null,
    worker_state: null as string | null, last_worker_exit: null as { at: string; code: number; pid: number } | null,
    inference_active: null as boolean | null, models_released: false };
  if (!configured) return { ...base, ...metrics, warm: false, device: null };
  let device: unknown = null;
  let probed = false;
  try {
    const r = getRunner();
    const res = await fetch(`${r.baseUrl}/riverfield/status`, {
      headers: r.token ? { authorization: `Bearer ${r.token}` } : {}, signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const s = (await res.json()) as Partial<typeof metrics> & { app?: string; comfyui?: { error?: unknown; devices?: { name?: string; vram_total?: number; vram_free?: number }[] } };
      for (const key of ["ram_available_mb", "gtt_used_mb", "model_server_rss_mb"] as const) if (typeof s[key] === "number") metrics[key] = s[key];
      metrics.worker_state = s.worker_state ?? null;
      metrics.last_worker_exit = s.last_worker_exit ?? null;
      metrics.models_released = s.models_released === true;
      metrics.inference_active = s.inference_active ?? null;
      const d = s.comfyui?.devices?.[0];
      // A reachable gateway with a parked ComfyUI is not a warm GPU. Only a real device
      // answer makes the card warm; otherwise the harness must be free to load its model.
      if (d) {
        contact();
        probed = true;
        device = { app: s.app ?? null, name: d.name ?? null,
          vram_total_gb: d.vram_total ? +(d.vram_total / 2 ** 30).toFixed(1) : null,
          vram_used_gb: d.vram_total && d.vram_free !== undefined ? +((d.vram_total - d.vram_free) / 2 ** 30).toFixed(1) : null };
      }
    }
  } catch { /* status is best effort */ }
  return { ...base, ...metrics, pressure,
    worker_health: queue.blocked ? "quarantined" : metrics.worker_state === "running" ? "ok" :
      metrics.worker_state ?? (probed ? "ok" : "unknown"),
    warm: withDevice && probed, device: withDevice ? device : null };
}

async function wake(signal?: AbortSignal) {
  if (waking && !waking.error) return null;
  const r = getRunner();   // throws without COMFY_BASE_URL: the caller answers 400
  const started = waking = { since: Date.now() };
  try {
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(r.baseUrl).hostname);
    let state: { managed?: boolean; state?: string; port?: number } | null = null;
    if (local) {
      // The local gateway owns ComfyUI: ask it to spawn the worker and wait for readiness.
      state = await r.wakeWorkspace(signal);
    } else {
      // Hosted backend: touching /health is what brings the container out of scale-to-zero.
      const res = await fetch(`${r.baseUrl}/health`, {
        signal: AbortSignal.any([AbortSignal.timeout(15 * 60_000), ...(signal ? [signal] : [])]),
      });
      if (!res.ok) throw new Error(`/health answered ${res.status}`);
    }
    contact();
    if (waking === started) waking = null;
    return state;
  } catch (e) {
    if (waking === started) waking = { ...started, error: (e as Error).message };
    throw e;
  }
}

// The studio text task is performed by the harness LLM. In manual mode the worker stays
// resident: only `./start.sh --on-demand` lets the studio park it and hand the GPU over.
studioTextTasks.setRelease(async (signal) => {
  const runner = getRunner();
  if (guard.hosted) {
    await runner.release();
    return async () => undefined;
  }
  return acquireTextPhase(runner, { signal, staysResident: comfyWorkerStaysResident() });
});

/** The caller's explicit audio mix: resolved asset paths plus their provenance. No choice is made here. */
type AssemblyAudioRequest = {
  spec: AssemblyAudio;
  refs: Array<{ asset_id: string; production_id: string; sha256: string }>;
};
function assemblyAudioRequest(body: {
  audioTracks?: unknown; originalAudioVolume?: unknown; audioCoverage?: unknown; durationPolicy?: unknown;
} | null): AssemblyAudioRequest | undefined {
  const rawTracks = Array.isArray(body?.audioTracks) ? body!.audioTracks as Array<Record<string, unknown>> : [];
  const hasOriginal = body?.originalAudioVolume !== undefined && body?.originalAudioVolume !== null;
  if (!rawTracks.length && !hasOriginal) return undefined;
  const originalVolume = hasOriginal ? Number(body!.originalAudioVolume) : 1;
  const tracks: AssemblyAudioTrack[] = [];
  const refs: AssemblyAudioRequest["refs"] = [];
  const allSnapshots = productions.snapshots();
  for (const [index, raw] of rawTracks.entries()) {
    const assetId = typeof raw?.assetId === "string" ? raw.assetId.trim() : "";
    if (!assetId) throw new InputError(`AUDIO_TRACK_INVALID: audio_tracks[${index}] needs an asset_id.`);
    const requestedProduction = typeof raw?.productionId === "string" ? raw.productionId.trim() : "";
    let found: { productionId: string; asset: { kind: string; path?: string; hash?: string } } | undefined;
    for (const snapshot of allSnapshots) {
      if (requestedProduction && snapshot.production.id !== requestedProduction) continue;
      const asset = snapshot.assets[assetId] as { kind: string; path?: string; hash?: string } | undefined;
      if (!asset) continue;
      if (asset.kind !== "audio") throw new InputError(`AUDIO_TRACK_INVALID: ${assetId} is ${asset.kind}, not an audio asset.`);
      if (!asset.path || !existsSync(asset.path)) throw new InputError(`AUDIO_TRACK_MISSING: ${assetId} has no readable file.`);
      found = { productionId: snapshot.production.id, asset };
      break;
    }
    if (!found) throw new InputError(`AUDIO_TRACK_MISSING: ${assetId}${requestedProduction ? ` in production ${requestedProduction}` : ""}`);
    let path: string;
    try { path = resolveMediaPath(found.asset.path, productionMediaRoots(outDir)); }
    catch (error) { throw new InputError(`AUDIO_TRACK_UNSAFE: ${assetId}: ${(error as Error).message}`); }
    const sha256 = hashFile(path);
    if (found.asset.hash && found.asset.hash !== sha256) throw new InputError(`AUDIO_TRACK_HASH_MISMATCH: ${assetId}`);
    tracks.push({
      path, assetId, productionId: found.productionId,
      sourceStart: raw.sourceStartSeconds === undefined ? undefined : Number(raw.sourceStartSeconds),
      timelineStart: raw.timelineStartSeconds === undefined ? undefined : Number(raw.timelineStartSeconds),
      duration: raw.durationSeconds === undefined ? undefined : Number(raw.durationSeconds),
      volume: raw.volume === undefined ? undefined : Number(raw.volume),
      fadeIn: raw.fadeInSeconds === undefined ? undefined : Number(raw.fadeInSeconds),
      fadeOut: raw.fadeOutSeconds === undefined ? undefined : Number(raw.fadeOutSeconds),
      loop: raw.loop === true,
    });
    refs.push({ asset_id: assetId, production_id: found.productionId, sha256 });
  }
  const coverage = body?.audioCoverage === "full" ? "full" : "any";
  const durationPolicy = body?.durationPolicy === "strict" ? "strict" : "max";
  return { spec: { originalVolume, tracks, coverage, durationPolicy }, refs };
}
/** A deterministic identity for one assembly request, used to reject conflicting request ids.
 *  It is computed from the caller's raw arguments so a completed replay does not depend on the
 *  source assets still being present. */
function assemblyFingerprint(input: {
  body: { audioTracks?: unknown; originalAudioVolume?: unknown; audioCoverage?: unknown; durationPolicy?: unknown } | null;
  assetIds: string[]; segments: Array<{ id: string; file: string }>; productionId: string;
  episodeId?: string; title?: string; category?: string; productionTitle?: string; episodeTitle?: string;
}) {
  const rawTracks = Array.isArray(input.body?.audioTracks) ? input.body!.audioTracks as Array<Record<string, unknown>> : [];
  const hasOriginal = input.body?.originalAudioVolume !== undefined && input.body?.originalAudioVolume !== null;
  return createHash("sha256").update(JSON.stringify({
    asset_ids: input.assetIds, segments: input.segments,
    production_id: input.productionId, episode_id: input.episodeId ?? null,
    production_title: input.productionTitle ?? null, episode_title: input.episodeTitle ?? null,
    title: input.title ?? null, category: input.category ?? null,
    original_audio_volume: rawTracks.length || hasOriginal ? (hasOriginal ? Number(input.body!.originalAudioVolume) : 1) : null,
    audio_coverage: input.body?.audioCoverage === "full" ? "full" : "any",
    duration_policy: input.body?.durationPolicy === "strict" ? "strict" : "max",
    audio_tracks: rawTracks.map((track) => ({
      asset_id: track?.assetId ?? null, production_id: track?.productionId ?? null,
      source_start_seconds: track?.sourceStartSeconds ?? 0, timeline_start_seconds: track?.timelineStartSeconds ?? 0,
      duration_seconds: track?.durationSeconds ?? null, volume: track?.volume ?? 1,
      fade_in_seconds: track?.fadeInSeconds ?? 0, fade_out_seconds: track?.fadeOutSeconds ?? 0, loop: track?.loop === true,
    })),
  })).digest("hex");
}
/** The durable provenance of an explicit audio assembly: every input hash and every mix value. */
function assemblyReceipt(input: {
  requestId: string; videos: Array<Record<string, unknown>>; audio: AssemblyAudioRequest;
  assembly: { originalAudioVolume: number; duration: number; video: Record<string, unknown>;
    audio: Record<string, unknown> | null; outputSha256: string; tracks: Array<Record<string, unknown>>;
    timelineAudit?: Record<string, unknown>; durationContract?: Record<string, unknown> };
}) {
  return {
    request_id: input.requestId || null,
    videos: input.videos,
    audio_assets: input.audio.refs,
    original_audio_volume: input.assembly.originalAudioVolume,
    audio_mix: input.assembly.tracks.map((track) => ({
      asset_id: track.assetId, production_id: track.productionId, source_sha256: track.sha256,
      source_start_seconds: track.sourceStartSeconds, timeline_start_seconds: track.timelineStartSeconds,
      duration_seconds: track.durationSeconds, volume: track.volume,
      fade_in_seconds: track.fadeInSeconds, fade_out_seconds: track.fadeOutSeconds, loop: track.loop,
    })),
    final_duration_seconds: input.assembly.duration,
    video: input.assembly.video,
    audio: input.assembly.audio ? {
      codec: (input.assembly.audio as Record<string, unknown>).codec,
      sample_rate: (input.assembly.audio as Record<string, unknown>).sampleRate,
      channels: (input.assembly.audio as Record<string, unknown>).channels,
    } : null,
    output_sha256: input.assembly.outputSha256,
    ...(input.assembly.timelineAudit ? { timeline_audit: input.assembly.timelineAudit } : {}),
    ...(input.assembly.durationContract ? { duration_contract: input.assembly.durationContract } : {}),
  };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://local");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const refusedOrigin = foreign(req, origins);
    if (refusedOrigin) return send(res, 403, { error: refusedOrigin });
    if (guard.passcode) {
      const key = url.searchParams.get("key");
      const cookie = key !== null ? guard.login(key, !plainHttpToIp(req)) : null;
      if (cookie) {   // the passcode leaves the address bar and lives on as a cookie
        url.searchParams.delete("key");
        res.writeHead(303, { "set-cookie": cookie, location: url.pathname + url.search, "cache-control": "no-store" });
        return res.end();
      }
      if (!guard.admits(req.headers.cookie)) {
        if (parts[0] === "api") return send(res, 401, { error: "this demo needs its passcode: open the link you were given" });
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(DOOR_HTML);
      }
    }
    const visitor = guard.visitor(req.headers.cookie, !plainHttpToIp(req));   // hosted: this browser's id; locally undefined (no filter)
    if (visitor.setCookie) res.setHeader("set-cookie", visitor.setCookie);
    const me = visitor.id;
    if(parts[0]==="mcp"){
      localAccess(req);if(guard.hosted)return send(res,403,{error:"Embedded studio MCP is disabled on hosted demos"});
      const mcp=studioMcpServer(studioURL),transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.on("close",()=>{void transport.close();void mcp.close();});await mcp.connect(transport);await transport.handleRequest(req,res);return;
    }
    if (parts[0] === "api") {
      const [, area, id, sub, arg] = parts;
      if (area === "dwd" && id === "batch") {
        localAccess(req);
        if (req.method !== "POST") return send(res, 405, { error: "POST only" });
        const body = await (await toRequest(req, 2 * 1024 * 1024)).json().catch(() => null) as Record<string, unknown> | null;
        if (!body || !Array.isArray(body.windows) || !body.windows.length) throw new InputError("Expected { windows: [...] }");
        const app = byId.get(DWD_DIRECTOR_APP) ?? byId.get(DWD_REFERENCE_APP);
        if (!app) throw new InputError("No DWD app is installed");
        const prepared = (body.windows as DwdWindow[]).map((window, index) => {
          const sources: Record<string, import("./runner.ts").FileValue> = {};
          for (const [slot, file] of (window.images ?? []).entries()) {
            if (typeof file !== "string") continue;
            if (!existsSync(file)) throw new InputError(`Window ${index + 1}: missing reference ${file}`);
            sources[`image${slot + 1}`] = { bytes: new Uint8Array(readFileSync(file)), name: file.split("/").pop() || `ref${slot + 1}.png`,
              type: /\.jpe?g$/i.test(file) ? "image/jpeg" : "image/png" };
          }
          return { ...window, sources, images: [] };
        });
        const values: Values = { segment_windows: JSON.stringify({ windows: prepared }),
          ...(typeof body.mode === "string" ? { mode: body.mode } : {}),
          ...(typeof body.seed === "number" ? { seed: body.seed } : {}) };
        return send(res, 202, startDwdBatch(app, values,
          typeof body.requestKey === "string" ? body.requestKey : undefined));
      }
      if (area === "design" && id === "validate") {
        // Local-only engineering endpoint: run the same design reviewer/repair path on a supplied
        // commission and design without touching a production or starting any GPU render.
        localAccess(req);
        if (req.method !== "POST") return send(res, 405, { error: "POST only" });
        const body = await (await toRequest(req, 256)).json().catch(() => null) as Record<string, unknown> | null;
        if (!body || typeof body.brief !== "string" || (body.action !== "pipeline" && (!body.design || typeof body.design !== "object")))
          throw new InputError(body?.action === "pipeline" ? "Expected { brief } for a pipeline run" : "Expected { brief, design }");
        const brief = body.brief;
        const design = body.design as StudioDesign;
        const title = typeof body.title === "string" ? body.title : "Production";
        const deterministic = body.action === "pipeline" ? [] : deterministicDesignFindings(brief, design);
        const app = byId.get("studio-writer");
        if (!app) throw new InputError("studio-writer is not installed");
        const models = (app.inputs.find((input) => input.id === "model")?.options ?? []).map((option) => String(option.value));
        const model = models.find((value) => /27b|heretic/i.test(value));
        if (body.action === "pipeline") {
          // Generate (or accept) a design and run the same bounded review/repair loop used by the
          // studio, returning the complete history. No production or GPU work is touched.
          let current = (body.design && typeof body.design === "object") ? body.design as StudioDesign
            : parseProductionDesign(await studioWriterText("design", designPrompt(brief, title, typeof body.durationSeconds === "number" ? body.durationSeconds : 60), 3400, model), brief, title);
          const proposed = current;
          const history: DesignReviewStep[] = [];
          let attempts = 0; let last: DesignReviewStep | undefined; let blocked = false;
          for (;;) {
            const deterministic = deterministicDesignFindings(brief, current);
            const reviewText = await studioWriterText("design_qa", designQaPrompt(brief, current, deterministic), 3200, model);
            const parsed = parseDesignQa(reviewText);
            const regressions = last ? designRegressionFindings(last.design, current, brief) : [];
            const merged = mergeDesignFindings(deterministic, parsed.findings, regressions);
            const adjudicated = await adjudicateDesignFindings({ design: current, brief, findings: merged,
              deterministicIds: new Set([...deterministic, ...regressions].map((row) => row.id)),
              adjudicate: async (input) => {
                const text = await studioWriterText("design_adjudicate", `COMMISSION:\n${brief}\n\nEVIDENCE:\n${input.finding.evidence}\n\nREQUIREMENT:\n${input.finding.requirement}\n\nDESIGN FIELD: ${input.finding.field ?? "(none)"}\nACTUAL VALUE:\n${input.actualValue}\n\nFINDING:\n${input.finding.finding}\n\nReturn ONLY the JSON status now.`, 300, model);
                const match = /\{[\s\S]*\}/.exec(String(text ?? ""));
                if (!match) return "unverified";
                try { const status = (JSON.parse(match[0]) as { status?: string }).status; return status === "confirmed" || status === "unsupported" ? status : "unverified"; } catch { return "unverified"; }
              } });
            const previousIds = new Set((last?.findings ?? []).filter((row) => row.severity === "blocking").map((row) => row.id));
            const resolved = [...previousIds].filter((id) => !adjudicated.some((row) => row.id === id && row.severity === "blocking"));
            const step: DesignReviewStep = { attempt: attempts, verdict: parsed.verdict, reviewer: parsed.findings.length || parsed.verdict !== "block" ? "deterministic+llm" : "unavailable",
              design: current, findings: adjudicated, deterministic, regressions, resolved, checkedAt: new Date().toISOString() };
            history.push(step); last = step;
            const blocking = blockingDesignFindings(adjudicated);
            if (!blocking.length) { blocked = false; break; }
            if (attempts >= 2) { blocked = true; break; }
            current = parseProductionDesign(await studioWriterText("design", designRepairPrompt(brief, current, blocking), 3400, model), brief, title);
            attempts += 1;
          }
          return send(res, 200, { status: blocked ? "blocked" : last?.findings.some((row) => row.severity === "warning") ? "warning" : "pass",
            attempts, proposed, finalDesign: current, history, findings: last?.findings ?? [], blocking: blockingDesignFindings(last?.findings ?? []),
            deterministic: last?.deterministic ?? [], regressions: last?.regressions ?? [] });
        }
        if (body.action === "repair") {
          const blocking = Array.isArray(body.findings) && body.findings.length ? body.findings as any[] : blockingDesignFindings(mergeDesignFindings(deterministic, parseDesignQa(String(body.reviewText ?? "")).findings));
          const text = await studioWriterText("design", designRepairPrompt(brief, design, blocking), 3400, model);
          return send(res, 200, { design: parseProductionDesign(text, brief, title), raw: text });
        }
        const text = await studioWriterText("design_qa", designQaPrompt(brief, design, deterministic), 3200, model);
        const parsed = parseDesignQa(text);
        const findings = mergeDesignFindings(deterministic, parsed.findings);
        return send(res, 200, { verdict: parsed.verdict, deterministic, llm: parsed.findings, findings,
          blocking: blockingDesignFindings(findings), raw: text });
      }
      if (area === "studio") {
        if (req.method === "GET" || req.method === "HEAD") lanAccess(req); else localAccess(req);
        if (req.method === "GET" && !id) return send(res, 200, { studios: studio().list() });
        if (req.method === "POST" && !id) {
          const body = await (await toRequest(req, 32)).json().catch(() => null) as Record<string, unknown> | null;
          if (!body || typeof body !== "object") throw new InputError("Expected a JSON commission object");
          const options = body.options && typeof body.options === "object" && !Array.isArray(body.options)
            ? body.options as Record<string, unknown> : {};
          return send(res, 202, studio().commission({
            brief: String(body.brief ?? ""),
            ...(body.duration_seconds !== undefined ? { durationSeconds: Number(body.duration_seconds) } : {}),
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(typeof body.episode_title === "string" ? { episodeTitle: body.episode_title } : {}),
            ...(typeof body.production_id === "string" ? { productionId: body.production_id } : {}),
            ...(typeof body.command_key === "string" ? { commandKey: body.command_key }
              : typeof body.request_id === "string" ? { commandKey: body.request_id } : {}),
            options: {
              ...(typeof options.profile === "string" ? { profile: options.profile as "build" | "production" } : {}),
              ...(options.production_confirmed === true ? { productionConfirmed: true } : {}),
              ...(options.text_tasks !== undefined ? { textTasks: options.text_tasks === true } : {}),
              ...(typeof options.app === "string" ? { app: options.app } : {}),
              ...(options.resolution === "720p" || options.resolution === "1080p" || options.resolution === "2k" ? { resolution: options.resolution } : {}),
              ...(typeof options.language === "string" ? { language: options.language } : {}),
              ...(typeof options.style === "string" ? { style: options.style } : {}),
              ...(typeof options.max_visible_characters === "number" ? { maxVisibleCharacters: options.max_visible_characters } : {}),
              ...(typeof options.max_speaking_characters === "number" ? { maxSpeakingCharacters: options.max_speaking_characters } : {}),
              ...(typeof options.tone === "string" ? { tone: options.tone } : {}),
              ...(typeof options.audience === "string" ? { audience: options.audience } : {}),
              ...(typeof options.seed === "number" ? { seed: options.seed } : {}),
              ...(options.pure_t2v !== undefined ? { pureT2V: options.pure_t2v !== false } : {}),
              ...(typeof options.max_renders_per_scene === "number" ? { maxRendersPerScene: options.max_renders_per_scene } : {}),
              ...(typeof options.max_total_renders === "number" ? { maxTotalRenders: options.max_total_renders } : {}),
              ...(typeof options.wall_clock_minutes === "number" ? { wallClockMinutes: options.wall_clock_minutes } : {}),
              ...(options.review_checkpoints !== undefined ? { reviewCheckpoints: options.review_checkpoints === true } : {}),
              ...(Array.isArray(options.references) ? { references: options.references.map(String) } : {}),
              // New commissions use the native creative architecture. A preserved production
              // whose run was created before this option keeps its legacy state (undefined).
              creative: options.creative_architecture === "legacy" ? "legacy" : "native",
            },
          }));
        }
        // GPU/VRAM and the pending harness text task are part of the studio status an agent
        // polls: one call shows the card and the exact writer/prompt/analysis request.
        if (id && req.method === "GET" && !sub) {
          const gpu = await gpuStatus(true);
          const status = studio().status(id);
          const task = studioTextTasks.status(String(status.productionId ?? ""), id, status.next ?? []);
          const renderPermit = studioTextTasks.renderWaiting(id);
          let refs = referenceBootstraps.get(id);
          if (!refs) {
            try {
              const saved = JSON.parse(readFileSync(referenceProgressPath(String(status.productionId ?? ""), id), "utf8"));
              if (saved && typeof saved === "object") refs = saved;
            } catch { /* no saved bootstrap */ }
          }
          let readiness: ReturnType<typeof auditNativeProductionReadiness> | undefined;
          try {
            const readinessSnapshot = productions.snapshot(String(status.productionId ?? ""));
            const readinessRun = readinessSnapshot.productionRuns?.[String(status.runId ?? "")];
            if (readinessRun?.studio?.options.creative === "native" && readinessRun.status !== "completed")
              readiness = auditNativeProductionReadiness({ snapshot: readinessSnapshot, run: readinessRun, apps: byId });
          } catch { /* readiness is an audit surface, never a status failure */ }
          let referencePlanPreview: { total: number; ready?: boolean; message?: string;
            jobs: Array<{ blockId?: string; kind?: string; key?: string; label: string; mode?: string; app?: string;
              optional?: boolean; parentBlockIds?: string[]; blockedReason?: string }> } | undefined;
          try {
            const planSnapshot = productions.snapshot(String(status.productionId ?? ""));
            const planState = planSnapshot.productionRuns?.[String(status.runId ?? "")]?.studio;
            if (planState) {
              const native = planState.options.creative === "native";
              const plan = referencePlan(planSnapshot, planState.identity, { force: false, style: planState.options.style,
                design: planState.design, brief: planState.brief, references: planState.options.references, plan: planState.creativePlan,
                native });
              referencePlanPreview = { total: plan.length, ready: !native || Boolean(planState.creativePlan),
                ...(native && !planState.creativePlan ? { message: "Native dependency plan pending: the creative plan does not exist yet." } : {}),
                jobs: plan.map((job) => ({ blockId: job.blockId, kind: job.kind, key: job.key, label: job.label,
                mode: job.mode, app: job.app, ...(job.optional ? { optional: true } : {}), ...(job.parentBlockIds ? { parentBlockIds: job.parentBlockIds } : {}),
                ...(job.blockedReason ? { blockedReason: job.blockedReason } : {}) })) };
            }
          } catch { /* plan preview is best effort */ }
          const referenceOverlay = referenceStatusOverlay({
            completed: status.status === "completed",
            currentBlockers: Array.isArray(status.activeBlockers) ? status.activeBlockers : [],
            progress: status.progress,
            ...(refs ? { refs } : {}),
            ...(referencePlanPreview ? { preview: referencePlanPreview } : {}),
          });
          const readinessBlocker = readiness && !readiness.ok
            ? `NATIVE_RENDER_READINESS_FAILED: ${readiness.summary.failed} clip(s) fail the native prompt/reference contract: `
              + readiness.clips.filter((clip) => !clip.ok).slice(0, 4)
                .map((clip) => `clip ${clip.index + 1} ${clip.title} [${clip.issues.map((issue) => issue.code).join(", ")}]`).join("; ")
            : undefined;
          const blockers = readinessBlocker ? [readinessBlocker, ...referenceOverlay.activeBlockers] : referenceOverlay.activeBlockers;
          const invalidReferenceRows = (readiness?.clips ?? []).flatMap((clip) => (clip.references?.issues ?? [])
            .filter((issue) => issue.code === "CANONICAL_REFERENCE_IDENTITY_MISMATCH")
            .map((issue) => ({ sceneId: clip.sceneId, picture: issue.picture, message: issue.message })));
          const referenceState = readiness ? {
            missingJobs: referencePlanPreview?.total ?? 0,
            invalidAssets: uniqueBy(invalidReferenceRows, (row) => `${row.picture}:${row.message}`),
            invalidAssetCount: uniqueBy(invalidReferenceRows, (row) => `${row.picture}:${row.message}`).length,
            supersededAssets: Object.values(productions.snapshot(String(status.productionId ?? "")).assets)
              .filter((asset) => asset.referenceStatus === "superseded").length,
            replacementRequired: invalidReferenceRows.length > 0,
            promptRecompileRequired: readiness.clips.some((clip) => !clip.accepted && !clip.prompt?.ok),
            readyForExecution: readiness.ok && (referencePlanPreview?.total ?? 0) === 0,
          } : undefined;
          return send(res, 200, { ...status, ...task, ...referenceOverlay.referenceView,
            ...(referenceState ? { reference_state: referenceState } : {}),
            ...(blockers.length ? { activeBlockers: blockers,
              ...(blockers[0] ? { blocking: blockers[0], last_error: blockers[0] } : {}) } : {}),
            ...(readinessBlocker ? { failure_code: "NATIVE_PROMPT_INVALID" } : {}),
            ...(referenceOverlay.references ? { references: referenceOverlay.references } : {}),
            ...(referenceOverlay.reference_plan ? { reference_plan: referenceOverlay.reference_plan } : {}),
            ...(referenceOverlay.resolved_reference_error ? { resolved_reference_error: referenceOverlay.resolved_reference_error } : {}),
            ...(readiness ? { render_readiness: readiness } : {}),
            ...(nativeRecoveryJobs.get(id) ? { recovery_job: nativeRecoveryJobs.get(id) } : {}),
            ...(renderPermit ? { stage: "render", render_permit: renderPermit,
              next: ["Unload the local chat model, then call studio_control with action render_ready and this render_permit."] } : {}),
            gpu: { ...gpu, scheduler_busy: gpu.scheduler_busy || Boolean(referenceOverlay.refsActive || renderPermit || task.pending_text_task) } });
        }
        if (id && req.method === "POST" && sub === "text") {
          const body = await (await toRequest(req, 64)).json().catch(() => null) as { task_id?: unknown; text?: unknown } | null;
          if (!body || typeof body.task_id !== "string" || !body.task_id || typeof body.text !== "string")
            throw new InputError("Expected { task_id, text }");
          const status = studio().status(id);
          const pending = studioTextTasks.pendingFor(String(status.productionId ?? ""), id);
          if (!pending.some((task) => task.id === body.task_id))
            throw new InputError("Unknown or expired text task for this studio");
          studioTextTasks.submit(body.task_id, body.text);
          return send(res, 200, { accepted: true, task_id: body.task_id });
        }
        if (id && req.method === "GET" && sub === "readiness") {
          lanAccess(req);
          const status = studio().status(id);
          const snapshot = productions.snapshot(String(status.productionId ?? ""));
          const run = snapshot.productionRuns?.[String(status.runId ?? "")];
          if (!run || run.studio?.options.creative !== "native")
            throw new InputError("Render readiness is a native Studio audit.");
          const readiness = auditNativeProductionReadiness({ snapshot, run, apps: byId });
          return send(res, 200, { ...readiness, recovery_plan: nativeRecoveryPlan({ snapshot, run, apps: byId }) });
        }
        if (id && req.method === "GET" && sub === "recovery") {
          lanAccess(req);
          const job = nativeRecoveryJobs.get(id);
          return send(res, 200, job ? { job } : { job: null });
        }
        if (id && req.method === "POST" && sub === "reference-repair") {
          localAccess(req);
          const body = await (await toRequest(req, 48)).json().catch(() => null) as Record<string, unknown> | null;
          const status = studio().status(id);
          const productionId = String(status.productionId ?? "");
          const runId = String(status.runId ?? "");
          const snapshot = productions.snapshot(productionId);
          const run = snapshot.productionRuns?.[runId];
          if (!run?.studio) throw new InputError("Unknown native Studio run");
          const block = body?.block_id
            ? snapshot.lockedBlocks[String(body.block_id)]
            : Object.values(snapshot.lockedBlocks).find((row) => row.key.toUpperCase() === String(body?.identity_key ?? "").toUpperCase());
          if (!block) throw new InputError("REFERENCE_BLOCK_NOT_FOUND: pass block_id or identity_key");
          const reason = cleanText(body?.reason) || "Targeted canonical reference repair";
          const existingAssetId = typeof body?.existing_asset_id === "string" ? body.existing_asset_id : undefined;
          const readiness = auditNativeProductionReadiness({ snapshot, run, apps: byId });
          const proposal = referenceRepairProposal(snapshot, run, block, readiness, existingAssetId);
          if (body?.dry_run !== false) return send(res, 200, { dryRun: true, ...proposal, readiness });
          if (nativeRecoveryActive.has(id)) throw new InputError("RECOVERY_CONCURRENT: another native recovery operation is active for this Studio.");
          const commandKey = typeof body?.command_key === "string" && body.command_key
            ? body.command_key
            : createHash("sha256").update(`${id}:${block.id}:${existingAssetId ?? proposal.candidateAssetId ?? "generate"}:${reason}`).digest("hex");
          if (proposal.action === "generate" && !existingAssetId) {
            const activeBootstrap = referenceBootstraps.get(id);
            if (activeBootstrap && !activeBootstrap.finishedAt)
              return send(res, 202, { started: false, running: true, total: activeBootstrap.total, mode: "generate",
                blockId: block.id, identityKey: block.key, next: "A reference generation is already running; poll studio_status.references." });
            const canonicalText = creativeIdentityText(run.studio, block);
            const started = bootstrapStudioReferences(id, { force: true, onlyBlockIds: [block.id], resume: false, reason, commandKey,
              ...(canonicalText ? { textOverrides: { [block.id]: canonicalText } } : {}) });
            nativeRecoveryJobs.set(id, { id: commandKey, kind: "reference", studioId: id, startedAt: new Date().toISOString(),
              done: 0, total: started.total, current: `generating ${block.label}`,
              next: "Poll studio_status.references; when finished, call studio_recompile for the invalidated scenes." });
            return send(res, 202, { started: started.started, total: started.total, running: started.running, mode: "generate",
              blockId: block.id, identityKey: block.key, commandKey, next: "Poll studio_status.references; then recompile the invalidated scenes." });
          }
          const assetId = existingAssetId ?? proposal.candidateAssetId;
          if (!assetId) throw new InputError("REFERENCE_REPAIR_NEEDS_GENERATION: pass existing_asset_id or allow a targeted generation.");
          if (nativeRecoveryActive.has(id)) throw new InputError("RECOVERY_CONCURRENT: another native recovery operation is active for this Studio.");
          nativeRecoveryActive.add(id);
          try {
            const result = await adoptStudioReference({ studioId: id, productionId, runId, blockId: block.id, newAssetId: assetId, reason, commandKey });
            let resumed = false;
            if (body?.resume === true && (result as any).readiness?.ok) {
              await studio().control(id, productionId, "resume");
              resumed = true;
            }
            return send(res, 200, { mode: "adopt", commandKey, blockId: block.id, identityKey: block.key, assetId,
              result, ...(body?.resume === true ? { resumed, resumeBlocked: !(result as any).readiness?.ok } : {}) });
          } finally { nativeRecoveryActive.delete(id); }
        }
        if (id && req.method === "POST" && sub === "recompile") {
          localAccess(req);
          const body = await (await toRequest(req, 48)).json().catch(() => null) as Record<string, unknown> | null;
          const status = studio().status(id);
          const productionId = String(status.productionId ?? "");
          if (body?.dry_run !== false)
            return send(res, 200, await studio().recompileNativeScenes(id, productionId, {
              ...(Array.isArray(body?.scene_ids) ? { sceneIds: body.scene_ids.map(String) } : {}),
              failedOnly: body?.failed_only !== false,
              ...(typeof body?.repair_notes === "string" ? { repairNotes: body.repair_notes } : {}),
              dryRun: true, maxAttempts: Number(body?.max_attempts ?? 2),
            }));
          if (nativeRecoveryActive.has(id)) return send(res, 202, { started: false, job: nativeRecoveryJobs.get(id) ?? null });
          nativeRecoveryActive.add(id);
          const job: NativeRecoveryJob = { id: typeof body?.command_key === "string" && body.command_key ? body.command_key
            : `recompile:${id}:${Date.now()}`, kind: "recompile", studioId: id, startedAt: new Date().toISOString(),
            done: 0, total: 0, current: "starting native prompt recompilation" };
          nativeRecoveryJobs.set(id, job);
          void (async () => {
            try {
              const result = await studio().recompileNativeScenes(id, productionId, {
                ...(Array.isArray(body?.scene_ids) ? { sceneIds: body.scene_ids.map(String) } : {}),
                failedOnly: body?.failed_only !== false,
                ...(typeof body?.repair_notes === "string" ? { repairNotes: body.repair_notes } : {}),
                dryRun: false, maxAttempts: Number(body?.max_attempts ?? 2), resume: body?.resume === true,
                commandKey: job.id,
                onProgress: (update) => { job.done = update.done; job.total = update.total; job.current = update.message; if (update.error) job.error = update.error; },
              });
              const executed = result as any;
              job.result = executed; job.done = executed.recompiledSceneIds?.length ?? 0;
              job.total = Math.max(job.total, executed.recompiledSceneIds?.length ?? 0);
              job.current = executed.ok ? "native prompts validated; readiness passed" : "native prompts recompiled; readiness has failures";
              if (!executed.ok) job.error = (executed.readiness?.issues ?? []).slice(0, 4).map((issue: any) => issue.message).join("; ");
            } catch (error) { job.error = (error as Error).message; }
            finally { job.finishedAt = new Date().toISOString(); nativeRecoveryActive.delete(id); }
          })();
          return send(res, 202, { started: true, job });
        }
        if (id && req.method === "POST" && sub === "recover") {
          localAccess(req);
          const body = await (await toRequest(req, 48)).json().catch(() => null) as Record<string, unknown> | null;
          const status = studio().status(id);
          const productionId = String(status.productionId ?? "");
          const runId = String(status.runId ?? "");
          const snapshot = productions.snapshot(productionId);
          const run = snapshot.productionRuns?.[runId];
          if (!run?.studio) throw new InputError("Unknown native Studio run");
          const plan = nativeRecoveryPlan({ snapshot, run, apps: byId });
          if (body?.dry_run !== false) return send(res, 200, plan);
          const activeBootstrap = referenceBootstraps.get(id);
          if (activeBootstrap && !activeBootstrap.finishedAt)
            throw new InputError("RECOVERY_CONCURRENT: a targeted reference generation is already running; poll studio_status.references.");
          if (nativeRecoveryActive.has(id)) return send(res, 202, { started: false, job: nativeRecoveryJobs.get(id) ?? null });
          nativeRecoveryActive.add(id);
          const job: NativeRecoveryJob = { id: typeof body?.command_key === "string" && body.command_key ? body.command_key
            : `recover:${id}:${Date.now()}`, kind: "recover", studioId: id, startedAt: new Date().toISOString(),
            done: 0, total: plan.referenceRepairs.length + plan.recompileSceneIds.length,
            current: "reference recovery" };
          nativeRecoveryJobs.set(id, job);
          void (async () => {
            try {
              const selected = Array.isArray(body?.selected_actions) ? body.selected_actions.map(String) : ["replace_references", "recompile_prompts"];
              const repairs = plan.referenceRepairs.filter((repair) => selected.includes("replace_references"));
              for (const [index, repair] of repairs.entries()) {
                job.current = `reference ${index + 1}/${repairs.length}: ${repair.blockLabel}`;
                if (repair.action === "generate") {
                  const repairBlock = productions.snapshot(productionId).lockedBlocks[repair.blockId];
                  const canonicalText = repairBlock && run.studio ? creativeIdentityText(run.studio, repairBlock) : undefined;
                  bootstrapStudioReferences(id, { force: true, onlyBlockIds: [repair.blockId], resume: false,
                    reason: "Native recovery: targeted reference generation",
                    commandKey: `${job.id}:ref:${repair.blockId}`,
                    ...(canonicalText ? { textOverrides: { [repair.blockId]: canonicalText } } : {}) });
                  job.next = "Reference generation started. Poll studio_status.references, then call studio_recover again.";
                  job.current = "reference generation started";
                  job.finishedAt = new Date().toISOString();
                  nativeRecoveryActive.delete(id);
                  return;
                }
                if (!repair.candidateAssetId) throw new InputError(`REFERENCE_REPAIR_NEEDS_GENERATION: ${repair.blockLabel}`);
                await adoptStudioReference({ studioId: id, productionId, runId, blockId: repair.blockId,
                  newAssetId: repair.candidateAssetId, reason: "Native recovery: adopt compatible canonical reference",
                  commandKey: `${job.id}:ref:${repair.blockId}` });
                job.done += 1;
              }
              const afterRepair = productions.snapshot(productionId);
              const repairedRun = afterRepair.productionRuns?.[runId];
              const afterPlan = nativeRecoveryPlan({ snapshot: afterRepair, run: repairedRun, apps: byId });
              let recompile: any = undefined;
              if (selected.includes("recompile_prompts") && afterPlan.recompileSceneIds.length) {
                recompile = await studio().recompileNativeScenes(id, productionId, {
                  sceneIds: afterPlan.recompileSceneIds, dryRun: false,
                  maxAttempts: Number(body?.max_prompt_attempts ?? 2), resume: false, commandKey: `${job.id}:prompts`,
                  onProgress: (update) => { job.done = repairs.length + update.done; job.current = update.message; if (update.error) job.error = update.error; },
                });
                job.done = repairs.length + recompile.recompiledSceneIds.length;
              }
              const finalSnapshot = productions.snapshot(productionId);
              const finalRun = finalSnapshot.productionRuns?.[runId];
              const readiness = auditNativeProductionReadiness({ snapshot: finalSnapshot, run: finalRun, apps: byId });
              let resumed = false;
              if (body?.resume === true && readiness.ok) {
                await studio().control(id, productionId, "resume");
                resumed = true;
              }
              job.result = { repairs, recompile, readiness, resumed };
              job.current = readiness.ok ? (resumed ? "native production resumed" : "native recovery validated; paused pending resume") : "native recovery completed; readiness still has failures";
              if (!readiness.ok) job.error = readiness.issues.slice(0, 6).map((issue) => issue.message).join("; ");
            } catch (error) { job.error = (error as Error).message; job.current = "native recovery failed"; }
            finally { job.finishedAt = new Date().toISOString(); nativeRecoveryActive.delete(id); }
          })();
          return send(res, 202, { started: true, job, plan });
        }
        if (id && req.method === "GET" && sub === "delivery") return send(res, 200, studio().delivery(id));
        if (id && req.method === "POST" && sub === "control") {
          const body = await (await toRequest(req, 32)).json().catch(() => null) as Record<string, unknown> | null;
          const action = String(body?.action ?? "");
          if (action === "render_ready") {
            if (typeof body?.render_permit !== "string" || !studioTextTasks.allowRender(id, body.render_permit))
              return send(res, 409, { code: "STALE_RENDER_PERMIT", error: "The render permit is no longer pending. Poll studio_status." });
            return send(res, 200, { accepted: true, render_permit: body.render_permit });
          }
          if (action === "references") return send(res, 202, bootstrapStudioReferences(id, { force: body?.force === true }));
          if (!["pause", "resume", "cancel"].includes(action)) throw new InputError("Unknown Studio control action");
          return send(res, 200, await studio().control(id, typeof body?.production_id === "string" ? body.production_id : undefined, action as "pause" | "resume" | "cancel"));
        }
        if (id && req.method === "POST" && sub === "revise") {
          const body = await (await toRequest(req, 32)).json().catch(() => null) as Record<string, unknown> | null;
          return send(res, 202, await studio().revise(id, typeof body?.production_id === "string" ? body.production_id : undefined, {
            ...(typeof body?.scene_id === "string" ? { sceneId: body.scene_id } : {}),
            instructions: String(body?.instructions ?? ""),
          }));
        }
        throw new InputError("Unknown studio route");
      }
      if (area === "library" && id === "media" && sub && (req.method === "GET" || req.method === "HEAD")) {
        lanAccess(req);
        // Resolve any production asset / candidate / studio id to its owning production, so an
        // external agent holding only an assembly UUID can find the real media.
        for (const production of productions.list()) {
          const snapshot = productions.snapshot(production.id);
          const asset = snapshot.assets[sub];
          if (asset) {
            const delivery = Object.values(snapshot.productionRuns ?? {})
              .map((run) => run.studio?.delivery).find((row) => row?.video?.assetId === sub);
            return send(res, 200, { found: true, kind: "asset", productionId: production.id, productionTitle: production.title,
              asset, ...(delivery ? { delivery } : {}) });
          }
          const candidate = snapshot.candidates[sub];
          if (candidate) return send(res, 200, { found: true, kind: "candidate", productionId: production.id, productionTitle: production.title, candidate });
          const run = Object.values(snapshot.productionRuns ?? {}).find((row) => row.studio?.studioId === sub);
          if (run?.studio) return send(res, 200, { found: true, kind: "studio", productionId: production.id, productionTitle: production.title,
            studio: { studioId: run.studio.studioId, title: run.studio.title, status: run.status, delivery: run.studio.delivery ?? null } });
        }
        return send(res, 404, { error: "not found" });
      }

      if (area === "media" && id === "search" && (req.method === "GET" || req.method === "HEAD")) {
        lanAccess(req);
        const query = cleanText(url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").toLowerCase();
        const assetId = cleanText(url.searchParams.get("asset_id") ?? "");
        const type = cleanText(url.searchParams.get("type") ?? "");
        const productionFilter = cleanText(url.searchParams.get("production") ?? "").toLowerCase();
        const category = cleanText(url.searchParams.get("category") ?? "").toLowerCase();
        const tag = cleanText(url.searchParams.get("tag") ?? "").toLowerCase();
        const character = cleanText(url.searchParams.get("character") ?? "").toLowerCase();
        const franchise = cleanText(url.searchParams.get("franchise") ?? "").toLowerCase();
        const location = cleanText(url.searchParams.get("location") ?? "").toLowerCase();
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 24) || 24));
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        const wordMatch = (text: string, phrase: string) => {
          if (!phrase) return true;
          const normalized = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          const needle = phrase.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          return new RegExp(`(?:^| )${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: |$)`).test(normalized);
        };
        const matches = (asset: any, production: any) => {
          if (assetId && asset.id !== assetId) return false;
          if (type === "film") {
            if (asset.kind !== "video" || !(asset.tags ?? []).some((tag: string) => tag === "film" || tag === "library-deliverable" || tag === "delivery")) return false;
          } else if (type && asset.kind !== type) return false;
          if (productionFilter && production.id.toLowerCase() !== productionFilter && production.title.toLowerCase() !== productionFilter) return false;
          if (category && !String(asset.category ?? "").toLowerCase().includes(category)) return false;
          if (tag && !(asset.tags ?? []).some((value: string) => value.toLowerCase() === tag || value.toLowerCase().includes(tag))) return false;
          const lineage = asset.lineage ?? {};
          const haystack = `${asset.label} ${asset.category} ${(asset.tags ?? []).join(" ")} ${lineage.canonicalKey ?? ""} ${lineage.canonicalBlockId ?? ""} ${production.title}`.toLowerCase();
          if (query && !wordMatch(haystack, query)) return false;
          if (character && !wordMatch(haystack, character)) return false;
          if (franchise && !wordMatch(production.title, franchise) && !wordMatch(haystack, franchise)) return false;
          if (location && !wordMatch(haystack, location)) return false;
          return true;
        };
        const rows: any[] = [];
        const seen = new Set<string>();
        for (const snapshot of productions.snapshots()) {
          const production = snapshot.production;
          for (const asset of Object.values(snapshot.assets)) {
            if (!matches(asset, production)) continue;
            const key = `${production.id}:${asset.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const assetUrl = `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(asset.id)}`;
            const isFilm = asset.kind === "video" && (asset.tags ?? []).some((tag: string) => tag === "film" || tag === "library-deliverable");
            rows.push({
              assetId: asset.id, productionId: production.id, productionTitle: production.title,
              label: asset.label, kind: asset.kind, category: asset.category, tags: asset.tags,
              ...(asset.hash ? { sha256: asset.hash } : {}), ...(asset.sourceRunId ? { sourceRunId: asset.sourceRunId } : {}),
              createdAt: asset.createdAt,
              url: assetUrl,
              ...(isFilm ? { mediaType: "film", downloadUrl: assetUrl } : {}),
              ...(asset.kind === "video" ? { posterUrl: `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(asset.id)}&w=640` } : {}),
              ...(asset.lineage ? { lineage: { canonicalKey: asset.lineage.canonicalKey, canonicalBlockId: asset.lineage.canonicalBlockId,
                parentAssetIds: asset.lineage.parentAssetIds, qa: asset.lineage.qa?.status, ...(asset.lineage.qa?.observedAppearance ? { observedAppearance: asset.lineage.qa.observedAppearance } : {}) } } : {}),
            });
          }
          for (const run of Object.values(snapshot.productionRuns ?? {})) {
            const delivery = run.studio?.delivery;
            if (!delivery?.video?.assetId || !delivery.video.url) continue;
            const asset = snapshot.assets[delivery.video.assetId];
            const film = { id: delivery.video.assetId, kind: "video", label: run.studio?.episodeTitle ?? run.studio?.title ?? delivery.video.assetId,
              category: "deliveries", tags: ["film", "delivery"], lineage: undefined };
            if (!matches(film, production)) continue;
            const key = `${production.id}:${delivery.video.assetId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            rows.push({
              assetId: delivery.video.assetId, productionId: production.id, productionTitle: production.title,
              label: run.studio?.episodeTitle ?? run.studio?.title ?? delivery.video.assetId, kind: "video", category: "deliveries",
              tags: ["film", "delivery"], mediaType: "film", url: delivery.video.url, downloadUrl: delivery.video.url,
              posterUrl: `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(delivery.video.assetId)}&w=640`,
              ...(asset?.hash ? { sha256: asset.hash } : {}), duration: delivery.actualDurationSeconds, resolution: delivery.resolution,
              fps: delivery.fps, audio: delivery.media?.audio, deliveredAt: delivery.deliveredAt ?? run.updatedAt,
            });
          }
        }
        rows.sort((a, b) => String(b.deliveredAt ?? b.createdAt ?? "").localeCompare(String(a.deliveredAt ?? a.createdAt ?? "")));
        const page = rows.slice(offset, offset + limit);
        return send(res, 200, { items: page, total: rows.length, limit, offset, hasMore: offset + page.length < rows.length });
      }
      if (area === "library" && id === "episodes" && (req.method === "GET" || req.method === "HEAD")) {
        lanAccess(req);
        // Final episodes are first-class library artifacts: one playable/downloadable row per
        // delivered studio, with the same verification verdict the delivery receipt carries.
        const episodes: Array<Record<string, unknown>> = [];
        for (const snapshot of productions.snapshots()) {
          const production = snapshot.production;
          for (const run of Object.values(snapshot.productionRuns ?? {})) {
            const delivery = run.studio?.delivery;
            if (!delivery?.video?.url) continue;
            const episode = snapshot.episodes.find((row) => row.id === delivery.episodeId);
            const season = episode ? snapshot.seasons.find((row) => row.id === episode.seasonId) : undefined;
            const assetId = delivery.video.assetId;
            const needsProbe = !delivery.resolution || !delivery.fps || delivery.media?.audio === undefined;
            const measured = needsProbe && delivery.video.path && existsSync(delivery.video.path) ? probeMedia(delivery.video.path) : undefined;
            const posterUrl = assetId
              ? `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(assetId)}&w=640`
              : null;
            episodes.push({
              studioId: run.studio!.studioId, productionId: production.id, productionTitle: production.title,
              title: run.studio!.episodeTitle || run.studio!.title, episodeTitle: run.studio!.episodeTitle || run.studio!.title,
              episodeId: delivery.episodeId,
              ...(episode ? { episodeNumber: episode.number } : {}), ...(season ? { seasonNumber: season.number } : {}),
              url: delivery.video.url, downloadUrl: delivery.video.url, ...(assetId ? { assetId } : {}),
              ...(posterUrl ? { posterUrl } : {}),
              duration: delivery.actualDurationSeconds, requestedDurationSeconds: delivery.requestedDurationSeconds,
              profile: delivery.profile, verification: delivery.verification ?? "unverified",
              verdict: delivery.verdict ?? "completed_unverified", qa: delivery.qa?.status,
              status: "completed", technicalValidation: "passed",
              artisticReview: ["pass", "warn", "fail"].includes(String(delivery.qa?.status)) ? "performed" : "not_performed",
              artisticStatus: delivery.qa?.status,
              resolution: delivery.resolution ?? (measured?.width && measured?.height ? { width: measured.width, height: measured.height } : undefined),
              fps: delivery.fps ?? measured?.fps,
              audio: delivery.media?.audio ?? measured?.audio ?? false, mediaType: "video",
              ...(delivery.video.sha256 ? { sha256: delivery.video.sha256 } : {}),
              deliveredAt: delivery.deliveredAt,
              exists: Boolean(delivery.video.path && existsSync(delivery.video.path)),
            });
          }
          // Explicitly assembled deliverables are first-class Library films too. They do not need
          // a Studio run or any hidden orchestration: the external agent selected the clips and
          // called assemble; the archived asset is tagged and appears here.
          const deliveredIds = new Set(episodes.filter((row) => row.productionId === production.id).map((row) => row.assetId));
          for (const asset of Object.values(snapshot.assets)) {
            if (asset.kind !== "video" || !asset.tags.includes("library-deliverable") || deliveredIds.has(asset.id)) continue;
            const measured = asset.path && existsSync(asset.path) ? probeMedia(asset.path) : undefined;
            const episodeTag = asset.tags.find((tag) => tag.startsWith("episode:"));
            const episode = episodeTag ? snapshot.episodes.find((row) => row.id === episodeTag.slice("episode:".length)) : undefined;
            const season = episode ? snapshot.seasons.find((row) => row.id === episode.seasonId) : undefined;
            const duration = measured?.duration ?? 0;
            episodes.push({
              studioId: `assembly:${asset.id}`, productionId: production.id, productionTitle: production.title,
              title: asset.label, episodeTitle: asset.label,
              ...(episode ? { episodeId: episode.id, episodeNumber: episode.number } : {}), ...(season ? { seasonNumber: season.number } : {}),
              url: `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(asset.id)}`,
              downloadUrl: `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(asset.id)}`,
              assetId: asset.id,
              posterUrl: `/api/productions/${encodeURIComponent(production.id)}/media?assetId=${encodeURIComponent(asset.id)}&w=640`,
              duration, requestedDurationSeconds: duration, profile: "build", verification: "verified",
              verdict: "completed_unverified", qa: "not_run", status: "completed", technicalValidation: "passed",
              artisticReview: "not_performed", artisticStatus: "not_run",
              resolution: measured?.width && measured?.height ? { width: measured.width, height: measured.height } : undefined,
              fps: measured?.fps, audio: measured?.audio ?? false, mediaType: "video",
              ...(asset.hash ? { sha256: asset.hash } : {}), deliveredAt: asset.createdAt,
              exists: Boolean(asset.path && existsSync(asset.path)),
            });
          }
        }
        episodes.sort((a, b) => String(b.deliveredAt ?? "").localeCompare(String(a.deliveredAt ?? "")));
        return send(res, 200, { episodes });
      }
      if (area === "productions") {
        // Production Engine is a human-controlled boundary. Browsing a production's assets is
        // allowed from the same private network; every mutation stays local to this machine.
        // No approval endpoint is exposed here: canonical decisions come from the CLI.
        if (req.method === "GET" || req.method === "HEAD") lanAccess(req); else localAccess(req);
        const actor: Actor = { kind: "agent", id: String(req.headers["x-riverfield-actor"] || "api") };
        const jsonBody = async (limit = 32): Promise<Record<string, unknown>> => {
          const body = await (await toRequest(req, limit)).json().catch(() => null);
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("Expected a JSON object");
          return body as Record<string, unknown>;
        };
        if (req.method === "GET" && !id) return send(res, 200, { productions: productions.list() });
        if (req.method === "POST" && !id) {
          const body = await jsonBody();
          return send(res, 201, productions.createProduction({
            ...(typeof body.id === "string" ? { id: body.id } : {}),
            title: String(body.title ?? ""), logline: typeof body.logline === "string" ? body.logline : undefined,
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.style === "string" ? { style: body.style } : {}),
            status: body.status === "active" || body.status === "archived" || body.status === "draft" ? body.status : undefined,
          }, actor, typeof body.commandKey === "string" ? body.commandKey : undefined));
        }
        if (id && req.method === "GET" && !sub) return send(res, 200, productions.snapshot(id));
        if (id && req.method === "GET" && sub === "events") return send(res, 200, { events: productions.events(id) });
        if (id && req.method === "GET" && sub === "media-metadata") {
          const assetId = url.searchParams.get("assetId");
          const candidateId = url.searchParams.get("candidateId");
          const snap = productions.snapshot(id);
          const path = candidateId ? snap.candidates[candidateId]?.outputs[Number(url.searchParams.get("index") || 0)]?.path : assetId ? snap.assets[assetId]?.path : undefined;
          if (!path) return send(res, 404, { error: "not found" });
          let resolved: string;
          try { resolved = resolveMediaPath(path, productionMediaRoots(outDir)); }
          catch { return send(res, 404, { error: "media unavailable" }); }
          const measured = probeMedia(resolved);
          const assetRow = assetId ? snap.assets[assetId] : undefined;
          const candidateRow = candidateId ? snap.candidates[candidateId] : undefined;
          const sourceRunId = assetRow?.sourceRunId ?? candidateRow?.sourceRunId;
          const sourceRun = sourceRunId ? history.get(sourceRunId) : null;
          const mediaUrl = assetId
            ? `/api/productions/${encodeURIComponent(id)}/media?assetId=${encodeURIComponent(assetId)}`
            : candidateId ? `/api/productions/${encodeURIComponent(id)}/media?candidateId=${encodeURIComponent(candidateId)}&index=${encodeURIComponent(String(url.searchParams.get("index") || 0))}` : undefined;
          return send(res, 200, { productionId: id, ...(assetId ? { assetId } : {}), ...(candidateId ? { candidateId } : {}),
            ...(mediaUrl ? { url: mediaUrl, downloadUrl: mediaUrl } : {}),
            ...(assetRow ? { label: assetRow.label, kind: assetRow.kind, category: assetRow.category, tags: assetRow.tags,
              hash: assetRow.hash, lineage: assetRow.lineage ?? null } : {}),
            ...(sourceRunId ? { sourceRunId, source_run: sourceRun
              ? { id: sourceRun.id, app: sourceRun.app, status: sourceRun.status, receipt: sourceRun.receipt ?? null, lineage: sourceRun.lineage ?? null }
              : null } : {}),
            path: resolved, bytes: statSync(resolved).size, ...measured });
        }
        if (id && (req.method === "GET" || req.method === "HEAD") && (sub === "frame" || sub === "contact-sheet")) {
          // Production-scoped visual evidence for external agents: resolve an asset (or a
          // candidate output) inside this production only, then extract bounded stills.
          const assetId = url.searchParams.get("assetId");
          const candidateId = url.searchParams.get("candidateId");
          const snap = productions.snapshot(id);
          let path: string | undefined;
          if (candidateId) path = snap.candidates[candidateId]?.outputs[Number(url.searchParams.get("index") || 0)]?.path;
          else if (assetId) path = snap.assets[assetId]?.path;
          if (!path) return send(res, 404, { error: "not found" });
          let resolved: string;
          try { resolved = resolveMediaPath(path, productionMediaRoots(outDir)); }
          catch { return send(res, 404, { error: "media unavailable" }); }
          const measured = await probe(resolved).catch(() => null);
          if (!measured?.width) return send(res, 415, { error: "This asset has no visual track to inspect." });
          const cacheDir = join(outDir, "media", ".inspect");
          mkdirSync(cacheDir, { recursive: true });
          const key = createHash("sha256").update(`${resolved}:${measured.duration}`).digest("hex").slice(0, 16);
          if (sub === "frame") {
            const seconds = Math.max(0, Math.min(Math.max(0, measured.duration - 0.001), Number(url.searchParams.get("t")) || 0));
            const file = join(cacheDir, `${key}-${seconds.toFixed(3)}.jpg`);
            if (!existsSync(file)) await command("ffmpeg", ["-nostdin", "-v", "error", "-y", "-ss", seconds.toFixed(3), "-i", resolved,
              "-frames:v", "1", "-vf", "scale='min(1280,iw)':-2", "-q:v", "3", file]);
            return sendFile(req, res, file, "private, max-age=86400");
          }
          const count = Math.max(2, Math.min(12, Number(url.searchParams.get("frames")) || 6));
          if (!(measured.duration > 0)) {
            // A still has no timeline to sample: return the still itself instead of failing.
            return sendFile(req, res, await imageThumb(resolved, 1024, cacheDir), "private, max-age=86400");
          }
          const columns = Math.min(4, count);
          const rows = Math.ceil(count / columns);
          const file = join(cacheDir, `${key}-sheet-${count}.jpg`);
          if (!existsSync(file)) {
            const duration = measured.duration > 0 ? measured.duration : count;
            await command("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", resolved,
              "-vf", `fps=${(count / duration).toFixed(6)},scale=480:-2,tile=${columns}x${rows}`, "-frames:v", "1", "-q:v", "3", file]);
          }
          return sendFile(req, res, file, "private, max-age=86400");
        }
        if (id && (req.method === "GET" || req.method === "HEAD") && sub === "media") {
          const candidateId = url.searchParams.get("candidateId");
          const assetId = url.searchParams.get("assetId");
          const snap = productions.snapshot(id);
          let path: string | undefined;
          if (candidateId) {
            const candidate = snap.candidates[candidateId];
            const index = Number(url.searchParams.get("index") || 0);
            path = candidate?.outputs[index]?.path;
          } else if (assetId) path = snap.assets[assetId]?.path;
          if (!path) return send(res, 404, { error: "not found" });
          try {
            const resolved = resolveMediaPath(path, productionMediaRoots(outDir));
            const width = Number(url.searchParams.get("w"));
            // A grid asks for ?w=640: serve a cached still for a clip, a thumbnail for a picture.
            if (Number.isInteger(width) && width >= 64 && width <= 1024) {
              const cache = join(outDir, "media", ".thumbs");
              if (/\.(mp4|webm|mov|mkv)$/i.test(resolved)) return sendFile(req, res, await videoPoster(resolved, width, cache), "private, max-age=31536000, immutable");
              if (/\.(png|jpe?g|webp|avif)$/i.test(resolved)) return sendFile(req, res, await imageThumb(resolved, width, cache), "private, max-age=31536000, immutable");
            }
            return sendFile(req, res, resolved, "private, max-age=31536000, immutable");
          } catch {
            return send(res, 404, { error: "media unavailable" });
          }
        }
        if (id && req.method === "GET" && sub === "context") {
          const numbers = (name: string) => (url.searchParams.get(name) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
          const context = buildProductionContext(productions.snapshot(id), {
            ...(url.searchParams.get("sceneId") ? { sceneId: url.searchParams.get("sceneId")! } : {}),
            characterIds: numbers("characterIds"), locationIds: numbers("locationIds"), threadIds: numbers("threadIds"),
            recentScenes: url.searchParams.get("recentScenes") ? Number(url.searchParams.get("recentScenes")) : undefined,
            maxChars: url.searchParams.get("maxChars") ? Number(url.searchParams.get("maxChars")) : undefined,
          });
          return send(res, 200, context);
        }
        // ---- Locked Block Protocol -------------------------------------------------------
        const lockedHashes = (snap: ReturnType<typeof productions.snapshot>) => {
          const hashes: Record<string, string | null> = {};
          for (const block of Object.values(snap.lockedBlocks ?? {})) for (const assetId of block.source.assetIds) {
            if (assetId in hashes) continue;
            const asset = snap.assets[assetId];
            hashes[assetId] = asset?.path && existsSync(asset.path) ? hashFile(asset.path) : null;
          }
          return hashes;
        };
        if (id && req.method === "GET" && sub === "locked-blocks" && !arg) {
          const snap = productions.snapshot(id);
          const blocks = staleOverlay(activeBlocks(snap), snap.assets, lockedHashes(snap));
          return send(res, 200, {
            protocol: LOCKED_BLOCK_PROTOCOL_VERSION,
            productionId: id,
            blocks: blocks.map((block) => ({
              ...block,
              assets: block.source.assetIds.map((assetId) => {
                const asset = snap.assets[assetId];
                return asset ? { id: asset.id, label: asset.label, category: asset.category, hash: asset.hash, path: asset.path } : { id: assetId, missing: true };
              }),
            })),
            counts: LOCKED_BLOCK_KINDS.reduce((out: Record<string, number>, kind) => ({ ...out, [kind]: blocks.filter((block) => block.kind === kind).length }), {} as Record<string, number>),
            unapproved: blocks.filter((block) => block.status === "draft").length,
            stale: blocks.filter((block) => block.status === "stale").length,
          });
        }
        if (id && req.method === "POST" && sub === "locked-blocks" && !arg) {
          localAccess(req);
          const body = await jsonBody();
          if (!LOCKED_BLOCK_KINDS.includes(body.kind as never)) throw new InputError(`kind must be one of ${LOCKED_BLOCK_KINDS.join(", ")}`);
          if (typeof body.label !== "string" || typeof body.text !== "string") throw new InputError("label and text are required");
          const next = productions.recordLockedBlock(id, {
            ...(typeof body.id === "string" ? { id: body.id } : {}),
            kind: body.kind as never, ...(typeof body.key === "string" ? { key: body.key } : {}),
            label: body.label, text: body.text,
            ...(Array.isArray(body.aliases) ? { aliases: body.aliases.map(String) } : {}),
            ...(typeof body.variantOf === "string" ? { variantOf: body.variantOf } : {}),
            ...(body.isDefault === true ? { isDefault: true } : {}),
            ...(body.status === "draft" || body.status === "approved" ? { status: body.status } : {}),
            source: { method: "text", ...(body.source && typeof body.source === "object" && !Array.isArray(body.source) ? body.source as never : {}) },
          }, actor, typeof body.commandKey === "string" ? body.commandKey : undefined);
          const block = typeof body.id === "string" ? next.lockedBlocks[body.id] : Object.values(next.lockedBlocks).filter((item) => item.label === body.label).at(-1);
          return send(res, 201, { block });
        }
        if (id && req.method === "PATCH" && sub === "locked-blocks" && arg) {
          localAccess(req);
          const body = await jsonBody();
          const snap = productions.snapshot(id);
          if (!snap.lockedBlocks[arg]) return send(res, 404, { error: "unknown locked block" });
          const next = productions.recordLockedBlock(id, {
            id: arg, kind: snap.lockedBlocks[arg].kind,
            ...(typeof body.label === "string" ? { label: body.label } : {}),
            ...(typeof body.text === "string" ? { text: body.text } : {}),
            ...(Array.isArray(body.aliases) ? { aliases: body.aliases.map(String) } : {}),
            ...(typeof body.isDefault === "boolean" ? { isDefault: body.isDefault } : {}),
            ...(body.status === "draft" || body.status === "approved" ? { status: body.status } : {}),
          } as never, actor);
          return send(res, 200, { block: next.lockedBlocks[arg] });
        }
        if (id && req.method === "POST" && sub === "locked-blocks" && arg && ["approve", "archive", "unlock"].includes(String(parts[5]))) {
          localAccess(req);
          const action = String(parts[5]);
          if (!productions.snapshot(id).lockedBlocks[arg]) return send(res, 404, { error: "unknown locked block" });
          const next = action === "approve" ? productions.approveLockedBlock(id, arg, actor)
            : action === "archive" ? productions.archiveLockedBlock(id, arg, actor)
            : productions.unlockLockedBlock(id, arg, actor);
          return send(res, 200, { block: next.lockedBlocks[arg] });
        }
        if (id && req.method === "POST" && sub === "locked-blocks" && arg === "preview") {
          const body = await jsonBody();
          const snap = productions.snapshot(id);
          const blocks = staleOverlay(activeBlocks(snap), snap.assets, lockedHashes(snap));
          const prompt = String(body.prompt ?? "");
          if (!prompt.trim()) throw new InputError("prompt is required");
          const composed = composeLockedPrompt({
            variable: prompt, blocks,
            ...(body.identities && typeof body.identities === "object" ? { selection: body.identities as LockedSelection } : {}),
            seconds: Number(body.seconds) > 0 ? Number(body.seconds) : undefined,
          });
          return send(res, 200, {
            protocol: LOCKED_BLOCK_PROTOCOL_VERSION, prompt: composed.prompt,
            used: composed.used.map((block) => ({ id: block.id, kind: block.kind, key: block.key, hash: block.hash, version: block.version, status: block.status })),
            warnings: composed.warnings, issues: composed.issues,
            missing: missingIdentities({ global_prompt: prompt }, snap, blocks),
          });
        }
        if (id && req.method === "POST" && sub === "locked-blocks" && arg === "analyze") {
          localAccess(req);
          if (guard.hosted) return send(res, 403, { error: "Locked block analysis is local-only" });
          const body = await jsonBody();
          const snap = productions.snapshot(id);
          const requested = Array.isArray(body.assetIds) ? body.assetIds.map(String) : [];
          const query = typeof body.assetQuery === "string" ? body.assetQuery.trim().toLowerCase() : "";
          if (query) {
            const terms = query.split(/\s+/).filter(Boolean);
            for (const asset of Object.values(snap.assets)) {
              if (requested.length >= 24) break;
              if (!["characters", "environments", "props"].includes(String(asset.category))) continue;
              if (terms.every((term) => `${asset.label} ${asset.id} ${(asset.tags ?? []).join(" ")}`.toLowerCase().includes(term)) && !requested.includes(asset.id))
                requested.push(asset.id);
            }
          }
          if (!requested.length) throw new InputError("Supply assetIds or an assetQuery that names production assets.");
          if (requested.length > 24) throw new InputError("Analyse at most 24 assets per request.");
          const kind = typeof body.kind === "string" ? body.kind : undefined;
          if (kind && !["CHARACTER", "SETTING", "PROP", "STYLE"].includes(kind)) throw new InputError("kind must be CHARACTER, SETTING, PROP or STYLE");
          const modelId = typeof body.model === "string" && body.model.trim() ? body.model.trim() : DEFAULT_OBSERVER_MODEL_ID;
          const model = observerModel(modelId);
          const observer = createObserverApp(model);
          const complete: AnalysisComplete = (values, signal) => observerTextComplete(observer, values, signal, "asset");
          const force = body.force === true;
          const analysis = await analyzeAssetsIntoStore({
            productions, productionId: id, assetIds: requested,
            ...(kind ? { kind: kind as AnalysableKind } : {}),
            model: model.id, complete, force, signal: req.signal as never,
          });
          return send(res, 200, {
            protocol: LOCKED_BLOCK_PROTOCOL_VERSION, model: model.id,
            blocks: analysis.results.map((item) => ({ ...item, ...(item.blockId && productions.snapshot(id).lockedBlocks[item.blockId] ? { block: productions.snapshot(id).lockedBlocks[item.blockId] } : {}) })),
            warnings: analysis.warnings.length ? analysis.warnings : ["Analysed blocks are drafts until a human approves them."],
          });
        }
        if (id && sub === "locked-blocks" && arg === "analysis-jobs") {
          localAccess(req);
          if (guard.hosted) return send(res, 403, { error: "Locked block analysis is local-only" });
          const jobId = parts[5];
          if (req.method === "GET" && !jobId) {
            const jobs = [...lockedAnalysisJobs.values()].filter((job) => job.productionId === id)
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
            return send(res, 200, { jobs: jobs.map(publicAnalysisJob) });
          }
          if (req.method === "GET" && jobId && !parts[6]) {
            const job = lockedAnalysisJobs.get(jobId);
            return job && job.productionId === id ? send(res, 200, publicAnalysisJob(job)) : send(res, 404, { error: "unknown analysis job" });
          }
          if (req.method === "POST" && jobId && parts[6] === "cancel") {
            lockedAnalysisControllers.get(jobId)?.abort();
            const job = lockedAnalysisJobs.get(jobId);
            return job ? send(res, 200, publicAnalysisJob(job)) : send(res, 404, { error: "unknown analysis job" });
          }
          if (req.method === "POST" && !jobId) {
            const body = await jsonBody();
            const snap = productions.snapshot(id);
            const requested = Array.isArray(body.assetIds) ? body.assetIds.map(String) : [];
            const query = typeof body.assetQuery === "string" ? body.assetQuery.trim().toLowerCase() : "";
            if (query) {
              const terms = query.split(/\s+/).filter(Boolean);
              for (const asset of Object.values(snap.assets)) {
                if (requested.length >= 24) break;
                if (!["characters", "environments", "props"].includes(String(asset.category))) continue;
                if (terms.every((term) => `${asset.label} ${asset.id} ${(asset.tags ?? []).join(" ")}`.toLowerCase().includes(term)) && !requested.includes(asset.id))
                  requested.push(asset.id);
              }
            }
            if (!requested.length) throw new InputError("Supply assetIds or an assetQuery that names production assets.");
            if (requested.length > 24) throw new InputError("Analyse at most 24 assets per job.");
            const kind = typeof body.kind === "string" ? body.kind : undefined;
            if (kind && !["CHARACTER", "SETTING", "PROP", "STYLE"].includes(kind)) throw new InputError("kind must be CHARACTER, SETTING, PROP or STYLE");
            const job = startLockedAnalysisJob(id, {
              assetIds: requested, ...(kind ? { kind: kind as AnalysableKind } : {}),
              ...(typeof body.blockId === "string" && body.blockId ? { blockId: String(body.blockId) } : {}),
              ...(typeof body.model === "string" ? { model: body.model } : {}),
              ...(body.force === true ? { force: true } : {}),
              ...(typeof body.requestKey === "string" || typeof body.request_id === "string"
                ? { requestKey: String(body.requestKey ?? body.request_id) } : {}),
            });
            return send(res, 202, publicAnalysisJob(job));
          }
          return send(res, 404, { error: "not found" });
        }
        if (id && req.method === "POST" && sub === "seasons") return send(res, 201, productions.createSeason(id, await jsonBody() as CreateSeasonInput, actor));
        if (id && req.method === "POST" && sub === "episodes") return send(res, 201, productions.createEpisode(id, await jsonBody() as CreateEpisodeInput, actor));
        if (id && req.method === "POST" && sub === "scenes") return send(res, 201, productions.createScene(id, await jsonBody() as CreateSceneInput, actor));
        if (id && req.method === "GET" && sub === "scenes" && arg && parts[5] === "observations") {
          localAccess(req);
          const snap = productions.snapshot(id);
          if (!snap.scenes.some((scene) => scene.id === arg)) return send(res, 404, { error: "unknown scene" });
          return send(res, 200, { observations: Object.values(snap.observations).filter((observation) => observation.sceneId === arg).sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0) || a.createdAt.localeCompare(b.createdAt)) });
        }
        if (id && req.method === "PATCH" && sub === "scenes" && arg) return send(res, 200, productions.updateScene(id, arg, await jsonBody() as { title?: string; summary?: string; characterIds?: string[]; locationIds?: string[]; number?: number }, actor));
        if (id && req.method === "DELETE" && sub === "scenes" && arg) return send(res, 200, productions.removeScene(id, arg, actor));
        if (id && req.method === "POST" && sub === "observation-jobs") {
          localAccess(req);
          const body = await jsonBody();
          if (typeof body.sceneId !== "string" || typeof body.candidateId !== "string") throw new InputError("sceneId and candidateId are required");
          const studioId = typeof body.studio_id === "string" ? body.studio_id : undefined;
          if (studioId) {
            const studioRun = productions.snapshot(id).productionRuns?.[studioId];
            if (req.headers["x-riverfield-actor"] !== "production-run-live" || !studioRun?.studio?.options.textTasks ||
                !studioRun.scenePlan.some(scene => scene.sceneId === body.sceneId && scene.candidateId === body.candidateId))
              throw new InputError("The Studio observer must belong to this production and candidate.");
          }
          if (body.workspace_observer !== undefined && guard.hosted) return send(res, 403, { error: "Workspace observation is local-only" });
          const requested = parseObserverMode(body.observer);
          let workspace: ReturnType<typeof validateWorkspaceObserver> | undefined;
          let workspaceError: string | undefined;
          if (body.workspace_observer !== undefined) {
            try { workspace = validateWorkspaceObserver(body.workspace_observer); }
            catch (error) { workspaceError = (error as Error).message; }
          }
          const optionBag = body.options && typeof body.options === "object" && !Array.isArray(body.options) ? body.options as Record<string, unknown> : {};
          const wantsVisual = optionBag.visual !== false;
          const wantsAsr = optionBag.asr !== false;
          let route;
          try { route = chooseObserverRoute({ requested, workspace, workspaceError, wantsVisual, wantsAsr }); }
          catch (error) { throw new InputError((error as Error).message); }
          const job = observations().start(id, {
            sceneId: body.sceneId, candidateId: body.candidateId, studioId,
            ...(Array.isArray(body.bindingIds) ? { bindingIds: body.bindingIds.map(String) } : {}),
            ...(body.options && typeof body.options === "object" && !Array.isArray(body.options) ? { options: body.options as Record<string, never> } : {}),
            ...(typeof body.profile === "string" ? { profile: body.profile as StartObservationInput["profile"] } : {}),
            ...(typeof body.sourceObservationId === "string" ? { sourceObservationId: body.sourceObservationId } : {}),
            ...(Array.isArray(body.referenceAssetIds) ? { referenceAssetIds: body.referenceAssetIds.map(String) } : {}),
            ...(route.mode === "workspace" && workspace ? { workspace } : {}),
            ...(route.reason ? { observerFallback: route.reason } : {}),
            ...(typeof body.requestKey === "string" ? { requestKey: body.requestKey } : {}),
          }, actor);
          return send(res, 202, { ...job, observer: { requested, mode: route.mode, ...(route.reason ? { fallback: route.reason } : {}) } });
        }
        if (id && req.method === "GET" && sub === "continuity-reviews" && !arg) {
          const snap = productions.snapshot(id);
          return send(res, 200, { reviews: Object.values(snap.continuityReviews ?? {}).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) });
        }
        if (id && req.method === "GET" && sub === "continuity-reviews" && arg) {
          const snap = productions.snapshot(id);
          const review = snap.continuityReviews?.[arg];
          return review ? send(res, 200, review) : send(res, 404, { error: "unknown continuity review" });
        }
        if (id && req.method === "GET" && sub === "runs" && !arg) {
          const snap = productions.snapshot(id);
          return send(res, 200, { runs: Object.values(snap.productionRuns ?? {}).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) });
        }
        if (id && req.method === "GET" && sub === "runs" && arg) {
          const snap = productions.snapshot(id);
          const run = snap.productionRuns?.[arg];
          if (!run) return send(res, 404, { error: "unknown production run" });
          const preparationId = url.searchParams.get("preparationId");
          if (preparationId) {
            localAccess(req);
            if (guard.hosted) return send(res, 403, { error: "Workspace prompt preparation is local-only" });
            const record = workspaceProduction.preparation(id, arg, preparationId);
            return record ? send(res, 200, workspacePreparationPreview(record)) : send(res, 404, { error: "unknown workspace preparation" });
          }
          const key = url.searchParams.get("requestKey");
          const receipt = key ? workspaceProduction.dispatch(id + ":" + arg, key) : undefined;
          return send(res, 200, { ...run, ...(receipt ? { workspaceDispatch: receipt } : {}) });
        }
        if (id && req.method === "POST" && sub === "runs" && arg === "plan") {
          const body = await jsonBody();
          const plan = planProductionRun(productions.snapshot(id), {
            brief: String(body.brief ?? ""), ...(body.sceneCount !== undefined ? { sceneCount: Number(body.sceneCount) } : {}),
            ...(body.profile === "build" || body.profile === "production" ? { profile: body.profile } : {}),
            ...(typeof body.episodeId === "string" ? { episodeId: body.episodeId } : {}), ...(typeof body.seasonId === "string" ? { seasonId: body.seasonId } : {}),
            ...(typeof body.selectedApp === "string" ? { selectedApp: body.selectedApp } : {}), ...(Array.isArray(body.sceneIds) ? { sceneIds: body.sceneIds.map(String) } : {}),
          });
          return send(res, 200, { plan, note: "Editable plan only; no scenes, candidates or inference were created." });
        }
        if (id && req.method === "POST" && sub === "runs" && !arg) {
          const body = await jsonBody();
          const plan = body.plan && typeof body.plan === "object" ? body.plan as ReturnType<typeof planProductionRun> : planProductionRun(productions.snapshot(id), {
            brief: String(body.brief ?? ""), ...(body.sceneCount !== undefined ? { sceneCount: Number(body.sceneCount) } : {}),
            ...(body.profile === "build" || body.profile === "production" ? { profile: body.profile } : {}),
            ...(typeof body.episodeId === "string" ? { episodeId: body.episodeId } : {}), ...(typeof body.seasonId === "string" ? { seasonId: body.seasonId } : {}),
          });
          const runId = typeof body.runId === "string" ? body.runId : undefined;
          const created = productions.createProductionRun(id, {
            ...(runId ? { id: runId } : {}), title: String(body.title ?? "Production run"), brief: plan.brief, profile: plan.profile,
            ...(plan.seasonId ? { seasonId: plan.seasonId } : {}), ...(plan.episodeId ? { episodeId: plan.episodeId } : {}),
            scenePlan: plan.scenes, selectedApplications: plan.selectedApplications, referenceAssets: plan.referenceAssets,
            renderConfig: plan.renderConfig, ...(body.budget && typeof body.budget === "object" ? { budget: body.budget } : {}),
          }, actor, typeof body.commandKey === "string" ? body.commandKey : undefined);
          return send(res, 201, { run: created.productionRuns[runId ?? Object.keys(created.productionRuns).at(-1)!], plan });
        }
        if (id && req.method === "POST" && sub === "runs" && arg) {
          const runId = arg;
          const action = parts[5];
          const body = await jsonBody();
          const run = productions.snapshot(id).productionRuns?.[runId];
          if (!run) throw new InputError("unknown production run");
          const engine = productionRuns();
          if (action === "prepare-workspace") {
            localAccess(req);
            if (guard.hosted) return send(res, 403, { error: "Workspace prompt preparation is local-only" });
            const context = engine.previewRender(id, runId);
            if (!context) return send(res, 200, { applied: false });
            const app = byId.get(context.scene.selectedApp);
            if (!app || !usesWorkspaceEnhancer(app, context.scene.renderConfig.prompt_enhancer)) return send(res, 200, { applied: false });
            const writer = validateWorkspaceWriter(body.writer);
            const request = await liveProductionRuns().renderRequest(context);
            const enhancer = byId.get(app.id.startsWith("ltx-") ? "ltx-prompt-generator" : "prompt-enhancer");
            if (!enhancer) throw new InputError("Riverfield's prompt enhancer manifest is missing.");
            const values = resolveValues(app, { ...request.values, ...request.files }, { draftPrompt: true });
            const controller = new AbortController();
            const stop = () => controller.abort();
            res.once("close", stop);
            try {
              const assetIds = Object.fromEntries(context.scene.referenceAssetIds.map((id, index) => [`image${index + 1}`, id]));
              const prepared = await workspaceProduction.prepareApp({
                app: app.id, model: writer.model, owner: `production:${id}:${runId}`,
                requestKey: JSON.stringify([context.run.revision, context.scene.sceneId]),
                fingerprint: workspaceFingerprint(app.id, { ...request.values, ...request.files }, undefined, assetIds),
                writerKey: writerHash(JSON.stringify(writer)),
                ...(app.id.startsWith("ltx-") ? {} : { draftContract: "h3-plain" }),
              }, async (segments, checkpoint) => {
                await ensureLockedBlocksForRun(app, values);
                const enhanced = await enhanceDirectorValues(app, values, undefined, enhancer, undefined, undefined, writer, controller.signal,
                  { segments, assetIds, checkpoint }, lockedContext(context.run.productionId)?.blocks);
                const patch = Object.fromEntries(["segment_windows", "segment_prompts", "prompt", "global_prompt"]
                  .filter(key => typeof enhanced[key] === "string" && enhanced[key]).map(key => [key, enhanced[key]]));
                if (!segments.length) throw new InputError("Enhancement was enabled but no production segment was prepared.");
                const prepared = composePreparedPrompts(app, values, patch as Record<string, unknown>, segments);
                return { values: { ...prepared.patch, prompt_enhancer: false }, segments };
              });
              const current = engine.previewRender(id, runId);
              if (current?.run.revision !== context.run.revision || current.scene.sceneId !== context.scene.sceneId)
                return send(res, 409, { error: "The current scene changed during prompt preparation. Prepare it again before running." });
              const record = workspaceProduction.preparation(id, runId, prepared.preparationId) ??
                workspaceProduction.prepare(id, runId, prepared.model, {
                  revision: context.run.revision, sceneId: context.scene.sceneId, values: prepared.values,
                }, prepared.segments, prepared.preparationId);
              return send(res, 200, workspacePreparationPreview(record));
            } finally {
              res.off("close", stop);
            }
          }
          if ((action === "start" || action === "resume") && body.background === true) {
            localAccess(req);
            if (guard.hosted) return send(res, 403, { error: "Workspace control is local-only" });
            if (typeof body.request_id !== "string" || !body.request_id.trim() || body.request_id.length > 200)
              throw new InputError("Workspace control needs an exact request ID");
            const scope = id + ":" + runId;
            const existing = workspaceProduction.dispatch(scope, body.request_id);
            if (existing) return send(res, 202, { ...run, workspaceDispatch: existing });
            const previous = workspaceProduction.dispatch(scope);
            if (previous?.active) return send(res, 409, { error: "A production control is already running" });
            const analysis = body.workspace_observation_mode === "defer" ? "defer" as const
              : body.workspace_observation_mode === "local" ? validateWorkspaceObserver(body.workspace_observer) : undefined;
            if (body.workspace_observation_mode !== undefined && !analysis)
              throw new InputError("Unknown Workspace observation mode.");
            if (analysis && analysis !== "defer" && (action !== "resume" || run.stage !== "observation" ||
                run.scenePlan[run.currentSceneIndex]?.status !== "candidate_registered"))
              throw new InputError("Local observation can only resume a run at its registered candidate.");
            const token = typeof body.preparation_id === "string" ? body.preparation_id : "";
            const saved = token ? workspaceProduction.preparation(id, runId, token) : undefined;
            const context = engine.previewRender(id, runId);
            if (token && (!saved || saved.expiresAt <= Date.now() || saved.prepared.revision !== run.revision || saved.prepared.sceneId !== context?.scene.sceneId))
              throw new InputError("The prompt preparation is unavailable, expired or belongs to an older scene revision. Prepare the current scene again.");
            const scene = context?.scene;
            if (!saved && scene && usesWorkspaceEnhancer(byId.get(scene.selectedApp), scene.renderConfig.prompt_enhancer) && body.use_riverfield_enhancer !== true)
              throw new InputError("This scene needs prompt preparation. Call prepare_production_render and pass preparation_id, or explicitly set use_riverfield_enhancer to true.");
            const receipt = workspaceProduction.begin(scope, body.request_id, previous);
            void engine[action](id, runId, saved?.prepared, analysis)
              .then(result => {
                const error = result.status === "paused" && result.errors.length > run.errors.length ? result.errors.at(-1) : undefined;
                receipt.status = error ? productionTrackingStatus(error) : "succeeded";
                if (error) receipt.error = error;
              })
              .catch(error => {
                receipt.error = (error as Error).message;
                receipt.status = productionTrackingStatus(receipt.error);
              })
              .finally(() => workspaceProduction.finish(scope, receipt))
              .catch(error => console.error("[workspace dispatch]", String(error)));
            return send(res, 202, { ...run, workspaceDispatch: receipt });
          }
          if (action === "start") return send(res, 202, await engine.start(id, runId));
          if (action === "resume") return send(res, 202, await engine.resume(id, runId));
          if (action === "pause") return send(res, 200, await engine.pause(id, runId));
          if (action === "cancel") return send(res, 200, await engine.cancel(id, runId));
          if (action === "decide") {
            if (typeof body.sceneId !== "string" || !["approved", "rejected", "replace", "reuse"].includes(String(body.decision))) throw new InputError("sceneId and decision are required");
            return send(res, 200, await engine.decide(id, runId, body.sceneId, body.decision as "approved" | "rejected" | "replace" | "reuse", typeof body.note === "string" ? body.note : "", typeof body.observationId === "string" ? body.observationId : undefined));
          }
          throw new InputError("unknown production run action");
        }
        if (id && req.method === "POST" && sub === "continuity-reviews" && arg === "run-senior") {
          const body = await jsonBody();
          if (body.confirm !== true) throw new InputError("confirm:true is required for the single authorized senior inference pass");
          if (typeof body.preparedReviewId !== "string") throw new InputError("preparedReviewId is required");
          if (typeof body.baselineReviewId !== "string") throw new InputError("baselineReviewId is required; no baseline fallback is permitted");
          let result;
          try {
            result = await runSeniorContinuityReview({
              store: productions, runner: getRunner(), outDir, productionId: id,
              complete: createLocalObserverComplete({ halogen, runner: getRunner(), capability: "continuity" }),
              preparedReviewId: body.preparedReviewId, baselineReviewId: body.baselineReviewId,
              ...(typeof body.maxImages === "number" ? { maxImages: body.maxImages } : {}),
              ...(Array.isArray(body.humanAuditFindings) ? { humanAuditFindings: body.humanAuditFindings } : {}),
              actor: { kind: "agent", id: "senior-continuity-review" },
            });
          } catch (error) {
            if ((error as Error).message.startsWith("SENIOR_")) throw new InputError((error as Error).message);
            throw error;
          }
          return send(res, 201, result);
        }
        if (id && req.method === "POST" && sub === "continuity-reviews") {
          const body = await jsonBody();
          if (!Array.isArray(body.sceneIds) || !Array.isArray(body.observations) || !body.reviewer || typeof body.reviewer !== "object") {
            throw new InputError("sceneIds, observations and reviewer are required");
          }
          return send(res, 201, productions.recordContinuityReview(id, {
            ...(typeof body.id === "string" ? { id: body.id } : {}),
            ...(typeof body.seasonId === "string" ? { seasonId: body.seasonId } : {}),
            ...(typeof body.episodeId === "string" ? { episodeId: body.episodeId } : {}),
            sceneIds: body.sceneIds.map(String),
            ...(Array.isArray(body.bindingIds) ? { bindingIds: body.bindingIds.map(String) } : {}),
            ...(Array.isArray(body.candidateIds) ? { candidateIds: body.candidateIds.map(String) } : {}),
            observations: body.observations as never,
            reviewer: body.reviewer as never,
            ...(Array.isArray(body.evidenceReferences) ? { evidenceReferences: body.evidenceReferences.map(String) } : {}),
            ...(typeof body.status === "string" ? { status: body.status as never } : {}),
            ...(Array.isArray(body.findings) ? { findings: body.findings } : {}),
            ...(Array.isArray(body.stateRecords) ? { stateRecords: body.stateRecords } : {}),
            ...(Array.isArray(body.correctionPlans) ? { correctionPlans: body.correctionPlans } : {}),
            ...(Array.isArray(body.limitations) ? { limitations: body.limitations.map(String) } : {}),
            ...(body.execution && typeof body.execution === "object" ? { execution: body.execution as Record<string, unknown> } : {}),
          }, actor, typeof body.commandKey === "string" ? body.commandKey : undefined));
        }
        if (id && req.method === "POST" && sub === "binding-corrections") {
          const body = await jsonBody();
          if (typeof body.candidateId !== "string" || typeof body.originalBindingId !== "string" || typeof body.correctedSceneId !== "string" || typeof body.sourceHash !== "string") {
            throw new InputError("candidateId, originalBindingId, correctedSceneId and sourceHash are required");
          }
          return send(res, 201, productions.correctBinding(id, {
            candidateId: body.candidateId, originalBindingId: body.originalBindingId,
            correctedSceneId: body.correctedSceneId, sourceHash: body.sourceHash,
            reason: String(body.reason ?? "Human-authorized narrative binding correction"),
            ...(Array.isArray(body.sources) ? { sources: body.sources.map(String) } : {}),
          }, { kind: "human", id: String(req.headers["x-riverfield-actor"] || "phase1.3-authorized") }, "binding:correct:" + body.candidateId + ":" + body.originalBindingId));
        }
        if (id && req.method === "GET" && sub === "observation-jobs") {
          localAccess(req);
          const key=url.searchParams.get("requestKey");
          const jobs=observations().list(id, url.searchParams.get("sceneId") || undefined);
          return send(res, 200, { jobs:key ? jobs.filter(job=>job.requestKey===key).slice(0,1) : jobs });
        }
        if (id && req.method === "POST" && sub === "observations" && arg && parts[5] === "propose") {
          localAccess(req);
          return send(res, 201, observations().proposeChanges(id, arg, actor, "Proposed from an evidence-backed observation"));
        }
        if (id && req.method === "POST" && sub === "observations") return send(res, 201, productions.recordObservation(id, await jsonBody() as RegisterObservationInput, actor));
        if (id && req.method === "POST" && sub === "asset-builds") return send(res, 201, productions.createAssetBuild(id, await jsonBody() as CreateAssetBuildInput, actor));
        if (id && req.method === "PATCH" && !sub) {
          return send(res, 200, productions.updateProduction(id, await jsonBody() as { title?: string; logline?: string; description?: string; style?: string; status?: "draft" | "active" | "archived" }, actor));
        }
        if (id && req.method === "POST" && sub === "reference-revalidate") {
          // Re-run the corrected isolated-reference contract against already generated assets.
          // Historical files stay readable; only eligibility/attachment changes on rejection.
          localAccess(req);
          const body = await jsonBody(64);
          const productionId = id;
          const snapshot = productions.snapshot(productionId);
          const styleBlock = Object.values(snapshot.lockedBlocks ?? {}).find((block) => block.kind === "STYLE" && cleanText(block.text));
          const styleText = cleanText(styleBlock?.text);
          const design = Object.values(snapshot.productionRuns ?? {}).find((run) => run.studio)?.studio?.design;
          const blockIds = Array.isArray(body.blockIds) ? body.blockIds.map(String) : [];
          const assetIds = Array.isArray(body.assetIds) ? body.assetIds.map(String) : [];
          const results: Array<Record<string, unknown>> = [];
          for (const blockId of blockIds) {
            const block = snapshot.lockedBlocks[blockId];
            if (!block || !["CHARACTER", "SETTING", "PROP", "STYLE"].includes(block.kind)) { results.push({ blockId, error: "unknown or unsupported block" }); continue; }
            const attached = (block.source?.assetIds ?? []).map((assetId) => snapshot.assets[assetId]).filter(Boolean);
            const latest = Object.values(snapshot.assets).filter((asset) => asset.lineage?.canonicalBlockId === block.id && asset.kind === "image").at(-1);
            const candidates = [...new Set([...attached, ...(latest ? [latest] : [])])];
            if (!candidates.length) { results.push({ blockId, label: block.label, error: "no generated asset to revalidate" }); continue; }
            for (const asset of candidates) {
              const job: ReferenceJob = { blockId: block.id, kind: block.kind as ReferenceJob["kind"], key: block.key, label: block.label,
                mode: "t2i", app: "h3-image", category: block.kind === "CHARACTER" ? "characters" : block.kind === "SETTING" ? "environments" : "props",
                prompt: asset.lineage?.prompt ?? block.text, promptVersion: asset.lineage?.promptVersion ?? "reference-v3",
                ...(block.entityKind ? { entityKind: block.entityKind as any } : {}) };
              const verdict = await inspectReference(job, asset.path, styleText, [], design);
              productions.updateAsset(productionId, asset.id, { lineageQa: { status: verdict.accept ? "accepted" : "rejected",
                reasons: verdict.reasons, checkedAt: new Date().toISOString() } }, { kind: "system", id: "reference-revalidate" }, `reference-revalidate:${block.id}:${asset.id}`);
              if (!verdict.accept) {
                const after = productions.snapshot(productionId).lockedBlocks[block.id];
                if (after) productions.recordLockedBlock(productionId, { id: after.id, kind: after.kind, key: after.key, label: after.label,
                  text: after.text, status: "stale", source: { ...after.source, assetIds: [], assetHashes: {} } },
                  { kind: "system", id: "reference-revalidate" }, `reference-revalidate:detach:${block.id}:${asset.id}`);
              }
              results.push({ blockId: block.id, label: block.label, assetId: asset.id, accepted: verdict.accept,
                reasons: verdict.reasons, defects: verdict.defects, contradictory: verdict.contradictory,
                backgroundIsolated: verdict.backgroundIsolated, extraSubjects: verdict.extraSubjects, unauthorizedAdditions: verdict.unauthorizedAdditions });
            }
          }
          for (const assetId of assetIds) {
            if (results.some((row) => row.assetId === assetId)) continue;
            const asset = snapshot.assets[assetId];
            if (!asset) { results.push({ assetId, error: "unknown asset" }); continue; }
            const block = Object.values(snapshot.lockedBlocks ?? {}).find((row) => row.id === asset.lineage?.canonicalBlockId || row.source?.assetIds?.includes(assetId));
            if (!block) { results.push({ assetId, error: "asset has no canonical block" }); continue; }
            results.push({ blockId: block.id, label: block.label, assetId, error: "asset not attached; use blockIds to revalidate its identity" });
          }
          const studioRun = Object.values(snapshot.productionRuns ?? {}).find((run) => run.studio);
          const studioId = studioRun?.studio?.studioId;
          let progress = studioId ? referenceBootstraps.get(studioId) : undefined;
          if (!progress && studioId) {
            try {
              const saved = JSON.parse(readFileSync(referenceProgressPath(productionId, studioId), "utf8"));
              if (saved && typeof saved === "object") { referenceBootstraps.set(studioId, saved); progress = saved; }
            } catch { /* no saved progress */ }
          }
          if (progress) {
            for (const result of results) {
              if (!result.blockId || result.error) continue;
              const row = { label: String(result.label ?? result.blockId), blockId: String(result.blockId), ...(result.assetId ? { assetId: String(result.assetId) } : {}),
                accepted: result.accepted === true, reasons: (result.reasons as string[] | undefined) ?? [],
                defects: Array.isArray(result.defects) ? result.defects : undefined,
                unsupportedDefects: Array.isArray(result.unsupportedDefects) ? result.unsupportedDefects : undefined,
                contradictory: result.contradictory === true, incomplete: result.incomplete === true };
              const index = progress.audit.findIndex((entry) => entry.blockId === row.blockId || (row.assetId && entry.assetId === row.assetId));
              if (index >= 0) progress.audit[index] = { ...progress.audit[index], ...row };
              else progress.audit.push(row);
            }
            const latest = [...progress.audit].reverse().find((entry) => !entry.accepted);
            progress.done = progress.audit.filter((entry) => entry.accepted).length;
            progress.current = latest?.label ?? progress.current;
            if (latest) progress.error = `Reference QA rejected ${latest.label}: ${(Array.isArray(latest.defects) && latest.defects.length
              ? latest.defects.map((defect: any) => `${defect.region || "image"}: expected ${defect.expected || "contract"}, observed ${defect.observed || "deviation"}`).join("; ")
              : (latest.reasons ?? []).join("; "))}`;
            progress.finishedAt = new Date().toISOString();
            if (studioId) saveReferenceProgress(productionId, studioId, progress);
          }
          return send(res, 200, { productionId, results, note: "Historical assets are preserved. Rejected assets are detached and their blocks marked stale." });
        }
        if (id && req.method === "POST" && sub === "reference-derive") {
          // Isolated, production-scoped visual derivation used to prove the lineage + Observer QA
          // path without commissioning a film. It is the same app, input, QA and lineage schema
          // the reference bootstrap uses.
          localAccess(req);
          const body = await jsonBody(64);
          const productionId = id;
          const snapshot = productions.snapshot(productionId);
          const parentBlockId = typeof body.parentBlockId === "string" ? body.parentBlockId : "";
          const parentBlock = snapshot.lockedBlocks[parentBlockId];
          if (!parentBlock || !["SETTING", "CHARACTER", "PROP"].includes(parentBlock.kind))
            throw new InputError("reference-derive needs a canonical SETTING, CHARACTER or PROP block");
          const derivativeKind = parentBlock.kind as "SETTING" | "CHARACTER" | "PROP";
          if (parentBlock.variantOf) throw new InputError("reference-derive derives from a canonical root, not another variant");
          const parentEligibility = referenceEligibility(snapshot, parentBlock);
          if (!parentEligibility.accepted || !parentEligibility.asset)
            throw new InputError(`REFERENCE_PARENT_NOT_ELIGIBLE: ${parentEligibility.reason ?? parentBlock.label}`);
          const parentAsset = parentEligibility.asset;
          const variantKey = String(body.variantKey ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 64);
          if (!variantKey) throw new InputError("variantKey is required");
          const existing = Object.values(snapshot.lockedBlocks).find((row) => row.variantOf === parentBlock.id && row.key === variantKey);
          if (existing && referenceEligibility(snapshot, existing).accepted) {
            const asset = referenceEligibility(snapshot, existing).asset;
            return send(res, 200, { reused: true, variantBlockId: existing.id, variantKey: existing.key,
              assetId: asset?.id ?? null, lineage: asset?.lineage ?? null });
          }
          const variation = String(body.variation ?? "an alternate camera view of the same subject").trim().slice(0, 300);
          const label = String(body.label ?? `${parentBlock.label} — ${variation}`).trim().slice(0, 160);
          const variantBlock = existing ?? Object.values(productions.recordLockedBlock(productionId, {
            kind: parentBlock.kind, key: variantKey, label, text: parentBlock.text, variantOf: parentBlock.id,
            source: { method: "text", episodeId: typeof body.episodeId === "string" ? body.episodeId : undefined },
          }, { kind: "agent", id: "reference-derive" }, `reference-derive:block:${variantKey}`).lockedBlocks)
            .find((row) => row.kind === parentBlock.kind && row.key === variantKey)!;
          const styleBlock = Object.values(snapshot.lockedBlocks).find((block) => block.kind === "STYLE" && cleanText(block.text));
          const styleText = typeof body.style === "string" && body.style.trim() ? body.style.trim() : cleanText(styleBlock?.text);
          const design = Object.values(snapshot.productionRuns ?? {}).find((run) => run.studio)?.studio?.design;
          const category = derivativeKind === "SETTING" ? "environments" : derivativeKind === "CHARACTER" ? "characters" : "props";
          const initialPrompt = typeof body.prompt === "string" && body.prompt.trim()
            ? body.prompt.trim()
            : `Derive the same ${parentBlock.kind.toLowerCase()} from the canonical parent image: ${variation}. Preserve the parent's geography, architecture, materials, fixtures, proportions, colours and object identity. Change only what the variation asks for. This is ${label}. No unrelated additions or removals.`;
          const job: ReferenceJob = { blockId: variantBlock.id, kind: derivativeKind, key: variantBlock.key, label: variantBlock.label,
            mode: "i2i", app: "h3-image-edit", category, prompt: initialPrompt, promptVersion: "reference-v3",
            ...(parentBlock.entityKind ? { entityKind: parentBlock.entityKind as any } : {}),
            parentBlockIds: [parentBlock.id], parentAssetIds: [parentAsset.id], dependencies: [parentBlock.key],
            parentHashes: { [parentAsset.id]: parentAsset.hash ?? "" },
            canonicalBlockId: parentBlock.id, canonicalKey: parentBlock.key, variantBlockId: variantBlock.id, variantKey: variantBlock.key,
            derivative: { type: "angle", description: variation } };
          const primary = byId.get("h3-image-edit");
          if (!primary) throw new InputError("h3-image-edit is not installed");
          const alternate = byId.get("h3-image-edit-minimax") ? "h3-image-edit-minimax" : undefined;
          const apps = referenceAttemptPlan("h3-image-edit", alternate, 2);
          const optional = body.optional === true;
          const parentFile = { bytes: new Uint8Array(readFileSync(parentAsset.path)), name: basename(parentAsset.path),
            type: parentAsset.path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg" };
          let prompt = initialPrompt;
          let accepted = false; let reasons: string[] = []; let entry: any; let assetId: string | undefined; let usedApp = primary;
          for (let attempt = 0; attempt < apps.length && !accepted; attempt += 1) {
            const app = byId.get(apps[attempt]) ?? primary;
            usedApp = app;
            const values: Record<string, unknown> = { prompt, expand: false,
              ...(app.inputs.some((input) => input.id === "resize") ? { resize: false } : {}), image: parentFile };
            const lineage = { canonicalBlockId: parentBlock.id, canonicalKey: parentBlock.key, variantBlockId: variantBlock.id,
              variantKey: variantBlock.key, canonicalAssetId: parentAsset.id, parentAssetIds: [parentAsset.id],
              parentHashes: { [parentAsset.id]: parentAsset.hash ?? "" }, derivation: "angle" as const, editApp: app.id,
              prompt, promptVersion: job.promptVersion, qa: { status: "unverified" as const, checkedAt: new Date().toISOString() },
              scope: { productionId }, derivedAt: new Date().toISOString() };
            entry = startRun(app, values, undefined, `reference-derive:${productionId}:${variantBlock.id}:${attempt}:${Date.now()}`, undefined,
              { production: { productionId, asset: { productionId, label: variantBlock.label, category }, lineage },
                render: { referencePrompt: prompt, referenceKind: job.kind, referenceMode: job.mode,
                  referencePromptVersion: job.promptVersion, referenceParentAssetIds: [parentAsset.id],
                  referenceAttempt: attempt + 1, referenceApp: app.id } });
            let finished = history.get(entry.id);
            for (let i = 0; finished && !REFERENCE_STATUS_DONE.has(finished.status) && i < 900; i += 1) {
              await new Promise((resolve) => setTimeout(resolve, 2000));
              finished = history.get(entry.id);
            }
            if (!finished || finished.status !== "succeeded") throw new InputError(`reference-derive render ${finished?.status ?? "lost"}: ${finished?.error?.message ?? ""}`);
            const indexed = indexProductionRun(finished);
            assetId = indexed.production_assets?.[0]?.id;
            if (!assetId) throw new InputError(`reference-derive rendered but was not archived: ${indexed.asset_registration_error ?? "no asset id"}`);
            const asset = productions.snapshot(productionId).assets[assetId];
            const verdict = await inspectReference(job, asset?.path ?? "", styleText, [{ path: parentAsset.path, label: parentAsset.label }], design);
            productions.updateAsset(productionId, assetId, { lineageQa: { status: verdict.accept ? "accepted" : "rejected",
              reasons: verdict.reasons, checkedAt: new Date().toISOString() } }, { kind: "system", id: "reference-derive" }, `reference-derive:qa:${assetId}:${attempt}`);
            if (verdict.accept) { accepted = true; break; }
            reasons = verdict.reasons;
            prompt = `${job.prompt}\n\nCORRECTION: The previous attempt was rejected by the continuity inspector: ${reasons.join("; ")}. Keep the original canonical parent exactly; change only the requested camera angle, and do not add, duplicate or move any fixture.`;
          }
          if (accepted && assetId) {
            productions.recordLockedBlock(productionId, { id: variantBlock.id, kind: variantBlock.kind, key: variantBlock.key,
              label: variantBlock.label, text: variantBlock.text, variantOf: parentBlock.id,
              source: { ...variantBlock.source, method: "text", assetIds: [assetId], assetHashes: { [assetId]: productions.snapshot(productionId).assets[assetId]?.hash ?? "" },
                parentAssetIds: [parentAsset.id], parentHashes: { [parentAsset.id]: parentAsset.hash ?? "" }, derivation: "i2i",
                model: usedApp.id, promptVersion: job.promptVersion } },
              { kind: "system", id: "reference-derive" }, `reference-derive:attach:${variantBlock.id}:${assetId}`);
          }
          return send(res, 200, { jobId: entry?.id, assetId, variantBlockId: variantBlock.id, variantKey: variantBlock.key,
            parentAssetId: parentAsset.id, parentBlockId: parentBlock.id, canonicalBlockId: parentBlock.id, canonicalKey: parentBlock.key,
            accepted, optional, reuseCanonical: optional && !accepted, editApp: usedApp.id,
            qa: { accept: accepted, reasons, observed: "" },
            ...(assetId ? { lineage: productions.snapshot(productionId).assets[assetId]?.lineage,
              asset: productions.snapshot(productionId).assets[assetId] } : {}) });
        }
        if (id && req.method === "POST" && sub === "assets") {
          const body = await jsonBody();
          let input = body as unknown as IndexAssetInput;
          if (typeof body.runId === "string") {
            const run = history.get(body.runId, me);
            if (!run || run.status !== "succeeded") throw new InputError("Only a succeeded history run can provide an asset");
            const index = Number.isInteger(body.outputIndex) ? Number(body.outputIndex) : 0;
            const output = run.outputs[index];
            if (!output) throw new InputError(`History output ${index} is missing`);
            const path = history.file(run.id, output.file, me);
            if (!path) throw new InputError("History output file is missing");
            if (!["image", "video", "audio"].includes(output.type)) throw new InputError("That output is not a production asset");
            input = {
              id: typeof body.id === "string" ? body.id : `asset-${run.id}-${index + 1}`,
              kind: output.type as "image" | "video" | "audio",
              label: typeof body.label === "string" ? body.label : output.name || output.file,
              sourceRunId: run.id, path,
              ...(typeof body.category === "string" ? { category: body.category } : {}),
              ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
            };
          }
          return send(res, 201, productions.indexAsset(id, input, actor, typeof body.runId === "string" ? `asset:history:${body.runId}:${Number.isInteger(body.outputIndex) ? body.outputIndex : 0}` : undefined));
        }
        if (id && req.method === "PATCH" && sub === "assets" && arg) return send(res, 200, productions.updateAsset(id, arg, await jsonBody() as { label?: string; tags?: string[]; category?: string }, actor));
        if (id && req.method === "DELETE" && sub === "assets" && arg) return send(res, 200, productions.removeAsset(id, arg, actor));
        if (id && req.method === "POST" && sub === "proposals") return send(res, 201, productions.propose(id, await jsonBody() as ProposeCanonInput, actor));
        if (id && req.method === "POST" && sub === "candidates") {
          const body = await jsonBody();
          let input = body as unknown as RegisterCandidateInput;
          if (typeof body.runId === "string") {
            const run = history.get(body.runId, me);
            if (!run) throw new InputError(`Unknown history run ${body.runId}`);
            if (run.status !== "succeeded") throw new InputError("Only a succeeded history run can become a candidate");
            // History is authoritative. Caller-supplied outputs, prompts and render settings
            // are ignored so a request cannot replace a real run with an arbitrary file.
            const windows = (() => {
              const raw = run.values.segment_windows;
              if (typeof raw !== "string") return [] as { start?: number; end?: number; prompt?: string; images?: number[]; audios?: number[] }[];
              try { return ((JSON.parse(raw) as { windows?: { start?: number; end?: number; prompt?: string; images?: number[]; audios?: number[] }[] }).windows ?? []); } catch { return []; }
            })();
            const outputs = run.outputs.map((output) => {
              const path = history.file(run.id, output.file, me);
              if (!path) throw new InputError(`History output ${output.file} is missing`);
              const hash = hashFile(path);
              const probe = output.type === "video" ? probeMedia(path) : null;
              return {
                type: output.type as "video" | "image" | "audio" | "text" | "file", file: output.file, name: output.name, path, hash,
                ...(probe?.fps ? { fps: probe.fps } : {}), ...(probe?.frameCount ? { frameCount: probe.frameCount } : {}),
                ...(probe?.duration ? { duration: probe.duration } : {}), ...(probe ? { verified: probe.verified } : {}),
                ...(probe ? { audio: Boolean(probe.audio) } : {}),
                ...(probe?.width ? { width: probe.width } : {}), ...(probe?.height ? { height: probe.height } : {}),
                ...(probe?.videoCodec ? { videoCodec: probe.videoCodec } : {}), ...(probe?.audioCodec ? { audioCodec: probe.audioCodec } : {}),
              };
            });
            const videoProbe = outputs.find((output) => output.type === "video");
            input = {
              ...input,
              label: String(input.label ?? run.values.filename_prefix ?? run.id),
              source: "history", sourceRunId: run.id, app: run.app,
              prompt: windows[0]?.prompt ?? String(run.values.global_prompt ?? ""),
              outputs,
              render: run.render,
              provenance: {
                brief: String(run.values.global_prompt ?? ""),
                segments: windows.map((window, index) => ({
                  index, prompt: String(window.prompt ?? ""), images: window.images ?? [], audios: window.audios ?? [],
                  ...(window.start !== undefined ? { startFrame: Number(window.start) } : {}), ...(window.end !== undefined ? { endFrame: Number(window.end) } : {}),
                })),
                render: run.render,
                ...(videoProbe ? { output: { ...(videoProbe.fps ? { fps: videoProbe.fps } : {}), ...(videoProbe.frameCount ? { frameCount: videoProbe.frameCount } : {}), ...(videoProbe.duration ? { duration: videoProbe.duration } : {}), verified: Boolean(videoProbe.verified) } } : {}),
                timebase: "final-output" as const,
                overlaps: windows.slice(1).map((window, index) => Math.max(0, Number(windows[index]?.end ?? 0) - Number(window.start ?? 0))),
              },
            };
          }
          return send(res, 201, productions.registerCandidate(id, input, actor));
        }
        return send(res, 404, { error: "not found" });
      }
      if (area === "directors") {
        // Local-only: Director projects contain private media, and hosted demos are per-visitor.
        if (guard.hosted) return send(res, 404, { error: "Director projects are local-only" });
        const app = id ? byId.get(id) : undefined;
        // Sequential Director projects are browser-local; the prompt-only endpoint still
        // accepts them when they expose the Qwen enhancer, without requiring segment_windows.
        const directorProject = Boolean(app?.inputs.some((i) => i.id === "segment_windows"));
        const promptTool = Boolean(app?.inputs.some((i) => i.id === "prompt_enhancer"));
        if (!app || (!directorProject && !promptTool)) return send(res, 404, { error: "unknown Director app" });
        if (req.method === "GET" && !sub) return send(res, 200, directors.view(id!));
        if (req.method === "POST" && sub === "prompts" && arg === "jobs") {
          if (!app.inputs.some((input) => input.id === "prompt_enhancer")) throw new InputError("This Director has no prompt enhancer");
          const raw = await (await toRequest(req, 24)).json() as { values?: unknown; index?: unknown; all?: unknown };
          if (!raw || typeof raw.values !== "object" || raw.values === null || Array.isArray(raw.values)) throw new InputError("Expected values");
          const index = Number.isInteger(raw.index) ? Number(raw.index) : undefined;
          if (raw.all !== true && index === undefined) throw new InputError("Pass index for one segment or all:true for the whole timeline");
          const promptValues = { ...(raw.values as Record<string, unknown>), ...directorMediaValues(app, app.id, raw.values as Record<string, unknown>) };
          const localCandidate = localWriterEnabled() && !hasNativeVideo(promptValues) && halogen.configured();
          if (!localCandidate) {
            try {
              await getRunner().ping();
            } catch (error) {
              return send(res, 503, { error: (error as Error).message, code: "BACKEND_UNAVAILABLE" });
            }
          }
          return send(res, 202, startPromptJob(app, raw.values as Record<string, unknown>, index, raw.all === true));
        }
        if (req.method === "GET" && sub === "prompt-jobs" && arg) {
          const job = promptJobs.get(arg);
          if (!job || job.appId !== app.id) return send(res, 404, { error: "unknown prompt job" });
          return send(res, 200, job.status === "succeeded" ? { ...job, values: job.values } : job);
        }
        if (req.method === "POST" && sub === "prompts") {
          const enhancer = byId.get(app.id.startsWith("ltx-") ? "ltx-prompt-generator" : "prompt-enhancer");
          if (!enhancer) throw new InputError("Prompt enhancer app is not installed");
          if (!app.inputs.some((input) => input.id === "prompt_enhancer")) throw new InputError("This Director has no prompt enhancer");
          const request=await toRequest(req,64);
          let raw:{values?:unknown;index?:unknown;all?:unknown};
          if(request.headers.get("content-type")?.startsWith("multipart/form-data")) {
            const form=await request.formData();const parsed=await readValues(app,request,form);
            raw={values:parsed.values,index:form.has("index")?Number(form.get("index")):undefined,all:form.get("all")==="true"};
          } else raw=await request.json();
          if (!raw || typeof raw.values !== "object" || raw.values === null || Array.isArray(raw.values)) throw new InputError("Expected values");
          const values: Values = { ...(raw.values as Record<string, unknown>), ...directorMediaValues(app, id!, raw.values as Record<string,unknown>) };
          const index = Number.isInteger(raw.index) ? Number(raw.index) : undefined;
          if (raw.all !== true && index === undefined) throw new InputError("Pass index for one segment or all:true for the whole timeline");
          const mode = String(values.prompt_mode ?? (values.flex_mode === "ref2va" ? "ref2va" : "t2va"));
          let session: NativeWriterSession | null = null;
          let fallbackReason = "";
          if (!hasNativeVideo(values as Record<string, unknown>) && localPromptFamilyEnabled(enhancer.id)) {
            const system = resolveNativeWriter(enhancer, mode).system;
            session = await beginNativeWriter({ appId: app.id, mode, system });
          }
          if (session && "fallbackReason" in session) { fallbackReason = session.fallbackReason; }
          const active = session && "writer" in session ? session : null;
          const receipts: WriterReceipt[] = [];
          try {
            const enhanced = await inference.run(app.name, () => runWriterSession(active, () => enhanceDirectorValues(app, values, getRunner(), enhancer, index,
              undefined, active?.writer, undefined, { segments: receipts, assetIds: {}, checkpoint: () => {} }, undefined,
              active ? nativeWriterOptions(active) : undefined)));
            // Never send FileValues back to the browser.
            for (const [key,value] of Object.entries(enhanced)) if (value && typeof value==="object" && "bytes" in value) delete enhanced[key];
            return send(res, 200, { values: enhanced, ...(receipts.length ? { writer: receipts.map(compactWriterReceipt) } : {}), ...(fallbackReason ? { fallbackReason } : {}) });
          } finally {
            if (active) await active.release().catch(() => undefined);
          }
        }
        if (req.method === "PUT" && !sub) {
          const raw = await (await toRequest(req, 24)).json() as { values?: unknown; savedAt?: unknown };
          return send(res, 200, directors.saveValues(id!, raw?.values, raw?.savedAt));
        }
        if (sub === "media" && arg) {
          if (req.method === "GET" || req.method === "HEAD") {
            const file = directors.mediaPath(id!, arg);
            if (!file) return send(res, 404, { error: "no such Director media" });
            return sendFile(req, res, file, "private, no-cache");
          }
          if (req.method === "POST") {
            const form = await (await toRequest(req, 512)).formData();
            const f = form.get("file");
            if (!f || typeof f === "string") throw new InputError("Upload a file");
            return send(res, 200, directors.putMedia(id!, arg, new Uint8Array(await f.arrayBuffer()), f.name, f.type));
          }
          if (req.method === "DELETE") return send(res, 200, directors.deleteMedia(id!, arg));
        }
        return send(res, 404, { error: "Unknown Director route" });
      }
      if(area==="agent"){
        localAccess(req);if(guard.hosted)return send(res,403,{error:"Agent provider settings are disabled on public hosted demos"});
        const body=async()=>await (await toRequest(req,22)).json();
        if(id==="runtime"){
          if(req.method==="GET"&&!sub)return send(res,200,native.catalogue());
          if(req.method==="GET"&&sub==="binaries")return send(res,200,{binaries:native.binaries()});
          if(req.method==="GET"&&sub==="library")return send(res,200,native.library(url.searchParams.get("refresh")==="1"));
          if(req.method==="GET"&&sub==="draft-settings")return send(res,200,native.draftSettings(url.searchParams.get("model")||""));
          if(req.method==="POST"&&sub==="scan"){const raw=await body() as any;if(typeof raw.directory!=="string")throw new InputError("Expected a local directory");return send(res,200,{files:native.scan(raw.directory)});}
          if(req.method==="POST"&&sub==="help"){const raw=await body() as any;if(typeof raw.executable!=="string")throw new InputError("Expected llama-server path");const help=await native.help(raw.executable);return send(res,200,{help,options:parseNativeHelp(help),speculativeTypes:speculativeTypes(help)});}
          if(req.method==="POST"&&sub==="inspect"){const raw=await body() as any;if(typeof raw.path!=="string")throw new InputError("Expected GGUF path");return send(res,200,native.inspect(raw.path));}
          if(req.method==="POST"&&sub==="profiles")return send(res,201,await native.save(await body()));
          if(req.method==="DELETE"&&sub==="profiles"&&arg){if(agent.providers.list().some(p=>p.runtimeProfile===arg))throw new InputError("Delete its managed provider connection first");native.remove(arg);return send(res,200,{removed:true});}
          if(req.method==="POST"&&sub==="unload"){const raw=await body().catch(()=>({})) as any,providerId=typeof raw?.provider==="string"?raw.provider:"";if(providerId&&!agent.providers.get(providerId).runtimeProfile)throw new InputError("Riverfield unloads only its integrated GGUF runtime; use the external engine's own unload control");await unloadNative();return send(res,200,native.status());}
          if(req.method==="POST"&&sub==="load"){const raw=await body() as any;const id=String(raw.profile||"");native.get(id);const controller=new AbortController();nativeLoads.add(controller);try{await inference.run("Load native agent",()=>prepareNative({runtimeProfile:id} as Provider,controller.signal),controller.signal);}finally{nativeLoads.delete(controller);}return send(res,200,native.status());}
        }
        if(id==="providers"){
          if(req.method==="GET"&&!sub)return send(res,200,{providers:agent.providers.list()});
          if(req.method==="POST"&&!sub){const raw=await body() as any;if(raw.runtimeProfile){const p=native.get(String(raw.runtimeProfile));Object.assign(raw,{location:"local",kind:"openai",baseURL:"http://127.0.0.1:1/v1",model:`riverfield-${p.id}`,contextTokens:native.provider(p.id).contextTokens});}return send(res,201,agent.providers.save(raw));}
          if(req.method==="GET"&&arg==="models"){const p=agent.providers.get(sub);return send(res,200,{models:p.runtimeProfile?[{id:`riverfield-${p.runtimeProfile}`,contextTokens:native.provider(p.runtimeProfile).contextTokens,outputTokens:null}]:await agent.providers.models(sub,url.searchParams.get("refresh")==="1")});}
          if(req.method==="GET"&&arg==="limits"){const p=agent.providers.get(sub);return send(res,200,p.runtimeProfile?{model:`riverfield-${p.runtimeProfile}`,contextTokens:native.provider(p.runtimeProfile).contextTokens,outputTokens:null,source:"managed GGUF profile"}:await agent.providers.limits(sub,url.searchParams.get("model")||p.model));}
          if(req.method==="DELETE"&&sub){agent.providers.remove(sub);return send(res,200,{removed:true});}
        }
        if(id==="discover"&&req.method==="GET")return send(res,200,{servers:await discoverModels()});
        if(id==="director-options"&&req.method==="GET"){const eight=planDirectorSegments({prompts:Array(8).fill("Timing only")});return send(res,200,{form:defaultDirectorForm(),durations:[...directorDurations(),{segments:8,label:`${eight.seconds.toFixed(2)} s (8 segments)`}]});}
        if(id==="tools"&&req.method==="GET"){const client=new StudioMcp(mcpURL);try{return send(res,200,{tools:[...(await client.tools()).filter(t=>!["project_state",askTool.name,"production_plan"].includes(t.name)),projectTool,askTool]});}finally{await client.close();}}
        if(id==="conversations"){
          if(!sub&&req.method==="GET")return send(res,200,{conversations:agent.list()});
          if(!sub&&req.method==="POST"){const raw=await body() as any;return send(res,201,agent.store.create(typeof raw.provider==="string"?raw.provider:"",typeof raw.model==="string"?raw.model:""));}
          if(sub&&!arg){if(req.method==="GET")return send(res,200,agent.get(sub));if(req.method==="PATCH"){
            const raw=await body() as any,lock=raw.project?.lock;
            if(lock?.app){const app=byId.get(lock.app);if(!app||app.section!==lock.section)throw new InputError("Project lock must name an app from the selected studio");for(const [key,value] of Object.entries(lock.values||{})){const input=app.inputs.find(i=>i.id===key);if(!input||isFileInput(input))throw new InputError(`Unknown/non-parameter locked input ${key}`);if(input.type==="select"&&!input.options?.some(o=>o.value===value))throw new InputError(`Locked ${key} is not a supported option`);}}
            else if(lock&&Object.keys(lock.values||{}).length)throw new InputError("Choose an app before locking its input values");
            const before=agent.store.get(sub),oldProvider=before.provider,oldModel=before.model,edited=agent.edit(sub,raw);
            const changed=(typeof raw.provider==="string"&&raw.provider!==oldProvider)||(typeof raw.model==="string"&&raw.model!==oldModel);
            const configs=agent.providers.list(),nextProvider=typeof raw.provider==="string"?raw.provider:oldProvider;
            const managedChange=!!(configs.find(p=>p.id===oldProvider)?.runtimeProfile||configs.find(p=>p.id===nextProvider)?.runtimeProfile);
            if(changed&&managedChange)await unloadNative("Unload previous agent model");
            return send(res,200,edited);
          }if(req.method==="DELETE"){await agent.remove(sub);return send(res,200,{removed:true});}}
          if(arg==="events"&&req.method==="GET"){
            const c=agent.get(sub);res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-store",connection:"keep-alive","x-accel-buffering":"no"});
            const event=(type:string,value:unknown)=>res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);event("state",c);
            const off=agent.subscribe(sub,event),timer=setInterval(()=>res.write(": heartbeat\n\n"),15000);res.on("close",()=>{off();clearInterval(timer);});return;
          }
          if(arg==="production"&&req.method==="GET")return send(res,200,agent.productionView(sub,studioApps()));
          if(arg==="export"&&req.method==="GET"){
            const c=agent.store.get(sub),format=url.searchParams.get("format")||"markdown";
            if(!["markdown","json"].includes(format))throw new InputError("Choose Markdown or JSON export");
            const provider=agent.providers.list().find(p=>p.id===c.provider),out=exportConversation(c,provider,s=>agent.providers.redactText(s),url.searchParams.get("details")!=="0");
            const text=format==="json"?JSON.stringify(out.json,null,2):out.markdown;
            res.writeHead(200,{"content-type":format==="json"?"application/json; charset=utf-8":"text/markdown; charset=utf-8","content-disposition":`attachment; filename="riverfield-${c.id}.${format==="json"?"json":"md"}"`,"cache-control":"no-store"});return res.end(text);
          }
          if(arg==="files"&&parts[5]&&(req.method==="GET"||req.method==="HEAD")){const c=agent.store.get(sub);return sendFile(req,res,agent.store.file(c,parts[5]),"private, no-cache");}
          if(req.method==="POST"){
            if(arg==="director"){
              const raw=await body() as any;
              if(raw.action==="start")return send(res,200,agent.startDirector(sub));
              if(raw.action==="choose")return send(res,200,agent.chooseDirector(sub,String(raw.key),String(raw.value||""),String(raw.target||"")));
              if(raw.action==="say")return send(res,200,await agent.sayDirector(sub,String(raw.text||""),raw.attachments||[]));
              if(raw.action==="prepare")return send(res,200,await agent.prepareDirector(sub));
              if(raw.action==="references")return send(res,202,await agent.referenceDirector(sub));
              if(raw.action==="save")return send(res,200,agent.saveDirector(sub,raw.form));
              if(raw.action==="write")return send(res,200,await agent.writeDirector(sub,String(raw.field)));
              if(raw.action==="run")return send(res,202,await agent.runDirector(sub,String(raw.kind),Number(raw.index||0),String(raw.instruction||"")));
              throw new InputError("Unknown Director action");
            }
            if(arg==="messages")return send(res,202,agent.message(sub,await body()));
            if(arg==="answers")return send(res,202,await agent.answer(sub,await body()));
            if(arg==="production"){
              const raw=await body() as any;
              if(typeof raw.pilot==="string")return send(res,202,agent.approvePilot(sub,raw.pilot,studioApps()));
              if(raw.approve===true)return send(res,202,agent.approveProduction(sub,studioApps()));
              if(raw.plan!==undefined)return send(res,200,agent.saveProduction(sub,raw.plan,studioApps()));
              throw new InputError("Expected a plan, approve=true or a produced pilot artifact");
            }
            if(arg==="continue")return send(res,202,agent.resume(sub));
            if(arg==="stop")return send(res,200,await agent.stop(sub));
            if(arg==="jobs")return send(res,200,await agent.refreshJobs(sub));
            if(arg==="approve"){const raw=await body() as any;if(typeof raw.tool!=="string"||typeof raw.allow!=="boolean")throw new InputError("Expected tool ID and approval boolean");return send(res,202,agent.approve(sub,raw.tool,raw.allow));}
            if(arg==="upload"){
              const f=(await (await toRequest(req,22)).formData()).get("file");if(!f||typeof f==="string")throw new InputError("Upload a file");const c=agent.store.get(sub);if(c.status==="running")throw new InputError("Wait for the current turn before uploading");return send(res,201,agent.store.upload(c,new Uint8Array(await f.arrayBuffer()),f.name,f.type));
            }
            if(arg==="reuse"){const c=agent.store.get(sub),raw=await body() as any,a=[...c.artifacts,...c.attachments].find(a=>a.id===raw.artifact);if(!a)throw new InputError("Unknown artifact");if(c.status==="running")throw new InputError("Wait for current turn");if(raw.audio===true){const result=await media.run({operation:"audio",path:a.path}),output=result.outputs?.[0],current=agent.store.get(sub);if(!output)throw new InputError("No soundtrack was extracted");if(current.status==="running")throw new InputError("Wait for current turn before attaching the extracted soundtrack");return send(res,201,agent.store.upload(current,new Uint8Array(readFileSync(output.path)),`${a.name.replace(/\.[^.]+$/,"")}-soundtrack.wav`,"audio/wav"));}if(!c.attachments.some(x=>x.id===a.id))c.attachments.push(a);agent.store.save(c);return send(res,200,a);}
          }
        }
        return send(res,404,{error:"Unknown Agent route"});
      }
      if(req.method==="GET" && area==="inference")return send(res,200,inference.snapshot());
      if(req.method==="GET" && area==="asset-audit" && parts.length===2){
        const snap=productions.snapshot("suite-404");
        const assets=auditAssetCatalogue(snap);
        const correctionBatch=buildAssetCorrectionBatch(snap);
        return send(res,200,{productionId:"suite-404",assets,correctionBatch,summary:{total:assets.length,trusted:assets.filter(a=>a.trusted).length,requiresReview:assets.filter(a=>!a.trusted).length,independentlyVerified:assets.filter(a=>a.semanticStatus==="visually-verified").length,notIndependentlyVerified:assets.filter(a=>a.semanticStatus==="not-independently-verified").length,correctionBatchEntries:correctionBatch.entries.length,ambiguous:correctionBatch.ambiguous.length},p6ReferenceWarning:P6_REFERENCE_WARNING,note:"Semantic audit; corrections are proposals, original media and historical reports are unchanged."});
      }
      if (req.method === "GET" && area === "asset-corrections" && id === "decisions") {
        localAccess(req);
        return send(res, 200, { decisions: readAssetCorrectionDecisions(outDir), applications: readAssetCorrectionApplications(outDir) });
      }
      if (req.method === "POST" && area === "asset-corrections" && id === "decisions") {
        localAccess(req);
        const body = await (await toRequest(req, 32)).json().catch(() => null) as Record<string, unknown> | null;
        if (!body || typeof body.batchId !== "string" || !["approved", "rejected"].includes(String(body.decision))) throw new InputError("batchId and decision approved|rejected are required");
        const snap = productions.snapshot("suite-404");
        const batch = buildAssetCorrectionBatch(snap);
        if (body.batchId !== batch.id) throw new InputError("unknown asset correction batch");
        const decision = recordAssetCorrectionDecision(outDir, batch, body.decision as "approved" | "rejected", "human-ui", typeof body.note === "string" ? body.note : "", typeof body.assetId === "string" ? body.assetId : undefined);
        return send(res, 201, { decision, note: "A decision is not an application; asset metadata is not rewritten automatically." });
      }
      if (req.method === "POST" && area === "asset-corrections" && id === "apply") {
        localAccess(req);
        const body = await (await toRequest(req, 32)).json().catch(() => null) as Record<string, unknown> | null;
        if (!body || body.confirm !== true || typeof body.batchId !== "string" || !Array.isArray(body.assetIds)) throw new InputError("confirm:true, batchId and assetIds are required");
        const snap = productions.snapshot("suite-404");
        const batch = buildAssetCorrectionBatch(snap);
        if (body.batchId !== batch.id) throw new InputError("unknown asset correction batch");
        const application = applyAssetCorrections(outDir, batch, body.assetIds.map(String), (assetId, patch) => {
          const asset = snapshotAsset(productions.snapshot("suite-404"), assetId);
          if (!asset) throw new InputError(`unknown asset ${assetId}`);
          productions.updateAsset("suite-404", assetId, patch, { kind: "human", id: "asset-correction-application" }, `asset:apply:${batch.id}:${assetId}`);
        }, "human-ui", typeof body.note === "string" ? body.note : "");
        return send(res, 201, { application, note: "Only individually approved entries were applied; historical events and media hashes remain." });
      }
      if(req.method==="GET" && area==="observer-profiles" && parts.length===2)return send(res,200,{ profiles: OBSERVER_PROFILES, defaultProfile: "custom", note: "Profiles only supply defaults; explicit options and custom model selection remain available. Senior Review reuses an existing observation." });
      if(req.method==="GET" && area==="observer-models" && parts.length===2)return send(res,200,{
        models: discoverObserverModels(), defaultModelId: DEFAULT_OBSERVER_MODEL_ID,
        source: "local ComfyUI text_encoders safetensors headers; no weights downloaded",
        generatedAt: new Date().toISOString(),
      });
      if(area==="media"){
        localAccess(req);if(guard.hosted)throw new InputError("Local media tools are disabled on hosted demos");
        if(req.method==="POST"&&!id)return send(res,200,await media.run(await (await toRequest(req,1)).json()));
        if((req.method==="GET"||req.method==="HEAD")&&sub==="files"&&arg)return sendFile(req,res,media.file(id,arg));
      }
      if (req.method === "GET" && area === "prompt-writer") {
        // The built-in writer's own instructions, per mode, for a client that writes the prompts
        // itself (pi-H3 runs with the inline enhancer off). Same text the GUI writer uses.
        const writer = byId.get("prompt-enhancer");
        if (!writer) return send(res, 404, { error: "the prompt-enhancer app is not installed" });
        const requested = url.searchParams.get("mode");
        if (!requested) return send(res, 200, { modes: writerModes(writer) });
        const found = writerSystemPrompt(writer, requested);
        if (!found) return send(res, 400, { error: `unknown prompt mode ${requested}`, modes: writerModes(writer) });
        const total = found.system.length;
        const sha256 = createHash("sha256").update(found.system).digest("hex");
        const offsetRaw = url.searchParams.get("offset");
        const limitRaw = url.searchParams.get("limit");
        if (offsetRaw === null && limitRaw === null) return send(res, 200, { ...found, total, sha256, maxChunk: MAX_WRITER_CHUNK });
        // Bounded, exact chunks: an intermediate bridge can truncate a large tool result, but a
        // 1.5k slice plus its cursor survives intact. Reassembly is byte-for-byte.
        const chunk = writerChunk(found.mode, found.system,
          Math.floor(Number(offsetRaw ?? 0)) || 0, Math.floor(Number(limitRaw ?? DEFAULT_WRITER_CHUNK)) || DEFAULT_WRITER_CHUNK);
        const verifyLength = url.searchParams.get("assembled_length");
        const verifySha = url.searchParams.get("assembled_sha256");
        const verification = verifyLength !== null || verifySha !== null
          ? verifyWriterAssembly(found.system, { ...(verifyLength !== null ? { length: Number(verifyLength) } : {}), ...(verifySha ? { sha256: verifySha } : {}) })
          : undefined;
        res.setHeader("cache-control", "no-store");
        return send(res, 200, { ...chunk, maxChunk: MAX_WRITER_CHUNK, ...(verification ? { verification } : {}) });
      }
      if (area === "south-park") {
        // The imported South Park show assets (character models, location models), a personal
        // reference library. Kept in out/, never shipped.
        lanAccess(req);
        const base = join(outDir, "media", "south-park");
        if (req.method === "GET" && !id) {
          const file = join(base, "index.json");
          if (!existsSync(file)) return send(res, 404, { error: "the South Park asset library is not imported yet: run scripts/import-southpark-assets.py" });
          return sendFile(req, res, file, "private, no-cache");
        }
        if ((req.method === "GET" || req.method === "HEAD") && id === "media" && sub && arg) {
          if (!["character-models", "location-models"].includes(sub) || !/^[A-Za-z0-9_.-]+\.(png|jpg|jpeg|gif|webp)$/i.test(arg))
            return send(res, 400, { error: "invalid media path" });
          const file = join(base, sub, arg);
          if (!existsSync(file)) return send(res, 404, { error: "not found" });
          return sendFile(req, res, file, "private, max-age=86400");
        }
        return send(res, 404, { error: "not found" });
      }
      if (area === "known-characters") {
        // The imported MiniMax-H3 character corpus: one JSON index plus the clips and posters
        // under out/known-characters/media. Never shipped with the repo; readable on the LAN.
        lanAccess(req);
        const base = join(outDir, "known-characters");
        if (req.method === "GET" && !id) {
          const file = join(base, "index.json");
          if (!existsSync(file)) return send(res, 404, { error: "the character library is not imported yet: run scripts/import-known-characters.py" });
          return sendFile(req, res, file, "private, no-cache");
        }
        if ((req.method === "GET" || req.method === "HEAD") && id === "media" && sub && arg) {
          if (!["good", "onthefence", "bad"].includes(sub) || !/^[A-Za-z0-9_.-]+\.(mp4|jpg)$/.test(arg))
            return send(res, 400, { error: "invalid media path" });
          const file = join(base, "media", sub, arg);
          if (!existsSync(file)) return send(res, 404, { error: "not found" });
          return sendFile(req, res, file, "private, max-age=86400");
        }
        return send(res, 404, { error: "not found" });
      }
      if (area === "voices") {
        // The imported LibriVox character voices: one JSON index plus the clips under
        // out/voices/media. A personal casting library; readable on the LAN like the others.
        lanAccess(req);
        const base = join(outDir, "voices");
        if (req.method === "GET" && !id) {
          const file = join(base, "index.json");
          if (!existsSync(file)) return send(res, 404, { error: "the voice library is not imported yet: run scripts/import-librivox-voices.py --download" });
          return sendFile(req, res, file, "private, no-cache");
        }
        if ((req.method === "GET" || req.method === "HEAD") && id === "audio" && sub) {
          if (!/^[A-Za-z0-9_-]+\.wav$/.test(sub)) return send(res, 400, { error: "invalid audio path" });
          const file = join(base, "media", sub);
          if (!existsSync(file)) return send(res, 404, { error: "not found" });
          return sendFile(req, res, file, "private, max-age=86400");
        }
        return send(res, 404, { error: "not found" });
      }
      if (area === "plans") {
        localAccess(req);
        if (guard.hosted) return send(res, 403, { error: "Durable Director plans are local-only" });
        if (req.method === "POST" && !id) {
          const body = await (await toRequest(req, 16)).json().catch(() => null);
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("Expected a plan object");
          const plan = plans.save(body as DirectorPlanInput);
          return send(res, 201, planSummary(plan));
        }
        if (id && req.method === "GET" && !sub) {
          const plan = plans.get(id);
          return plan ? send(res, 200, plan) : send(res, 404, { error: "unknown or expired plan" });
        }
        if (id && (req.method === "GET" || req.method === "POST") && sub === "preflight") {
          const plan = plans.get(id);
          if (!plan) return send(res, 404, { error: "unknown or expired plan" });
          const app = byId.get(plan.app);
          if (!app) return send(res, 400, { error: `plan app ${plan.app} is not installed` });
          const values = valuesFromPlan(plan, {});
          let report: LockedBlockReport | undefined;
          let composedValues: Record<string, unknown> = values;
          if (plan.productionId) {
            const context = lockedContext(plan.productionId);
            if (context) {
              const composed = applyLockedBlocks({ app, values, snapshot: context.snapshot, allowStale: true, allowStyleConflict: true });
              report = composed.report;
              composedValues = composed.values;
            }
          }
          const includePrompts = url.searchParams.get("include_prompts") === "1";
          const spec = (() => { try { return JSON.parse(String(composedValues.segment_windows ?? values.segment_windows)); } catch { return undefined; } })();
          const windows = Array.isArray(spec?.windows) ? spec.windows : [];
          const prompts = windows.map((window: { prompt?: unknown }) => String(window?.prompt ?? ""));
          const promptValidation = validatePromptPlan(prompts, windows as Array<{ start?: number; end?: number; prompt?: string }>);
          const blocked = [
            ...(!promptValidation.performed ? [`Prompt validation was not performed: ${promptValidation.reason ?? "no written prompts"}.`] : []),
            ...(promptValidation.status === "failed" ? promptValidation.issues.filter((issue) => issue.code !== "pacing").map((issue) => issue.message) : []),
            ...(report?.style?.status === "conflict" ? report.style.conflicts.map((conflict) => conflict.message) : []),
            ...(report?.missing ?? []).map((item) => `No locked block for ${item.label}; analyse it or declare a typed novel identity before rendering.`),
            ...(report?.warnings ?? []).filter((warning) => /has no canonical block/.test(warning)),
            ...(report?.issues ?? []),
          ];
          return send(res, 200, {
            plan: planSummary(plan), mode: plan.mode, app: plan.app,
            composed: Boolean(report?.applied), promptValidation,
            style: report?.style ?? null,
            missing: report?.missing ?? [], unapproved: report?.unapproved ?? [],
            warnings: [...new Set([...(report?.warnings ?? []), ...((report?.style?.warnings) ?? [])])],
            segments: (report?.segments ?? windows.map((_: unknown, index: number) => ({ index, used: [], identities: {}, pacing: null, issues: [], warnings: [] })))
              .map((segment: Record<string, any>) => ({ index: segment.index, promptSha256: segment.promptSha256, promptChars: segment.promptChars,
                used: segment.used, identities: segment.identities, pacing: segment.pacing, style: segment.style, novel: segment.novel,
                issues: segment.issues, warnings: segment.warnings, ...(includePrompts ? { prompt: prompts[segment.index] } : {}) })),
            ready: Boolean(report?.applied) && promptValidation.performed && promptValidation.status !== "failed" && blocked.length === 0,
            blocking: [...new Set(blocked)],
            checksNotPerformed: [
              "This preflight composes and audits text only; it does not render or inspect pixels.",
              ...(!report?.applied ? ["No locked identity registry was composed for this plan."] : []),
            ],
          });
        }
        if (id && req.method === "PUT" && !sub) {
          const body = await (await toRequest(req, 16)).json().catch(() => null);
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("Expected a plan object");
          const plan = plans.save(body as DirectorPlanInput, id);
          return send(res, 200, planSummary(plan));
        }
        if (id && req.method === "DELETE" && !sub) return send(res, plans.remove(id) ? 200 : 404, { removed: id });
        return send(res, 404, { error: "not found" });
      }
      if (req.method === "GET" && area === "apps" && parts.length === 2) {
        // Newly added app folders are discoverable by every MCP client without an agent schema rewrite.
        for(const a of loadRegistry(root).apps)if(!byId.has(a.id)){apps.push(a);byId.set(a.id,a);}
        const order = { image: 0, video: 1, audio: 2, utility: 3 } as Record<string, number>;
        const sorted = [...apps].filter((app) => !app.hidden).sort((a, b) => order[a.section] - order[b.section]
          || Number(b.status === "ready") - Number(a.status === "ready") || a.name.localeCompare(b.name));
        const examples = loadExamples();
        return send(res, 200, { apps: sorted.map((a) => ({ ...publicApp(a), example: examples[a.id] ?? null })), drafts: draftsAllowed,
          hosted: guard.hosted });
      }
      if (req.method === "GET" && area === "apps" && sub === "workflow") {
        // the app's ComfyUI workflow (API format) as a file: drag it onto ComfyUI's canvas to open the app as nodes
        const app = byId.get(id);
        if (!app?.workflowPath) return send(res, 404, { error: "no workflow" });
        const body = readFileSync(app.workflowPath);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.byteLength, "cache-control": "no-cache",
          "content-disposition": `attachment; filename="riverfield-${app.id}.json"` });
        return res.end(body);
      }
      if (area === "director-batch-plans") {
        localAccess(req);
        if (guard.hosted) return send(res, 403, { error: "Director batch planning is local-only" });
        if (!id && req.method === "POST") {
          const raw = directorBatchInput.safeParse(await (await toRequest(req, 2)).json());
          if (!raw.success) throw new InputError(raw.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "));
          const app = byId.get("h3-studio-director-flash");
          const pi = byId.get("h3-dwd-director");
          if (!app || !pi) throw new InputError("The H3 Director presets are unavailable.");
          const snapshot = productions.snapshot(raw.data.productionId);
          const scope = checkedProductionScope(snapshot, raw.data);
          const checked = new Set<string>();
          for (const segment of raw.data.segments) for (const kind of ["image", "audio"] as const) {
            const ids = kind === "image" ? [...segment.imageAssetIds, segment.firstFrameAssetId, segment.lastFrameAssetId] : segment.audioAssetIds;
            for (const assetId of ids) {
              if (!assetId) continue;
              const asset = Object.hasOwn(snapshot.assets, assetId) ? snapshot.assets[assetId] : undefined;
              if (asset?.kind !== kind) throw new InputError(`Unknown registered ${kind} asset ${assetId} in this production.`);
              if (checked.has(assetId)) continue;
              const path = resolveMediaPath(asset.path, productionMediaRoots(outDir));
              if (!asset.hash || writerHash(readFileSync(path)) !== asset.hash)
                throw new InputError(`The registered reference ${assetId} changed or lacks a verified hash.`);
              checked.add(assetId);
            }
          }
          assertTrustedReferences(snapshot, [...checked]);
          const plan = planDirectorBatches({ ...raw.data, episodeId: scope.episodeId }, {
            endpoint: H3_ENDPOINT_CAPACITY,
            image: app.inputs.filter(field => /^image[1-9]$/.test(field.id)).length,
            audio: Math.min(...[app, pi].map(director => director.inputs.filter(field => /^audio[1-3]$/.test(field.id)).length)),
          });
          const planId = workspaceProduction.saveBatchPlan(plan);
          return send(res, 200, { planId, frames: plan.frames, seconds: plan.seconds, fps: plan.fps, episodeFrames: plan.episodeFrames,
            batches: plan.batches.map(batch => ({ index: batch.index, frames: batch.frames, sourceStart: batch.sourceStart, app: batch.app,
              mode: batch.values.flex_mode, refs: Object.values(batch.asset_ids).length,
              request_id: `director-batch:${planId}:${batch.index}` })) });
        }
        if (id && req.method === "GET") {
          const batch = workspaceProduction.batchPlan(id)?.batches.find(batch => batch.index === Number(sub));
          if (!batch) return send(res, 404, { error: "Unknown Director batch" });
          return send(res, 200, batch);
        }
      }
      if (req.method === "POST" && area === "apps" && sub === "prepare-prompts") {
        localAccess(req);
        if (guard.hosted) return send(res, 403, { error: "Workspace prompt preparation is local-only" });
        const app = byId.get(id);
        if (!app) return send(res, 404, { error: "unknown app" });
        if (!app.inputs.some(input => input.id === "prompt_enhancer")) return send(res, 200, { applied: false });
        const reqBody = await toRequest(req, 64);
        const form = await reqBody.formData();
        const { values, preset, requestKey } = await readValues(app, reqBody, form);
        const resolved = resolveValues(app, values, { draftPrompt: true });
        if (resolved.prompt_enhancer !== true) return send(res, 200, { applied: false });
        if (resolved.advanced_timeline_json) throw new InputError("Use the Director planner's segment_windows to prepare prompts.");
        let option: unknown;
        try { option = JSON.parse(String(form.get("workspace_writer") || "null")); }
        catch { throw new InputError("A valid local Workspace writer is required."); }
        const externalWriter = option ? validateWorkspaceWriter(option) : undefined;
        const enhancer = byId.get(app.id.startsWith("ltx-") ? "ltx-prompt-generator" : "prompt-enhancer");
        if (!enhancer) throw new InputError("Riverfield's prompt enhancer manifest is missing.");
        const controller = new AbortController();
        const stop = () => controller.abort();
        res.once("close", stop);
        let session: NativeWriterSession | null = null;
        const sessionState: { release: (() => Promise<void>) | null } = { release: null };
        const ensureSession = async (): Promise<{ writer: WorkspaceWriter; release: () => Promise<void>;
          run: <T>(work: () => Promise<T>) => Promise<T>; cacheKey: string }> => {
          if (!localPromptFamilyEnabled(enhancer.id))
            throw new InputError(`The native ${enhancer.id} writer family is not enabled; select the active BlackRiver local model or enable its Halogen validation flag.`);
          if (!session) {
            const mode = "ref2va";
            session = await beginNativeWriter({ signal: controller.signal, appId: app.id, mode, system: resolveNativeWriter(enhancer, mode).system });
          }
          const active = session;
          if ("fallbackReason" in active)
            throw new InputError(`Select the active BlackRiver local model before running the native prompt enhancer. ${active.fallbackReason}`);
          sessionState.release = active.release;
          return active;
        };
        const localConfig = !externalWriter && halogen.configured() ? halogen.config() : null;
        const writerKey = externalWriter ? writerHash(JSON.stringify(externalWriter))
          : localConfig ? writerHash(JSON.stringify({ backend: "halogen", model: localConfig.modelId, endpoint: `${localConfig.apiBase}/v1`, checkpoint: localConfig.checkpointRel }))
          : undefined;
        try {
          const assetIds = workspaceAssetIds(form);
          if (Object.keys(assetIds).length) {
            const snapshot = productions.snapshot(String(resolved.production_id || ""));
            for (const [slot, assetId] of Object.entries(assetIds)) {
              const file = resolved[slot] as import("./runner.ts").FileValue | undefined;
              const asset = Object.hasOwn(snapshot.assets, assetId) ? snapshot.assets[assetId] : undefined;
              if (!asset?.hash || !file?.bytes || writerHash(file.bytes) !== asset.hash)
                throw new InputError(`The bytes of ${slot} do not match the registered reference ${assetId}.`);
            }
          }
          const preparationScope = { app: app.id, model: externalWriter?.model ?? localConfig?.modelId ?? "", requestKey, owner: me,
            fingerprint: workspaceFingerprint(app.id, values, preset, assetIds), writerKey,
            ...(app.id.startsWith("ltx-") ? {} : { draftContract: "h3-plain" as const }) };
          const record = await inference.run("Prepare native prompts", () => workspaceProduction.prepareApp(preparationScope,
            async (segments, checkpoint) => {
            const sessionWriter = externalWriter ? null : await ensureSession();
            const writer = externalWriter ?? sessionWriter!.writer;
            preparationScope.model = writer.model;
            const enhanced = await runWriterSession(sessionWriter, async () => {
              await ensureLockedBlocksForRun(app, resolved);
              return enhanceDirectorValues(app, resolved, undefined, enhancer, undefined, undefined, writer, controller.signal,
                { segments, assetIds, checkpoint }, lockedContext(String(resolved.production_id ?? ""))?.blocks,
                sessionWriter ? nativeWriterOptions(sessionWriter) : undefined);
            });
            if (!segments.length) throw new InputError("Enhancement was enabled but no segment was prepared.");
            const patch = Object.fromEntries(["segment_windows", "segment_prompts", "prompt", "global_prompt"]
              .filter(key => typeof enhanced[key] === "string" && enhanced[key] !== resolved[key]).map(key => [key, enhanced[key]]));
            const prepared = composePreparedPrompts(app, resolved, patch as Record<string, unknown>, segments);
            return { values: { ...prepared.patch, prompt_enhancer: false }, segments };
          }));
          return send(res, 200, { applied: true, model: record.model, preparationId: record.preparationId,
            prompts: record.segments.map(segment => ({ segment: segment.segment, finalPromptSha256: segment.finalPromptSha256 })),
            ...(record.segments.some(segment => segment.backend === "halogen") ? { writer: record.segments.map(compactWriterReceipt) } : {}),
            ...(!requestKey ? { values: record.values } : {}) });
        } finally {
          if (sessionState.release) await sessionState.release().catch(() => undefined);
          res.off("close", stop);
        }
      }
      if (req.method === "POST" && area === "apps" && sub === "run") {
        let app = byId.get(id);
        if (!app) return send(res, 404, { error: "unknown app" });
        if (!app.workflowPath && !isRiverFlashApp(app)) throw new InputError(`${app.id} has no workflow yet`);
        if (!runnable(app)) throw new InputError(`${app.id} is a draft; start the server with RIVERFIELD_DRAFTS=1 to run it anyway`);
        const refused = guard.refuse(activeRuns());
        if (refused) return send(res, 429, { error: refused });
        admitting++;
        let view;
        try {
          const request = await toRequest(req);
          const form = await request.formData();
          const internalTrusted = isTrustedInternal(req);
          const mcpCall = isTrustedMcp(req);
          if (!internalTrusted && INTERNAL_TRANSPORT_FIELDS.some((field) => form.has(field)))
            throw new InputError("Internal execution fields are not accepted from an untrusted client.");
          const durationPolicyRaw = internalTrusted ? form.get("__riverfield_audio_duration_policy") : null;
          if (durationPolicyRaw !== null && durationPolicyRaw !== "max" && durationPolicyRaw !== "strict")
            throw new InputError("duration_policy must be 'max' or 'strict'.");
          const durationPolicy = durationPolicyRaw === "max" || durationPolicyRaw === "strict" ? durationPolicyRaw as DurationPolicy : undefined;
          let creativeBriefPayload: Record<string, unknown> | undefined;
          if (internalTrusted) {
            const rawPayload = form.get("__riverfield_creative_brief");
            if (typeof rawPayload === "string" && rawPayload) {
              try {
                const parsed = JSON.parse(rawPayload) as unknown;
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
                  throw new Error("expected object");
                creativeBriefPayload = parsed as Record<string, unknown>;
              } catch { throw new InputError("Invalid internal creative brief payload."); }
            }
          }
          let referenceManifest: Array<Record<string, unknown>> = [];
          if (internalTrusted) {
            const rawManifest = form.get("__riverfield_reference_manifest");
            if (typeof rawManifest === "string" && rawManifest) {
              try {
                const parsed = JSON.parse(rawManifest) as unknown;
                if (!Array.isArray(parsed)) throw new Error("expected array");
                referenceManifest = parsed.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object" && !Array.isArray(row)));
              } catch { throw new InputError("Invalid internal reference manifest."); }
            }
          }
          const requestValues = await readValues(app, request, form);
          // H3 Director is a multi-window studio runner. For MCP it is a transparent single-clip
          // alias to the matching single-window H3 workflow so the mandatory compiler runs once.
          if (mcpCall && app.id === DWD_DIRECTOR_APP) {
            const hasImages = Object.keys(requestValues.values).some((key) => /^image\d+$/.test(key) && requestValues.values[key] !== undefined);
            const target = byId.get(hasImages ? "h3-dwd-ultraframe" : "h3-dwd-t2v");
            if (!target) throw new InputError("The single-window H3 target workflow is not installed.");
            const mapped: Values = { ...requestValues.values };
            const brief = mapped.global_prompt ?? mapped.prompt ?? "";
            delete mapped.global_prompt;
            mapped.prompt = brief;
            requestValues.values = mapped;
            app = target;
          }
          // Multipart text fields can normalize line endings. The execution contract accepts an
          // optional base64 transport for the prompt so the exact external bytes reach the graph.
          const executionOnly = internalTrusted && form.get("__riverfield_execution_only") === "1";
          const exactPrompt = internalTrusted ? form.get("__riverfield_prompt_b64") : null;
          if (typeof exactPrompt === "string" && exactPrompt) {
            const promptInput = app.inputs.find((input) => ["prompt", "global_prompt", "window_prompt"].includes(input.id));
            if (!promptInput) throw new InputError("This workflow has no prompt input for exact prompt transport.");
            requestValues.values[promptInput.id] = Buffer.from(exactPrompt, "base64").toString("utf8");
          }
          // Legacy MCP (execution-only) H3 calls mandatorily run the SuperPrompt compiler when
          // they carry no explicit SuperPrompt toggle. A normal browser/app run (manual GUI)
          // submits its typed prompt byte-for-byte without compilation. The native RiverFlash H3
          // apps expose a functional toggle: an explicit true compiles ONE brief into the full
          // ordered production; an explicit false is a direct single clip.
          const superpromptToggle = h3SuperpromptToggleAvailable(app);
          const superpromptSupplied = superpromptToggle && form.has("superprompt");
          const mcpCompileRequired = mcpCall && isH3CompilerApp(app) && !superpromptSupplied;
          // The DWD Director is a per-window runner, not one graph: its timeline renders through
          // h3-dwd-ultraframe (or h3-dwd-t2v) and assembles, tracked by one history entry.
          if (app.id === DWD_DIRECTOR_APP) {
            if (mcpCompileRequired)
              throw new InputError("H3_DIRECTOR_MCP_COMPILER_REQUIRED: h3-dwd-director is a multi-window batch runner; call h3-dwd-t2v, h3-dwd-ultraframe, h3-dwd-i2v or h3-dwd-flf2v with a creative brief so the mandatory SuperPrompt compiler can compile the requested clip.",
                [{ code: "MANDATORY_COMPILER_BYPASS", field: "workflow_id", message: "Use a single-window H3 workflow through MCP" }]);
            const prior = requestValues.requestKey ? history.findRequest(requestValues.requestKey, me) : undefined;
            // A failed/canceled/lost batch is recovered by startDwdBatch: it reopens the parent,
            // reuses verified child windows and submits only the missing/failed ones. Returning
            // the old view here replayed the historical failure without ever reaching the GPU.
            if (replayableRequest(prior)) return send(res, 202, history.view(prior));
            let directed = requestValues.values;
            const scopedPlan = form.get("plan_id");
            if (typeof scopedPlan === "string" && scopedPlan) {
              localAccess(req);
              const plan = plans.get(scopedPlan);
              if (!plan) throw new InputError("Unknown or expired plan. Call plan_segments again.");
              if (plan.app !== app.id) throw new InputError(`Plan ${plan.id} belongs to ${plan.app}, not ${app.id}.`);
              const validation = validatePromptPlan(plan.windows.map((window) => window.prompt), plan.windows);
              if (!validation.performed || validation.status === "failed")
                throw new InputError(`PLAN_NOT_VALIDATED: ${validation.reason ?? "the plan's prompts failed validation"}`);
              directed = valuesFromPlan(plan, directed);
            }
            const pure = form.get("pure_t2v") === "1" || form.get("pure_t2v") === "true" || directed.pure_t2v === true || directed.pure_t2v === "true";
            if (pure) {
              const spec = JSON.parse(String(directed.segment_windows ?? "{}"));
              directed = { ...directed, pure_t2v: true, flex_mode: "fl2va",
                segment_windows: JSON.stringify({ ...spec, windows: (spec.windows ?? []).map((window: DwdWindow) => ({ ...window, images: [], audios: [] })) }) };
            }
            // A prepared Workspace render owns its final prompts: enforce the same receipt the
            // single-graph route enforces and link the batch to its audit record.
            let preparedAudit: { preparationId: string; prompts: ReturnType<typeof workspacePromptHashes> } | undefined;
            const preparationId = form.get("workspace_preparation_id");
            if (typeof preparationId === "string" && preparationId) {
              localAccess(req);
              const record = workspaceProduction.appPreparation(preparationId, me);
              if (!record || record.app !== app.id || record.requestKey !== requestValues.requestKey || record.expiresAt < Date.now() ||
                  record.fingerprint !== workspaceFingerprint(app.id, directed, requestValues.preset, workspaceAssetIds(form)))
                throw new InputError("The prepared prompt belongs to different render inputs or has expired.");
              directed = { ...directed, ...record.values };
              preparedAudit = { preparationId, prompts: workspacePromptHashes(directed, record.segments) };
            } else {
              const productionPreparationId = form.get("workspace_production_preparation");
              if (typeof productionPreparationId === "string" && productionPreparationId) {
                localAccess(req);
                const record = workspaceProduction.productionPreparation(productionPreparationId);
                const enhancerOff = directed.prompt_enhancer === false || directed.prompt_enhancer === "false";
                if (!record || record.productionId !== directed.production_id || record.prepared.sceneId !== directed.production_scene_id ||
                    !enhancerOff || !requestValues.requestKey?.startsWith(`run:${record.runId}:${record.prepared.sceneId}:render:`))
                  throw new InputError("The prepared prompt does not belong to this production render.");
                if (record.segments) {
                  verifyWorkspaceReferences(directed, record.segments);
                  preparedAudit = { preparationId: productionPreparationId, prompts: workspacePromptHashes(directed, record.segments) };
                }
              }
            }
            const workspaceManaged = form.get("workspace_managed") === "1";
            const batchHandle = form.get("workspace_batch");
            if (!preparedAudit && workspaceManaged && (batchHandle || directed.prompt_enhancer === true || directed.prompt_enhancer === "true"))
              throw new InputError("This managed render requires native prompt preparation before GPU dispatch.");
            const jsonField = (name: string) => {
              const raw = form.get(name);
              if (typeof raw !== "string" || !raw.trim()) return undefined;
              try { return JSON.parse(raw) as unknown; } catch { return undefined; }
            };
            const referenceManifest = jsonField("reference_manifest");
            const identityManifest = jsonField("identity_manifest");
            const nativePromptContract = jsonField("native_prompt_contract");
            const lockedReport = jsonField("locked_report");
            const sceneId = typeof directed.production_scene_id === "string" ? directed.production_scene_id : "";
            const productionId = typeof directed.production_id === "string" ? directed.production_id : "";
            const lineage = sceneId ? { relation: "studio-scene", ...(productionId ? { production: productionId } : {}), scene: sceneId } : undefined;
            const renderMeta = {
              ...(referenceManifest ? { referenceManifest } : {}),
              ...(identityManifest ? { identityManifest } : {}),
              ...(nativePromptContract ? { nativePromptContract } : {}),
              ...(lockedReport ? { lockedBlocks: lockedReport } : {}),
              ...(preparedAudit ? { workspacePreparation: preparedAudit } : {}),
            };
            const view = startDwdBatch(app, directed, requestValues.requestKey, me,
              Object.keys(renderMeta).length || lineage ? { ...(Object.keys(renderMeta).length ? { render: renderMeta } : {}), ...(lineage ? { lineage } : {}) } : undefined);
            if (preparedAudit) workspaceProduction.linkRender(view.id, preparedAudit.preparationId, preparedAudit.prompts);
            return send(res, 202, view);
          }
          let { values } = requestValues;
          const { preset } = requestValues;
          let { requestKey } = requestValues;
          const planId = form.get("plan_id");
          let planAudit: { id: string; hash: string; revision: number } | undefined;
          if (planId !== null) {
            localAccess(req);
            if (typeof planId !== "string" || !planId) throw new InputError("Invalid plan_id.");
            if (form.get("workspace_batch") || form.get("workspace_preparation_id"))
              throw new InputError("A plan owns the timeline and prompts; do not combine it with a saved batch or preparation.");
            const plan = plans.get(planId);
            if (!plan) throw new InputError("Unknown or expired plan. Call plan_segments again.");
            if (plan.app !== app.id) throw new InputError(`Plan ${plan.id} belongs to ${plan.app}, not ${app.id}.`);
            const validation = validatePromptPlan(plan.windows.map((window) => window.prompt), plan.windows);
            if (!validation.performed || validation.status === "failed")
              throw new InputError(`PLAN_NOT_VALIDATED: ${validation.reason ?? (validation.issues.filter((issue) => issue.code !== "pacing").map((issue) => issue.message).join(" ") || "the plan's prompts failed validation")}`);
            try { values = valuesFromPlan(plan, values); }
            catch (error) { throw new InputError((error as Error).message); }
            planAudit = { id: plan.id, hash: plan.hash, revision: plan.revision };
          }
          const scopedAsset = form.get("production_asset");
          let productionAsset: ProductionAssetScope | undefined;
          let production: RenderProductionScope | undefined;
          if (scopedAsset !== null) {
            localAccess(req);
            if (guard.hosted || typeof scopedAsset !== "string") throw new InputError("Production asset generation requires a local production scope.");
            let raw: unknown;
            try { raw = JSON.parse(scopedAsset); } catch { throw new InputError("Invalid production_asset object."); }
            const parsed = productionAssetInput.safeParse(raw);
            if (!parsed.success) throw new InputError(`Invalid production_asset scope: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "production_asset"}: ${issue.message}`).join("; ")}`);
            const asset = parsed.data;
            if (values.production_id && values.production_id !== asset.productionId)
              throw new InputError("Production scope must agree with values.production_id.");
            if (asset.category === "scene-frames" && !values.image)
              throw new InputError("Supply the image input (Picture 1) as the scene composition or identity reference.");
            productionAsset = asset;
            production = {
              productionId: asset.productionId,
              ...(asset.episodeId ? { episodeId: asset.episodeId } : {}),
              ...(asset.sceneId ? { sceneId: asset.sceneId } : {}),
              asset,
            };
            values = productionImageValues(app.id, values, asset, { preserveValues: executionOnly });
          }
          const pureT2V = form.get("pure_t2v") === "1" || form.get("pure_t2v") === "true" || isPureT2V(values as Record<string, unknown>);
          if (pureT2V) values = enforcePureT2V(app, values as Record<string, unknown>) as Values;
          const workspaceManaged = form.get("workspace_managed") === "1";
          const preparationId = form.get("workspace_preparation_id");
          const productionPreparationId = form.get("workspace_production_preparation");
          const batchHandle = form.get("workspace_batch");
          if (workspaceManaged || preparationId || productionPreparationId || batchHandle) {
            localAccess(req);
            if (guard.hosted) return send(res, 403, { error: "Workspace render preparation is local-only" });
          }
          const prior = requestKey ? history.findRequest(requestKey, me) : undefined;
          if (prior) {
            if (prior.app !== app.id || production && (
                prior.production?.productionId !== production.productionId ||
                JSON.stringify(prior.production.asset) !== JSON.stringify(production.asset)))
              throw new InputError("Idempotency key belongs to another app or production asset.");
            if (replayableRequest(prior)) return send(res, 202, history.view(prior));
            // A failed/canceled/lost attempt stays inspectable and gets a fresh attempt key.
            requestKey = history.retryKey(requestKey!, me);
          }
          let batchAudit: { planId: string; index: number } | undefined;
          if (typeof batchHandle === "string") {
            const [planId, segment] = batchHandle.split(":");
            const index = Number(segment);
            const plan = workspaceProduction.batchPlan(planId);
            const planned = plan?.batches.find(batch => batch.index === index);
            if (!planned || planned.app !== app.id || values.production_id !== planned.values.production_id ||
                values.flex_mode !== planned.values.flex_mode || values.segment_windows !== JSON.stringify(planned.values.segment_windows) ||
                JSON.stringify(workspaceAssetIds(form)) !== JSON.stringify(planned.asset_ids))
              throw new InputError("Render inputs do not match the saved Director batch.");
            batchAudit = { planId, index };
            production = { productionId: planned.values.production_id, episodeId: plan?.episodeId, sceneId: plan?.sceneId };
          }
          let preparedAudit: { preparationId: string; prompts: ReturnType<typeof workspacePromptHashes> } | undefined;
          const enhancement = values.prompt_enhancer ?? app.inputs.find(input => input.id === "prompt_enhancer")?.default;
          let resolved = resolveValues(app, values, { draftPrompt: Boolean(preparationId) || enhancement === true || enhancement === "true" });
          if (typeof preparationId === "string") {
            const record = workspaceProduction.appPreparation(preparationId, me);
            if (!record || record.app !== app.id || record.requestKey !== requestKey || record.expiresAt < Date.now() ||
                record.fingerprint !== workspaceFingerprint(app.id, values, preset, workspaceAssetIds(form)))
              throw new InputError("The prepared prompt belongs to different render inputs or has expired.");
            resolved = resolveValues(app, { ...resolved, ...record.values });
            preparedAudit = { preparationId, prompts: workspacePromptHashes(resolved, record.segments) };
          } else if (typeof productionPreparationId === "string") {
            const record = workspaceProduction.productionPreparation(productionPreparationId);
            if (!record || record.productionId !== resolved.production_id || record.prepared.sceneId !== resolved.production_scene_id ||
                resolved.prompt_enhancer !== false || !requestKey?.startsWith(`run:${record.runId}:${record.prepared.sceneId}:render:`))
              throw new InputError("The prepared prompt does not belong to this production render.");
            if (record.segments) {
              verifyWorkspaceReferences(resolved, record.segments);
              preparedAudit = { preparationId: productionPreparationId, prompts: workspacePromptHashes(resolved, record.segments) };
            }
          } else if (workspaceManaged && (resolved.prompt_enhancer === true || batchAudit)) {
            throw new InputError("This managed render requires native prompt preparation before GPU dispatch.");
          }
          // Explicit SimplePromptBatcher production detection must precede the RiverFlash
          // execution resolution: in batch mode the parent run carries NO native prompt — the
          // ordered scene briefs are the input — so the native-argv prompt requirement is
          // relaxed for this parent-level resolution only.
          const batcherAvailable = h3ExplicitBatcherAvailable(app);
          const batchBriefs = batcherAvailable && typeof resolved.batch_briefs === "string" ? parseBatchBriefs(resolved.batch_briefs) : [];
          const batchMode = batchBriefs.length > 0;
          const compileOnly = resolved.compile_only === true;
          const superpromptOn = superpromptSupplied && h3SuperpromptRequested(resolved.superprompt);
          if (batchMode && superpromptOn)
            throw new InputError("PRODUCTION_MODE_CONFLICT: explicit SimplePromptBatcher briefs cannot be combined with superprompt=true; choose one production mode.",
              [{ code: "PRODUCTION_MODE_CONFLICT", field: "superprompt", message: "explicit batcher briefs and the SuperDirector toggle are mutually exclusive" }]);
          if (compileOnly && !batchMode && !superpromptOn)
            throw new InputError("COMPILE_ONLY_REQUIRES_PRODUCTION: compile_only applies to explicit SimplePromptBatcher production and SuperDirector production only.",
              [{ code: "COMPILE_ONLY_REQUIRES_PRODUCTION", field: "compile_only", message: "compile_only needs a production mode" }]);
          // The direct single-clip path keeps its required-prompt contract after the manifest made
          // prompt optional for explicit batcher production (native RiverFlash H3 apps only).
          if (batcherAvailable && !batchMode && !superpromptOn && !mcpCompileRequired) {
            const directPromptInput = h3CompilerInput(app);
            if (directPromptInput && resolved[directPromptInput] === undefined)
              throw new InputError("prompt: required");
          }
          const riverExecution = resolveRiverFlashExecution(app, resolved, (targetId) => byId.get(targetId),
            batchMode ? { promptRequired: false } : undefined);
          // Hard H3 audio invariants, whatever wrote the prompt: an ambience is always present,
          // every <d> line ends with punctuation, a wordless window says [no dialogue] and
          // "silently", and a voice reference longer than 4 s is refused before the GPU.
          if (!mcpCompileRequired && !preparedAudit && isH3App(app.id, app.inputs) && !isRiverFlashApp(app)) {
            // RiverFlash preserves the caller's prompt byte-for-byte; its native backend does not
            // apply the ComfyUI H3 prompt-rewriting guard (and neither does the explicit alternative).
            const changed = guardH3Values(resolved as Record<string, unknown>);
            if (changed.length) console.log(`[h3 prompt guard] ${app.id}: ${changed.join("; ")}`);
            if (String(resolved.audio_mode ?? "reference") !== "locked") {
              for (const slot of ["audio1", "audio2", "audio3"] as const) {
                const file = resolved[slot] as { bytes?: Uint8Array; name?: string } | undefined;
                if (!file?.bytes?.length) continue;
                const dir = mkdtempSync(join(tmpdir(), "h3-audio-ref-"));
                const path = join(dir, file.name || `${slot}.wav`);
                writeFileSync(path, file.bytes);
                try {
                  const duration = (await probe(path)).duration;
                  if (duration > MAX_VOICE_REFERENCE_SECONDS + 0.05)
                    throw new InputError(`AUDIO_REFERENCE_TOO_LONG: ${slot} is ${duration.toFixed(2)}s. A voice-timbre reference must be at most ${MAX_VOICE_REFERENCE_SECONDS}s or H3 mumbles at the start; trim it, or set audio_mode: locked for a soundtrack.`);
                } finally { rmSync(dir, { recursive: true, force: true }); }
              }
            }
          }
          const localPromptOnly = localWriterEnabled()
            && localPromptEnhancerEligible(app.id, resolved as Record<string, unknown>) && halogen.configured();
          if (riverExecution?.backend === "riverflash") {
            const availability = checkRiverFlashExecutionAvailability(riverExecution);
            if (!availability.available)
              return send(res, 503, {
                error: `RIVERFLASH_UNAVAILABLE: ${availability.configError}`,
                code: availability.missingModels.length ? "RIVERFLASH_MODEL_MISSING" : "BACKEND_UNAVAILABLE",
                backend: "riverflash",
                missing_models: availability.missingModels,
                revision_verified: availability.revisionVerified,
                ...(availability.revision ? { revision: availability.revision } : {}),
              });
          } else if (!localPromptOnly) {
            try {
              await getRunner().ping();
            } catch (error) {
              return send(res, 503, { error: (error as Error).message, code: "BACKEND_UNAVAILABLE" });
            }
          }
          let pendingCompilation: PendingCompilation | undefined;
          let productionPlan: H3ProductionPlan | undefined;
          if (superpromptOn || batchMode) {
            // The server derives the authoritative segment plan from the total duration and the
            // segment duration; a client-supplied segment_count must agree with the derivation.
            productionPlan = h3ProductionPlan(app, resolved);
            if (riverExecution?.backend === "comfyui" && productionPlan.segmentCount > 1)
              throw new InputError(batchMode
                ? "BATCHER_PRODUCTION_NATIVE_ONLY: multi-segment explicit SimplePromptBatcher production renders independent native RiverFlash segments. Select backend=riverflash, or a total/segment combination that resolves to one segment."
                : "SUPERPROMPT_PRODUCTION_NATIVE_ONLY: multi-segment SuperPrompt production renders independent native RiverFlash segments. Select backend=riverflash, or a total/segment combination that resolves to one segment.",
                [{ code: batchMode ? "BATCHER_PRODUCTION_NATIVE_ONLY" : "SUPERPROMPT_PRODUCTION_NATIVE_ONLY", field: "backend",
                  message: batchMode ? "multi-segment explicit batcher production is native RiverFlash only" : "multi-segment SuperPrompt production is native RiverFlash only" }]);
          }
          if (batchMode) {
            // Explicit SimplePromptBatcher production — the SuperDirector is bypassed completely.
            if (mcpCompileRequired) {
              const forbidden = ["prompt_enhancer", "prompt_mode", "writer_backend", "system_prompt", "enhancer_model", "compiled_prompt", "prompt_b64", "enhance"];
              for (const field of forbidden) {
                if (!form.has(field)) continue;
                throw new InputError(`MANDATORY_COMPILER_BYPASS: ${field} is not accepted for H3 video workflows through MCP. Riverfield's SuperPrompt compiler runs mandatorily.`,
                  [{ code: "MANDATORY_COMPILER_BYPASS", field, message: `${field} is forbidden on MCP H3 execution` }]);
              }
              if (form.get("preset")) throw new InputError("MANDATORY_COMPILER_BYPASS: presets are not accepted for H3 video workflows through MCP.",
                [{ code: "MANDATORY_COMPILER_BYPASS", field: "preset", message: "presets are forbidden on MCP H3 execution" }]);
            }
            const promptInput = h3CompilerInput(app);
            if (!promptInput) throw new InputError("CREATIVE_BRIEF_REQUIRED: this H3 workflow has no prompt field for the compiled production.");
            if (!productionPlan) throw new InputError("BATCHER_PRODUCTION_PLAN_MISSING: the production plan could not be derived.");
            if (batchBriefs.length !== productionPlan.segmentCount)
              throw new InputError(`BATCHER_BRIEF_COUNT_MISMATCH: ${batchBriefs.length} scene brief(s) were supplied, but the production arithmetic derives ${productionPlan.segmentCount} segment(s) from ${productionPlan.requestedTotalSeconds}s total at ${productionPlan.segmentRequestedSeconds}s segments. One brief per derived segment is required.`,
                [{ code: "BATCHER_BRIEF_COUNT_MISMATCH", field: "batch_briefs", message: "the brief count must agree with the derived segment count" }]);
            const readiness = compilerReadiness();
            if (!readiness.ready) return send(res, 503, {
              error: `PROMPT_COMPILER_UNAVAILABLE: ${readiness.reason ?? "the mandatory SuperPrompt compiler is unavailable"}`,
              code: "PROMPT_COMPILER_UNAVAILABLE", retryable: false,
              details: { compiler: "superprompt-h3", ...readiness },
            });
            try {
              await getRunner().ping();
            } catch (error) {
              return send(res, 503, {
                error: `PROMPT_COMPILER_UNAVAILABLE: ${(error as Error).message}`,
                code: "PROMPT_COMPILER_UNAVAILABLE", retryable: true,
                details: { compiler: "superprompt-h3", ...readiness },
              });
            }
            const files = h3CompilerReferences(app, resolved);
            const manifestBySlot = new Map(referenceManifest.filter((row) => typeof row.slot === "string").map((row) => [String(row.slot), row]));
            const references: CompilerReference[] = files.map((entry, index) => {
              const meta = manifestBySlot.get(entry.slot);
              const bytes = entry.file.bytes;
              const referenceSha256 = createHash("sha256").update(bytes).digest("hex");
              if (typeof meta?.sha256 === "string" && meta.sha256 && meta.sha256 !== referenceSha256)
                throw new InputError(`REFERENCE_MANIFEST_MISMATCH: ${entry.slot} bytes do not match the supplied reference hash.`,
                  [{ code: "REFERENCE_MANIFEST_MISMATCH", field: entry.slot, message: "reference hash mismatch" }]);
              return {
                slot: entry.slot,
                ...(typeof meta?.asset_id === "string" && meta.asset_id ? { asset_id: meta.asset_id } : {}),
                ...(typeof meta?.production_id === "string" && meta.production_id ? { production_id: meta.production_id } : {}),
                label: typeof meta?.label === "string" && meta.label ? meta.label : entry.file.name ?? entry.slot,
                kind: typeof meta?.kind === "string" && meta.kind ? meta.kind : "image",
                order: index + 1, sha256: referenceSha256, bytes: bytes.byteLength,
              };
            });
            const batcherImages = files.map((entry) => entry.file as FileValue);
            const prepend = typeof resolved.batch_prepend === "string" ? resolved.batch_prepend.trim() : "";
            const appendText = typeof resolved.batch_append === "string" ? resolved.batch_append.trim() : "";
            const mode = h3CompilerMode(app, resolved);
            pendingCompilation = {
              promptInputId: promptInput,
              images: batcherImages,
              production: productionPlan,
              explicitBatcher: {
                mode,
                prepend,
                briefs: batchBriefs,
                ...(appendText ? { append: appendText } : {}),
                segmentFrames: productionPlan.segmentFrames,
                references,
                images: batcherImages,
              },
              request: {
                mode,
                brief: "",
                seconds: productionPlan.requestedTotalSeconds,
                frames: productionPlan.segmentFrames,
                references,
              },
            };
          } else if (mcpCompileRequired || superpromptOn) {
            if (mcpCompileRequired) {
              const forbidden = ["prompt_enhancer", "prompt_mode", "writer_backend", "system_prompt", "enhancer_model", "compiled_prompt", "prompt_b64", "enhance"];
              for (const field of forbidden) {
                if (!form.has(field)) continue;
                throw new InputError(`MANDATORY_COMPILER_BYPASS: ${field} is not accepted for H3 video workflows through MCP. Riverfield's SuperPrompt compiler runs mandatorily.`,
                  [{ code: "MANDATORY_COMPILER_BYPASS", field, message: `${field} is forbidden on MCP H3 execution` }]);
              }
              if (form.get("preset")) throw new InputError("MANDATORY_COMPILER_BYPASS: presets are not accepted for H3 video workflows through MCP.",
                [{ code: "MANDATORY_COMPILER_BYPASS", field: "preset", message: "presets are forbidden on MCP H3 execution" }]);
            }
            const promptInput = h3CompilerInput(app);
            if (!promptInput) throw new InputError("CREATIVE_BRIEF_REQUIRED: this H3 workflow has no prompt field for the creative brief.");
            const rawBrief = typeof resolved[promptInput] === "string" ? String(resolved[promptInput]) : "";
            const payloadBrief = typeof creativeBriefPayload?.brief === "string" ? creativeBriefPayload.brief : "";
            if (payloadBrief.trim() && rawBrief.trim() && payloadBrief.trim() !== rawBrief.trim())
              throw new InputError("Pass the creative brief in prompt or creative_brief.brief, not two different briefs.");
            const briefText = payloadBrief.trim() ? payloadBrief : rawBrief;
            if (!briefText.trim()) throw new InputError("CREATIVE_BRIEF_REQUIRED: provide a plain creative brief in prompt or creative_brief.brief.",
              [{ code: "CREATIVE_BRIEF_REQUIRED", field: "prompt", message: "creative brief is required" }]);
            const readiness = compilerReadiness();
            if (!readiness.ready) return send(res, 503, {
              error: `PROMPT_COMPILER_UNAVAILABLE: ${readiness.reason ?? "the mandatory SuperPrompt compiler is unavailable"}`,
              code: "PROMPT_COMPILER_UNAVAILABLE", retryable: false,
              details: { compiler: "superprompt-h3", ...readiness },
            });
            try {
              await getRunner().ping();
            } catch (error) {
              return send(res, 503, {
                error: `PROMPT_COMPILER_UNAVAILABLE: ${(error as Error).message}`,
                code: "PROMPT_COMPILER_UNAVAILABLE", retryable: true,
                details: { compiler: "superprompt-h3", ...readiness },
              });
            }
            const files = h3CompilerReferences(app, resolved);
            const manifestBySlot = new Map(referenceManifest.filter((row) => typeof row.slot === "string").map((row) => [String(row.slot), row]));
            const references: CompilerReference[] = files.map((entry, index) => {
              const meta = manifestBySlot.get(entry.slot);
              const bytes = entry.file.bytes;
              const sha256 = createHash("sha256").update(bytes).digest("hex");
              if (typeof meta?.sha256 === "string" && meta.sha256 && meta.sha256 !== sha256)
                throw new InputError(`REFERENCE_MANIFEST_MISMATCH: ${entry.slot} bytes do not match the supplied reference hash.`,
                  [{ code: "REFERENCE_MANIFEST_MISMATCH", field: entry.slot, message: "reference hash mismatch" }]);
              return {
                slot: entry.slot,
                ...(typeof meta?.asset_id === "string" && meta.asset_id ? { asset_id: meta.asset_id } : {}),
                ...(typeof meta?.production_id === "string" && meta.production_id ? { production_id: meta.production_id } : {}),
                label: typeof meta?.label === "string" && meta.label ? meta.label : entry.file.name ?? entry.slot,
                kind: typeof meta?.kind === "string" ? meta.kind : "image",
                order: index + 1, sha256, bytes: bytes.byteLength,
              };
            });
            pendingCompilation = superpromptOn && productionPlan ? {
              promptInputId: promptInput,
              images: files.map((entry) => entry.file as FileValue),
              production: productionPlan,
              request: {
                mode: h3CompilerMode(app, resolved),
                brief: briefText.trim(),
                seconds: productionPlan.requestedTotalSeconds,
                frames: productionPlan.segmentFrames,
                references,
              },
            } : {
              promptInputId: promptInput,
              images: files.map((entry) => entry.file as FileValue),
              request: (() => {
                const plan = h3CompilerFrames(app, resolved);
                return {
                  mode: h3CompilerMode(app, resolved),
                  brief: briefText.trim(),
                  seconds: plan.seconds,
                  frames: plan.frames,
                  references,
                };
              })(),
            };
          }
          if (productionAsset && production) {
            // Auto-initialize an explicitly named production, requested episode and requested scene
            // only after input, backend and replay validation. Existing metadata is never overwritten:
            // differing titles/numbers/ownership are typed conflict errors before any job is created.
            if (productionAsset.episodeTitle && !productionAsset.episodeId)
              throw new InputError("episode_title requires episode_id.");
            if (productionAsset.sceneId && !productionAsset.episodeId)
              throw new InputError("scene_id requires episode_id.");
            if ((productionAsset.sceneTitle || productionAsset.sceneNumber !== undefined) && !productionAsset.sceneId)
              throw new InputError("scene metadata requires scene_id.");
            const actor: Actor = { kind: "agent", id: executionOnly ? "riverfield-mcp" : String(req.headers["x-riverfield-actor"] || "api") };
            const ensured = productions.ensureProductionScope({
              id: productionAsset.productionId,
              ...(productionAsset.productionTitle ? { title: productionAsset.productionTitle } : {}),
              ...(productionAsset.episodeId ? { episodeId: productionAsset.episodeId } : {}),
              ...(productionAsset.episodeTitle ? { episodeTitle: productionAsset.episodeTitle } : {}),
              ...(productionAsset.sceneId ? { sceneId: productionAsset.sceneId } : {}),
              ...(productionAsset.sceneTitle ? { sceneTitle: productionAsset.sceneTitle } : {}),
              ...(productionAsset.sceneNumber !== undefined ? { sceneNumber: productionAsset.sceneNumber } : {}),
            }, actor);
            production = checkedProductionScope(ensured.snapshot, production);
          }
          let lockedReport: LockedBlockReport | undefined;
          // Declared recurring identities exist before this request composes its prompts.
          // Execution-only MCP calls submit the caller's exact prompt and must not inject or
          // initialize Studio identity blocks.
          const novelIdentities = executionOnly ? undefined : persistNovelIdentities(resolved);
          // A zero-registry production is initialized inside startRun with visible progress.
          // Composing here would either block the HTTP request for minutes or run twice.
          if (!executionOnly && resolved.prompt_enhancer !== true && resolved.prompt_enhancer !== "true" && !autoInitContext(app, resolved)) {
            const consistency = lockedRunConsistency(app, resolved);
            resolved = consistency.values;
            lockedReport = consistency.report;
            enforceLockedApproval(lockedReport, resolved);
          }
          const render = renderMetadataFor(app, resolved) ?? undefined;
          const renderWithBlocks = { ...(render ?? {}), ...(lockedReport?.applied ? { lockedBlocks: lockedReport } : {}), ...(planAudit ? { plan: planAudit } : {}), ...(novelIdentities ? { novelIdentities } : {}) };
          if (batchMode && pendingCompilation?.explicitBatcher && productionPlan) {
            // Explicit SimplePromptBatcher production: NO SuperDirector — the manual prepend,
            // ordered scene briefs and optional append are combined by the original batcher
            // semantics and each combined brief is compiled independently by the original Prompt
            // Generator, then the existing sequential native segment renders and lossless
            // assembly run under this single parent job.
            view = startRiverFlashProduction(app, resolved, pendingCompilation, productionPlan, preset, requestKey, me,
              { production, render: renderWithBlocks }, { durationPolicy, ...(compileOnly ? { compileOnly: true } : {}) });
          } else if (superpromptOn && pendingCompilation && productionPlan && riverExecution?.backend === "riverflash") {
            // SuperPrompt production: ONE compilation, N independent native segment renders and
            // one ordered assembly, all under this single parent job.
            view = startRiverFlashProduction(app, resolved, pendingCompilation, productionPlan, preset, requestKey, me,
              { production, render: renderWithBlocks }, { durationPolicy, ...(compileOnly ? { compileOnly: true } : {}) });
          } else {
            view = startRun(app, resolved, preset, requestKey, me, { production, render: preparedAudit || batchAudit ? { ...renderWithBlocks,
              ...(preparedAudit ? { workspacePreparation: preparedAudit } : {}), ...(batchAudit ? { directorBatch: batchAudit } : {}) } : renderWithBlocks }, { pureT2V, compilation: pendingCompilation, executionOnly, durationPolicy });
          }
          if (preparedAudit) workspaceProduction.linkRender(view.id, preparedAudit.preparationId, preparedAudit.prompts);
        } finally {
          admitting--;
        }
        guard.record();
        return send(res, 202, view);
      }
      if (area === "sequences" && req.method === "POST" && id === "assemble") {
        const body = await (await toRequest(req)).json().catch(() => null) as {
          segments?: unknown; planId?: unknown; assetIds?: unknown; productionId?: unknown; episodeId?: unknown;
          productionTitle?: unknown; episodeTitle?: unknown;
          title?: unknown; category?: unknown; registerLibrary?: unknown; requestId?: unknown;
          audioTracks?: unknown; originalAudioVolume?: unknown; audioCoverage?: unknown; durationPolicy?: unknown } | null;
        for (const field of ["productionId", "episodeId", "productionTitle", "episodeTitle", "title", "category"] as const) {
          const value = body?.[field];
          if (value !== undefined && value !== null && typeof value !== "string")
            throw new InputError(`${field} must be a string.`);
        }
        if (body?.audioCoverage !== undefined && body.audioCoverage !== "any" && body.audioCoverage !== "full")
          throw new InputError("audio_coverage must be 'any' or 'full'.");
        if (body?.durationPolicy !== undefined && body.durationPolicy !== "max" && body.durationPolicy !== "strict")
          throw new InputError("duration_policy must be 'max' or 'strict'.");
        const requestId = typeof body?.requestId === "string" ? body.requestId.slice(0, 200) : "";
        const assetIds = Array.isArray(body?.assetIds) ? [...new Set(body.assetIds.map(String))] : [];
        const segments = Array.isArray(body?.segments) ? body.segments as Array<{ id?: unknown; file?: unknown }> : [];
        const productionId = typeof body?.productionId === "string" ? body.productionId : "";
        const episodeId = typeof body?.episodeId === "string" && body.episodeId ? body.episodeId : undefined;
        const productionTitle = typeof body?.productionTitle === "string" && body.productionTitle.trim() ? body.productionTitle.trim() : undefined;
        const episodeTitle = typeof body?.episodeTitle === "string" && body.episodeTitle.trim() ? body.episodeTitle.trim() : undefined;
        if (productionId) {
          const parsedProduction = productionSlug.safeParse(productionId);
          if (!parsedProduction.success) throw new InputError(`production_id: ${parsedProduction.error.issues[0]?.message || "invalid"}`);
        }
        if (episodeId) {
          const parsedEpisode = productionSlug.safeParse(episodeId);
          if (!parsedEpisode.success) throw new InputError(`episode_id: ${parsedEpisode.error.issues[0]?.message || "invalid"}`);
        }
        if (episodeId && !productionId) throw new InputError("episode_id requires production_id.");
        if (episodeTitle && !episodeId) throw new InputError("episode_title requires episode_id.");
        const title = cleanText(body?.title) || "Assembly";
        const category = body?.category === "renders" ? "renders" : "episodes";
        const fingerprint = assemblyFingerprint({
          body, assetIds, segments: segments.map((seg) => ({ id: String(seg?.id ?? ""), file: String(seg?.file ?? "") })),
          productionId, episodeId, title: cleanText(body?.title ?? ""), category, productionTitle, episodeTitle,
        });
        const requestFile = requestId ? join(outDir, "assembly-requests", `${createHash("sha256").update(requestId).digest("hex")}.json`) : undefined;
        if (requestFile && existsSync(requestFile)) {
          try {
            const stored = JSON.parse(readFileSync(requestFile, "utf8")) as any;
            if (stored && typeof stored === "object" && typeof stored.fingerprint === "string" && stored.payload) {
              if (stored.fingerprint !== fingerprint)
                return send(res, 409, { error: `ASSEMBLY_REQUEST_CONFLICT: request_id ${requestId} was already used with different assembly inputs. Use a new request_id.`, code: "ASSEMBLY_REQUEST_CONFLICT" });
              return send(res, 200, stored.payload);
            }
            return send(res, 200, stored);
          } catch { /* regenerate below */ }
        }
        // Resolve audio assets only after a replay has been ruled out.
        const audio = assemblyAudioRequest(body);
        let ensuredProductionSnapshot: ProductionSnapshot | undefined;
        const ensureAssemblyProduction = () => {
          if (!productionId || ensuredProductionSnapshot) return;
          const actor: Actor = { kind: "agent", id: String(req.headers["x-riverfield-actor"] || "riverfield-mcp") };
          const ensured = productions.ensureProductionScope({
            id: productionId,
            ...(productionTitle ? { title: productionTitle } : {}),
            ...(episodeId ? { episodeId } : {}),
            ...(episodeTitle ? { episodeTitle } : {}),
          }, actor);
          ensuredProductionSnapshot = ensured.snapshot;
        };
        const finishAssembly = (payload: any) => {
          if (requestFile) {
            try { mkdirSync(dirname(requestFile), { recursive: true }); writeFileSync(requestFile, JSON.stringify({ fingerprint, payload })); }
            catch { /* assembly is already complete; a cache write failure is not fatal */ }
          }
          return send(res, 200, payload);
        };
        /** Archive one completed assembly under the requested production and title. */
        const archiveAssembly = (output: any) => {
          if (!productionId) return output;
          ensureAssemblyProduction();
          const snapshot = ensuredProductionSnapshot ?? productions.snapshot(productionId);
          const scope = checkedProductionScope(snapshot, { productionId, ...(episodeId ? { episodeId } : {}),
            asset: { productionId, ...(episodeId ? { episodeId } : {}),
              ...(productionTitle ? { productionTitle } : {}), ...(episodeTitle ? { episodeTitle } : {}), label: title, category } });
          const actor = { kind: "agent" as const, id: "mcp-assembly" };
          const assets = archiveProductionOutputs(productions, outDir, scope, output.id, "Assembly", output.outputs);
          for (const asset of assets)
            productions.updateAsset(productionId, asset.id, { label: title, category,
              tags: [...new Set([...asset.tags, "library-deliverable", "film", "assembly"])] }, actor, `assembly:library:${output.id}:${asset.id}`);
          const ensuredProduction = snapshot.production;
          const ensuredEpisode = episodeId ? snapshot.episodes.find((episode) => episode.id === episodeId) : undefined;
          return { ...output,
            production: { production_id: productionId, production_title: ensuredProduction.title,
              ...(episodeId ? { episode_id: episodeId, ...(ensuredEpisode ? { episode_title: ensuredEpisode.title } : {}) } : {}) },
            production_assets: assets.map(({ id, kind: assetKind, label, category: assetCategory }) =>
              ({ id, kind: assetKind, label, category: assetCategory })) };
        };
        if (assetIds.length) {
          if (assetIds.length > 512) throw new InputError("assemble accepts at most 512 video assets");
          const allSnapshots = productions.snapshots();
          const snapshots = productionId
            ? [...allSnapshots.filter((snapshot) => snapshot.production.id === productionId),
               ...allSnapshots.filter((snapshot) => snapshot.production.id !== productionId)]
            : allSnapshots;
          const paths: string[] = [];
          const videoRefs: Array<Record<string, unknown>> = [];
          for (const assetId of assetIds) {
            let found: { path: string; hash?: string } | undefined;
            for (const snapshot of snapshots) {
              const asset = snapshot.assets[assetId];
              if (!asset) continue;
              if (asset.kind !== "video" || !asset.path || !existsSync(asset.path))
                throw new InputError(`ASSEMBLY_ASSET_INVALID: ${assetId} is not a readable video asset.`);
              found = { path: resolveMediaPath(asset.path, productionMediaRoots(outDir)), hash: asset.hash };
              break;
            }
            if (!found) throw new InputError(`ASSEMBLY_ASSET_MISSING: ${assetId}`);
            const sha256 = hashFile(found.path);
            if (found.hash && found.hash !== sha256) throw new InputError(`ASSEMBLY_ASSET_HASH_MISMATCH: ${assetId}`);
            paths.push(found.path);
            videoRefs.push({ asset_id: assetId, sha256 });
          }
          ensureAssemblyProduction();
          const output: any = audio
            ? await media.assembleWithAudio(paths, audio.spec)
            : await media.concatMany(paths);
          const receipt = audio ? assemblyReceipt({ requestId, videos: videoRefs, audio, assembly: output.assembly }) : undefined;
          return finishAssembly({ ...archiveAssembly(output), ...(receipt ? { receipt } : {}) });
        }
        if (!segments.length || segments.length > 512) throw new InputError("assemble needs 1 to 512 approved segments or ordered assetIds");
        const plan = typeof body?.planId === "string" ? workspaceProduction.batchPlan(body.planId) : undefined;
        if (body?.planId !== undefined) {
          localAccess(req);
          if (guard.hosted) return send(res, 403, { error: "Director batch assembly is local-only" });
          if (audio) throw new InputError("AUDIO_PLAN_UNSUPPORTED: explicit audio mixing is not available for Director plan assemblies.");
          if (!plan || segments.length !== plan.batches.length) throw new InputError("Assembly needs one completed render per planned batch.");
        }
        const paths: string[] = [];
        const videoRefs: Array<Record<string, unknown>> = [];
        segments.forEach((seg, index) => {
          const s = seg as { id?: unknown; file?: unknown };
          if (typeof s.id !== "string" || typeof s.file !== "string") throw new InputError("every segment needs a history id and a video file");
          if (plan) {
            const item = history.get(s.id, me);
            const batch = item?.render?.directorBatch as { planId?: string; index?: number } | undefined;
            if (item?.status !== "succeeded" || batch?.planId !== body?.planId || batch?.index !== plan.batches[index].index ||
                !item.outputs.some(output => output.type === "video" && output.file === s.file))
              throw new InputError(`Position ${index + 1} requires the successful video output of that exact Director batch.`);
          }
          const file = history.file(s.id, s.file, me);
          if (!file) throw new InputError(`segment ${s.id}: unknown video ${s.file}`);
          paths.push(file);
          videoRefs.push({ history_id: s.id, file: s.file, sha256: hashFile(file) });
        });
        if (plan) {
          const output = await media.concatMany(paths, plan.batches.map(batch => batch.frames));
          const planProductionId = plan.batches[0].values.production_id;
          const scope = { productionId: planProductionId, episodeId: plan.episodeId, sceneId: plan.sceneId };
          const assets = archiveProductionOutputs(productions, outDir, scope, output.id, "Director assembly", output.outputs);
          return finishAssembly({ ...output, production_assets: assets.map(({id, kind, label, category}) => ({id, kind, label, category})) });
        }
        ensureAssemblyProduction();
        if (audio) {
          const output = await media.assembleWithAudio(paths, audio.spec);
          return finishAssembly({ ...archiveAssembly(output),
            receipt: assemblyReceipt({ requestId, videos: videoRefs, audio, assembly: output.assembly }) });
        }
        try {
          return finishAssembly(archiveAssembly(await media.concatMany(paths)));
        } catch (e) {
          // Short chains can still be normalised by the bounded CPU editor if the fast copy
          // rejects mixed codecs; long chains must share the settings to be assembled.
          if (paths.length <= 8) return finishAssembly(archiveAssembly(await media.run({ operation: "concat", paths })));
          throw e;
        }
      }
      if (area === "history") {
        if (req.method === "GET" && !id) {const key=url.searchParams.get("request_id"),entry=key?history.findRequest(key, me):undefined;return send(res,200,{entries:key?(entry?[history.view(entry)]:[]):history.list(url.searchParams.get("app")||undefined, 300, me, url.searchParams.get("windows")==="1")});}
        if (req.method === "GET" && id && !sub) {
          const e = history.get(id, me);
          return e ? send(res, 200, { ...e, ...indexProductionRun(e, me) }) : send(res, 404, { error: "unknown run" });
        }
        if ((req.method === "GET" || req.method === "HEAD") && id && (sub === "media-metadata" || sub === "frame" || sub === "contact-sheet")) {
          // Direct inspection of one run, including a DWD window/part child of a failed parent.
          const e = history.get(id, me);
          if (!e) return send(res, 404, { error: "unknown run" });
          const output = e.outputs.find((row: { type: string; node?: string }) => row.type === "video" && !row.node?.startsWith("post:"))
            ?? e.outputs.find((row: { type: string }) => row.type !== "image");
          const path = output ? history.file(id, output.file, me) : null;
          if (!path) return send(res, 404, { error: "this run has no media output" });
          const legacyProbe = await probe(path).catch(() => null);
          const detailedProbe = probeMedia(path);
          const measured = { ...(legacyProbe ?? {}), ...(detailedProbe.source === "ffprobe" ? detailedProbe : {}) };
          if (sub === "media-metadata") return send(res, 200, { runId: id, app: e.app, status: e.status,
            file: output!.file, path, bytes: statSync(path).size,
            url: `/api/history/${encodeURIComponent(id)}/files/${encodeURIComponent(output!.file)}`,
            downloadUrl: `/api/history/${encodeURIComponent(id)}/files/${encodeURIComponent(output!.file)}`, ...measured,
            lineage: e.lineage ?? null, timings: e.timings ?? null, render: e.render ?? null,
            receipt: e.receipt ?? null, error: e.error ?? null });
          if (!measured?.width) return send(res, 415, { error: "This output has no visual track to inspect." });
          const mediaDuration = Number(measured.duration) || 0;
          const cacheDir = join(outDir, "media", ".inspect");
          mkdirSync(cacheDir, { recursive: true });
          const key = createHash("sha256").update(`${path}:${mediaDuration}`).digest("hex").slice(0, 16);
          if (sub === "frame") {
            const seconds = Math.max(0, Math.min(Math.max(0, mediaDuration - 0.001), Number(url.searchParams.get("t")) || 0));
            const file = join(cacheDir, `${key}-${seconds.toFixed(3)}.jpg`);
            if (!existsSync(file)) await command("ffmpeg", ["-nostdin", "-v", "error", "-y", "-ss", seconds.toFixed(3), "-i", path,
              "-frames:v", "1", "-vf", "scale='min(1280,iw)':-2", "-q:v", "3", file]);
            return sendFile(req, res, file, "private, max-age=86400");
          }
          const count = Math.max(2, Math.min(12, Number(url.searchParams.get("frames")) || 6));
          const columns = Math.min(4, count);
          const rows = Math.ceil(count / columns);
          const file = join(cacheDir, `${key}-sheet-${count}.jpg`);
          if (!existsSync(file)) {
            const duration = mediaDuration > 0 ? mediaDuration : count;
            await command("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", path,
              "-vf", `fps=${(count / duration).toFixed(6)},scale=480:-2,tile=${columns}x${rows}`, "-frames:v", "1", "-q:v", "3", file]);
          }
          return sendFile(req, res, file, "private, max-age=86400");
        }
        if ((req.method === "GET" || req.method === "POST") && id && sub === "quality-assurance") {
          localAccess(req);
          const e = history.get(id, me);
          if (!e) return send(res, 404, { error: "unknown run" });
          const result = qualityAssuranceForRun(e, me, req.method === "POST");
          return send(res, req.method === "POST" && result.status === "started" ? 202 : 200, { runId: e.id, ...result });
        }
        if (req.method === "POST" && id && sub === "production") {
          const preview = history.get(id, me);
          if (!preview) return send(res, 404, { error: "unknown run" });
          if (preview.status !== "succeeded" || !preview.outputs.some((o) => o.type === "video")) {
            throw new InputError("Only a succeeded video preview can be rendered in Production");
          }
          if (preview.render?.profile === "production") throw new InputError("This run is already a Production render");
          if (preview.values.seed === undefined || preview.values.seed === null || preview.values.seed === -1 || preview.values.seed === "-1") {
            throw new InputError("The preview has no resolved seed to preserve; render a new preview before promoting it");
          }
          const app = byId.get(preview.app);
          const capability = app ? renderProfileCapability(app) : null;
          if (!app || !capability) throw new InputError("This app has no Build & Test / Production profiles");
          const raw = (await (await toRequest(req, 24)).json().catch(() => ({}))) as Record<string, unknown> | null;
          if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) throw new InputError("Expected a production settings object");
          const requestKey = typeof raw?.request_id === "string" && raw.request_id.length && raw.request_id.length <= 200 ? raw.request_id : undefined;
          if (requestKey) {
            const old = history.findRequest(requestKey, me);
            if (old) {
              if (old.app !== app.id || old.lineage?.preview !== id) throw new InputError("This idempotency key belongs to another run");
              return send(res, 202, { ...history.view(old), preview: id });
            }
          }
          // The desktop preserves saved preferences. MCP supplies its own defaults.
          const saved = req.headers["x-riverfield-actor"] === "agent"
            ? directorRequestDefaults(app, { render_profile: "production" })
            : guard.hosted ? {} : directors.view(app.id)?.values ?? {};
          const choices = {
            steps: raw?.steps ?? saved.production_steps,
            production_megapixels: raw?.production_megapixels ?? saved.production_megapixels,
            production_upscale: raw?.production_upscale ?? saved.production_upscale,
            production_upscale_detail: raw?.production_upscale_detail ?? saved.production_upscale_detail,
          };
          const production = productionRequestFromPreview(app, preview.values as Values, choices);
          const values: Values = { ...production.values, prompt_enhancer: false };
          for (const input of preview.inputs) {
            const file = history.file(id, input.file, me);
            if (!file) throw new InputError(`The preview input ${input.id} is no longer on disk`);
            values[input.id] = { bytes: new Uint8Array(readFileSync(file)), name: input.name };
          }
          const resolved = resolveValues(app, values);
          // A Director batch promotes through the same window engine; submitting its single-window
          // graph here would render one empty prompt instead of the timeline.
          if (app.id === DWD_DIRECTOR_APP) {
            // Promotion is the Production tier, not a replay of the preview's custom mode/preset.
            const { mode: _mode, resolution_preset: _preset, ...productionValues } = resolved;
            const view = startDwdBatch(app, { ...productionValues, render_profile: "production", prompt_enhancer: false }, requestKey, me,
              { lineage: { relation: "new_generation_from_preview", preview: id } });
            return send(res, 202, { ...view, preview: id });
          }
          const prepared = preview.render?.workspacePreparation as {
            preparationId: string; prompts: ReturnType<typeof workspacePromptHashes>;
          } | undefined;
          if (prepared) workspacePromptHashes(resolved, prepared.prompts);
          const entry = startRun(app, resolved, preview.preset ?? undefined, requestKey, me, {
            production: preview.production,
            render: { ...renderMetadataFor(app, resolved), ...(prepared ? { workspacePreparation: prepared } : {}),
              ...(preview.render?.directorBatch ? { directorBatch: preview.render.directorBatch } : {}) },
            lineage: {
              relation: "new_generation_from_preview",
              preview: id,
              note: "New Production generation from the preview's exact creative payload; not a pixel-identical reconstruction.",
            },
          });
          if (prepared) workspaceProduction.linkRender(entry.id, prepared.preparationId, prepared.prompts);
          history.linkProduction(id, entry.id, me);
          return send(res, 202, { ...(history.get(entry.id, me) ?? entry), preview: id });
        }
        if ((req.method === "GET" || req.method === "HEAD") && sub === "files" && arg) {
          const file = history.file(id, arg, me);
          if (!file) return send(res, 404, { error: "not found" });
          const width = Number(url.searchParams.get("w"));
          // A grid asks for ?w=480: a still for a clip, a thumbnail for a picture, never the original.
          if (Number.isInteger(width) && width >= 64 && width <= 1024) {
            const cache = join(outDir, "media", ".thumbs");
            try {
              const still = /\.(mp4|webm|mov|mkv)$/i.test(file) ? await videoPoster(file, width, cache) : await imageThumb(file, width, cache);
              return sendFile(req, res, still, "private, max-age=31536000, immutable");
            } catch { /* fall through to the original */ }
          }
          return sendFile(req, res, file, "private, max-age=31536000, immutable");
        }
        if (req.method === "GET" && sub === "preview") {
          const p = history.preview(id, me);
          if (!p) return send(res, 404, { error: "no preview" });
          res.writeHead(200, { "content-type": p.type, "content-length": p.bytes.byteLength, "cache-control": "no-store" });
          return res.end(p.bytes);
        }
        if (req.method === "GET" && id && sub === "log") {
          // Local console diagnostics only: never added to the public MCP media proxy.
          localAccess(req);
          const entry = history.get(id, me);
          if (!entry) return send(res, 404, { error: "unknown run" });
          const directory = history.directory(id);
          const file = directory ? join(directory, "riverflash.log") : null;
          if (!file || !existsSync(file)) return send(res, 200, {
            run_id: id, available: false, file: null, bytes: 0,
            reason: "No RiverFlash engine log is recorded for this run (ComfyUI or non-native backend).", text: "", truncated: false,
          });
          const size = statSync(file).size;
          const limit = 512 * 1024;
          let text: string;
          let truncated = false;
          if (size > limit) {
            const fd = openSync(file, "r");
            try {
              const buffer = Buffer.alloc(limit);
              readSync(fd, buffer, 0, limit, size - limit);
              text = buffer.toString("utf8");
            } finally { closeSync(fd); }
            truncated = true;
          } else text = readFileSync(file, "utf8");
          return send(res, 200, { run_id: id, available: true, file: "riverflash.log", bytes: size, reason: null, text, truncated });
        }
        if (req.method === "POST" && sub === "cancel") {
          const submitted = runControllers.has(id);
          runControllers.get(id)?.abort();
          return send(res, 200, { canceled: (await history.cancel(id, me)) || submitted });
        }
        if (req.method === "DELETE" && id && !sub) {
          runControllers.get(id)?.abort();
          return send(res, history.remove(id, me) ? 200 : 404, { removed: id });
        }
      }
      if (area === "observation-jobs") {
        localAccess(req);
        if (req.method === "GET" && !id) return send(res, 200, { jobs: observations().list() });
        if (req.method === "GET" && id && !sub) {
          const job = observations().get(id);
          return job ? send(res, 200, job) : send(res, 404, { error: "unknown observation job" });
        }
        if (req.method === "POST" && id && sub === "cancel") {
          const job = observations().cancel(id);
          return job ? send(res, 200, job) : send(res, 404, { error: "unknown observation job" });
        }
        if (req.method === "GET" && id && sub === "evidence") {
          const file = observations().evidenceFile(id, url.searchParams.get("file") || "");
          return file ? sendFile(req, res, file, "private, max-age=31536000, immutable") : send(res, 404, { error: "evidence not found" });
        }
      }
      if (area === "prompt-compilers" && req.method === "GET" && !id)
        return send(res, 200, promptCompilerDiscovery());
      if (area === "gpu") {
        if (req.method === "GET" && !id) return send(res, 200, await gpuStatus(url.searchParams.get("device") === "1"));
        if (id === "workspace" && sub === "release" && req.method === "POST") {
          localAccess(req);
          if (guard.hosted || req.headers.origin || req.headers["x-riverfield-workspace"] !== "1")
            return send(res, 403, { error: "Model release requires a local Workspace request" });
          await getRunner().release();
          return send(res, 200, await gpuStatus(true));
        }
        if (id === "workspace" && !sub && (req.method === "GET" || req.method === "POST")) {
          localAccess(req);
          if (guard.hosted) return send(res, 403, { error: "Workspace worker controls are local-only" });
          const park = req.method === "POST";
          if (park && (req.headers.origin || req.headers["x-riverfield-workspace"] !== "1"))
            return send(res, 403, { error: "Workspace worker control requires a local application request" });
          if (park && comfyWorkerStaysResident())
            return send(res, 409, { error: "ComfyUI stays resident after ./start.sh; run ./stop.sh, or restart Riverfield with --on-demand to let the studio park it" });
          if (!process.env.COMFY_BASE_URL) return send(res, 200, { managed: false });
          const state = inference.snapshot();
          if (park && (activeRuns() || state.active || state.waiting.length))
            return send(res, 409, { error: "Riverfield still has active or queued work" });
          const control = () => getRunner().workspaceComfy(park);
          const response = park ? await inference.run("Park idle Workspace ComfyUI worker", control) : await control();
          if (response.status === 404) return send(res, 200, { managed: false });
          if (!response.ok) return send(res, response.status, { error: await response.text() });
          return send(res, 200, await response.json());
        }
        if (req.method === "POST" && (id === "wake" || id === "restart")) {
          localAccess(req);
          if (guard.hosted) return send(res, 403, { error: "ComfyUI worker controls are local-only" });
          if (id === "restart" && activeRuns() && (await gpuStatus()).worker_state !== "crashed")
            return send(res, 409, { error: "Riverfield still has active or queued work" });
          try {
            if (id === "restart") {
              // An explicit restart is the one action allowed to park even when the worker
              // is meant to stay resident: stop it, then let the gateway start it again.
              const parked = await getRunner().workspaceComfy(true);
              if (![404, 405].includes(parked.status) && !parked.ok)
                return send(res, parked.status, { error: (await parked.text()).slice(0, 500) });
            }
            const state = await wake();
            return send(res, id === "restart" ? 200 : 202, { ...(state ?? {}), gpu: await gpuStatus(true) });
          } catch (e) { throw new InputError((e as Error).message); }
        }
      }
      if (area === "halogen") {
        localAccess(req);
        if (req.method === "GET" && !id) {
          if (!halogen.configured()) return send(res, 200, { configured: false, running: false, ready: false });
          try { return send(res, 200, { configured: true, ...await halogen.status() }); }
          catch (error) { return send(res, 200, { configured: true, running: false, ready: false, error: (error as Error).message }); }
        }
        if (req.method === "POST" && id === "start") {
          if (!halogen.configured()) return send(res, 409, { error: "The BlackRiver Halogen launch selection is not available." });
          const status = await inference.run("Start native Halogen writer", async () => {
            const release = await acquireTextPhase(getRunner(), { staysResident: comfyWorkerStaysResident() });
            try { return await halogen.ensure(); }
            finally { await release().catch(() => undefined); }
          });
          return send(res, 200, status);
        }
        if (req.method === "POST" && id === "stop") {
          return send(res, 200, await halogen.stopOwned());
        }
        return send(res, 404, { error: "unknown Halogen action" });
      }
      if (area === "flags" && parts.length === 2) {
        if (req.method === "GET") return send(res, 200, { mediocre: flags.list() });
        if (req.method === "POST") {
          if (guard.hosted) return send(res, 403, { error: "lab marks are read-only on the hosted demo" });
          const body = await (await toRequest(req)).json().catch(() => null) as { key?: unknown; mediocre?: unknown; note?: unknown } | null;
          if (!body || typeof body.key !== "string" || typeof body.mediocre !== "boolean") throw new InputError("expected JSON { key, mediocre, note? }");
          try {
            return send(res, 200, { mediocre: flags.set(body.key, body.mediocre, typeof body.note === "string" ? body.note : undefined) });
          } catch (e) {
            throw new InputError((e as Error).message);
          }
        }
      }
      // the raw job view reaches any backend job by id, past the history's per-visitor view: local scripts only
      if (area === "jobs" && guard.hosted) return send(res, 404, { error: "not found" });
      if (req.method === "GET" && area === "jobs" && parts.length === 3) {
        return send(res, 200, await jobView(id));
      }
      if (req.method === "GET" && area === "jobs" && sub === "outputs" && arg) {
        const job = await getRunner().jobs().get(id);
        const out = job.outputs.find((o) => o.id === arg);
        if (!out) return send(res, 404, { error: "unknown output" });
        const bytes = await out.toBytes();
        res.writeHead(200, { "content-type": out.contentType || "application/octet-stream", "content-length": bytes.byteLength });
        return res.end(bytes);
      }
      return send(res, 404, { error: "not found" });
    }
    // static web/
    const webRoot = join(root, "web");
    const rel = normalize(url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1))).replace(/^(\.\.[/\\])+/, "");
    const file = join(webRoot, rel);
    if (file.startsWith(webRoot) && existsSync(file) && statSync(file).isFile()) return sendFile(req, res, file);
    return send(res, 404, { error: "not found" });
  } catch (e) {
    if (["MEMORY_PRESSURE", "WORKER_CRASHED", "RENDER_ADMISSION_UNAVAILABLE"].includes(String((e as NodeJS.ErrnoException).code)))
      return send(res, 409, { error: (e as Error).message, code: (e as NodeJS.ErrnoException).code });
    if (e instanceof ProductionError) {
      const conflict = ["PRODUCTION_TITLE_CONFLICT", "EPISODE_TITLE_CONFLICT", "SCENE_TITLE_CONFLICT",
        "SCENE_NUMBER_CONFLICT", "SCENE_EPISODE_CONFLICT", "PRODUCTION_EXISTS"].includes(e.code);
      return send(res, conflict ? 409 : 400, { error: e.message, code: e.code });
    }
    if (e instanceof ObservationError) return send(res, 400, { error: e.message, code: e.code });
    if(e instanceof InputError){const body=inputErrorBody(e);if(req.url?.startsWith("/api/agent")){body.error=agent.providers.redact(e);body.issues=body.issues.map(i=>({...i,message:agent.providers.redactText(i.message)}));}return send(res,400,body);}
    const status = (e as NodeJS.ErrnoException).code === "ENOENT" ? 404 : e instanceof InputError || req.url?.startsWith("/api/agent") ? 400 : 500;
    if (status === 500) console.error(e);
    return send(res, status, { error: req.url?.startsWith("/api/agent")?agent.providers.redact(e):(e as Error).message });
  }
});

/**
 * Migrate pre-checkpoint DWD batches into durable manifests without touching the GPU. IT#006 is
 * the motivating case: its parent entry and three child windows already exist, but the old code
 * kept the completed clips in memory only. Nothing is invented and no window is re-rendered.
 */
async function migrateDwdBatches() {
  const parents = history.list(undefined, 1000).filter((entry) => !entry.lineage?.parentEntry &&
    /^h3-dwd-/.test(entry.app) && history.children(entry.id).length);
  for (const parent of parents) {
    const directory = history.directory(parent.id);
    if (!directory || readManifest(directory)) continue;
    const children = history.children(parent.id).map((row) => dwdChildEntry(row));
    if (!children.length) continue;
    const manifest = await manifestFromChildren({
      parent: { id: parent.id, app: parent.app, created: parent.created, finished: parent.finished ?? undefined,
        status: parent.status, values: parent.values as Record<string, unknown>, render: parent.render as Record<string, unknown> | undefined,
        ...(parent.lineage ? { lineage: parent.lineage } : {}), outputs: parent.outputs as Array<{ file: string; type: string; node?: string }> },
      children,
      deps: { entryFor: (id) => { const row = history.entry(id); return row ? dwdChildEntry(row) : null; },
        fileOf: (row, file) => history.file(row.id, file), hashFile,
        probe: async (path) => { const m = await probe(path); return { width: m.width, height: m.height, fps: m.fps, duration: m.duration, audio: m.audio, format: m.format }; } },
      ...(parent.requestKey ? { requestKey: parent.requestKey } : {}),
    });
    const saved = writeManifest(directory, manifest);
    const row = history.entry(parent.id);
    if (row) history.setRender(row, { dwdBatch: batchSummary(saved) });
    const verified = saved.parts.filter((part) => part.state === "succeeded" || part.state === "reused").length;
    console.log(`[dwd] migrated batch ${parent.id}: ${verified}/${saved.parts.length} verified part(s)`);
  }
}

// runs that were still going when the server stopped are followed again
void inference.run("Recover existing backend jobs", () => history.resume(
  (jobId) => jobId.startsWith("rf-")
    ? Promise.reject(new Error("RIVERFLASH_JOB_INTERRUPTED: native RiverFlash jobs cannot be reattached after a server restart"))
    : getRunner().jobs().get(jobId),
  (entry) => entry.production ? productionJobTimeoutMs() : 60 * 60 * 1000,
)).catch(error => console.error("[recovery]", error)).finally(() => {
  // Autonomous drafts resume after their History jobs are reattached, never before.
  try {
    if (process.env.COMFY_BASE_URL) {
      const { resumed } = studio().reconcile();
      if (resumed.length) console.log(`[studio] resumed ${resumed.length} autonomous draft(s)`);
    }
  } catch (error) { console.error("[studio] reconcile", error); }
});

// Pre-checkpoint batches get a durable manifest before anyone inspects or resumes them.
void migrateDwdBatches().catch((error) => console.error("[dwd] migration", error));

// A durable run must never be left abandoned: a drive that died with a restart, a lost task or a
// frozen process is picked up again within a minute. reconcile() only starts runs that are not
// already in flight, so this is safe to call repeatedly.
setInterval(() => {
  try {
    if (!process.env.COMFY_BASE_URL) return;
    const { resumed } = studio().reconcile();
    if (resumed.length) console.log(`[studio] watchdog resumed ${resumed.length} abandoned draft(s)`);
  } catch (error) { console.error("[studio] watchdog", (error as Error).message); }
}, 60_000).unref?.();

const port = Number(process.env.PORT ?? 3000);
server.listen(port, host, () => console.log(`riverfield on http://${host}:${port} (${apps.length} apps)`
  + (guard.passcode ? " · passcode required" : "") + (guard.maxRunsPerDay ? ` · ${guard.maxRunsPerDay} runs a day` : "")));

let closing=false;
async function shutdown(){if(closing)return;closing=true;server.close();for(const controller of nativeLoads)controller.abort();native.cancelLoading();try{await closeAllRiverFlashJobs();await agent.close();}finally{await native.close();process.exit(0);}}
process.once("SIGTERM",()=>void shutdown());process.once("SIGINT",()=>void shutdown());
