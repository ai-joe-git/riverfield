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
