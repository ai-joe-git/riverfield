import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { ProductionRunEngine, type AutonomyVerdict, type RunAdapters } from "../server/production-run.ts";
import type { ProductionRunScene } from "../server/production-types.ts";

const actor = { kind: "agent" as const, id: "test" };
function scene(sceneId: string, order: number): ProductionRunScene {
  return {
    sceneId, title: `Scene ${order}`, objective: "brief", intendedEvents: ["event"], dialogueRequirements: [],
    characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 8, intendedTransition: "cut",
    selectedApp: "h3-piflow-director", profile: "build", referenceAssetIds: [],
    renderConfig: { render_profile: "build", prompt_enhancer: false }, observationIds: [], continuityReviewIds: [],
    status: "planned", jobIds: [], attempts: 0, errors: [],
  };
}
function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-studio-run-"));
  const store = new ProductionStore(out);
  store.createProduction({ id: "studio-test", title: "Studio Test" }, actor, "p");
  store.createSeason("studio-test", { id: "studio-test-s01", number: 1, title: "S01" }, actor, "s");
  store.createEpisode("studio-test", { id: "studio-test-s01e01", seasonId: "studio-test-s01", number: 1, title: "E01" }, actor, "e");
  store.createScene("studio-test", { id: "studio-test-sc01", episodeId: "studio-test-s01e01", number: 1, title: "Scene 1" }, actor, "sc1");
  store.createScene("studio-test", { id: "studio-test-sc02", episodeId: "studio-test-s01e01", number: 2, title: "Scene 2" }, actor, "sc2");
  store.createProductionRun("studio-test", {
    id: "studio-test-run", title: "Run", brief: "Two scenes", profile: "build", episodeId: "studio-test-s01e01",
    scenePlan: [scene("studio-test-sc01", 1), scene("studio-test-sc02", 2)],
    budget: { maxRendersPerScene: 2, maxTotalRenders: 4, maxPromptEnhancements: 4, maxObservationJobs: 4, maxComparisonCalls: 4, maxSeniorReviewBatches: 0, wallClockMinutes: 10 },
  }, actor, "create-run");
  store.updateProductionRun("studio-test", "studio-test-run", { autonomy: "draft" }, actor, "autonomy");
  return { out, store };
}
function report(sceneId: string, candidateId: string) {
  return {
    schemaVersion: 1, reportVersion: 1, productionId: "studio-test", episodeId: "studio-test-s01e01", sceneId, candidateId,
    sourceOutputHash: "hash", bindingIds: [], timebase: "final-output", technical: { sourcePath: "", sourceHash: "hash", sourceVerified: true, fps: 24, frameCount: 100, duration: 4, audioStreams: [], sceneStartFrame: 0, sceneEndFrame: 100, sceneStartSeconds: 0, sceneEndSeconds: 4 },
    shots: [], evidence: [], visual: { characters: [], props: [], actions: [], expressions: [], composition: [], stylisticEffects: [], artifacts: [], uncertainties: [], claims: [], openingState: { description: "open", evidenceIds: [] }, closingState: { description: "close", evidenceIds: [] } },
    dialogue: { provider: "whisper-turbo", text: "line", utterances: [], limitations: [], evidenceIds: [] },
    comparison: { findings: [], proposedChanges: [], limitations: [], comparedAt: "", comparisonPromptVersion: "t" },
    observedEvents: [], confidence: "probable", uncertainties: [], limitations: [], stages: [],
  } as any;
}

function adapters(store: ProductionStore, verdicts: AutonomyVerdict[], options: { failFirstWait?: boolean } = {}) {
  const counts = { render: 0, observation: 0, decisions: 0 };
  let failed = false;
  const api: RunAdapters & { counts: typeof counts } = {
    counts,
    async startRender() {
      counts.render += 1;
      const n = counts.render;
      return { jobId: `render-${n}`, async wait() {
        if (options.failFirstWait && !failed) { failed = true; throw new Error("render interrupted"); }
        store.registerCandidate("studio-test", { id: `candidate-${n}`, label: `candidate ${n}`, source: "history", sourceRunId: `render-${n}`,
          bindings: [{ id: "b-1", sceneId: "studio-test-sc01", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 100 }] }, actor, `candidate-${n}`);
        return { candidateId: `candidate-${n}` };
      } };
    },
    async reconcileRender(jobId: string) {
      store.registerCandidate("studio-test", { id: "candidate-reconciled", label: "reconciled", source: "history", sourceRunId: jobId,
        bindings: [{ id: "b-1", sceneId: "studio-test-sc01", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 100 }] }, actor, "candidate-reconciled");
      return { candidateId: "candidate-reconciled" };
    },
    async startObservation(context) {
      counts.observation += 1;
      const n = counts.observation;
      return { jobId: `observation-${n}`, async wait() {
        const data = report(context.scene.sceneId, context.scene.candidateId!);
        store.recordObservation("studio-test", { id: `observation-${n}`, sceneId: context.scene.sceneId, candidateId: context.scene.candidateId, text: "observed", report: data }, actor, `observation-${n}`);
        return { observationId: `observation-${n}`, report: data };
      } };
    },
    async validate() { return { ok: true }; },
    async decide() {
      counts.decisions += 1;
      return verdicts[Math.min(counts.decisions - 1, verdicts.length - 1)];
    },
  };
  return api;
}

