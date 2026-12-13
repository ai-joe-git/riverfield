import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProductionStore } from "../server/production-store.ts";
import { StudioService } from "../server/studio.ts";
import { loadRegistry } from "../server/registry.ts";
import type { Runner } from "../server/runner.ts";
import type { StudioCompletion, StudioIntelligenceReceipt, StudioIntelligenceTask } from "../server/studio-intelligence.ts";
import { PACING_VERSION } from "../server/pacing.ts";

const actor = { kind: "agent" as const, id: "test" };
const apps = new Map(loadRegistry(process.cwd()).apps.map((app) => [app.id, app]));
const design = JSON.stringify({
  style: "SUITE 404 anime style",
  entities: [], settings: [], props: [], constraints: [], dialogueFree: true,
});

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-studio-routing-"));
  const store = new ProductionStore(out);
  store.createProduction({ id: "suite-404", title: "SUITE 404" }, actor, "create");
  store.createSeason("suite-404", { number: 1, title: "Season 01" }, actor, "season");
  store.createEpisode("suite-404", { seasonId: "suite-404-s01", number: 1, title: "Passion Max" }, actor, "episode");
  return { out, store };
}

function legacyRunner(calls: { count: number }): Runner {
  return {
    async generateText() { calls.count += 1; throw new Error("LEGACY_COMFY_WRITER_CALLED"); },
  } as unknown as Runner;
}

function receipt(task: StudioIntelligenceTask, backend = "halogen-test"): StudioIntelligenceReceipt {
  return { task, backend, model: "qwen4-35b-a3b-abliterated", at: new Date().toISOString(), ms: 1,
    promptTokens: 10, completionTokens: 4, reasoningTokens: 1, answerTokens: 3, finishReason: "stop" };
}

