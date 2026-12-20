import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { nativeFramesForSeconds } from "../server/riverflash-backend.ts";
import { H3_ORIGINAL_SYSTEM_PROMPT_SHARED, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256 } from "../server/superprompt-guides.ts";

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

test("manual GUI RiverFlash run bypasses SuperPrompt and submits the typed prompt byte-for-byte; the toggle is the only compile gate: MCP without it stays direct on native apps, legacy apps keep the mandatory V8 flow", { timeout: 60_000 }, async () => {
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
    let receiptGrace = false;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const res = await fetch(`${base}/api/history/${encodeURIComponent(accepted.id)}`);
      entry = await res.json();
      if (entry.receipt) break;
      if (!receiptGrace && ["failed", "canceled", "succeeded"].includes(entry.status) && attempt > 5) {
        // The generation receipt is finalized immediately after the job ends; never race the
        // status transition, give the receipt a moment instead.
        receiptGrace = true;
        for (let grace = 0; grace < 120; grace += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          entry = await (await fetch(`${base}/api/history/${encodeURIComponent(accepted.id)}`)).json();
          if (entry.receipt) break;
        }
        if (entry.receipt) break;
      }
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

    // MCP/execution-only marker on a native app WITHOUT the toggle: the SuperPrompt toggle is the
    // only compile gate, so the submission takes the direct native path — the typed prompt reaches
    // rf_cli byte-for-byte, exactly like the manual GUI form.
    const mcpPrompt = "subject_definitions: the exact MCP direct prompt without any compilation. summary: raw prompt through the trusted MCP transport.";
    const mcpForm = new FormData();
    mcpForm.append("backend", "riverflash");
    mcpForm.append("aspect", "16:9 (Widescreen)");
    mcpForm.append("megapixels", "0.5");
    mcpForm.append("duration", "0.25");
    mcpForm.append("steps", "2");
    mcpForm.append("seed", "42");
    mcpForm.append("__riverfield_execution_only", "1");
    mcpForm.append("__riverfield_prompt_b64", Buffer.from(mcpPrompt, "utf8").toString("base64"));
    const mcpRes = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, {
      method: "POST", headers: { "x-riverfield-internal": "routing-test-secret", "x-riverfield-mcp": "1" }, body: mcpForm,
    });
    const mcpBody = await mcpRes.json() as any;
    assert.equal(mcpRes.status, 202, JSON.stringify(mcpBody));
    let mcpEntry: any;
    for (let attempt = 0; attempt < 800; attempt += 1) {
      mcpEntry = await (await fetch(`${base}/api/history/${encodeURIComponent(mcpBody.id)}`)).json();
      if (["succeeded", "failed", "canceled", "expired", "lost"].includes(mcpEntry.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(mcpEntry.status, "succeeded", JSON.stringify({ error: mcpEntry.error ?? mcpEntry, log }));
    assert.equal(readFileSync(promptPath, "utf8"), mcpPrompt, "the MCP direct submission reaches rf_cli byte-for-byte");
    assert.equal(mcpEntry.compilation ?? null, null, "MCP without the toggle never compiles on a native app");

    // The legacy mandatory V8 SuperPrompt flow still applies to the other H3 apps: an MCP
    // execution-only submission there requires the compiler (disabled here -> 503).
    const legacyForm = new FormData();
    legacyForm.append("__riverfield_execution_only", "1");
    legacyForm.append("__riverfield_prompt_b64", Buffer.from("A plain creative brief for the legacy V8 SuperPrompt flow.", "utf8").toString("base64"));
    const legacyRes = await fetch(`${base}/api/apps/h3-dwd-t2v/run`, {
      method: "POST", headers: { "x-riverfield-internal": "routing-test-secret", "x-riverfield-mcp": "1" }, body: legacyForm,
    });
    const legacyBody = await legacyRes.json() as any;
    assert.equal(legacyRes.status, 503, JSON.stringify(legacyBody));
    assert.equal(legacyBody.code, "PROMPT_COMPILER_UNAVAILABLE", JSON.stringify(legacyBody));
  } finally {
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    gateway.closeAllConnections?.();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

// One 60 s production with four 15 s segments through explicit Prompt Generator production: the
// manual SimplePromptBatcher inputs (shared prepend + four ordered scene briefs + shared append),
// FOUR independent original Prompt Generator generations with the authoritative original system
// prompt (the supplied shared TXT file) sent byte-for-byte under the manual generation parameters,
// four ordered native
// RiverFlash executions (362 frames each on the exact V8 grid) and ONE lossless final assembly.
const PRODUCTION_PREPEND = "Hand-painted animated short in cool rainy blue and warm amber; Elias, a tired man in a green coat, is the only character; the rainy mountain platform and the slow regional train are the environments; steady rain and a sparse restrained piano motive are the sound direction.";
const PRODUCTION_APPEND = "Steady rain throughout; a single restrained piano motive carried across the four segments.";
const PRODUCTION_SEGMENT_BRIEFS = [
  "Segment one: Elias waits on the rainy platform as the last train approaches, saying the line given in the brief.",
  "Segment two: Elias boards the slow train; the rain eases against the windows as he travels.",
  "Segment three: mountains pass the window in quiet silence while Elias reflects on the journey.",
  "Segment four: Elias steps onto the platform at last and the story resolves with the closing line given in the brief.",
];
// The original SimplePromptBatcher node semantics, computed independently of the shipped
// stitcher: prepend + ", " + brief + ", " + append for every ordered brief.
const PRODUCTION_COMBINED = PRODUCTION_SEGMENT_BRIEFS.map(
  (brief) => `${PRODUCTION_PREPEND}, ${brief}, ${PRODUCTION_APPEND}`);
// What the original Prompt Generator returns per segment: the native H3 prompt itself (T2VA form).
const PRODUCTION_NATIVE_PROMPTS = PRODUCTION_SEGMENT_BRIEFS.map((_, index) =>
  `integrated_multimodal_description: [Shot 1] Native H3 prompt for segment ${index + 1}, written from the combined brief. overall_soundscape: Steady gentle rain on the platform fading to a train rumble. non_diegetic_music: A sparse restrained piano motive carried across the four segments.`);

test("Explicit Prompt Generator production: one 60s production from manual batcher inputs, four independent generations with the workflow's own system prompt byte-for-byte, four ordered 15s native segments and one assembled film", { timeout: 240_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "riverfield-rf-prod-"));
  const out = join(root, "out");
  const models = join(root, "models");
  const bin = join(root, "fake-rf-cli");
  const compilerModel = join(root, "compiler-model.safetensors");
  const segmentFixture = join(root, "segment.mp4");
  const callsPath = join(root, "rf-calls.jsonl");
  writeFileSync(compilerModel, "fixture");
  const frames = nativeFramesForSeconds(15); // 362 frames, 928x544 at 0.5 MP 16:9
  assert.equal(frames, 362);
  for (const relative of MODEL_FILES) {
    const path = join(models, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "fixture");
  }
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=928x544:r=24:d=15.0834",
    "-f", "lavfi", "-i", "sine=f=440:sample_rate=32000:d=15.0834", "-frames:v", String(frames),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac", "-shortest", segmentFixture], { timeout: 60_000 });
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const p = args[args.indexOf("--prompt") + 1];
const prompt = p && p.startsWith("@") ? fs.readFileSync(p.slice(1), "utf8") : null;
fs.appendFileSync(process.env.FAKE_CALLS_OUT, JSON.stringify({ args, prompt }) + "\\n");
console.log("clip i=1/1 out=out.mp4 s=0.5");
fs.copyFileSync(process.env.FAKE_OUTPUT_FIXTURE, args[args.indexOf("-o") + 1]);
`);
  chmodSync(bin, 0o755);
  const port = 38000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const compilerSubmissions: Array<{ system_prompt: string | null; user_prompt: string | null; max_length: unknown }> = [];
  // Ordered gateway events, to prove the compiler model is released before the first native
  // segment asks for admission (the GPU-handoff regression fix).
  const backendEvents: string[] = [];
  const jobs = new Map<string, Record<string, unknown>>();
  // Per-job text output: every Prompt Generator job returns its own native H3 prompt.
  const jobOutputs = new Map<string, string>();
  let generatorCallIndex = 0;
  const backend = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    try { appendFileSync(join(root, "backend-requests.log"), `${req.method} ${req.url}\n`); } catch { /* diagnostic */ }
    if (req.method === "POST" && url.pathname === "/api/v2/jobs") backendEvents.push("compile-submit");
    if (req.method === "POST" && url.pathname === "/riverfield/release") backendEvents.push("release");
    if (req.method === "GET" && url.pathname === "/riverfield/admission") backendEvents.push("admission");
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : (body as string));
    };
    if (url.pathname === "/riverfield/admission") return send(200, {});
    if (url.pathname === "/riverfield/release") return send(200, { released: true });
    if (url.pathname === "/riverfield/prepare") return send(200, { freed: false });
    // The SDK reads committed outputs through the asset content endpoint.
    if (/^\/api\/v2\/assets\/[^/]+\/content$/.test(url.pathname)) {
      const jobId = url.pathname.split("/")[4].replace(/-text$/, "");
      const text = jobOutputs.get(jobId);
      return text === undefined ? send(404, {}) : send(200, text, "text/plain");
    }
    if (url.pathname === "/") { res.writeHead(200, { "content-type": "application/json" }); return res.end("{}"); }
    if (url.pathname === "/api/v2/jobs" && req.method === "POST") {
      const request = new Request(url, { method: "POST", headers: req.headers as any,
        body: req as any, duplex: "half" } as any);
      const body = await request.json() as any;
      // The compiler app binds the built system/user prompts to these nodes; capture what each
      // generation actually submitted and dispatch the native prompt output.
      const system = typeof body?.workflow?.sys?.inputs?.value === "string" ? body.workflow.sys.inputs.value : null;
      const user = typeof body?.workflow?.prompt_source?.inputs?.value === "string" ? body.workflow.prompt_source.inputs.value : null;
      compilerSubmissions.push({ system_prompt: system, user_prompt: user,
        max_length: body?.workflow?.gen?.inputs?.max_length ?? null });
      const text = PRODUCTION_NATIVE_PROMPTS[generatorCallIndex++] ?? "";
      const id = `compiler-job-${compilerSubmissions.length}`;
      jobOutputs.set(id, text);
      const createdAt = new Date().toISOString();
      const job = {
        id, status: "succeeded", created_at: createdAt, started_at: createdAt, completed_at: createdAt,
        urls: { self: `http://127.0.0.1:${(backend.address() as any).port}/api/v2/jobs/${id}` },
        outputs: [{ id: `${id}-text`, node_id: "save", name: "compiled.txt", file_path: "output/compiled.txt",
          type: "text", content_type: "text/plain", url: `http://127.0.0.1:${(backend.address() as any).port}/api/v2/assets/${id}-text/content` }],
      };
      jobs.set(id, job);
      return send(201, { id, status: "queued", created_at: createdAt, urls: job.urls, outputs: [] });
    }
    if (url.pathname.startsWith("/api/v2/jobs/") && jobs.has(url.pathname.split("/").at(-1)!))
      return send(200, jobs.get(url.pathname.split("/").at(-1)!));
    return send(404, {});
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendUrl = `http://127.0.0.1:${(backend.address() as any).port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
    RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0", RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0",
    RIVERFIELD_PROMPT_COMPILER: "1", RIVERFIELD_PROMPT_COMPILER_MODEL_PATH: compilerModel,
    RIVERFIELD_INTERNAL_SECRET: "routing-test-secret",
    COMFY_BASE_URL: backendUrl, RIVERFLASH_BIN: bin, RIVERFLASH_MODELS: models,
    RIVERFLASH_ENV: JSON.stringify({ FAKE_CALLS_OUT: callsPath, FAKE_OUTPUT_FIXTURE: segmentFixture }) };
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

    // Regression: 60 s total at 15 s segments with only the single prompt field is ONE scene
    // brief against FOUR derived segments. The server must reject it — never silently rewrite
    // segment_duration to duration, which flattened the request into one 60 s native segment
    // and overloaded the machine during sampling.
    const mismatchForm = new FormData();
    mismatchForm.append("backend", "riverflash");
    mismatchForm.append("aspect", "16:9 (Widescreen)");
    mismatchForm.append("megapixels", "0.5");
    mismatchForm.append("duration", "60");
    mismatchForm.append("superprompt", "true");
    mismatchForm.append("segment_duration", "15");
    mismatchForm.append("prompt", "A one-minute scene brief supplied in the single prompt field.");
    mismatchForm.append("steps", "2");
    mismatchForm.append("seed", "42");
    const mismatchRes = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, { method: "POST", body: mismatchForm });
    const mismatchBody = await mismatchRes.json() as any;
    assert.equal(mismatchRes.status, 400, JSON.stringify(mismatchBody));
    assert.match(JSON.stringify(mismatchBody), /BATCHER_BRIEF_COUNT_MISMATCH/);
    assert.match(JSON.stringify(mismatchBody), /4 segment\(s\) from 60s total at 15s segments/);
    assert.equal(compilerSubmissions.length, 0, "the rejected mismatch never reaches the Prompt Generator");
    assert.equal(existsSync(callsPath), false, "the rejected mismatch never starts a native render");

    // One production: 60 s total, 15 s segments -> exactly 4 native segments. The manual
    // SimplePromptBatcher inputs are the production's creative direction; Riverfield adds nothing.
    const form = new FormData();
    form.append("backend", "riverflash");
    form.append("aspect", "16:9 (Widescreen)");
    form.append("megapixels", "0.5");
    form.append("duration", "60");
    form.append("superprompt", "true");
    form.append("segment_duration", "15");
    form.append("batch_prepend", PRODUCTION_PREPEND);
    form.append("batch_briefs", PRODUCTION_SEGMENT_BRIEFS.join("\n"));
    form.append("batch_append", PRODUCTION_APPEND);
    form.append("steps", "2");
    form.append("seed", "42");
    const submitted = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, { method: "POST", body: form });
    const accepted = await submitted.json() as any;
    assert.equal(submitted.status, 202, JSON.stringify(accepted));

    const waitForProduction = async (id: string) => {
      const deadline = Date.now() + 180_000;
      let terminalAt = 0;
      for (;;) {
        const entry = await (await fetch(`${base}/api/history/${encodeURIComponent(id)}`)).json() as any;
        if (entry.receipt) return entry;
        if (["succeeded", "failed", "canceled", "expired", "lost"].includes(entry.status) && !terminalAt) terminalAt = Date.now();
        if ((terminalAt && Date.now() - terminalAt > 10_000) || Date.now() > deadline) return entry;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const entry = await waitForProduction(accepted.id);
    assert.equal(entry.status, "succeeded", JSON.stringify({ error: entry.error ?? entry, log }));

    // The server derived and recorded the authoritative segment count.
    assert.equal(entry.values.segment_count, 4, "derived segment count recorded on the run");
    // Explicit Prompt Generator production: FOUR independent generations — one per combined
    // brief — with the workflow's own system prompt sent byte-for-byte. No other generation.
    assert.equal(compilerSubmissions.length, 4, "one independent Prompt Generator generation per segment");
    for (const [index, submission] of compilerSubmissions.entries()) {
      assert.equal(submission.system_prompt, H3_ORIGINAL_SYSTEM_PROMPT_SHARED,
        `segment ${index + 1}: the authoritative original system prompt, byte-for-byte`);
      // The generator input IS the combined batcher brief — no duration line, no header, no wrapper.
      assert.equal(submission.user_prompt, PRODUCTION_COMBINED[index],
        `segment ${index + 1}: the SimplePromptBatcher combination reaches the generator verbatim`);
      assert.ok(!submission.user_prompt!.includes("Target video duration"), "no duration instruction is injected");
      assert.equal(submission.max_length, 4096, "the manual generation parameters are unchanged");
    }
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
    const compilation = entry.compilation as any;
    assert.equal(compilation.pipeline, "prompt-generator-production");
    assert.equal(compilation.prompt_generator.calls, 4);
    assert.equal(compilation.prompt_generator.system_prompt_sha256, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256);
    assert.equal(compilation.batcher_input.brief_count, 4);
    assert.deepEqual(compilation.batcher_input.brief_sha256s, PRODUCTION_SEGMENT_BRIEFS.map(sha256));
    assert.equal(compilation.batcher_input.prepend_sha256, sha256(PRODUCTION_PREPEND));
    assert.equal(compilation.batcher_input.append_sha256, sha256(PRODUCTION_APPEND));
    for (const [index, segment] of (compilation.prompt_generator.segments as any[]).entries()) {
      assert.equal(segment.combined_brief_sha256, sha256(PRODUCTION_COMBINED[index]));
      assert.equal(segment.generator_input_sha256, sha256(PRODUCTION_COMBINED[index]),
        "the generator-input hash equals the combined-brief hash: nothing was injected");
      assert.equal(segment.compiled_prompt, PRODUCTION_NATIVE_PROMPTS[index],
        `segment ${index + 1}: the native prompt is passed through verbatim`);
    }
    assert.equal(compilation.compiled_prompts.length, 4);
    for (const [index, prompt] of (compilation.compiled_prompts as string[]).entries()) {
      assert.equal(prompt, PRODUCTION_NATIVE_PROMPTS[index], `segment ${index + 1}: the native prompt is passed through verbatim`);
    }

    // Four ordered, independent native RiverFlash executions, each with its own segment prompt.
    const calls = readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; prompt: string | null });
    assert.equal(calls.length, 4, "exactly four native RiverFlash executions");
    for (const [index, call] of calls.entries()) {
      assert.ok(call.prompt, `segment ${index + 1} reached rf_cli with a prompt`);
      assert.equal(call.prompt, PRODUCTION_NATIVE_PROMPTS[index], `segment ${index + 1}: RiverFlash executes the native prompt verbatim`);
      assert.ok(call.prompt!.startsWith("integrated_multimodal_description:"), `segment ${index + 1}: native T2VA form`);
      assert.equal(call.args[call.args.indexOf("--frames") + 1], "362", "the exact native frame grid");
      assert.equal(call.args[call.args.indexOf("--attention-profile") + 1], "v8");
      assert.equal(call.args.includes("--ref"), false, "pure T2VA stays reference-free");
    }

    // The receipt records every segment (requested vs actual) and the final assembly.
    const receipt = entry.receipt as any;
    assert.equal(receipt.production.segment_count, 4);
    assert.equal(receipt.production.mode, "prompt-generator-production");
    assert.equal(receipt.production.prompt_generator_generations, 4);
    assert.equal(receipt.segments.length, 4);
    for (const [index, segment] of (receipt.segments as any[]).entries()) {
      assert.equal(segment.index, index + 1);
      assert.equal(segment.requested_segment_seconds, 15);
      assert.equal(segment.planned_frames, 362);
      assert.ok(segment.actual_frames === 362, `segment ${index + 1} rendered its planned frames`);
      assert.ok(segment.actual_seconds > 15.08 && segment.actual_seconds < 15.09, `segment ${index + 1} actual duration`);
      assert.ok(segment.history_id, "segment run reference");
    }
    for (const segment of receipt.segments as any[]) {
      const child = await (await fetch(`${base}/api/history/${encodeURIComponent(segment.history_id)}`)).json() as any;
      assert.equal(child.status, "succeeded", `segment run ${segment.history_id}`);
      assert.equal(child.receipt?.backend, "riverflash-native", "each segment keeps its native engine receipt");
    }
    const contract = entry.duration_contract as any;
    assert.equal(contract.requested_seconds, 60);
    assert.ok(contract.actual_seconds > 60.3 && contract.actual_seconds < 60.4, "assembled duration recorded");
    assert.equal(contract.status, "ok");

    // ONE final assembled film: 4 x 362 = 1448 frames at 24 fps, lossless concat, and the
    // video track starts at zero — the concat demuxer's audio-triggered presentation offset
    // (the 1449-frame/60.364 s discrepancy) must not come back.
    const finalPath = join(out, "history", entry.id, "out-01.mp4");
    assert.ok(existsSync(finalPath), "the assembled film is the run's output");
    const probed = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=nb_frames,r_frame_rate,start_time", "-of", "json", finalPath]).toString());
    assert.equal(Number(probed.streams[0].nb_frames), 1448);
    assert.equal(probed.streams[0].r_frame_rate, "24/1");
    const videoStart = Number(probed.streams[0].start_time ?? 0);
    assert.ok(Number.isFinite(videoStart) && Math.abs(videoStart) < 0.001,
      `the assembled video track starts at zero (start_time=${probed.streams[0].start_time})`);
    assert.ok((entry.outputs as any[]).some((output) => output.file === "out-01.mp4" && output.type === "video"));
    const containerDuration = JSON.parse(execFileSync("ffprobe", ["-v", "error",
      "-show_entries", "format=duration", "-of", "json", finalPath]).toString()).format.duration;
    assert.ok(Math.abs(Number(containerDuration) - 1448 / 24) < 0.01,
      `the container duration is the planned 60.333333 s (got ${containerDuration})`);
    // The compiler model left ComfyUI through the existing gateway release BEFORE the first
    // native segment asked for admission — no manual restart needed.
    const compileIdx = backendEvents.indexOf("compile-submit");
    const firstRelease = backendEvents.indexOf("release");
    const firstAdmission = backendEvents.indexOf("admission");
    assert.ok(compileIdx >= 0, "the Prompt Generator compilation was submitted");
    assert.ok(firstRelease > compileIdx, `the compiler model was released after compilation: ${backendEvents.join(", ")}`);
    assert.ok(firstAdmission > firstRelease, `the first native admission followed the release: ${backendEvents.join(", ")}`);

    // An explicit superprompt=false through the trusted MCP transport is a direct single clip:
    // no compilation, the typed native prompt byte-for-byte.
    const compilerCallsBeforeDirect = compilerSubmissions.length;
    const directForm = new FormData();
    directForm.append("backend", "riverflash");
    directForm.append("prompt", "A direct native H3 prompt for one clip, no compilation.");
    directForm.append("aspect", "16:9 (Widescreen)");
    directForm.append("megapixels", "0.5");
    directForm.append("duration", "15");
    directForm.append("superprompt", "false");
    directForm.append("steps", "2");
    directForm.append("seed", "42");
    directForm.append("__riverfield_execution_only", "1");
    const directRes = await fetch(`${base}/api/apps/h3-fl2va-riverflash/run`, {
      method: "POST", headers: { "x-riverfield-internal": "routing-test-secret", "x-riverfield-mcp": "1" }, body: directForm,
    });
    const directAccepted = await directRes.json() as any;
    assert.equal(directRes.status, 202, JSON.stringify(directAccepted));
    const waitForReceipt = async (id: string) => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const item = await (await fetch(`${base}/api/history/${encodeURIComponent(id)}`)).json() as any;
        if (item.receipt) return item;
        if (Date.now() > deadline) return item;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const direct = await waitForReceipt(directAccepted.id);
    assert.equal(direct.status, "succeeded", JSON.stringify({ error: direct.error ?? direct, log }));
    assert.equal(direct.compilation ?? null, null, "explicit superprompt=false never compiles");
    assert.equal(compilerSubmissions.length, compilerCallsBeforeDirect, "the direct run did not invoke the compiler");
    const directCalls = readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { prompt: string | null });
    assert.equal(directCalls.length, 5, "the direct run added exactly one native execution");
    assert.equal(directCalls[4].prompt, "A direct native H3 prompt for one clip, no compilation.");
  } finally {
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    backend.closeAllConnections?.();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
