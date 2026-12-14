// Autonomous Studio orchestrator.
//
// One commissioning call resolves the production, writes a shootable screenplay, compiles native
// H3 prompts with canonical identities, renders scene by scene, observes and evaluates each scene,
// repairs what is recoverable, assembles the episode and delivers it. The durable ProductionRun is
// the state machine; this module is the controller that advances it.
import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import type { App } from "./registry.ts";
import { currentVideoApp } from "./retired-apps.ts";
import type { ProductionRun, ProductionRunScene, ProductionSnapshot } from "./production-types.ts";
import type { ProductionStore } from "./production-store.ts";
import type { FileValue, Runner, Values } from "./runner.ts";
import { ProductionRunEngine, nativeClipTechnicalErrors, sceneRenderCount, type AutonomyVerdict, type RunAdapters, type RunContext } from "./production-run.ts";
import { buildRunQaExpectations, evaluateObservationReport, type RunQaResult } from "./run-qa.ts";
import { archiveProductionOutputs } from "./production-output.ts";
import { declaresOriginalProduction, ensureIdentityBlocks, identityName, loadCharacterLibrary, resolveCast, resolveFranchise, resolveProduction, segmentIdentities, type CharacterLibrary } from "./studio-identity.ts";
import { groupShotsIntoWindows, planActs, scaffoldScenes, slugifyTitle, validateScreenplay } from "./studio-plan.ts";
import { StudioWriter, STUDIO_WRITER_SYSTEM, STUDIO_ART_DIRECTOR_SYSTEM, type StudioComplete } from "./studio-writer.ts";
import type { LocalStudioComplete, LocalStudioText } from "./local-studio.ts";
import { PRODUCTION_DESIGN_SYSTEM, bindSetting, designPrompt, parseProductionDesign, normalizeEntityKey, isPlaceholderIdentity, settingMatchesLocation, type StudioDesign } from "./studio-design.ts";
import { adjudicateDesignFindings, applyDesignPatches, blockingDesignFindings, designPatchPrompt, designQaPrompt, designRegressionFindings, designRepairPrompt, deterministicDesignFindings, deterministicDesignPatches, mergeDesignFindings, parseDesignPatches, parseDesignQa, type DesignFinding, type DesignQaReport } from "./studio-design-qa.ts";
import { studioTextTasks } from "./studio-text-tasks.ts";
import { PACING_VERSION } from "./pacing.ts";
import { compileScene, studioSceneCompileKey, type WindowCheckpoint } from "./studio-compile.ts";
import { productionMediaRoots, resolveMediaPath } from "./production-media.ts";
import { resolveNativeWriter } from "./workspace-writer.ts";
import { NATIVE_CREATIVE_SYSTEM, NATIVE_IDENTITY_SYSTEM, NATIVE_PROMPT_GENERATOR, explicitCharacterLimits, nativeH3FrameCount, nativeIdentityAuthority, nativeIdentityPrompt, nativePlanPrompt, nativePromptKey, nativePromptProblems, nativeReferenceRole, nativeReferenceView, parseNativeIdentities, parseNativePlan, validateNativeCharacterLimits, type NativeClip, type NativeIdentityDefinition, type NativePlan } from "./studio-native.ts";
import { canonicalAppearanceText, referenceEligibility } from "./studio-reference-plan.ts";
import { bindStudioShots, coerceInserts, demoteNarrators, isVoiceKey, normalizeBeatContract, shotDialogueQa } from "./studio-shot-contract.ts";
import { matchingSettingBlock, referenceSelection, sceneReferences, shotReferenceSlots, type SceneReferences } from "./studio-references.ts";
import { nativeDependencyGraph, type NativeClipDependency } from "./studio-dependencies.ts";
import { analyzeNativePrompt, nativePromptReceipt, type NativeManifestReference, type NativePromptIssue } from "./native-prompt-contract.ts";
import { auditNativeProductionReadiness } from "./studio-readiness.ts";
import { classifyStudioFailure } from "./studio-failure.ts";
import { reviewStudioShots } from "./studio-shot-vision.ts";
import {
  STUDIO_VERSION, type StudioCompileProgress, type StudioOptions, type StudioReceipt, type StudioScenePlan, type StudioStage, type StudioState,
} from "./studio-types.ts";

const now = () => new Date().toISOString();
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const clean = (value: string) => value.replace(/\s+/g, " ").trim();
const DEFAULT_DURATION = 180;

export type StudioDependencies = {
  store: ProductionStore;
  runner: Runner;
  apps: ReadonlyMap<string, App>;
  outDir: string;
  /** Native writer app id (defaults to the dedicated studio writer). */
  writerApp?: string;
  /** Native Halogen completion for the Studio writer family, resolved at execution time. */
  localComplete?: LocalStudioComplete;
  /** Native Halogen completion for arbitrary exact system/user tasks (style, H3 prompts, QA). */
  localText?: LocalStudioText;
  /** Test/offline escape hatch only. The production server never sets it. */
  allowLegacyText?: boolean;
  /** Test hook for the transient retry backoff. Production uses (attempt) * 10s. */
  retryDelay?: (attempt: number) => number;
  enhancerApp?: string;
  /** Installed H3 writer checkpoints, tried in order. */
  enhancerModels?: string[];
  /** Optional injection for tests. */
  library?: CharacterLibrary;
  /** In-memory History lookup for QA evidence; omit to fetch through the HTTP API. */
  historyEntry?: (runId: string) => any;
  /** The live render/observation/validation adapters, with the studio QA gate attached. */
  liveAdapters?: (decide: (context: RunContext) => Promise<AutonomyVerdict>) => RunAdapters;
  concatMany?: (paths: string[], plannedFrames?: number[]) => Promise<{ id: string; outputs: Array<{ file: string; path: string; type: string; metadata?: Record<string, unknown> }> }>;
  /** CPU re-encode fallback for a short chain whose streams do not match exactly. */
  concatFallback?: (paths: string[]) => Promise<{ id: string; outputs: Array<{ file: string; path: string; type: string; metadata?: Record<string, unknown> }> }>;
  masterAudio?: (path: string) => ReturnType<NonNullable<StudioDependencies["concatMany"]>>;
  archive?: typeof archiveProductionOutputs;
  log?: (message: string) => void;
  /** Tests can commission without starting the background driver. */
  autoStart?: boolean;
};

export type CommissionInput = {
  brief: string;
  durationSeconds?: number;
  title?: string;
  episodeTitle?: string;
  options?: Partial<StudioOptions>;
  commandKey?: string;
  productionId?: string;
};

const DEFAULT_OPTIONS: StudioOptions = {
  profile: "build",
  productionConfirmed: false,
  textTasks: false,
  app: "h3-dwd-director",
  resolution: "",
  language: "English",
  aspect: "16:9",
  style: "",
  tone: "",
  audience: "",
  pureT2V: false,
  seed: 0,
  maxRendersPerScene: 3,
  maxTotalRenders: 400,
  wallClockMinutes: 24 * 60,
  reviewCheckpoints: false,
  references: [],
  creative: "legacy",
};

export function studioOptions(overrides: Partial<StudioOptions> = {}): StudioOptions {
  const merged = { ...DEFAULT_OPTIONS, ...overrides };
  return {
    ...merged,
    // An explicit caller may still name a parked engine: render with its DWD replacement.
    app: currentVideoApp(merged.app),
    resolution: merged.resolution === "2k" || merged.resolution === "1080p" || merged.resolution === "720p" ? merged.resolution : "",
    profile: merged.profile === "production" && merged.productionConfirmed === true ? "production" : "build",
    pureT2V: merged.pureT2V === true,
    maxRendersPerScene: clamp(Math.round(merged.maxRendersPerScene), 1, 8),
    maxTotalRenders: clamp(Math.round(merged.maxTotalRenders), 1, 2000),
    wallClockMinutes: clamp(Number(merged.wallClockMinutes) || DEFAULT_OPTIONS.wallClockMinutes, 5, 60 * 24 * 30),
    references: Array.isArray(merged.references) ? merged.references.slice(0, 12) : [],
    seed: Number.isSafeInteger(merged.seed) && merged.seed >= 0 ? merged.seed : 0,
    creative: merged.creative === "native" ? "native" : "legacy",
    ...(Number.isInteger(merged.maxVisibleCharacters) && Number(merged.maxVisibleCharacters) >= 1
      ? { maxVisibleCharacters: clamp(Number(merged.maxVisibleCharacters), 1, 12) } : {}),
    ...(Number.isInteger(merged.maxSpeakingCharacters) && Number(merged.maxSpeakingCharacters) >= 1
      ? { maxSpeakingCharacters: clamp(Number(merged.maxSpeakingCharacters), 1, 12) } : {}),
  };
}

const STUDIO_PRESETS = {
  "720p": { preset: "RTX 3090 / 24GB Fast 720p (1280x704 <- 640x352)", width: 1280, height: 704 },
  "1080p": { preset: "RTX 3090 / 24GB Landscape 1080p (1920x1088 <- 1024x576)", width: 1920, height: 1088 },
  "2k": { preset: "Landscape 2K (2560x1440 <- 1344x768)", width: 2560, height: 1440 },
} as const;

/** The exact DWD mode + preset a studio tier runs: draft 2+1/720p, production 3+1/1080p, 2k on request. */
export function studioRenderTier(options: Pick<StudioOptions, "profile" | "resolution">) {
  const production = options.profile === "production";
  const resolution = options.resolution === "2k" || options.resolution === "1080p" || options.resolution === "720p"
    ? options.resolution : production ? "1080p" : "720p";
  const preset = STUDIO_PRESETS[resolution];
  return {
    mode: production ? "3+1 Cinema (4 steps — Max Quality)" : "2+1 Fast (3 steps — Recommended)",
    preset: preset.preset, resolution,
    width: preset.width, height: preset.height,
    megapixels: Math.round(preset.width * preset.height / 1048576 * 100) / 100,
    schedule: production ? "3+1" : "2+1",
    steps: production ? 3 : 2,
    upscale_steps: 1,
  };
}

/** A network hiccup is not a creative decision: retry it instead of parking the run. */
const TRANSIENT_STUDIO_ERROR = /fetch failed|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|HTTP 50[234]|timed? ?out|network/i;

export function deriveStyle(brief: string, franchise: string | undefined, requested: string) {
  if (requested.trim()) return requested.trim();
  const subject = `${brief} ${franchise ?? ""}`;
  // A paper-cutout franchise must never be given the generic live-action default: the derived
  // style is written into every prompt and the identity composer then rejects it as a conflict.
  if (/anime|animation|cartoon|paper[- ]?cut|south[- ]?park|2d|stop[- ]?motion/i.test(subject))
    return "2D-animated, construction-paper characters, flat matte backgrounds, thick black outlines, cinematic staging";
  // The medium words decide, not "inspired by": a near-future live-action brief must not become
  // an illustration just because it names an inspiration. Paintings/illustration still do.
  if (/black[ -]?mirror|near[- ]future|dystopi/i.test(subject))
    return "live-action near-future anthology, cool desaturated palette, grounded technology, cinematic 16:9";
  if (/paint|illustrat|airbrush|cel[- ]?shad|pixel art|watercolou?r|comic|manga|graphic novel/i.test(subject))
    return "2D illustrated animation, painterly flat colour fields, drawn edges, cinematic staging";
  if (/sitcom|comedy/i.test(brief)) return "live-action sitcom, multicam coverage, warm practical lighting, 16:9";
  if (/noir|thriller/i.test(brief)) return "live-action cinematic, high-contrast lighting, 2.39:1 framing";
  return "live-action cinematic, natural lighting, 16:9";
}

function deriveTone(brief: string) {
  if (/hilarious|comedy|funny|sitcom/i.test(brief)) return "sharp comedy with real stakes and a warm heart";
  if (/dark|thriller|noir|tense/i.test(brief)) return "tense, grounded, visually controlled";
  if (/family|heartwarming/i.test(brief)) return "warm, human, hopeful";
  return "grounded, cinematic, emotionally specific";
}

const durationOf = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 3 ? Math.min(36_000, Math.round(n)) : DEFAULT_DURATION;
};

const receiptStatus = (run: ProductionRun): StudioReceipt["status"] => {
  if (run.studio?.progress.stage === "needs_attention") return "needs_attention";
  if (run.status === "completed") {
    if (run.studio?.delivery) return "completed";
    return "running";
  }
  if (run.status === "canceled") return "canceled";
  if (run.status === "awaiting_human" || run.status === "paused" || run.status === "failed") return "needs_attention";
  if (run.status === "prepared") return "queued";
  return "running";
};

/** Stages that still need the Studio's own writing/design/compile work before rendering. */
const PREPARE_STAGES = new Set(["design", "write", "plan", "compile"]);

const episodeSlugOf = (studio: Pick<StudioState, "episodeId" | "episodeNumber">): string => {
  const fromId = /e(\d+)$/.exec(studio.episodeId ?? "")?.[1];
  const number = studio.episodeNumber ?? Number(fromId) ?? 1;
  return `e${String(Number.isInteger(number) && number > 0 ? number : 1).padStart(2, "0")}`;
};

const cleanRecoveryReason = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);

export class StudioService {
  private readonly deps: StudioDependencies;
  private readonly active = new Map<string, Promise<void>>();
  private readonly transientRetries = new Map<string, number>();
  private readonly paused = new Set<string>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly library: CharacterLibrary;
  private readonly recoveryInFlight = new Set<string>();

  constructor(deps: StudioDependencies) {
    this.deps = deps;
    this.library = deps.library ?? loadCharacterLibrary(deps.outDir);
  }

  private log(message: string) { this.deps.log?.(message); }
  private run(productionId: string, runId: string): ProductionRun {
    const run = this.deps.store.snapshot(productionId).productionRuns?.[runId];
    if (!run?.studio) throw new Error(`Unknown studio run ${runId}`);
    return run;
  }
  private patch(studio: StudioState, runId: string, patch: Partial<StudioState>, reason: string) {
    const productionId = studio.productionId;
    const run = this.run(productionId, runId);
    // Receipts are appended by recordIntelligence while a writer/observer call is in flight, so
    // a checkpoint built from an older studio snapshot must not drop them.
    const live = run.studio;
    const next = { ...studio, ...patch,
      ...(patch.intelligence ? {} : { intelligence: live?.intelligence ?? studio.intelligence }),
      updatedAt: now() };
    this.deps.store.updateProductionRun(productionId, runId, { studio: next }, { kind: "agent", id: "studio" }, `studio:${runId}:${reason}:${run.revision}`);
    return next;
  }
  private progress(studio: StudioState, run: ProductionRun, stage: StudioStage, message?: string): StudioState["progress"] {
    const approved = run.scenePlan.filter((scene) => scene.status === "approved").length;
    return {
      stage, sceneIndex: Math.min(run.currentSceneIndex, Math.max(0, run.scenePlan.length - 1)),
      scenesTotal: run.scenePlan.length, completedScenes: approved,
      percent: run.scenePlan.length ? Math.round((approved / run.scenePlan.length) * 100) : 0,
      ...(message ? { message } : {}), updatedAt: now(),
    };
  }

  /** Pause is a hard gate, not a status hint: it aborts the in-flight intelligence request and
   *  every later task checks it before submitting anything or writing a checkpoint. */
  private signalFor(studio: StudioState): AbortSignal {
    const existing = this.aborts.get(studio.studioId);
    if (existing) return existing.signal;
    const controller = new AbortController();
    this.aborts.set(studio.studioId, controller);
    return controller.signal;
  }

  private assertActive(studio: StudioState): void {
    if (this.paused.has(studio.studioId))
      throw new Error("STUDIO_PAUSED: the Studio was paused; no further intelligence task or checkpoint transition is allowed.");
    const run = this.run(studio.productionId, studio.studioId);
    if (["paused", "canceled", "failed"].includes(run.status))
      throw new Error(`STUDIO_${run.status.toUpperCase()}: the Studio is not running; the intelligence task was not submitted.`);
  }

  private recordIntelligence(studio: StudioState, receipt: import("./studio-intelligence.ts").StudioIntelligenceReceipt): void {
    let current: StudioState;
    try { current = this.run(studio.productionId, studio.studioId).studio!; } catch { return; }
    this.patch(current, studio.studioId, {
      intelligence: [...(current.intelligence ?? []), receipt].slice(-200),
    }, `intelligence:${receipt.task}`);
  }

  /** Register a commission durably. It does not render: the driver writes, compiles and renders. */
  commission(input: CommissionInput): StudioReceipt {
    if (input.commandKey) {
      const existing = this.list().find((row) => {
        const run = this.deps.store.snapshot(row.productionId).productionRuns?.[row.runId];
        return run?.studio?.commandKey === input.commandKey;
      });
      if (existing) {
        const run = this.deps.store.snapshot(existing.productionId).productionRuns?.[existing.runId];
        if (run) return this.receipt(run);
      }
    }
    const brief = clean(input.brief);
    if (!brief || brief.length < 8) throw new Error("A studio commission needs a creative brief of at least a few words.");
    if (brief.length > 64000) throw new Error("The brief is limited to 64,000 characters.");
    const durationSeconds = durationOf(input.durationSeconds);
    const options = studioOptions(input.options);
    // A structured limit in the commission prose is a real user constraint, not a style hint.
    // It is carried in options so every native planning step validates the same number.
    const limits = explicitCharacterLimits(brief);
    if (options.maxVisibleCharacters === undefined && limits.visible) options.maxVisibleCharacters = limits.visible;
    if (options.maxSpeakingCharacters === undefined && limits.speaking) options.maxSpeakingCharacters = limits.speaking;
    if (options.references.length && input.options?.pureT2V === undefined) options.pureT2V = false;
    // T2V is only a user decision. A harness cannot switch to pure text-to-video to escape a
    // missing reference: without an explicit request in the brief, the commission stays Ref2VA.
    const pureT2VRequested = options.pureT2V;
    if (options.pureT2V && !/\b(?:text[- ]to[- ]video|t2v|pure t2v|without (?:any )?references?|no references?)\b/i.test(brief))
      options.pureT2V = false;
    const productions = this.deps.store.list().map((row) => ({ id: row.id, title: row.title, logline: row.logline }));
    // An explicit production ID is authoritative. Its title (or its previous franchise identity)
    // must never be replaced by a lower-confidence textual guess from dialogue or another title.
    let franchise: ReturnType<typeof resolveFranchise>;
    if (input.productionId) {
      const explicit = this.deps.store.snapshot(input.productionId);
      const previous = Object.values(explicit.productionRuns ?? {}).map((row) => row.studio?.identity?.franchise).filter(Boolean).at(-1);
      const known = [explicit.production.title, previous].find((name) => name && this.library.characters.some((character) => character.franchise === name));
      franchise = known
        ? { franchise: known, characters: this.library.characters.filter((character) => character.franchise === known), score: 20, productionId: input.productionId }
        : { characters: [], score: 0 };
    } else {
      franchise = resolveFranchise(brief, this.library, productions);
    }
    const identity = resolveProduction(this.deps.store, {
      brief, ...(input.title || franchise.franchise ? { title: input.title || franchise.franchise } : {}),
      ...(input.episodeTitle ? { episodeTitle: input.episodeTitle } : {}),
      ...(franchise.franchise ? { franchise: franchise.franchise } : {}),
      // An explicit production id wins. Otherwise a franchise that already owns a production
      // continues that production instead of creating a same-named duplicate.
      ...(input.productionId ? { existingProductionId: input.productionId }
        : franchise.productionId ? { existingProductionId: franchise.productionId } : {}),
      style: options.style,
      ...(input.commandKey ? { commandKey: input.commandKey } : {}),
    });
      const snapshot = this.deps.store.snapshot(identity.productionId);
    const castResolution = resolveCast({ brief, ...(franchise.franchise ? { franchise: franchise.franchise } : {}), library: this.library, snapshot });
    if (!castResolution.cast.length && franchise.franchise) {
      // The franchise exists but every tested character is unusable: the writer invents an original cast.
      this.log(`studio: franchise ${franchise.franchise} has no tested cast; writing original characters`);
    }
    // The production's canonical STYLE block wins over a derived default: it is the text the
    // identity composer injects, and a different options.style is a guaranteed STYLE_CONFLICT.
    const canonical = Object.values(snapshot.lockedBlocks ?? {}).find((block) =>
      block.kind === "STYLE" && !!block.text?.trim());
    // A new production has no canonical style yet: an explicit override wins, otherwise the art
    // director task writes the medium from the commission before the outline (see prepare).
    const style = options.style.trim() || canonical?.text.trim() || "";
    options.style = style;
    const identityState = ensureIdentityBlocks(this.deps.store, {
      productionId: identity.productionId, episodeId: identity.episodeId,
      cast: castResolution.cast, style, settings: [],
    });
    if (franchise.franchise) identityState.franchise = franchise.franchise;
    const scaffold = planActs(durationSeconds);
    const produced = slugifyTitle(identity.title);
    const episodeSlug = `e${String(identity.episodeNumber).padStart(2, "0")}`;
    // The native path replaces this bootstrap scene with the creative clip plan. One placeholder
    // satisfies the durable run contract; the legacy path keeps its scaffold.
    const placeholders = options.creative === "native"
      ? [{ id: `${produced}-${episodeSlug}-sc001`, number: 1, act: 1, title: "Native clip plan", targetSeconds: durationSeconds }]
      : scaffoldScenes(scaffold, { productionSlug: produced, episodeSlug });
    const scenePlans: StudioScenePlan[] = placeholders.map((scene, index) => ({
      id: scene.id, number: scene.number, act: scene.act, title: scene.title,
      location: "", characters: castResolution.cast.slice(0, 2).map((row) => row.key),
      synopsis: "", action: "", dialogue: [], shots: [], targetSeconds: scene.targetSeconds,
      transition: index === placeholders.length - 1 ? "end" : "cut", soundscape: "", music: "N/A", status: "planned",
    }));
    // Production-scoped scenes exist before the run so candidates and observations always have a home.
    const existing = new Set(this.deps.store.snapshot(identity.productionId).scenes.map((scene) => scene.id));
    for (const scene of scenePlans) {
      if (existing.has(scene.id)) continue;
      this.deps.store.createScene(identity.productionId, {
        id: scene.id, episodeId: identity.episodeId, number: scene.number, title: scene.title,
        characterIds: [], summary: "",
      }, { kind: "agent", id: "studio" }, `studio:scene:${scene.id}`);
    }
    const runId = `studio-${identity.productionId}-${Date.now().toString(36)}`;
    const runScenes: ProductionRunScene[] = scenePlans.map((scene) => this.runScene(identity.productionId, scene, options, identityState));
    const studio: StudioState = {
      version: STUDIO_VERSION, ...(options.textTasks ? { shotContract: 1 as const } : {}), studioId: runId, productionId: identity.productionId,
      seasonId: identity.seasonId, episodeId: identity.episodeId, episodeTitle: identity.episodeTitle, episodeNumber: identity.episodeNumber,
      title: identity.title, logline: brief, brief, requestedDurationSeconds: durationSeconds,
      provenance: franchise.franchise ? "franchise" : identity.created ? "original" : "existing",
      plannedDurationSeconds: scaffold.acts.reduce((sum, act) => sum + act.seconds, 0), options,
      identity: identityState, actCount: scaffold.actCount, scenes: scenePlans,
      scriptReview: { performed: false, issues: [], repairs: [], acts: scaffold.acts.map((act) => ({ index: act.index, title: act.title, scenes: act.sceneCount, seconds: act.seconds })), totalSeconds: 0 },
      qa: { status: "incomplete", scenes: scenePlans.length, accepted: 0, warnings: 0, failures: 0, unverified: 0, checksPerformed: [], checksNotPerformed: [] },
      limitations: [
        ...(input.options?.profile === "production" && options.productionConfirmed !== true
          ? ["Production was requested without production_confirmed; Build & Test (0.4 MP, 2 steps) was used."] : []),
        ...(pureT2VRequested && !options.pureT2V
          ? ["Pure T2V was requested without an explicit text-to-video brief; Ref2VA is used so every subject keeps its reference."] : []),
      ], unresolvedDefects: [],
      progress: { stage: "write", sceneIndex: 0, scenesTotal: scenePlans.length, completedScenes: 0, percent: 0, updatedAt: now() },
      ...(input.commandKey ? { commandKey: input.commandKey } : {}),
      createdAt: now(), updatedAt: now(),
    };
    this.deps.store.createProductionRun(identity.productionId, {
      id: runId, title: identity.episodeTitle, brief, profile: options.profile, seasonId: identity.seasonId, episodeId: identity.episodeId,
      scenePlan: runScenes, selectedApplications: [options.app], referenceAssets: [],
      renderConfig: { profile: options.profile, prompt_enhancer: false, conditioning: options.pureT2V ? "t2v" : "ref2va" },
      budget: {
        maxRendersPerScene: options.maxRendersPerScene, maxTotalRenders: options.maxTotalRenders,
        maxPromptEnhancements: options.maxTotalRenders, maxObservationJobs: options.maxTotalRenders,
        maxComparisonCalls: options.maxTotalRenders, maxSeniorReviewBatches: 0, wallClockMinutes: options.wallClockMinutes,
      },
    }, { kind: "agent", id: "studio" }, input.commandKey ? `studio:create:${input.commandKey}` : `studio:create:${runId}`);
    this.deps.store.updateProductionRun(identity.productionId, runId, { autonomy: "draft", studio, stage: "plan" },
      { kind: "agent", id: "studio" }, `studio:${runId}:commission`);
    const created = this.run(identity.productionId, runId);
    if (this.deps.autoStart !== false) void this.drive(created.productionId, runId).catch((error) => {
      this.log(`studio ${runId} driver failed: ${(error as Error).message}`);
    });
    return this.receipt(created);
  }

