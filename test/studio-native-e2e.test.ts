import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { StudioService } from "../server/studio.ts";
import { loadRegistry } from "../server/registry.ts";
import type { Runner } from "../server/runner.ts";
import type { StudioCompletion, StudioIntelligenceReceipt, StudioIntelligenceTask } from "../server/studio-intelligence.ts";
import { referenceStatusOverlay } from "../server/studio-status.ts";
import { ProductionRunEngine } from "../server/production-run.ts";
import type { ProductionRunScene } from "../server/production-types.ts";

const actor = { kind: "agent" as const, id: "test" };
const apps = new Map(loadRegistry(process.cwd()).apps.map((app) => [app.id, app]));
const prompt = [
  "subject_definitions: <Subject 1> is Jake in <Picture 1>, <Subject 2> is Mia in <Picture 2>, <Subject 3> is the Apartment in <Picture 3>.",
  "summary: [reference generation] Jake and Mia talk in the Apartment.",
  "retention_analysis: <Subject 1> (appears in [Shot 1]): fully_preserved. <Subject 2>: fully_preserved. <Subject 3>: fully_preserved.",
  "detailed_description: The target video is an 8-second multishot scene. [Shot 1] A medium shot places <Subject 1> and <Subject 2> in <Subject 3>. <Subject 1> says: <d>[English] It is thorough.</d>",
  "overall_soundscape: Quiet apartment tone, a phone vibrates on the counter.",
  "non_diegetic_music: N/A",
].join("\n");

function receipt(task: StudioIntelligenceTask): StudioIntelligenceReceipt {
  return { task, backend: "halogen-test", model: "qwen4-test", at: new Date().toISOString(), ms: 1, promptTokens: 10, completionTokens: 5, answerTokens: 5 };
}

function clipPlan(seconds: number[]) {
  return {
    title: "The Apology Agent", logline: "A couple lets their AI agents resolve the argument.",
    style: "Photoreal domestic realism, muted neutrals, cool dusk and warm amber practicals.",
    identities: [
      { key: "JAKE", kind: "character", label: "Jake", entityKind: "human", referenceRole: "required", referenceView: "turnaround",
        description: "A man in his early thirties with short dark hair, a charcoal hoodie and grey sweatpants." },
      { key: "MIA", kind: "character", label: "Mia", entityKind: "human", referenceRole: "required", referenceView: "turnaround",
        description: "A woman in her late twenties with long chestnut hair, a bare face and a cream knit sweater." },
      { key: "APARTMENT", kind: "setting", label: "Apartment", referenceRole: "required", referenceView: "plate",
        description: "A small open-plan apartment with a kitchen island, a couch, a coffee table and a tall window." },
    ],
    clips: seconds.map((value, index) => ({
      title: `Clip ${index + 1}`, seconds: value,
      brief: `Jake and Mia talk in the Apartment about the apology agent in part ${index + 1}. The camera holds on the kitchen island and the couch.`,
      characters: ["JAKE", "MIA"], location: "Apartment", props: [],
      continuity: "Same evening, same wardrobe, same apartment.",
    })),
  };
}

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-native-e2e-"));
  const media = join(out, "media"); mkdirSync(media, { recursive: true });
  const store = new ProductionStore(out);
  store.createProduction({ id: "native-e2e", title: "Native E2E" }, actor, "p");
  store.createSeason("native-e2e", { id: "native-e2e-s01", number: 1, title: "S01" }, actor, "s");
  store.createEpisode("native-e2e", { id: "native-e2e-s01e01", seasonId: "native-e2e-s01", number: 1, title: "E01" }, actor, "e");
  const addAsset = (key: string, label: string, category: string, kind: "CHARACTER" | "SETTING") => {
    const bytes = Buffer.from(`native-e2e-${key}`);
    const path = join(media, `${key.toLowerCase()}.png`); writeFileSync(path, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const assetId = `asset-${key.toLowerCase()}`;
    store.indexAsset("native-e2e", { id: assetId, kind: "image", label, path, hash, category }, actor, `a-${key}`);
    store.recordLockedBlock("native-e2e", { kind, key, label, text: `${label} — a canonical production identity.`,
      source: { method: "text", assetIds: [assetId], assetHashes: { [assetId]: hash }, authority: "original-established", referenceRole: "required",
        ...(kind === "CHARACTER" ? { referenceView: "turnaround" as const } : { referenceView: "plate" as const }) } }, actor, `b-${key}`);
  };
  addAsset("JAKE", "Jake", "characters", "CHARACTER");
  addAsset("MIA", "Mia", "characters", "CHARACTER");
  addAsset("APARTMENT", "Apartment", "environments", "SETTING");
  store.recordLockedBlock("native-e2e", { kind: "STYLE", key: "NATIVE_STYLE", label: "Native style",
    text: "Photoreal domestic realism, muted neutrals, cool dusk and warm amber practicals.", isDefault: true }, actor, "b-style");
  const sample = join(media, "sample.mp4");
  execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=0.2", "-pix_fmt", "yuv420p", "-an", sample], { stdio: "ignore" });
  return { out, media, store, sampleBytes: readFileSync(sample) };
}

