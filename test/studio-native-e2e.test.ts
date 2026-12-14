import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { StudioService } from "../server/studio.ts";
import { loadRegistry } from "../server/registry.ts";
import type { Runner } from "../server/runner.ts";
import type { StudioCompletion, StudioIntelligenceReceipt, StudioIntelligenceTask } from "../server/studio-intelligence.ts";
import { referenceStatusOverlay } from "../server/studio-status.ts";
import { MediaTools } from "../server/media.ts";
import { archiveProductionOutputs } from "../server/production-output.ts";
import { ProductionPreAdmissionError, ProductionRunEngine, sceneRenderCount } from "../server/production-run.ts";
import { nativeH3FrameCount } from "../server/studio-native.ts";
import { LiveProductionRunAdapters } from "../server/production-run-live.ts";
import { verifyReferenceExecution } from "../server/studio-references.ts";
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

function makeClip(path: string, seconds: number) {
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=1280x704:r=24",
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=32000", "-frames:v", String(Math.round(seconds * 24)),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path], { stdio: "ignore" });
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
  return { out, media, store };
}

async function runProduction(seconds: number[], options: { invalidMedia?: boolean; promptText?: string; catchDrive?: boolean } = {}) {
  const { out, media, store } = fixture();
  const state = { creativeCalls: 0, identityCalls: 0, promptCalls: 0, renders: 0, observations: 0, validations: 0, concat: [] as string[] };
  const runtimeErrors: string[] = [];
  const service = new StudioService({
    store, apps, outDir: out, autoStart: false, allowLegacyText: false,
    runner: { async generateText(app: { id: string }) { if (app.id !== "prompt-enhancer") throw new Error(`unexpected app ${app.id}`); state.promptCalls += 1; return options.promptText ?? prompt; } } as unknown as Runner,
    localText: async ({ task }) => { if (task === "creative_plan") state.creativeCalls += 1; else state.identityCalls += 1; return { text: JSON.stringify(clipPlan(seconds)), receipt: receipt(task) }; },
    liveAdapters: (decide) => ({
      decide,
      async startRender(context) {
        state.renders += 1;
        const id = `candidate-${state.renders}`;
        const path = join(media, `${id}.mp4`);
        if (options.invalidMedia) writeFileSync(path, Buffer.from("not-a-video")); else makeClip(path, context.scene.targetDurationSeconds);
        store.registerCandidate("native-e2e", { id, label: `Clip ${state.renders}`, source: "history", sourceRunId: `render-${state.renders}`,
          outputs: [{ type: "video", file: `${id}.mp4`, name: `${id}.mp4`, path, duration: context.scene.targetDurationSeconds, verified: true }],
          bindings: [{ id: `binding-${state.renders}`, sceneId: context.scene.sceneId, segmentIndex: 0,
            timelineStartFrame: 0, timelineEndFrame: Math.round(context.scene.targetDurationSeconds * 24) }] }, actor, `candidate-${state.renders}`);
        return { jobId: `render-${state.renders}`, async wait() { return { candidateId: id }; } };
      },
      async validate() { state.validations += 1; return { ok: true }; },
      async startObservation() { state.observations += 1; throw new Error("native must not observe"); },
    }),
    concatMany: (paths: string[], plannedFrames?: number[]) => { state.concat = paths; return new MediaTools(out, process.cwd()).concatMany(paths, plannedFrames); },
    archive: archiveProductionOutputs,
    log: (message) => { if (/native|studio/.test(message)) runtimeErrors.push(message); },
  });
  const commission = service.commission({ brief: "Jake and Mia argue about the apology agent in their apartment.",
    durationSeconds: seconds.reduce((sum, value) => sum + value, 0), productionId: "native-e2e", title: "The Apology Agent", options: { creative: "native" } });
  let driveError: Error | undefined;
  try { await service.drive(commission.productionId, commission.runId); }
  catch (error) { if (!options.catchDrive) throw error; driveError = error as Error; }
  return { out, store, service, commission, state, runtimeErrors, driveError };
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
    const expectedSeconds = seconds.reduce((sum, value) => sum + nativeH3FrameCount(value * 24) / 24, 0);
    assert.ok(Math.abs(studio.delivery!.actualDurationSeconds - expectedSeconds) <= 0.1);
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
    assert.match(studio.delivery!.video.path, /\/media\/[0-9a-f-]+\/export\.mp4$/);
    assert.ok(existsSync(studio.delivery!.video.path), "the delivered media exists");
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,nb_frames:format=duration",
      "-of", "json", studio.delivery!.video.path], { encoding: "utf8" }));
    assert.equal(probe.streams.find((stream: any) => stream.codec_type === "video").nb_frames, String(seconds.reduce((sum, value) => sum + nativeH3FrameCount(value * 24), 0)));
    assert.ok(probe.streams.some((stream: any) => stream.codec_type === "audio"), "native audio survives assembly");
    const delivered = service.delivery(commission.studioId, commission.productionId);
    assert.ok(Math.abs(delivered.actualDurationSeconds - expectedSeconds) <= 0.1);
    assert.equal(delivered.scenes, 4);
    // Re-entering a completed run is a no-op: no duplicate clips or prompts.
    await service.drive(commission.productionId, commission.runId);
    assert.equal(state.renders, 4);
    assert.equal(state.promptCalls, 4);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("an invalid native prompt is rejected immediately after generation and never becomes compiled", async () => {
  const invalid = prompt
    .replace(" <Subject 3> is the Apartment in <Picture 3>.", "")
    .replace(/<Subject 3>/g, "<Subject 2>");
  const { out, store, service, commission, state } = await runProduction([8, 7], { promptText: invalid, catchDrive: true });
  try {
    const run = store.snapshot("native-e2e").productionRuns[commission.runId];
    const studio = run.studio!;
    assert.equal(state.promptCalls, 1, "validation stops the run after the first invalid generator response");
    assert.equal(state.renders, 0, "no GPU render is attempted");
    assert.notEqual(run.status, "completed");
    const scene = studio.scenes[0];
    assert.equal(scene.status, "planned");
    assert.equal(scene.promptState, "failed");
    assert.ok(scene.rawPrompt, "the raw generator response is preserved");
    assert.ok(scene.promptValidation && scene.promptValidation.ok === false);
    assert.ok(scene.promptValidation.issues.some((issue) => issue.code === "PICTURE_NOT_ASSOCIATED"));
    assert.match(run.errors.join(" "), /NATIVE_PROMPT_CONTRACT_INVALID/);
    assert.equal(run.scenePlan[0].status, "planned");
    assert.equal(run.scenePlan[0].attempts, 0);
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
    assert.ok(Math.abs(run.studio!.delivery!.actualDurationSeconds - nativeH3FrameCount(13 * 24) / 24) <= 0.1);
    assert.equal(service.receipt(run).progress!.scenesTotal, 1);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a completed native run without delivery reassembles once and reuses the archived episode", async () => {
  const { out, store, service, commission, state } = await runProduction([13]);
  try {
    let run = store.snapshot("native-e2e").productionRuns[commission.runId];
    const firstVideo = run.scenePlan[0].candidateId;
    const assetCount = Object.keys(store.snapshot("native-e2e").assets).length;
    const concatCalls = state.concat.length;
    store.updateProductionRun("native-e2e", commission.runId, {
      status: "completed", stage: "completed", currentSceneIndex: 1,
      studio: { ...run.studio!, delivery: undefined, assembly: undefined,
        progress: { ...run.studio!.progress, stage: "completed", completedScenes: 1, scenesTotal: 1, percent: 100 } },
    }, actor, "restart-before-assembly");
    const resumed = service.reconcile();
    assert.ok(resumed.resumed.includes(commission.runId), "the completed run without delivery is reattached");
    await (service as any).active.get(commission.runId);
    run = store.snapshot("native-e2e").productionRuns[commission.runId];
    assert.ok(run.studio!.delivery, "assembly is recovered after a restart");
    assert.equal(run.scenePlan[0].candidateId, firstVideo, "accepted clip is preserved");
    assert.equal(state.renders, 1, "no clip is regenerated");
    assert.equal(state.promptCalls, 1, "no prompt is regenerated");
    assert.equal(Object.keys(store.snapshot("native-e2e").assets).length, assetCount, "the episode asset is not duplicated");
    assert.equal(state.concat.length, concatCalls, "the archived assembly is reused");
    const delivered = service.delivery(commission.studioId, commission.productionId);
    assert.ok(existsSync(delivered.video.path));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("technically invalid native media is rejected before approval or delivery", async () => {
  const { out, store, service, commission, state } = await runProduction([13], { invalidMedia: true });
  try {
    const run = store.snapshot("native-e2e").productionRuns[commission.runId];
    assert.equal(run.status, "paused");
    assert.match(run.errors.join(" "), /technical media probe failed|no native audio stream/i);
    assert.equal(run.scenePlan[0].status, "candidate_registered", "invalid media never becomes an approved clip");
    assert.equal(state.observations, 0);
    assert.equal(service.receipt(run).delivery, undefined);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a persisted native run with one approved clip resumes directly into the remaining clips", async () => {
  const seconds = [8, 7, 7, 8];
  const { out, media, store } = fixture();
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
        reference_asset_ids: ["asset-jake", "asset-mia", "asset-apartment"],
        reference_manifest: [
          { picture: 1, assetId: "asset-jake", label: "Jake", kind: "character", key: "JAKE" },
          { picture: 2, assetId: "asset-mia", label: "Mia", kind: "character", key: "MIA" },
          { picture: 3, assetId: "asset-apartment", label: "Apartment", kind: "setting", key: "APARTMENT" },
        ],
        segment_windows: JSON.stringify({ windows: [{ start: 0, end: value * 24, prompt, images: [0, 1, 2], audios: [] }] }) },
      observationIds: [], continuityReviewIds: [], status: index === 0 ? "approved" as const : "planned" as const,
      jobIds: [], attempts: index === 0 ? 1 : 0, errors: [], ...(index === 0 ? { validation: { ok: true, errors: [], at: new Date().toISOString() } } : {}),
    }));
    store.createScene("native-e2e", { id: "native-e2e-e01-sc001", episodeId: "native-e2e-s01e01", number: 1, title: "Clip 1" }, actor, "sc-1");
    store.createProductionRun("native-e2e", { id: "recovery-run", title: "Recovery", brief: "Recovery", profile: "build", episodeId: "native-e2e-s01e01",
      scenePlan: scenePlan as any, budget: { maxRendersPerScene: 2, maxTotalRenders: 8, maxPromptEnhancements: 8, maxObservationJobs: 8, maxComparisonCalls: 8, maxSeniorReviewBatches: 0, wallClockMinutes: 60 } }, actor, "recovery-run");
    const firstPath = join(media, "first.mp4"); makeClip(firstPath, 8);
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
        async startRender(context) { state.renders += 1; const id = `recovery-candidate-${state.renders}`; const path = join(media, `${id}.mp4`); makeClip(path, context.scene.targetDurationSeconds);
          store.registerCandidate("native-e2e", { id, label: context.scene.title, source: "history", sourceRunId: `recovery-render-${state.renders}`,
            outputs: [{ type: "video", file: `${id}.mp4`, name: `${id}.mp4`, path, duration: context.scene.targetDurationSeconds, verified: true }],
            bindings: [{ id: `recovery-binding-${state.renders}`, sceneId: context.scene.sceneId, segmentIndex: 0, timelineStartFrame: 0,
              timelineEndFrame: Math.round(context.scene.targetDurationSeconds * 24) }] }, actor, `recovery-candidate-${state.renders}`);
          return { jobId: `recovery-render-${state.renders}`, async wait() { return { candidateId: id }; } }; },
        async validate() { state.validations += 1; return { ok: true }; },
        async startObservation() { state.observations += 1; throw new Error("native must not observe"); } }),
      concatMany: (paths: string[], plannedFrames?: number[]) => { state.concat = paths; return new MediaTools(out, process.cwd()).concatMany(paths, plannedFrames); },
      archive: archiveProductionOutputs });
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


