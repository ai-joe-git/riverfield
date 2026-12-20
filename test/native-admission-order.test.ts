// Native RiverFlash admission ordering regression: the reclaimable ComfyUI release must happen
// BEFORE the admission gate (cached ComfyUI models must never block a native job), and the
// native job must be admitted against its own configuration-derived estimate — never the legacy
// ComfyUI H3 memory floor.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { nativeFramesForSeconds } from "../server/riverflash-backend.ts";

const MODEL_FILES = [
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

test("native RiverFlash reclaims ComfyUI before admission and is admitted against its own estimate", { timeout: 90_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-native-order-"));
  const out = join(root, "out");
  const models = join(root, "models");
  const bin = join(root, "fake-rf-cli");
  const fixture = join(root, "fixture.mp4");
  const argvPath = join(root, "argv.json");
  const frames = nativeFramesForSeconds(0.25);
  for (const relative of MODEL_FILES) {
    const path = join(models, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "fixture");
  }
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=928x544:r=24:d=2",
    "-f", "lavfi", "-i", "sine=f=440:sample_rate=32000:d=2", "-frames:v", String(frames),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac", "-shortest", fixture], { timeout: 30_000 });
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV_OUT, JSON.stringify(args));
console.log("clip i=1/1 out=out.mp4 s=0.5");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
  chmodSync(bin, 0o755);
  const port = 39000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  // The recording gateway stub: the event ORDER is the regression under test — the reclaimable
  // ComfyUI release must be recorded before the admission gate of a native job.
  const events: string[] = [];
  const admissionQueries: URLSearchParams[] = [];
  const gateway = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    if (url.pathname === "/riverfield/release") {
      events.push("release");
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ released: true })); return;
    }
    if (url.pathname === "/riverfield/admission") {
      events.push("admission");
      admissionQueries.push(url.searchParams);
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); return;
    }
    res.writeHead(404, { "content-type": "application/json" }); res.end("{}");
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as any).port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
    RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0", RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0",
    RIVERFIELD_PROMPT_COMPILER: "0", RIVERFIELD_INTERNAL_SECRET: "native-order-secret",
    COMFY_BASE_URL: gatewayUrl, RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models,
    RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_OUTPUT_FIXTURE: fixture }) };
  delete env.RIVERFLASH_SOURCE_DIR;
  delete env.RIVERFLASH_TIMEOUT_MS;
  delete env.RIVERFIELD_PUBLIC_URL;
  let server: ReturnType<typeof spawn> | undefined;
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

    const prompt = "subject_definitions: the exact typed GUI prompt without any envelope. summary: raw manual prompt <d>[English] Keep this exactly!</d> not_a_v8_envelope: true";
    const form = new FormData();
    form.append("backend", "riverflash");
    form.append("prompt", prompt);
    form.append("aspect", "16:9 (Widescreen)");
    form.append("megapixels", "0.5");
    form.append("duration", "0.25");
    form.append("steps", "2");
    form.append("seed", "42");
    const submitted = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, { method: "POST", body: form });
    const accepted = await submitted.json() as any;
    assert.equal(submitted.status, 202, JSON.stringify(accepted));
    let entry: any;
    for (let attempt = 0; attempt < 800; attempt += 1) {
      entry = await (await fetch(`${base}/api/history/${encodeURIComponent(accepted.id)}`)).json();
      if (entry.receipt || ["failed", "canceled", "expired", "lost"].includes(entry.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(entry.status, "succeeded", JSON.stringify({ error: entry.error ?? entry, log }));

    // The reclaiming release happened, and it happened BEFORE the admission gate.
    const releaseIndex = events.indexOf("release");
    const admissionIndex = events.indexOf("admission");
    assert.ok(releaseIndex >= 0, `the ComfyUI release was requested: ${events.join(", ")}`);
    assert.ok(admissionIndex >= 0, `the native admission gate was consulted: ${events.join(", ")}`);
    assert.ok(releaseIndex < admissionIndex,
      `the reclaimable ComfyUI release must precede native admission, got: ${events.join(", ")}`);
    // The native job was admitted against its own configuration-derived estimate — never the
    // legacy ComfyUI H3 floor, and never without the estimate for the gateway's diagnostic log.
    const query = admissionQueries[0];
    assert.equal(query.get("app"), "h3-fl2va-riverflash");
    assert.equal(query.get("native"), "1");
    const required = Number(query.get("native_required_mb"));
    // This tiny configuration (0.5 MP, 22 frames) sits below the engine's measured class, so the
    // configuration-derived estimate is governed by the 22.24 GiB measurement + the 8 GiB reserve
    // — never by the legacy 101417 MiB ComfyUI H3 floor that blocked job 20261220-135533457-0182.
    assert.equal(required, 8192 + 22774);
    assert.ok(required < 101417, "the native estimate must not be the legacy ComfyUI H3 floor");
    const components = JSON.parse(query.get("native_components") ?? "{}");
    assert.equal(components.peak_stage, "denoise");
    assert.ok(components.host_reserve_mb >= 0 && Number.isInteger(components.measured_peak_mb));
  } finally {
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    gateway.closeAllConnections?.();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
