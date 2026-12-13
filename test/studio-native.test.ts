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
import { NATIVE_PROMPT_GENERATOR } from "../server/studio-native.ts";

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
    assert.equal(windows[0].end - windows[0].start, 13 * 24);
    assert.equal(calls, 1, "the native prompt generator was called once");
  } finally { rmSync(out, { recursive: true, force: true }); }
});
