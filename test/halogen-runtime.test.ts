import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildHalogenRunArgs, locateHalogenPreset, readHgnModelId, readHalogenLaunchConfig,
  verifyHalogenIdentity, gttReleaseVerified, HALOGEN_TARGET_MODEL_ID, HALOGEN_TARGET_PRESET,
  type HalogenLaunchConfig,
} from "../server/halogen-runtime.ts";

const config: HalogenLaunchConfig = {
  engine: "podman",
  image: "ghcr.io/peonist-ai/halogen-flash-server:0.23.1",
  runtimeVersion: "0.23.1",
  container: "riverfield-halogen-flash",
  apiBase: "http://127.0.0.1:8731",
  hostPort: 8731,
  modelDir: "/home/zardoz/BlackRiver-Halogen/models",
  profile: "1m",
  context: 1_048_576,
  prefillMaxTok: 8192,
  kv8: true,
  vision: true,
  weightsLock: true,
  init: true,
  checkpointVariant: HALOGEN_TARGET_PRESET,
  checkpointRel: `presets/${HALOGEN_TARGET_PRESET}-abc/${HALOGEN_TARGET_PRESET}.hgn`,
  ngramRel: `presets/${HALOGEN_TARGET_PRESET}-abc/qwen4-35b-a3b-iq4nl-ngram.hgn`,
  tokenizerRel: `presets/${HALOGEN_TARGET_PRESET}-abc/tokenizer`,
  visionRel: `presets/${HALOGEN_TARGET_PRESET}-abc/qwen4-35b-a3b-vision.hgn`,
  modelId: HALOGEN_TARGET_MODEL_ID,
  checkpointModelId: "qwen4-35b-a3b-ht4-abliterated",
  sourceConfig: "/tmp/owned-launch.json",
};

test("the Riverfield container uses the exact optimized Halogen launch profile", () => {
  const args = buildHalogenRunArgs(config);
  const line = args.join(" ");
  assert.deepEqual(args.slice(0, 3), ["run", "-d", "--pull=never"]);
  assert.match(line, /--name riverfield-halogen-flash/);
  assert.match(line, /-p 127\.0\.0\.1:8731:8731/);
  assert.match(line, /--device \/dev\/kfd --device \/dev\/dri/);
  assert.match(line, /--group-add keep-groups/);
  assert.match(line, /--init/);
  assert.match(line, /HALOGEN_CTX=1048576/);
  assert.match(line, /HALOGEN_KV8=1/);
  assert.match(line, /HALOGEN_WEIGHTS_LOCK=1/);
  assert.match(line, /HALOGEN_KV_SLOTS=1/);
  assert.match(line, /HALOGEN_KV_POOL_POSITIONS=1048576/);
  assert.match(line, /HALOGEN_MAX_TOK=8192/);
  assert.match(line, /HALOGEN_DRAFTER_DEFAULT=1/);
  assert.match(line, /HALOGEN_PROMPT_CACHE=2/);
  assert.match(line, /HALOGEN_VISION_TOWER=\/models\/presets\//);
  assert.match(line, /HALOGEN_MODEL_ID=qwen4-35b-a3b-abliterated/);
  assert.match(line, /HALOGEN_CK_OVERLAY=none/);
  assert.doesNotMatch(line, /HALOGEN_ROPE_YARN/);
  assert.match(line, /-v \/home\/zardoz\/BlackRiver-Halogen\/models:\/models:ro/);
  assert.equal(args.at(-1), config.image);
});

test("model identity requires the target id, 1M context, 8-bit KV and vision", () => {
  const health = { status: "ok", model: HALOGEN_TARGET_MODEL_ID, context: 1_048_576, engine: { responds: true },
    slots: 1, kv_cache: "8-bit", vision: { enabled: true }, checkpoint_format: "hgn", drafter_default: "mtp" };
  const models = { data: [{ id: HALOGEN_TARGET_MODEL_ID, architecture: { input_modalities: ["text", "image"] } }] };
  assert.deepEqual(verifyHalogenIdentity(health, models, config), { ok: true, reasons: [], model: HALOGEN_TARGET_MODEL_ID });
  assert.match(verifyHalogenIdentity({ ...health, context: 262_144 }, models, config).reasons.join(" "), /context/);
  assert.match(verifyHalogenIdentity({ ...health, model: "other" }, { data: [{ id: "other" }] }, config).reasons.join(" "), /served model/);
  assert.match(verifyHalogenIdentity({ ...health, vision: false }, { data: [{ id: HALOGEN_TARGET_MODEL_ID, architecture: { input_modalities: ["text"] } }] }, config).reasons.join(" "), /vision/);
  assert.match(verifyHalogenIdentity({ ...health, kv_cache: "bf16" }, models, config).reasons.join(" "), /KV cache/);
});

test("the launch selection is read from BlackRiver without rewriting it", () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-halogen-config-"));
  try {
    const models = join(root, "models");
    const preset = join(models, "presets", `${HALOGEN_TARGET_PRESET}-abc123456789`);
    mkdirSync(join(preset, "tokenizer"), { recursive: true });
    const header = Buffer.alloc(104);
    header.write("HGN1", 0, "ascii");
    header.write("qwen4-35b-a3b-ht4-abliterated", 40, "utf8");
    writeFileSync(join(preset, `${HALOGEN_TARGET_PRESET}.hgn`), header);
    writeFileSync(join(preset, "qwen4-35b-a3b-iq4nl-ngram.hgn"), "ngram");
    writeFileSync(join(preset, "qwen4-35b-a3b-vision.hgn"), "vision");
    writeFileSync(join(root, "owned-launch.json"), JSON.stringify({
      engine: "podman",
      config: { profile: "1m", prefillMaxTok: 8192, vision: true, image: config.image, runtimeVersion: "0.23.1",
        weights: { checkpointVariant: HALOGEN_TARGET_PRESET, kv8: true, draftChoice: "default", ggufPath: "" } },
    }));
    assert.equal(readHgnModelId(join(preset, `${HALOGEN_TARGET_PRESET}.hgn`)), "qwen4-35b-a3b-ht4-abliterated");
    const located = locateHalogenPreset(models, HALOGEN_TARGET_PRESET);
    assert.equal(located.checkpoint, join(preset, `${HALOGEN_TARGET_PRESET}.hgn`));
    assert.equal(located.tokenizer, join(preset, "tokenizer"));
    const read = readHalogenLaunchConfig({ root, env: { ...process.env, RIVERFIELD_HALOGEN_MODEL_DIR: models } });
    assert.equal(read.modelId, HALOGEN_TARGET_MODEL_ID);
    assert.equal(read.checkpointModelId, "qwen4-35b-a3b-ht4-abliterated");
    assert.equal(read.image, config.image);
    assert.equal(read.kv8, true);
    assert.equal(read.vision, true);
    assert.equal(read.weightsLock, true);
    assert.match(read.checkpointRel, new RegExp(`^presets/${HALOGEN_TARGET_PRESET}-abc123456789/`));
    assert.match(read.tokenizerRel, /\/tokenizer$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GPU release telemetry fails closed when a sample is missing", () => {
  assert.equal(gttReleaseVerified(20_000, 10_000, null), true);
  assert.equal(gttReleaseVerified(20_000, 1_500, 1_000), true);
  assert.equal(gttReleaseVerified(20_000, 19_000, null), false);
  assert.equal(gttReleaseVerified(null, 10_000, null), false);
  assert.equal(gttReleaseVerified(20_000, null, null), false);
  assert.equal(gttReleaseVerified(20_000, 19_000, null), false);
});
