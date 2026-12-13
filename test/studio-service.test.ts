import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { studioOptions, StudioService } from "../server/studio.ts";
import { loadRegistry } from "../server/registry.ts";
import type { RunAdapters, RunContext } from "../server/production-run.ts";
import type { Runner } from "../server/runner.ts";

const actor = { kind: "agent" as const, id: "test" };
const library = {
  characters: [
    { id: "sheldon-cooper", name: "Sheldon Cooper", actor: "Jim Parsons", franchise: "The Big Bang Theory", status: "good" },
    { id: "leonard-hofstadter", name: "Leonard Hofstadter", actor: "Johnny Galecki", franchise: "The Big Bang Theory", status: "good" },
  ],
};

const screenplay = () => JSON.stringify({
  title: "The Container Clause",
  logline: "Sheldon discovers the one container that was not labelled.",
  actTitle: "The Clause",
  scenes: [1, 2].map((n) => ({
    title: n === 1 ? "The Empty Fridge" : "The Signed Clause",
    location: "Sheldon and Leonard's apartment",
    characters: ["SHELDON_COOPER", "LEONARD_HOFSTADTER"],
    synopsis: n === 1 ? "Sheldon finds his dinner gone." : "Leonard signs a new clause without reading it.",
    action: n === 1 ? "Sheldon opens the fridge and finds his labelled container empty while Leonard freezes with a fork." : "Sheldon types a new clause while Leonard signs the agreement with a smirk.",
    seconds: 15, soundscape: "Fridge hum and a fork on a plate.", music: "N/A",
    beats: [
      { description: "Sheldon opens the fridge; the shelf is empty.", camera: "wide, slow push in" },
      { description: "Leonard freezes with a fork halfway to his mouth.", camera: "reaction close-up", speaker: "LEONARD_HOFSTADTER", line: "It was in the communal zone." },
      { description: "Sheldon holds up the empty container.", camera: "insert", speaker: "SHELDON_COOPER", line: "There is no communal zone!" },
    ],
  })),
});

function fakeRunner(calls: { writer: number; enhancer: number }, state?: { designQaBlock?: boolean }) {
  return {
    async generateText(_app: { id: string }, values?: { mode?: string }) {
      if (values?.mode === "design_qa") {
        calls.writer += 1;
        return state?.designQaBlock
          ? JSON.stringify({ verdict: "block", findings: [{ id: "fake-missing", severity: "blocking", category: "entity",
              requirement: "Sheldon Cooper wears a red hat", evidence: "Sheldon Cooper wears a red hat", field: "entities[SHELDON_COOPER].description",
              finding: "The design omits the red hat.", repair: "Add the red hat." }] })
          : JSON.stringify({ verdict: "pass", findings: [] });
      }
      if (values?.mode === "design") { calls.writer += 1; return JSON.stringify({
        style: "Live-action sitcom photographed on a warm practical set with soft studio lighting and crisp domestic detail.",
        entities: [
          { key: "SHELDON_COOPER", label: "Sheldon Cooper", kind: "human", description: "Tall slim man with short dark hair, a pressed shirt and a precise posture." },
          { key: "LEONARD_HOFSTADTER", label: "Leonard Hofstadter", kind: "human", description: "Shorter man with glasses, short hair and a casual sweater." },
        ],
        settings: [{ key: "SHELDON_AND_LEONARDS_APARTMENT", label: "Sheldon and Leonard's apartment", description: "A warm apartment living room with a couch, desk, kitchen and a hallway door.", zones: ["Living Room", "Kitchen"], fixtures: ["Couch", "Desk"] }],
        props: [], constraints: [], dialogueFree: false,
      }); }
      if (values?.mode === "outline" || values?.mode === "outline_silent") { calls.writer += 1; return screenplay(); }
      if (values?.mode === "revise") {
        calls.writer += 1;
        // Echo the scene the Studio asked to revise: a real revision preserves the scene's
        // identity and only changes the requested beats.
        const scene = JSON.parse(/SCENE JSON:\n([\s\S]+)$/.exec(String((values as any).prompt ?? ""))?.[1] ?? "{}");
        return JSON.stringify({ title: scene.title ?? "Scene", scenes: [{ ...scene }] });
      }
      calls.enhancer += 1;
      return "integrated_multimodal_description: [Shot 1] Live-action sitcom, a wide shot of the apartment. Sheldon (S1) says: <d>[English] There is no communal zone!</d> [Shot 2] At 00:04.000, the camera cuts to a close-up of Leonard (S2) who says: <d>[English] It was in the communal zone.</d> overall_soundscape: Fridge hum. non_diegetic_music: N/A";
    },
  } as unknown as Runner;
}

