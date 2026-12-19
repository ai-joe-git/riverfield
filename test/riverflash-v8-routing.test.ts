import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { nativeFramesForSeconds } from "../server/riverflash-backend.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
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

test("manual GUI RiverFlash run bypasses SuperPrompt and submits the typed prompt byte-for-byte; MCP marker requires the V8 compiler", { timeout: 45_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-rf-gui-"));
  const out = join(root, "out");
  const models = join(root, "models");
  const bin = join(root, "fake-rf-cli");
  const fixture = join(root, "fixture.mp4");
  const argvPath = join(root, "argv.json");
  const promptPath = join(root, "prompt.txt");
  const frames = nativeFramesForSeconds(0.25); // 22 frames, 928x544 default at 0.5 MP 16:9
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
const p = args[args.indexOf("--prompt") + 1];
if (p && p.startsWith("@")) fs.copyFileSync(p.slice(1), process.env.FAKE_PROMPT_OUT);
console.log("clip i=1/1 out=out.mp4 s=0.5");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
  chmodSync(bin, 0o755);
  const port = 37000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const gateway = createServer((req, res) => {
    if (req.url?.startsWith("/riverfield/admission")) { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); return; }
    if (req.url?.startsWith("/riverfield/release")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ released: true })); return; }
    res.writeHead(404, { "content-type": "application/json" }); res.end("{}");
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as any).port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
    RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0", RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0",
    RIVERFIELD_PROMPT_COMPILER: "0", RIVERFIELD_INTERNAL_SECRET: "routing-test-secret",
    COMFY_BASE_URL: gatewayUrl, RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models,
    RIVERFLASH_ENV: JSON.stringify({ FAKE_ARGV_OUT: argvPath, FAKE_PROMPT_OUT: promptPath, FAKE_OUTPUT_FIXTURE: fixture }) };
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

    // Manual GUI: no MCP marker. Compiler is disabled, proving it is never invoked; the raw typed
    // H3-looking prompt reaches rf_cli byte-for-byte with no guard/rewrite and no compilation.
    const prompt = "subject_definitions: <Subject 1> is the exact typed GUI prompt without any envelope. summary: raw manual prompt <d>[English] Keep this exactly!</d> not_a_v8_envelope: true";
    const form = new FormData();
    form.append("backend", "riverflash");
    form.append("prompt", prompt);
    form.append("first_frame", new Blob([PNG], { type: "image/png" }), "first.png");
    form.append("aspect", "16:9 (Widescreen)");
    form.append("megapixels", "0.5");
    form.append("duration", "0.25");
    form.append("steps", "2");
    form.append("seed", "42");
    const submitted = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, { method: "POST", body: form });
    const accepted = await submitted.json() as any;
    assert.equal(submitted.status, 202, JSON.stringify(accepted));
    let entry: any;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const res = await fetch(`${base}/api/history/${encodeURIComponent(accepted.id)}`);
      entry = await res.json();
      if (entry.receipt || ["failed", "canceled", "succeeded"].includes(entry.status) && attempt > 5) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(entry.status, "succeeded", JSON.stringify({ error: entry.error ?? entry, log }));
    assert.equal(entry.values.prompt, prompt, "typed GUI prompt stored unchanged");
    assert.equal(readFileSync(promptPath, "utf8"), prompt, "typed GUI prompt reaches rf_cli byte-for-byte");
    assert.equal(entry.compilation ?? null, null, "manual GUI never invokes SuperPrompt compilation");
    assert.equal(entry.receipt.compilation ?? null, null, "receipt has no compilation for manual GUI");
    assert.equal(entry.receipt.engine, "riverflash");
    assert.equal(entry.receipt.inputs.prompt_sha256, (await import("node:crypto")).createHash("sha256").update(prompt).digest("hex"));
    const argv = JSON.parse(readFileSync(argvPath, "utf8")) as string[];
    assert.equal(argv[argv.indexOf("--attention-profile") + 1], "v8");
    assert.match(argv[argv.indexOf("--first-frame") + 1], /first_frame\.png$/);
    assert.equal(argv.includes("--ref"), false);

    // MCP/execution-only marker: the compiler path is required. With the compiler disabled the
    // server rejects with PROMPT_COMPILER_UNAVAILABLE instead of running the typed prompt direct.
    const mcpForm = new FormData();
    mcpForm.append("backend", "riverflash");
    mcpForm.append("aspect", "16:9 (Widescreen)");
    mcpForm.append("megapixels", "0.5");
    mcpForm.append("duration", "0.25");
    mcpForm.append("steps", "2");
    mcpForm.append("seed", "42");
    mcpForm.append("__riverfield_execution_only", "1");
    mcpForm.append("__riverfield_prompt_b64", Buffer.from("A plain creative brief for the V8 SuperPrompt compiler.", "utf8").toString("base64"));
    const mcpRes = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, {
      method: "POST", headers: { "x-riverfield-internal": "routing-test-secret", "x-riverfield-mcp": "1" }, body: mcpForm,
    });
    const mcpBody = await mcpRes.json() as any;
    assert.equal(mcpRes.status, 503, JSON.stringify(mcpBody));
    assert.equal(mcpBody.code, "PROMPT_COMPILER_UNAVAILABLE", JSON.stringify(mcpBody));
  } finally {
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    gateway.closeAllConnections?.();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