  private runScene(productionId: string, scene: StudioScenePlan, options: StudioOptions, identity: StudioState["identity"], refs: string[] = []): ProductionRunScene {
    void productionId; void identity;
    const tier = studioRenderTier(options);
    return {
      sceneId: scene.id, title: scene.title, objective: scene.synopsis || scene.action || scene.title,
      intendedEvents: scene.action ? [scene.action] : [], dialogueRequirements: scene.dialogue.map((line) => line.line),
      characterIds: scene.characters, locationIds: [], propIds: [], targetDurationSeconds: scene.targetSeconds,
      intendedTransition: scene.transition, selectedApp: options.app, profile: options.profile,
      referenceAssetIds: options.pureT2V ? [] : refs, renderConfig: {
        render_profile: options.profile, mode: tier.mode, resolution_preset: tier.preset, prompt_enhancer: false,
        ...(options.pureT2V ? { conditioning: "t2v", t2v: true } : { conditioning: "ref2va" }),
        ...(options.seed ? { seed: options.seed } : {}),
      },
      observationIds: [], continuityReviewIds: [], status: "planned", jobIds: [], attempts: 0, errors: [],
    };
  }

  receipt(run: ProductionRun): StudioReceipt {
    const studio = run.studio!;
    const status = receiptStatus(run);
    let stage = studio.progress.stage;
    if (status === "running") {
      const scene = run.scenePlan[run.currentSceneIndex];
      if (run.status === "completed") stage = "assemble";
      else if (scene?.status === "rendering") stage = "render";
      else if (scene?.status === "candidate_registered") stage = "observe";
      else if (scene?.status === "awaiting_human") stage = "qa";
    }
    return {
      studioId: studio.studioId, productionId: studio.productionId, episodeId: studio.episodeId, runId: run.id,
      status, stage, title: studio.episodeTitle ?? studio.title,
      requestedDurationSeconds: studio.requestedDurationSeconds,
      ...(studio.plannedDurationSeconds ? { plannedDurationSeconds: studio.plannedDurationSeconds } : {}),
      progress: (() => {
        const total = run.scenePlan.length || studio.progress.scenesTotal;
        const completed = run.scenePlan.filter((scene) => scene.status === "approved").length;
        return { completedScenes: completed, scenesTotal: total,
          percent: total ? Math.round((completed / total) * 100) : studio.progress.percent };
      })(),
      ...(studio.delivery ? { delivery: { video: studio.delivery.video, actualDurationSeconds: studio.delivery.actualDurationSeconds, qa: studio.delivery.qa,
        verification: studio.delivery.verification ?? (studio.delivery.qa?.status === "pass" ? "verified" as const : "unverified" as const),
        verdict: studio.delivery.verdict ?? (studio.delivery.qa?.status === "pass" ? "completed_verified" as const : "completed_unverified" as const) } } : {}),
      next: status === "completed" || status === "canceled" ? [] : status === "needs_attention" || status === "paused"
        ? ["Read studio_status, fix the recorded defect or call studio_control resume"]
        : ["Poll studio_status for render progress or the next harness text task"],
    };
  }

  status(studioId: string, productionId?: string) {
    const run = productionId ? this.run(productionId, studioId)
      : this.findRun((row) => row.studio?.studioId === studioId);
    const studio = run.studio!;
    return {
      ...this.receipt(run),
      scenes: studio.scenes.map((scene) => ({
        id: scene.id, number: scene.number, act: scene.act, title: scene.title, status: scene.status,
        seconds: scene.shots.at(-1)?.endSeconds ?? scene.windowSeconds?.reduce((sum, value) => sum + value, 0) ?? scene.targetSeconds,
        ...(studio.shotContract ? { shots: scene.shots.map(({ id, size, camera, cast, speaker, maxHeadHeightPct, startSeconds, endSeconds }) => ({
          id, size, camera, cast, speaker, maxHeadHeightPct, startSeconds, endSeconds,
        })) } : {}),
        ...(scene.qa ? { qa: scene.qa.status, findings: scene.qa.findings.slice(0, 4), blockingFindings: scene.qa.blockingFindings,
          matchedLines: scene.qa.matchedLines, intendedLines: scene.qa.intendedLines, maxHeadHeightPct: scene.qa.maxHeadHeightPct } : {}),
        ...(scene.warnings?.length ? { warnings: scene.warnings.slice(0, 4) } : {}),
        ...(scene.promptState ? { promptState: scene.promptState } : {}),
        ...(scene.promptRevision ? { promptRevision: scene.promptRevision } : {}),
        ...(scene.promptInvalidation ? { promptInvalidation: scene.promptInvalidation } : {}),
        ...(scene.rawPromptHash ? { rawPromptHash: scene.rawPromptHash } : {}),
        ...(scene.effectivePromptHash ? { effectivePromptHash: scene.effectivePromptHash } : {}),
        ...(scene.promptValidation ? { promptValidation: { ok: scene.promptValidation.ok,
          issues: scene.promptValidation.issues.slice(0, 8),
          normalization: scene.promptValidation.normalization } } : {}),
      })),
      qa: studio.qa,
      intelligence: studio.intelligence ?? [],
      creative: studio.options.creative,
      ...(studio.creativePlan ? { creativePlan: studio.creativePlan } : {}),
      ...(studio.recovery ? { recovery: studio.recovery } : {}),
      ...(studio.compile ? { compile: studio.compile } : {}),
      ...(studio.design ? { design: studio.design } : {}),
      ...(studio.designQa ? { designQa: studio.designQa } : {}),
      limitations: studio.limitations,
      unresolvedDefects: studio.unresolvedDefects,
      // A completed delivery has no active blocker. Historical errors stay visible as resolved
      // evidence instead of being mistaken for a current failure.
      activeBlockers: run.status === "completed" ? []
        : (["paused", "failed", "awaiting_human"].includes(run.status) && run.errors.length ? [run.errors.at(-1)!] : []),
      resolvedErrors: [...new Set([...(studio.resolvedErrors ?? []), ...(run.status === "completed" ? run.errors : [])])],
      blockingFindings: studio.scenes.flatMap(scene => scene.qa?.blockingFindings ?? []),
      identity: { approval: studio.identity.approval, cast: studio.identity.cast.map((row) => ({ key: row.key, name: row.name, source: row.source })) },
      scriptReview: studio.scriptReview,
      ...(studio.progress.stage === "needs_attention" || run.status === "paused" && run.errors.length ? {
        error: studio.progress.stage === "needs_attention" ? studio.progress.message ?? run.errors.at(-1) : run.errors.at(-1),
        failure_code: classifyStudioFailure(run.errors.at(-1)),
      } : {}),
    };
  }

  private findRun(predicate: (run: ProductionRun) => boolean): ProductionRun {
    for (const production of this.deps.store.list()) {
      const snap = this.deps.store.snapshot(production.id);
      for (const run of Object.values(snap.productionRuns ?? {})) if (run.studio && predicate(run)) return run;
    }
    throw new Error("Unknown studio production.");
  }

  delivery(studioId: string, productionId?: string) {
    const run = productionId ? this.run(productionId, studioId) : this.findRun((row) => row.studio?.studioId === studioId);
    if (!run.studio?.delivery) throw new Error(`Studio ${studioId} has not delivered a video yet (status ${run.status}).`);
    const delivery = run.studio.delivery;
    // Older receipts predate the explicit verdict; derive it from the recorded QA instead of
    // reporting a completed-but-unlabelled cut.
    const verified = delivery.qa?.status === "pass";
    return { ...delivery, verification: delivery.verification ?? (verified ? "verified" as const : "unverified" as const),
      verdict: delivery.verdict ?? (verified ? "completed_verified" as const : "completed_unverified" as const) };
  }

  list(): StudioReceipt[] {
    const rows: StudioReceipt[] = [];
    for (const production of this.deps.store.list()) {
      const snapshot = this.deps.store.snapshot(production.id);
      for (const run of Object.values(snapshot.productionRuns ?? {})) if (run.studio) rows.push(this.receipt(run));
    }
    return rows.sort((a, b) => b.studioId.localeCompare(a.studioId));
  }

  async control(studioId: string, productionId: string | undefined, action: "pause" | "resume" | "cancel") {
    const run = productionId ? this.run(productionId, studioId) : this.findRun((row) => row.studio?.studioId === studioId);
    productionId = run.productionId;
    const engine = this.engineFor(run.studio!);
    if (action === "pause") {
      this.paused.add(studioId);
      this.aborts.get(studioId)?.abort(new Error("STUDIO_PAUSED: the Studio was paused."));
      await engine.pause(productionId, studioId);
      studioTextTasks.cancelRender(studioId);
      studioTextTasks.cancelProduction(productionId, studioId);
    }
    else if (action === "cancel") {
      this.paused.delete(studioId);
      this.aborts.get(studioId)?.abort(new Error("STUDIO_CANCELED: the Studio was canceled."));
      await engine.cancel(productionId, studioId);
      studioTextTasks.cancelProduction(productionId, studioId);
    }
    else {
      this.paused.delete(studioId);
      this.aborts.delete(studioId);
      // A native render must pass the same deterministic readiness audit the HTTP endpoint uses
      // before a GPU reservation is even considered. This also protects a production that was
      // compiled before the contract existed.
      const hasPreparedNativePrompts = run.scenePlan.some((scene) => Boolean(scene.renderConfig?.global_prompt))
        || (run.studio?.scenes ?? []).some((scene) => scene.status === "compiled" || scene.status === "accepted");
      if (run.studio?.options.creative === "native" && hasPreparedNativePrompts
          && ["render", "awaiting_human"].includes(String(run.stage ?? "")) && run.scenePlan.length) {
        const readiness = auditNativeProductionReadiness({
          snapshot: this.deps.store.snapshot(productionId), run, apps: this.deps.apps,
        });
        if (!readiness.ok) {
          const detail = readiness.clips.filter((clip) => !clip.ok)
            .map((clip) => `clip ${clip.index + 1} (${clip.title}): ${clip.issues.map((issue) => issue.message).join("; ")}`)
            .join(" || ");
          this.deps.store.updateProductionRun(productionId, studioId, {
            status: "paused", stage: "awaiting_human",
            errors: [...new Set([...run.errors, `NATIVE_RENDER_READINESS_FAILED: ${detail}`])],
          }, { kind: "agent", id: "studio" }, `studio:${studioId}:resume-readiness:${run.revision}`);
          throw new Error(`NATIVE_RENDER_READINESS_FAILED: ${detail}`);
        }
      }
      // A failure before the first render is a setup problem (a missing reference, an unreachable
      // place): the harness creates the assets and resumes. Only a rendered scene waiting for a
      // decision needs studio_revise.
      const rendersStarted = run.jobs.some((job) => job.kind === "render") ||
        run.scenePlan.some((scene) => (scene.attempts ?? 0) > 0 || !!scene.candidateId ||
          ["rendering", "candidate_registered", "observed", "validated", "awaiting_human", "approved", "rejected"].includes(scene.status));
      const lastError = (run.errors ?? []).at(-1);
      if (["awaiting_human", "failed"].includes(run.status) && rendersStarted && lastError &&
          !TRANSIENT_STUDIO_ERROR.test(String(lastError)))
        throw new Error(`This autonomous draft needs a decision: ${lastError}. Call studio_revise with notes, then resume.`);
      const resume = async () => {
        await this.active.get(studioId)?.catch(() => {});
        let current = this.run(run.productionId, studioId);
        let saved = current.studio!;
        if (["paused", "prepared", "awaiting_human", "failed"].includes(current.status) && saved.progress.stage === "needs_attention" &&
            !current.jobs.some(job => job.kind === "render") && !saved.pendingRevision) {
          const snapshot = this.deps.store.snapshot(current.productionId);
          const refreshed = saved.shotContract && saved.identity.cast.length > 12
            ? ensureIdentityBlocks(this.deps.store, { productionId: current.productionId, episodeId: saved.episodeId,
              style: saved.identity.style, settings: saved.identity.settings,
              cast: resolveCast({ brief: saved.brief, franchise: saved.identity.franchise, library: this.library, snapshot }).cast })
            : saved.identity;
          // An explicitly original brief keeps its design cast. A stale library franchise left by
          // an older resolver must not follow it into the writer or the reference plan.
          const libraryCast = saved.identity.cast.some((row) => row.source === "character-library");
          const franchise = declaresOriginalProduction(saved.brief) && !libraryCast ? undefined : saved.identity.franchise;
          const studio = { ...saved, identity: { ...refreshed, ...(franchise ? { franchise } : { franchise: undefined }) } };
          const stage = studio.scenes.every(scene => scene.shots.length > 0) ? "compile" : "write";
          this.deps.store.updateProductionRun(current.productionId, current.id, {
            status: "prepared", stage: "plan",
            studio: { ...studio, progress: { ...studio.progress, stage, message: "Rechecking the screenplay before GPU admission" } },
          }, { kind: "agent", id: "studio" }, `studio:${studioId}:resume-preflight:${current.revision}`);
          current = this.run(run.productionId, studioId);
          saved = current.studio!;
        }
        // A pause issued while this resume waited for the previous task wins over the resume.
        if (this.paused.has(studioId)) return;
        // Writing/design/compile are not render work. Persist an active run before dispatching
        // any intelligence task; entering the render engine here would render an unwritten plan.
        if (PREPARE_STAGES.has(saved.progress.stage)) {
          if (current.status === "paused") {
            this.deps.store.updateProductionRun(current.productionId, current.id, {
              status: "running", stage: "plan",
              studio: { ...saved, progress: { ...saved.progress, message: "Resuming before writing the screenplay" } },
            }, { kind: "agent", id: "studio" }, `studio:${studioId}:resume-active:${current.revision}`);
            current = this.run(run.productionId, studioId);
          }
          await this.driveInner(run.productionId, studioId);
          return;
        }
        if (current.status === "paused" && !this.needsCompilationReplan(current.studio!, current)) {
          if (current.studio?.options.creative === "native") {
            current = this.ensureNativeRecovery(current);
            saved = current.studio!;
          }
          const scene = current.scenePlan[current.currentSceneIndex];
          const observationId = scene?.observationIds.at(-1);
          const job = current.jobs.findLast(item => item.sceneId === scene?.sceneId && item.kind === "observation");
          const report = observationId ? this.deps.store.snapshot(current.productionId).observations[observationId]?.report : undefined;
          if (current.studio?.options.textTasks && scene?.candidateId && job?.status === "succeeded" &&
              /Cannot safely release ComfyUI models|invalid JSON|OBSERVER_OUTPUT_INVALID/i.test(report?.failure?.message || "")) {
            this.deps.store.updateProductionRun(current.productionId, current.id, {
              scenePlan: current.scenePlan.map(item => item.sceneId === scene.sceneId
                ? { ...item, status: "candidate_registered" as const, observationIds: [] } : item),
              jobs: current.jobs.map(item => item.requestKey === job.requestKey ? { ...item, status: "submitted" as const } : item),
            }, { kind: "agent", id: "studio" }, `studio:${studioId}:resume-observation:${current.revision}`);
            current = this.run(run.productionId, studioId);
          }
          await engine.resume(run.productionId, studioId);
        }
        await this.driveInner(run.productionId, studioId);
      };
      // Register the resume as the run's active task so a concurrent studio_status/drive cannot
      // start a second resume and re-enter the same paused run.
      const task = resume().finally(() => { if (this.active.get(studioId) === task) this.active.delete(studioId); });
      this.active.set(studioId, task);
      void task.catch((error) => this.log(`studio resume failed: ${(error as Error).message}`));
    }
    return this.receipt(this.run(productionId, studioId));
  }

  /** Re-plan window lengths from the cached native prompts under the current pacing policy.
   *  It never calls the writer, renders, or starts the engine; the run is left paused before the
   *  GPU render so the operator can inspect the updated duration first. */
  async replan(studioId: string, productionId?: string) {
    const run = productionId ? this.run(productionId, studioId) : this.findRun((row) => row.studio?.studioId === studioId);
    if (run.status === "running") throw new Error("Pause the Studio before re-planning its compiled windows.");
    const studio = run.studio!;
    if (!studio.scenes.some((scene) => (scene.prompts?.length ?? 0) > 0))
      throw new Error("This Studio has no compiled native prompts to re-plan.");
    const actor = { kind: "agent" as const, id: "studio" };
    this.paused.delete(studioId);
    this.aborts.delete(studioId);
    this.deps.store.updateProductionRun(run.productionId, studioId, {
      status: "prepared", stage: "plan",
      studio: { ...studio, progress: { ...studio.progress, stage: "compile",
        message: "re-planning compiled windows with the current pacing policy", updatedAt: now() } },
    }, actor, `studio:${studioId}:replan:${run.revision}`);
    try {
      await this.prepare(run.productionId, studioId);
    } finally {
      const after = this.run(run.productionId, studioId);
      if (after.status === "prepared" || after.status === "running") {
        const seconds = after.studio!.plannedDurationSeconds ?? 0;
        this.deps.store.updateProductionRun(run.productionId, studioId, {
          status: "paused", stage: "awaiting_human", currentSceneIndex: 0,
          studio: { ...after.studio!, progress: { ...after.studio!.progress, stage: "render",
            message: `Re-planned ${seconds.toFixed(2)}s from cached native prompts; paused before rendering.`, updatedAt: now() } },
        }, actor, `studio:${studioId}:replan-pause:${after.revision}`);
      }
    }
    return this.receipt(this.run(run.productionId, studioId));
  }

