import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { History } from "../server/history.ts";
import { loadRegistry } from "../server/registry.ts";
import { resolveValues } from "../server/runner.ts";
import {
  H3_MODEL_FILES, checkRiverFlashAvailability, checkRiverFlashExecutionAvailability, finalizeRiverFlashReceipt,
  nativeFramesForSeconds, resolveRiverFlashExecution, riverFlashAppReadiness, riverFlashDimensions,
  RIVERFLASH_PINNED_REVISION, startRiverFlashJob, verifyRiverFlashRevision,
} from "../server/riverflash-backend.ts";

const { apps } = loadRegistry(process.cwd());
const refApp = apps.find((row) => row.id === "h3-ref2va-riverflash")!;
const flApp = apps.find((row) => row.id === "h3-fl2va-riverflash")!;
const PNG = new Uint8Array(readFileSync(join(process.cwd(), "web/examples/z-image/card.jpg")).subarray(0, 128));

function withEnv(changes: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const old: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(changes)) {
    old[key] = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

const FAKE_MODEL_FILES = [
  "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors",
  "text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
  "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors",
  "plato_keys/h3_qwen32b_token0_sink.safetensors",
  "vae/minimax_h3_lynnreal_light_vae_int8_convrot.safetensors",
  "vae/minimax_h3_audio_vae_fp32.safetensors",
  "loras/pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors",
  "loras/pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors",
  "diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors",
  "diffusion_models/relayvsr_x4_int8_convrot.safetensors",
  "vae/relayvsr_flash_vae_x2_fp32.safetensors",
  "vae/relayvsr_flash_vae_x4_fp32.safetensors",
];

function writeFakeModels(root: string) {
  for (const rel of FAKE_MODEL_FILES) {
    const path = join(root, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "fixture");
  }
}

function writeFakeBin(path: string, body: string) {
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
}

function makeFixture(path: string, frames = 22, width = 832, height = 480) {
  const seconds = Math.max(1, frames / 24 + 0.5);
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=blue:s=${width}x${height}:r=24:d=${seconds}`,
    "-f", "lavfi", "-i", `sine=f=440:sample_rate=32000:d=${seconds}`, "-frames:v", String(frames),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac", "-shortest", path], { timeout: 30_000 });
}

test("both Riverfield RiverFlash apps expose V8 Ref2VA and FL2VA semantics and the exact frame formula", () => {
  assert.equal(refApp.name, "H3 Ref2VA — RiverFlash");
  assert.equal(flApp.name, "H3 FL2VA — RiverFlash");
  assert.equal(refApp.riverflash?.profile, "h3-ref2va-dwd2step-spark");
  assert.equal(flApp.riverflash?.profile, "h3-fl2va-dwd2step-v8");
  for (const app of [refApp, flApp]) {
    const backend = app.inputs.find((row) => row.id === "backend");
    assert.equal(backend?.default, "riverflash", app.id);
    assert.deepEqual(backend?.options?.map((row) => row.value), ["riverflash", "comfyui"], app.id);
    const steps = app.inputs.find((row) => row.id === "steps")!;
    assert.deepEqual(steps.options?.map((row) => row.value), [2, 4], app.id);
    assert.equal(steps.default, 2, app.id);
    assert.equal(app.inputs.find((row) => row.id === "aspect")?.default, "16:9 (Widescreen)", app.id);
    assert.equal(app.inputs.find((row) => row.id === "megapixels")?.default, 0.5, app.id);
    assert.equal(app.inputs.find((row) => row.id === "duration")?.default, 10, app.id);
    assert.equal(app.inputs.find((row) => row.id === "seed")?.default, 42, app.id);
    assert.deepEqual(app.inputs.find((row) => row.id === "upscale")?.options?.map((row) => row.value), ["", "x2", "x4"], app.id);
    assert.ok(app.inputs.some((row) => row.id === "upscale_detail"), app.id);
    for (const [dir, file] of H3_MODEL_FILES) {
      assert.ok(app.models.some((model) => model.dir === dir && basename(model.file) === file), `${app.id} declares ${dir}/${file}`);
    }
  }
  // Ref2VA app: independent image1..4, never first/last frame.
  for (const slot of ["image1", "image2", "image3", "image4"]) {
    assert.equal(refApp.inputs.find((row) => row.id === slot)?.type, "image");
    assert.equal(refApp.inputs.find((row) => row.id === slot)?.required, false);
  }
  assert.equal(refApp.inputs.some((row) => row.id === "first_frame" || row.id === "last_frame"), false);
  // FL2VA app mirrors MiniMaxH3ImageToVideo: optional first_frame + last_frame only, no reference images.
  assert.equal(flApp.inputs.find((row) => row.id === "first_frame")?.required, false);
  assert.equal(flApp.inputs.find((row) => row.id === "last_frame")?.required, false);
  assert.equal(flApp.inputs.some((row) => /^image\d+$/.test(row.id)), false);
  assert.equal(flApp.inputs.some((row) => row.id === "audio1" || row.id === "video1"), false);

  // Exact V8 formula with Python round-half-even (ties to even), not naive Math.round.
  const cases: Array<[number, number]> = [
    [3, 73], [5, 124], [13, 328], [2, 56], [12.2, 294], [10, 243],
    [0.25, 22], [0.9375, 22], // 0.9375*24 = 22.5 -> Python round = 22; naive Math.round = 23 -> 39
  ];
  for (const [seconds, frames] of cases) assert.equal(nativeFramesForSeconds(seconds), frames, `${seconds}s`);
  assert.deepEqual({ width: 832, height: 480 }, (() => { const d = riverFlashDimensions("16:9 (Widescreen)", 0.4); return { width: d.width, height: d.height }; })());
  assert.deepEqual({ width: 928, height: 544 }, (() => { const d = riverFlashDimensions("16:9 (Widescreen)", 0.5); return { width: d.width, height: d.height }; })());
  assert.equal(refApp.inputs.some((row) => /\b(audio|video)[0-9]\b/.test(row.id)), false);
});

test("native Ref2VA RiverFlash executes V8 argv with separate references, duration contract fields and receipt revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-riverflash-"));
  const outDir = join(root, "out");
  const models = join(root, "models");
  const fixture = join(root, "fixture.mp4");
  const argvPath = join(root, "argv.json");
  const promptCopy = join(root, "received-prompt.txt");
  const duration = 1;
  const frames = nativeFramesForSeconds(duration);
  try {
    writeFakeModels(models);
    makeFixture(fixture, frames, 832, 480);
    const bin = join(root, "fake-rf-cli");
    writeFakeBin(bin, `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_OUT, JSON.stringify(args));
const p = args[args.indexOf("--prompt") + 1];
if (p.startsWith("@")) fs.copyFileSync(p.slice(1), process.env.FAKE_PROMPT_OUT);
console.log("model checkpoint=fixture");
console.log("gpu fixture | int8.base.mma_int8.mma_int8");
console.log("cuda_graph captured nodes=100 rows=1000");
console.log("dwd_head loaded fixture");
console.log("stages prompt_ms=1.0 sheet_ms=2.0 sample_ms=3.0 decode_ms=4.0");
console.log("[tela:perf] cuda_graph=ON(nodes=100,replays=1) enc=1.00s dit=3.00s vae=4.00s total=8.00s peak_vram=1.00GiB");
console.log("decode dwd_head: SolH3DWDHead");
console.log("clip i=1/1 out=out.mp4 s=8.0");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
    const prompt = "subject_definitions:\n<Subject 1> is the fox in <Picture 1>; $(touch /tmp/never) 'quoted'\n<Subject 2> is the raccoon in <Picture 2>.\nsummary: They speak.\nretention_analysis: <Subject 1>: fully_preserved.\ndetailed_description: [Shot 1] <Subject 1> and <Subject 2> talk.\noverall_soundscape: Room tone continues steadily through the whole shot.\nnon_diegetic_music: N/A\n";
    const raw = {
      backend: "riverflash", prompt,
      image1: { bytes: PNG, name: "fox.png", type: "image/png" },
      image2: { bytes: new Uint8Array([...PNG, 7]), name: "raccoon.png", type: "image/png" },
      aspect: "16:9 (Widescreen)", megapixels: 0.4, duration, seed: 42, steps: 2, last_frame_export: false,
    };
    const values = resolveValues(refApp, raw as any);
    const plan = resolveRiverFlashExecution(refApp, values, (id) => apps.find((row) => row.id === id));
    assert.equal(plan?.backend, "riverflash");
    assert.equal(plan?.profile, "h3-ref2va-dwd2step-spark");
    assert.equal((plan as any).parameters.mode, "ref2va");
    assert.equal((plan as any).parameters.steps, 2);
    assert.equal((plan as any).parameters.frames, frames);
    assert.equal((plan as any).parameters.duration_requested, duration);
    assert.equal((plan as any).parameters.duration_actual, frames / 24);
    await withEnv({
      RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models, RIVERFLASH_SOURCE_DIR: undefined,
      RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_PROMPT_OUT: promptCopy, FAKE_OUTPUT_FIXTURE: fixture }),
      RIVERFLASH_TIMEOUT_MS: "30000",
    }, async () => {
      assert.equal(checkRiverFlashAvailability().available, true);
      const history = new History(join(outDir, "history"), { appInfo: () => ({ outputs: ["riverflash"], nodes: 0, classOf: () => null }) });
      const entry = history.start(refApp, values);
      const job = await startRiverFlashJob({ app: refApp, plan: plan!, values, entry, outDir });
      const followed = await history.follow(entry, job);
      assert.equal(followed.status, "succeeded", JSON.stringify(followed.error));
      assert.equal(followed.outputs[0].file, "out-01.mp4");
      assert.deepEqual([...readFileSync(join(outDir, "history", followed.id, "out-01.mp4"))], [...readFileSync(fixture)]);
      const receipt = await finalizeRiverFlashReceipt({ app: refApp, execution: plan!, values, entry: followed, outDir, nativeJob: job, jobId: job.id });
      assert.ok(receipt);
      history.setReceipt(history.entry(followed.id)!, receipt!);
      const saved = history.entry(followed.id) as any;
      assert.equal(saved.receipt.engine, "riverflash");
      assert.equal(saved.receipt.engine_revision, RIVERFLASH_PINNED_REVISION);
      assert.equal(saved.receipt.pinned_revision, RIVERFLASH_PINNED_REVISION);
      assert.equal(saved.receipt.engine_revision_verified, false);
      assert.match(saved.receipt.engine_revision_details, /RIVERFLASH_SOURCE_DIR is not configured/);
      assert.equal(saved.receipt.backend, "riverflash-native");
      assert.equal(saved.receipt.profile, "h3-ref2va-dwd2step-spark");
      assert.equal(saved.receipt.parameters.width, 832);
      assert.equal(saved.receipt.parameters.height, 480);
      assert.equal(saved.receipt.parameters.frames, frames);
      assert.equal(saved.receipt.parameters.duration_requested, duration);
      assert.equal(saved.receipt.parameters.duration_actual, frames / 24);
      assert.equal(saved.receipt.parameters.steps, 2);
      assert.equal(saved.receipt.parameters.mode, "ref2va");
      assert.equal(saved.receipt.parameters.references, 2);
      assert.equal(saved.receipt.inputs.requested.duration, duration);
      assert.equal(saved.receipt.inputs.requested.duration_requested, duration);
      assert.equal(saved.receipt.inputs.requested.duration_actual, frames / 24);
      assert.equal(saved.receipt.inputs.requested.frames, frames);
      assert.equal(saved.receipt.inputs.reference_mode, "multi-reference-ref2va");
      assert.equal(saved.receipt.inputs.references.length, 2);
      assert.equal(saved.receipt.inputs.references[0].slot, "image1");
      assert.equal(saved.receipt.inputs.references[1].slot, "image2");
      assert.equal(saved.receipt.output.file, "out-01.mp4");
      assert.equal(saved.receipt.output.sha256.length, 64);
      assert.equal(saved.receipt.output.metadata.width, 832);
      assert.equal(saved.receipt.output.metadata.height, 480);
      assert.equal(saved.receipt.output.metadata.frameCount, frames);
      assert.equal(saved.receipt.output.metadata.audio, true);
      assert.equal(saved.receipt.timings.stages.sample_ms, 3);
      assert.equal(saved.receipt.logs.cuda_graph.captured, true);
      assert.equal(readFileSync(promptCopy, "utf8"), prompt, "the exact prompt bytes reach rf_cli");
      const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
      assert.equal(argv[0], "render");
      const flag = (name: string) => argv[argv.indexOf(name) + 1];
      const flags = (name: string) => argv.flatMap((item, index) => item === name ? [argv[index + 1]] : []);
      assert.equal(flag("--checkpoint"), "minimax_h3_fl2va_pruned_int8_convrot.safetensors");
      assert.deepEqual(flags("--quant"), ["dit=int8", "text=int8", "vae-video-dec=int8"]);
      assert.equal(flag("--lora"), "none");
      assert.equal(flag("--dwd-adapter"), "pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors");
      assert.equal(flag("--steps"), "2");
      assert.equal(flag("--sampler"), "piflow");
      assert.equal(flag("--shift"), "12/3");
      assert.equal(flag("--cfg"), "1.0");
      assert.equal(flag("--text-encoder"), "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors");
      assert.match(flag("--plato-key"), /plato_keys\/minimax_h3_32b_pk_lora_vision_qwen3\.8_27b\.safetensors$/);
      assert.equal(flag("--video-vae"), "minimax_h3_lynnreal_light_vae_int8_convrot.safetensors");
      assert.equal(flag("--attention-profile"), "v8");
      assert.equal(flag("--size"), "832x480");
      assert.equal(flag("--frames"), String(frames));
      assert.equal(flag("--audio"), "generate");
      assert.equal(flag("--seed"), "42");
      assert.equal(flag("--preview"), "off");
      assert.equal(argv.some((item) => item.startsWith("--spark")), false, "no Spark flags in V8 argv");
      assert.equal(argv.includes("--cuda-graph"), false, "no legacy cuda-graph flag in V8 argv");
      assert.equal(argv.includes("--first-frame") || argv.includes("--last-frame"), false);
      assert.equal(argv.filter((item) => item === "--ref").length, 2, "two independent refs are passed, never composited");
      const refs = argv.flatMap((item, index) => item === "--ref" ? [argv[index + 1]] : []);
      assert.match(refs[0], /image1\.png$/);
      assert.match(refs[1], /image2\.png$/);
      const promptArg = flag("--prompt");
      assert.ok(promptArg.startsWith("@"));
      assert.equal(argv.some((item) => item.includes("; touch") || item.includes("$(touch")), false, "prompt stays in the staged file, not in argv");
      job.dispose();
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("FL2VA RiverFlash selects 2/4-step DWD adapter and first/last flags without ever passing --ref", async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-riverflash-fl2va-"));
  const outDir = join(root, "out");
  const models = join(root, "models");
  const fixture = join(root, "fixture.mp4");
  const argvPath = join(root, "argv.json");
  const duration = 0.25;
  const frames = nativeFramesForSeconds(duration); // 22
  try {
    writeFakeModels(models);
    makeFixture(fixture, frames, 928, 544);
    const bin = join(root, "fake-rf-cli");
    writeFakeBin(bin, `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_OUT, JSON.stringify(args));
console.log("clip i=1/1 out=out.mp4 s=1.0");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
    const raw = {
      backend: "riverflash", prompt: "A quiet station at dawn.",
      first_frame: { bytes: PNG, name: "first.png", type: "image/png" },
      last_frame: { bytes: new Uint8Array([...PNG, 9]), name: "last.png", type: "image/png" },
      aspect: "16:9 (Widescreen)", megapixels: 0.5, duration, seed: 42, steps: 4, upscale: "x2", upscale_detail: 0.75,
    };
    const values = resolveValues(flApp, raw as any);
    const plan = resolveRiverFlashExecution(flApp, values, (id) => apps.find((row) => row.id === id))!;
    assert.equal(plan.backend, "riverflash");
    assert.equal(plan.profile, "h3-fl2va-dwd2step-v8");
    assert.equal((plan as any).parameters.mode, "fl2va");
    assert.equal((plan as any).parameters.steps, 4);
    assert.equal((plan as any).parameters.first_frame, true);
    assert.equal((plan as any).parameters.last_frame, true);
    assert.equal((plan as any).parameters.references, 0);
    assert.equal((plan as any).parameters.width, 928);
    assert.equal((plan as any).parameters.height, 544);
    assert.equal((plan as any).parameters.output_width, 928 * 2);
    assert.equal((plan as any).parameters.output_height, 544 * 2);
    // Mode routing from optional endpoints.
    for (const [extra, mode] of [
      [{}, "t2va"], [{ first_frame: { bytes: PNG, name: "f.png", type: "image/png" } }, "i2va"],
      [{ last_frame: { bytes: PNG, name: "l.png", type: "image/png" } }, "l2va"],
    ] as const) {
      const p = resolveRiverFlashExecution(flApp, resolveValues(flApp, { ...raw, first_frame: undefined, last_frame: undefined, ...extra } as any), (id) => apps.find((row) => row.id === id))!;
      assert.equal((p as any).parameters.mode, mode);
    }
    // Ref2VA images are rejected by the FL2VA app (the manifest has no image slots; raw values are
    // also rejected explicitly by the native plan validator).
    assert.throws(() => resolveRiverFlashExecution(flApp, { ...values, image1: { bytes: PNG, name: "x.png", type: "image/png" } } as any, (id) => apps.find((row) => row.id === id)), /image1|unknown/i);
    const outFixture = join(root, "upscaled.mp4");
    makeFixture(outFixture, frames, 928 * 2, 544 * 2);
    await withEnv({
      RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models, RIVERFLASH_SOURCE_DIR: undefined,
      RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_OUTPUT_FIXTURE: outFixture }),
      RIVERFLASH_TIMEOUT_MS: "30000",
    }, async () => {
      const history = new History(join(outDir, "history"));
      const entry = history.start(flApp, values);
      const job = await startRiverFlashJob({ app: flApp, plan, values, entry, outDir });
      const followed = await history.follow(entry, job);
      assert.equal(followed.status, "succeeded", JSON.stringify(followed.error));
      const receipt = await finalizeRiverFlashReceipt({ app: flApp, execution: plan, values, entry: followed, outDir, nativeJob: job, jobId: job.id });
      assert.ok(receipt);
      assert.equal((receipt as any).profile, "h3-fl2va-dwd2step-v8");
      assert.equal((receipt as any).parameters.steps, 4);
      assert.equal((receipt as any).parameters.mode, "fl2va");
      assert.equal((receipt as any).parameters.duration_requested, duration);
      assert.equal((receipt as any).parameters.duration_actual, frames / 24);
      assert.equal((receipt as any).parameters.frames, frames);
      assert.equal((receipt as any).parameters.references, 0);
      assert.equal((receipt as any).inputs.reference_mode, "fl2va");
      assert.equal((receipt as any).inputs.references.length, 0);
      assert.equal((receipt as any).inputs.first_frame.slot, "first_frame");
      assert.equal((receipt as any).inputs.last_frame.slot, "last_frame");
      assert.equal((receipt as any).inputs.conditioning_frames.length, 2);
      const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
      const flag = (name: string) => argv[argv.indexOf(name) + 1];
      assert.equal(flag("--dwd-adapter"), "pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors");
      assert.equal(flag("--steps"), "4");
      assert.equal(flag("--attention-profile"), "v8");
      assert.equal(argv.includes("--ref"), false);
      assert.match(flag("--first-frame"), /first_frame\.png$/);
      assert.match(flag("--last-frame"), /last_frame\.png$/);
      assert.equal(flag("--upscaler"), "relayvsr-x2:detail=0.75");
      assert.equal(argv.some((item) => item.startsWith("--spark")), false);
      job.dispose();
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("H3 duration validation accepts any positive duration, snaps to the V8 grid and records requested vs actual", () => {
  const values = resolveValues(flApp, { prompt: "A shot.", duration: 12.2, megapixels: 0.5, aspect: "16:9 (Widescreen)" } as any);
  const plan = resolveRiverFlashExecution(flApp, values, (id) => apps.find((row) => row.id === id))!;
  assert.equal((plan as any).parameters.duration_requested, 12.2);
  assert.equal((plan as any).parameters.duration_actual, 294 / 24);
  assert.equal((plan as any).parameters.frames, 294);
  assert.equal((plan as any).parameters.duration, 12.2);

  for (const [duration, frames] of [[0.04, 5], [0.9375, 22], [13, 328], [30, nativeFramesForSeconds(30)]] as const) {
    const p = resolveRiverFlashExecution(flApp, resolveValues(flApp, { prompt: "A shot.", duration } as any), (id) => apps.find((row) => row.id === id))!;
    assert.equal((p as any).parameters.frames, frames, `${duration}s accepted`);
    assert.equal((p as any).parameters.duration_requested, duration);
    assert.equal((p as any).parameters.duration_actual, frames / 24);
  }
  assert.throws(() => resolveRiverFlashExecution(flApp, resolveValues(flApp, { prompt: "A shot.", duration: 0 } as any), (id) => apps.find((row) => row.id === id)), /positive number/);
  assert.throws(() => resolveRiverFlashExecution(flApp, resolveValues(flApp, { prompt: "A shot.", duration: -2 } as any), (id) => apps.find((row) => row.id === id)), /positive number/);
  assert.throws(() => resolveRiverFlashExecution(flApp, { prompt: "A shot.", steps: 3, aspect: "16:9 (Widescreen)", megapixels: 0.5, duration: 1, seed: 42, backend: "riverflash" } as any, (id) => apps.find((row) => row.id === id)), /steps: expected 2 or 4/);
  assert.throws(() => resolveValues(flApp, { prompt: "A shot.", steps: 3 } as any), /steps:.*not one of the options/);
});

test("RiverFlash cancellation, timeout, failures and missing executable fail closed and clean up", async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-riverflash-ctl-"));
  const outDir = join(root, "out");
  const models = join(root, "models");
  try {
    writeFakeModels(models);
    const sleeper = join(root, "sleeper");
    writeFakeBin(sleeper, `
const fs = require("node:fs");
if (process.env.FAKE_PID_OUT) fs.writeFileSync(process.env.FAKE_PID_OUT, String(process.pid));
console.log("model checkpoint=fixture");
setInterval(() => {}, 1000);
`);
    const failing = join(root, "failing");
    writeFakeBin(failing, `console.error("fatal fixture error"); process.exit(3);`);
    const raw = { backend: "riverflash", prompt: "A shot.", aspect: "16:9 (Widescreen)", megapixels: 0.4, duration: 1, seed: 42, last_frame_export: false };
    const values = resolveValues(refApp, raw as any);
    const plan = resolveRiverFlashExecution(refApp, values, (id) => apps.find((row) => row.id === id))!;
    assert.equal(plan.backend, "riverflash");

    await withEnv({ RIVERFLASH_BIN: missing(), RIVERFLASH_MODELS: models, RIVERFLASH_ENV: undefined, RIVERFLASH_SOURCE_DIR: undefined }, async () => {
      assert.equal(checkRiverFlashAvailability().available, false);
      await assert.rejects(() => startRiverFlashJob({ app: refApp, plan, values, outDir }), /RIVERFLASH_UNAVAILABLE/);
    });

    const pidFile = join(root, "child.pid");
    await withEnv({ RIVERFLASH_BIN: sleeper, RIVERFLASH_MODELS: models, RIVERFLASH_ENV: JSON.stringify({ FAKE_PID_OUT: pidFile }), RIVERFLASH_TIMEOUT_MS: "30000" }, async () => {
      const job = await startRiverFlashJob({ app: refApp, plan, values, outDir });
      const deadline = Date.now() + 5000;
      while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      const pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(pid > 1);
      await job.cancel();
      await job.wait();
      assert.equal(job.status, "canceled");
      await new Promise((r) => setTimeout(r, 100));
      assert.throws(() => process.kill(pid, 0), "canceled child process must not remain");
      job.dispose();
    });

    await withEnv({ RIVERFLASH_BIN: sleeper, RIVERFLASH_MODELS: models, RIVERFLASH_ENV: JSON.stringify({ FAKE_PID_OUT: pidFile }), RIVERFLASH_TIMEOUT_MS: "120" }, async () => {
      const job = await startRiverFlashJob({ app: refApp, plan, values, outDir });
      await job.wait();
      assert.equal(job.status, "failed");
      assert.match(job.error?.message ?? "", /RIVERFLASH_TIMEOUT/);
      job.dispose();
    });

    await withEnv({ RIVERFLASH_BIN: failing, RIVERFLASH_MODELS: models, RIVERFLASH_ENV: undefined, RIVERFLASH_TIMEOUT_MS: "5000" }, async () => {
      const job = await startRiverFlashJob({ app: refApp, plan, values, outDir });
      await job.wait();
      assert.equal(job.status, "failed");
      assert.match(job.error?.message ?? "", /RIVERFLASH_FAILED.*fatal fixture error/);
      job.dispose();
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ComfyUI alternative is explicit for both apps and serializes file inputs without byte payloads", () => {
  const values = resolveValues(refApp, {
    backend: "comfyui", prompt: "exact prompt", image1: { bytes: PNG, name: "ref.png", type: "image/png" },
    aspect: "16:9 (Widescreen)", megapixels: 0.5, duration: 3, seed: 7, steps: 4, last_frame_export: false,
  } as any);
  const plan = resolveRiverFlashExecution(refApp, values, (id) => apps.find((row) => row.id === id));
  assert.equal(plan?.backend, "comfyui");
  assert.equal((plan as any)?.targetAppId, "h3-piflow-r2v");
  assert.equal((plan as any).values.steps, 4);
  assert.equal((plan as any).values.prompt, "exact prompt");
  assert.equal((plan as any).values.unet_name, "minimax_h3_fl2va_pruned_int8_convrot.safetensors");
  const serialized = JSON.stringify((plan as any).parameters);
  assert.ok(serialized.length < 5000, "receipt parameters must not embed image bytes");
  assert.match(serialized, /"sha256"/);
  assert.match(serialized, /"selected_backend":"comfyui"/);

  const flValues = resolveValues(flApp, {
    backend: "comfyui", prompt: "exact prompt", first_frame: { bytes: PNG, name: "f.png", type: "image/png" },
    aspect: "16:9 (Widescreen)", megapixels: 0.5, duration: 3, seed: 7, steps: 2,
  } as any);
  const flPlan = resolveRiverFlashExecution(flApp, flValues, (id) => apps.find((row) => row.id === id));
  assert.equal(flPlan?.backend, "comfyui");
  assert.equal((flPlan as any)?.targetAppId, "h3-piflow-flf2v");
  assert.equal((flPlan as any).values.steps, 2);
});

test("H3 can chain native RelayVSR x2 after DWD decode with an upscaled output contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-riverflash-upscale-"));
  const outDir = join(root, "out");
  const models = join(root, "models");
  const base = riverFlashDimensions("16:9 (Widescreen)", 0.1);
  const outputWidth = base.width * 2, outputHeight = base.height * 2;
  const fixture = join(root, "upscaled.mp4");
  const argvPath = join(root, "argv.json");
  const frames = nativeFramesForSeconds(1);
  try {
    writeFakeModels(models);
    makeFixture(fixture, frames, outputWidth, outputHeight);
    const bin = join(root, "fake-rf-cli");
    writeFakeBin(bin, `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_OUT, JSON.stringify(args));
console.log("[tela:progress] stage=block step=0 steps=2 block=50 blocks=50 frames=${frames} width=${base.width} height=${base.height} stage_ms=0.000");
console.log("[tela:perf] cuda_graph=ON(nodes=10,replays=1) enc=1.00s dit=20.00s vae=0.10s total=21.10s peak_vram=21.00GiB");
console.log("[tela:perf] cuda_graph=OFF(single_step) enc=0.00s dit=2.00s vae=3.00s total=5.00s peak_vram=6.00GiB");
console.log("clip i=1/1 out=out.mp4 s=1.0");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
    const values = resolveValues(refApp, {
      backend: "riverflash", prompt: "A short upscaled shot.", aspect: "16:9 (Widescreen)", megapixels: 0.1,
      duration: 1, seed: 42, steps: 2, upscale: "x2", upscale_detail: 0.75, last_frame_export: false,
    } as any);
    const plan = resolveRiverFlashExecution(refApp, { ...values, prompt_enhancer: false } as any, (id) => apps.find((row) => row.id === id));
    assert.equal(plan?.backend, "riverflash");
    assert.equal((plan as any).parameters.upscale, "x2");
    assert.equal((plan as any).parameters.upscale_detail, 0.75);
    assert.equal((plan as any).parameters.output_width, outputWidth);
    assert.equal((plan as any).parameters.output_height, outputHeight);
    await withEnv({
      RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models, RIVERFLASH_SOURCE_DIR: undefined,
      RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_OUTPUT_FIXTURE: fixture }),
      RIVERFLASH_TIMEOUT_MS: "30000",
    }, async () => {
      const history = new History(join(outDir, "history"));
      const entry = history.start(refApp, values);
      const job = await startRiverFlashJob({ app: refApp, plan: plan!, values, entry, outDir });
      const followed = await history.follow(entry, job);
      assert.equal(followed.status, "succeeded", JSON.stringify(followed.error));
      const receipt = await finalizeRiverFlashReceipt({ app: refApp, execution: plan!, values, entry: followed, outDir, nativeJob: job, jobId: job.id });
      assert.equal((receipt?.parameters as any).upscale, "x2");
      assert.equal((receipt?.parameters as any).upscale_detail, 0.75);
      assert.equal((receipt?.timings as any).engine_perf.dit_s, 2);
      assert.equal((receipt?.timings as any).engine_perf_runs.length, 2);
      assert.equal((receipt?.timings as any).engine_perf_runs[0].dit_s, 20);
      assert.equal((receipt?.output as any).metadata.width, outputWidth);
      assert.equal((receipt?.output as any).metadata.height, outputHeight);
      const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
      const flag = (name: string) => argv[argv.indexOf(name) + 1];
      assert.equal(flag("--upscaler"), "relayvsr-x2:detail=0.75");
      assert.equal(flag("--attention-profile"), "v8");
      assert.equal(flag("--size"), `${base.width}x${base.height}`);
      assert.equal(flag("--frames"), String(frames));
      assert.equal(argv.some((item) => item.startsWith("--spark")), false);
      job.dispose();
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standalone RelayVSR uses the RiverFlash native backend by default and keeps explicit ComfyUI", async () => {
  const relay = apps.find((row) => row.id === "relayvsr-upscale")!;
  assert.ok(relay.riverflash);
  assert.equal(relay.inputs.find((row) => row.id === "backend")?.default, "riverflash");
  assert.deepEqual(relay.inputs.find((row) => row.id === "backend")?.options?.map((row) => row.value), ["riverflash", "comfyui"]);
  const root = mkdtempSync(join(tmpdir(), "riverfield-relayvsr-native-"));
  const outDir = join(root, "out");
  const models = join(root, "models");
  const inputFixture = join(root, "input.mp4");
  const outputFixture = join(root, "output.mp4");
  const argvPath = join(root, "argv.json");
  try {
    writeFakeModels(models);
    makeFixture(inputFixture, 4, 128, 128);
    makeFixture(outputFixture, 4, 256, 256);
    const bin = join(root, "fake-rf-cli");
    writeFakeBin(bin, `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_OUT, JSON.stringify(args));
console.log("[tela:progress] stage=block step=0 steps=1 block=30 blocks=30 frames=4 width=256 height=256 stage_ms=0.000");
console.log("[tela:perf] cuda_graph=OFF(single_step) enc=0.00s dit=0.20s vae=0.10s total=0.78s peak_vram=5.05GiB");
console.log("clip i=1/1 guide=input.mp4 out=out.mp4 s=0.816158");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
    const inputBytes = new Uint8Array(readFileSync(inputFixture));
    const raw = { video: { bytes: inputBytes, name: "input.mp4", type: "video/mp4" }, unet_name: "relayvsr_x2_lightx2v_int8_convrot.safetensors",
      vae_name: "relayvsr_flash_vae_x2_fp32.safetensors", detail: 0.6, seed: 42, last_frame_export: false };
    const values = resolveValues(relay, raw as any);
    const plan = resolveRiverFlashExecution(relay, values, (id) => apps.find((row) => row.id === id));
    assert.equal(plan?.backend, "riverflash");
    assert.equal(plan?.profile, "relayvsr-upscale");
    assert.equal((plan as any).parameters.factor, "x2");
    const comfy = resolveRiverFlashExecution(relay, resolveValues(relay, { ...raw, backend: "comfyui" } as any), (id) => apps.find((row) => row.id === id));
    assert.equal(comfy?.backend, "comfyui");
    assert.equal((comfy as any).targetAppId, "relayvsr-upscale");
    assert.throws(() => resolveRiverFlashExecution(relay, resolveValues(relay, { ...raw, unet_name: "relayvsr_x4_int8_convrot.safetensors" } as any), (id) => apps.find((row) => row.id === id)), /RELAY_MODEL_PAIR|same upscale factor/);
    await withEnv({
      RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models, RIVERFLASH_SOURCE_DIR: undefined,
      RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_OUTPUT_FIXTURE: outputFixture }),
      RIVERFLASH_TIMEOUT_MS: "30000",
    }, async () => {
      const history = new History(join(outDir, "history"));
      const entry = history.start(relay, values);
      const job = await startRiverFlashJob({ app: relay, plan: plan!, values, entry, outDir });
      const followed = await history.follow(entry, job);
      assert.equal(followed.status, "succeeded", JSON.stringify(followed.error));
      const receipt = await finalizeRiverFlashReceipt({ app: relay, execution: plan!, values, entry: followed, outDir, nativeJob: job, jobId: job.id });
      assert.equal(receipt?.profile, "relayvsr-upscale");
      assert.equal((receipt?.parameters as any).factor, "x2");
      assert.equal((receipt?.parameters as any).detail, 0.6);
      assert.equal((receipt?.inputs as any).input.metadata.width, 128);
      assert.equal((receipt?.output as any).metadata.width, 256);
      assert.equal((receipt?.output as any).metadata.height, 256);
      assert.equal((receipt?.output as any).metadata.frameCount, 4);
      assert.equal((receipt?.output as any).metadata.audio, true);
      const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
      assert.deepEqual(argv.slice(0, 2), ["render", "-i"]);
      assert.equal(argv[argv.indexOf("--upscaler") + 1], "relayvsr-x2:detail=0.6");
      assert.equal(argv[argv.indexOf("--seed") + 1], "42");
      assert.equal(argv[argv.indexOf("-o") + 1].endsWith("out.mp4"), true);
      assert.equal(argv.includes("--attention-profile"), false);
      job.dispose();
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("RiverFlash readiness reports V8 model files including both DWD adapters, the Plato key and optional RelayVSR pairs", async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-riverflash-readiness-"));
  const models = join(root, "models");
  const bin = join(root, "rf-cli");
  try {
    writeFakeModels(models);
    writeFakeBin(bin, "console.log('fixture');");
    const relay = apps.find((row) => row.id === "relayvsr-upscale")!;
    await withEnv({ RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models, RIVERFLASH_SOURCE_DIR: undefined }, async () => {
      for (const app of [refApp, flApp]) {
        const ready = riverFlashAppReadiness(app);
        assert.equal(ready.ready, true, JSON.stringify(ready));
        assert.equal(ready.backend, "riverflash");
        assert.equal(ready.profile, app.riverflash?.profile);
        assert.equal(ready.models_directory_configured, true);
        assert.equal(ready.models_directory_available, true);
        assert.equal(ready.executable_available, true);
        assert.equal(ready.revision_verified, false);
        assert.equal(ready.revision, RIVERFLASH_PINNED_REVISION);
        assert.equal(ready.pinned_revision, RIVERFLASH_PINNED_REVISION);
        assert.equal(ready.engine_revision, RIVERFLASH_PINNED_REVISION);
        assert.equal(ready.engine_revision_verified, false);
        assert.deepEqual(ready.missing_models, []);
        assert.deepEqual(ready.missing_optional_models, []);
        for (const [dir, file] of H3_MODEL_FILES) {
          const status = ready.models.find((row) => row.relative === `${dir}/${file}`);
          assert.ok(status, `${app.id}: ${dir}/${file} status`);
          assert.equal(status.optional, false);
          assert.equal(status.available, true);
        }
        const plato = ready.models.find((row) => row.relative === "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors");
        assert.ok(plato, JSON.stringify(ready.models));
        assert.equal(plato.bytes, "fixture".length);
        for (const relative of [
          "diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors",
          "vae/relayvsr_flash_vae_x2_fp32.safetensors",
          "diffusion_models/relayvsr_x4_int8_convrot.safetensors",
          "vae/relayvsr_flash_vae_x4_fp32.safetensors",
        ]) {
          const status = ready.models.find((row) => row.relative === relative);
          assert.ok(status?.available && status.optional, relative);
        }
      }

      const relayReady = riverFlashAppReadiness(relay);
      assert.equal(relayReady.ready, true, JSON.stringify(relayReady));
      assert.equal(relayReady.profile, "relayvsr-upscale");
      assert.ok(relayReady.models.some((row) => row.relative === "diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors"
        && !row.optional && row.available));

      // Missing required 4-step adapter blocks readiness for both H3 apps with an actionable list.
      const adapter4 = join(models, "loras", "pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors");
      const adapterBytes = readFileSync(adapter4);
      rmSync(adapter4);
      for (const app of [refApp, flApp]) {
        const missing = riverFlashAppReadiness(app);
        assert.equal(missing.ready, false);
        assert.deepEqual(missing.missing_models, ["loras/pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors"]);
        assert.match(missing.error ?? "", /RIVERFLASH_MODEL_MISSING.*4step/);
      }
      writeFileSync(adapter4, adapterBytes);

      // Missing required Plato key blocks readiness with an actionable list.
      const platoRel = "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors";
      const platoPath = join(models, platoRel);
      rmSync(platoPath);
      const missingPlato = riverFlashAppReadiness(refApp);
      assert.equal(missingPlato.ready, false);
      assert.deepEqual(missingPlato.missing_models, [platoRel]);
      assert.match(missingPlato.error ?? "", /RIVERFLASH_MODEL_MISSING.*plato_keys/);
      assert.equal(missingPlato.models.find((row) => row.relative === platoRel)?.available, false);
      writeFileSync(platoPath, "fixture");

      // Missing optional RelayVSR x4 weights do not block H3 readiness but are reported.
      for (const relative of [
        "diffusion_models/relayvsr_x4_int8_convrot.safetensors",
        "vae/relayvsr_flash_vae_x4_fp32.safetensors",
      ]) rmSync(join(models, relative));
      const noX4 = riverFlashAppReadiness(refApp);
      assert.equal(noX4.ready, true, JSON.stringify(noX4));
      assert.deepEqual(noX4.missing_optional_models, [
        "diffusion_models/relayvsr_x4_int8_convrot.safetensors",
        "vae/relayvsr_flash_vae_x4_fp32.safetensors",
      ]);

      // Plan-specific preflight includes RelayVSR files only when the plan actually chains them.
      const baseRaw = { backend: "riverflash", prompt: "A short shot.", aspect: "16:9 (Widescreen)",
        megapixels: 0.4, duration: 1, seed: 42, steps: 2, upscale: "x2", upscale_detail: 0.75, last_frame_export: false };
      const planX2 = resolveRiverFlashExecution(refApp, resolveValues(refApp, baseRaw as any), (id) => apps.find((row) => row.id === id))!;
      assert.equal(planX2.backend, "riverflash");
      const x2Path = join(models, "diffusion_models", "relayvsr_x2_lightx2v_int8_convrot.safetensors");
      const x2Bytes = readFileSync(x2Path);
      rmSync(x2Path);
      const x2Availability = checkRiverFlashExecutionAvailability(planX2);
      assert.equal(x2Availability.available, false);
      assert.deepEqual(x2Availability.missingModels, ["diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors"]);
      assert.match(x2Availability.configError ?? "", /RIVERFLASH_MODEL_MISSING.*relayvsr_x2_lightx2v/);
      writeFileSync(x2Path, x2Bytes);

      // RelayVSR readiness requires the x2 pair and reports x4 as optional.
      const relayX2Vae = join(models, "vae", "relayvsr_flash_vae_x2_fp32.safetensors");
      const relayX2Bytes = readFileSync(relayX2Vae);
      rmSync(relayX2Vae);
      const relayMissing = riverFlashAppReadiness(relay);
      assert.equal(relayMissing.ready, false);
      assert.deepEqual(relayMissing.missing_models, ["vae/relayvsr_flash_vae_x2_fp32.safetensors"]);
      writeFileSync(relayX2Vae, relayX2Bytes);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("RiverFlash revision mismatch or dirty checkout never fails availability/execution and receipts record the actual HEAD", async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-riverflash-revision-"));
  const outDir = join(root, "out");
  const models = join(root, "models");
  const bin = join(root, "rf-cli");
  const source = join(root, "source");
  const fakeBin = join(root, "fakebin");
  const fixture = join(root, "fixture.mp4");
  const argvPath = join(root, "argv.json");
  const actualHead = "1111111111111111111111111111111111111111";
  const frames = nativeFramesForSeconds(0.25);
  try {
    writeFakeModels(models);
    makeFixture(fixture, frames, 832, 480);
    writeFakeBin(bin, `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_OUT, JSON.stringify(args));
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
    mkdirSync(source, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFakeBin(join(fakeBin, "git"), `
const args = process.argv.slice(2);
if (args.includes("rev-parse")) {
  console.log(process.env.FAKE_GIT_HEAD || "");
} else if (args.includes("status")) {
  console.log(process.env.FAKE_GIT_STATUS || "");
} else {
  process.exit(2);
}
`);
    const raw = { backend: "riverflash", prompt: "A shot.", aspect: "16:9 (Widescreen)", megapixels: 0.4,
      duration: 0.25, seed: 42, steps: 2, last_frame_export: false };
    const values = resolveValues(refApp, raw as any);
    const plan = resolveRiverFlashExecution(refApp, values, (id) => apps.find((row) => row.id === id))!;
    await withEnv({
      RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models, RIVERFLASH_SOURCE_DIR: source,
      RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_OUTPUT_FIXTURE: fixture }),
      RIVERFLASH_TIMEOUT_MS: "30000",
      PATH: `${fakeBin}:${process.env.PATH}`, FAKE_GIT_HEAD: RIVERFLASH_PINNED_REVISION, FAKE_GIT_STATUS: "",
    }, async () => {
      const ok = checkRiverFlashAvailability();
      assert.equal(ok.available, true, ok.configError ?? "");
      assert.equal(ok.revisionVerified, true);
      assert.equal(ok.revision, RIVERFLASH_PINNED_REVISION);
      assert.equal(ok.pinnedRevision, RIVERFLASH_PINNED_REVISION);
      assert.equal(ok.engineRevision, RIVERFLASH_PINNED_REVISION);
      assert.equal(ok.engineRevisionVerified, true);
      const ready = riverFlashAppReadiness(refApp);
      assert.equal(ready.ready, true, JSON.stringify(ready));
      assert.equal(ready.revision_verified, true);
      assert.equal(ready.revision, RIVERFLASH_PINNED_REVISION);
      assert.equal(ready.engine_revision_verified, true);

      // Dirty tracked files: availability/readiness still succeed; actual revision is recorded.
      process.env.FAKE_GIT_STATUS = " M src/engine.cpp";
      const dirty = checkRiverFlashAvailability();
      assert.equal(dirty.available, true, dirty.configError ?? "");
      assert.equal(dirty.revisionVerified, false);
      assert.equal(dirty.revision, RIVERFLASH_PINNED_REVISION);
      assert.match(dirty.revisionDetails ?? "", /uncommitted tracked changes/);
      assert.equal(dirty.configError, undefined);
      const dirtyReady = riverFlashAppReadiness(refApp);
      assert.equal(dirtyReady.ready, true, JSON.stringify(dirtyReady));
      assert.equal(dirtyReady.revision_verified, false);
      assert.equal(dirtyReady.engine_revision_verified, false);

      // HEAD mismatch: execution is not blocked, actual engine HEAD is recorded in the receipt.
      process.env.FAKE_GIT_STATUS = "";
      process.env.FAKE_GIT_HEAD = actualHead;
      const mismatch = checkRiverFlashAvailability();
      assert.equal(mismatch.available, true, mismatch.configError ?? "");
      assert.equal(mismatch.revisionVerified, false);
      assert.equal(mismatch.revision, actualHead);
      assert.equal(mismatch.engineRevision, actualHead);
      assert.equal(mismatch.pinnedRevision, RIVERFLASH_PINNED_REVISION);
      assert.match(mismatch.revisionDetails ?? "", /RIVERFLASH_REVISION_MISMATCH/);
      const info = verifyRiverFlashRevision({ executable: bin, modelsDir: models, sourceDir: source, timeoutMs: 1000, env: {} });
      assert.equal(info.verified, false);
      assert.equal(info.revision, actualHead);
      assert.equal(info.pinnedRevision, RIVERFLASH_PINNED_REVISION);
      assert.match(info.details ?? "", /RIVERFLASH_REVISION_MISMATCH/);

      const mismatchReady = riverFlashAppReadiness(refApp);
      assert.equal(mismatchReady.ready, true, JSON.stringify(mismatchReady));
      assert.equal(mismatchReady.revision, actualHead);
      assert.equal(mismatchReady.revision_verified, false);
      const history = new History(join(outDir, "history"));
      const entry = history.start(refApp, values);
      const job = await startRiverFlashJob({ app: refApp, plan: plan as any, values, entry, outDir });
      const followed = await history.follow(entry, job);
      assert.equal(followed.status, "succeeded", JSON.stringify(followed.error));
      const receipt = await finalizeRiverFlashReceipt({ app: refApp, execution: plan as any, values, entry: followed, outDir, nativeJob: job, jobId: job.id });
      assert.ok(receipt);
      assert.equal((receipt as any).engine_revision, actualHead);
      assert.equal((receipt as any).pinned_revision, RIVERFLASH_PINNED_REVISION);
      assert.equal((receipt as any).engine_revision_verified, false);
      assert.equal((receipt as any).engine_revision_source, "git");
      assert.match((receipt as any).engine_revision_details, /RIVERFLASH_REVISION_MISMATCH/);
      job.dispose();
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function missing() { return join(tmpdir(), `missing-rf-cli-${process.pid}-${Math.random().toString(16).slice(2)}`); }