test("the real Studio service fails closed without a native intelligence backend", async () => {
  const { out, store } = fixture();
  try {
    const legacy = { count: 0 };
    const service = new StudioService({
      store, runner: legacyRunner(legacy), apps, outDir: out, autoStart: false,
      allowLegacyText: false,
    });
    const commission = service.commission({ brief: "Create an entirely original 30-second episode about a silent microphone.", durationSeconds: 30,
      productionId: "suite-404", title: "The Silent Karaoke" });
    assert.equal(commission.episodeId, "suite-404-s01-e02");
    await service.drive(commission.productionId, commission.runId);
    const run = store.snapshot("suite-404").productionRuns![commission.runId];
    assert.equal(run.status, "paused");
    assert.match(run.errors.at(-1) ?? "", /HALOGEN_REQUIRED/);
    assert.equal(legacy.count, 0, "no legacy ComfyUI writer may be called");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("Studio complete records the actual native backend receipt", async () => {
  const { out, store } = fixture();
  try {
    const legacy = { count: 0 };
    const service = new StudioService({
      store, runner: legacyRunner(legacy), apps, outDir: out, autoStart: false, allowLegacyText: false,
      localComplete: async () => ({ text: design, receipt: receipt("production_design") }),
      localText: async () => ({ text: "SUITE 404 anime style", receipt: receipt("style_direction") }),
    });
    const commission = service.commission({ brief: "Create an entirely original 30-second episode about a silent microphone.", durationSeconds: 30,
      productionId: "suite-404", title: "The Silent Karaoke" });
    const studio = store.snapshot("suite-404").productionRuns![commission.runId].studio!;
    const text = await (service as any).complete(studio)({ mode: "design", prompt: "design this production" });
    assert.equal(text, design);
    const saved = store.snapshot("suite-404").productionRuns![commission.runId].studio!;
    assert.equal(saved.intelligence?.at(-1)?.backend, "halogen-test");
    assert.equal(saved.intelligence?.at(-1)?.task, "production_design");
    assert.equal(saved.intelligence?.at(-1)?.model, "qwen4-35b-a3b-abliterated");
    assert.equal(saved.intelligence?.at(-1)?.answerTokens, 3);
    assert.equal(legacy.count, 0);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("pause aborts the in-flight Studio task and prevents a checkpoint transition", async () => {
  const { out, store } = fixture();
  try {
    let started!: () => void;
    const taskStarted = new Promise<void>((resolve) => { started = resolve; });
    let taskSignal: AbortSignal | undefined;
    let calls = 0;
    const service = new StudioService({
      store, runner: legacyRunner({ count: 0 }), apps, outDir: out, autoStart: true, allowLegacyText: false,
      localText: async ({ task }) => ({ text: task === "style_direction" ? "SUITE 404 anime style" : "", receipt: receipt(task) }),
      localComplete: async ({ signal }) => {
        calls += 1;
        started();
        taskSignal = signal;
        return await new Promise<StudioCompletion>((_, reject) => {
          if (signal?.aborted) return reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const commission = service.commission({ brief: "Create an entirely original 30-second episode about a silent microphone.", durationSeconds: 30,
      productionId: "suite-404", title: "The Silent Karaoke" });
    await taskStarted;
    await service.control(commission.studioId, commission.productionId, "pause");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(taskSignal?.aborted, true);
    const run = store.snapshot("suite-404").productionRuns![commission.runId];
    assert.equal(run.status, "paused");
    assert.equal(calls, 1, "no task was submitted after the pause");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

const designText = JSON.stringify({
  style: "SUITE 404 hand-drawn 2D Japanese anime, clean ink contours, two-tone cel shadows, painted backgrounds, warm tungsten practicals and subtle analog grain.",
  entities: [{ key: "DAICHI", label: "Daichi", kind: "human", description: "A tall slender man with short spiky black hair, a white shirt, black trousers and brown shoes." }],
  settings: [{ key: "KARAOKE_LOUNGE", label: "Karaoke Lounge", description: "A mauve and dusty-rose hotel karaoke room with a red-tiled floor, a small stage, a CRT television and a crimson sectional sofa." }],
  props: [{ key: "MICROPHONE", label: "Karaoke Microphone", description: "A handheld microphone with a gold mesh grille, a maroon handle and a coiled cable." }],
  constraints: ["no narration", "concise natural dialogue"],
});

const screenplayText = JSON.stringify({
  title: "The Silent Karaoke",
  logline: "Daichi's microphone dies, so he sings to Akari without it.",
  actTitle: "The Silent Note",
  scenes: [
    { title: "The Grand Entrance", location: "Karaoke Lounge", characters: ["DAICHI"], props: ["MICROPHONE"],
      synopsis: "Daichi takes the stage and starts a rehearsed song.", action: "Daichi raises the microphone and sings confidently.",
      seconds: 15, soundscape: "Room tone and a backing track.", music: "N/A",
      beats: [{ description: "Daichi raises the microphone to his lips.", camera: "wide" },
        { description: "He sings the first line.", camera: "close-up", speaker: "DAICHI", line: "This one is for you." }] },
    { title: "The Natural Note", location: "Karaoke Lounge", characters: ["DAICHI"],
      synopsis: "He gives up on the equipment and sings honestly.", action: "Daichi lowers the dead microphone and sings to Akari.",
      seconds: 15, soundscape: "Room tone and his unamplified voice.", music: "N/A",
      beats: [{ description: "Daichi sets the microphone down and turns to Akari.", camera: "medium" },
        { description: "He sings softly, off-mic.", camera: "close-up", speaker: "DAICHI", line: "No microphone needed." }] },
  ],
});

test("pause, gateway restart and resume dispatch the real writer and record its receipt", async () => {
  const { out, store } = fixture();
  try {
    let releaseWriter!: () => void;
    const writerStarted = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let firstWriterCalls = 0;
    const first = new StudioService({
      store, runner: legacyRunner({ count: 0 }), apps, outDir: out, autoStart: false, allowLegacyText: false,
      localComplete: async ({ mode, signal }) => {
        if (mode === "design") return { text: designText, receipt: receipt("production_design") };
        if (mode === "design_qa") return { text: JSON.stringify({ verdict: "pass", findings: [] }), receipt: receipt("production_design_qa") };
        firstWriterCalls += 1;
        releaseWriter();
        return await new Promise<StudioCompletion>((_, reject) => {
          const abort = () => reject(signal?.reason ?? new Error("STUDIO_PAUSED"));
          if (signal?.aborted) return abort();
          signal?.addEventListener("abort", abort, { once: true });
        });
      },
      localText: async ({ task }) => ({ text: "SUITE 404 anime style", receipt: receipt(task) }),
    });
    const commission = first.commission({
      brief: "Create a 30-second SUITE 404 anime episode in the karaoke lounge where Daichi sings to Akari.",
      durationSeconds: 30, productionId: "suite-404", title: "The Silent Karaoke",
    });
    const drive = first.drive(commission.productionId, commission.runId);
    await writerStarted;
    await first.control(commission.studioId, commission.productionId, "pause");
    await drive;
    const paused = store.snapshot("suite-404").productionRuns![commission.runId];
    assert.equal(paused.status, "paused");
    assert.equal(firstWriterCalls, 1, "the paused writer is not retried");
    assert.ok(paused.studio!.scenes.every((scene) => scene.status !== "written"),
      "a pause must not leave fictional fallback scenes marked written");
    assert.equal(paused.studio!.scriptReview.performed, false);
    assert.ok(!(paused.studio!.scriptReview.repairs ?? []).some((note) => /fallback/i.test(note)));

    // A fresh service models the gateway restart: its pause set, abort controllers and adapter
    // are new, while the store and the persisted run are the same.
    let resumedWriterCalls = 0;
    const restarted = new StudioService({
      store, runner: legacyRunner({ count: 0 }), apps, outDir: out, autoStart: false, allowLegacyText: false,
      localComplete: async ({ mode }) => {
        if (mode === "design") return { text: designText, receipt: receipt("production_design") };
        if (mode === "design_qa") return { text: JSON.stringify({ verdict: "pass", findings: [] }), receipt: receipt("production_design_qa") };
        resumedWriterCalls += 1;
        if (mode === "outline" || mode === "outline_silent") return { text: screenplayText, receipt: receipt("screenplay_outline", "halogen-restarted") };
        throw new Error(`unexpected writer mode ${mode}`);
      },
      localText: async ({ task }) => ({ text: "SUITE 404 anime style", receipt: receipt(task) }),
    });
    await restarted.control(commission.studioId, commission.productionId, "resume");
    await (restarted as any).active.get(commission.studioId);

    const resumed = store.snapshot("suite-404").productionRuns![commission.runId];
    const studio = resumed.studio!;
    assert.equal(resumed.status, "paused", "the run pauses on missing references, not on invented scenes");
    assert.equal(resumedWriterCalls, 1, "resume must dispatch the writer exactly once");
    assert.ok(studio.scenes.every((scene) => scene.status === "written"));
    assert.ok(studio.scenes.every((scene) => scene.location === "Karaoke Lounge"));
    assert.ok(studio.scenes.every((scene) => scene.location !== "the established setting"));
    assert.ok(!studio.scenes.some((scene) => /established setting/.test(scene.id)),
      "no fallback scene id survives the resume");
    assert.ok(!resumed.jobs.some((job) => job.kind === "render"),
      "the render engine must not be entered before the screenplay is written");
    assert.equal(studio.design?.dialogueFree, false);
    assert.equal(studio.scriptReview.performed, true);
    const writerReceipt = (studio.intelligence ?? []).find((row) => row.task === "screenplay_outline");
    assert.equal(writerReceipt?.backend, "halogen-restarted");
    assert.match(resumed.errors.at(-1) ?? "", /Ref2VA cannot render unreferenced subjects/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("an interrupted compilation reuses durable windows and completed scenes", async () => {
  const { out, store } = fixture();
  try {
    const denseH3 = (window: number) => [
      `integrated_multimodal_description: [Shot 1] Daichi stands at the karaoke lounge microphone, window ${window}.`,
      Array.from({ length: 24 }, (_, i) => `At beat ${i + 1} the camera tracks a new action across the stage.`).join(" "),
      `Daichi says: <d>[English] ${Array(20).fill("word").join(" ")}</d>`,
      "overall_soundscape: room tone and the backing track.",
      "non_diegetic_music: N/A.",
    ].join(" ");
    let h3Calls = 0;
    const briefs: string[] = [];
    const first = new StudioService({
      store, runner: legacyRunner({ count: 0 }), apps, outDir: out, autoStart: false, allowLegacyText: false,
      retryDelay: () => 0,
      localComplete: async ({ mode }) => {
        if (mode === "design") return { text: designText, receipt: receipt("production_design") };
        if (mode === "design_qa") return { text: JSON.stringify({ verdict: "pass", findings: [] }), receipt: receipt("production_design_qa") };
        if (mode === "outline" || mode === "outline_silent") return { text: screenplayText, receipt: receipt("screenplay_outline") };
        throw new Error(`unexpected writer mode ${mode}`);
      },
      localText: async ({ task, prompt }) => {
        if (task !== "h3_prompt") return { text: "SUITE 404 anime style", receipt: receipt(task) };
        h3Calls += 1;
        briefs.push(prompt);
        // Fail on the last window of scene 2: scene 1 is complete, scene 2's first window is
        // checkpointed, and the failed window itself must be retried.
        if (h3Calls === 4) throw new Error("fetch failed");
        return { text: denseH3(h3Calls), receipt: receipt("h3_prompt") };
      },
      log: () => undefined,
    });
    const commission = first.commission({
      brief: "Create a 30-second pure text-to-video SUITE 404 anime episode in the karaoke lounge where Daichi sings to Akari.",
      durationSeconds: 30, productionId: "suite-404", title: "The Silent Karaoke",
      options: { pureT2V: true, textTasks: false },
    });
    await first.drive(commission.productionId, commission.runId);
    // The transient retry runs asynchronously; wait for the compilation checkpoints to settle.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const run = store.snapshot("suite-404").productionRuns![commission.runId];
      if (run.studio?.compile?.completedScenes === 2 || run.stage === "render") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const run = store.snapshot("suite-404").productionRuns![commission.runId];
    const studio = run.studio!;
    assert.equal(studio.scenes.length, 2);
    assert.equal(studio.scenes.every((scene) => (scene.compileWindows?.length ?? 0) === 2), true);
    assert.equal(studio.scenes.every((scene) => !!scene.compileKey), true);
    assert.equal(studio.compile?.completedScenes, 2);
    assert.equal(studio.compile?.reusedScenes, 1, "the completed scene is reused after the transient failure");
    assert.equal(studio.compile?.reusedWindows, 3, "completed windows are never re-requested");
    // First attempt: 4 calls, the fourth fails. Retry: reuse scene 1's two windows and scene 2's
    // first window, then request only the failed scene-2 window.
    assert.equal(h3Calls, 5, "the retry must not re-request checkpointed windows or scenes");
    assert.equal(new Set(briefs.slice(0, 2)).size, 2);
    // The failed request produces no receipt; the four successful windows do.
    const writerReceipts = (studio.intelligence ?? []).filter((row) => row.task === "h3_prompt");
    assert.equal(writerReceipts.length, 4);
    assert.ok(studio.compile && studio.compile.updatedAt >= studio.compile.startedAt);
    const status = first.status(commission.studioId);
    assert.equal(status.compile?.completedScenes, 2);
    assert.equal(status.compile?.scenesTotal, 2);

    // Simulate a render plan compiled under an older pacing policy. The next drive must re-plan
    // the window lengths from the cached prompts before the render engine, without new calls.
    const stale = store.snapshot("suite-404").productionRuns![commission.runId];
    store.updateProductionRun("suite-404", commission.runId, {
      status: "paused", stage: "awaiting_human", currentSceneIndex: 0, jobs: [],
      scenePlan: stale.scenePlan.map((row) => ({ ...row, status: "planned" as const, attempts: 0 })),
      studio: { ...stale.studio!, compilePlanVersion: 1,
        progress: { ...stale.studio!.progress, stage: "render" } },
    }, actor, "test:stale-pacing-plan");
    const callsBeforeReplan = h3Calls;
    await first.drive(commission.productionId, commission.runId);
    const replanned = store.snapshot("suite-404").productionRuns![commission.runId];
    assert.equal(replanned.studio!.compilePlanVersion, PACING_VERSION);
    assert.ok((replanned.studio!.plannedDurationSeconds ?? 0) >= 29,
      `the re-planned duration is ${replanned.studio!.plannedDurationSeconds}s`);
    assert.ok(replanned.scenePlan.every((row: any) => row.targetDurationSeconds >= 10),
      "the persisted render plan must carry the re-planned window lengths");
    assert.equal(h3Calls, callsBeforeReplan, "a pacing replan reuses every native prompt");

    // The explicit replan leaves the Studio paused before rendering and preserves the render
    // attempt identity, so the next request key cannot collide with a failed History entry.
    const priorAttempts = replanned.scenePlan[0].attempts;
    store.updateProductionRun("suite-404", commission.runId, {
      status: "paused", stage: "awaiting_human",
      studio: { ...replanned.studio!, compilePlanVersion: 1 },
    }, actor, "test:stale-plan-again");
    await first.replan(commission.studioId, commission.productionId);
    assert.equal(h3Calls, callsBeforeReplan);
    const afterReplan = store.snapshot("suite-404").productionRuns![commission.runId];
    assert.equal(afterReplan.studio!.compilePlanVersion, PACING_VERSION);
    assert.equal(afterReplan.status, "paused");
    assert.equal(afterReplan.stage, "awaiting_human");
    assert.equal(afterReplan.scenePlan[0].status, "planned");
    assert.equal(afterReplan.scenePlan[0].attempts, priorAttempts);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