  /** Recompile one rejected scene with a human/agent note, then resume the same durable run. */
  /** Recompile selected native clip prompts with the existing multimodal Ref2VA generator.
   *  Never enters video rendering. Accepted clips are immutable. A failed bounded attempt leaves
   *  the production paused with the raw failed revision and the previous prompt history intact. */
  async recompileNativeScenes(studioId: string, productionId: string | undefined, input: {
    sceneIds?: string[];
    failedOnly?: boolean;
    repairNotes?: string;
    dryRun?: boolean;
    maxAttempts?: number;
    resume?: boolean;
    commandKey?: string;
    onProgress?: (update: { phase: string; sceneId?: string; done: number; total: number; message: string; error?: string }) => void;
  } = {}) {
    const run = productionId ? this.run(productionId, studioId) : this.findRun((row) => row.studio?.studioId === studioId);
    const production = run.productionId;
    const studio = run.studio!;
    if (studio.options.creative !== "native") throw new Error("RECOMPILE_NATIVE_ONLY: targeted prompt recompilation is a native Studio operation.");
    if (!studio.creativePlan?.clips?.length) throw new Error("NATIVE_CREATIVE_PLAN_MISSING: the persisted clip plan is required.");
    if (run.status === "running") throw new Error("RECOMPILE_REQUIRES_PAUSE: pause the Studio before recompiling prompts.");
    const pending = run.jobs.filter((job) => job.kind === "render" && (job.status === "reserved" || job.status === "submitted"));
    if (pending.length) throw new Error("RECOMPILE_RESERVATION_PENDING: reconcile the existing render reservation before recompiling prompts.");
    const requested = input.sceneIds?.length
      ? [...new Set(input.sceneIds)]
      : studio.scenes.filter((scene) => scene.status !== "accepted"
        && (scene.promptState === "failed" || scene.promptState === "stale"
          || (input.failedOnly !== false && !scene.promptValidation?.ok))).map((scene) => scene.id);
    if (!requested.length) {
      const readiness = auditNativeProductionReadiness({ snapshot: this.deps.store.snapshot(production), run, apps: this.deps.apps });
      return { ok: readiness.ok, dryRun: input.dryRun !== false, studioId, runId: run.id, recompiledSceneIds: [], attempts: 0,
        promptHashes: {}, readiness, note: "No native prompt requires recompilation." };
    }
    const indexes = requested.map((sceneId) => studio.scenes.findIndex((scene) => scene.id === sceneId));
    if (indexes.some((index) => index < 0)) throw new Error(`UNKNOWN_NATIVE_SCENE: ${requested[indexes.findIndex((index) => index < 0)]}`);
    for (const index of indexes) {
      if (studio.scenes[index].status === "accepted" || run.scenePlan[index]?.status === "approved")
        throw new Error(`ACCEPTED_CLIP_IMMUTABLE: ${studio.scenes[index].id} is already accepted and cannot be recompiled.`);
      if (index >= studio.creativePlan.clips.length) throw new Error(`NATIVE_CLIP_MISSING: no persisted creative clip for ${studio.scenes[index].id}.`);
    }
    const maxAttempts = Math.max(1, Math.min(3, Math.round(input.maxAttempts ?? Math.max(1, studio.recovery?.maxAttempts ?? 2))));
    const commandKey = input.commandKey ?? createHash("sha256").update(JSON.stringify({
      studioId, runId: run.id, requested, revision: run.revision, notes: input.repairNotes ?? "", maxAttempts,
    })).digest("hex");
    const snapshot = this.deps.store.snapshot(production);
    if (input.dryRun !== false) {
      const readiness = auditNativeProductionReadiness({ snapshot, run, apps: this.deps.apps });
      return {
        ok: false, dryRun: true, studioId, runId: run.id,
        scenes: indexes.map((index) => {
          const scene = studio.scenes[index];
          const runScene = run.scenePlan[index];
          const current = scene.rawPrompt ?? scene.prompts?.[0] ?? "";
          const manifest = (runScene.renderConfig?.native_prompt_contract as { manifest?: NativeManifestReference[] } | undefined)?.manifest
            ?? (runScene.renderConfig?.reference_manifest as NativeManifestReference[] | undefined)
            ?? scene.promptValidation?.manifest ?? [];
          const analysis = analyzeNativePrompt(current, manifest, { allowStandalonePictures: false });
          return { sceneId: scene.id, title: scene.title, promptState: scene.promptState ?? "validated",
            issues: analysis.issues, wouldRegenerate: true,
            maxAttempts };
        }),
        attempts: 0, promptHashes: {}, readiness,
      };
    }
    if (studio.recovery?.lastCommandKey === commandKey)
      return { ok: true, dryRun: false, studioId, runId: run.id, recompiledSceneIds: requested, attempts: 0,
        promptHashes: Object.fromEntries(indexes.map((index) => [studio.scenes[index].id, studio.scenes[index].effectivePromptHash ?? ""])),
        deduplicated: true };
    if (this.recoveryInFlight.has(studioId)) throw new Error("RECOVERY_CONCURRENT: another native recovery operation is active for this Studio.");
    this.recoveryInFlight.add(studioId);
    input.onProgress?.({ phase: "start", done: 0, total: indexes.length, message: `recompiling ${indexes.length} native prompt(s)` });
    let scenes = studio.scenes.map((scene) => ({ ...scene }));
    let totalAttempts = 0;
    const recompiled: Array<{ sceneId: string; title: string; promptHash: string; attempts: number; issues: NativePromptIssue[] }> = [];
    try {
      for (const [position, index] of indexes.entries()) {
        const oldScene = scenes[index];
        input.onProgress?.({ phase: "recompile", sceneId: oldScene.id, done: position, total: indexes.length,
          message: `recompiling ${position + 1}/${indexes.length}: ${oldScene.title}` });
        const clip = studio.creativePlan.clips[index];
        const base = this.nativeScene({ ...studio, scenes }, snapshot, studio.creativePlan, clip, index);
        const baseRefs = sceneReferences(snapshot, studio.identity, base,
          studio.options.pureT2V ? [] : studio.options.references, undefined);
        const currentManifest = this.nativeManifest(snapshot, baseRefs);
        const currentAnalysis = analyzeNativePrompt(oldScene.rawPrompt ?? oldScene.prompts?.[0] ?? "", currentManifest, { allowStandalonePictures: false });
        if (oldScene.promptState === "validated" && currentAnalysis.ok && !input.repairNotes) {
          // A recovery interrupted by a restart can safely continue: this clip was already
          // validated against the current manifest, so it is not generated again.
          recompiled.push({ sceneId: oldScene.id, title: oldScene.title, promptHash: oldScene.effectivePromptHash ?? "",
            attempts: 0, issues: [] });
          input.onProgress?.({ phase: "recompile", sceneId: oldScene.id, done: position + 1, total: indexes.length,
            message: `already validated ${position + 1}/${indexes.length}: ${oldScene.title}` });
          continue;
        }
        let previousIssues: NativePromptIssue[] = currentAnalysis.issues;
        const invalidation = oldScene.promptInvalidation;
        const defaultNotes = [
          invalidation ? "The canonical reference manifest changed. Re-read every attached image and describe the new environment from that image; do not reuse the previous environment description." : "",
          previousIssues.some((issue) => issue.code === "PICTURE_DEFINITION_NOT_SUBJECT") ? "Define every identity image through its own Subject that cites the matching Picture. An environment is a Subject, not a standalone Picture." : "",
          previousIssues.some((issue) => issue.code === "PICTURE_NOT_ASSOCIATED") ? "Associate every submitted Picture, including the environment plate, with its own Subject." : "",
          previousIssues.some((issue) => issue.code === "REFERENCE_IDENTITY_MISMATCH") ? "The declared environment is authoritative: describe that environment, not a street, office, hallway or other place." : "",
        ].filter(Boolean).join(" ");
        const repairNotes = [defaultNotes, input.repairNotes?.trim()].filter(Boolean).join(" ");
        let lastFailed: StudioScenePlan | undefined;
        let replacement: StudioScenePlan | undefined;
        let attempts = 0;
        while (attempts < maxAttempts && !replacement) {
          attempts += 1;
          totalAttempts += 1;
          const candidate = await this.compileNativeClip({ ...studio, scenes }, base, clip, index,
            { force: true, repairNotes, previousIssues });
          if (candidate.status === "compiled" || candidate.status === "accepted") replacement = candidate;
          else {
            lastFailed = candidate;
            previousIssues = candidate.promptValidation?.issues ?? previousIssues;
          }
        }
        const history = scenes[index].promptHistory ? [...scenes[index].promptHistory!] : [];
        const priorRevision = scenes[index].promptRevision ?? (history.length + 1);
        if (scenes[index].rawPrompt && scenes[index].prompts?.[0]
            && !history.some((row) => row.effectivePromptHash === (scenes[index].effectivePromptHash ?? "")))
          history.push({
            revision: priorRevision, rawPrompt: scenes[index].rawPrompt!, rawPromptHash: scenes[index].rawPromptHash ?? "",
            effectivePrompt: scenes[index].prompts![0], effectivePromptHash: scenes[index].effectivePromptHash ?? "",
            ...(scenes[index].promptValidation ? { promptValidation: scenes[index].promptValidation } : {}),
            ...(scenes[index].promptValidation?.manifest ? { referenceManifest: scenes[index].promptValidation.manifest } : {}),
            at: new Date().toISOString(), reason: cleanRecoveryReason(input.repairNotes) || "prompt recompile",
            status: scenes[index].promptState === "stale" ? "invalidated" : "validated",
          });
        if (lastFailed?.rawPrompt && lastFailed.prompts?.[0])
          history.push({
            revision: priorRevision + 1, rawPrompt: lastFailed.rawPrompt, rawPromptHash: lastFailed.rawPromptHash ?? "",
            effectivePrompt: lastFailed.prompts[0], effectivePromptHash: lastFailed.effectivePromptHash ?? "",
            ...(lastFailed.promptValidation ? { promptValidation: lastFailed.promptValidation } : {}),
            ...(lastFailed.promptValidation?.manifest ? { referenceManifest: lastFailed.promptValidation.manifest } : {}),
            at: new Date().toISOString(), reason: `failed bounded recovery attempt: ${(lastFailed.errors ?? []).join("; ")}`,
            status: "failed",
          });
        if (!replacement) {
          const failed = lastFailed ?? { ...scenes[index], status: "planned" as const, promptState: "failed" as const };
          scenes[index] = { ...failed, promptHistory: history, promptRevision: priorRevision + 1,
            errors: [...new Set([...(failed.errors ?? []), `NATIVE_RECOMPILE_FAILED after ${attempts} attempt(s)`])] };
          const failedRun = this.run(production, run.id);
          this.deps.store.updateProductionRun(production, run.id, {
            status: "paused", stage: "awaiting_human",
            studio: { ...failedRun.studio!, scenes,
              progress: { ...failedRun.studio!.progress, stage: "needs_attention", message: `Native prompt recompilation failed for ${scenes[index].id}` },
              recovery: { ...(studio.recovery ?? { attempts: 0, maxAttempts }),
                attempts: (studio.recovery?.attempts ?? 0) + totalAttempts, maxAttempts,
                promptRecompiles: (studio.recovery?.promptRecompiles ?? 0) + recompiled.length,
                lastAction: "prompt_recompile_failed", lastReason: cleanRecoveryReason(input.repairNotes),
                lastError: (failed.errors ?? []).join("; "), lastCommandKey: commandKey, updatedAt: new Date().toISOString() },
            },
            errors: [...new Set([...failedRun.errors, `NATIVE_RECOMPILE_FAILED: ${scenes[index].title}: ${(failed.errors ?? []).join("; ")}`])],
          }, { kind: "agent", id: "studio-recompile" }, `${commandKey}:failed`);
          const readiness = auditNativeProductionReadiness({ snapshot: this.deps.store.snapshot(production), run: this.run(production, run.id), apps: this.deps.apps });
          return { ok: false, dryRun: false, studioId, runId: run.id, recompiledSceneIds: recompiled.map((row) => row.sceneId),
            attempts: totalAttempts, promptHashes: Object.fromEntries(recompiled.map((row) => [row.sceneId, row.promptHash])),
            readiness, failedSceneId: scenes[index].id, error: (failed.errors ?? []).join("; ") };
        }
        replacement = { ...replacement, promptHistory: history, promptRevision: priorRevision + 1, promptInvalidation: undefined };
        scenes[index] = replacement;
        recompiled.push({ sceneId: replacement.id, title: replacement.title, promptHash: replacement.effectivePromptHash ?? "",
          attempts, issues: [] });
        input.onProgress?.({ phase: "recompile", sceneId: replacement.id, done: position + 1, total: indexes.length,
          message: `validated ${position + 1}/${indexes.length}: ${replacement.title}` });
      }
      const runScenes = this.nativeRunScenes({ ...studio, scenes }, scenes);
      const scenePlan = run.scenePlan.map((row, index) => indexes.includes(index)
        ? { ...runScenes[index], status: "planned" as const, attempts: 0, candidateId: undefined, validation: undefined,
            errors: [...new Set([...(row.errors ?? []), "NATIVE_PROMPT_RECOMPILED: prompt and manifest replaced; render again"])] }
        : row);
      const recovery = { ...(studio.recovery ?? { attempts: 0, maxAttempts }),
        attempts: (studio.recovery?.attempts ?? 0) + totalAttempts, maxAttempts,
        promptRecompiles: (studio.recovery?.promptRecompiles ?? 0) + recompiled.length,
        lastAction: "prompt_recompile", lastReason: cleanRecoveryReason(input.repairNotes),
        lastError: undefined, lastCommandKey: commandKey, updatedAt: new Date().toISOString() };
      this.deps.store.updateProductionRun(production, run.id, {
        status: "paused", stage: "awaiting_human", scenePlan,
        studio: { ...studio, scenes,
          progress: { ...studio.progress, stage: "needs_attention", message: `Recompiled ${recompiled.length} native prompt(s); readiness audit pending` },
          recovery },
      }, { kind: "agent", id: "studio-recompile" }, commandKey);
      let current = this.run(production, run.id);
      let readiness = auditNativeProductionReadiness({ snapshot: this.deps.store.snapshot(production), run: current, apps: this.deps.apps });
      if (readiness.ok && current.errors.length) {
        const recoveryOnly = /REFERENCE_PREFLIGHT|NATIVE_PROMPT|NATIVE_RENDER_READINESS|NATIVE_RECOMPILE|PICTURE_|REFERENCE_IDENTITY|REFERENCE_QA|REFERENCE_REPLACED/;
        const resolved = current.errors.filter((message) => recoveryOnly.test(message));
        const keep = current.errors.filter((message) => !recoveryOnly.test(message));
        if (resolved.length) {
          this.deps.store.updateProductionRun(production, run.id, { errors: keep,
            studio: { ...current.studio!, resolvedErrors: [...new Set([...(current.studio!.resolvedErrors ?? []), ...resolved])] } },
            { kind: "agent", id: "studio-recompile" }, `${commandKey}:resolved-errors`);
          current = this.run(production, run.id);
          readiness = auditNativeProductionReadiness({ snapshot: this.deps.store.snapshot(production), run: current, apps: this.deps.apps });
        }
      }
      let resumed = false;
      if (input.resume === true && readiness.ok) {
        await this.control(studioId, production, "resume");
        resumed = true;
        current = this.run(production, run.id);
        readiness = auditNativeProductionReadiness({ snapshot: this.deps.store.snapshot(production), run: current, apps: this.deps.apps });
      }
      input.onProgress?.({ phase: "complete", done: indexes.length, total: indexes.length,
        message: readiness.ok ? "all native prompts validated; readiness passed" : "prompts recompiled; readiness still has failures",
        ...(readiness.ok ? {} : { error: readiness.issues.slice(0, 4).map((issue) => issue.message).join("; ") }) });
      return { ok: readiness.ok, dryRun: false, studioId, runId: run.id,
        recompiledSceneIds: recompiled.map((row) => row.sceneId), attempts: totalAttempts,
        promptHashes: Object.fromEntries(recompiled.map((row) => [row.sceneId, row.promptHash])),
        readiness, resumed };
    } finally {
      this.recoveryInFlight.delete(studioId);
    }
  }

  async revise(studioId: string, productionId: string | undefined, input: { sceneId?: string; instructions: string }) {
    const run = productionId ? this.run(productionId, studioId) : this.findRun((row) => row.studio?.studioId === studioId);
    const studio = run.studio!;
    if (studio.pendingRevision) return this.receipt(run);
    if (run.status === "running") throw new Error("Pause the Studio before requesting a scene revision.");
    const scene = input.sceneId ? studio.scenes.find((row) => row.id === input.sceneId) : studio.scenes.find((row) => row.status !== "accepted");
    if (!scene) throw new Error("No scene matches the revision.");
    if (studio.delivery) throw new Error("This Studio has already delivered its episode.");
    const notes = clean(input.instructions).slice(0, 2000);
    if (!notes) throw new Error("A revision needs instructions.");
    this.deps.store.updateProductionRun(run.productionId, studioId, {
      status: "running",
      studio: { ...studio, pendingRevision: { sceneId: scene.id, notes },
        progress: { ...studio.progress, stage: "repair", message: "Revising scene" } },
    }, { kind: "agent", id: "studio" }, `studio:${studioId}:revise:${scene.id}:${run.revision}`);
    void this.drive(run.productionId, studioId).catch((error) => this.log(`studio revision failed: ${(error as Error).message}`));
    return this.receipt(this.run(run.productionId, studioId));
  }

  private async prepareRevision(run: ProductionRun, studio: StudioState) {
    const { sceneId, notes } = studio.pendingRevision!;
    const scene = studio.scenes.find(item => item.id === sceneId);
    if (!scene) throw new Error("The queued Studio revision has no matching scene.");
    const revised = await this.reviseScene(scene, notes, studio);
    const withCast = this.registerNovelCast(studio, [revised]);
    const { scene: compiled } = await this.compileStudioScene(withCast, revised);
    const next = this.run(run.productionId, run.id);
    if (next.status !== "running") return;
    const refs = sceneReferences(this.deps.store.snapshot(run.productionId), withCast.identity, compiled,
      withCast.options.pureT2V ? [] : withCast.options.references, withCast.design);
    const runScene = this.runScene(run.productionId, compiled, withCast.options, withCast.identity, refs.assets);
    const revisionIndex = next.scenePlan.findIndex(row => row.sceneId === sceneId);
    this.deps.store.updateProductionRun(run.productionId, run.id, {
      stage: "render", currentSceneIndex: revisionIndex,
      scenePlan: next.scenePlan.map(row => row.sceneId === sceneId ? {
        ...runScene, attempts: row.attempts, renderConfig: {
          ...runScene.renderConfig,
          ...buildSegmentWindows(compiled, (compiled.windowSeconds ?? []).map(seconds => Math.round(seconds * 24)),
            withCast.identity, run.productionId, refs.assets, refs,
            withCast.options.pureT2V ? 0 : withCast.options.references.filter((id) => refs.assets.includes(id)).length),
        },
      } : row),
      provisionalFacts: next.provisionalFacts.map(fact => fact.sceneId === sceneId ? { ...fact, status: "invalidated" as const } : fact),
      studio: { ...withCast, pendingRevision: undefined,
        scenes: withCast.scenes.map(row => row.id === sceneId ? { ...compiled, qa: undefined } : row),
        progress: { ...withCast.progress, stage: "render", message: "Rendering revised scene" } },
    }, { kind: "agent", id: "studio" }, `studio:${run.id}:revision-ready:${sceneId}:${next.revision}`);
  }

  /** A compiled scene that is materially shorter than its own target is underwritten, not padded.
   *  Ask the writer for real visible beats, recompile, and stop after a bounded budget. */
  private async repairDurations(studio: StudioState, compiled: StudioScenePlan[],
    persist?: (scene: StudioScenePlan, index: number, message: string) => void): Promise<StudioScenePlan[]> {
    const requested = studio.requestedDurationSeconds;
    const floor = requested * 0.95;
    const secondsOf = (rows: StudioScenePlan[]) => rows.reduce((sum, scene) =>
      sum + (scene.windowSeconds?.reduce((a, b) => a + b, 0) ?? scene.targetSeconds), 0);
    let rows = compiled;
    const stalled = new Set<number>();
    for (let round = 0; round < 2 && secondsOf(rows) < floor; round += 1) {
      const deficits = rows.map((scene, index) => ({
        index,
        compiled: scene.windowSeconds?.reduce((a, b) => a + b, 0) ?? scene.targetSeconds,
        target: scene.targetSeconds,
      })).filter((row) => row.target - row.compiled > 0.75 && !stalled.has(row.index))
        .sort((a, b) => (b.target - b.compiled) - (a.target - a.compiled)).slice(0, 2);
      if (!deficits.length) break;
      for (const deficit of deficits) {
        const scene = rows[deficit.index];
        const target = Math.max(scene.targetSeconds, Math.round((deficit.compiled + (deficit.target - deficit.compiled)) * 100) / 100);
        const notes = `DURATION REPAIR: the compiled scene measures ${deficit.compiled.toFixed(2)}s but must fill about ${deficit.target.toFixed(2)}s. `
          + `Add real visible storytelling — physical action, reactions, camera movement, environmental interaction, prop use and additional narrative beats — so the scene naturally reaches ${target.toFixed(2)}s. `
          + `Keep the same story outcome, cast and environment. Never slow footage, duplicate frames, add silence or write filler.`;
        this.log(`studio: duration repair ${scene.title} (${deficit.compiled.toFixed(2)}s of ${deficit.target.toFixed(2)}s, ${(deficit.target - deficit.compiled).toFixed(2)}s short, round ${round + 1})`);
        const revised = await this.reviseScene(scene, notes, studio);
        revised.targetSeconds = target;
        const { scene: recompiled } = await this.compileStudioScene(studio, revised);
        const after = recompiled.windowSeconds?.reduce((a, b) => a + b, 0) ?? recompiled.targetSeconds;
        rows = rows.map((row, index) => index === deficit.index ? recompiled : row);
        persist?.(recompiled, deficit.index,
          `duration repair ${recompiled.title}: ${deficit.compiled.toFixed(2)}s -> ${after.toFixed(2)}s of ${deficit.target.toFixed(2)}s`);
        // A repair that cannot change the measured content must not be repeated: the native
        // prompt is already saturated or the writer preserved the same beats.
        if (after <= deficit.compiled + 0.25) {
          stalled.add(deficit.index);
          this.log(`studio: duration repair ${scene.title} did not add measurable content (${deficit.compiled.toFixed(2)}s -> ${after.toFixed(2)}s); not retrying it`);
        }
      }
    }
    return rows;
  }

  private async compileStudioScene(studio: StudioState, scene: StudioScenePlan): Promise<{ scene: StudioScenePlan; reusedWindows: number }> {
    const enhancer = this.deps.apps.get(this.deps.enhancerApp ?? "prompt-enhancer");
    const directorApp = this.deps.apps.get(studio.options.app);
    if (!directorApp) throw new Error(`The video app ${studio.options.app} is not installed.`);
    const identity = studio.identity;
    if (studio.shotContract) {
      scene = normalizeBeatContract(coerceInserts(demoteNarrators(scene, identity), identity));
      // Research-backed prompt fix first: silence is declared before the line, "silently" is in
      // the action and the ambience is continuous. `silenceUnsafeBeats` remains available as the
      // last resort if a wordless face shot still babbles on the isolated window test.
      scene = { ...scene, shots: bindStudioShots(scene, identity) };
    }
    const compileRefs = studio.options.pureT2V ? { assets: [], byBlock: new Map<string, number>(), missing: [] as string[] }
      : sceneReferences(this.deps.store.snapshot(studio.productionId), identity, scene, studio.options.references, studio.design);
    const compileExplicit = studio.options.pureT2V ? 0 : studio.options.references.filter((id) => compileRefs.assets.includes(id)).length;
    const unreferenced = compileRefs.missing.filter((item) => item.startsWith("character reference:"));
    const unplated = compileRefs.missing.filter((item) => item.startsWith("SETTING:") || item.startsWith("environment plate:"));
    // Every scene's own environment must exist before it renders. A plate for a different room
    // never authorizes rendering an unreferenced one.
    const blockers = [...unreferenced, ...unplated];
    if (!studio.options.pureT2V && blockers.length)
      throw new Error(`Ref2VA cannot render unreferenced subjects: ${blockers.join(", ")}. This production has no approved reference for them yet. STYLE is text-only and already supplies the artistic direction; a visual STYLE image is optional and only generated when explicitly requested. Create each missing character sheet, empty environment plate and required prop, transcribe each image into its locked block with locked_blocks analyze and the blockId, then call studio_control resume. One call does all of it: studio_control { action: "references" } generates every missing visual reference from the locked blocks, attaches them and resumes; progress is in studio_status.references. Approval is not required: a draft block with its reference image is enough. Pass production_asset {productionId} on every image job so the asset is registered. The studio will not invent a text-only character or an unreferenced place.`);
    const localText = this.deps.localText;
    if (!studio.options.textTasks && !localText && !this.deps.allowLegacyText)
      throw new Error("HALOGEN_REQUIRED: prompt compilation needs the native Studio intelligence adapter. Legacy ComfyUI writers are not a fallback.");
    const snapshot = this.deps.store.snapshot(studio.productionId);
    // Content-addressed dependencies: scene text, canonical identity/style, referenced asset
    // hashes, native writer systems and the production design. Pacing changes do not invalidate
    // the native prompts; they only re-plan the window lengths from the cached text.
    const sceneKey = studioSceneCompileKey({ scene, identity, snapshot,
      ...(enhancer ? { enhancer } : {}), style: studio.options.style, tone: studio.options.tone,
      language: studio.options.language, pureT2V: studio.options.pureT2V,
      shotContract: !!studio.shotContract, dialogueFree: studio.design?.dialogueFree === true,
      ...(studio.design ? { design: studio.design } : {}), refs: compileRefs });
    const sameDependencies = scene.compileKey === sceneKey;
    const cachedWindows = sameDependencies ? scene.compileWindows : undefined;
    const legacyPrompts = (!scene.compileKey || sameDependencies) && scene.prompts?.length ? scene.prompts : undefined;
    const windowsTotal = studio.shotContract ? scene.shots.length : groupShotsIntoWindows(scene).length;
    const baseScene: StudioScenePlan = sameDependencies ? scene
      : { ...scene, prompts: undefined, windowSeconds: undefined, compiledAt: undefined, compileWindows: undefined };
    const result = await compileScene({
      scene: baseScene, identity, shotContract: !!studio.shotContract, snapshot, directorApp, refs: compileRefs, explicitCount: compileExplicit,
      sceneKey,
      ...(cachedWindows?.length ? { cachedWindows } : {}),
      ...(legacyPrompts ? { legacyPrompts } : {}),
      onWindow: (checkpoint: WindowCheckpoint) => this.checkpointCompileWindow(studio, scene, sceneKey, checkpoint, windowsTotal),
      ...(enhancer ? { enhancer } : {}),
      ...(!studio.options.textTasks && !localText && this.deps.allowLegacyText && enhancer ? { runner: this.deps.runner } : {}),
      models: this.deps.enhancerModels ?? [
        "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
        "qwen3.5_9b_uncensored_w4a8.safetensors",
      ],
      language: studio.options.language, style: studio.options.style, tone: studio.options.tone,
      pureT2V: studio.options.pureT2V,
      dialogueFree: studio.design?.dialogueFree === true,
      ...(studio.options.textTasks ? { textTask: (request: { system: string; prompt: string; maxTokens?: number; images?: string[] }) => studioTextTasks.request({
        productionId: studio.productionId, studioId: studio.studioId, kind: "h3_prompt",
        system: request.system, prompt: request.prompt, ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
        images: request.images ?? [], audio: [], videos: [], responseFormat: "text",
        signal: this.signalFor(studio),
      }) } : localText ? { textTask: (request: { system: string; prompt: string; maxTokens?: number; images?: string[] }) =>
        this.intelligenceText(studio, { task: "h3_prompt", ...request }) } : {}),
      log: (message) => this.log(message),
    });
    const spec = JSON.parse(result.segmentWindows) as { windows: Array<{ start: number; end: number }> };
    const shots = studio.shotContract ? baseScene.shots.map((shot, index) => {
      const window = spec.windows[index];
      const start = window.start / 24;
      const shift = start - shot.startSeconds!;
      const end = (spec.windows[index + 1]?.start ?? window.end) / 24;
      const dialogue = shot.dialogue!.map(line => ({ ...line, startSeconds: line.startSeconds + shift, endSeconds: line.endSeconds + shift }));
      if (dialogue.some(line => line.endSeconds > end - 0.12))
        throw new Error(`The native window would cut off dialogue in ${shot.id}. Leave more time before the cut.`);
      return { ...shot, startSeconds: start, endSeconds: end, dialogue };
    }) : baseScene.shots;
    return { scene: { ...baseScene, shots, prompts: result.prompts,
      windowSeconds: spec.windows.map(window => (window.end - window.start) / 24), compiledAt: now(), status: "compiled",
      compileKey: sceneKey, compileWindows: result.windowCheckpoints,
      errors: [...(baseScene.errors ?? []), ...result.issues],
      warnings: [...(baseScene.warnings ?? []), ...result.warnings] }, reusedWindows: result.reusedWindows };
  }