function report(sceneId: string, candidateId: string, hash: string, productionId: string) {
  return {
    schemaVersion: 1, reportVersion: 1, productionId, episodeId: "ignored", sceneId, candidateId,
    sourceOutputHash: hash, bindingIds: [], timebase: "final-output",
    technical: { sourcePath: "", sourceHash: hash, sourceVerified: true, fps: 24, frameCount: 360, duration: 15, audioStreams: [], sceneStartFrame: 0, sceneEndFrame: 360, sceneStartSeconds: 0, sceneEndSeconds: 15 },
    shots: [], evidence: [],
    visual: { characters: [{ description: "Sheldon Cooper, tall, short dark hair", identityMatch: "matches", evidenceIds: [] }],
      props: [], actions: [], expressions: [], composition: [], stylisticEffects: [{ description: "live-action sitcom lighting", evidenceIds: [] }],
      artifacts: [], uncertainties: [], claims: [], openingState: { description: "apartment", evidenceIds: [] }, closingState: { description: "apartment", evidenceIds: [] } },
    dialogue: { provider: "whisper-turbo", text: "There is no communal zone!", utterances: [], limitations: [], evidenceIds: [] },
    comparison: { findings: [], proposedChanges: [], limitations: [], comparedAt: "", comparisonPromptVersion: "t" },
    dialogueAlignment: { matches: [], unmatchedTranscript: [], unmatchedIntended: [], limitations: [], evidenceIds: [] },
    observedEvents: [], confidence: "probable", uncertainties: [], limitations: [], stages: [],
  } as any;
}

const qaHistory = (runId: string) => ({
  id: runId,
  values: { segment_windows: JSON.stringify({ windows: [{ start: 0, end: 360, prompt: "[Shot 1] Sheldon says: <d>[English] There is no communal zone!</d>" }] }) },
  render: { lockedBlocks: { segments: [{ identities: { characters: ["SHELDON_COOPER"], speakers: [], props: [] } }], style: { medium: { STUDIO_STYLE: ["live-action sitcom"] } } } },
});

function fakeAdapters(store: ProductionStore, state: { productionId: string; renders: number; outDir: string; findings?: any[] }): (decide: (context: RunContext) => Promise<{ action: "accept" | "regenerate" | "stop" }>) => RunAdapters {
  return (decide) => ({
    decide,
    async startRender(context) {
      state.renders += 1;
      const id = `history-${context.scene.sceneId}-${state.renders}`;
      return { jobId: id, async wait() {
        const candidateId = `candidate-${context.scene.sceneId}-${state.renders}`;
        store.registerCandidate(state.productionId, {
          id: candidateId, label: context.scene.title, source: "history", sourceRunId: id,
          outputs: (() => {
            const file = join(state.outDir, "history", "fixtures", `candidate-${state.renders}.mp4`);
            copyFileSync(join(state.outDir, "history", "fixtures", "source.mp4"), file);
            return [{ type: "video" as const, file: "export.mp4", name: "export.mp4", path: file }];
          })(),
          bindings: [{ id: `${candidateId}-b1`, sceneId: context.scene.sceneId, segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 360 }],
        }, actor, candidateId);
        return { candidateId };
      } };
    },
    async reconcileRender(_jobId, context) { return { candidateId: `candidate-${context.scene.sceneId}` }; },
    async startObservation(context) {
      const id = `observation-${context.scene.sceneId}-${state.renders}`;
      return { jobId: id, async wait() {
        const data = report(context.scene.sceneId, context.scene.candidateId!, "hash", state.productionId);
        const findings = state.findings?.splice(0);
        if (findings?.length) data.comparison.findings = findings;
        store.recordObservation(state.productionId, { id, sceneId: context.scene.sceneId, candidateId: context.scene.candidateId, text: "observed", report: data }, actor, id);
        return { observationId: id, report: data };
      } };
    },
    async validate() { return { ok: true }; },
  });
}

