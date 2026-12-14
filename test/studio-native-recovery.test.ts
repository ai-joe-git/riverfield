import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { StudioService } from "../server/studio.ts";
import { loadRegistry } from "../server/registry.ts";
import type { Runner } from "../server/runner.ts";
import { auditNativeProductionReadiness } from "../server/studio-readiness.ts";
import { commitReferenceReplacement, nativeRecoveryPlan } from "../server/studio-recovery.ts";

const actor = { kind: "agent" as const, id: "test" };
const apps = new Map(loadRegistry(process.cwd()).apps.map((app) => [app.id, app]));
const now = () => new Date().toISOString();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

const goodPrompt = [
  "subject_definitions:",
  "<Subject 1> is Hero in <Picture 1>, a young man with short dark hair and a blue jacket.",
  "<Subject 2> is Ally in <Picture 2>, a young woman with long hair and a red coat.",
  "<Subject 3> is the School Playground environment in <Picture 3>, a snowy playground with a slide, a swing set and open space near the wall.",
  "summary: Hero and Ally talk in the School Playground.",
  "retention_analysis: <Subject 1>: fully_preserved. <Subject 2>: fully_preserved. <Subject 3>: fully_preserved.",
  "detailed_description: [Shot 1] Hero and Ally stand in <Subject 3>. Hero says: <d>[English] We should go.</d>",
  "overall_soundscape: Cold wind and distant playground creaks.",
  "non_diegetic_music: N/A",
].join("\n");

const badPrompt = goodPrompt
  .replace("<Subject 3> is the School Playground environment in <Picture 3>, a snowy playground with a slide, a swing set and open space near the wall.",
    "<Subject 3> is the street environment in <Picture 3>, a salmon-pink wall, two doors, a bench and a sidewalk.")
  .replaceAll("School Playground", "street")
  .replaceAll("<Subject 3>", "<Subject 3>");

const missingPrompt = goodPrompt
  .replace("<Subject 3> is the School Playground environment in <Picture 3>, a snowy playground with a slide, a swing set and open space near the wall.", "")
  .replace(/<Subject 3>/g, "<Subject 2>");

function makeAsset(store: ProductionStore, out: string, id: string, label: string, category: string,
  observedAppearance: string | undefined, key: string) {
  const media = join(out, "media"); mkdirSync(media, { recursive: true });
  const path = join(media, `${id}.png`);
  const bytes = Buffer.from(`riverfield-recovery-${id}`);
  writeFileSync(path, bytes);
  const contentHash = hash(bytes.toString());
  store.indexAsset("recovery", {
    id, kind: "image", label, path, hash: contentHash, category,
    ...(observedAppearance ? { lineage: {
      canonicalBlockId: `block-${key}`, canonicalKey: key, parentAssetIds: [], parentHashes: {},
      derivation: "t2i", prompt: `canonical reference for ${label}`, promptVersion: "test-v1",
      qa: { status: "accepted", reasons: ["fixture acceptance"], checkedAt: now(), observedAppearance }, derivedAt: now(),
    } } : {}),
  }, actor, `asset-${id}`);
  return { id, path, hash: contentHash };
}

