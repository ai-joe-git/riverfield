// Autonomous Studio orchestrator.
//
// One commissioning call resolves the production, writes a shootable screenplay, compiles native
// H3 prompts with canonical identities, renders scene by scene, observes and evaluates each scene,
// repairs what is recoverable, assembles the episode and delivers it. The durable ProductionRun is
// the state machine; this module is the controller that advances it.
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { mkdirSync } from "node:fs";
import type { App } from "./registry.ts";
import type { ProductionRun, ProductionRunScene, ProductionSnapshot } from "./production-types.ts";
import type { ProductionStore } from "./production-store.ts";
import type { Runner } from "./runner.ts";
import { ProductionRunEngine, type AutonomyVerdict, type RunAdapters, type RunContext } from "./production-run.ts";
import { buildRunQaExpectations, evaluateObservationReport, type RunQaResult } from "./run-qa.ts";
import { archiveProductionOutputs } from "./production-output.ts";
import { ensureIdentityBlocks, loadCharacterLibrary, resolveCast, resolveFranchise, resolveProduction, segmentIdentities, type CharacterLibrary } from "./studio-identity.ts";
import { planActs, scaffoldScenes, slugifyTitle, validateScreenplay } from "./studio-plan.ts";
import { StudioWriter, STUDIO_WRITER_SYSTEM, type StudioComplete } from "./studio-writer.ts";
import { studioTextTasks } from "./studio-text-tasks.ts";
import { compileScene } from "./studio-compile.ts";
import {
  STUDIO_VERSION, type StudioOptions, type StudioReceipt, type StudioScenePlan, type StudioStage, type StudioState,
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
  enhancerApp?: string;
  /** Installed H3 writer checkpoints, tried in order. */
  enhancerModels?: string[];
  /** Optional injection for tests. */
  library?: CharacterLibrary;
  /** In-memory History lookup for QA evidence; omit to fetch through the HTTP API. */
  historyEntry?: (runId: string) => any;
  /** The live render/observation/validation adapters, with the studio QA gate attached. */
  liveAdapters?: (decide: (context: RunContext) => Promise<AutonomyVerdict>) => RunAdapters;
  concatMany?: (paths: string[]) => Promise<{ id: string; outputs: Array<{ file: string; path: string; type: string; metadata?: Record<string, unknown> }> }>;
  /** CPU re-encode fallback for a short chain whose streams do not match exactly. */
  concatFallback?: (paths: string[]) => Promise<{ id: string; outputs: Array<{ file: string; path: string; type: string; metadata?: Record<string, unknown> }> }>;
  archive?: typeof archiveProductionOutputs;
  log?: (message: string) => void;
  /** Tests can commission without starting the background driver. */
  autoStart?: boolean;
};

export type CommissionInput = {
  brief: string;
  durationSeconds?: number;
  title?: string;
  options?: Partial<StudioOptions>;
  commandKey?: string;
  productionId?: string;
};

const DEFAULT_OPTIONS: StudioOptions = {
  profile: "build",
  productionConfirmed: false,
  textTasks: false,
  app: "h3-piflow-director",
  language: "English",
  aspect: "16:9",
  style: "",
  tone: "",
  audience: "",
  pureT2V: true,
  seed: 0,
  maxRendersPerScene: 3,
  maxTotalRenders: 400,
  wallClockMinutes: 24 * 60,
  reviewCheckpoints: false,
  references: [],
};

export function studioOptions(overrides: Partial<StudioOptions> = {}): StudioOptions {
  const merged = { ...DEFAULT_OPTIONS, ...overrides };
  return {
    ...merged,
    profile: merged.profile === "production" && merged.productionConfirmed === true ? "production" : "build",
    pureT2V: merged.pureT2V !== false,
    maxRendersPerScene: clamp(Math.round(merged.maxRendersPerScene), 1, 8),
    maxTotalRenders: clamp(Math.round(merged.maxTotalRenders), 1, 2000),
    wallClockMinutes: clamp(Number(merged.wallClockMinutes) || DEFAULT_OPTIONS.wallClockMinutes, 5, 60 * 24 * 30),
    references: Array.isArray(merged.references) ? merged.references.slice(0, 12) : [],
    seed: Number.isSafeInteger(merged.seed) && merged.seed >= 0 ? merged.seed : 0,
  };
}

function deriveStyle(brief: string, franchise: string | undefined, requested: string) {
  if (requested.trim()) return requested.trim();
  if (/anime|animation|cartoon/i.test(brief)) return "2D-animated, expressive acting, clean line art, cinematic staging";
  if (/sitcom|comedy|episode/i.test(franchise ?? brief)) return "live-action sitcom, multicam coverage, warm practical lighting, 16:9";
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
  return Number.isFinite(n) && n >= 20 ? Math.min(36_000, Math.round(n)) : DEFAULT_DURATION;
};

