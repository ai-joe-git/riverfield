import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

function writeFakeModels(root: string) {
  const files = [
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
  for (const relative of files) {
    const path = join(root, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "fixture");
  }
}

test("workflows reports live RiverFlash model readiness and missing-model preflight never creates a production", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-rf-readiness-api-"));
  const out = join(root, "out");
  const models = join(root, "models");
  const bin = join(root, "fake-rf-cli");
  writeFakeModels(models);
  writeFileSync(bin, "#!/bin/sh\nexit 1\n");
  chmodSync(bin, 0o755);
  const port = 36000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
    RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0", RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0",
    COMFY_BASE_URL: "http://127.0.0.1:1", RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models };
  delete env.RIVERFLASH_SOURCE_DIR;
  delete env.RIVERFLASH_ENV;
  delete env.RIVERFLASH_TIMEOUT_MS;
  delete env.RIVERFIELD_PUBLIC_URL;
  let server: ReturnType<typeof spawn> | undefined;
  let client: StudioMcp | undefined;
  let log = "";
  try {
    server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts"], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout!.on("data", (data) => log += data);
    server.stderr!.on("data", (data) => log += data);
    for (let attempt = 0; !log.includes("riverfield on") && attempt < 400; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(log, /riverfield on/);
    client = new StudioMcp(base + "/mcp");
    const call = async (name: string, args: Record<string, unknown>) => resultData(await client!.call(name, args));

    const rf = (await call("workflows", { workflow_id: "h3-ref2va-riverflash" })).workflows[0];
    assert.equal(rf.ready, true, JSON.stringify(rf));
    assert.equal(rf.runnable, true);
    assert.equal(rf.prompt_input, "prompt");
    assert.equal(rf.prompt_input_role, "creative_brief");
    assert.equal(rf.compiler_readiness, "ready");
    assert.match(rf.prompting, /plain creative brief/);
    assert.match(rf.prompting, /mandatory V8 SuperPrompt compiler/);
    assert.match(rf.prompting, /Compiler ready/);
    const h3Model = rf.models.find((row: any) => row.name === "minimax_h3_fl2va_pruned_int8_convrot.safetensors");
    assert.equal(h3Model.local, true);
    assert.equal(h3Model.available, true);
    assert.equal(h3Model.required, true);
    const fl2va = (await call("workflows", { workflow_id: "h3-fl2va-riverflash" })).workflows[0];
    assert.equal(fl2va.ready, true, JSON.stringify(fl2va));
    assert.equal(fl2va.prompt_input_role, "creative_brief");
    assert.equal(fl2va.backend.profile, "h3-fl2va-dwd2step-v8");
    assert.ok(fl2va.inputs.some((row: any) => row.id === "first_frame" && row.type === "image"));
    assert.ok(fl2va.inputs.some((row: any) => row.id === "last_frame" && row.type === "image"));
    assert.equal(fl2va.inputs.some((row: any) => /^image\d+$/.test(row.id)), false);
    const relayX2 = rf.models.find((row: any) => row.name === "relayvsr_x2_lightx2v_int8_convrot.safetensors");
    assert.equal(relayX2.optional, true);
    assert.equal(relayX2.local, true);
    assert.equal(relayX2.available, true);
    const availability = rf.backend.availability;
    assert.equal(availability.ready, true);
    assert.equal(availability.profile, "h3-ref2va-dwd2step-spark");
    assert.equal(availability.executable_available, true);
    assert.equal(availability.models_directory_configured, true);
    assert.equal(availability.models_directory_available, true);
    assert.equal(availability.revision_verified, false);
    assert.match(availability.revision_details, /RIVERFLASH_SOURCE_DIR is not configured/);
    assert.equal(availability.revision, "9328cb11c9375cc0cd672e8f89beb0a2edfd6232");
    assert.equal(availability.pinned_revision, "9328cb11c9375cc0cd672e8f89beb0a2edfd6232");
    assert.equal(availability.engine_revision, "9328cb11c9375cc0cd672e8f89beb0a2edfd6232");
    assert.equal(availability.engine_revision_verified, false);
    assert.deepEqual(availability.missing_models, []);
    assert.deepEqual(availability.missing_optional_models, []);
    const plato = availability.models.find((row: any) => row.relative === "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors");
    assert.ok(plato, JSON.stringify(availability.models));
    assert.equal(plato.optional, false);
    assert.equal(plato.available, true);
    assert.ok(plato.bytes > 0);

    const relay = (await call("workflows", { workflow_id: "relayvsr-upscale" })).workflows[0];
    assert.equal(relay.ready, true, JSON.stringify(relay));
    assert.equal(relay.prompt_input, null);
    assert.match(relay.prompting, /no prompt input/);
    assert.equal(relay.backend.availability.ready, true);
    assert.deepEqual(relay.backend.availability.missing_models, []);

    // Removing an optional x2 pair makes it visibly unavailable without blocking base H3 readiness.
    const x2Diffusion = "diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors";
    rmSync(join(models, x2Diffusion));
    const afterX2 = (await call("workflows", { workflow_id: "h3-ref2va-riverflash" })).workflows[0];
    assert.equal(afterX2.ready, true);
    const x2Status = afterX2.models.find((row: any) => row.name === "relayvsr_x2_lightx2v_int8_convrot.safetensors");
    assert.equal(x2Status.local, false);
    assert.equal(x2Status.available, false);
    assert.deepEqual(afterX2.backend.availability.missing_models, []);
    assert.deepEqual(afterX2.backend.availability.missing_optional_models, [x2Diffusion]);

    const relayAfterX2 = (await call("workflows", { workflow_id: "relayvsr-upscale" })).workflows[0];
    assert.equal(relayAfterX2.ready, false);
    assert.deepEqual(relayAfterX2.backend.availability.missing_models, [x2Diffusion]);

    // A plan that needs the missing x2 weights fails preflight with an actionable 503, before any production scope exists.
    const missingX2Plan = await client.call("run_workflow", {
      workflow_id: "h3-ref2va-riverflash",
      prompt: "A quiet empty room at night, camera slowly pushes in. No people appear and nobody speaks.",
      workflow_parameters: { backend: "riverflash", aspect: "16:9 (Widescreen)", megapixels: 0.4, duration: 1, seed: 42,
        upscale: "x2", upscale_detail: 0.75 },
      production: { production_id: "missing-model-production", episode_id: "missing-model-episode",
        production_title: "Missing Model Production", episode_title: "Missing Model Episode", label: "Shot", category: "renders" },
      request_id: "missing-model-request",
    });
    assert.equal(missingX2Plan.isError, true);
    const missingX2Data = resultData(missingX2Plan);
    assert.equal(missingX2Data.status, 503, JSON.stringify(missingX2Data));
    assert.equal(missingX2Data.code, "RIVERFLASH_MODEL_MISSING");
    assert.equal(missingX2Data.backend, "riverflash");
    assert.deepEqual(missingX2Data.missing_models, [x2Diffusion]);
    assert.match(missingX2Data.error, /RIVERFLASH_MODEL_MISSING.*relayvsr_x2_lightx2v/);
    assert.equal(existsSync(join(out, "productions", "missing-model-production")), false,
      "missing model preflight must not auto-create the production");
    const readOnly = await fetch(base + "/api/productions/missing-model-production");
    assert.equal(readOnly.status, 400);
    assert.equal((await readOnly.json() as any).code, "UNKNOWN_PRODUCTION");

    // Removing the required Plato key flips H3 readiness to false and blocks even base H3 execution.
    const platoFile = "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors";
    rmSync(join(models, platoFile));
    const missingPlato = (await call("workflows", { workflow_id: "h3-ref2va-riverflash" })).workflows[0];
    assert.equal(missingPlato.ready, false);
    assert.equal(missingPlato.backend.availability.ready, false);
    assert.deepEqual(missingPlato.backend.availability.missing_models, [platoFile]);
    assert.deepEqual(missingPlato.backend.availability.missing_optional_models, [x2Diffusion]);
    assert.match(missingPlato.backend.availability.error, /RIVERFLASH_MODEL_MISSING.*plato_keys/);
    assert.equal(missingPlato.backend.availability.models.find((row: any) => row.relative === platoFile).available, false);

    const missingPlatoPlan = await client.call("run_workflow", {
      workflow_id: "h3-ref2va-riverflash",
      prompt: "A quiet empty room at night, camera slowly pushes in. No people appear and nobody speaks.",
      workflow_parameters: { backend: "riverflash", aspect: "16:9 (Widescreen)", megapixels: 0.4, duration: 1, seed: 42 },
      production: { production_id: "missing-plato-production", label: "Shot", category: "renders" },
      request_id: "missing-plato-request",
    });
    assert.equal(missingPlatoPlan.isError, true);
    const missingPlatoData = resultData(missingPlatoPlan);
    assert.equal(missingPlatoData.status, 503, JSON.stringify(missingPlatoData));
    assert.equal(missingPlatoData.code, "RIVERFLASH_MODEL_MISSING");
    assert.deepEqual(missingPlatoData.missing_models, [platoFile]);
    assert.equal(existsSync(join(out, "productions", "missing-plato-production")), false);
  } finally {
    await client?.close();
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    rmSync(root, { recursive: true, force: true });
  }
});