test("a deterministic reference preflight failure refunds the reservation and pauses without a retry", async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-pre-admission-"));
  try {
    const store = new ProductionStore(out);
    store.createProduction({ id: "pre-admission", title: "Pre Admission" }, actor, "p");
    store.createSeason("pre-admission", { id: "pre-admission-s01", number: 1, title: "S01" }, actor, "s");
    store.createEpisode("pre-admission", { id: "pre-admission-s01e01", seasonId: "pre-admission-s01", number: 1, title: "E01" }, actor, "e");
    const scene: ProductionRunScene = { sceneId: "pre-admission-s01e01-sc001", title: "One", objective: "brief",
      intendedEvents: [], dialogueRequirements: [], characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 8,
      intendedTransition: "cut", selectedApp: "h3-dwd-director", profile: "build", referenceAssetIds: [],
      renderConfig: { prompt_enhancer: false, target_frames: 192 }, observationIds: [], continuityReviewIds: [],
      status: "planned", jobIds: [], attempts: 0, errors: [] };
    store.createProductionRun("pre-admission", { id: "pre-admission-run", title: "Run", brief: "Run", profile: "build",
      episodeId: "pre-admission-s01e01", scenePlan: [scene] }, actor, "run");
    let calls = 0;
    const engine = new ProductionRunEngine(store, {
      async startRender() { calls += 1; throw new ProductionPreAdmissionError("REFERENCE_PREFLIGHT: deterministic rejection"); },
    });
    const run = await engine.start("pre-admission", "pre-admission-run");
    assert.equal(calls, 1, "a deterministic preflight rejection is not retried");
    assert.equal(run.status, "paused");
    assert.equal(run.budget.rendersUsed, 0, "pre-admission failures never consume the GPU render budget");
    assert.equal(run.scenePlan[0].attempts, 0);
    assert.equal(sceneRenderCount(run, scene.sceneId), 0);
    assert.equal(run.jobs.filter((job) => job.kind === "render").length, 1, "the failed submission remains auditable");
    assert.ok(run.jobs.filter((job) => job.kind === "render").every((job) => job.status === "failed" && !job.jobId));
    assert.match(run.errors.join(" "), /REFERENCE_PREFLIGHT/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});


test("an ambiguous pre-admission failure gets one bounded retry", async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-pre-admission-generic-"));
  try {
    const store = new ProductionStore(out);
    store.createProduction({ id: "pre-generic", title: "Pre Generic" }, actor, "p");
    store.createSeason("pre-generic", { id: "pre-generic-s01", number: 1, title: "S01" }, actor, "s");
    store.createEpisode("pre-generic", { id: "pre-generic-s01e01", seasonId: "pre-generic-s01", number: 1, title: "E01" }, actor, "e");
    const scene: ProductionRunScene = { sceneId: "pre-generic-s01e01-sc001", title: "One", objective: "brief",
      intendedEvents: [], dialogueRequirements: [], characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 8,
      intendedTransition: "cut", selectedApp: "h3-dwd-director", profile: "build", referenceAssetIds: [],
      renderConfig: { prompt_enhancer: false, target_frames: 192 }, observationIds: [], continuityReviewIds: [],
      status: "planned", jobIds: [], attempts: 0, errors: [] };
    store.createProductionRun("pre-generic", { id: "pre-generic-run", title: "Run", brief: "Run", profile: "build",
      episodeId: "pre-generic-s01e01", scenePlan: [scene] }, actor, "run");
    let calls = 0;
    const engine = new ProductionRunEngine(store, {
      async startRender() { calls += 1; throw new ProductionPreAdmissionError("LIVE_RENDER_PREPARE: temporary admission failure"); },
    });
    const run = await engine.start("pre-generic", "pre-generic-run");
    assert.equal(calls, 2, "an ambiguous pre-admission failure still gets one bounded retry");
    assert.equal(run.status, "paused");
    assert.equal(run.budget.rendersUsed, 0);
    assert.equal(run.scenePlan[0].attempts, 0);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the actual persisted native render requests pass the real request and reference preflight", { skip: !existsSync(join(process.cwd(), "out/productions/we-need-to-talk/snapshot.json")) }, async () => {
  const live = JSON.parse(readFileSync(join(process.cwd(), "out/productions/we-need-to-talk/snapshot.json"), "utf8"));
  const run = Object.values(live.productionRuns).find((row: any) => row.studio?.options?.creative === "native") as any;
  const adapters = new LiveProductionRunAdapters({ baseUrl: "http://live.invalid", apps,
    fetchImpl: (async () => new Response(JSON.stringify(live), { status: 200, headers: { "content-type": "application/json" } })) as any });
  for (const [index, scene] of run.scenePlan.entries()) {
    const prepared = await adapters.renderRequest({ run, scene, sceneIndex: index, requestKey: `live-check:${scene.sceneId}` });
    assert.equal(prepared.values.prompt_enhancer, false);
    assert.equal(prepared.values.production_scene_id, scene.sceneId);
    assert.equal(prepared.values.global_prompt, scene.renderConfig.global_prompt);
    const windows = JSON.parse(String(prepared.values.segment_windows)).windows;
    const compiled = run.studio.scenes.find((row: any) => row.id === scene.sceneId).prompts[0];
    assert.equal(windows[0].prompt, compiled, "the compiled native prompt is submitted byte-for-byte");
    assert.equal(Number(prepared.values.target_frames ?? scene.renderConfig.target_frames), Number(scene.renderConfig.target_frames));
    assert.equal(Object.keys(prepared.files).length, 3);
    for (const [slot, file] of Object.entries(prepared.files)) {
      const assetId = scene.referenceAssetIds[Number(String(slot).slice(5)) - 1];
      const asset = live.assets[assetId];
      assert.equal(createHash("sha256").update((file as any).bytes).digest("hex"), asset.hash, `${slot} hash matches ${assetId}`);
    }
    const manifest = scene.renderConfig.reference_manifest;
    assert.deepEqual(verifyReferenceExecution(manifest, windows[0], Object.keys(prepared.files)), [], `scene ${index + 1} preflight`);
  }
});


test("reservation reconciliation distinguishes pre-admission, partial batched work and ambiguity", async () => {
  const context = { run: { productionId: "p", id: "r" }, scene: { sceneId: "s", attempts: 1 }, sceneIndex: 0, requestKey: "key" } as any;
  const adapterFor = (entry: any) => new LiveProductionRunAdapters({ baseUrl: "http://history.invalid", apps,
    fetchImpl: (async () => new Response(JSON.stringify({ entries: entry ? [entry] : [] }), { status: 200,
      headers: { "content-type": "application/json" } })) as any });
  assert.equal((await adapterFor(undefined).reconcileReservation(context)).state, "retry");
  const lost = await adapterFor({ id: "h1", requestKey: "key", status: "lost", job: null, outputs: [] }).reconcileReservation(context);
  assert.equal(lost.state, "retry", "a lost pre-admission parent is safe to resubmit");
  const partial = await adapterFor({ id: "h2", requestKey: "key", status: "lost", job: null, outputs: [],
    render: { dwdBatch: { total: 4, completed: 2, failed: 1 } } }).reconcileReservation(context);
  assert.equal(partial.state, "resubmit", "verified completed parts are reused, never regenerated");
  const running = await adapterFor({ id: "h3", requestKey: "key", status: "running", job: null, outputs: [],
    render: { dwdBatch: { total: 4, completed: 1, failed: 0 } } }).reconcileReservation(context);
  assert.equal(running.state, "resubmit");
  const ambiguous = await adapterFor({ id: "h4", requestKey: "key", status: "starting", job: null, outputs: [] }).reconcileReservation(context);
  assert.equal(ambiguous.state, "ambiguous", "an active-looking parent with no job or manifest is not retried blindly");
});


test("a persisted 7-second clip is accepted on H3's 175-frame grid without re-rendering", async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-frame-grid-"));
  try {
    const store = new ProductionStore(out);
    store.createProduction({ id: "grid", title: "Grid" }, actor, "p");
    store.createSeason("grid", { id: "grid-s01", number: 1, title: "S01" }, actor, "s");
    store.createEpisode("grid", { id: "grid-s01e01", seasonId: "grid-s01", number: 1, title: "E01" }, actor, "e");
    store.createScene("grid", { id: "grid-e01-sc001", episodeId: "grid-s01e01", number: 1, title: "One" }, actor, "sc");
    mkdirSync(join(out, "media"), { recursive: true });
    const path = join(out, "media", "clip.mp4"); makeClip(path, 175 / 24);
    store.registerCandidate("grid", { id: "grid-candidate", label: "Clip", source: "history", sourceRunId: "history-grid",
      outputs: [{ type: "video", file: "clip.mp4", name: "clip.mp4", path, duration: 175 / 24, verified: true }],
      bindings: [{ id: "grid-binding", sceneId: "grid-e01-sc001", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 168 }] }, actor, "grid-candidate");
    const scene: ProductionRunScene = { sceneId: "grid-e01-sc001", title: "One", objective: "brief", intendedEvents: [], dialogueRequirements: [],
      characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 7, intendedTransition: "cut", selectedApp: "h3-dwd-director",
      profile: "build", referenceAssetIds: [], renderConfig: { target_frames: 168, prompt_enhancer: false }, observationIds: [], continuityReviewIds: [],
      status: "candidate_registered", candidateId: "grid-candidate", jobIds: [], attempts: 1, errors: [] };
    store.createProductionRun("grid", { id: "grid-run", title: "Run", brief: "Run", profile: "build", episodeId: "grid-s01e01", scenePlan: [scene] }, actor, "run");
    store.updateProductionRun("grid", "grid-run", { autonomy: "draft", status: "running", stage: "render",
      studio: { version: 1, studioId: "grid-run", productionId: "grid", episodeId: "grid-s01e01", title: "Grid", logline: "Grid", brief: "Grid",
        requestedDurationSeconds: 7, plannedDurationSeconds: 7, options: { creative: "native", app: "h3-dwd-director", profile: "build",
          productionConfirmed: false, textTasks: false, resolution: "", language: "English", aspect: "16:9", style: "", tone: "", audience: "",
          pureT2V: false, seed: 0, maxRendersPerScene: 2, maxTotalRenders: 4, wallClockMinutes: 60, reviewCheckpoints: false, references: [] },
        identity: { productionTitle: "Grid", style: "Photoreal", approval: "approved", cast: [], settings: [] }, actCount: 1,
        scenes: [{ id: "grid-e01-sc001", number: 1, act: 1, title: "One", location: "", characters: [], propIds: [], synopsis: "", action: "",
          dialogue: [], shots: [], targetSeconds: 7, transition: "end", soundscape: "", music: "N/A", status: "rendered" }] as any,
        scriptReview: { performed: true, issues: [], repairs: [], acts: [], totalSeconds: 7 },
        qa: { status: "incomplete", scenes: 1, accepted: 0, warnings: 0, failures: 0, unverified: 0, checksPerformed: [], checksNotPerformed: [] },
        limitations: [], unresolvedDefects: [], progress: { stage: "render", sceneIndex: 0, scenesTotal: 1, completedScenes: 0, percent: 0, updatedAt: new Date().toISOString() },
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } }, actor, "studio");
    let renders = 0;
    const engine = new ProductionRunEngine(store, { decide: async () => ({ action: "accept", reason: "native technical" }),
      async startRender() { renders += 1; throw new Error("must not render"); } });
    const run = await engine.start("grid", "grid-run");
    assert.equal(renders, 0, "an already rendered grid clip is not re-rendered");
    assert.equal(run.scenePlan[0].renderConfig.target_frames, 175);
    assert.equal(run.scenePlan[0].status, "approved");
    assert.equal(run.scenePlan[0].validation?.ok, true);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
