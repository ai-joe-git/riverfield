import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProductionStore } from "../server/production-store.ts";
import { StudioService } from "../server/studio.ts";
import { loadRegistry } from "../server/registry.ts";
import type { Runner } from "../server/runner.ts";
import type { StudioCompletion, StudioIntelligenceReceipt, StudioIntelligenceTask } from "../server/studio-intelligence.ts";
import { createHash } from "node:crypto";
import { NATIVE_PROMPT_GENERATOR, nativeH3FrameCount } from "../server/studio-native.ts";

const actor = { kind: "agent" as const, id: "test" };
const apps = new Map(loadRegistry(process.cwd()).apps.map((app) => [app.id, app]));

const prompt = [
  "subject_definitions: <Subject 1> is Cartoon Man in <Picture 1>, the canonical paper-cutout character, and <Subject 2> is the Room in <Picture 2>, an empty cream-walled room.",
  "summary: [reference generation] Cartoon Man stands in the Room and argues with a talking sign.",
  "retention_analysis: <Subject 1> (appears in [Shot 1]): fully_preserved - the canonical face and clothing from <Picture 1> are retained. <Subject 2> (appears in [Shot 1]): fully_preserved - the empty room from <Picture 2> is retained.",
  "detailed_description: The target video is a 12-second 2D paper-cutout multishot scene. [Shot 1] A medium shot places <Subject 1> in <Subject 2>, his shoulders squared to a small sign. <Subject 1> (S1) says: <d>[English] You are not a person.</d> [Shot 2] At 00:05.000, the camera cuts to a close-up of the sign; <Subject 1> leans in, suspicious. <Subject 1> (S1) asks: <d>[English] Who taught you to talk?</d>",
  "overall_soundscape: Quiet room tone, a dry paper rustle, and the small click of the sign.",
  "non_diegetic_music: N/A",
].join("\n");

function receipt(task: StudioIntelligenceTask): StudioIntelligenceReceipt {
  return { task, backend: "halogen-test", model: "qwen4-test", at: new Date().toISOString(), ms: 1, promptTokens: 10, completionTokens: 5, answerTokens: 5 };
}

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-native-"));
  const media = join(out, "media");
  mkdirSync(media, { recursive: true });
  const character = join(media, "cartoon-man.png");
  const room = join(media, "room.png");
  writeFileSync(character, Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(room, Buffer.from("89504e470d0a1a0a", "hex"));
  const store = new ProductionStore(out);
  store.createProduction({ id: "native-test", title: "Native Test" }, actor, "p");
  store.createSeason("native-test", { id: "native-test-s01", number: 1, title: "S01" }, actor, "s");
  store.createEpisode("native-test", { id: "native-test-s01e01", seasonId: "native-test-s01", number: 1, title: "E01" }, actor, "e");
  store.indexAsset("native-test", { id: "asset-cartoon", kind: "image", label: "Cartoon Man sheet", path: character, category: "characters" }, actor, "a1");
  store.indexAsset("native-test", { id: "asset-room", kind: "image", label: "Room plate", path: room, category: "settings" }, actor, "a2");
  store.recordLockedBlock("native-test", { kind: "CHARACTER", key: "CARTOON_MAN", label: "Cartoon Man",
    text: "CARTOON MAN — A paper-cutout man with a blue hat and a red shirt.", source: { method: "asset-analysis", assetIds: ["asset-cartoon"] } }, actor, "b1");
  store.recordLockedBlock("native-test", { kind: "SETTING", key: "ROOM", label: "Room",
    text: "A cream-walled room with a small sign and a tiled floor.", source: { method: "asset-analysis", assetIds: ["asset-room"] } }, actor, "b2");
  store.recordLockedBlock("native-test", { kind: "STYLE", key: "NATIVE_STYLE", label: "Native style",
    text: "2D paper-cutout animation, flat matte backgrounds, thick black outlines.", isDefault: true }, actor, "b3");
  return { out, store };
}

const plan = JSON.stringify({
  title: "The Sign", logline: "A man argues with a talking sign.",
  clips: [{ title: "The Argument", seconds: 12,
    brief: "Cartoon Man stands in the Room and argues with a talking sign. He leans in, suspicious, and asks who taught it to talk.",
    characters: ["CARTOON_MAN"], location: "Room", props: [], continuity: "Same room and wardrobe." }],
});