function serviceFor(out: string, store: ProductionStore, state: { productionId: string; renders: number; outDir: string; findings?: any[]; designQaBlock?: boolean }, onAssembly?: () => void) {
  const calls = { writer: 0, enhancer: 0 };
  const service = new StudioService({
    store, runner: fakeRunner(calls, state), apps: new Map(loadRegistry(process.cwd()).apps.map((app) => [app.id, app])),
    outDir: out, library, autoStart: false, historyEntry: qaHistory, allowLegacyText: true,
    liveAdapters: fakeAdapters(store, state),
    concatMany: async (paths) => {
      assert.equal(paths.length, 2);
      onAssembly?.();
      return { id: "assembled", outputs: [{ file: "export.mp4", path: join(out, "assembled.mp4"), type: "video", metadata: { duration: 30, width: 1280, height: 720 } }] };
    },
    log: () => undefined,
  });
  return { service, calls };
}

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-studio-service-"));
  mkdirSync(join(out, "known-characters"), { recursive: true });
  writeFileSync(join(out, "known-characters", "index.json"), JSON.stringify(library));
  // A real 24 fps video with native audio so candidate registration probes real media.
  mkdirSync(join(out, "history", "fixtures"), { recursive: true });
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x36:r=24:d=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    join(out, "history", "fixtures", "source.mp4")]);
  const store = new ProductionStore(out);
  return { out, store };
}

/** The studio pauses for real references before Ref2VA. Give every canonical block a real
 *  asset so these pipeline tests exercise compile → render without a GPU reference pass. */
function seedReferences(store: ProductionStore, productionId: string, out: string) {
  const snapshot = store.snapshot(productionId);
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const dir = join(out, "productions", productionId, "generated-assets");
  mkdirSync(dir, { recursive: true });
  const seedGeneration = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const seed = (block: any) => {
    if (block.kind === "STYLE" || (block.source?.assetIds?.length ?? 0)) return;
    const assetId = `testref-${block.id}`;
    const path = join(dir, `${assetId}.png`);
    writeFileSync(path, bytes);
    store.indexAsset(productionId, { id: assetId, kind: "image", label: block.label, category: "references", path }, actor, `testref:${assetId}:${seedGeneration}`);
    store.recordLockedBlock(productionId, {
      id: block.id, kind: block.kind, key: block.key, label: block.label, aliases: block.aliases, text: block.text,
      ...(block.entityKind ? { entityKind: block.entityKind } : {}), ...(block.zones ? { zones: block.zones } : {}),
      source: { method: "asset-analysis", assetIds: [assetId], assetHashes: { [assetId]: "test" } },
    }, actor, `testref:block:${block.id}:${seedGeneration}`);
  };
  for (const block of Object.values(snapshot.lockedBlocks ?? {})) seed(block);
  // The environment SETTING is created when the screenplay is written, after this helper runs.
  // Pre-register the screenplay's place with a real plate so the per-scene plate preflight passes.
  const location = "Sheldon and Leonard's apartment";
  if (!Object.values(store.snapshot(productionId).lockedBlocks ?? {}).some((block) => block.kind === "SETTING")) {
    const created = store.recordLockedBlock(productionId, {
      kind: "SETTING", key: "SHELDON_AND_LEONARDS_APARTMENT", label: location,
      text: "Sheldon and Leonard's apartment. A living room with a couch, desk and kitchen.",
      source: { method: "text" },
    }, actor, "testref:setting").lockedBlocks;
    seed(Object.values(created).find((block) => block.kind === "SETTING" && block.key === "SHELDON_AND_LEONARDS_APARTMENT"));
  }
}