  /** Persist one completed native window immediately. A later retry, process restart or transient
   *  failure reuses this exact prompt instead of asking Halogen for it again. */
  private checkpointCompileWindow(studio: StudioState, scene: StudioScenePlan, sceneKey: string,
    checkpoint: WindowCheckpoint, windowsTotal: number) {
    if (this.paused.has(studio.studioId)) return;
    const run = this.run(studio.productionId, studio.studioId);
    if (!["prepared", "running"].includes(run.status)) return;
    const current = run.studio!;
    const scenes = current.scenes.map((row) => row.id !== scene.id ? row : {
      ...row, compileKey: sceneKey,
      // A dependency change invalidates the old prompt set immediately; never let a missing
      // window fall back to a prompt compiled from different inputs.
      ...(row.compileKey !== sceneKey ? { prompts: undefined, windowSeconds: undefined, compiledAt: undefined } : {}),
      compileWindows: [...(row.compileKey === sceneKey ? row.compileWindows ?? [] : []).filter((window) => window.key !== checkpoint.key),
        { key: checkpoint.key, prompt: checkpoint.prompt }],
    });
    const index = Math.max(0, scenes.findIndex((row) => row.id === scene.id));
    this.patch(current, studio.studioId, {
      scenes,
      compile: this.compileProgress(current, index, checkpoint.index + 1, windowsTotal, {
        message: `${scene.title}: native H3 window ${checkpoint.index + 1}/${windowsTotal} checkpointed`,
      }),
      progress: { ...current.progress, stage: "compile", sceneIndex: index,
        message: `${scene.title}: native H3 window ${checkpoint.index + 1}/${windowsTotal}`, updatedAt: now() },
    }, `compile-window:${scene.id}:${checkpoint.index + 1}`);
  }

  private compileProgress(studio: StudioState, sceneIndex: number, windowIndex: number, windowsTotal: number,
    extra: Partial<StudioCompileProgress> = {}): StudioCompileProgress {
    const prior = studio.compile;
    return {
      sceneIndex, scenesTotal: studio.scenes.length, windowIndex, windowsTotal,
      completedScenes: extra.completedScenes ?? prior?.completedScenes ?? 0,
      reusedScenes: extra.reusedScenes ?? prior?.reusedScenes ?? 0,
      reusedWindows: extra.reusedWindows ?? prior?.reusedWindows ?? 0,
      startedAt: prior?.startedAt ?? now(), updatedAt: now(),
      ...(extra.message ? { message: extra.message } : prior?.message ? { message: prior.message } : {}),
    };
  }

  /** Register every character the writer introduced after the commission. The screenplay names
   *  its cast in the scene header, but a beat may stage or speak a key that only appears there:
   *  both are declared as text-defined CHARACTER blocks before any shot binds to them. */
  private registerNovelCast(studio: StudioState, scenes: StudioScenePlan[]): StudioState {
    const known = new Set(studio.identity.cast.map((row) => row.key));
    const designEntities = new Map((studio.design?.entities ?? []).map((entity) => [normalizeEntityKey(entity.label), entity]));
    const aliases = new Map<string, string>();
    for (const row of studio.identity.cast) {
      aliases.set(normalizeEntityKey(row.key), row.key);
      aliases.set(normalizeEntityKey(row.name), row.key);
    }
    const resolve = (value: string): string => {
      if (!value || isPlaceholderIdentity(value) || isVoiceKey(value)) return "";
      return aliases.get(normalizeEntityKey(value)) ?? value;
    };
    const declared = scenes.flatMap((scene) => [
      ...scene.characters,
      ...(scene.shots ?? []).flatMap((shot) => [...(shot.cast ?? []).map((member) => member.id), shot.speaker ?? ""]),
    ]).map(resolve).filter((key) => !!key && !known.has(key));
    if (!declared.length) return studio;
    const descriptions = new Map<string, string>();
    for (const scene of scenes) for (const key of new Set(scene.characters.map(resolve))) {
      if (!key || known.has(key) || descriptions.has(key)) continue;
      const designed = designEntities.get(normalizeEntityKey(key)) ?? designEntities.get(normalizeEntityKey(key.replace(/_/g, " ")));
      const sentence = clean(scene.action || scene.synopsis).split(/(?<=[.!?])\s+/)[0] ?? "";
      descriptions.set(key, designed?.description || (sentence.length > 40 ? `${key.replace(/_/g, " ")} — ${sentence}` : `${key.replace(/_/g, " ")} — introduced in ${scene.location || "this episode"}.`));
    }
    let snapshot = this.deps.store.snapshot(studio.productionId);
    for (const key of noveltyFilter(declared)) {
      if (Object.values(snapshot.lockedBlocks ?? {}).some((block) => block.kind === "CHARACTER" && block.key === key)) continue;
      this.deps.store.recordLockedBlock(studio.productionId, {
        kind: "CHARACTER", key, label: key.replace(/_/g, " "), text: descriptions.get(key) ?? `A new recurring character.`,
        source: { method: "text", episodeId: studio.episodeId },
      }, { kind: "agent", id: "studio-identity" }, `studio:novel:${key}`);
      snapshot = this.deps.store.snapshot(studio.productionId);
    }
    const after = this.deps.store.snapshot(studio.productionId);
    const added = noveltyFilter(declared).filter((key) => !known.has(key)).flatMap((key) => {
      const block = Object.values(after.lockedBlocks).find((row) => row.kind === "CHARACTER" && row.key === key);
      if (!block) return [];
      return [{ key, name: block.label, source: "writer-original" as const, description: descriptions.get(key) ?? "", blockId: block.id, recurring: true }];
    });
    return added.length ? { ...studio, identity: { ...studio.identity, cast: [...studio.identity.cast, ...added] } } : studio;
  }

  private async reviseScene(scene: StudioScenePlan, notes: string, studio: StudioState): Promise<StudioScenePlan> {
    const text = await this.complete(studio)({
      mode: "revise", maxTokens: 2500,
      prompt: `LANGUAGE: ${studio.options.language}\nCAST KEYS: ${studio.identity.cast.map((row) => row.key).join(", ")}\nNOTES: ${notes}\n${studio.shotContract ? "Keep the exact beat schema. Update seconds and all beat and dialogue time ranges together. A beat must be 3–6 seconds, one line per beat at its start; a speaking beat shows at most two characters. Only the resolved cast keys may speak on screen. A machine, puppet or object that is in the cast is a character: give it its own beat framed on its face or screen and set its key as the speaker, never a person. Use speaker:null with a voice label only for a genuinely unseen voice that is not in the cast. Do not put dialogue in action descriptions." : ""}\n\nSCENE JSON:\n${JSON.stringify({
        title: scene.title, location: scene.location, characters: scene.characters, synopsis: scene.synopsis,
        action: scene.action, seconds: scene.targetSeconds, soundscape: scene.soundscape, music: scene.music,
        beats: scene.shots,
      })}`,
    });
    const { parseOutline } = await import("./studio-writer.ts");
    try {
      const trimmed = text.trim();
      const sceneJson = JSON.parse(trimmed);
      const outline = Array.isArray(sceneJson.scenes) ? trimmed : JSON.stringify({ title: studio.title, scenes: [sceneJson] });
      const parsed = parseOutline(outline, { castKeys: studio.identity.cast.map((row) => row.key),
        propKeys: studio.design?.props.map((prop) => prop.key), fallbackSeconds: scene.targetSeconds });
      const row = parsed.scenes[0] as any;
      if (!row) return scene;
      return { ...scene, title: row.title || scene.title, location: row.location || scene.location, action: row.action || scene.action,
        ...(row.environmentKey ? { environmentKey: row.environmentKey } : scene.environmentKey ? { environmentKey: scene.environmentKey } : {}),
        ...(row.environmentZone ? { environmentZone: row.environmentZone } : scene.environmentZone ? { environmentZone: scene.environmentZone } : {}),
        synopsis: row.synopsis || scene.synopsis, characters: row.characters.length ? row.characters : scene.characters,
        ...(row.propIds?.length ? { propIds: row.propIds } : scene.propIds ? { propIds: scene.propIds } : {}),
        dialogue: studio.shotContract || row.dialogue.length ? row.dialogue : scene.dialogue,
        targetSeconds: studio.shotContract ? row.seconds : scene.targetSeconds, shots: row.shots.length ? row.shots : scene.shots,
        status: "written", compiledAt: undefined, prompts: undefined, windowSeconds: undefined };
    } catch (error) {
      // Appending the notes to the old action is not a revision: it marks a scene as written
      // without any writer output. Fail the task and let the Studio report the real cause.
      throw new Error(`STUDIO_REVISE_FAILED: ${(error as Error).message}`);
    }
  }

  /** The canonical design pass: style, entities (with kind), environments and zones, props and
   *  constraints, read from the original commission before any scene or reference exists. */
  private async productionDesign(studio: StudioState): Promise<StudioDesign> {
    const prompt = designPrompt(studio.brief, studio.title, studio.requestedDurationSeconds);
    try {
      let text: string;
      if (studio.options.textTasks) {
        text = await studioTextTasks.request({
          productionId: studio.productionId, studioId: studio.studioId, kind: "production_design" as "screenplay_outline",
          system: PRODUCTION_DESIGN_SYSTEM, prompt, images: [], audio: [], videos: [], maxTokens: 2600, responseFormat: "json",
        });
      } else {
        const app = this.deps.apps.get(this.deps.writerApp ?? "studio-writer");
        const models = (app?.inputs.find((input) => input.id === "model")?.options ?? []).map((option) => String(option.value));
        const model = models.find((value) => /27b|heretic/i.test(value));
        text = await this.complete(studio)({ mode: "design", prompt, maxTokens: 2600, ...(model ? { model } : {}) });
      }
      return parseProductionDesign(text, studio.brief, studio.title, { fallback: false });
    } catch (error) {
      // A design failure is a routing failure, not a license to replace the intelligence backend
      // with a deterministic brief parser. The Studio pauses with the real diagnosis.
      throw new Error(`STUDIO_DESIGN_FAILED: ${(error as Error).message}`);
    }
  }