function makeBlock(store: ProductionStore, kind: "CHARACTER" | "SETTING" | "STYLE", key: string, label: string,
  text: string, asset?: { id: string; hash: string }) {
  const snapshot = store.recordLockedBlock("recovery", {
    kind, key, label, text,
    ...(asset ? { source: { method: "text", assetIds: [asset.id], assetHashes: { [asset.id]: asset.hash },
      authority: kind === "CHARACTER" ? "franchise" : "original-established", referenceRole: "required",
      ...(kind === "SETTING" ? { referenceView: "plate" } : kind === "CHARACTER" ? { referenceView: "turnaround" } : {}) } }
      : { source: { method: "text", assetIds: [], assetHashes: {} } }),
  }, actor, `block-${key}`);
  return Object.values(snapshot.lockedBlocks).find((block) => block.key === key)!;
}

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-recovery-"));
  const store = new ProductionStore(out, { mediaRoots: [out] });
  store.createProduction({ id: "recovery", title: "Recovery" }, actor, "p");
  store.createSeason("recovery", { id: "recovery-s01", number: 1, title: "S01" }, actor, "s");
  store.createEpisode("recovery", { id: "recovery-s01e01", seasonId: "recovery-s01", number: 1, title: "E01" }, actor, "e");
  const heroAsset = makeAsset(store, out, "asset-hero", "Hero", "characters", undefined, "HERO");
  const allyAsset = makeAsset(store, out, "asset-ally", "Ally", "characters", undefined, "ALLY");
  const hallAsset = makeAsset(store, out, "asset-hall", "Hallway", "environments",
    "a lavender school corridor with yellow doors, a bench and fluorescent lights", "HALL");
  const badAsset = makeAsset(store, out, "asset-bad-playground", "School Playground", "environments",
    "a salmon-pink wall with two doors, a bench, a blue kiosk, a sidewalk and lamp posts", "PLAYGROUND");
  const goodAsset = makeAsset(store, out, "asset-good-playground", "School Playground", "environments",
    "a snowy playground with a slide, a swing set, a climbing frame and open space near a red brick wall", "PLAYGROUND");
  const hero = makeBlock(store, "CHARACTER", "HERO", "Hero", "A young man with short dark hair and a blue jacket.", heroAsset);
  const ally = makeBlock(store, "CHARACTER", "ALLY", "Ally", "A young woman with long hair and a red coat.", allyAsset);
  const hall = makeBlock(store, "SETTING", "HALL", "School Hallway", "A lavender school corridor with yellow doors and a bench.", hallAsset);
  const playground = makeBlock(store, "SETTING", "PLAYGROUND", "School Playground",
    "A winter school playground with snow, a slide, a swing set and open space near the wall.", badAsset);
  makeBlock(store, "STYLE", "STYLE", "Style", "Flat South Park-style 2D cutout animation, thick black outlines, winter palette.");
  const manifestFor = (setting: any, settingAsset: any) => [
    { picture: 1, assetId: heroAsset.id, hash: heroAsset.hash, label: "Hero", kind: "character", key: "HERO", blockId: hero.id },
    { picture: 2, assetId: allyAsset.id, hash: allyAsset.hash, label: "Ally", kind: "character", key: "ALLY", blockId: ally.id },
    { picture: 3, assetId: settingAsset.id, hash: settingAsset.hash, label: setting.label, kind: "setting", key: setting.key, blockId: setting.id },
  ];
  const sceneIds = ["recovery-e01-sc001", "recovery-e01-sc002", "recovery-e01-sc003"];
  for (const [index, sceneId] of sceneIds.entries())
    store.createScene("recovery", { id: sceneId, episodeId: "recovery-s01e01", number: index + 1, title: `Clip ${index + 1}` }, actor, `scene-${index}`);
  const plan = {
    title: "Recovery", logline: "A recovery fixture.", style: "South Park-style flat cutout animation.",
    identities: [
      { key: "HERO", kind: "character", label: "Hero", description: "A young man with short dark hair and a blue jacket." },
      { key: "ALLY", kind: "character", label: "Ally", description: "A young woman with long hair and a red coat." },
      { key: "HALL", kind: "setting", label: "School Hallway", description: "A lavender school corridor with yellow doors and a bench." },
      { key: "PLAYGROUND", kind: "setting", label: "School Playground", description: "A winter school playground with snow, a slide, a swing set and open space near the wall." },
    ],
    clips: [
      { title: "Clip 1", seconds: 8, brief: "Hero and Ally talk in the School Hallway. Hero: \"We should go.\"", characters: ["HERO", "ALLY"], location: "HALL", props: [] },
      { title: "Clip 2", seconds: 8, brief: "Hero and Ally talk in the School Playground. Hero: \"We should go.\"", characters: ["HERO", "ALLY"], location: "PLAYGROUND", props: [] },
      { title: "Clip 3", seconds: 8, brief: "Hero and Ally plan their next move in the School Playground. Ally: \"Not yet.\"", characters: ["HERO", "ALLY"], location: "PLAYGROUND", props: [] },
    ],
  };
  const hallManifest = manifestFor(hall, hallAsset);
  const badManifest = manifestFor(playground, badAsset);
  const renderConfig = (prompt: string, manifest: any[]) => ({
    global_prompt: prompt, prompt_enhancer: false, conditioning: "ref2va", target_frames: 192,
    reference_asset_ids: manifest.map((row) => row.assetId), reference_manifest: manifest,
    segment_windows: JSON.stringify({ windows: [{ start: 0, end: 192, prompt, images: [0, 1, 2], audios: [] }] }),
    native_prompt_contract: { version: 1, promptHash: hash(prompt), manifest, validation: { ok: true, issues: [] }, mode: "ref2va" },
  });
  const runScenes = sceneIds.map((sceneId, index) => ({
    sceneId, title: `Clip ${index + 1}`, objective: plan.clips[index].brief, intendedEvents: [], dialogueRequirements: [],
    characterIds: ["HERO", "ALLY"], locationIds: [index === 0 ? "HALL" : "PLAYGROUND"], propIds: [],
    targetDurationSeconds: 8, intendedTransition: "cut", selectedApp: "h3-dwd-director", profile: "build" as const,
    referenceAssetIds: (index === 0 ? hallManifest : badManifest).map((row) => row.assetId),
    renderConfig: renderConfig(index === 0 ? goodPrompt.replaceAll("School Playground", "School Hallway").replaceAll("snowy playground with a slide, a swing set and open space near the wall", "lavender corridor with yellow doors and a bench") : badPrompt, index === 0 ? hallManifest : badManifest),
    observationIds: [], continuityReviewIds: [], jobIds: [], attempts: index === 0 ? 1 : 0, errors: [],
    status: index === 0 ? "approved" as const : "planned" as const,
    ...(index === 0 ? { validation: { ok: true, errors: [], at: now() } } : {}),
  }));
  const studioScenes = sceneIds.map((id, index) => ({
    id, number: index + 1, act: 1, title: `Clip ${index + 1}`, location: index === 0 ? "School Hallway" : "School Playground",
    environmentKey: index === 0 ? "HALL" : "PLAYGROUND", declaredOnly: true, characters: ["HERO", "ALLY"], propIds: [],
    synopsis: plan.clips[index].brief, action: plan.clips[index].brief, dialogue: [], shots: [], targetSeconds: 8,
    transition: index === 2 ? "end" : "cut", soundscape: "", music: "N/A", status: index === 0 ? "accepted" as const : "compiled" as const,
    prompts: [index === 0 ? renderConfig(goodPrompt, hallManifest).global_prompt : badPrompt],
    rawPrompt: index === 0 ? renderConfig(goodPrompt, hallManifest).global_prompt : badPrompt,
    rawPromptHash: hash(index === 0 ? renderConfig(goodPrompt, hallManifest).global_prompt : badPrompt),
    effectivePromptHash: hash(index === 0 ? renderConfig(goodPrompt, hallManifest).global_prompt : badPrompt),
    promptState: "validated" as const, promptRevision: 1,
    promptValidation: { version: 1, ok: true, rawPromptHash: hash(index === 0 ? goodPrompt : badPrompt),
      effectivePromptHash: hash(index === 0 ? goodPrompt : badPrompt), normalization: { changed: false, changes: [], diff: "" },
      manifest: index === 0 ? hallManifest : badManifest, issues: [], sections: [], checkedAt: now() },
    windowSeconds: [8], compiledAt: now(), compileKey: `key-${id}`, compileWindows: [{ key: `key-${id}`, prompt: index === 0 ? goodPrompt : badPrompt }],
    errors: [], attempts: index === 0 ? 1 : 0,
  }));
  const options = { creative: "native" as const, app: "h3-dwd-director", profile: "build" as const, productionConfirmed: false,
    textTasks: false, resolution: "" as const, language: "English", aspect: "16:9", style: "", tone: "", audience: "", pureT2V: false,
    seed: 0, maxRendersPerScene: 3, maxTotalRenders: 12, wallClockMinutes: 60, reviewCheckpoints: false, references: [] };
  store.createProductionRun("recovery", { id: "recovery-run", title: "Recovery", brief: "Recovery fixture", profile: "build",
    episodeId: "recovery-s01e01", scenePlan: runScenes as any, selectedApplications: ["h3-dwd-director"] }, actor, "run");
  store.updateProductionRun("recovery", "recovery-run", {
    status: "paused", stage: "awaiting_human", currentSceneIndex: 1, scenePlan: runScenes as any,
    errors: ["LIVE_SERVICE_500: REFERENCE_PREFLIGHT: window 1: the manifest carries <Picture 3> but the prompt never associates it with a subject"],
    studio: {
      version: 1, studioId: "recovery-run", productionId: "recovery", seasonId: "recovery-s01", episodeId: "recovery-s01e01",
      title: "Recovery", logline: "Recovery fixture", brief: "Recovery fixture", requestedDurationSeconds: 24, plannedDurationSeconds: 24,
      options, identity: { productionTitle: "Recovery", style: "South Park flat cutout", approval: "approved", franchise: "South Park",
        cast: [{ key: hero.key, name: hero.label, description: hero.text, recurring: true, source: "production-asset", blockId: hero.id },
          { key: ally.key, name: ally.label, description: ally.text, recurring: true, source: "production-asset", blockId: ally.id }],
        settings: [{ key: hall.key, name: hall.label, description: hall.text, blockId: hall.id },
          { key: playground.key, name: playground.label, description: playground.text, blockId: playground.id }] },
      creativePlan: plan as any, scenes: studioScenes as any, actCount: 1,
      scriptReview: { performed: true, issues: [], repairs: [], acts: [], totalSeconds: 24 },
      qa: { status: "incomplete", scenes: 3, accepted: 1, warnings: 0, failures: 0, unverified: 0, checksPerformed: [], checksNotPerformed: [] },
      limitations: [], unresolvedDefects: [], progress: { stage: "needs_attention", sceneIndex: 1, scenesTotal: 3, completedScenes: 1, percent: 33, updatedAt: now() },
      createdAt: now(), updatedAt: now(),
    },
  }, actor, "studio");
  return { out, store, plan, hero, ally, hall, playground, hallAsset, badAsset, goodAsset, manifest: badManifest, hallManifest };
}