test("an autonomous draft advances one accepted scene per call and records a studio decision", async () => {
  const { out, store } = fixture();
  try {
    const engine = new ProductionRunEngine(store, adapters(store, [{ action: "accept", reason: "QA passed" }]));
    const first = await engine.start("studio-test", "studio-test-run");
    assert.equal(first.status, "running");
    assert.equal(first.currentSceneIndex, 1);
    assert.equal(first.scenePlan[0].status, "approved");
    assert.equal(first.decisions.length, 1);
    assert.equal(first.decisions[0].actor, "studio");
    assert.equal(first.scenePlan[1].status, "planned");
    const second = await engine.resume("studio-test", "studio-test-run");
    assert.equal(second.status, "completed");
    assert.equal(second.decisions.filter((row) => row.actor === "studio").length, 2);
    assert.equal(store.snapshot("studio-test").revision, 0, "autonomous acceptance never changes canonical memory");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a rejectable scene is regenerated without touching the earlier accepted scene", async () => {
  const { out, store } = fixture();
  try {
    const api = adapters(store, [{ action: "regenerate", reason: "wrong identity" }, { action: "accept", reason: "fixed" }]);
    const engine = new ProductionRunEngine(store, api);
    const first = await engine.start("studio-test", "studio-test-run");
    assert.equal(first.scenePlan[0].status, "planned", "the failed scene returns to the render queue");
    assert.equal(first.currentSceneIndex, 0);
    assert.equal(first.budget.rendersUsed, 1);
    const second = await engine.resume("studio-test", "studio-test-run");
    assert.equal(second.scenePlan[0].status, "approved");
    assert.equal(second.scenePlan[0].attempts, 2);
    assert.equal(api.counts.render, 2, "the scene was re-rendered, never the episode");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a stop verdict pauses the run with the exact defect and keeps the candidate", async () => {
  const { out, store } = fixture();
  try {
    const engine = new ProductionRunEngine(store, adapters(store, [{ action: "stop", reason: "identity contradicted" }]));
    const run = await engine.start("studio-test", "studio-test-run");
    assert.equal(run.status, "paused");
    assert.equal(run.stage, "awaiting_human");
    assert.equal(run.scenePlan[0].candidateId, "candidate-1");
    assert.equal(run.scenePlan[0].status, "awaiting_human");
    assert.match(run.errors.at(-1)!, /identity contradicted/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("an interrupted render resumes by reconciling, never by submitting a duplicate", async () => {
  const { out, store } = fixture();
  try {
    const api = adapters(store, [{ action: "accept" }], { failFirstWait: true });
    const engine = new ProductionRunEngine(store, api);
    const failed = await engine.start("studio-test", "studio-test-run");
    assert.equal(failed.status, "paused");
    assert.equal(failed.jobs.find((job) => job.kind === "render")!.status, "submitted");
    const resumed = await engine.resume("studio-test", "studio-test-run");
    assert.equal(resumed.status, "running");
    assert.equal(api.counts.render, 1, "the reserved render was reconciled, not resubmitted");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("an admission refusal and a worker exit preserve the real attempt ledger", async () => {
  const { out, store } = fixture();
  try {
    const api = adapters(store, [{ action: "accept" }]);
    const adapter = api.startRender!;
    let rejected = false;
    api.startRender = async context => {
      if (!rejected) {
        rejected = true;
        throw new Error("MEMORY_PRESSURE: insufficient host headroom");
      }
      const handle = await adapter(context);
      if (api.counts.render === 1) return { ...handle, wait: async () => {
        throw new Error("WORKER_CRASHED: worker exited before completion");
      } };
      return handle;
    };
    const engine = new ProductionRunEngine(store, api);
    const denied = await engine.start("studio-test", "studio-test-run");
    assert.equal(denied.status, "paused");
    assert.equal(denied.budget.rendersUsed, 0);
    assert.equal(denied.jobs.length, 1, "the pre-admission refusal stays auditable");
    assert.equal(denied.jobs[0].status, "failed");
    assert.equal(denied.jobs[0].jobId, "");
    assert.equal(denied.scenePlan[0].attempts, 0);

    const crashed = await engine.resume("studio-test", "studio-test-run");
    assert.equal(crashed.status, "paused");
    assert.equal(crashed.budget.rendersUsed, 1);
    assert.equal(crashed.scenePlan[0].attempts, 1);
    assert.equal(crashed.jobs[0].status, "failed");

    const recovered = await engine.resume("studio-test", "studio-test-run");
    assert.equal(recovered.scenePlan[0].status, "approved");
    assert.deepEqual(recovered.jobs.filter(job => job.kind === "render").map(job => job.status), ["failed", "failed", "succeeded"]);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