  /** Create or update the canonical blocks from the design, before the screenplay is written. */
  private applyDesign(studio: StudioState, design: StudioDesign): StudioState["identity"] & { style: string } {
    const productionId = studio.productionId;
    const snapshot = () => this.deps.store.snapshot(productionId);
    const blocks = () => Object.values(snapshot().lockedBlocks ?? {});
    const blockFor = (kind: string, key: string, label = key) => {
      const rows = blocks().filter((block) => block.kind === kind && block.status !== "archived")
        .sort((a, b) => (b.source?.assetIds?.length ?? 0) - (a.source?.assetIds?.length ?? 0));
      const wanted = identityName(label);
      const referenced = rows.find((block) => (block.source?.assetIds?.length ?? 0) > 0 && identityName(block.label) === wanted);
      if (referenced) return referenced;
      return rows.find((block) => block.key === key)
        ?? rows.find((block) => block.aliases.some((alias) => alias.toUpperCase().replace(/[^A-Z0-9]+/g, "_") === key))
        ?? rows.find((block) => {
          const want = key.toUpperCase().split("_").filter((token) => token.length >= 4);
          const have = new Set(block.key.toUpperCase().split("_"));
          return want.length > 0 && want.every((token) => have.has(token));
        })
        ?? rows.find((block) => identityName(block.label) === wanted)
        ?? rows.find((block) => block.aliases.some((alias) => identityName(alias) === wanted));
    };
    const write = (kind: "STYLE" | "CHARACTER" | "SETTING" | "PROP", key: string, label: string, text: string,
      extra: { entityKind?: string; zones?: string[]; fixtures?: string[]; critical?: boolean; optional?: boolean; isDefault?: boolean; variantOf?: string; variation?: string } = {}) => {
      const existing = blockFor(kind, key, label);
      // Existing canonical identity/style never yields to a generated description. Only missing
      // kind metadata may be filled; the canonical text, label and reference stay untouched.
      if (existing?.text?.trim()) {
        if (kind === "CHARACTER" && extra.entityKind && existing.entityKind !== extra.entityKind)
          this.deps.store.recordLockedBlock(productionId, { id: existing.id, kind, key: existing.key, label: existing.label,
            text: existing.text, entityKind: extra.entityKind, ...(existing.zones ? { zones: existing.zones } : {}),
            source: { ...existing.source, method: existing.source.method ?? "text" } }, { kind: "agent", id: "studio-design" }, `studio:design:${kind}:${existing.key}:kind`);
        return existing.id;
      }
      // CHARACTER blocks carry a canonical "KEY — description" prefix; compare the actual
      // prefixed text so an unchanged design description does not invalidate valid references.
      const candidateText = kind === "CHARACTER" && !/^[A-Z][A-Z0-9_ .'-]{0,48}\s+—\s+/u.test(text)
        ? `${key.replace(/_/g, " ")} — ${text}` : text;
      const textChanged = Boolean(existing && existing.text !== candidateText && existing.status !== "approved");
      const result = this.deps.store.recordLockedBlock(productionId, {
        ...(existing ? { id: existing.id } : {}), kind, key, label, text,
        ...(extra.entityKind ? { entityKind: extra.entityKind } : {}),
        ...(extra.zones?.length ? { zones: extra.zones } : {}),
        ...(extra.fixtures?.length ? { fixtures: extra.fixtures } : {}),
        ...(extra.critical ? { critical: true } : {}),
        ...(extra.optional ? { optional: true } : {}),
        ...(extra.isDefault ? { isDefault: true } : {}),
        ...(extra.variantOf ? { variantOf: extra.variantOf } : {}),
        // A rewritten canonical text invalidates its old reference: evidence stays in the asset
        // library, but the block must be regenerated against the new description.
        source: { method: "text", episodeId: studio.episodeId, ...(textChanged ? { assetIds: [], assetHashes: {} } : {}) },
      }, { kind: "agent", id: "studio-design" }, `studio:design:${kind}:${key}:${existing ? "update" : "create"}`);
      return Object.values(result.lockedBlocks).find((block) => block.kind === kind && block.key === (existing?.key ?? key))!.id;
    };
    const canonicalStyle = blocks().find((block) => block.kind === "STYLE" && !!block.text?.trim());
    const styleId = write("STYLE", canonicalStyle?.key ?? "STUDIO_STYLE", canonicalStyle?.label ?? "production style",
      canonicalStyle?.text ?? design.style, { isDefault: true });
    const cast: StudioState["identity"]["cast"] = [];
    for (const entity of design.entities) {
      const base = entity.variantOf ? blockFor("CHARACTER", entity.variantOf) : undefined;
      const blockId = write("CHARACTER", entity.key, entity.label, entity.description, { entityKind: entity.kind,
        ...(entity.optional ? { optional: true } : {}), ...(base ? { variantOf: base.id } : {}) });
      cast.push({ key: entity.key, name: entity.label, description: entity.description, blockId, recurring: true, source: "design" });
    }
    const settings: StudioState["identity"]["settings"] = [];
    for (const setting of design.settings) {
      const fixtureText = setting.fixtures?.length ? ` Fixtures: ${setting.fixtures.join(", ")}.` : "";
      const zoneText = setting.zones.length ? ` Areas: ${setting.zones.join(", ")}.` : "";
      const text = `${setting.label}. ${setting.description}${zoneText}${fixtureText}`;
      const base = setting.variantOf ? blockFor("SETTING", setting.variantOf) : undefined;
      const blockId = write("SETTING", setting.key, setting.label, text, { zones: setting.zones, fixtures: setting.fixtures,
        ...(setting.optional ? { optional: true } : {}),
        isDefault: settings.length === 0 && !setting.variantOf, ...(base ? { variantOf: base.id } : {}) });
      settings.push({ key: setting.key, name: setting.label, description: text, blockId });
    }
    for (const prop of design.props) {
      const base = prop.variantOf ? blockFor("PROP", prop.variantOf) : undefined;
      write("PROP", prop.key, prop.label, prop.description, { entityKind: "object",
        ...(prop.critical ? { critical: true } : {}), ...(prop.optional ? { optional: true } : {}), ...(base ? { variantOf: base.id } : {}) });
    }
    return { style: design.style, cast, settings } as StudioState["identity"] & { style: string };
  }

  /** Validate the designer's output against the complete commission before any writing or GPU
   *  work. Deterministic coverage always runs; the local reviewer adds semantic findings. A
   *  bounded design repair loop preserves every correct detail and revalidates from scratch. */
  private async validateDesign(studio: StudioState, runId: string, design: StudioDesign): Promise<{ design: StudioDesign; report: DesignQaReport }> {
    const proposed = design;
    let current = design;
    let attempts = 0;
    const priorHistory = studio.designQa?.history ?? [];
    const history: DesignQaReport["history"] = [];
    let last: DesignQaReport["history"][number] | undefined;
    let blocked = false;
    for (;;) {
      const deterministic = deterministicDesignFindings(studio.brief, current);
      const review = await this.reviewDesign(studio, current, deterministic);
      const regressions = last ? designRegressionFindings(last.design, current, studio.brief) : [];
      const merged = mergeDesignFindings(deterministic, review.findings, regressions);
      const adjudicated = await adjudicateDesignFindings({
        design: current, brief: studio.brief, findings: merged,
        deterministicIds: new Set([...deterministic, ...regressions].map((row) => row.id)),
        adjudicate: (input) => this.adjudicateFinding(studio, input.finding, input.actualValue, input.commission),
      });
      const previousIds = new Set((last?.findings ?? []).filter((row) => row.severity === "blocking").map((row) => row.id));
      const resolved = [...previousIds].filter((id) => !merged.some((row) => row.id === id && row.severity === "blocking"));
      const step: DesignQaReport["history"][number] = { attempt: attempts, verdict: review.verdict, reviewer: review.reviewer,
        design: current, findings: adjudicated, deterministic, regressions, resolved, checkedAt: new Date().toISOString() };
      history.push(step);
      last = step;
      const blocking = blockingDesignFindings(adjudicated);
      // Persist every review/repair step immediately so a failed validation is observable.
      this.patch(studio, runId, { designQa: { status: blocking.length ? "blocked" : merged.some((row) => row.severity === "warning") ? "warning" : "pass",
        reviewer: history.some((row) => row.reviewer === "unavailable") ? "unavailable" : "deterministic+llm",
        verification: blocking.length || history.some((row) => row.reviewer === "unavailable") ? "unverified" : "verified",
        attempts, proposed, history: [...history], ...(priorHistory.length ? { previousHistory: priorHistory } : {}),
        finalDesign: current, findings: adjudicated, deterministic,
        regressions, checkedAt: step.checkedAt, ...(attempts ? { repaired: true } : {}) } }, `design-review:${runId}:${attempts}`);
      if (!blocking.length) { blocked = false; break; }
      if (attempts >= 2) { blocked = true; break; }
      this.log(`studio: design QA found ${blocking.length} blocking defect(s); repair ${attempts + 1}/2`);
      try {
        current = await this.repairDesign(studio, current, blocking);
        attempts += 1;
      } catch (error) {
        const failure: DesignFinding = { id: "repair-unavailable", severity: "blocking", category: "style",
          requirement: "the design repair must run", evidence: "local designer error", finding: `The design repair was unavailable: ${(error as Error).message}`, repair: "Retry the repair before the next commission." };
        const failed = [...merged, failure];
        const stepFailure: DesignQaReport["history"][number] = { ...step, attempt: attempts + 1, verdict: "block", reviewer: "unavailable",
          design: current, findings: failed, regressions, resolved, checkedAt: new Date().toISOString() };
        history.push(stepFailure); last = stepFailure; blocked = true;
        break;
      }
    }
    const report: DesignQaReport = { status: blocked ? "blocked" : last?.findings.some((row) => row.severity === "warning") ? "warning" : "pass",
      reviewer: history.some((row) => row.reviewer === "unavailable") ? "unavailable" : "deterministic+llm",
      verification: blocked || history.some((row) => row.reviewer === "unavailable") ? "unverified" : "verified",
      attempts, proposed, history, ...(priorHistory.length ? { previousHistory: priorHistory } : {}),
      finalDesign: current, findings: last?.findings ?? [], deterministic: last?.deterministic ?? [],
      regressions: last?.regressions ?? [], checkedAt: new Date().toISOString(), ...(attempts ? { repaired: true } : {}) };
    return { design: current, report };
  }

  private async reviewDesign(studio: StudioState, design: StudioDesign, deterministic: DesignFinding[]): Promise<{ findings: DesignFinding[]; verdict: "pass" | "repair" | "block"; reviewer: "deterministic+llm" | "unavailable" }> {
    try {
      const text = await this.complete(studio)({ mode: "design_qa", prompt: designQaPrompt(studio.brief, design, deterministic), maxTokens: 3200 });
      const parsed = parseDesignQa(text);
      // A reviewer that says "block" but supplies no finding is not a pass; surface it as a
      // blocking evidence defect so an incomplete review cannot silently authorize the design.
      if (parsed.verdict === "block" && !parsed.findings.length)
        return { verdict: "block", reviewer: "unavailable", findings: [{ id: "reviewer-evidence", severity: "blocking", category: "style",
          requirement: "the design must be independently validated", evidence: "design reviewer verdict", finding: "The reviewer returned a block verdict without usable findings.", repair: "Re-run the design review and repair the design from the complete commission." }] };
      return { verdict: parsed.verdict, reviewer: "deterministic+llm", findings: parsed.findings };
    } catch (error) {
      this.log(`studio: design reviewer unavailable (${(error as Error).message}); deterministic coverage only`);
      return { verdict: "block", reviewer: "unavailable", findings: [{ id: "reviewer-unavailable", severity: "blocking", category: "style",
        requirement: "an independent design review must run", evidence: "local reviewer error", finding: `The mandatory local design reviewer was unavailable: ${(error as Error).message}`, repair: "Restore the local reviewer and revalidate before any GPU work." }] };
    }
  }

  private async adjudicateFinding(studio: StudioState, finding: DesignFinding, actualValue: string, commission: string): Promise<"confirmed" | "unsupported" | "unverified"> {
    const text = await this.complete(studio)({ mode: "design_adjudicate", maxTokens: 300,
      prompt: `COMMISSION:\n${commission}\n\nEVIDENCE:\n${finding.evidence}\n\nREQUIREMENT:\n${finding.requirement}\n\nDESIGN FIELD: ${finding.field ?? "(none)"}\nACTUAL VALUE:\n${actualValue}\n\nFINDING:\n${finding.finding}\n\nReturn ONLY the JSON status now.` });
    const match = /\{[\s\S]*\}/.exec(String(text ?? ""));
    if (!match) return "unverified";
    try {
      const parsed = JSON.parse(match[0]) as { status?: string };
      return parsed.status === "confirmed" || parsed.status === "unsupported" || parsed.status === "unverified" ? parsed.status : "unverified";
    } catch { return "unverified"; }
  }

  private async repairDesign(studio: StudioState, design: StudioDesign, findings: DesignFinding[]): Promise<StudioDesign> {
    // Structured findings get exact field patches first; unrelated fields stay byte-for-byte.
    const deterministic = deterministicDesignPatches(design, findings);
    if (deterministic.covered.size === findings.length) return deterministic.design;
    // Ask for a targeted JSON patch before falling back to a complete design rewrite.
    try {
      const patchText = await this.complete(studio)({ mode: "design_patch", prompt: designPatchPrompt(studio.brief, deterministic.design, findings), maxTokens: 1800 });
      const patches = parseDesignPatches(patchText);
      if (patches.length) return applyDesignPatches(deterministic.design, patches);
    } catch (error) {
      this.log(`studio: targeted design patch unavailable (${(error as Error).message}); using full design repair`);
    }
    const text = await this.complete(studio)({ mode: "design", prompt: designRepairPrompt(studio.brief, design, findings), maxTokens: 3400 });
    return parseProductionDesign(text, studio.brief, studio.title, { fallback: false });
  }

  /** A new production's art direction: the harness model writes the canonical STYLE block from
   *  the commission before the outline, so the screenplay, every H3 prompt and every generated
   *  reference share one medium. Existing productions reuse their canonical block instead. */
  private async intelligenceText(studio: StudioState, request: {
    task: import("./studio-intelligence.ts").StudioIntelligenceTask;
    system: string; prompt: string; maxTokens?: number; images?: string[];
  }): Promise<string> {
    const local = this.deps.localText;
    if (!local) throw new Error("HALOGEN_REQUIRED: no native Studio intelligence adapter is available for this task. Legacy ComfyUI writers are not a fallback.");
    this.assertActive(studio);
    const result = await local({ ...request, signal: this.signalFor(studio) });
    this.assertActive(studio);
    this.recordIntelligence(studio, result.receipt);
    return result.text;
  }

  private async styleDirection(studio: StudioState, franchise?: string): Promise<string> {
    if (studio.options.textTasks) {
      const text = clean(await studioTextTasks.request({
        productionId: studio.productionId, studioId: studio.studioId, kind: "style_direction",
        system: STUDIO_ART_DIRECTOR_SYSTEM,
        prompt: `COMMISSION:\n${studio.brief}\n\nTITLE: ${studio.title}\nDURATION: ${studio.requestedDurationSeconds} seconds\n\nWrite the STYLE block.`,
        images: [], audio: [], videos: [], maxTokens: 700, responseFormat: "text", signal: this.signalFor(studio),
      }));
      if (!text) throw new Error("The art director returned no style.");
      return text;
    }
    if (this.deps.localText) {
      const text = clean(await this.intelligenceText(studio, {
        task: "style_direction", system: STUDIO_ART_DIRECTOR_SYSTEM,
        prompt: `COMMISSION:\n${studio.brief}\n\nTITLE: ${studio.title}\nDURATION: ${studio.requestedDurationSeconds} seconds\n\nWrite the STYLE block.`,
        maxTokens: 700,
      }));
      if (!text) throw new Error("The native Halogen art director returned no style.");
      return text;
    }
    if (this.deps.allowLegacyText) return deriveStyle(studio.brief, franchise, "");
    throw new Error("HALOGEN_REQUIRED: the style-direction task needs the native Studio intelligence adapter.");
  }

  private complete(studio: StudioState): StudioComplete {
    if (studio.options.textTasks) {
      return async ({ mode, prompt, maxTokens }) => {
        this.assertActive(studio);
        const text = await studioTextTasks.request({
          productionId: studio.productionId, studioId: studio.studioId,
          kind: (mode === "design_qa" ? "production_design_qa" : mode === "design" ? "production_design" : `screenplay_${mode}`) as "screenplay_outline" | "screenplay_repair" | "screenplay_revise" | "production_design" | "production_design_qa",
          system: STUDIO_WRITER_SYSTEM[mode], prompt, images: [], audio: [], videos: [],
          ...(maxTokens ? { maxTokens } : {}), responseFormat: "json", signal: this.signalFor(studio),
        });
        this.assertActive(studio);
        return text;
      };
    }
    const local = this.deps.localComplete;
    if (local) {
      return async (request) => {
        this.assertActive(studio);
        const result = await local({ ...request, signal: this.signalFor(studio) });
        this.assertActive(studio);
        if (!result.text?.trim()) throw new Error("The native Studio writer returned no text.");
        this.recordIntelligence(studio, result.receipt);
        return result.text;
      };
    }
    if (!this.deps.allowLegacyText)
      throw new Error("HALOGEN_REQUIRED: no native Studio intelligence adapter is available. Autonomous Studio operations require Halogen; legacy ComfyUI writers are not a fallback.");
    const appId = this.deps.writerApp ?? "studio-writer";
    const app = this.deps.apps.get(appId) ?? this.deps.apps.get("prompt-enhancer");
    if (!app) throw new Error(`The studio writer app ${appId} is not installed.`);
    const models = (app.inputs.find((input) => input.id === "model")?.options ?? []).map((option) => String(option.value));
    return async ({ mode, prompt, maxTokens, model: preferred }) => {
      let lastError: unknown;
      const ordered = preferred && models.includes(preferred) ? [preferred, ...models.filter((model) => model !== preferred)] : models.length ? models : [""];
      for (const model of ordered) {
        try {
          const text = await this.deps.runner.generateText(app, {
            mode, ...(model ? { model } : {}), prompt, ...(maxTokens ? { max_tokens: maxTokens } : {}),
          } as Record<string, unknown>);
          if (!text?.trim()) throw new Error("The studio writer returned no text.");
          return text;
        } catch (error) {
          lastError = error;
          const message = (error as Error).message ?? "";
          if (!/not on the backend|model file|CLIPLoader/i.test(message)) break;
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    };
  }

  /** Ensure every unique location in the written screenplay has a SETTING block. */
  private ensureSettings(studio: StudioState): { identity: StudioState["identity"]; scenes: StudioScenePlan[] } {
    const snapshot = this.deps.store.snapshot(studio.productionId);
    const existing = new Set(Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "SETTING").map((block) => block.key));
    const settings: StudioState["identity"]["settings"] = [...studio.identity.settings];
    const scenes = studio.scenes.map((scene) => {
      const name = clean(scene.location);
      if (!name) return { ...scene, environmentKey: undefined, environmentZone: undefined };
      // The writer's explicit canonical environment key wins when it names a real design block.
      if (scene.environmentKey) {
        const explicit = Object.values(snapshot.lockedBlocks).find((row) => row.kind === "SETTING" && row.key === scene.environmentKey);
        if (explicit) {
          if (!settings.some((row) => row.blockId === explicit.id)) settings.push({ key: explicit.key, name,
            description: explicit.text, blockId: explicit.id, ...(scene.environmentZone ? { zone: scene.environmentZone } : {}) });
          return scene;
        }
      }
      // The Production Design is the authority. A zone, fixture or camera position inside a
      // designed environment binds to that one master; it never becomes a second SETTING.
      const designed = studio.design ? bindSetting(studio.design.settings, name) : undefined;
      if (designed?.ambiguous)
        throw new Error(`AMBIGUOUS_ENVIRONMENT: "${name}" matches ${designed.candidates?.map((candidate) => candidate.key).join(" and ")} equally well. Give the scene an explicit environmentKey or make the design zones distinct; Riverfield will not silently choose a room.`);
      if (designed) {
        const block = Object.values(snapshot.lockedBlocks).find((row) => row.kind === "SETTING" && row.key === designed.setting.key);
        if (block) {
          if (!settings.some((row) => row.blockId === block.id)) settings.push({ key: block.key, name, description: block.text, blockId: block.id,
            ...(designed.zone ? { zone: designed.zone } : {}) });
          return { ...scene, environmentKey: block.key, ...(designed.zone ? { environmentZone: designed.zone } : {}) };
        }
      }
      const already = settings.find((row) => clean(row.name).toLowerCase() === name.toLowerCase());
      if (already) return { ...scene, environmentKey: already.key, ...(already.zone ? { environmentZone: already.zone } : {}) };
      // A designed block with zones is a canonical environment even before its plate exists;
      // an ad-hoc duplicate without zones must not outrank it.
      const plate = matchingSettingBlock(snapshot, name);
      if (plate && ((plate.source?.assetIds?.length ?? 0) > 0 || (plate.zones?.length ?? 0) > 0)) {
        if (!settings.some((row) => row.blockId === plate.id)) settings.push({ key: plate.key, name, description: plate.text, blockId: plate.id });
        return { ...scene, environmentKey: plate.key };
      }
      const key = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 48) || "SETTING";
      if (existing.has(key)) {
        const block = Object.values(snapshot.lockedBlocks).find((row) => row.kind === "SETTING" && row.key === key)!;
        if (!settings.some((row) => row.blockId === block.id)) settings.push({ key, name, description: block.text, blockId: block.id });
        return { ...scene, environmentKey: key };
      }
      const detail = clean(scene.action || scene.synopsis).split(/(?<=[.!?])\s+/)[0] ?? "";
      const description = `${name}.${detail && detail.length > 40 ? ` ${detail}` : ""} The physical geography, entrances, furniture and light sources are fixed for every scene in this production so the space stays continuous.`;
      const created = this.deps.store.recordLockedBlock(studio.productionId, {
        kind: "SETTING", key, label: name, text: description,
        isDefault: settings.length === 0 && studio.scenes.length === 1,
        source: { method: "text", episodeId: studio.episodeId },
      }, { kind: "agent", id: "studio-identity" }, `studio:setting:${key}`).lockedBlocks;
      const block = Object.values(created).find((row) => row.kind === "SETTING" && row.key === key)!;
      settings.push({ key, name, description, blockId: block.id });
      return { ...scene, environmentKey: key };
    });
    return { identity: { ...studio.identity, settings }, scenes };
  }

  /** Write the screenplay, compile every scene, then leave a durable prepared run. */
  private nativeCatalog(studio: StudioState, snapshot: ProductionSnapshot) {
    const cast: Array<{ key: string; name: string; description: string; assetId?: string; blockId?: string }> = [];
    for (const row of studio.identity.cast) {
      const block = row.blockId ? snapshot.lockedBlocks[row.blockId] : undefined;
      const assetId = block?.source?.assetIds?.[0];
      cast.push({ key: row.key, name: row.name, description: canonicalAppearanceText(block) || row.description,
        ...(assetId && snapshot.assets[assetId] ? { assetId } : {}), ...(row.blockId ? { blockId: row.blockId } : {}) });
    }
    for (const block of Object.values(snapshot.lockedBlocks ?? {}).filter((entry) => entry.kind === "CHARACTER" && entry.status !== "archived")) {
      if (cast.some((row) => row.blockId === block.id || normalizeEntityKey(row.key) === normalizeEntityKey(block.key))) continue;
      const assetId = block.source?.assetIds?.[0];
      cast.push({ key: block.key, name: block.label, description: canonicalAppearanceText(block),
        ...(assetId && snapshot.assets[assetId] ? { assetId } : {}), blockId: block.id });
    }
    const settings = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "SETTING" && block.status !== "archived")
      .map((block) => ({ key: block.key, label: block.label, description: canonicalAppearanceText(block),
        ...(block.source?.assetIds?.[0] ? { assetId: block.source.assetIds[0] } : {}) }));
    const props = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "PROP" && block.status !== "archived")
      .map((block) => ({ key: block.key, label: block.label, description: canonicalAppearanceText(block),
        ...(block.source?.assetIds?.[0] ? { assetId: block.source.assetIds[0] } : {}) }));
    return { cast, settings, props };
  }

  private nativePictures(studio: StudioState, snapshot: ProductionSnapshot,
    catalog: ReturnType<StudioService["nativeCatalog"]>): Array<{ slot: number; label: string; path: string }> {
    void studio;
    const roots = productionMediaRoots(this.deps.outDir);
    const pictures: Array<{ slot: number; label: string; path: string }> = [];
    const add = (label: string, assetId?: string) => {
      if (pictures.length >= 6 || !assetId) return;
      const asset = snapshot.assets[assetId];
      if (!asset) return;
      pictures.push({ slot: pictures.length + 1, label, path: resolveMediaPath(asset.path, roots) });
    };
    for (const row of catalog.cast) add(row.name, row.assetId);
    for (const row of catalog.settings) add(row.label, row.assetId);
    for (const row of catalog.props) add(row.label, row.assetId);
    return pictures;
  }

  private nativeMedia(snapshot: ProductionSnapshot, assetIds: string[]): { values: Record<string, FileValue>; references: Array<{ slot: string; sha256: string }> } {
    const roots = productionMediaRoots(this.deps.outDir);
    const values: Record<string, FileValue> = {};
    const references: Array<{ slot: string; sha256: string }> = [];
    assetIds.forEach((id, index) => {
      const asset = snapshot.assets[id];
      if (!asset) throw new Error(`NATIVE_REFERENCE_MISSING: production asset ${id} is not indexed.`);
      const path = resolveMediaPath(asset.path, roots);
      const bytes = readFileSync(path);
      const extension = basename(path).split(".").pop()?.toLowerCase();
      const slot = `image${index + 1}`;
      values[slot] = { bytes, name: basename(path),
        type: extension === "jpg" || extension === "jpeg" ? "image/jpeg" : extension === "webp" ? "image/webp" : "image/png" };
      references.push({ slot, sha256: createHash("sha256").update(bytes).digest("hex") });
    });
    return { values, references };
  }

  private nativeScene(studio: StudioState, snapshot: ProductionSnapshot, plan: NativePlan, clip: NativeClip, index: number): StudioScenePlan {
    const findCast = (value: string) => studio.identity.cast.find((row) =>
      normalizeEntityKey(row.key) === normalizeEntityKey(value)
      || normalizeEntityKey(row.name) === normalizeEntityKey(value)
      || (!!row.blockId && normalizeEntityKey(snapshot.lockedBlocks[row.blockId]?.label ?? "") === normalizeEntityKey(value)));
    const characters = clip.characters.map((value) => {
      const row = findCast(value);
      if (!row) throw new Error(`NATIVE_PLAN_UNKNOWN_CHARACTER: "${value}" is not in the canonical cast. Use a key from the reference catalog.`);
      return row.key;
    });
    // The persisted plan's location key is authoritative. A fuzzy scene-label match is only a
    // legacy fallback; it must never substitute a different historical room for the planned one.
    const setting = Object.values(snapshot.lockedBlocks ?? {}).find((block) => block.kind === "SETTING"
      && (normalizeEntityKey(block.key) === normalizeEntityKey(clip.location) || normalizeEntityKey(block.label) === normalizeEntityKey(clip.location)))
      ?? matchingSettingBlock(snapshot, clip.location);
    if (!setting) throw new Error(`NATIVE_PLAN_UNKNOWN_LOCATION: "${clip.location}" has no canonical SETTING block. Use a label from the reference catalog.`);
    const propIds = clip.props.map((value) => {
      const prop = Object.values(snapshot.lockedBlocks ?? {}).find((block) => block.kind === "PROP"
        && (normalizeEntityKey(block.key) === normalizeEntityKey(value) || normalizeEntityKey(block.label) === normalizeEntityKey(value)));
      if (!prop) throw new Error(`NATIVE_PLAN_UNKNOWN_PROP: "${value}" has no canonical PROP block.`);
      return prop.key;
    });
    const produced = slugifyTitle(studio.title);
    const id = `${produced}-${episodeSlugOf(studio)}-sc${String(index + 1).padStart(3, "0")}`;
    return {
      id, number: index + 1, act: 1, title: clip.title, location: setting.label,
      environmentKey: setting.key, declaredOnly: true,
      characters: [...new Set(characters)], propIds: [...new Set(propIds)],
      synopsis: clip.brief, action: clip.brief, dialogue: [], shots: [],
      targetSeconds: clip.seconds, transition: index === plan.clips.length - 1 ? "end" : "cut",
      soundscape: "", music: "N/A", status: "planned",
    };
  }

  private nativeManifest(snapshot: ProductionSnapshot, refs: SceneReferences): NativeManifestReference[] {
    return (refs.pictures ?? []).map((picture) => {
      const asset = snapshot.assets[picture.assetId];
      const block = picture.blockId ? snapshot.lockedBlocks[picture.blockId] : undefined;
      return { picture: picture.picture, assetId: picture.assetId, label: picture.label, kind: picture.kind,
        ...(picture.key ? { key: picture.key } : {}), ...(picture.blockId ? { blockId: picture.blockId } : {}),
        ...(asset?.hash ? { hash: asset.hash } : {}), ...(block?.text ? { text: block.text } : {}) };
    });
  }

  private nativePromptState(raw: string, manifest: NativeManifestReference[]) {
    const analysis = analyzeNativePrompt(raw, manifest, { allowStandalonePictures: false });
    return { analysis, effective: analysis.normalization.prompt, receipt: nativePromptReceipt(analysis, manifest) };
  }

  private async compileNativeClip(studio: StudioState, scene: StudioScenePlan, clip: NativeClip, index: number,
    options: { force?: boolean; repairNotes?: string; previousIssues?: NativePromptIssue[] } = {}): Promise<StudioScenePlan> {
    const wasAccepted = scene.status === "accepted";
    const snapshot = this.deps.store.snapshot(studio.productionId);
    // The episode dependency graph is the single authority for this clip's Picture manifest.
    // It resolves environment aliases and excludes the rest of the franchise catalog.
    const graph = studio.creativePlan ? nativeDependencyGraph(snapshot, studio.creativePlan, { verifyFile: false }) : undefined;
    const dependency: NativeClipDependency | undefined = graph?.clips[index];
    const declared: StudioScenePlan = dependency ? { ...scene,
      characters: dependency.characters,
      ...(dependency.settingBlockKey ? { environmentKey: dependency.settingBlockKey } : {}),
      propIds: dependency.manifestProps } : scene;
    const refs = sceneReferences(snapshot, studio.identity, declared,
      studio.options.pureT2V ? [] : studio.options.references, undefined);
    const blockers = refs.missing.filter((item) => /^(?:character reference|SETTING:|environment plate|prop reference|reference capacity)/.test(item));
    if (!studio.options.pureT2V && blockers.length)
      throw new Error(`Ref2VA cannot render unreferenced subjects: ${blockers.join(", ")}. Create each missing character sheet, empty environment plate and required prop from the canonical blocks, then resume. The native prompt generator cannot see an image that does not exist and will not invent one.`);
    const enhancer = this.deps.apps.get(NATIVE_PROMPT_GENERATOR.appId);
    if (!enhancer) throw new Error(`The native prompt generator ${NATIVE_PROMPT_GENERATOR.appId} is not installed.`);
    const system = resolveNativeWriter(enhancer, NATIVE_PROMPT_GENERATOR.mode).system;
    const media = this.nativeMedia(snapshot, refs.assets);
    const key = nativePromptKey({ brief: clip.brief, seconds: clip.seconds, images: media.references,
      appId: enhancer.id, mode: NATIVE_PROMPT_GENERATOR.mode, model: NATIVE_PROMPT_GENERATOR.model,
      maxLength: NATIVE_PROMPT_GENERATOR.maxLength, systemSha256: createHash("sha256").update(system).digest("hex") });
    const manifest = this.nativeManifest(snapshot, refs);
    if (!options.force && scene.compileKey === key && scene.prompts?.length) {
      // A cached prompt is not trusted just because it exists. It is revalidated against the same
      // contract the execution endpoint uses before it can be marked compiled again.
      const raw = scene.rawPrompt ?? scene.prompts[0];
      const checked = this.nativePromptState(raw, manifest);
      const common = {
        ...declared, prompts: [checked.effective], rawPrompt: raw,
        rawPromptHash: checked.analysis.rawPromptHash, effectivePromptHash: checked.analysis.effectivePromptHash,
        promptNormalization: { changed: checked.analysis.normalization.changed, changes: checked.analysis.normalization.changes,
          diff: checked.analysis.normalization.diff },
        promptValidation: checked.receipt,
        ...(scene.compiledAt ? { compiledAt: scene.compiledAt } : {}),
      };
      if (!checked.analysis.ok)
        return { ...common, promptState: "failed", status: wasAccepted ? "accepted" : "planned",
          errors: [...new Set([...(scene.errors ?? []), ...checked.analysis.issues.map((issue) => `${issue.code}: ${issue.message}`)])] };
      return { ...common, windowSeconds: [clip.seconds],
        ...(scene.compileWindows ? { compileWindows: scene.compileWindows.map((window) => ({ ...window, prompt: checked.effective })) } : {}),
        promptState: "validated", status: wasAccepted ? "accepted" : "compiled" };
    }
    // Reference images are visual identity and location guidance, not a framing template. The
    // generator must open on the actual dramatic action with the declared participants already
    // placed, and must never add an undeclared character to a tightly staged clip.
    const manifestLines = manifest.map((row, slot) =>
      `Picture ${slot + 1} = ${row.kind === "setting" ? "environment" : row.kind === "prop" ? "prop" : "character"}: ${row.label ?? row.assetId}`).join("\n");
    const repair = options.repairNotes?.trim();
    const previous = (options.previousIssues ?? []).map((issue) => `${issue.code}: ${issue.message}`);
    const brief = `${clip.seconds}-second multishot scene. ${clip.brief}\n\n`
      + `Canonical reference manifest (ordered):\n${manifestLines}\n`
      + "Define EVERY listed picture as its own <Subject N> in subject_definitions, citing the matching <Picture N>. "
      + "An environment is a Subject, not a speaking character. Use only the declared characters; an off-screen voice is heard but is not visible and is not a reference subject. "
      + "Map every action and every spoken line to the character named by the brief; never swap the two character subjects. "
      + "The attached reference images define identity and location only: do not copy an environment plate's composition or use a reference image as the opening frame. "
      + "Open on the actual dramatic scene with the declared characters already positioned in their intended staging."
      + (repair ? `\nFocused repair direction: ${repair}` : "")
      + (previous.length ? `\nThe previous prompt for this exact clip failed the native execution contract: ${previous.join("; ")}. Regenerate a complete compliant prompt without changing dialogue, character pair, location, duration or beats.` : "");
    const started = performance.now();
    const text = (await this.deps.runner.generateText(enhancer, {
      prompt_mode: NATIVE_PROMPT_GENERATOR.mode,
      writer_backend: "comfyui",
      model: NATIVE_PROMPT_GENERATOR.model,
      prompt: brief,
      ...media.values,
    } as Values, this.signalFor(studio))).trim();
    const checked = this.nativePromptState(text, manifest);
    // Syntax validation is structural; the contract below is the semantic reference contract.
    // A malformed section is recorded as a failed prompt and never marked compiled.
    const sectionProblems = nativePromptProblems(checked.effective);
    const issues: NativePromptIssue[] = [
      ...sectionProblems.map((message): NativePromptIssue => ({ code: "PROMPT_SECTIONS", message })),
      ...checked.analysis.issues,
    ];
    this.recordIntelligence(studio, {
      task: "h3_prompt", backend: "comfyui-prompt-enhancer", model: NATIVE_PROMPT_GENERATOR.model,
      at: now(), ms: Math.max(0, Math.round((performance.now() - started) * 10) / 10),
      systemSha256: createHash("sha256").update(system).digest("hex"),
      userSha256: createHash("sha256").update(brief).digest("hex"),
      references: media.references,
      requestParameters: { temperature: NATIVE_PROMPT_GENERATOR.temperature, top_k: NATIVE_PROMPT_GENERATOR.topK,
        top_p: NATIVE_PROMPT_GENERATOR.topP, min_p: NATIVE_PROMPT_GENERATOR.minP,
        repetition_penalty: NATIVE_PROMPT_GENERATOR.repetitionPenalty, thinking: NATIVE_PROMPT_GENERATOR.thinking,
        max_length: NATIVE_PROMPT_GENERATOR.maxLength, backend: "comfyui" },
    });
    const provenance = {
      ...declared, prompts: [checked.effective], rawPrompt: text, rawPromptHash: checked.analysis.rawPromptHash,
      effectivePromptHash: checked.analysis.effectivePromptHash,
      promptNormalization: { changed: checked.analysis.normalization.changed, changes: checked.analysis.normalization.changes,
        diff: checked.analysis.normalization.diff },
      promptValidation: { ...checked.receipt, ok: issues.length === 0, issues: [...issues] },
      compileKey: key,
    };
    if (issues.length)
      return { ...provenance, windowSeconds: [clip.seconds], promptState: "failed", status: "planned",
        compileWindows: [{ key, prompt: checked.effective }],
        errors: issues.map((issue) => `${issue.code}: ${issue.message}`) };
    return { ...provenance, windowSeconds: [clip.seconds], compiledAt: now(), status: wasAccepted ? "accepted" : "compiled",
      promptState: "validated", compileWindows: [{ key, prompt: checked.effective }], errors: [] };
  }

  private nativeIdentityManifest(snapshot: ProductionSnapshot, refs: SceneReferences) {
    const style = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "STYLE" && block.text?.trim())
      .map((block) => ({ key: block.key, hash: block.hash, assetId: block.source?.assetIds?.[0], text: block.text }))[0];
    const entities = (refs.pictures ?? []).filter((picture) => picture.blockId).map((picture) => {
      const block = picture.blockId ? snapshot.lockedBlocks[picture.blockId] : undefined;
      return { key: block?.key, label: picture.label, hash: block?.hash, assetId: picture.assetId,
        entityKind: block?.entityKind, picture: picture.picture, kind: block?.kind };
    });
    return { ...(style ? { style } : {}), entities };
  }

  private nativeRunScenes(studio: StudioState, compiled: StudioScenePlan[]): ProductionRunScene[] {
    const snapshot = this.deps.store.snapshot(studio.productionId);
    const graph = studio.creativePlan ? nativeDependencyGraph(snapshot, studio.creativePlan, { verifyFile: false }) : undefined;
    return compiled.map((scene, index) => {
      const dependency = graph?.clips[index];
      const declared: StudioScenePlan = dependency ? { ...scene, characters: dependency.characters,
        ...(dependency.settingBlockKey ? { environmentKey: dependency.settingBlockKey } : {}),
        propIds: dependency.manifestProps } : scene;
      const refs = sceneReferences(snapshot, studio.identity, declared,
        studio.options.pureT2V ? [] : studio.options.references, undefined);
      const explicitCount = studio.options.pureT2V ? 0 : studio.options.references.filter((id) => refs.assets.includes(id)).length;
      const built = buildSegmentWindows(scene, [nativeH3FrameCount(Math.max(5, Math.round(scene.targetSeconds * 24)))], studio.identity,
        studio.productionId, refs.assets, refs, explicitCount);
      const next = this.runScene(studio.productionId, scene, studio.options, studio.identity, refs.assets);
      const styleText = studio.identity.style || studio.options.style || "";
      const characters = [...new Set((refs.pictures ?? []).filter((picture) => picture.kind === "character").map((picture) => picture.label))];
      const props = [...new Set((refs.pictures ?? []).filter((picture) => picture.kind === "prop").map((picture) => picture.label))];
      next.referenceAssetIds = refs.assets;
      const manifest = this.nativeManifest(snapshot, refs);
      next.renderConfig = { ...next.renderConfig, ...built,
        global_prompt: scene.prompts?.[0] ?? next.renderConfig.global_prompt ?? "",
        reference_manifest: manifest.map(({ text: _text, ...row }) => row), reference_asset_ids: refs.assets,
        // The immutable execution unit: prompt hash, ordered manifest, identity text and the
        // contract receipt the HTTP endpoint revalidates before admission.
        native_prompt_contract: {
          version: scene.promptValidation?.version ?? 1,
          promptHash: scene.effectivePromptHash ?? "",
          rawPromptHash: scene.rawPromptHash ?? "",
          manifest: manifest.map(({ text: _text, ...row }) => row),
          validation: scene.promptValidation,
          mode: "ref2va",
        },
        ...((refs.omitted ?? []).length ? { reference_omitted: refs.omitted } : {}),
        identity_manifest: this.nativeIdentityManifest(snapshot, refs),
        locked_report: { mode: "ref2va", dialogueFree: false,
          segments: [{ index: 0, identities: { characters, speakers: [], props } }],
          style: { medium: styleText ? { style: [styleText] } : {} } },
      };
      next.targetDurationSeconds = built.target_frames / 24;
      return next;
    });
  }

  /** Persist the creative director's identity definitions into the existing Locked Block
   *  registry before any strict reference validation. Existing canonical identities are reused
   *  byte-for-byte; only genuinely new keys create blocks. */
  private async bootNativeIdentities(studio: StudioState, plan: NativePlan, runId: string): Promise<StudioState> {
    const productionId = studio.productionId;
    const actor = { kind: "agent" as const, id: "studio-native" };
    const definitions: NativeIdentityDefinition[] = plan.identities ?? [];
    if (plan.style?.trim()) {
      const existingStyle = Object.values(this.deps.store.snapshot(productionId).lockedBlocks ?? {})
        .find((block) => block.kind === "STYLE" && block.text?.trim());
      if (!existingStyle) {
        this.deps.store.recordLockedBlock(productionId, {
          kind: "STYLE", key: "NATIVE_STYLE", label: `${studio.title} style`, text: plan.style.trim(), isDefault: true,
          source: { method: "text", episodeId: studio.episodeId },
        }, actor, `native-style:${productionId}:${studio.episodeId}:${studio.title}`);
      }
    }
    for (const definition of definitions) {
      const kind = definition.kind === "character" ? "CHARACTER" : definition.kind === "setting" ? "SETTING" : "PROP";
      const wanted = normalizeEntityKey(definition.key);
      let snapshot = this.deps.store.snapshot(productionId);
      const sameKey = Object.values(snapshot.lockedBlocks ?? {}).find((block) => normalizeEntityKey(block.key) === wanted && block.status !== "archived");
      if (sameKey && sameKey.kind !== kind)
        throw new Error(`NATIVE_IDENTITY_CONFLICT: key ${definition.key} is already a ${sameKey.kind} block, not a ${kind}. Use a stable distinct key.`);
      let block = sameKey ?? Object.values(snapshot.lockedBlocks ?? {}).find((entry) => entry.kind === kind && entry.status !== "archived"
        && (normalizeEntityKey(entry.label) === normalizeEntityKey(definition.label)
          || entry.aliases.some((alias) => normalizeEntityKey(alias) === normalizeEntityKey(definition.label))));
      const role = nativeReferenceRole(definition, plan.clips);
      const view = nativeReferenceView(definition);
      const provenance = studio.provenance ?? (studio.identity.franchise ? "franchise" : "original");
      const acceptedAsset = block ? referenceEligibility(snapshot, block, { verifyFile: true }).accepted : false;
      const authority = nativeIdentityAuthority({ provenance, existing: block?.source?.authority,
        existingBlock: Boolean(block), hasAcceptedAsset: acceptedAsset, requiredAttributes: definition.requiredAttributes,
        variant: Boolean(block?.variantOf) });
      const metadata = {
        authority, referenceRole: role, referenceView: view,
        ...(definition.requiredAttributes?.length ? { requiredAttributes: [...definition.requiredAttributes] } : {}),
        ...(block?.source?.designIntent ? {} : { designIntent: block?.text ?? definition.description }),
        ...(acceptedAsset && !block?.source?.establishedAt ? { establishedAt: block?.updatedAt ?? now() } : {}),
      };
      if (!block) {
        const created = this.deps.store.recordLockedBlock(productionId, {
          kind, key: definition.key, label: definition.label, text: definition.description,
          aliases: [...new Set([definition.label, ...(definition.aliases ?? [])].filter(Boolean))],
          ...(kind === "CHARACTER" && definition.entityKind ? { entityKind: definition.entityKind } : {}),
          ...(kind === "SETTING" && definition.zones?.length ? { zones: definition.zones } : {}),
          ...(kind === "SETTING" && definition.fixtures?.length ? { fixtures: definition.fixtures } : {}),
          ...(kind === "PROP" && definition.critical === true ? { critical: true } : {}),
          source: { method: "text", episodeId: studio.episodeId, ...metadata },
        }, actor, `native-identity:${productionId}:${kind}:${definition.key}:${studio.episodeId}`).lockedBlocks;
        block = Object.values(created).find((entry) => normalizeEntityKey(entry.key) === wanted && entry.kind === kind);
      } else {
        // A reused legacy block may carry a generic placeholder ("the physical geography ... is
        // fixed") instead of the persisted creative plan's actual visual identity. Before an
        // accepted reference exists, the plan description is the current episode's design intent.
        // Once an accepted image establishes the identity, its pixels and text are not rewritten.
        const planText = clean(definition.description);
        const textOverride = !acceptedAsset && planText && planText !== clean(block.text) ? planText : undefined;
        const changed = Boolean(textOverride) || block.source?.authority !== authority || block.source?.referenceRole !== role
          || block.source?.referenceView !== view || (!block.source?.designIntent)
          || (definition.requiredAttributes?.length ? JSON.stringify(block.source?.requiredAttributes ?? []) !== JSON.stringify(definition.requiredAttributes) : false)
          || (kind === "PROP" && definition.critical === true && block.critical !== true);
        if (changed) {
          const updated = this.deps.store.recordLockedBlock(productionId, {
            id: block.id, kind: block.kind, key: block.key, label: block.label,
            text: textOverride ?? block.text,
            ...(kind === "PROP" && definition.critical === true ? { critical: true } : {}),
            source: { ...block.source, ...metadata,
              ...(textOverride ? { designIntent: textOverride,
                identityTextHistory: [...(block.source?.identityTextHistory ?? []), { text: block.text, hash: block.hash,
                  reason: "Native creative-plan identity description replaced a stale reusable block text before reference generation",
                  at: now(), commandKey: `native-identity-text:${productionId}:${block.id}:${studio.episodeId}` }] } : {}) },
          }, actor, `native-identity-meta:${productionId}:${block.id}:${authority}:${role}`).lockedBlocks;
          block = updated[block.id] ?? block;
        }
      }
      if (!block) throw new Error(`NATIVE_IDENTITY_FAILED: ${kind} ${definition.key} was not persisted.`);
    }
    const snapshot = this.deps.store.snapshot(productionId);
    const cast = studio.identity.cast.map((row) => ({ ...row }));
    for (const definition of definitions.filter((row) => row.kind === "character")) {
      const wanted = normalizeEntityKey(definition.key);
      const block = Object.values(snapshot.lockedBlocks ?? {}).find((entry) => entry.kind === "CHARACTER" && entry.status !== "archived" && normalizeEntityKey(entry.key) === wanted);
      if (!block) continue;
      const existing = cast.find((row) => row.blockId === block.id || normalizeEntityKey(row.key) === wanted);
      const description = canonicalAppearanceText(block);
      if (existing) {
        if (description && existing.description !== description) existing.description = description;
        continue;
      }
      cast.push({ key: block.key, name: block.label, source: block.source?.assetIds?.length ? "production-asset" : "design",
        description, recurring: true, blockId: block.id });
    }
    const settings = studio.identity.settings.map((row) => ({ ...row }));
    for (const definition of definitions.filter((row) => row.kind === "setting")) {
      const wanted = normalizeEntityKey(definition.key);
      const block = Object.values(snapshot.lockedBlocks ?? {}).find((entry) => entry.kind === "SETTING" && entry.status !== "archived" && normalizeEntityKey(entry.key) === wanted);
      if (!block) continue;
      const existing = settings.find((row) => row.blockId === block.id || normalizeEntityKey(row.key) === wanted);
      const description = canonicalAppearanceText(block);
      if (existing) {
        if (description && existing.description !== description) existing.description = description;
        continue;
      }
      settings.push({ key: block.key, name: block.label, description, blockId: block.id });
    }
    const styleBlock = Object.values(snapshot.lockedBlocks ?? {}).find((entry) => entry.kind === "STYLE" && entry.text?.trim());
    const identity = { ...studio.identity, cast, settings,
      style: styleBlock?.text.trim() || plan.style?.trim() || studio.identity.style, approval: "draft" as const };
    return this.patch(studio, runId, {
      creativePlan: { ...plan, identities: definitions },
      identity,
      options: { ...studio.options, style: identity.style },
      progress: this.progress(studio, this.run(productionId, runId), "plan",
        `native identity registry: ${identity.cast.length} character(s), ${identity.settings.length} setting(s), ${definitions.filter((row) => row.kind === "prop").length} prop(s)`),
    }, "native-identities");
  }

  /** One-time identity bootstrap for an already-persisted clip plan whose response predates the
   *  identity field. It defines the universe; it never retells or changes the clip plan. */
  private async bootstrapNativeIdentities(studio: StudioState, plan: NativePlan, runId: string): Promise<NativePlan> {
    const snapshot = this.deps.store.snapshot(studio.productionId);
    const catalog = this.nativeCatalog(studio, snapshot);
    const text = await this.intelligenceText(studio, {
      task: "identity_bootstrap", system: NATIVE_IDENTITY_SYSTEM,
      prompt: nativeIdentityPrompt({ plan, cast: catalog.cast, settings: catalog.settings, props: catalog.props }),
      maxTokens: 4000,
    });
    const parsed = parseNativeIdentities(text);
    if (!parsed.identities.length)
      throw new Error("NATIVE_IDENTITIES_INVALID: the identity designer returned no usable identities; the persisted clip plan was not changed.");
    const next: NativePlan = { ...plan, ...(parsed.style ? { style: parsed.style } : {}), identities: parsed.identities };
    this.patch(studio, runId, { creativePlan: next,
      progress: this.progress(studio, this.run(studio.productionId, runId), "plan", "identity bootstrap for the persisted clip plan") },
      "native-identities-ready");
    return this.run(studio.productionId, runId).studio!.creativePlan ?? next;
  }

  /** Add only the canonical characters actually used by the plan to the Studio cast. The
   *  catalog may list every production character, but reference generation follows the plan. */
  private ensureNativeCastFromClips(studio: StudioState, plan: NativePlan, runId: string): StudioState {
    const snapshot = this.deps.store.snapshot(studio.productionId);
    const cast = [...studio.identity.cast];
    let changed = false;
    for (const key of new Set(plan.clips.flatMap((clip) => clip.characters))) {
      const wanted = normalizeEntityKey(key);
      if (cast.some((row) => normalizeEntityKey(row.key) === wanted || (!!row.blockId && normalizeEntityKey(row.blockId) === wanted))) continue;
      const block = Object.values(snapshot.lockedBlocks ?? {}).find((entry) => entry.kind === "CHARACTER" && entry.status !== "archived"
        && (normalizeEntityKey(entry.key) === wanted || normalizeEntityKey(entry.label) === wanted
          || entry.aliases.some((alias) => normalizeEntityKey(alias) === wanted)));
      if (!block) continue;
      cast.push({ key: block.key, name: block.label, source: block.source?.assetIds?.length ? "production-asset" : "design",
        description: canonicalAppearanceText(block), recurring: true, blockId: block.id });
      changed = true;
    }
    if (!changed) return studio;
    return this.patch(studio, runId, { identity: { ...studio.identity, cast } }, "native-cast");
  }

  /** Native clips need durable production-scene records for candidate bindings, even though they
   *  do not use observations. Create only the missing records, idempotently. */
  private ensureNativeScenes(studio: StudioState) {
    if (studio.options.creative !== "native" || !studio.episodeId || !studio.scenes.length) return;
    const existing = new Set(this.deps.store.snapshot(studio.productionId).scenes.map((scene) => scene.id));
    const actor = { kind: "agent" as const, id: "studio-native" };
    for (const [index, scene] of studio.scenes.entries()) {
      if (!scene?.id || existing.has(scene.id)) continue;
      this.deps.store.createScene(studio.productionId, { id: scene.id, episodeId: studio.episodeId, number: index + 1,
        title: scene.title, summary: scene.synopsis }, actor, `native-scene:${studio.productionId}:${scene.id}`);
      existing.add(scene.id);
    }
  }

  /** Backfill the native compiled prompt into a persisted run scene whose render config predates
   *  `global_prompt`. This is recovery only: the prompt bytes already exist and are not regenerated. */
  private ensureNativeRecovery(run: ProductionRun): ProductionRun {
    if (run.studio?.options.creative !== "native") return run;
    this.ensureNativeScenes(run.studio);
    let changed = false;
    const scenePlan = run.scenePlan.map((scene, index) => {
      if (scene.renderConfig?.global_prompt) return scene;
      const prompt = run.studio!.scenes.find((compiled) => compiled.id === scene.sceneId)?.prompts?.[0];
      if (!prompt) return scene;
      changed = true;
      return { ...scene, renderConfig: { ...scene.renderConfig, global_prompt: prompt } };
    });
    if (!changed) return run;
    this.deps.store.updateProductionRun(run.productionId, run.id, { scenePlan },
      { kind: "agent", id: "studio-native" }, `native-global-prompt:${run.id}:${run.revision}`);
    return this.run(run.productionId, run.id);
  }

  private async prepareNative(productionId: string, runId: string, studio: StudioState) {
    let current = studio;
    const run = this.run(productionId, runId);
    let plan = current.creativePlan;
    if (!plan) {
      const snapshot = this.deps.store.snapshot(productionId);
      const catalog = this.nativeCatalog(current, snapshot);
      const pictures = this.nativePictures(current, snapshot, catalog);
      current = this.patch(current, runId, {
        progress: this.progress(current, run, "plan", "planning natural clips with the creative director"),
      }, "native-plan");
      const text = await this.intelligenceText(current, {
        task: "creative_plan", system: NATIVE_CREATIVE_SYSTEM,
        prompt: nativePlanPrompt({
          brief: current.brief, productionTitle: current.title, requestedSeconds: current.requestedDurationSeconds,
          cast: catalog.cast.map((row) => ({ key: row.key, name: row.name, description: row.description })),
          settings: catalog.settings, props: catalog.props,
          style: current.identity.style || current.options.style,
          previousEpisodes: snapshot.episodes.filter((episode) => episode.id !== current.episodeId).slice(-6).map((episode) => ({ title: episode.title })),
          attachedPictures: pictures.map((picture) => ({ slot: picture.slot, label: picture.label })),
          originalProduction: current.provenance === "original",
          catalogEmpty: catalog.cast.length === 0 && catalog.settings.length === 0 && catalog.props.length === 0,
        }),
        images: pictures.map((picture) => picture.path),
        maxTokens: 4096,
      });
      plan = parseNativePlan(text, current.requestedDurationSeconds);
      validateNativeCharacterLimits(plan, { visible: current.options.maxVisibleCharacters, speaking: current.options.maxSpeakingCharacters });
      current = this.patch(current, runId, { creativePlan: plan,
        progress: this.progress(current, run, "plan", `planned ${plan.clips.length} natural clips`),
      }, "native-plan-ready");
    }
    // A persisted plan that predates the identity field has no way to resolve its own keys.
    // Establish the universe once, without retelling or changing the clip plan.
    const currentCatalog = this.nativeCatalog(current, this.deps.store.snapshot(productionId));
    if (!plan.identities?.length && (!currentCatalog.cast.length || !currentCatalog.settings.length)) {
      plan = await this.bootstrapNativeIdentities(current, plan, runId);
      current = this.run(productionId, runId).studio!;
    }
    // Persist the creative identities before strict reference validation. Existing canonical
    // blocks are reused; only genuinely new keys create blocks.
    current = await this.bootNativeIdentities(current, plan, runId);
    current = this.ensureNativeCastFromClips(current, plan, runId);

    const snapshot = this.deps.store.snapshot(productionId);
    const compiled: StudioScenePlan[] = [];
    for (const [index, clip] of plan.clips.entries()) {
      const base = this.nativeScene(current, snapshot, plan, clip, index);
      // Carry a completed clip's durable prompt forward so a prepare retry reads its
      // content-addressed key instead of calling the native generator again.
      const prior = current.scenes.find((row) => row.id === base.id);
      const seed = prior ? { ...base,
        ...(prior.prompts?.length ? { prompts: prior.prompts } : {}),
        ...(prior.windowSeconds?.length ? { windowSeconds: prior.windowSeconds } : {}),
        ...(prior.compiledAt ? { compiledAt: prior.compiledAt } : {}),
        ...(prior.compileKey ? { compileKey: prior.compileKey } : {}),
        ...(prior.compileWindows?.length ? { compileWindows: prior.compileWindows } : {}),
        ...(prior.status === "compiled" ? { status: "compiled" as const } : {}),
        ...(prior.status === "accepted" ? { status: "accepted" as const } : {}),
      } : base;
      const scene = await this.compileNativeClip(current, seed, clip, index);
      compiled.push(scene);
      const live = this.run(productionId, runId).studio!;
      current = this.patch(live, runId, {
        scenes: [...live.scenes.filter((row) => row.id !== scene.id), scene],
        progress: this.progress(live, run, "compile", `native clip ${index + 1}/${plan.clips.length}: ${scene.title}`),
      }, `native-clip:${scene.id}`);
      if (scene.status !== "compiled" && scene.status !== "accepted") {
        const detail = (scene.errors ?? []).join(" | ") || "the native prompt failed contract validation";
        throw new Error(`NATIVE_PROMPT_CONTRACT_INVALID: clip ${index + 1} (${scene.title}): ${detail}. The raw prompt is preserved; no GPU render was attempted and no later clip was compiled.`);
      }
    }
    const runScenes = this.nativeRunScenes(current, compiled);
    const seconds = runScenes.reduce((sum, row) => sum + row.targetDurationSeconds, 0);
    this.ensureNativeScenes({ ...current, scenes: compiled });
    const live = this.run(productionId, runId).studio!;
    current = this.patch(live, runId, {
      scenes: compiled, creativePlan: plan, compilePlanVersion: PACING_VERSION,
      plannedDurationSeconds: Math.round(seconds * 100) / 100,
      scriptReview: { performed: true, issues: [], repairs: [],
        acts: [{ index: 1, title: "Native clips", scenes: compiled.length, seconds: Math.round(seconds * 100) / 100 }],
        totalSeconds: Math.round(seconds * 100) / 100 },
      progress: { ...this.progress(live, { ...run, scenePlan: runScenes }, "render", "rendering the native clips"),
        scenesTotal: runScenes.length, completedScenes: runScenes.filter((scene) => scene.status === "approved").length,
        percent: runScenes.length ? Math.round((runScenes.filter((scene) => scene.status === "approved").length / runScenes.length) * 100) : 0,
        stage: "render" },
      limitations: [...live.limitations,
        ...(Math.abs(seconds - current.requestedDurationSeconds) > current.requestedDurationSeconds * 0.1
          ? [`The native clip plan runs ${seconds.toFixed(2)}s for a ${current.requestedDurationSeconds}s request; the story was not padded or truncated.`] : []),
        "Native creative path: technical media validation only; no artistic QA or automatic repair."],
    }, "native-prepared");
    // The entire episode is audited through the same preparation and preflight code the HTTP
    // endpoint uses. A deterministic prompt/reference defect must stop the run here, before the
    // first GPU submission, not after a successful earlier clip.
    const preparedRun = this.run(productionId, runId);
    const readiness = auditNativeProductionReadiness({
      snapshot: this.deps.store.snapshot(productionId),
      run: { ...preparedRun, scenePlan: runScenes, studio: { ...current, scenes: compiled } },
      apps: this.deps.apps,
    });
    if (!readiness.ok) {
      const detail = readiness.clips.filter((clip) => !clip.ok)
        .map((clip) => `clip ${clip.index + 1} (${clip.title}): ${clip.issues.map((issue) => issue.message).join("; ")}`)
        .join(" || ");
      this.deps.store.updateProductionRun(productionId, runId, {
        scenePlan: runScenes, stage: "awaiting_human", status: "paused", currentSceneIndex: 0,
        errors: [...new Set([...preparedRun.errors, `NATIVE_RENDER_READINESS_FAILED: ${detail}`])],
      }, { kind: "agent", id: "studio" }, `studio:${runId}:native-readiness-failed:${preparedRun.revision}`);
      throw new Error(`NATIVE_RENDER_READINESS_FAILED: ${detail}`);
    }
    const preparedAt = this.run(productionId, runId).revision;
    this.deps.store.updateProductionRun(productionId, runId, {
      scenePlan: runScenes, stage: "render", status: "prepared", currentSceneIndex: 0, errors: [],
      renderConfig: { ...run.renderConfig, profile: current.options.profile, prompt_enhancer: false,
        conditioning: current.options.pureT2V ? "t2v" : "ref2va" },
    }, { kind: "agent", id: "studio" }, `studio:${runId}:native-prepared:${preparedAt}`);
  }

  private async prepare(productionId: string, runId: string) {
    let run = this.run(productionId, runId);
    let studio = run.studio!;
    if (studio.options.creative === "native") {
      await this.prepareNative(productionId, runId, studio);
      return;
    }
    if (studio.progress.stage === "design" || studio.progress.stage === "write" || studio.progress.stage === "plan") {
      if (!studio.design) {
        // One canonical pass before any scene or reference: read the commission, preserve its
        // explicit requirements, and write the blocks every later stage consumes.
        const canonical = Object.values(this.deps.store.snapshot(productionId).lockedBlocks ?? {})
          .find((block) => block.kind === "STYLE" && !!block.text?.trim());
        // Capture the persisted rejected/interrupted design BEFORE the progress patch: it is the
        // exact evidence to revalidate on resume, not a new commission.
        const persistedDesign = studio.designQa?.finalDesign;
        studio = this.patch(studio, runId, { progress: this.progress(studio, run, "design", "reading the commission for the canonical design") }, "design");
        const proposed = persistedDesign ?? await this.productionDesign(studio);
        if (studio.options.style.trim()) proposed.style = studio.options.style.trim();
        else if (canonical?.text.trim()) proposed.style = canonical.text.trim();
        const validated = await this.validateDesign(studio, runId, proposed);
        if (validated.report.status === "blocked") {
          this.patch(studio, runId, { designQa: validated.report }, `design-blocked:${runId}:${validated.report.attempts}`);
          const blocking = blockingDesignFindings(validated.report.findings);
          throw new Error(`DESIGN_QA_BLOCKED: ${blocking.slice(0, 8).map((row) => `${row.category}: ${row.finding}`).join(" | ")}`);
        }
        const design = validated.design;
        const identity = this.applyDesign(studio, design);
        // A design-authored cast on an explicitly original brief is not a library franchise.
        const libraryCast = studio.identity.cast.some((row) => row.source === "character-library");
        const franchise = declaresOriginalProduction(studio.brief) && !libraryCast ? undefined : studio.identity.franchise;
        studio = this.patch(studio, runId, {
          design,
          designQa: validated.report,
          options: { ...studio.options, style: design.style },
          identity: { ...studio.identity, cast: identity.cast, settings: identity.settings, style: identity.style,
            ...(franchise ? { franchise } : { franchise: undefined }) },
          progress: this.progress(studio, run, "design", "canonical production design"),
        }, "design");
        this.log(`studio: design — ${design.entities.length} entities, ${design.settings.length} environments, ${design.props.length} props, dialogue-free=${design.dialogueFree}`);
      }
      studio = this.patch(studio, runId, { progress: this.progress(studio, run, "write", "writing the screenplay") }, "write");
      const scaffold = planActs(studio.requestedDurationSeconds);
      const produced = slugifyTitle(studio.title);
      const placeholders = scaffoldScenes(scaffold, { productionSlug: produced, episodeSlug: episodeSlugOf(studio) });
      const writer = new StudioWriter(this.complete(studio), { log: (message) => this.log(message) });
      const plates = Object.values(this.deps.store.snapshot(productionId).lockedBlocks ?? {})
        .filter((block) => block.kind === "SETTING" && block.status !== "archived" && (block.source?.assetIds?.length ?? 0) > 0)
        .map((block) => block.label);
      const result = await writer.writeEpisode({
        brief: studio.brief, title: studio.episodeTitle ?? studio.title, ...(studio.identity.franchise ? { franchise: studio.identity.franchise } : {}),
        cast: studio.identity.cast, scaffold, scaffoldScenes: placeholders,
        actInfo: (act) => scaffold.acts[act - 1] ?? { title: `Act ${act}`, purpose: "advance the story" },
        language: studio.options.language, tone: studio.options.tone, audience: studio.options.audience,
        style: studio.options.style, shotContract: !!studio.shotContract,
        design: studio.design, dialogueFree: studio.design?.dialogueFree === true,
        locations: [...new Set(plates)].slice(0, 60),
        onProgress: (done, total, act) => this.log(`studio: wrote act ${act} (${done}/${total})`),
      });
      // A pause or cancel that landed while the writer was answering must not be checkpointed as
      // a completed screenplay. The output is durable only while the run is still active.
      this.assertActive(studio);
      // The writer may add an original recurring character; declare it before compiling prompts.
      studio = this.registerNovelCast(studio, result.scenes);
      // Repair blocking script defects once, then re-validate.
      const castKeys = studio.identity.cast.map((row) => row.key);
      const validate = (scenes: StudioScenePlan[]) => {
        const checked = validateScreenplay(scenes, { requestedSeconds: studio.requestedDurationSeconds, castKeys, language: studio.options.language,
          ...(studio.shotContract ? { tolerance: 0.05 } : {}) });
        if (studio.shotContract) {
          for (const issue of checked.issues) if (issue.code === "shortfall" || issue.code === "overrun") issue.blocking = true;
          for (const scene of scenes) {
            try { bindStudioShots(scene, studio.identity); }
            catch (error) { checked.issues.push({ scene: scene.number, code: "shot-contract", message: (error as Error).message, blocking: true }); }
            if (!studio.design?.dialogueFree && !scene.shots.some((shot) => (shot.dialogue?.length ?? 0) > 0))
              checked.issues.push({ scene: scene.number, code: "no-dialogue",
                message: "H3 invents speech in every wordless window; this scene needs at least one spoken line.", blocking: true });
          }
        }
        return checked;
      };
      let scenes = studio.shotContract
        ? result.scenes.map(scene => normalizeBeatContract(coerceInserts(demoteNarrators(scene, studio.identity), studio.identity)))
        : result.scenes;
      let validation = validate(scenes);
      // Two repair passes: the first fixes structure, the second the remaining semantics.
      // A deterministic beat pass before each validation keeps a legacy plan from deadlocking.
      for (let attempt = 0; attempt < 2 && validation.issues.some((issue) => issue.blocking); attempt += 1) {
        scenes = await writer.repair(scenes, validation.issues, { castKeys, language: studio.options.language });
        if (studio.shotContract) scenes = scenes.map(scene => normalizeBeatContract(coerceInserts(demoteNarrators(scene, studio.identity), studio.identity)));
        validation = validate(scenes);
      }
      // A scene is written only when the screenplay validates. Blocking structural defects are
      // never promoted to a checkpoint, with or without the shot contract.
      if (validation.issues.some(issue => issue.blocking)) {
        this.patch(studio, runId, { scriptReview: { ...studio.scriptReview, performed: true,
          totalSeconds: validation.totalSeconds, issues: validation.issues.map(issue => issue.message) } }, "preflight-blocked");
        throw new Error(validation.issues.filter(issue => issue.blocking).map(issue => issue.message).join("\n"));
      }
      // Mirror the written scene metadata into the production's own scene records.
      for (const scene of scenes) {
        try { this.deps.store.updateScene(productionId, scene.id, { title: scene.title, summary: scene.synopsis, characterIds: scene.characters }, { kind: "agent", id: "studio" }, `studio:scene:${scene.id}:${scene.title}`); } catch { /* a removed scene stays a run defect */ }
      }
      const environment = this.ensureSettings({ ...studio, scenes });
      const identity = environment.identity;
      studio = this.patch({ ...studio, scenes: environment.scenes, identity, scriptReview: {
        performed: true, issues: validation.issues.map((issue) => `scene ${issue.scene}: ${issue.message}`),
        repairs: result.writerNotes, acts: scaffold.acts.map((act) => ({ index: act.index, title: result.actTitles[act.index] ?? act.title, scenes: act.sceneCount, seconds: act.seconds })),
        totalSeconds: validation.totalSeconds,
      } }, runId, {
        episodeTitle: result.title ?? studio.episodeTitle ?? studio.title, ...(result.logline ? { logline: result.logline } : {}),
        plannedDurationSeconds: validation.totalSeconds, progress: this.progress(studio, run, "compile", "compiling native H3 prompts"),
        limitations: [...studio.limitations,
          ...(validation.shortfallSeconds > validation.totalSeconds * 0.1 ? [`The written story is ${validation.shortfallSeconds.toFixed(1)}s shorter than the request; it is not padded.`] : [])],
      }, "written");
      run = this.run(productionId, runId);
      studio = run.studio!;
    }
    if (studio.progress.stage === "compile") {
      const startedAt = now();
      const windowsOf = (scene: StudioScenePlan) => studio.shotContract ? scene.shots.length : groupShotsIntoWindows(scene).length;
      studio = this.patch(studio, runId, {
        compile: { sceneIndex: 0, scenesTotal: studio.scenes.length, windowIndex: 0, windowsTotal: 0,
          completedScenes: 0, reusedScenes: 0, reusedWindows: 0, startedAt, updatedAt: startedAt,
          message: "compiling native H3 prompts" },
        progress: { ...studio.progress, stage: "compile", message: "compiling native H3 prompts", updatedAt: startedAt },
      }, "compile-start");
      let compiled: StudioScenePlan[] = [];
      let reusedScenes = 0;
      let reusedWindows = 0;
      for (const [index, scene] of studio.scenes.entries()) {
        const result = await this.compileStudioScene(studio, scene);
        this.assertActive(studio);
        compiled.push(result.scene);
        reusedWindows += result.reusedWindows;
        const sceneWindows = windowsOf(result.scene);
        if (sceneWindows > 0 && result.reusedWindows >= sceneWindows) reusedScenes += 1;
        const live = this.run(productionId, runId).studio!;
        studio = this.patch(live, runId, {
          scenes: live.scenes.map((row) => row.id === result.scene.id ? result.scene : row),
          compile: this.compileProgress(live, index, sceneWindows, sceneWindows, {
            completedScenes: index + 1, reusedScenes, reusedWindows,
            message: `compiled scene ${index + 1}/${live.scenes.length}: ${result.scene.title}`,
          }),
          progress: { ...live.progress, stage: "compile", sceneIndex: index,
            message: `compiled scene ${index + 1}/${live.scenes.length}: ${result.scene.title}`, updatedAt: now() },
        }, `compiled:${result.scene.id}`);
        this.log(`studio: compiled ${index + 1}/${live.scenes.length} ${result.scene.title}` +
          (result.reusedWindows ? ` (${result.reusedWindows} window(s) reused)` : ""));
      }
      const persist = (scene: StudioScenePlan, index: number, message: string) => {
        const live = this.run(productionId, runId).studio!;
        studio = this.patch(live, runId, {
          scenes: live.scenes.map((row) => row.id === scene.id ? scene : row),
          compile: this.compileProgress(live, index, windowsOf(scene), windowsOf(scene), {
            completedScenes: live.compile?.completedScenes ?? 0, reusedScenes, reusedWindows, message,
          }),
          progress: { ...live.progress, stage: "compile", sceneIndex: index, message, updatedAt: now() },
        }, `compiled:${scene.id}:repair`);
      };
      compiled = await this.repairDurations(studio, compiled, persist);
      const refsByScene = new Map(compiled.map((scene) => [scene.id, studio.options.pureT2V
        ? { assets: [], byBlock: new Map<string, number>(), missing: [] as string[] }
        : sceneReferences(this.deps.store.snapshot(productionId), studio.identity, scene, studio.options.references, studio.design)]));
      // Preserve the render-attempt identity across a re-plan. The request key is built from
      // scene.attempts; resetting it would reuse the previous History request id and replay a
      // terminal failure instead of submitting a fresh attempt.
      const priorScenes = new Map(this.run(productionId, runId).scenePlan.map((row) => [row.sceneId, row]));
      const runScenes: ProductionRunScene[] = compiled.map((scene) => {
        const refs = refsByScene.get(scene.id)!;
        const next = this.runScene(productionId, scene, studio.options, studio.identity, refs.assets);
        const prior = priorScenes.get(scene.id);
        return prior ? { ...next, attempts: prior.attempts, errors: prior.errors } : next;
      });
      // segment_windows is built from the compiled prompts: one Director request per scene.
      for (const [index, scene] of compiled.entries()) {
        if (!scene.prompts?.length) continue;
        const lengths = (scene.windowSeconds ?? []).map((seconds) => Math.max(5, Math.round(seconds * 24)));
        const refs = refsByScene.get(scene.id)!;
        const explicitCount = studio.options.pureT2V ? 0 : studio.options.references.filter((id) => refs.assets.includes(id)).length;
        const built = buildSegmentWindows(scene, lengths, studio.identity, productionId, refs.assets, refs, explicitCount);
        const spec = JSON.parse(built.segment_windows) as { windows: unknown[] };
        const styleText = studio.design?.style || studio.options.style || "";
        const characters = [...new Set((refs.pictures ?? []).filter((picture) => picture.kind === "character").map((picture) => picture.label))];
        const props = [...new Set((refs.pictures ?? []).filter((picture) => picture.kind === "prop").map((picture) => picture.label))];
        const snapshot = this.deps.store.snapshot(productionId);
        const identityManifest = {
          style: Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "STYLE" && block.text?.trim())
            .map((block) => ({ key: block.key, hash: block.hash, assetId: block.source?.assetIds?.[0], text: block.text }))[0],
          entities: (refs.pictures ?? []).filter((picture) => picture.blockId).map((picture) => {
            const block = picture.blockId ? snapshot.lockedBlocks[picture.blockId] : undefined;
            return { key: block?.key, label: picture.label, hash: block?.hash, assetId: picture.assetId,
              entityKind: block?.entityKind, picture: picture.picture, kind: block?.kind };
          }),
        };
        runScenes[index].referenceAssetIds = refs.assets;
        runScenes[index].renderConfig = { ...runScenes[index].renderConfig, ...built,
          reference_manifest: refs.pictures ?? [],
          reference_asset_ids: refs.assets,
          ...((refs.omitted ?? []).length ? { reference_omitted: refs.omitted } : {}),
          identity_manifest: identityManifest,
          // The native video observer needs the same identity and style expectations as the
          // compiler; this is the authoritative locked-block execution report.
          locked_report: { mode: "ref2va", dialogueFree: studio.design?.dialogueFree === true,
            segments: spec.windows.map((_, window) => ({ index: window, identities: { characters, speakers: [], props } })),
            style: { medium: styleText ? { style: [styleText] } : {} } },
        };
        runScenes[index].targetDurationSeconds = built.target_frames / 24;
      }
      const compiledSeconds = runScenes.reduce((sum, scene) => sum + scene.targetDurationSeconds, 0);
      if (studio.shotContract && (compiledSeconds < studio.requestedDurationSeconds * 0.95 ||
          compiledSeconds > studio.requestedDurationSeconds * 1.05))
        throw new Error(`Native H3 windows compile to ${compiledSeconds.toFixed(2)}s for a ${studio.requestedDurationSeconds}s order.`);
      const validation = validateScreenplay(compiled, { requestedSeconds: studio.requestedDurationSeconds, castKeys: studio.identity.cast.map((row) => row.key), language: studio.options.language });
      // A scene whose written place has no canonical block must be visible before the cut ships:
      // it is rendered with its own description, not pinned to another room.
      const unpinned = compiled.flatMap((scene) => (scene.warnings ?? [])
        .filter((warning) => /no canonical SETTING block matches/.test(warning)));
      const missingReferences = [...new Set(compiled.flatMap(scene => refsByScene.get(scene.id)?.missing ?? []))];
      const live = this.run(productionId, runId).studio!;
      studio = this.patch(live, runId, {
        scenes: compiled, compilePlanVersion: PACING_VERSION,
        plannedDurationSeconds: compiledSeconds, scriptReview: { ...live.scriptReview, totalSeconds: Math.round(compiledSeconds * 100) / 100 },
        compile: this.compileProgress(live, compiled.length - 1, windowsOf(compiled.at(-1) ?? studio.scenes[0]),
          compiled.reduce((sum, scene) => sum + windowsOf(scene), 0), {
            completedScenes: compiled.length, reusedScenes, reusedWindows,
            message: `compiled ${compiled.length} scene(s), ${compiledSeconds.toFixed(2)}s`,
          }),
        progress: { ...this.progress(live, run, "render", "starting the GPU render"), stage: "render" },
        limitations: [...live.limitations, ...validation.issues.filter((issue) => !issue.blocking && issue.code === "shortfall").map((issue) => issue.message), ...unpinned,
          ...missingReferences.map((item) => `Missing reference: ${item}`)],
      }, "compiled");
      const preparedAt = this.run(productionId, runId).revision;
      this.deps.store.updateProductionRun(productionId, runId, {
        scenePlan: runScenes, stage: "render", status: "prepared",
        renderConfig: { ...run.renderConfig, profile: studio.options.profile, prompt_enhancer: false, conditioning: studio.options.pureT2V ? "t2v" : "ref2va" },
      }, { kind: "agent", id: "studio" }, `studio:${runId}:prepared:${preparedAt}`);
    }
  }

  private engineFor(studio: StudioState): ProductionRunEngine {
    return new ProductionRunEngine(this.deps.store, this.adapters(studio));
  }

  private adapters(studio: StudioState): RunAdapters {
    const decide = async (context: RunContext): Promise<AutonomyVerdict> => this.evaluate(context, studio);
    if (this.deps.liveAdapters) return this.deps.liveAdapters(decide);
    return { decide };
  }

  private reviewShots(studio: StudioState, scene: StudioScenePlan, source: string) {
    return reviewStudioShots({ source, shots: scene.shots, blocks: this.deps.store.snapshot(studio.productionId).lockedBlocks,
      directory: join(this.deps.outDir, "observations", studio.studioId, scene.id, randomUUID()),
      ...(scene.transition === "end" ? { ending: { brief: studio.brief, scene: scene.action } } : {}),
      complete: (prompt, images, progress) => studio.options.textTasks
        ? studioTextTasks.request({
          productionId: studio.productionId, studioId: studio.studioId, kind: "qa_observation",
          system: "Inspect only the actual images. Report measured visual evidence in the requested JSON schema.",
          prompt, images, audio: [], videos: [], responseFormat: "json", progress, maxTokens: 7000,
          signal: this.signalFor(studio),
        })
        : this.intelligenceText(studio, { task: "qa_observation", system: "Inspect only the actual images. Report measured visual evidence in the requested JSON schema.", prompt, images, maxTokens: 7000 }),
    });
  }

  /** Evidence-backed acceptance. Missing checks are recorded, never treated as a pass. */
  private async evaluate(context: RunContext, studioInput: StudioState): Promise<{ action: "accept" | "regenerate" | "stop"; reason?: string }> {
    // Always evaluate against the live studio ledger: the engine may have advanced several
    // revisions since the adapter was constructed.
    const studio = this.run(context.run.productionId, context.run.id).studio ?? studioInput;
    if (studio.options.creative === "native") {
      const snapshot = this.deps.store.snapshot(context.run.productionId);
      const candidate = context.scene.candidateId ? snapshot.candidates[context.scene.candidateId] : undefined;
      if (!candidate?.outputs?.length)
        return { action: "stop", reason: "The native clip has no registered media output; technical validation cannot pass." };
      return { action: "accept", reason: "Accepted: native creative clip; technical media registered. No artistic QA or repair layer." };
    }
    const snapshot = this.deps.store.snapshot(context.run.productionId);
    const scene = context.scene;
    const observationId = scene.observationIds.at(-1);
    const observation = observationId ? snapshot.observations[observationId] : undefined;
    const candidate = scene.candidateId ? snapshot.candidates[scene.candidateId] : undefined;
    const historyId = candidate?.sourceRunId;
    const entry = historyId ? this.deps.historyEntry?.(historyId) : undefined;
    // A scene renders through one Director batch whose windows are child History entries. The
    // child records one window; the parent owns the full segment_windows, the ordered picture
    // manifest and the locked-block report QA must judge against.
    const parent = entry?.lineage?.parentEntry ? this.deps.historyEntry?.(String(entry.lineage.parentEntry)) : undefined;
    const evidenceEntry = parent ?? entry;
    const expectations = evidenceEntry ? buildRunQaExpectations(evidenceEntry.values ?? {}, evidenceEntry.render) : undefined;
    const result: RunQaResult = evaluateObservationReport(observation?.report, expectations ?? {
      characters: [], speakers: [], props: [], dialogue: [], segments: [], missing: ["The History entry for this render is unavailable; QA expectations cannot be derived."],
    });
    const blocking = result.findings.filter((finding) => finding.severity === "fail");
    const sceneIndex = studio.scenes.findIndex((row) => row.id === scene.sceneId);
    const plan = studio.scenes[sceneIndex];
    const dialogue = studio.shotContract && plan ? shotDialogueQa(plan.shots, observation?.report) : undefined;
    const review = studio.shotContract && plan && candidate && observation?.report && !observation.report.failure
      ? await this.reviewShots(studio, plan, candidate.outputs[0].path).catch((error: Error) => ({
        blocking: [`Shot evidence could not be verified: ${error.message}`], warnings: [], maxHeadHeightPct: undefined,
      })) : undefined;
    const strictFindings = studio.shotContract ? [...new Set([
      ...blocking.map(finding => finding.message), ...(dialogue?.blocking ?? []),
      ...(review?.blocking ?? ["No usable shot evidence is available."]),
      ...result.missingChecks.filter(message => !/ASR produced no transcript|no recorded dialogue|timing is unavailable|no locked-block identity report|no resolved STYLE medium/i.test(message)),
    ])] : [];
    const qaStatus = strictFindings.length ? "fail" : studio.shotContract && result.status === "incomplete" ? "warn" : result.status;
    const findings = [...strictFindings, ...(dialogue?.warnings ?? []), ...(review?.warnings ?? []), ...result.findings.map((finding) => `${finding.category}: ${finding.message}`)];
    const qa = {
      status: qaStatus,
      verification: qaStatus === "pass" ? "verified" as const : "unverified" as const,
      ...(studio.shotContract ? { blockingFindings: strictFindings.filter((finding) => !/^coverage:\s/i.test(finding)), matchedLines: dialogue?.matched, intendedLines: dialogue?.intended,
        maxHeadHeightPct: review?.maxHeadHeightPct, endingVerified: strictFindings.length === 0 } : {}),
      performed: result.performed,
      findings,
      defects: studio.shotContract ? strictFindings : blocking.map((finding) => finding.message),
      missingChecks: result.missingChecks,
      checkedAt: now(),
    };
    const nextScenes = sceneIndex >= 0 ? studio.scenes.map((row, index) => index === sceneIndex ? { ...row, qa } : row) : studio.scenes;
    // A missing check (for example no ASR model) cannot be repaired by re-rendering the scene.
    // Accept it only as an explicit unverified draft; a scene with no visual or audio evidence
    // at all is a stop, because there is nothing to review.
    const accepted = qaStatus === "pass" || qaStatus === "warn" ||
      (!studio.shotContract && qaStatus === "incomplete" && (result.performed.visual || result.performed.dialogue));
    const nextStudio: StudioState = {
      ...studio, scenes: nextScenes,
      qa: this.aggregateQa(nextScenes, studio.scenes.length),
      limitations: [...new Set([...studio.limitations, ...result.missingChecks])],
      unresolvedDefects: [...new Set([...studio.unresolvedDefects, ...(accepted ? blocking.map((finding) => finding.message) : [])])],
    };
    const reason = strictFindings.length ? strictFindings.join("\n") : qaStatus === "pass"
      ? "Accepted: visual, dialogue and continuity checks passed."
      : result.status === "warn"
        ? `Accepted with ${result.findings.length} warning(s).`
        : result.status === "incomplete"
          ? `Accepted as an unverified draft: ${result.missingChecks.length} check(s) could not be performed (render budget exhausted).`
          : `Rejected: ${blocking[0]?.message ?? "QA failed"}.`;
    this.patch(nextStudio, context.run.id, { qa: nextStudio.qa, limitations: nextStudio.limitations, unresolvedDefects: nextStudio.unresolvedDefects,
      scenes: nextScenes, progress: this.progress(nextStudio, context.run, "qa", reason) }, `qa:${scene.sceneId}`);
    if (strictFindings.length) {
      // A take can fail on its own anatomy: a deformed hand, a duplicated figure, a head that
      // jumps size. That is a reason to render another take, not to stop the episode, as long as
      // the scene still has render budget.
      const RENDER_ARTIFACT = /oversized or detached body part|declared character is missing or duplicated|head (?:exceeds|height)|mouth|visual evidence is absent or uncertain|no frame could be extracted|not heard inside its beat|does not align to any intended dialogue line|dialogue deviation/i;
      if (strictFindings.every((finding) => RENDER_ARTIFACT.test(finding)) &&
          sceneRenderCount(context.run, scene.sceneId) < studio.options.maxRendersPerScene)
        return { action: "regenerate", reason };
      return { action: "stop", reason };
    }
    if (result.status === "fail") {
      if (sceneRenderCount(context.run, scene.sceneId) >= studio.options.maxRendersPerScene) return { action: "stop", reason: `${reason} The scene has used its ${studio.options.maxRendersPerScene}-render budget.` };
      // Identity/style drift is repairable without rewriting the story: re-render only this
      // scene and bind every subject to its canonical Picture again in the prompt.
      const repair = this.repairGuidance(context, blocking);
      return { action: "regenerate", reason, ...(repair ? { repair } : {}) };
    }
    if (result.status === "incomplete" && !accepted) return { action: "stop", reason };
    return { action: "accept", reason };
  }

  /** A bounded repair clause built from the failing drift findings and the ordered pictures. */
  private repairGuidance(context: RunContext, blocking: RunQaResult["findings"]): string | undefined {
    const relevant = blocking.filter((finding) => ["character", "prop", "style"].includes(finding.category));
    if (!relevant.length) return undefined;
    const plan = context.run.scenePlan.find((item) => item.sceneId === context.scene.sceneId);
    const manifest = (plan?.renderConfig as { reference_manifest?: Array<{ picture: number; kind: string; label: string }> } | undefined)?.reference_manifest ?? [];
    const binding = manifest.filter((picture) => picture.kind !== "setting")
      .map((picture) => `${picture.label} is <Picture ${picture.picture}>`).join("; ");
    return [
      binding ? `Keep every subject exactly on its canonical reference image: ${binding}. Do not redesign, recolour or substitute them.` : "",
      `Correct the observed drift: ${[...new Set(relevant.map((finding) => finding.message))].slice(0, 4).join(" | ")}`,
    ].filter(Boolean).join(" ");
  }

  private aggregateQa(scenes: StudioScenePlan[], total: number): StudioState["qa"] {
    const checked = scenes.filter((scene) => scene.qa && scene.qa.status !== "not_run");
    return {
      status: checked.some((scene) => scene.qa!.status === "fail") ? "fail"
        : checked.some((scene) => scene.qa!.status === "incomplete") ? "incomplete"
          : checked.some((scene) => scene.qa!.status === "warn") ? "warn"
            : checked.length === total && checked.length ? "pass" : "incomplete",
      scenes: total, accepted: scenes.filter((scene) => scene.status === "accepted").length,
      warnings: checked.filter((scene) => scene.qa!.status === "warn").length,
      failures: checked.filter((scene) => scene.qa!.status === "fail").length,
      unverified: checked.filter((scene) => scene.qa!.status === "incomplete").length,
      checksPerformed: [...new Set(checked.flatMap((scene) => Object.entries(scene.qa!.performed).filter(([, ok]) => ok).map(([name]) => name)))],
      checksNotPerformed: [...new Set(checked.flatMap((scene) => scene.qa!.missingChecks))].slice(0, 20),
    };
  }

  /** Reattach autonomous drafts that were running when the process stopped. */
  reconcile(): { resumed: string[] } {
    const resumed: string[] = [];
    for (const production of this.deps.store.list()) {
      const snapshot = this.deps.store.snapshot(production.id);
      for (const run of Object.values(snapshot.productionRuns ?? {})) {
        if (run.autonomy !== "draft" || !run.studio) continue;
        const assemblyPending = run.status === "completed" && !run.studio.delivery;
        if (!assemblyPending && !["running", "prepared", "queued"].includes(run.status)) continue;
        if (!assemblyPending && (run.studio.progress.stage === "completed" || run.studio.progress.stage === "needs_attention")) continue;
        if (this.active.has(run.id)) continue;
        resumed.push(run.id);
        void this.drive(production.id, run.id).catch((error) => this.log(`studio reconcile ${run.id}: ${(error as Error).message}`));
      }
    }
    return { resumed };
  }

  /** Drive preparation, rendering, QA and delivery for one durable run. */
  async drive(productionId: string, runId: string): Promise<void> {
    if (this.active.has(runId)) return this.active.get(runId);
    const task = this.driveInner(productionId, runId).finally(() => this.active.delete(runId));
    this.active.set(runId, task);
    return task;
  }

  /** The persisted render plan was compiled under an older pacing policy. A replan is safe only
   *  while no scene has produced a candidate, observation or accepted media. */
  private needsCompilationReplan(studio: StudioState, run: ProductionRun): boolean {
    if (studio.options.creative === "native") return false;
    if (studio.compilePlanVersion === PACING_VERSION) return false;
    if (!studio.scenes.some((scene) => (scene.prompts?.length ?? 0) > 0)) return false;
    if (run.jobs.some((job) => ["reserved", "submitted"].includes(job.status))) return false;
    // A failed or interrupted render that produced no candidate is safe to re-plan. Only real
    // media/observation state (or an active job, checked above) pins the old plan.
    return !run.scenePlan.some((scene) => !!scene.candidateId || scene.observationIds.length > 0 ||
      scene.continuityReviewIds.length > 0 || ["approved", "accepted"].includes(scene.status));
  }

  private async driveInner(productionId: string, runId: string) {
    let run = this.run(productionId, runId);
    let studio = run.studio!;
    if (run.status === "canceled" || run.status === "completed" && studio.delivery) return;
    const stalePacing = this.needsCompilationReplan(studio, run);
    if (stalePacing && run.status !== "paused") {
      this.deps.store.updateProductionRun(productionId, runId, {
        studio: { ...studio, progress: { ...studio.progress, stage: "compile",
          message: "re-planning compiled windows with the current pacing policy", updatedAt: now() } },
      }, { kind: "agent", id: "studio" }, `studio:${runId}:pacing-replan:${run.revision}`);
      run = this.run(productionId, runId);
      studio = run.studio!;
    }
    // Preparation dispatches intelligence. A resume must persist an active run first; otherwise
    // the intelligence gate correctly refuses the task and a writer retry could invent scenes.
    // An explicit pause wins: it is never auto-cleared here.
    if (run.status === "paused" && !this.paused.has(runId) &&
        (PREPARE_STAGES.has(studio.progress.stage) || stalePacing)) {
      this.deps.store.updateProductionRun(productionId, runId, {
        status: "running", stage: "plan",
        studio: { ...studio, progress: { ...studio.progress, stage: stalePacing ? "compile" : studio.progress.stage,
          message: stalePacing ? "re-planning compiled windows with the current pacing policy"
            : "Resuming before writing the screenplay" } },
      }, { kind: "agent", id: "studio" }, `studio:${runId}:resume-active:${run.revision}`);
      run = this.run(productionId, runId);
      studio = run.studio!;
    }
    try {
      if (studio.pendingRevision) {
        await this.prepareRevision(run, studio);
        run = this.run(productionId, runId);
        studio = run.studio!;
      }
      if (PREPARE_STAGES.has(studio.progress.stage) || run.status === "prepared" && run.stage === "plan") {
        await this.prepare(productionId, runId);
        run = this.run(productionId, runId);
        studio = run.studio!;
      }
      if (studio.options.creative === "native") {
        run = this.ensureNativeRecovery(run);
        studio = run.studio!;
      }
      const engine = this.engineFor(studio);
      let stallSignature = "";
      let stall = 0;
      while (true) {
        run = this.run(productionId, runId);
        studio = run.studio!;
        if (run.status === "completed" && !studio.delivery) {
          studio = await this.assemble(run, studio);
          if (studio.delivery) break;
          continue;
        }
        if (["canceled", "completed", "failed"].includes(run.status)) break;
        if (["awaiting_human", "paused"].includes(run.status)) break;
        if (run.status === "prepared") await engine.start(productionId, runId);
        else await engine.resume(productionId, runId);
        run = this.run(productionId, runId);
        studio = this.syncStudio(run);
        // A run whose engine returns without advancing is waiting for the harness (a text task,
        // a render permit or a human). Do not re-enter it forever: stop the drive and let the
        // next studio_status / studio_text resume it.
        const signature = [run.revision, run.status, run.currentSceneIndex, studio.progress.stage,
          studio.progress.completedScenes, run.jobs.length, run.jobs.at(-1)?.status ?? "",
          studioTextTasks.pendingFor(productionId, runId).length, studioTextTasks.renderWaiting(runId) ?? ""].join("|");
        if (signature === stallSignature) stall += 1; else { stall = 0; stallSignature = signature; }
        if (stall >= 4) {
          this.log(`studio ${runId}: no progress while waiting on the harness; the drive stops here`);
          break;
        }
        if (run.status === "completed") {
          studio = await this.assemble(run, studio);
          if (studio.delivery) break;
          continue;
        }
        if (["awaiting_human", "paused", "canceled", "failed"].includes(run.status)) break;
      }
      this.transientRetries.delete(runId);
    } catch (error) {
      const message = (error as Error).message;
      // A pause aborts the in-flight intelligence task. That is an intentional stop, never a
      // QA failure: leave the run paused and preserve the checkpoint.
      if (this.paused.has(runId) || /STUDIO_PAUSED/.test(message)) return;
      const retries = this.transientRetries.get(runId) ?? 0;
      if (TRANSIENT_STUDIO_ERROR.test(message) && retries < 5) {
        // The GPU gateway, the worker or the harness dropped one request. Retry before deciding.
        this.transientRetries.set(runId, retries + 1);
        this.log(`studio ${runId}: transient failure (${message}); retry ${retries + 1}/5`);
        setTimeout(() => { void this.drive(productionId, runId).catch(() => undefined); },
          this.deps.retryDelay?.(retries + 1) ?? (retries + 1) * 10_000).unref?.();
        return;
      }
      this.transientRetries.delete(runId);
      this.log(`studio ${runId}: ${message}`);
      run = this.run(productionId, runId);
      studio = run.studio!;
      this.patch(studio, runId, {
        progress: { ...studio.progress, stage: "needs_attention", message },
        limitations: [...new Set([...studio.limitations, message])],
      }, "failure");
      try { this.deps.store.updateProductionRun(productionId, runId, { status: "paused", stage: "awaiting_human", errors: [...run.errors, message] }, { kind: "agent", id: "studio" }, `studio:${runId}:error:${run.revision}`); } catch { /* the run may already be gone */ }
    }
  }

  private syncStudio(run: ProductionRun): StudioState {
    const studio = run.studio!;
    const nextScenes = studio.scenes.map((scene) => {
      const row = run.scenePlan.find((item) => item.sceneId === scene.id);
      if (!row) return scene;
      const status: StudioScenePlan["status"] = row.status === "approved" ? "accepted"
        : row.status === "candidate_registered" || row.status === "observed" || row.status === "validated" || row.status === "awaiting_human" ? "rendered"
          : row.status === "rejected" ? "rejected" : row.status === "planned" ? (scene.prompts?.length ? "compiled" : "planned") : scene.status;
      return { ...scene, status, candidateId: row.candidateId, attempts: row.attempts,
        ...(row.errors.length ? { errors: row.errors.slice(-6) } : {}) };
    });
    // Nothing changed: do not write an event. The drive loop calls this after every attempt, and
    // an unconditional write turned a run waiting on the harness into an endless journal growth
    // that held the store lock and starved the HTTP API.
    const fingerprint = (list: StudioScenePlan[]) => JSON.stringify(list.map((scene) =>
      [scene.id, scene.status, scene.candidateId ?? null, scene.attempts ?? 0, (scene.errors ?? []).join("|")]));
    if (fingerprint(nextScenes) === fingerprint(studio.scenes) &&
        run.currentSceneIndex === studio.progress.sceneIndex &&
        run.scenePlan.filter((scene) => scene.status === "approved").length === studio.progress.completedScenes)
      return studio;
    const next: StudioState = {
      ...studio, scenes: nextScenes,
      qa: this.aggregateQa(nextScenes, nextScenes.length),
      progress: {
        ...studio.progress,
        sceneIndex: Math.min(run.currentSceneIndex, Math.max(0, run.scenePlan.length - 1)),
        scenesTotal: run.scenePlan.length,
        completedScenes: run.scenePlan.filter((scene) => scene.status === "approved").length,
        percent: run.scenePlan.length ? Math.round((run.scenePlan.filter((scene) => scene.status === "approved").length / run.scenePlan.length) * 100) : 0,
        stage: run.status === "completed" ? "assemble" : run.status === "awaiting_human" ? "qa" : studio.progress.stage,
        updatedAt: now(),
      },
    };
    return this.patch(next, run.id, { scenes: nextScenes, qa: next.qa, progress: next.progress }, `sync:${run.revision}`);
  }

  private async assemble(run: ProductionRun, studio: StudioState): Promise<StudioState> {
    const snapshot = this.deps.store.snapshot(run.productionId);
    const candidates = run.scenePlan.map((scene) => scene.candidateId ? snapshot.candidates[scene.candidateId] : undefined);
    if (candidates.some((candidate) => !candidate || !candidate.outputs.length))
      throw new Error("The episode cannot be assembled: at least one accepted scene has no media output.");
    const paths = (candidates as NonNullable<typeof candidates[number]>[]).map((candidate) => candidate.outputs[0].path);
    if (!this.deps.concatMany) throw new Error("The media assembler is not configured.");
    const plannedFrames = run.scenePlan.map((scene) => Number(scene.renderConfig.target_frames) || Math.round(scene.targetDurationSeconds * 24));
    const assemblyKey = createHash("sha256").update(JSON.stringify({ paths, plannedFrames })).digest("hex");
    const assembly = studio.options.creative === "native" ? studio.assembly : undefined;
    const reusable = Boolean(assembly && assembly.key === assemblyKey && existsSync(assembly.path)
      && (!assembly.hash || createHash("sha256").update(readFileSync(assembly.path)).digest("hex") === assembly.hash));
    let output;
    if (studio.options.creative === "native") {
      for (const [index, scene] of run.scenePlan.entries()) {
        const errors = nativeClipTechnicalErrors(scene, candidates[index]);
        if (errors.length) throw new Error(`Native clip ${index + 1} is not technically valid: ${errors.join("; ")}`);
      }
      if (reusable) {
        output = { id: "assembly-reuse", outputs: [{ file: basename(assembly!.path), path: assembly!.path, type: "video", metadata: assembly!.media ?? {} }] };
      } else {
        // Lossless only. A native episode is never re-encoded through the generic fallback.
        output = await this.deps.concatMany(paths, plannedFrames);
        const video = output.outputs[0];
        studio = this.patch(studio, run.id, { assembly: { key: assemblyKey, state: "assembled", path: video.path,
          hash: createHash("sha256").update(readFileSync(video.path)).digest("hex"), media: video.metadata, createdAt: now() } }, `assembly:${assemblyKey}`);
      }
    } else {
      try { output = await this.deps.concatMany(paths); }
      catch (error) {
        if (!this.deps.concatFallback) throw error;
        output = await this.deps.concatFallback(paths);
      }
    }
    const requested = studio.requestedDurationSeconds;
    const assembledDuration = Number(output.outputs[0].metadata?.duration);
    if (studio.shotContract && !(assembledDuration >= requested * 0.92)) {
      const last = studio.scenes.at(-1);
      if (!last || (studio.durationRepairs ?? 0) >= 1 || !Number.isFinite(assembledDuration))
        throw new Error(`Incomplete delivery: ${assembledDuration}s of ${requested}s after the content extension attempt.`);
      const target = Math.round((last.targetSeconds + requested - assembledDuration) * 100) / 100;
      const revised = this.deps.store.updateProductionRun(run.productionId, run.id, {
        currentSceneIndex: run.scenePlan.length - 1, status: "running", stage: "render",
        studio: { ...studio, durationRepairs: (studio.durationRepairs ?? 0) + 1,
          pendingRevision: { sceneId: last.id, notes: `The assembled episode was ${assembledDuration}s of ${requested}s. Extend this scene to ${target}s with new visible story action and timed dialogue. Play out the complete final payoff, preserving the camera and cast. Never pad or slow footage.` },
          progress: { ...studio.progress, stage: "repair", message: "Writing a real content extension to reach the requested duration" } },
      }, { kind: "agent", id: "studio" }, `studio:${run.id}:duration-repair:${run.revision}`);
      await this.prepareRevision(run, revised.productionRuns[run.id].studio!);
      return this.run(run.productionId, run.id).studio!;
    }
    if (studio.shotContract) {
      if (!studio.scenes.every(scene => scene.qa?.endingVerified === true))
        throw new Error("A scene is missing passing shot and dialogue evidence.");
      if (!this.deps.masterAudio) throw new Error("Studio audio mastering is unavailable.");
      output = await this.deps.masterAudio(output.outputs[0].path);
    }
    const video = output.outputs[0];
    const actual = Number(video.metadata?.duration ?? 0);
    if (studio.shotContract && !(actual >= requested * 0.92)) throw new Error("The mastered cut is below the delivery duration floor.");
    const deliveredAt = now();
    const archived = studio.options.creative === "native" && studio.assembly?.state === "archived" && studio.assembly.assetId
      ? this.deps.store.snapshot(run.productionId).assets[studio.assembly.assetId] : undefined;
    const archiveRunId = studio.options.creative === "native" ? `studio-assembly-${assemblyKey.slice(0, 24)}` : output.id;
    const asset = archived ? [archived] : this.deps.archive?.(this.deps.store, this.deps.outDir, {
      productionId: run.productionId, episodeId: studio.episodeId,
      // The final episode is a first-class production artifact: it is labelled as the episode
      // and grouped with the other delivered episodes, never buried among scene renders.
      asset: { productionId: run.productionId, episodeId: studio.episodeId,
        label: `Episode — ${studio.episodeTitle ?? studio.title}`, category: "episodes" },
    }, archiveRunId, "studio-assembly", [video]);
    if (studio.options.creative === "native") studio = this.patch(studio, run.id, { assembly: { ...(studio.assembly ?? { key: assemblyKey,
      path: video.path, hash: createHash("sha256").update(readFileSync(video.path)).digest("hex"), media: video.metadata, createdAt: now() }),
      state: "archived", assetId: asset?.[0]?.id, ...(asset?.[0]?.hash ? { hash: asset[0].hash } : {}) } }, `assembly:archived:${assemblyKey}`);
    const qa = this.aggregateQa(studio.scenes, studio.scenes.length);
    const durationTolerance = 0.05;
    const durationFloor = requested * (1 - durationTolerance);
    const durationCeiling = requested * (1 + durationTolerance);
    const durationCriterion = requestedDurationCriterion(requested, actual);
    const verified = qa.status === "pass" && durationCriterion === "pass";
    const limitations = [...new Set([...studio.limitations,
      ...(durationCriterion === "fail" ? [`DURATION_CRITERION_FAILED: the delivered cut is ${actual.toFixed(2)}s for a ${requested}s request (allowed ${durationFloor.toFixed(2)}–${durationCeiling.toFixed(2)}s); it was not padded.`]
        : actual && Math.abs(actual - requested) > Math.max(2, requested * 0.1) ? [`The delivered cut is ${actual.toFixed(1)}s for a ${requested}s request; it was not padded.`] : []),
      ...(qa.status !== "pass" ? [`QA verdict: ${qa.status}. Unperformed checks are listed and are not claimed as passes.`] : []),
    ])];
    const tier = studioRenderTier(studio.options);
    const delivery = {
      productionId: run.productionId, episodeId: studio.episodeId, runId: run.id,
      video: { file: video.file, path: video.path, url: `/api/media/${output.id}/files/${encodeURIComponent(basename(video.file))}`,
        ...(asset?.[0] ? { assetId: asset[0].id, url: `/api/productions/${run.productionId}/media?assetId=${asset[0].id}`,
          ...(asset[0].hash ? { sha256: asset[0].hash } : {}) } : {}),
        ...(video.path && existsSync(video.path) ? { bytes: statSync(video.path).size } : {}) },
      requestedDurationSeconds: requested, actualDurationSeconds: actual || Math.round(studio.scenes.reduce((sum, scene) => sum + (scene.windowSeconds?.reduce((a, b) => a + b, 0) ?? scene.targetSeconds), 0) * 100) / 100,
      profile: studio.options.profile, app: studio.options.app,
      verification: verified ? "verified" as const : "unverified" as const,
      // Delivery always distinguishes a verified episode from a playable but unverified draft.
      verdict: verified ? "completed_verified" as const : "completed_unverified" as const,
      duration: { requestedSeconds: requested, actualSeconds: actual, tolerance: durationTolerance, criterion: durationCriterion },
      resolution: { width: Number(video.metadata?.width ?? tier.width), height: Number(video.metadata?.height ?? tier.height) },
      fps: Number(video.metadata?.fps ?? 24), megapixels: tier.megapixels,
      media: { width: Number(video.metadata?.width ?? 0), height: Number(video.metadata?.height ?? 0),
        fps: Number(video.metadata?.fps ?? 0), duration: actual, audio: Boolean(video.metadata?.audio) },
      schedule: tier.schedule, steps: tier.steps, upscale_steps: tier.upscale_steps,
      seed: studio.options.seed, scenes: studio.scenes.length,
      segments: studio.scenes.reduce((sum, scene) => sum + (scene.prompts?.length ?? 0), 0),
      qa, limitations, deliveredAt,
      ...(studio.shotContract ? { endingVerified: true, audioMastering: {
        integratedLufs: Number(video.metadata?.integratedLufs), truePeakDbtp: Number(video.metadata?.truePeakDbtp),
      } } : {}),
    };
    const next = this.patch(studio, run.id, {
      delivery, qa, limitations, progress: { ...studio.progress, stage: "completed", percent: 100, completedScenes: studio.scenes.length, updatedAt: deliveredAt },
    }, "delivered");
    return next;
  }
}