test("the native path sends the actual ordered pictures to the prompt generator and passes its prompt through unchanged", async () => {
  const { out, store } = fixture();
  try {
    let captured: { app: string; values: Record<string, unknown> } | undefined;
    let plannerImages: string[] = [];
    const runner = {
      async generateText(app: { id: string }, values: Record<string, unknown>) {
        captured = { app: app.id, values };
        return prompt;
      },
    } as unknown as Runner;
    const service = new StudioService({
      store, runner, apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task, images }) => {
        if (task !== "creative_plan") throw new Error(`unexpected text task ${task}`);
        plannerImages = images ?? [];
        return { text: plan, receipt: receipt("creative_plan") };
      },
      log: () => undefined,
    });
    const commission = service.commission({ brief: "Cartoon Man argues with a talking sign in Room.",
      durationSeconds: 20, productionId: "native-test", title: "The Sign", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);

    assert.ok(captured, "the native prompt generator was called");
    assert.equal(captured!.app, "prompt-enhancer");
    assert.equal(captured!.values.prompt_mode, "ref2va");
    assert.equal(captured!.values.writer_backend, "comfyui");
    assert.equal(captured!.values.model, NATIVE_PROMPT_GENERATOR.model);
    assert.match(String(captured!.values.prompt), /^12-second multishot scene\./);
    assert.match(String(captured!.values.prompt), /argues with a talking sign/);
    const image1 = captured!.values.image1 as { bytes: Uint8Array; name: string };
    const image2 = captured!.values.image2 as { bytes: Uint8Array; name: string };
    assert.ok(image1?.bytes?.byteLength > 0, "Picture 1 is the actual character image");
    assert.ok(image2?.bytes?.byteLength > 0, "Picture 2 is the actual setting image");
    assert.match(image1.name, /cartoon-man\.png/);
    assert.match(image2.name, /room\.png/);
    assert.equal(plannerImages.length, 2, "the creative director also receives the actual pictures");

    const run = store.snapshot("native-test").productionRuns![commission.runId];
    const studio = run.studio!;
    assert.equal(studio.options.creative, "native");
    assert.equal(studio.creativePlan?.clips.length, 1);
    assert.equal(studio.scenes[0].prompts?.[0], prompt, "the native prompt is not rewritten downstream");
    assert.deepEqual(studio.scenes[0].windowSeconds, [12]);
    assert.equal(studio.scenes[0].shots.length, 0, "the native path does not impose a shot contract");
    const windows = JSON.parse(String(run.scenePlan[0].renderConfig.segment_windows)).windows;
    assert.equal(windows[0].prompt, prompt);
    assert.deepEqual(windows[0].images, [0, 1], "H3 receives the same ordered picture slots");
    const manifest = run.scenePlan[0].renderConfig.reference_manifest as Array<{ label: string }>;
    assert.deepEqual(manifest.map((row) => row.label), ["Cartoon Man", "Room"]);
    const h3 = (studio.intelligence ?? []).find((row) => row.task === "h3_prompt");
    assert.equal(h3?.backend, "comfyui-prompt-enhancer");
    assert.deepEqual(h3?.references?.map((row) => row.slot), ["image1", "image2"]);
    assert.ok((h3?.references ?? []).every((row) => /^[a-f0-9]{64}$/.test(row.sha256)));
    const creative = (studio.intelligence ?? []).find((row) => row.task === "creative_plan");
    assert.equal(creative?.backend, "halogen-test");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the native prompt key reuses a completed clip instead of calling the generator again", async () => {
  const { out, store } = fixture();
  try {
    let calls = 0;
    const runner = {
      async generateText(app: { id: string }, values: Record<string, unknown>) {
        void app; void values; calls += 1; return prompt;
      },
    } as unknown as Runner;
    const service = new StudioService({
      store, runner, apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => ({ text: plan, receipt: receipt(task) }),
      log: () => undefined,
    });
    const commission = service.commission({ brief: "Cartoon Man argues with a talking sign in Room.",
      durationSeconds: 20, productionId: "native-test", title: "The Sign", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);
    const first = calls;
    assert.equal(first, 1);
    // A retried preparation sees the persisted compileKey and must not call the native generator.
    const run = store.snapshot("native-test").productionRuns![commission.runId];
    store.updateProductionRun("native-test", commission.runId, {
      status: "prepared", stage: "plan",
      studio: { ...run.studio!, progress: { ...run.studio!.progress, stage: "compile" } },
    }, actor, "test:prepare-again");
    await service.drive(commission.productionId, commission.runId);
    assert.equal(calls, first, "a completed native clip is reused by its content-addressed key");
    const after = store.snapshot("native-test").productionRuns![commission.runId];
    assert.equal(after.studio!.scenes[0].prompts?.[0], prompt);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the installed native prompt generator preserves the supplied working system prompt exactly", () => {
  const enhancer = apps.get("prompt-enhancer")!;
  const mode = enhancer.inputs.find((input) => input.id === "prompt_mode")!;
  const ref2va = mode.options!.find((option) => option.value === "ref2va")!;
  const system = ref2va.sets![0].value as string;
  assert.equal(system.length, 23788, "the supplied Ref2VA guide is 23,788 characters");
  assert.equal(createHash("sha256").update(system).digest("hex"),
    "1c4948910385e7f03ce0bc108ea6fd047423af466fbb8acfdc974a03127717e0");
  assert.equal(NATIVE_PROMPT_GENERATOR.appId, "prompt-enhancer");
  assert.equal(NATIVE_PROMPT_GENERATOR.model, "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors");
  assert.equal(NATIVE_PROMPT_GENERATOR.maxLength, 2048);
  assert.equal(NATIVE_PROMPT_GENERATOR.thinking, false);
  assert.equal(NATIVE_PROMPT_GENERATOR.temperature, 0.7);
  const backend = enhancer.inputs.find((input) => input.id === "writer_backend")!;
  assert.equal(backend.control, true);
  assert.deepEqual(backend.options!.map((option) => option.value), ["halogen", "comfyui"]);
});

test("a 13-second native commission is exactly one multishot clip, not a legacy subdivision", async () => {
  const { out, store } = fixture();
  try {
    let calls = 0;
    const plan13 = JSON.stringify({
      title: "The Sign", logline: "A man argues with a talking sign.",
      clips: [{ title: "The Argument", seconds: 13,
        brief: "Cartoon Man stands in the Room and argues with a talking sign. He leans in, suspicious, and asks who taught it to talk.",
        characters: ["CARTOON_MAN"], location: "Room", props: [], continuity: "Same room and wardrobe." }],
    });
    const runner = {
      async generateText() { calls += 1; return prompt; },
    } as unknown as Runner;
    const service = new StudioService({
      store, runner, apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => ({ text: plan13, receipt: receipt(task) }),
      log: () => undefined,
    });
    const commission = service.commission({ brief: "Cartoon Man argues with a talking sign in Room.",
      durationSeconds: 13, productionId: "native-test", title: "The Sign", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);
    const run = store.snapshot("native-test").productionRuns![commission.runId];
    const studio = run.studio!;
    assert.equal(studio.requestedDurationSeconds, 13);
    assert.equal(studio.creativePlan?.clips.length, 1);
    assert.equal(studio.scenes.length, 1);
    assert.equal(run.scenePlan.length, 1);
    assert.deepEqual(studio.scenes[0].windowSeconds, [13]);
    assert.equal(studio.scenes[0].prompts?.length, 1);
    const windows = JSON.parse(String(run.scenePlan[0].renderConfig.segment_windows)).windows;
    assert.equal(windows.length, 1, "one natural multishot clip, not two legacy windows");
    assert.equal(windows[0].end - windows[0].start, nativeH3FrameCount(13 * 24));
    assert.equal(calls, 1, "the native prompt generator was called once");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

function originalPlan(withIdentities = true) {
  return JSON.stringify({
    title: "The Apology Agent", logline: "A couple discovers their AI agents have already resolved the argument.",
    style: "2D animated contemporary relationship comedy, warm practical lamps against cool dusk, clean line work and flat cel shading.",
    ...(withIdentities ? { identities: [
      { key: "JAKE", kind: "character", label: "Jake", entityKind: "human",
        description: "A tall man in his late twenties with short dark hair, a charcoal hoodie, a dark t-shirt and grey sweatpants." },
      { key: "MIA", kind: "character", label: "Mia", entityKind: "human",
        description: "A woman in her late twenties with shoulder-length dark hair, a cream knit sweater, black leggings and no makeup." },
      { key: "APARTMENT", kind: "setting", label: "Apartment",
        description: "A small contemporary apartment with a kitchen island, a low couch, a coffee table and a wide window at dusk.", zones: ["Kitchen", "Living Room"], fixtures: ["Kitchen island", "Couch", "Coffee table"] },
      { key: "SMARTPHONE", kind: "prop", label: "Smartphone",
        description: "A black rectangular smartphone with a dark screen and a small camera notch, held in one hand." },
    ] } : {}),
    clips: [{ title: "Forty-Page Love Letter", seconds: 13,
      brief: "Jake and Mia stand on opposite sides of the apartment kitchen island. Mia tells Jake someone wrote her a forty-page love letter; Jake takes pride in it. Their AI agents have already handled the fight. Jake: \"It's forty pages because it's thorough.\" Mia: \"You forgot our anniversary.\"",
      characters: ["JAKE", "MIA"], location: "Apartment", props: ["SMARTPHONE"], continuity: "Same evening, same wardrobe." }],
  });
}

function failedPlan(withIdentities = true) {
  const identities = [
    { key: "JAKE", kind: "character", label: "Jake", entityKind: "human", description: "A tall man in his late twenties with short dark hair, a charcoal hoodie and grey sweatpants." },
    { key: "MIA", kind: "character", label: "Mia", entityKind: "human", description: "A woman in her late twenties with dark hair, a cream knit sweater and black leggings." },
    { key: "APARTMENT", kind: "setting", label: "Apartment", description: "A small contemporary apartment with a kitchen island, a low couch, a coffee table and a wide window at dusk.", zones: ["Kitchen", "Living Room"], fixtures: ["Kitchen island", "Couch", "Coffee table"] },
    { key: "SMARTPHONE", kind: "prop", label: "Smartphone", description: "A black rectangular smartphone with a dark screen and a small camera notch." },
    { key: "TAKEOUT_BOXES", kind: "prop", label: "Takeout Boxes", description: "Two white paper takeout boxes with red chopsticks resting on the coffee table." },
    { key: "BEER_BOTTLE", kind: "prop", label: "Beer Bottle", description: "A brown glass beer bottle with a wet label and a small condensation ring." },
    { key: "COUCH", kind: "prop", label: "Couch", description: "A low grey fabric sofa with two loose cushions and a visible seam." },
    { key: "DISH_TOWEL", kind: "prop", label: "Dish Towel", description: "A folded blue-and-white striped cotton dish towel." },
  ];
  const clips = [
    { title: "Forty-Page Love Letter", seconds: 8, brief: "Jake and Mia stand on opposite sides of the apartment kitchen island. Mia mentions the forty-page love letter; Jake takes pride in it.",
      characters: ["JAKE", "MIA"], location: "Apartment", props: ["SMARTPHONE", "TAKEOUT_BOXES", "BEER_BOTTLE"], continuity: "Same evening, same wardrobe." },
    { title: "Second Opinion", seconds: 7, brief: "On the couch, Mia says her agent read Jake's apology and scored it; Jake catches the phrase and turns it into a hopeful question.",
      characters: ["JAKE", "MIA"], location: "Apartment", props: ["SMARTPHONE", "TAKEOUT_BOXES", "COUCH"], continuity: "Same evening, same wardrobe." },
    { title: "Already Resolved", seconds: 7, brief: "Jake takes credit for a conflict resolution he did not perform; Mia stays cold and unamused.",
      characters: ["JAKE", "MIA"], location: "Apartment", props: ["SMARTPHONE", "TAKEOUT_BOXES", "COUCH"], continuity: "Same evening, same wardrobe." },
    { title: "The Paid Plan", seconds: 8, brief: "A small domestic gesture lands wrong; the couple realizes the agents have planned their future too.",
      characters: ["JAKE", "MIA"], location: "Apartment", props: ["SMARTPHONE", "TAKEOUT_BOXES", "DISH_TOWEL", "COUCH"], continuity: "Same evening, same wardrobe." },
  ];
  return JSON.stringify({ title: "The Apology Agent", logline: "Their agents already handled the fight.",
    style: "2D animated contemporary relationship comedy, warm practical light and flat cel shading.",
    ...(withIdentities ? { identities } : {}), clips });
}

function emptyFixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-native-original-"));
  const store = new ProductionStore(out);
  store.createProduction({ id: "original-test", title: "Original Test" }, actor, "p");
  store.createSeason("original-test", { id: "original-test-s01", number: 1, title: "S01" }, actor, "s");
  store.createEpisode("original-test", { id: "original-test-s01e01", seasonId: "original-test-s01", number: 1, title: "E01" }, actor, "e");
  return { out, store };
}

test("an empty original production establishes its identities before reference validation", async () => {
  const { out, store } = emptyFixture();
  try {
    let promptCalls = 0;
    let planCalls = 0;
    const runner = { async generateText() { promptCalls += 1; return prompt; } } as unknown as Runner;
    const service = new StudioService({ store, runner, apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => { if (task === "creative_plan") planCalls += 1; return { text: originalPlan(), receipt: receipt(task) }; },
      log: () => undefined });
    const commission = service.commission({ brief: "Jake and Mia argue in their apartment about a forty-page love letter.",
      durationSeconds: 13, productionId: "original-test", title: "The Apology Agent", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);
    const run = store.snapshot("original-test").productionRuns![commission.runId];
    const studio = run.studio!;
    const blocks = Object.values(store.snapshot("original-test").lockedBlocks);
    assert.equal(planCalls, 1);
    assert.equal(promptCalls, 0, "the prompt generator must not run before the references exist");
    assert.equal(run.status, "paused");
    assert.ok(studio.identity.cast.some((row) => row.key === "JAKE"));
    assert.ok(studio.identity.cast.some((row) => row.key === "MIA"));
    assert.ok(studio.identity.settings.some((row) => row.key === "APARTMENT"));
    assert.ok(blocks.some((block) => block.kind === "CHARACTER" && block.key === "JAKE" && block.source.assetIds.length === 0));
    assert.ok(blocks.some((block) => block.kind === "CHARACTER" && block.key === "MIA" && block.source.assetIds.length === 0));
    assert.ok(blocks.some((block) => block.kind === "SETTING" && block.key === "APARTMENT"));
    assert.ok(blocks.some((block) => block.kind === "PROP" && block.key === "SMARTPHONE"));
    assert.ok(blocks.some((block) => block.kind === "STYLE" && /cel shading/.test(block.text)));
    const jake = blocks.find((block) => block.key === "JAKE")!;
    assert.equal(jake.source.authority, "original-unestablished");
    assert.equal(jake.source.referenceRole, "required");
    assert.ok(jake.source.designIntent, "the original design intent is preserved for audit");
    assert.equal(blocks.find((block) => block.key === "SMARTPHONE")!.source.referenceRole, "optional",
      "a phone used in one short clip is scene content, not a continuity sheet");
    assert.equal(blocks.find((block) => block.key === "APARTMENT")!.source.authority, "original-unestablished");
    assert.match(run.errors.join(" "), /Ref2VA cannot render unreferenced subjects/);

    // Simulate the existing reference-generation machinery producing the required plates.
    const media = join(out, "media");
    mkdirSync(media, { recursive: true });
    for (const block of Object.values(store.snapshot("original-test").lockedBlocks).filter((row) => ["CHARACTER", "SETTING", "PROP"].includes(row.kind))) {
      const assetId = `asset-${block.id}`;
      const file = join(media, `${assetId}.png`);
      writeFileSync(file, Buffer.from("89504e470d0a1a0a", "hex"));
      store.indexAsset("original-test", { id: assetId, kind: "image", label: block.label, path: file,
        category: block.kind === "CHARACTER" ? "characters" : block.kind === "SETTING" ? "environments" : "props" }, actor, `asset:${assetId}`);
      store.recordLockedBlock("original-test", { id: block.id, kind: block.kind, key: block.key, label: block.label,
        text: block.text, source: { ...block.source, assetIds: [assetId] } }, actor, `asset-block:${block.id}`);
    }
    await service.control(commission.studioId, commission.productionId, "resume");
    await (service as any).active.get(commission.studioId);
    const after = store.snapshot("original-test").productionRuns![commission.runId];
    assert.equal(promptCalls, 1, "the native prompt generator runs after the references exist");
    assert.equal(after.studio!.scenes[0].prompts?.length, 1);
    assert.equal(after.studio!.scenes[0].prompts?.[0], prompt);
    assert.equal(after.studio!.creativePlan?.clips.length, 1);
    assert.equal(Object.values(store.snapshot("original-test").lockedBlocks).filter((block) => block.key === "JAKE").length, 1,
      "the retry reuses the same identity block instead of duplicating it");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a persisted clip plan with an empty identity registry gets one identity bootstrap and keeps its clips", async () => {
  const { out, store } = emptyFixture();
  try {
    let creativePlanCalls = 0;
    let identityCalls = 0;
    const runner = { async generateText() { return prompt; } } as unknown as Runner;
    const service = new StudioService({ store, runner, apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => {
        if (task === "creative_plan") { creativePlanCalls += 1; return { text: originalPlan(), receipt: receipt(task) }; }
        if (task === "identity_bootstrap") { identityCalls += 1; return { text: failedPlan(true), receipt: receipt(task) }; }
        throw new Error(`unexpected task ${task}`);
      }, log: () => undefined });
    const commission = service.commission({ brief: "Jake and Mia argue in their apartment about a forty-page love letter.",
      durationSeconds: 30, productionId: "original-test", title: "The Apology Agent", options: { creative: "native" } });
    const created = store.snapshot("original-test").productionRuns![commission.runId];
    const planWithoutIdentities = JSON.parse(failedPlan(false));
    store.updateProductionRun("original-test", commission.runId, {
      studio: { ...created.studio!, creativePlan: planWithoutIdentities },
    }, actor, "test:persisted-old-plan");
    await service.drive(commission.productionId, commission.runId);
    assert.equal(creativePlanCalls, 0, "the persisted clip plan is not replanned");
    assert.equal(identityCalls, 1, "one identity bootstrap defines the missing universe");
    const after = store.snapshot("original-test").productionRuns![commission.runId];
    assert.equal(planWithoutIdentities.clips.length, 4);
    assert.deepEqual(after.studio!.creativePlan?.clips, planWithoutIdentities.clips);
    assert.ok(after.studio!.creativePlan?.identities.length);
    assert.ok(Object.values(store.snapshot("original-test").lockedBlocks).some((block) => block.key === "JAKE"));
    assert.ok(Object.values(store.snapshot("original-test").lockedBlocks).some((block) => block.key === "DISH_TOWEL"));
    const blocks = Object.values(store.snapshot("original-test").lockedBlocks);
    const role = (key: string) => blocks.find((block) => block.key === key)?.source.referenceRole;
    assert.equal(role("SMARTPHONE"), "optional", "a narratively relevant but visually generic phone is scene content");
    assert.equal(role("TAKEOUT_BOXES"), "optional");
    assert.equal(role("BEER_BOTTLE"), "optional");
    assert.equal(role("DISH_TOWEL"), "optional");
    assert.equal(role("COUCH"), "optional", "without an explicit fixture role, a persisted prop is ordinary scene content");
    assert.ok(blocks.filter((block) => ["CHARACTER", "PROP", "SETTING"].includes(block.kind))
      .every((block) => block.source.authority === "original-unestablished"));
    const { referencePlan } = await import("../server/studio-reference-plan.ts");
    const live = store.snapshot("original-test");
    const recovery = referencePlan(live, after.studio!.identity, { verifyFiles: false });
    assert.deepEqual(recovery.map((job) => job.key).sort(), ["APARTMENT", "JAKE", "MIA"],
      "recovery generates only the canonical characters and environment; ordinary props never block");
    assert.ok(after.studio!.creativePlan!.clips.every((clip) => clip.props.includes("SMARTPHONE")),
      "the original clips keep their smartphone mentions as scene content");
    assert.equal(after.studio!.creativePlan!.clips[0].seconds, 8, "clip boundaries and durations are unchanged");
    assert.match(after.studio!.creativePlan!.clips[0].brief, /forty-page love letter/, "the original brief is preserved");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a new episode of an existing production may introduce a new character without replacing the old cast", async () => {
  const { out, store } = fixture();
  try {
    const withNew = JSON.parse(plan);
    withNew.identities = [
      { key: "CARTOON_MAN", kind: "character", label: "Cartoon Man", entityKind: "human",
        description: "A paper-cutout man with a blue hat and a red shirt, canonical to the existing production." },
      { key: "NEW_PERSON", kind: "character", label: "New Person", entityKind: "human",
        description: "A new paper-cutout neighbour with green trousers and a yellow scarf." },
    ];
    withNew.clips[0].characters = ["CARTOON_MAN", "NEW_PERSON"];
    let promptCalls = 0;
    const service = new StudioService({ store, runner: { async generateText() { promptCalls += 1; return prompt; } } as unknown as Runner,
      apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => ({ text: JSON.stringify(withNew), receipt: receipt(task) }), log: () => undefined });
    const commission = service.commission({ brief: "Cartoon Man argues with a talking sign in Room.",
      durationSeconds: 20, productionId: "native-test", title: "The Sign", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);
    const run = store.snapshot("native-test").productionRuns![commission.runId];
    const blocks = Object.values(store.snapshot("native-test").lockedBlocks);
    assert.equal(blocks.filter((block) => block.key === "CARTOON_MAN").length, 1, "the existing character is reused");
    assert.equal(blocks.filter((block) => block.key === "NEW_PERSON").length, 1, "the new character is persisted once");
    assert.equal(blocks.find((block) => block.key === "NEW_PERSON")!.source.authority, "original-unestablished",
      "a genuinely new character inside an existing production uses visual-first establishment");
    assert.equal(blocks.find((block) => block.key === "CARTOON_MAN")!.source.authority, "original-established",
      "the existing accepted character keeps strict continuity");
    assert.ok(run.studio!.identity.cast.some((row) => row.key === "CARTOON_MAN"));
    assert.ok(run.studio!.identity.cast.some((row) => row.key === "NEW_PERSON"));
    assert.equal(promptCalls, 0, "the missing new character blocks the prompt generator");
    assert.match(run.errors.join(" "), /character reference: New Person/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a genuinely unknown reference is still rejected after identity initialization", async () => {
  const { out, store } = fixture();
  try {
    const unknown = JSON.parse(plan);
    unknown.clips[0].characters = ["GHOST"];
    const service = new StudioService({ store, runner: { async generateText() { return prompt; } } as unknown as Runner,
      apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => ({ text: JSON.stringify(unknown), receipt: receipt(task) }), log: () => undefined });
    const commission = service.commission({ brief: "Cartoon Man argues with a talking sign in Room.",
      durationSeconds: 20, productionId: "native-test", title: "The Sign", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);
    const run = store.snapshot("native-test").productionRuns![commission.runId];
    assert.match(run.errors.join(" "), /NATIVE_PLAN_UNKNOWN_CHARACTER: "GHOST"/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("an existing generic setting block is refined from the persisted native plan before reference generation", async () => {
  const { out, store } = emptyFixture();
  try {
    store.recordLockedBlock("original-test", {
      kind: "SETTING", key: "APARTMENT", label: "Apartment",
      text: "Apartment. The physical geography, entrances, furniture and light sources are fixed for every scene in this production so the space stays continuous.",
      source: { method: "text", assetIds: [], assetHashes: {} },
    }, actor, "seed-generic-setting");
    const service = new StudioService({ store, runner: { async generateText() { return prompt; } } as unknown as Runner,
      apps, outDir: out, autoStart: false, allowLegacyText: false,
      localText: async ({ task }) => ({ text: originalPlan(), receipt: receipt(task) }), log: () => undefined });
    const commission = service.commission({ brief: "Jake and Mia argue in their apartment about a forty-page love letter.",
      durationSeconds: 13, productionId: "original-test", title: "The Apology Agent", options: { creative: "native" } });
    await service.drive(commission.productionId, commission.runId);
    const block = Object.values(store.snapshot("original-test").lockedBlocks).find((row) => row.kind === "SETTING" && row.key === "APARTMENT")!;
    assert.match(block.text, /kitchen island|low couch|wide window/i);
    assert.ok(block.source.identityTextHistory?.length, "the stale reusable text is preserved in the identity text history");
    assert.match(block.source.identityTextHistory![0].text, /physical geography, entrances, furniture/i);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