async function runProduction(seconds: number[], options: { invalidMedia?: boolean } = {}) {
  const { out, media, store, sampleBytes } = fixture();
  const state = { creativeCalls: 0, identityCalls: 0, promptCalls: 0, renders: 0, observations: 0, validations: 0, concat: [] as string[] };
  const runtimeErrors: string[] = [];
  const service = new StudioService({
    store, apps, outDir: out, autoStart: false, allowLegacyText: false,
    runner: { async generateText(app: { id: string }) { if (app.id !== "prompt-enhancer") throw new Error(`unexpected app ${app.id}`); state.promptCalls += 1; return prompt; } } as unknown as Runner,
    localText: async ({ task }) => { if (task === "creative_plan") state.creativeCalls += 1; else state.identityCalls += 1; return { text: JSON.stringify(clipPlan(seconds)), receipt: receipt(task) }; },
    liveAdapters: (decide) => ({
      decide,
      async startRender(context) {
        state.renders += 1;
        const id = `candidate-${state.renders}`;
        const path = join(media, `${id}.mp4`); writeFileSync(path, options.invalidMedia ? Buffer.from("not-a-video") : sampleBytes);
        store.registerCandidate("native-e2e", { id, label: `Clip ${state.renders}`, source: "history", sourceRunId: `render-${state.renders}`,
          outputs: [{ type: "video", file: `${id}.mp4`, name: `${id}.mp4`, path, duration: context.scene.targetDurationSeconds, verified: true }],
          bindings: [{ id: `binding-${state.renders}`, sceneId: context.scene.sceneId, segmentIndex: 0,
            timelineStartFrame: 0, timelineEndFrame: Math.round(context.scene.targetDurationSeconds * 24) }] }, actor, `candidate-${state.renders}`);
        return { jobId: `render-${state.renders}`, async wait() { return { candidateId: id }; } };
      },
      async validate() { state.validations += 1; return { ok: true }; },
      async startObservation() { state.observations += 1; throw new Error("native must not observe"); },
    }),
    async concatMany(paths: string[]) {
      state.concat = paths;
      const path = join(media, "episode.mp4"); writeFileSync(path, Buffer.from("episode"));
      return { id: "assembly-1", outputs: [{ file: "episode.mp4", path, type: "video", metadata: { duration: seconds.reduce((sum, value) => sum + value, 0), width: 1280, height: 720, fps: 24, audio: true } }] };
    },
    log: (message) => { if (/native|studio/.test(message)) runtimeErrors.push(message); },
  });
  const commission = service.commission({ brief: "Jake and Mia argue about the apology agent in their apartment.",
    durationSeconds: seconds.reduce((sum, value) => sum + value, 0), productionId: "native-e2e", title: "The Apology Agent", options: { creative: "native" } });
  await service.drive(commission.productionId, commission.runId);
  return { out, store, service, commission, state, runtimeErrors };
}