function noveltyFilter(keys: string[]) {
  const cleaned = keys.map((key) => String(key).toUpperCase().replace(/[^A-Z0-9_]/g, "_")).filter((key) => key.length > 1 && key !== "AMBIENT");
  return [...new Set(cleaned)].slice(0, 16);
}

/** Build the Director segment_windows for one compiled scene (identities included). */
function buildSegmentWindows(scene: StudioScenePlan, lengths: number[], identity: StudioState["identity"], productionId: string, references: string[] = [],
  refs?: SceneReferences, explicitCount = 0) {
  void productionId;
  const prompts = scene.prompts ?? [];
  const windows: Array<Record<string, unknown>> = [];
  const staging = (shot: StudioScenePlan["shots"][number] | undefined) => shot?.cast?.length ? JSON.stringify([shot.size, shot.camera, shot.maxHeadHeightPct,
    [...shot.cast].sort((a, b) => a.id.localeCompare(b.id))]) : "";
  let position = 0;
  for (const [index, prompt] of prompts.entries()) {
    const length = Math.max(5, lengths[index] ?? Math.round(scene.targetSeconds * 24 / Math.max(1, prompts.length)));
    // A one-frame guide extends the same continuous take. A new beat is a hard cut: blending the
    // previous beat's closing frame into a different cast is what smeared the cut.
    const sameTake = index > 0 && staging(scene.shots[index - 1]) !== "" &&
      staging(scene.shots[index - 1]) === staging(scene.shots[index]);
    const start = index === 0 ? 0 : position - (sameTake ? 1 : 0);
    position = start + length;
    // Same rule as the compiler: a place is bound only when a block names it. Falling back to
    // the first registered room put the hotel elevator inside an apartment or a pachinko parlor.
    const textSelection = segmentIdentities(scene, identity);
    const selection = referenceSelection(refs, { characters: textSelection.characters, ...(textSelection.setting ? { setting: textSelection.setting } : {}) });
    const cast = scene.shots[index]?.cast;
    if (cast) selection.characters = cast.map(member => member.id);
    // Ref2VA uses the scene's full ordered reference list for every window, exactly like the
    // verified single-prompt workflow. The prompt's <Picture N> are global, not per-shot.
    const images = references.map((_, slot) => slot);
    windows.push({
      start, end: position, prompt, identities: selection,
      images, audios: [],
    });
  }
  return {
    segment_windows: JSON.stringify({ windows, videos: [], audios: [] }),
    target_frames: position,
    conditioning: "ref2va", t2v: false,
  };
}

/** The requested-duration criterion: within ±5 % unless a stricter constraint is supplied. */
export function requestedDurationCriterion(requested: number, actual: number, tolerance = 0.05): "pass" | "fail" {
  if (!(requested > 0) || !Number.isFinite(actual)) return "fail";
  return actual >= requested * (1 - tolerance) && actual <= requested * (1 + tolerance) ? "pass" : "fail";
}

export { STUDIO_WRITER_SYSTEM, buildSegmentWindows, segmentIdentities };