function serviceFor(out: string, store: ProductionStore, promptText: string) {
  return new StudioService({
    store, apps, outDir: out, autoStart: false, allowLegacyText: false,
    runner: { async generateText() { return promptText; } } as unknown as Runner,
    localText: async () => { throw new Error("recovery must not call Halogen"); },
    liveAdapters: () => ({ async startRender() { throw new Error("recovery must not render video"); } }),
    log: () => undefined,
  });
}

test("recovery plan detects one wrong reference and deduplicates its six dependent prompts", () => {
  const { out, store } = fixture();
  try {
    const snapshot = store.snapshot("recovery");
    const run = snapshot.productionRuns["recovery-run"];
    const plan = nativeRecoveryPlan({ snapshot, run, apps });
    assert.equal(plan.summary.repairs, 1);
    const playgroundId = store.snapshot("recovery").lockedBlocks
      ? Object.values(store.snapshot("recovery").lockedBlocks).find((block) => block.key === "PLAYGROUND")!.id
      : "lb-setting-playground";
    assert.equal(plan.referenceRepairs[0].blockId, playgroundId);
    assert.equal(plan.referenceRepairs[0].candidateAssetId, "asset-good-playground");
    assert.deepEqual(plan.referenceRepairs[0].dependentSceneIds.sort(), ["recovery-e01-sc002", "recovery-e01-sc003"]);
    assert.deepEqual(plan.preserveSceneIds, ["recovery-e01-sc001"]);
    assert.deepEqual(plan.recompileSceneIds.sort(), ["recovery-e01-sc002", "recovery-e01-sc003"]);
    assert.equal(plan.actions[0].type, "replace_reference");
    assert.equal(plan.actions.filter((action) => action.type === "replace_reference").length, 1, "one reference action, never one per dependent clip");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("adoption activates atomically, supersedes the old bytes and invalidates only dependent unaccepted prompts", async () => {
  const { out, store, playground, badAsset, goodAsset } = fixture();
  try {
    const before = store.snapshot("recovery");
    const creativeBefore = JSON.stringify(before.productionRuns["recovery-run"].studio!.creativePlan);
    const beforeBlockText = before.lockedBlocks[playground.id].text;
    let qaCalls = 0;
    const result = await commitReferenceReplacement({
      store, productionId: "recovery", runId: "recovery-run", blockId: playground.id, newAssetId: goodAsset.id,
      reason: "Replace the incorrect pink-wall plate with the compatible snowy playground model", actor, commandKey: "recovery:ref:playground",
      canonicalText: "A winter school playground with snow, a slide, a swing set, a climbing frame and open space near the wall.",
      canonicalTextReason: "Persisted creative-plan identity description replaced the stale legacy setting text",
      qa: async () => { qaCalls += 1; return { accept: true, reasons: ["snowy playground with a slide and swing set"] }; },
    });
    assert.equal(qaCalls, 1);
    assert.deepEqual(result.previousAssetIds, [badAsset.id]);
    assert.equal(result.activeAssetId, goodAsset.id);
    assert.deepEqual(result.invalidatedSceneIds.sort(), ["recovery-e01-sc002", "recovery-e01-sc003"]);
    assert.deepEqual(result.preservedSceneIds, [], "clip 1 does not depend on the playground reference");
    const after = store.snapshot("recovery");
    const block = after.lockedBlocks[playground.id];
    assert.deepEqual(block.source.assetIds, [goodAsset.id]);
    assert.deepEqual(block.source.supersededAssetIds, [badAsset.id]);
    assert.equal(block.source.referenceHistory?.at(-1)?.assetId, goodAsset.id);
    assert.equal(block.source.referenceVersion, 1, "the reference version advances independently of identity text version");
    assert.match(block.text, /winter school playground with snow, a slide, a swing set/);
    assert.equal(block.source.designIntent, "A winter school playground with snow, a slide, a swing set, a climbing frame and open space near the wall.");
    assert.equal(block.source.identityTextHistory?.length, 1, "the stale legacy setting text is preserved for audit");
    assert.equal(block.source.identityTextHistory![0].text, beforeBlockText);
    assert.equal(after.assets[badAsset.id].referenceStatus, "superseded");
    assert.equal(after.assets[badAsset.id].supersededBy, goodAsset.id);
    assert.ok(after.assets[badAsset.id].tags.includes("superseded-reference"));
    assert.equal(after.assets[goodAsset.id].referenceStatus, "active");
    assert.equal(after.assets[goodAsset.id].replacesAssetId, badAsset.id);
    assert.equal(after.assets[goodAsset.id].referenceQa?.status, "accepted");
    assert.equal(after.assets[goodAsset.id].referenceQa?.source, "adoption");
    const studio = after.productionRuns["recovery-run"].studio!;
    assert.equal(studio.scenes[0].status, "accepted", "accepted clip untouched");
    assert.equal(studio.scenes[0].prompts?.[0], before.productionRuns["recovery-run"].studio!.scenes[0].prompts![0]);
    assert.equal(studio.scenes[1].promptState, "stale");
    assert.equal(studio.scenes[2].promptState, "stale");
    assert.equal(studio.scenes[1].promptHistory?.[0].effectivePrompt, before.productionRuns["recovery-run"].studio!.scenes[1].prompts![0]);
    assert.equal(studio.scenes[1].promptInvalidation?.replacementAssetId, goodAsset.id);
    const runScenes = after.productionRuns["recovery-run"].scenePlan;
    assert.equal(runScenes[1].renderConfig.global_prompt, undefined, "stale effective prompt cannot execute");
    assert.equal(runScenes[1].renderConfig.native_prompt_contract, undefined);
    assert.equal(runScenes[0].status, "approved");
    assert.equal(JSON.stringify(studio.creativePlan), creativeBefore, "Halogen plan was never replanned");
    assert.equal(after.productionRuns["recovery-run"].jobs.length, 0, "no reservation or job was created");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a rejected replacement preserves the previous block and asset bytes/state", async () => {
  const { out, store, playground, badAsset, goodAsset } = fixture();
  try {
    const before = store.snapshot("recovery");
    await assert.rejects(() => commitReferenceReplacement({
      store, productionId: "recovery", runId: "recovery-run", blockId: playground.id, newAssetId: goodAsset.id,
      reason: "bad replacement", actor, commandKey: "recovery:ref:reject",
      qa: async () => ({ accept: false, reasons: ["not the intended playground"] }),
    }), /REFERENCE_QA_REJECTED/);
    const after = store.snapshot("recovery");
    assert.deepEqual(after.lockedBlocks[playground.id].source.assetIds, [badAsset.id]);
    assert.equal(after.assets[badAsset.id].referenceStatus, undefined);
    assert.equal(after.assets[goodAsset.id].referenceStatus, undefined);
    assert.equal(JSON.stringify(after.productionRuns["recovery-run"].studio!.scenes), JSON.stringify(before.productionRuns["recovery-run"].studio!.scenes));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("targeted native recompilation uses the new reference hash, validates immediately and never renders video", async () => {
  const { out, store, playground, goodAsset } = fixture();
  try {
    await commitReferenceReplacement({
      store, productionId: "recovery", runId: "recovery-run", blockId: playground.id, newAssetId: goodAsset.id,
      reason: "correct playground", actor, commandKey: "recovery:ref:good",
      qa: async () => ({ accept: true, reasons: ["snowy playground"] }),
    });
    const service = serviceFor(out, store, goodPrompt);
    const result = await service.recompileNativeScenes("recovery-run", "recovery", {
      sceneIds: ["recovery-e01-sc002", "recovery-e01-sc003"], dryRun: false, maxAttempts: 1, resume: false,
      commandKey: "recovery:prompts:1",
    });
    assert.equal((result as any).ok, true, JSON.stringify(((result as any).readiness?.issues ?? []).map((issue: any) => issue.message)));
    assert.deepEqual((result as any).recompiledSceneIds.sort(), ["recovery-e01-sc002", "recovery-e01-sc003"]);
    const after = store.snapshot("recovery");
    const run = after.productionRuns["recovery-run"];
    const studio = run.studio!;
    assert.equal(run.status, "paused", "recovery does not auto-resume");
    assert.equal(run.errors.length, 0, "resolved preflight errors are no longer current blockers");
    assert.ok(studio.resolvedErrors?.some((message) => /REFERENCE_PREFLIGHT/.test(message)), "the historical error remains inspectable");
    assert.equal(studio.scenes[0].status, "accepted");
    for (const index of [1, 2]) {
      const scene = studio.scenes[index];
      assert.equal(scene.promptState, "validated");
      assert.equal(scene.promptHistory?.length, 1, "the previous raw prompt revision is preserved");
      assert.equal(scene.promptHistory?.[0].effectivePrompt, badPrompt);
      assert.equal(scene.promptValidation?.ok, true);
      assert.match(scene.prompts![0], /<Subject 3> is the School Playground environment in <Picture 3>/);
      const manifest = run.scenePlan[index].renderConfig.reference_manifest as any[];
      assert.equal(manifest[2].assetId, goodAsset.id);
      assert.equal(manifest[2].hash, goodAsset.hash);
      assert.equal(run.scenePlan[index].status, "planned");
      assert.equal((run.scenePlan[index].renderConfig.native_prompt_contract as any).validation.ok, true);
      assert.ok(run.scenePlan[index].renderConfig.global_prompt);
    }
    assert.equal(JSON.stringify(studio.creativePlan), JSON.stringify(store.snapshot("recovery").productionRuns["recovery-run"].studio!.creativePlan));
    const readiness = auditNativeProductionReadiness({ snapshot: after, run, apps });
    assert.equal(readiness.ok, true, JSON.stringify(readiness.issues.map((issue) => issue.message)));
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a bounded recompile failure preserves the previous prompt and pauses with an actionable error", async () => {
  const { out, store, playground, goodAsset } = fixture();
  try {
    await commitReferenceReplacement({
      store, productionId: "recovery", runId: "recovery-run", blockId: playground.id, newAssetId: goodAsset.id,
      reason: "correct playground", actor, commandKey: "recovery:ref:good",
      qa: async () => ({ accept: true, reasons: ["snowy playground"] }),
    });
    const service = serviceFor(out, store, missingPrompt);
    const result = await service.recompileNativeScenes("recovery-run", "recovery", {
      sceneIds: ["recovery-e01-sc002"], dryRun: false, maxAttempts: 1, resume: false, commandKey: "recovery:prompts:fail",
    });
    assert.equal((result as any).ok, false);
    assert.match(String((result as any).error), /PICTURE_NOT_ASSOCIATED/);
    const after = store.snapshot("recovery");
    const scene = after.productionRuns["recovery-run"].studio!.scenes[1];
    assert.equal(scene.promptState, "failed");
    assert.equal(after.productionRuns["recovery-run"].status, "paused");
    assert.match(after.productionRuns["recovery-run"].errors.join(" "), /NATIVE_RECOMPILE_FAILED/);
    assert.equal(after.productionRuns["recovery-run"].scenePlan[1].attempts, 0, "no GPU attempt was consumed");
    assert.ok((scene.promptHistory?.length ?? 0) >= 1, "previous prompt history is preserved");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a repeated recovery command is idempotent and does not duplicate reference or prompt work", async () => {
  const { out, store, playground, goodAsset } = fixture();
  try {
    await commitReferenceReplacement({
      store, productionId: "recovery", runId: "recovery-run", blockId: playground.id, newAssetId: goodAsset.id,
      reason: "correct playground", actor, commandKey: "recovery:ref:once",
      qa: async () => ({ accept: true, reasons: ["snowy playground"] }),
    });
    const service = serviceFor(out, store, goodPrompt);
    const first = await service.recompileNativeScenes("recovery-run", "recovery", {
      sceneIds: ["recovery-e01-sc002", "recovery-e01-sc003"], dryRun: false, maxAttempts: 1, resume: false, commandKey: "recovery:prompts:once",
    });
    const second = await service.recompileNativeScenes("recovery-run", "recovery", {
      sceneIds: ["recovery-e01-sc002", "recovery-e01-sc003"], dryRun: false, maxAttempts: 1, resume: false, commandKey: "recovery:prompts:once",
    });
    assert.equal((first as any).ok, true);
    assert.equal((second as any).deduplicated, true);
    assert.equal((second as any).attempts, 0);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