test("one commission writes, compiles, renders, QA-checks, assembles and delivers an episode", async () => {
  const { out, store } = fixture();
  try {
    const state = { productionId: "", renders: 0, outDir: out };
    let readDuringAssembly: ReturnType<StudioService["status"]> | undefined;
    const { service, calls } = serviceFor(out, store, state, () => {
      readDuringAssembly = service.status(receipt.studioId);
    });
    const receipt = service.commission({ brief: "Create a hilarious 30-second episode of The Big Bang Theory.", durationSeconds: 30 });
    state.productionId = receipt.productionId;
    seedReferences(store, receipt.productionId, out);
    assert.equal(receipt.status, "queued");
    assert.equal(receipt.stage, "write");
    assert.equal(receipt.requestedDurationSeconds, 30);
    assert.equal(receipt.progress!.scenesTotal, 2);

    await service.drive(receipt.productionId, receipt.runId);
    // The design pass rewrites/creates canonical blocks after commission; seed the accepted
    // plates for those final blocks, then resume the paused reference preflight.
    seedReferences(store, receipt.productionId, out);
    await service.control(receipt.studioId, receipt.productionId, "resume");
    await service.drive(receipt.productionId, receipt.runId);

    const snapshot = store.snapshot(receipt.productionId);
    const run = snapshot.productionRuns[receipt.runId];
    assert.equal(run.status, "completed", JSON.stringify(run.errors));
    assert.equal(run.scenePlan.length, 2);
    assert.ok(run.scenePlan.every((scene) => scene.status === "approved"));
    assert.ok(run.scenePlan.every((scene) => typeof scene.renderConfig.segment_windows === "string"));
    assert.ok(calls.writer >= 2, "canonical design + outline; bounded duration repair may add scene revisions");
    assert.ok(calls.enhancer >= 4, "a short compiled scene may add bounded duration-repair calls");
    assert.equal(state.renders, 2);
    assert.equal(snapshot.revision, 0, "an autonomous draft never changes canonical memory");
    assert.equal(run.autonomy, "draft");

    assert.equal(readDuringAssembly?.status, "running");
    assert.equal(readDuringAssembly?.stage, "assemble");
    assert.equal(readDuringAssembly?.delivery, undefined);
    const delivery = service.delivery(receipt.studioId);
    assert.equal(delivery.video.file, "export.mp4");
    assert.equal(delivery.requestedDurationSeconds, 30);
    assert.equal(delivery.actualDurationSeconds, 30);
    assert.equal(delivery.profile, "build");
    assert.equal(delivery.megapixels, 0.86);
    assert.equal(delivery.schedule, "2+1");
    assert.equal(delivery.steps, 2);
    assert.equal(delivery.upscale_steps, 1);
    assert.equal(delivery.qa.status, "pass");
    assert.equal(delivery.qa.checksNotPerformed.length, 0);
    assert.equal(delivery.scenes, 2);

    const status = service.status(receipt.studioId);
    assert.equal(status.status, "completed");
    assert.equal(status.scenes.length, 2);
    assert.equal(status.scenes[0].qa, "pass");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the QA gate regenerates one scene with a confirmed defect and keeps the earlier scene", async () => {
  const { out, store } = fixture();
  try {
    const state = { productionId: "", renders: 0, outDir: out, findings: [
      { category: "character", classification: "confirmed", expected: "Sheldon Cooper", observed: "a man named Penny", evidenceIds: ["frame"] },
    ] as any[] };
    const { service } = serviceFor(out, store, state);
    const receipt = service.commission({ brief: "Create a hilarious 30-second episode of The Big Bang Theory.", durationSeconds: 30 });
    state.productionId = receipt.productionId;
    seedReferences(store, receipt.productionId, out);
    await service.control(receipt.studioId, receipt.productionId, "resume");
    await service.drive(receipt.productionId, receipt.runId);
    // The design pass rewrites/creates canonical blocks after commission; seed the accepted
    // plates for those final blocks, then resume the paused reference preflight.
    seedReferences(store, receipt.productionId, out);
    await service.control(receipt.studioId, receipt.productionId, "resume");
    await service.drive(receipt.productionId, receipt.runId);
    const run = store.snapshot(receipt.productionId).productionRuns[receipt.runId];
    assert.equal(run.status, "completed", JSON.stringify(run.errors));
    assert.equal(state.renders, 3, "one targeted re-render, never a whole-episode restart");
    assert.equal(run.decisions.filter((decision) => decision.actor === "studio").length, 2);
    assert.equal(run.studio!.qa.failures, 0, "the repaired scene passed");
    assert.equal(store.snapshot(receipt.productionId).revision, 0);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a stopped QA defect leaves a resumable run and never delivers bad media", async () => {
  const { out, store } = fixture();
  try {
    const state = { productionId: "", renders: 0, outDir: out, findings: [
      { category: "character", classification: "confirmed", expected: "Sheldon Cooper", observed: "a man named Penny", evidenceIds: ["frame"] },
      { category: "character", classification: "confirmed", expected: "Sheldon Cooper", observed: "a man named Penny", evidenceIds: ["frame"] },
      { category: "character", classification: "confirmed", expected: "Sheldon Cooper", observed: "a man named Penny", evidenceIds: ["frame"] },
      { category: "character", classification: "confirmed", expected: "Sheldon Cooper", observed: "a man named Penny", evidenceIds: ["frame"] },
    ] as any[] };
    const { service } = serviceFor(out, store, state);
    // Every attempt is defective: the third accepted budget is exhausted.
    (service as any).deps.concatMany = async () => { throw new Error("must not assemble a failed draft"); };
    const receipt = service.commission({ brief: "Create a hilarious 30-second episode of The Big Bang Theory.", durationSeconds: 30, options: { maxRendersPerScene: 1 } });
    state.productionId = receipt.productionId;
    seedReferences(store, receipt.productionId, out);
    await service.control(receipt.studioId, receipt.productionId, "resume");
    await service.drive(receipt.productionId, receipt.runId);
    // The design pass rewrites/creates canonical blocks after commission; seed the accepted
    // plates for those final blocks, then resume the paused reference preflight.
    seedReferences(store, receipt.productionId, out);
    await service.control(receipt.studioId, receipt.productionId, "resume");
    await service.drive(receipt.productionId, receipt.runId);
    const run = store.snapshot(receipt.productionId).productionRuns[receipt.runId];
    assert.equal(run.status, "paused");
    assert.equal(run.stage, "awaiting_human");
    assert.equal(run.studio!.delivery, undefined);
    assert.ok(run.errors.some((error) => /Rejected|budget/i.test(error)));
    assert.equal(store.snapshot(receipt.productionId).revision, 0);
  } finally { rmSync(out, { recursive: true, force: true }); }
});


test("Ref2VA is the studio default; pure T2V only on explicit request", () => {
  assert.equal(studioOptions({}).pureT2V, false);
  assert.equal(studioOptions({ pureT2V: undefined }).pureT2V, false);
  assert.equal(studioOptions({ pureT2V: true }).pureT2V, true);
});

test("a harness cannot switch to pure T2V to escape a missing reference", async () => {
  const { out, store } = fixture();
  try {
    const { service } = serviceFor(out, store, { productionId: "", renders: 0, outDir: out });
    const receipt = service.commission({
      brief: "Create a hilarious 30-second episode of The Big Bang Theory.",
      durationSeconds: 30, options: { pureT2V: true },
    });
    const run = store.snapshot(receipt.productionId).productionRuns[receipt.runId];
    assert.equal(run.studio!.options.pureT2V, false, "T2V without an explicit request must be refused");
    assert.ok(run.studio!.limitations.some((row) => /Pure T2V was requested/.test(row)));
    // An explicit text-to-video brief is still honoured.
    const asked = service.commission({
      brief: "Create a 30-second pure text-to-video episode of The Big Bang Theory.",
      durationSeconds: 30, options: { pureT2V: true },
    });
    assert.equal(store.snapshot(asked.productionId).productionRuns[asked.runId].studio!.options.pureT2V, true);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a blocked design is persisted with proposed, history, findings and final evidence", async () => {
  const { out, store } = fixture();
  try {
    const state = { productionId: "", renders: 0, outDir: out, designQaBlock: true };
    const { service } = serviceFor(out, store, state);
    const receipt = service.commission({ brief: "Create an original 30-second episode with Sheldon Cooper in one apartment; Sheldon Cooper wears a red hat.", durationSeconds: 30 });
    state.productionId = receipt.productionId;
    await service.drive(receipt.productionId, receipt.runId);
    const snapshot = store.snapshot(receipt.productionId);
    const run = snapshot.productionRuns[receipt.runId];
    assert.equal(run.status, "paused");
    assert.equal(run.studio!.design, undefined, "a rejected design is never applied as canonical");
    const qa = run.studio!.designQa!;
    assert.equal(qa.status, "blocked");
    assert.equal(qa.reviewer, "deterministic+llm");
    assert.equal(qa.verification, "unverified");
    assert.equal(qa.history.length, 3, "initial review plus two bounded repairs");
    assert.ok(qa.proposed && qa.finalDesign);
    assert.ok(qa.history.every((step) => step.design && step.findings.length));
    assert.ok(!Object.values(snapshot.lockedBlocks).some((block) => ["SETTING", "STYLE", "PROP"].includes(block.kind)), "no canonical design blocks from a rejected design");
    assert.equal(state.renders, 0, "no GPU render starts");

  } finally { rmSync(out, { recursive: true, force: true }); }
});