const receiptStatus = (run: ProductionRun): StudioReceipt["status"] => {
  if (run.status === "completed") return "completed";
  if (run.status === "canceled") return "canceled";
  if (run.status === "awaiting_human" || run.status === "paused" || run.status === "failed") return "needs_attention";
  if (run.status === "prepared") return "queued";
  return "running";
};

export class StudioService {
  private readonly deps: StudioDependencies;
  private readonly active = new Map<string, Promise<void>>();
  private readonly library: CharacterLibrary;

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
    const next = { ...studio, ...patch, updatedAt: now() };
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
    if (options.references.length && input.options?.pureT2V === undefined) options.pureT2V = false;
    const productions = this.deps.store.list().map((row) => ({ id: row.id, title: row.title, logline: row.logline }));
    const franchise = resolveFranchise(brief, this.library, productions);
    const identity = resolveProduction(this.deps.store, {
      brief, ...(input.title || franchise.franchise ? { title: input.title || franchise.franchise } : {}),
      ...(franchise.franchise ? { franchise: franchise.franchise } : {}),
      ...(input.productionId ? { existingProductionId: input.productionId } : {}),
      style: options.style,
      ...(input.commandKey ? { commandKey: input.commandKey } : {}),
    });
    if (options.textTasks) studioTextTasks.enable(identity.productionId);
    else studioTextTasks.disable(identity.productionId);
    const snapshot = this.deps.store.snapshot(identity.productionId);
    const castResolution = resolveCast({ brief, ...(franchise.franchise ? { franchise: franchise.franchise } : {}), library: this.library, snapshot });
    if (!castResolution.cast.length && franchise.franchise) {
      // The franchise exists but every tested character is unusable: the writer invents an original cast.
      this.log(`studio: franchise ${franchise.franchise} has no tested cast; writing original characters`);
    }
    const style = deriveStyle(brief, franchise.franchise, options.style);
    options.style = style;
    const identityState = ensureIdentityBlocks(this.deps.store, {
      productionId: identity.productionId, episodeId: identity.episodeId,
      cast: castResolution.cast, style, settings: [],
    });
    if (franchise.franchise) identityState.franchise = franchise.franchise;
    const scaffold = planActs(durationSeconds);
    const produced = slugifyTitle(identity.title);
    const placeholders = scaffoldScenes(scaffold, { productionSlug: produced, episodeSlug: "e01" });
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
      version: STUDIO_VERSION, studioId: runId, productionId: identity.productionId, episodeId: identity.episodeId,
      title: identity.title, logline: brief, brief, requestedDurationSeconds: durationSeconds,
      plannedDurationSeconds: scaffold.acts.reduce((sum, act) => sum + act.seconds, 0), options,
      identity: identityState, actCount: scaffold.actCount, scenes: scenePlans,
      scriptReview: { performed: false, issues: [], repairs: [], acts: scaffold.acts.map((act) => ({ index: act.index, title: act.title, scenes: act.sceneCount, seconds: act.seconds })), totalSeconds: 0 },
      qa: { status: "incomplete", scenes: scenePlans.length, accepted: 0, warnings: 0, failures: 0, unverified: 0, checksPerformed: [], checksNotPerformed: [] },
      limitations: input.options?.profile === "production" && options.productionConfirmed !== true
        ? ["Production was requested without production_confirmed; Build & Test (0.4 MP, 2 steps) was used."]
        : [], unresolvedDefects: [],
      progress: { stage: "write", sceneIndex: 0, scenesTotal: scenePlans.length, completedScenes: 0, percent: 0, updatedAt: now() },
      ...(input.commandKey ? { commandKey: input.commandKey } : {}),
      createdAt: now(), updatedAt: now(),
    };
    this.deps.store.createProductionRun(identity.productionId, {
      id: runId, title: identity.title, brief, profile: options.profile, episodeId: identity.episodeId,
      scenePlan: runScenes, selectedApplications: [options.app], referenceAssets: [],
      renderConfig: { profile: options.profile, prompt_enhancer: false, conditioning: options.pureT2V ? "t2v" : "fl2va" },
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

  private runScene(productionId: string, scene: StudioScenePlan, options: StudioOptions, identity: StudioState["identity"]): ProductionRunScene {
    void productionId; void identity;
    return {
      sceneId: scene.id, title: scene.title, objective: scene.synopsis || scene.action || scene.title,
      intendedEvents: scene.action ? [scene.action] : [], dialogueRequirements: scene.dialogue.map((line) => line.line),
      characterIds: scene.characters, locationIds: [], propIds: [], targetDurationSeconds: scene.targetSeconds,
      intendedTransition: scene.transition, selectedApp: options.app, profile: options.profile,
      referenceAssetIds: options.pureT2V ? [] : options.references, renderConfig: {
        render_profile: options.profile, prompt_enhancer: false,
        ...(options.pureT2V ? { conditioning: "t2v", t2v: true } : {}),
        ...(options.seed ? { seed: options.seed } : {}),
      },
      observationIds: [], continuityReviewIds: [], status: "planned", jobIds: [], attempts: 0, errors: [],
    };
  }

  receipt(run: ProductionRun): StudioReceipt {
    const studio = run.studio!;
    return {
      studioId: studio.studioId, productionId: studio.productionId, episodeId: studio.episodeId, runId: run.id,
      status: receiptStatus(run), stage: studio.progress.stage, title: studio.title,
      requestedDurationSeconds: studio.requestedDurationSeconds,
      ...(studio.plannedDurationSeconds ? { plannedDurationSeconds: studio.plannedDurationSeconds } : {}),
      progress: { completedScenes: studio.progress.completedScenes, scenesTotal: studio.progress.scenesTotal, percent: studio.progress.percent },
      ...(studio.delivery ? { delivery: { video: studio.delivery.video, actualDurationSeconds: studio.delivery.actualDurationSeconds, qa: studio.delivery.qa } } : {}),
      next: run.status === "completed" ? [] : run.status === "awaiting_human" || run.status === "paused"
        ? ["Read studio_status, fix the recorded defect or call studio_control resume"]
        : ["Poll studio_status; the production runs in the background"],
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
        seconds: scene.windowSeconds?.reduce((sum, value) => sum + value, 0) ?? scene.targetSeconds,
        ...(scene.qa ? { qa: scene.qa.status, findings: scene.qa.findings.slice(0, 4) } : {}),
        ...(scene.warnings?.length ? { warnings: scene.warnings.slice(0, 4) } : {}),
      })),
      qa: studio.qa,
      limitations: studio.limitations,
      unresolvedDefects: studio.unresolvedDefects,
      identity: { approval: studio.identity.approval, cast: studio.identity.cast.map((row) => ({ key: row.key, name: row.name, source: row.source })) },
      scriptReview: studio.scriptReview,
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
    return run.studio.delivery;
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
    if (action === "pause") await engine.pause(productionId, studioId);
    else if (action === "cancel") {
      studioTextTasks.cancelProduction(productionId);
      studioTextTasks.disable(productionId);
      await engine.cancel(productionId, studioId);
    }
    else {
      if (["awaiting_human", "failed"].includes(run.status))
        throw new Error(`This autonomous draft needs a decision: ${run.errors.at(-1) ?? "a QA defect could not be repaired"}. Call studio_revise with notes, then resume.`);
      if (run.status === "paused") await engine.resume(productionId, studioId);
      void this.drive(productionId, studioId).catch((error) => this.log(`studio resume failed: ${(error as Error).message}`));
    }
    return this.receipt(this.run(productionId, studioId));
  }

  /** Recompile one rejected scene with a human/agent note, then resume the same durable run. */
  async revise(studioId: string, productionId: string | undefined, input: { sceneId?: string; instructions: string }) {
    let run = productionId ? this.run(productionId, studioId) : this.findRun((row) => row.studio?.studioId === studioId);
    productionId = run.productionId;
    const studio = run.studio!;
    const scene = input.sceneId ? studio.scenes.find((row) => row.id === input.sceneId) : studio.scenes.find((row) => row.status !== "accepted");
    if (!scene) throw new Error("No scene matches the revision.");
    if (scene.status === "accepted") throw new Error("That scene is already accepted; revise before delivery or name another scene.");
    const notes = clean(input.instructions).slice(0, 2000);
    if (!notes) throw new Error("A revision needs instructions.");
    const writer = new StudioWriter(this.complete(studio), { log: (message) => this.log(message) });
    const revised = await this.reviseScene(writer, scene, notes, studio);
    const nextScenes = studio.scenes.map((row) => row.id === scene.id ? revised : row);
    const runScene = this.runScene(productionId, revised, studio.options, studio.identity);
    const next = this.deps.store.updateProductionRun(productionId, studioId, {
      status: "running", stage: "render",
      scenePlan: run.scenePlan.map((row) => row.sceneId === scene.id ? { ...runScene, status: "planned", attempts: row.attempts } : row),
      studio: { ...studio, scenes: nextScenes, progress: { ...studio.progress, stage: "repair", message: "revising scene" } },
    }, { kind: "agent", id: "studio" }, `studio:${studioId}:revise:${scene.id}`);
    run = this.deps.store.snapshot(productionId).productionRuns[studioId];
    void next;
    void this.drive(productionId, studioId).catch((error) => this.log(`studio revision failed: ${(error as Error).message}`));
    return this.receipt(run);
  }

  private async reviseScene(writer: StudioWriter, scene: StudioScenePlan, notes: string, studio: StudioState): Promise<StudioScenePlan> {
    const text = await this.complete(studio)({
      mode: "revise", maxTokens: 2500,
      prompt: `LANGUAGE: ${studio.options.language}\nCAST KEYS: ${studio.identity.cast.map((row) => row.key).join(", ")}\nNOTES: ${notes}\n\nSCENE JSON:\n${JSON.stringify({
        title: scene.title, location: scene.location, characters: scene.characters, synopsis: scene.synopsis,
        action: scene.action, seconds: scene.targetSeconds, soundscape: scene.soundscape, music: scene.music,
        beats: scene.shots.map((shot) => ({ description: shot.description, camera: shot.camera, ...(shot.speaker ? { speaker: shot.speaker } : {}), ...(shot.line ? { line: shot.line } : {}) })),
      })}`,
    });
    const { parseOutline } = await import("./studio-writer.ts");
    try {
      const parsed = parseOutline(text, { castKeys: studio.identity.cast.map((row) => row.key), fallbackSeconds: scene.targetSeconds });
      const row = parsed.scenes[0] as any;
      if (!row) return scene;
      return { ...scene, title: row.title || scene.title, location: row.location || scene.location, action: row.action || scene.action,
        synopsis: row.synopsis || scene.synopsis, characters: row.characters.length ? row.characters : scene.characters,
        dialogue: row.dialogue.length ? row.dialogue : scene.dialogue, shots: row.shots.length ? row.shots : scene.shots,
        status: "written", compiledAt: undefined, prompts: undefined, windowSeconds: undefined };
    } catch {
      return { ...scene, action: `${scene.action} ${notes}`.trim(), status: "written" };
    }
  }

  private complete(studio: StudioState): StudioComplete {
    if (studio.options.textTasks) {
      return async ({ mode, prompt, maxTokens }) => studioTextTasks.request({
        productionId: studio.productionId, studioId: studio.studioId,
        kind: `screenplay_${mode}` as "screenplay_outline" | "screenplay_repair" | "screenplay_revise",
        system: STUDIO_WRITER_SYSTEM[mode], prompt, images: [], audio: [], videos: [],
        ...(maxTokens ? { maxTokens } : {}), responseFormat: "json",
      });
    }
    const appId = this.deps.writerApp ?? "studio-writer";
    const app = this.deps.apps.get(appId) ?? this.deps.apps.get("prompt-enhancer");
    if (!app) throw new Error(`The studio writer app ${appId} is not installed.`);
    const models = (app.inputs.find((input) => input.id === "model")?.options ?? []).map((option) => String(option.value));
    return async ({ mode, prompt, maxTokens }) => {
      let lastError: unknown;
      for (const model of models.length ? models : [""]) {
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
  private ensureSettings(studio: StudioState): StudioState["identity"] {
    const snapshot = this.deps.store.snapshot(studio.productionId);
    const existing = new Set(Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.kind === "SETTING").map((block) => block.key));
    const settings: StudioState["identity"]["settings"] = [...studio.identity.settings];
    for (const scene of studio.scenes) {
      const name = clean(scene.location);
      if (!name || settings.some((row) => clean(row.name).toLowerCase() === name.toLowerCase())) continue;
      const key = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 48) || "SETTING";
      if (existing.has(key)) {
        const block = Object.values(snapshot.lockedBlocks).find((row) => row.kind === "SETTING" && row.key === key)!;
        settings.push({ key, name, description: block.text, blockId: block.id });
        continue;
      }
      const description = `${name}. The physical geography, entrances, furniture and light sources are fixed for every scene in this production so the space stays continuous.`;
      // Never make the first written location a production-wide default: a later scene in an
      // unregistered place must keep its own description instead of inheriting this room.
      const created = this.deps.store.recordLockedBlock(studio.productionId, {
        kind: "SETTING", key, label: name, text: description,
        isDefault: settings.length === 0 && studio.scenes.length === 1,
        source: { method: "text", episodeId: studio.episodeId },
      }, { kind: "agent", id: "studio-identity" }, `studio:setting:${key}`).lockedBlocks;
      const block = Object.values(created).find((row) => row.kind === "SETTING" && row.key === key)!;
      settings.push({ key, name, description, blockId: block.id });
    }
    return { ...studio.identity, settings };
  }

  /** Write the screenplay, compile every scene, then leave a durable prepared run. */
  private async prepare(productionId: string, runId: string) {
    let run = this.run(productionId, runId);
    let studio = run.studio!;
    if (studio.progress.stage === "write" || studio.progress.stage === "plan") {
      studio = this.patch(studio, runId, { progress: this.progress(studio, run, "write", "writing the screenplay") }, "write");
      const scaffold = planActs(studio.requestedDurationSeconds);
      const produced = slugifyTitle(studio.title);
      const placeholders = scaffoldScenes(scaffold, { productionSlug: produced, episodeSlug: "e01" });
      const writer = new StudioWriter(this.complete(studio), { log: (message) => this.log(message) });
      const result = await writer.writeEpisode({
        brief: studio.brief, title: studio.title, ...(studio.identity.franchise ? { franchise: studio.identity.franchise } : {}),
        cast: studio.identity.cast, scaffold, scaffoldScenes: placeholders,
        actInfo: (act) => scaffold.acts[act - 1] ?? { title: `Act ${act}`, purpose: "advance the story" },
        language: studio.options.language, tone: studio.options.tone, audience: studio.options.audience,
        style: studio.options.style, onProgress: (done, total, act) => this.log(`studio: wrote act ${act} (${done}/${total})`),
      });
      // The writer may add an original recurring character; declare it before compiling prompts.
      const known = new Set(studio.identity.cast.map((row) => row.key));
      const novel = result.scenes.flatMap((scene) => scene.characters).filter((key) => key && !known.has(key));
      if (novel.length) {
        const descriptions = new Map<string, string>();
        for (const scene of result.scenes) for (const key of new Set(scene.characters)) if (!known.has(key) && !descriptions.has(key)) {
          descriptions.set(key, `${key.replace(/_/g, " ").toLowerCase()} — a new recurring character established in ${scene.location || "this episode"}.`);
        }
        const snapshot = this.deps.store.snapshot(productionId);
        for (const key of noveltyFilter(novel)) {
          if (Object.values(snapshot.lockedBlocks ?? {}).some((block) => block.kind === "CHARACTER" && block.key === key)) continue;
          this.deps.store.recordLockedBlock(productionId, {
            kind: "CHARACTER", key, label: key.replace(/_/g, " "), text: descriptions.get(key) ?? `A new recurring character.`,
            source: { method: "text", episodeId: studio.episodeId },
          }, { kind: "agent", id: "studio-identity" }, `studio:novel:${key}`);
        }
        const after = this.deps.store.snapshot(productionId);
        studio = { ...studio, identity: { ...studio.identity, cast: [
          ...studio.identity.cast,
          ...[...descriptions.keys()].filter((key) => !known.has(key)).map((key) => {
            const block = Object.values(after.lockedBlocks).find((row) => row.kind === "CHARACTER" && row.key === key)!;
            return { key, name: block.label, source: "writer-original" as const, description: descriptions.get(key) ?? "", blockId: block.id, recurring: true };
          }),
        ] } };
      }
      // Repair blocking script defects once, then re-validate.
      const castKeys = studio.identity.cast.map((row) => row.key);
      let validation = validateScreenplay(result.scenes, { requestedSeconds: studio.requestedDurationSeconds, castKeys, language: studio.options.language });
      let scenes = result.scenes;
      if (validation.issues.some((issue) => issue.blocking)) {
        scenes = await writer.repair(scenes, validation.issues, { castKeys, language: studio.options.language });
        validation = validateScreenplay(scenes, { requestedSeconds: studio.requestedDurationSeconds, castKeys, language: studio.options.language });
      }
      // Mirror the written scene metadata into the production's own scene records.
      for (const scene of scenes) {
        try { this.deps.store.updateScene(productionId, scene.id, { title: scene.title, summary: scene.synopsis, characterIds: scene.characters }, { kind: "agent", id: "studio" }, `studio:scene:${scene.id}:${scene.title}`); } catch { /* a removed scene stays a run defect */ }
      }
      const identity = this.ensureSettings({ ...studio, scenes });
      studio = this.patch({ ...studio, scenes, identity, scriptReview: {
        performed: true, issues: validation.issues.map((issue) => `scene ${issue.scene}: ${issue.message}`),
        repairs: result.writerNotes, acts: scaffold.acts.map((act) => ({ index: act.index, title: result.actTitles[act.index] ?? act.title, scenes: act.sceneCount, seconds: act.seconds })),
        totalSeconds: validation.totalSeconds,
      } }, runId, {
        title: result.title ?? studio.title, ...(result.logline ? { logline: result.logline } : {}),
        plannedDurationSeconds: validation.totalSeconds, progress: this.progress(studio, run, "compile", "compiling native H3 prompts"),
        limitations: [...studio.limitations, ...(result.usedFallback ? ["The screenplay used the deterministic fallback for at least one act."] : []),
          ...(validation.shortfallSeconds > validation.totalSeconds * 0.1 ? [`The written story is ${validation.shortfallSeconds.toFixed(1)}s shorter than the request; it is not padded.`] : [])],
      }, "written");
      run = this.run(productionId, runId);
      studio = run.studio!;
    }
    if (studio.progress.stage === "compile") {
      const snapshot = this.deps.store.snapshot(productionId);
      const enhancer = this.deps.apps.get(this.deps.enhancerApp ?? "prompt-enhancer");
      const directorApp = this.deps.apps.get(studio.options.app);
      if (!directorApp) throw new Error(`The video app ${studio.options.app} is not installed.`);
      const compiled: StudioScenePlan[] = [];
      for (const [index, scene] of studio.scenes.entries()) {
        const identity = studio.identity;
        const result = await compileScene({
          scene, identity, snapshot: this.deps.store.snapshot(productionId), directorApp,
          ...(enhancer ? { enhancer, runner: this.deps.runner } : {}),
          models: this.deps.enhancerModels ?? [
            "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
            "qwen3.5_9b_uncensored_w4a8.safetensors",
          ],
          language: studio.options.language, style: studio.options.style, tone: studio.options.tone,
          pureT2V: studio.options.pureT2V,
          ...(studio.options.textTasks ? { textTask: (request: { system: string; prompt: string; maxTokens?: number }) => studioTextTasks.request({
            productionId, studioId: studio.studioId, kind: "h3_prompt",
            system: request.system, prompt: request.prompt, ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
            images: [], audio: [], videos: [], responseFormat: "text",
          }) } : {}),
          log: (message) => this.log(message),
        });
        compiled.push({ ...scene, prompts: result.prompts, windowSeconds: result.prompts.map((_, i) => {
          const spec = JSON.parse(result.segmentWindows) as { windows: Array<{ start: number; end: number }> };
          return (spec.windows[i].end - spec.windows[i].start) / 24;
        }), compiledAt: now(), status: "compiled", errors: [...(scene.errors ?? []), ...result.issues],
          warnings: [...(scene.warnings ?? []), ...result.warnings] });
        this.log(`studio: compiled ${index + 1}/${studio.scenes.length} ${scene.title}`);
      }
      const runScenes: ProductionRunScene[] = compiled.map((scene) => this.runScene(productionId, scene, studio.options, studio.identity));
      // segment_windows is built from the compiled prompts: one Director request per scene.
      for (const [index, scene] of compiled.entries()) {
        if (!scene.prompts?.length) continue;
        const lengths = (scene.windowSeconds ?? []).map((seconds) => Math.max(5, Math.round(seconds * 24)));
        const built = buildSegmentWindows(scene, lengths, studio.identity, productionId, studio.options.references);
        runScenes[index].renderConfig = { ...runScenes[index].renderConfig, ...built };
        runScenes[index].targetDurationSeconds = Math.round((scene.windowSeconds ?? [scene.targetSeconds]).reduce((sum, value) => sum + value, 0) * 100) / 100;
      }
      const validation = validateScreenplay(compiled, { requestedSeconds: studio.requestedDurationSeconds, castKeys: studio.identity.cast.map((row) => row.key), language: studio.options.language });
      // A scene whose written place has no canonical block must be visible before the cut ships:
      // it is rendered with its own description, not pinned to another room.
      const unpinned = compiled.flatMap((scene) => (scene.warnings ?? [])
        .filter((warning) => /no canonical SETTING block matches/.test(warning)));
      studio = this.patch(studio, runId, {
        scenes: compiled, scriptReview: { ...studio.scriptReview, totalSeconds: Math.round(compiled.reduce((sum, scene) => sum + (scene.windowSeconds?.reduce((a, b) => a + b, 0) ?? scene.targetSeconds), 0) * 100) / 100 },
        progress: { ...this.progress(studio, run, "render", "starting the GPU render"), stage: "render" },
        limitations: [...studio.limitations, ...validation.issues.filter((issue) => !issue.blocking && issue.code === "shortfall").map((issue) => issue.message), ...unpinned],
      }, "compiled");
      this.deps.store.updateProductionRun(productionId, runId, {
        scenePlan: runScenes, stage: "render", status: "prepared",
        renderConfig: { ...run.renderConfig, profile: studio.options.profile, prompt_enhancer: false, conditioning: studio.options.pureT2V ? "t2v" : "fl2va" },
      }, { kind: "agent", id: "studio" }, `studio:${runId}:prepared`);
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

  /** Evidence-backed acceptance. Missing checks are recorded, never treated as a pass. */
  private async evaluate(context: RunContext, studioInput: StudioState): Promise<{ action: "accept" | "regenerate" | "stop"; reason?: string }> {
    // Always evaluate against the live studio ledger: the engine may have advanced several
    // revisions since the adapter was constructed.
    const studio = this.run(context.run.productionId, context.run.id).studio ?? studioInput;
    const snapshot = this.deps.store.snapshot(context.run.productionId);
    const scene = context.scene;
    const observationId = scene.observationIds.at(-1);
    const observation = observationId ? snapshot.observations[observationId] : undefined;
    const candidate = scene.candidateId ? snapshot.candidates[scene.candidateId] : undefined;
    const historyId = candidate?.sourceRunId;
    const entry = historyId ? this.deps.historyEntry?.(historyId) : undefined;
    const expectations = entry ? buildRunQaExpectations(entry.values ?? {}, entry.render) : undefined;
    const result: RunQaResult = evaluateObservationReport(observation?.report, expectations ?? {
      characters: [], speakers: [], props: [], dialogue: [], segments: [], missing: ["The History entry for this render is unavailable; QA expectations cannot be derived."],
    });
    const blocking = result.findings.filter((finding) => finding.severity === "fail");
    const findings = result.findings.map((finding) => `${finding.category}: ${finding.message}`);
    const qa = {
      status: result.status,
      performed: result.performed,
      findings,
      defects: blocking.map((finding) => finding.message),
      missingChecks: result.missingChecks,
      checkedAt: now(),
    };
    const sceneIndex = studio.scenes.findIndex((row) => row.id === scene.sceneId);
    const nextScenes = sceneIndex >= 0 ? studio.scenes.map((row, index) => index === sceneIndex ? { ...row, qa } : row) : studio.scenes;
    // A missing check (for example no ASR model) cannot be repaired by re-rendering the scene.
    // Accept it only as an explicit unverified draft; a scene with no visual or audio evidence
    // at all is a stop, because there is nothing to review.
    const accepted = result.status === "pass" || result.status === "warn" ||
      (result.status === "incomplete" && (result.performed.visual || result.performed.dialogue));
    const nextStudio: StudioState = {
      ...studio, scenes: nextScenes,
      qa: this.aggregateQa(nextScenes, studio.scenes.length),
      limitations: [...new Set([...studio.limitations, ...result.missingChecks])],
      unresolvedDefects: [...new Set([...studio.unresolvedDefects, ...(accepted ? blocking.map((finding) => finding.message) : [])])],
    };
    const reason = result.status === "pass"
      ? "Accepted: visual, dialogue and continuity checks passed."
      : result.status === "warn"
        ? `Accepted with ${result.findings.length} warning(s).`
        : result.status === "incomplete"
          ? `Accepted as an unverified draft: ${result.missingChecks.length} check(s) could not be performed (render budget exhausted).`
          : `Rejected: ${blocking[0]?.message ?? "QA failed"}.`;
    this.patch(nextStudio, context.run.id, { qa: nextStudio.qa, limitations: nextStudio.limitations, unresolvedDefects: nextStudio.unresolvedDefects,
      scenes: nextScenes, progress: this.progress(nextStudio, context.run, "qa", reason) }, `qa:${scene.sceneId}`);
    if (result.status === "fail") {
      if (scene.attempts >= studio.options.maxRendersPerScene) return { action: "stop", reason: `${reason} The scene has used its ${studio.options.maxRendersPerScene}-render budget.` };
      return { action: "regenerate", reason };
    }
    if (result.status === "incomplete" && !accepted) return { action: "stop", reason };
    return { action: "accept", reason };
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
        if (!["running", "prepared"].includes(run.status)) continue;
        if (run.studio.progress.stage === "completed" || run.studio.progress.stage === "needs_attention") continue;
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

  private async driveInner(productionId: string, runId: string) {
    let run = this.run(productionId, runId);
    let studio = run.studio!;
    if (["canceled", "completed"].includes(run.status)) return;
    try {
      if (["write", "plan", "compile"].includes(studio.progress.stage) || run.status === "prepared" && run.stage === "plan") {
        await this.prepare(productionId, runId);
        run = this.run(productionId, runId);
        studio = run.studio!;
      }
      const engine = this.engineFor(studio);
      while (true) {
        run = this.run(productionId, runId);
        studio = run.studio!;
        if (["canceled", "completed", "failed"].includes(run.status)) break;
        if (["awaiting_human", "paused"].includes(run.status)) break;
        if (run.status === "prepared") await engine.start(productionId, runId);
        else await engine.resume(productionId, runId);
        run = this.run(productionId, runId);
        studio = this.syncStudio(run);
        if (run.status === "completed") {
          studio = await this.assemble(run, studio);
          break;
        }
        if (["awaiting_human", "paused", "canceled", "failed"].includes(run.status)) break;
      }
    } catch (error) {
      const message = (error as Error).message;
      this.log(`studio ${runId}: ${message}`);
      run = this.run(productionId, runId);
      studio = run.studio!;
      this.patch(studio, runId, {
        progress: { ...studio.progress, stage: "needs_attention", message },
        limitations: [...new Set([...studio.limitations, message])],
      }, "failure");
      try { this.deps.store.updateProductionRun(productionId, runId, { status: "paused", stage: "awaiting_human", errors: [...run.errors, message] }, { kind: "agent", id: "studio" }, `studio:${runId}:error`); } catch { /* the run may already be gone */ }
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
    const next: StudioState = {
      ...studio, scenes: nextScenes,
      qa: this.aggregateQa(nextScenes, nextScenes.length),
      progress: {
        ...studio.progress,
        sceneIndex: Math.min(run.currentSceneIndex, Math.max(0, run.scenePlan.length - 1)),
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
    let output;
    try { output = await this.deps.concatMany(paths); }
    catch (error) {
      if (!this.deps.concatFallback) throw error;
      output = await this.deps.concatFallback(paths);
    }
    const video = output.outputs[0];
    const actual = Number((video.metadata as { duration?: number } | undefined)?.duration ?? 0);
    const requested = studio.requestedDurationSeconds;
    const deliveredAt = now();
    const asset = this.deps.archive?.(this.deps.store, this.deps.outDir, {
      productionId: run.productionId, episodeId: studio.episodeId,
    }, output.id, "studio-assembly", [video]);
    const qa = this.aggregateQa(studio.scenes, studio.scenes.length);
    const limitations = [...new Set([...studio.limitations,
      ...(actual && Math.abs(actual - requested) > Math.max(2, requested * 0.1) ? [`The delivered cut is ${actual.toFixed(1)}s for a ${requested}s request; it was not padded.`] : []),
      ...(qa.status !== "pass" ? [`QA verdict: ${qa.status}. Unperformed checks are listed and are not claimed as passes.`] : []),
    ])];
    const delivery = {
      productionId: run.productionId, episodeId: studio.episodeId, runId: run.id,
      video: { file: video.file, path: video.path, url: `/api/media/${output.id}/files/${encodeURIComponent(basename(video.file))}`,
        ...(asset?.[0] ? { assetId: asset[0].id, url: `/api/productions/${run.productionId}/media?assetId=${asset[0].id}` } : {}) },
      requestedDurationSeconds: requested, actualDurationSeconds: actual || Math.round(studio.scenes.reduce((sum, scene) => sum + (scene.windowSeconds?.reduce((a, b) => a + b, 0) ?? scene.targetSeconds), 0) * 100) / 100,
      profile: studio.options.profile, app: studio.options.app,
      megapixels: studio.options.profile === "production" ? 0.97 : 0.4,
      steps: studio.options.profile === "production" ? 4 : 2,
      seed: studio.options.seed, scenes: studio.scenes.length,
      segments: studio.scenes.reduce((sum, scene) => sum + (scene.prompts?.length ?? 0), 0),
      qa, limitations, deliveredAt,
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
function buildSegmentWindows(scene: StudioScenePlan, lengths: number[], identity: StudioState["identity"], productionId: string, references: string[] = []) {
  void productionId;
  const prompts = scene.prompts ?? [];
  const windows: Array<Record<string, unknown>> = [];
  let position = 0;
  for (const [index, prompt] of prompts.entries()) {
    const length = Math.max(5, lengths[index] ?? Math.round(scene.targetSeconds * 24 / Math.max(1, prompts.length)));
    const start = index === 0 ? 0 : position;
    position = start + length;
    // Same rule as the compiler: a place is bound only when a block names it. Falling back to
    // the first registered room put the hotel elevator inside an apartment or a pachinko parlor.
    const selection = segmentIdentities(scene, identity);
    windows.push({
      start, end: position, prompt, identities: selection,
      images: references.map((_, index) => index), audios: [],
    });
  }
  return {
    segment_windows: JSON.stringify({ windows, videos: [], audios: [] }),
    target_frames: position,
    ...(references.length ? { conditioning: "ref2va", t2v: false } : { conditioning: "t2v", t2v: true }),
  };
}

export { STUDIO_WRITER_SYSTEM, buildSegmentWindows, segmentIdentities };