test("a 30-second native production completes four clips, assembles and delivers without observations", async () => {
  const seconds = [8, 7, 7, 8];
  const { out, store, service, commission, state } = await runProduction(seconds);
  try {
    const snapshot = store.snapshot("native-e2e");
    const run = snapshot.productionRuns[commission.runId];
    const studio = run.studio!;
    assert.equal(run.status, "completed");
    assert.ok(studio.delivery, "final delivery was registered");
    assert.equal(studio.delivery!.actualDurationSeconds, 30);
    assert.equal(studio.delivery!.verification, "unverified", "native delivery does not claim artistic QA");
    assert.equal(studio.delivery!.qa.status, "incomplete");
    assert.match(studio.limitations.join(" "), /technical media validation only/i);
    assert.equal(run.scenePlan.length, 4);
    assert.deepEqual(run.scenePlan.map((scene) => scene.status), ["approved", "approved", "approved", "approved"]);
    assert.ok(run.scenePlan.every((scene) => scene.observationIds.length === 0 && !scene.acceptedObservation));
    assert.ok(run.scenePlan.every((scene) => scene.validation?.ok === true));
    assert.ok(run.scenePlan.every((scene) => scene.renderConfig.global_prompt === prompt), "the native prompt is executed byte-for-byte");
    assert.ok(run.scenePlan.every((scene) => JSON.stringify(scene.renderConfig.reference_asset_ids) === JSON.stringify(["asset-jake", "asset-mia", "asset-apartment"])),
      "every clip keeps the exact ordered reference assets");
    assert.deepEqual(studio.progress, { ...studio.progress, completedScenes: 4, scenesTotal: 4, percent: 100, stage: "completed" });
    assert.equal(state.creativeCalls, 1);
    assert.equal(state.identityCalls, 0);
    assert.equal(state.promptCalls, 4);
    assert.equal(state.renders, 4);
    assert.equal(state.observations, 0);
    assert.equal(state.validations, 0, "native technical validation is deterministic, not the legacy observation validator");
    assert.equal(state.concat.length, 4, "all four accepted candidates reach assembly");
    assert.deepEqual(state.concat, [1, 2, 3, 4].map((index) => join(out, "media", `candidate-${index}.mp4`)));
    assert.equal(store.snapshot("native-e2e").scenes.length, 4, "all native clips have durable production scenes");
    const receipt = service.receipt(run);
    assert.equal(receipt.progress!.completedScenes, 4);
    assert.equal(receipt.progress!.scenesTotal, 4);
    assert.equal(receipt.progress!.percent, 100);
    assert.deepEqual(studio.delivery!.video.path, join(out, "media", "episode.mp4"));
    const delivered = service.delivery(commission.studioId, commission.productionId);
    assert.equal(delivered.actualDurationSeconds, 30);
    assert.equal(delivered.scenes, 4);
    // Re-entering a completed run is a no-op: no duplicate clips or prompts.
    await service.drive(commission.productionId, commission.runId);
    assert.equal(state.renders, 4);
    assert.equal(state.promptCalls, 4);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a 13-second native production completes from commission to delivery", async () => {
  const { out, store, service, commission, state } = await runProduction([13]);
  try {
    const run = store.snapshot("native-e2e").productionRuns[commission.runId];
    assert.equal(run.status, "completed");
    assert.equal(run.scenePlan.length, 1);
    assert.equal(run.scenePlan[0].status, "approved");
    assert.equal(state.promptCalls, 1);
    assert.equal(state.renders, 1);
    assert.equal(state.observations, 0);
    assert.ok(run.studio!.delivery);
    assert.equal(run.studio!.delivery!.actualDurationSeconds, 13);
    assert.equal(service.receipt(run).progress!.scenesTotal, 1);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("technically invalid native media is rejected before approval or delivery", async () => {
  const { out, store, service, commission, state } = await runProduction([13], { invalidMedia: true });
  try {
    const run = store.snapshot("native-e2e").productionRuns[commission.runId];
    assert.equal(run.status, "paused");
    assert.match(run.errors.join(" "), /RUN_TECHNICAL_VALIDATION_FAILED|failed its technical probe/);
    assert.equal(run.scenePlan[0].status, "candidate_registered", "invalid media never becomes an approved clip");
    assert.equal(state.observations, 0);
    assert.equal(service.receipt(run).delivery, undefined);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a persisted native run with one approved clip resumes directly into the remaining clips", async () => {
  const seconds = [8, 7, 7, 8];
  const { out, media, store, sampleBytes } = fixture();
  const state = { promptCalls: 0, renders: 0, observations: 0, validations: 0, concat: [] as string[] };
  try {
    // Build the durable state equivalent to the live failure: clip 1 approved, clips 2-4 compiled,
    // no observations anywhere, stale scenesTotal=1.
    const plan = clipPlan(seconds);
    const scenePlan: any[] = seconds.map((value, index) => ({
      sceneId: `native-e2e-e01-sc00${index + 1}`, title: `Clip ${index + 1}`, objective: `Clip ${index + 1}`,
      intendedEvents: [], dialogueRequirements: [], characterIds: ["JAKE", "MIA"], locationIds: [], propIds: [],
      targetDurationSeconds: value, intendedTransition: index === seconds.length - 1 ? "end" : "cut",
      selectedApp: "h3-dwd-director", profile: "build" as const, referenceAssetIds: ["asset-jake", "asset-mia", "asset-apartment"],
      renderConfig: { ...(index === 0 ? { global_prompt: prompt } : {}), target_frames: value * 24, prompt_enhancer: false, conditioning: "ref2va",
        reference_asset_ids: ["asset-jake", "asset-mia", "asset-apartment"] },
      observationIds: [], continuityReviewIds: [], status: index === 0 ? "approved" as const : "planned" as const,
      jobIds: [], attempts: index === 0 ? 1 : 0, errors: [], ...(index === 0 ? { validation: { ok: true, errors: [], at: new Date().toISOString() } } : {}),
    }));
    store.createScene("native-e2e", { id: "native-e2e-e01-sc001", episodeId: "native-e2e-s01e01", number: 1, title: "Clip 1" }, actor, "sc-1");
    store.createProductionRun("native-e2e", { id: "recovery-run", title: "Recovery", brief: "Recovery", profile: "build", episodeId: "native-e2e-s01e01",
      scenePlan: scenePlan as any, budget: { maxRendersPerScene: 2, maxTotalRenders: 8, maxPromptEnhancements: 8, maxObservationJobs: 8, maxComparisonCalls: 8, maxSeniorReviewBatches: 0, wallClockMinutes: 60 } }, actor, "recovery-run");
    const firstPath = join(media, "first.mp4"); writeFileSync(firstPath, sampleBytes);
    store.registerCandidate("native-e2e", { id: "candidate-first", label: "Clip 1", source: "history", sourceRunId: "render-first",
      outputs: [{ type: "video", file: "first.mp4", name: "first.mp4", path: firstPath, duration: 8, verified: true }],
      bindings: [{ id: "binding-first", sceneId: "native-e2e-e01-sc001", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 192 }] }, actor, "candidate-first");
    scenePlan[0] = { ...scenePlan[0], candidateId: "candidate-first" };
    const compiledScenes = scenePlan.map((row) => ({
      id: row.sceneId, number: scenePlan.indexOf(row) + 1, act: 1, title: row.title, location: "Apartment", characters: ["JAKE", "MIA"],
      propIds: [], synopsis: row.objective, action: row.objective, dialogue: [], shots: [], targetSeconds: row.targetDurationSeconds,
      transition: row.intendedTransition as any, soundscape: "", music: "N/A", status: "compiled" as const, prompts: [prompt],
      windowSeconds: [row.targetDurationSeconds], compiledAt: new Date().toISOString(), compileKey: `key-${row.sceneId}`,
      compileWindows: [{ key: `key-${row.sceneId}`, prompt }],
    }));
    store.updateProductionRun("native-e2e", "recovery-run", {
      status: "paused", stage: "render", currentSceneIndex: 1, autonomy: "draft", scenePlan: scenePlan as any,
      studio: {
        version: 1, studioId: "recovery-run", productionId: "native-e2e", episodeId: "native-e2e-s01e01", episodeTitle: "E01", episodeNumber: 1,
        title: "Recovery", logline: "Recovery", brief: "Recovery", requestedDurationSeconds: 30, plannedDurationSeconds: 30,
        options: { creative: "native", app: "h3-dwd-director", profile: "build", productionConfirmed: false, textTasks: false, resolution: "",
          language: "English", aspect: "16:9", style: "", tone: "", audience: "", pureT2V: false, seed: 0, maxRendersPerScene: 2,
          maxTotalRenders: 8, wallClockMinutes: 60, reviewCheckpoints: false, references: [] },
        identity: { productionTitle: "Recovery", style: "Photoreal", approval: "approved", cast: [
          { key: "JAKE", name: "Jake", description: "Jake", recurring: true, source: "production-asset", blockId: "lb-character-jake" },
          { key: "MIA", name: "Mia", description: "Mia", recurring: true, source: "production-asset", blockId: "lb-character-mia" }],
          settings: [{ key: "APARTMENT", name: "Apartment", description: "Apartment", blockId: "lb-setting-apartment" }] },
        creativePlan: plan as any, scenes: compiledScenes as any, actCount: 1, scriptReview: { performed: true, issues: [], repairs: [], acts: [], totalSeconds: 30 },
        qa: { status: "incomplete", scenes: 4, accepted: 1, warnings: 0, failures: 0, unverified: 0, checksPerformed: [], checksNotPerformed: [] },
        limitations: [], unresolvedDefects: [], progress: { stage: "render", sceneIndex: 1, scenesTotal: 1, completedScenes: 1, percent: 25, updatedAt: new Date().toISOString() },
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      },
    }, actor, "recovery-studio");
    const service = new StudioService({ store, apps, outDir: out, autoStart: false, allowLegacyText: false,
      runner: { async generateText() { state.promptCalls += 1; return prompt; } } as unknown as Runner,
      localText: async () => { throw new Error("recovery must not call Halogen"); },
      liveAdapters: (decide) => ({ decide,
        async startRender(context) { state.renders += 1; const id = `recovery-candidate-${state.renders}`; const path = join(media, `${id}.mp4`); writeFileSync(path, sampleBytes);
          store.registerCandidate("native-e2e", { id, label: context.scene.title, source: "history", sourceRunId: `recovery-render-${state.renders}`,
            outputs: [{ type: "video", file: `${id}.mp4`, name: `${id}.mp4`, path, duration: context.scene.targetDurationSeconds, verified: true }],
            bindings: [{ id: `recovery-binding-${state.renders}`, sceneId: context.scene.sceneId, segmentIndex: 0, timelineStartFrame: 0,
              timelineEndFrame: Math.round(context.scene.targetDurationSeconds * 24) }] }, actor, `recovery-candidate-${state.renders}`);
          return { jobId: `recovery-render-${state.renders}`, async wait() { return { candidateId: id }; } }; },
        async validate() { state.validations += 1; return { ok: true }; },
        async startObservation() { state.observations += 1; throw new Error("native must not observe"); } }),
      async concatMany(paths: string[]) { state.concat = paths; const path = join(media, "recovered-episode.mp4"); writeFileSync(path, Buffer.from("episode"));
        return { id: "recovered-assembly", outputs: [{ file: "recovered-episode.mp4", path, type: "video", metadata: { duration: 30, width: 1280, height: 720, fps: 24, audio: true } }] }; } });
    await service.control("recovery-run", "native-e2e", "resume");
    await (service as any).active.get("recovery-run");
    const run = store.snapshot("native-e2e").productionRuns["recovery-run"];
    assert.equal(run.status, "completed");
    assert.equal(state.promptCalls, 0, "compiled native prompts are reused");
    assert.equal(state.renders, 3, "only clips two through four render");
    assert.equal(state.observations, 0);
    assert.equal(state.validations, 0);
    assert.equal(run.scenePlan[0].candidateId, "candidate-first", "the first accepted media is preserved");
    assert.equal(run.scenePlan.filter((scene) => scene.status === "approved").length, 4);
    assert.ok(run.scenePlan.every((scene) => scene.renderConfig.global_prompt === prompt),
      "recovery backfills the existing compiled prompt without regenerating it");
    assert.deepEqual(state.concat, [firstPath, join(media, "recovery-candidate-1.mp4"), join(media, "recovery-candidate-2.mp4"), join(media, "recovery-candidate-3.mp4")]);
    assert.equal(service.receipt(run).progress!.completedScenes, 4);
    assert.equal(service.receipt(run).progress!.scenesTotal, 4);
    assert.equal(store.snapshot("native-e2e").scenes.length, 4, "the recovery created the missing production-scoped clips exactly once");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("empty reference plans and resolved failures never become active blockers", () => {
  const refs = { startedAt: "2026-01-01", total: 3, done: 2, current: "Smartphone", finishedAt: "2026-01-01T00:10:00Z",
    error: "REFERENCE_CANONICAL_UNRESOLVED: Smartphone",
    audit: [{ label: "Smartphone", blockId: "lb-prop-smartphone", accepted: false, reasons: ["historical rejection"] }] };
  const empty = referenceStatusOverlay({ completed: false, currentBlockers: ["Scene sc002 has no observation to accept"], refs, preview: { total: 0, jobs: [] } });
  assert.deepEqual(empty.activeBlockers, ["Scene sc002 has no observation to accept"]);
  assert.equal(empty.last_error, "Scene sc002 has no observation to accept");
  assert.match(empty.resolved_reference_error!, /Smartphone/);
  const pending = referenceStatusOverlay({ completed: false, currentBlockers: [], refs, preview: { total: 1, jobs: [{ blockId: "lb-prop-smartphone", label: "Smartphone" }] } });
  assert.match(pending.activeBlockers[0], /Reference QA rejected Smartphone/);
  const mixed = referenceStatusOverlay({ completed: false, currentBlockers: ["current render failure"], refs,
    preview: { total: 1, jobs: [{ blockId: "lb-prop-smartphone", label: "Smartphone" }] } });
  assert.equal(mixed.activeBlockers[0], "current render failure", "current execution error takes precedence");
  const completed = referenceStatusOverlay({ completed: true, currentBlockers: [], refs,
    preview: { total: 1, jobs: [{ blockId: "lb-prop-smartphone", label: "Smartphone" }] } });
  assert.deepEqual(completed.activeBlockers, [], "completed productions expose no active blocker");
  const unknown = referenceStatusOverlay({ completed: false, currentBlockers: ["current"], refs });
  assert.deepEqual(unknown.activeBlockers, ["current"]);
});


test("legacy productions still require their genuine observations", async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-legacy-context-"));
  try {
    const store = new ProductionStore(out);
    store.createProduction({ id: "legacy", title: "Legacy" }, actor, "p");
    store.createSeason("legacy", { id: "legacy-s01", number: 1, title: "S01" }, actor, "s");
    store.createEpisode("legacy", { id: "legacy-s01e01", seasonId: "legacy-s01", number: 1, title: "E01" }, actor, "e");
    store.createScene("legacy", { id: "legacy-e01-sc001", episodeId: "legacy-s01e01", number: 1, title: "One" }, actor, "sc1");
    store.createScene("legacy", { id: "legacy-e01-sc002", episodeId: "legacy-s01e01", number: 2, title: "Two" }, actor, "sc2");
    const scene = (sceneId: string, index: number): ProductionRunScene => ({ sceneId, title: `Scene ${index}`, objective: "brief",
      intendedEvents: [], dialogueRequirements: [], characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 8,
      intendedTransition: "cut", selectedApp: "h3-dwd-director", profile: "build", referenceAssetIds: [],
      renderConfig: {}, observationIds: [], continuityReviewIds: [], jobIds: [], attempts: 0, errors: [],
      status: index === 1 ? "approved" : "planned" });
    store.createProductionRun("legacy", { id: "legacy-run", title: "Legacy", brief: "Legacy", profile: "build", episodeId: "legacy-s01e01",
      scenePlan: [scene("legacy-e01-sc001", 1), scene("legacy-e01-sc002", 2)] }, actor, "run");
    store.updateProductionRun("legacy", "legacy-run", { currentSceneIndex: 1, status: "prepared", stage: "render" }, actor, "advance");
    const engine = new ProductionRunEngine(store, {});
    const run = await engine.start("legacy", "legacy-run");
    assert.equal(run.status, "paused");
    assert.match(run.errors.at(-1)!, /OBSERVATION_SELECTION_MISSING|no observation to accept/i);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
