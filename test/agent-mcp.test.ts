import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const OUT_DIR = mkdtempSync(join(tmpdir(), "riverfield-mcp-reset-"));
process.env.RIVERFIELD_OUT = OUT_DIR;

function fixtureApp(id: string, name: string, section: string, inputs: any[], outputs: any[] = []) {
  return { id, name, section, summary: `${name} summary`, status: "ready", inputs, outputs, presets: [], models: [], section_label: section };
}

const H3_CONTRACT = {
  required: true, kind: "creative_brief", compiler_id: "superprompt-h3", compiler_version: "1.0.0",
  compiler_model: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
  compiler_ready: true, input_field: "prompt", accepted_fields: ["prompt", "creative_brief"],
  contract: "creative_brief",
  guidance: "Submit a plain creative brief. Riverfield's mandatory SuperPrompt compiler produces the H3 prompt.",
};
function stubApi(out: string, received: any[], options: { compilerReady?: boolean } = {}) {
  const compilerReady = options.compilerReady !== false;
  const contract = { ...H3_CONTRACT, compiler_ready: compilerReady,
    ...(compilerReady ? {} : { compiler_error: "test compiler disabled" }) };
  const app = fixtureApp("z-image", "Z Image", "image", [
    { id: "prompt", type: "textarea", label: "Prompt" },
    { id: "image1", type: "image", label: "Picture 1", required: false },
    { id: "image2", type: "image", label: "Picture 2", required: false },
    { id: "prompt_enhancer", type: "toggle", label: "Prompt enhancer", default: false },
  ], [{ type: "image" }]);
  const h3 = fixtureApp("h3-dwd-director", "H3 DWD UltraFrame — Director", "video", [
    { id: "global_prompt", type: "textarea", label: "Global prompt" },
    { id: "image1", type: "image", label: "Picture 1", required: false },
    { id: "image2", type: "image", label: "Picture 2", required: false },
    { id: "image3", type: "image", label: "Picture 3", required: false },
    { id: "prompt_enhancer", type: "toggle", label: "Prompt enhancer", default: false },
    { id: "seed", type: "seed", label: "Seed", default: 0 },
  ], [{ type: "video" }]);
  Object.assign(h3, { prompt_contract: { ...contract, input_field: "global_prompt" } });
  const rf = {
    ...fixtureApp("h3-ref2va-riverflash", "H3 Ref2VA — RiverFlash", "video", [
      { id: "backend", type: "select", label: "Backend", default: "riverflash", options: [{ value: "riverflash" }, { value: "comfyui" }] },
      { id: "prompt", type: "textarea", label: "Prompt", required: true },
      { id: "image1", type: "image", label: "Picture 1", required: false },
    ], [{ type: "video" }]),
    models: [{ name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors", gb: 20.97, local: true, available: true, required: true,
      file: "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors" }],
    prompt_contract: contract,
    riverflash: { profile: "h3-ref2va-dwd2step-spark", pinned_revision: "pinned-revision", capabilities: { audio: "native" },
      availability: { ready: true, backend: "riverflash", profile: "h3-ref2va-dwd2step-spark", models_directory_available: true,
        executable_available: true, revision_verified: false, missing_models: [], missing_optional_models: [],
        pinned_revision: "pinned-revision", revision: "pinned-revision",
        engine_revision: "pinned-revision", engine_revision_verified: false,
        models: [{ dir: "plato_keys", file: "minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors",
          relative: "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors", optional: false, available: true, bytes: 83981564 }] } },
  };
  const relay = {
    ...fixtureApp("relayvsr-upscale", "RelayVSR Upscale", "video", [
      { id: "backend", type: "select", label: "Backend", default: "riverflash", options: [{ value: "riverflash" }, { value: "comfyui" }] },
      { id: "video", type: "video", label: "Video", required: true },
      { id: "detail", type: "slider", label: "Detail", min: 0, max: 1, default: 1 },
    ], [{ type: "video" }]),
    models: [{ name: "relayvsr_x2_lightx2v_int8_convrot.safetensors", gb: 5.16, local: true, available: true, required: true,
      file: "diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors" }],
    riverflash: { profile: "relayvsr-upscale", availability: { ready: true, backend: "riverflash", profile: "relayvsr-upscale",
      missing_models: [], missing_optional_models: [], models: [] } },
  };
  const music = fixtureApp("music", "Music", "audio", [
    { id: "style", type: "textarea", label: "Style" },
    { id: "lyrics", type: "textarea", label: "Lyrics" },
    { id: "seconds", type: "slider", label: "Seconds", min: 1, max: 240, default: 60 },
  ], [{ type: "audio" }]);
  const imageEdit = fixtureApp("h3-image-edit-minimax", "H3 Image Edit", "image", [
    { id: "image", type: "image", label: "Picture", required: true },
    { id: "prompt", type: "textarea", label: "Prompt" },
    { id: "expand", type: "toggle", label: "Expand prompt", default: false },
  ], [{ type: "image" }]);
  const filler = Array.from({ length: 24 }, (_, index) => fixtureApp(`filler-${index}`, `Filler ${index}`, "image", []));
  const catalog = [app, h3, rf, relay, music, imageEdit, ...filler];
  const mediaDir = join(out, "media"); mkdirSync(mediaDir, { recursive: true });
  const actorPath = join(mediaDir, "actor.png"); writeFileSync(actorPath, PNG);
  const setPath = join(mediaDir, "set.png"); writeFileSync(setPath, PNG);
  const snapshot = {
    schemaVersion: 1, production: { id: "fixture", title: "Fixture", status: "active" }, revision: 1,
    seasons: [], episodes: [], scenes: [], candidates: {}, observations: {}, continuityReviews: {},
    assets: {
      actor: { id: "actor", label: "Cartman", kind: "image", category: "characters", path: actorPath, hash: null,
        tags: ["character"], createdAt: "2026-01-01T00:00:00Z" },
      set: { id: "set", label: "School Playground", kind: "image", category: "environments", path: setPath, hash: null,
        tags: ["location"], createdAt: "2026-01-02T00:00:00Z" },
    },
    productionRuns: {
      delivery: { studio: { delivery: { video: { assetId: "set", url: "/api/productions/fixture/media?assetId=set" },
        actualDurationSeconds: 10, requestedDurationSeconds: 10, profile: "build", verification: "verified",
        qa: { status: "incomplete" }, deliveredAt: "2026-01-03T00:00:00Z", episodeId: "e1" }, episodeTitle: "Fixture Film" } },
    },
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const request = new Request(new URL(req.url!, "http://local"), { method: req.method, headers: req.headers as any,
      body: ["POST", "PUT"].includes(req.method!) ? body : undefined, duplex: "half" } as any);
    const url = new URL(request.url);
    received.push({ method: req.method, path: url.pathname });
    const send = (status: number, value: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type }); res.end(type === "application/json" ? JSON.stringify(value) : value as any);
    };
    if (url.pathname === "/api/gpu") return send(200, { state: "idle" });
    if (url.pathname === "/api/apps") return send(200, { apps: catalog });
    if (url.pathname === "/api/productions") return send(200, { productions: [{ id: "fixture", title: "Fixture" }] });
    if (url.pathname === "/api/productions/fixture") return send(200, snapshot);
    if (url.pathname === "/api/media/search") {
      return send(200, { total: 2, limit: 24, offset: 0, hasMore: false, items: [
        { assetId: "actor", productionId: "fixture", productionTitle: "Fixture", label: "Cartman", kind: "image",
          category: "characters", tags: ["character"], url: "/api/productions/fixture/media?assetId=actor" },
        { assetId: "set", productionId: "fixture", productionTitle: "Fixture", label: "School Playground", kind: "image",
          category: "environments", tags: ["location"], url: "/api/productions/fixture/media?assetId=set" },
      ] });
    }
    if (url.pathname === "/api/productions/fixture/media") return send(200, PNG, "image/png");
    if (url.pathname === "/api/productions/fixture/media-metadata") return send(200, { duration: 10, width: 1280, height: 704, fps: 24,
      audio: true, videoCodec: "h264", audioCodec: "aac", audioSampleRate: 32000, audioChannels: 2, frameCount: 240,
      url: "/api/productions/fixture/media?assetId=set", downloadUrl: "/api/productions/fixture/media?assetId=set" });
    if (url.pathname === "/api/productions/fixture/frame" || url.pathname === "/api/productions/fixture/contact-sheet") return send(200, PNG, "image/png");
    if (url.pathname === "/api/history/job-image/files/out-01.png") return send(200, PNG, "image/png");
    if (url.pathname === "/api/apps/z-image/run" || url.pathname === "/api/apps/h3-dwd-director/run") {
      const form = await request.formData();
      received.push({ path: url.pathname, form: Object.fromEntries([...form.entries()].map(([key, value]) =>
        [key, typeof value === "string" ? value : (value as File).name])) });
      const productionRaw = form.get("production_asset");
      const productionAsset = typeof productionRaw === "string" ? JSON.parse(productionRaw) : null;
      return send(202, { id: url.pathname.includes("z-image") ? "job-image" : "job-video",
        app: url.pathname.includes("z-image") ? "z-image" : "h3-dwd-director", status: "starting",
        ...(productionAsset ? { production: { productionId: productionAsset.productionId,
          ...(productionAsset.episodeId ? { episodeId: productionAsset.episodeId } : {}),
          ...(productionAsset.sceneId ? { sceneId: productionAsset.sceneId } : {}), asset: productionAsset } } : {}) });
    }
    if (url.pathname === "/api/history/job-image") return send(200, { id: "job-image", app: "z-image", status: "succeeded",
      outputs: [{ type: "image", file: "out-01.png", name: "out-01.png", width: 1280, height: 704,
        url: "/api/history/job-image/files/out-01.png" }],
      production_assets: [{ id: "asset-new", kind: "image", label: "New image", category: "references" }] });
    if (url.pathname === "/api/history/job-image/cancel") return send(200, { canceled: true });
    if (url.pathname === "/api/sequences/assemble") {
      const body = await request.json();
      received.push({ path: url.pathname, body });
      return send(200, { id: "assembly-1",
        outputs: [{ type: "video", file: "final.mp4", name: "final.mp4", url: "/api/media/assembly-1/files/final.mp4", hash: "abc" }],
        production_assets: [{ id: "asset-final", kind: "video", label: "Final Film", category: "episodes" }] });
    }
    return send(404, { error: `unexpected ${url.pathname}` });
  });
  return { server, received };
}

async function serve(base: string, publicBase?: string) {
  const { build } = await import("../mcp/server.ts");
  const http = createServer(async (req, res) => {
    const mcp = build(base, "studio", publicBase);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return { http, url: `http://127.0.0.1:${(http.address() as any).port}/mcp` };
}

test("the MCP surface is exactly the six execution tools", async () => {
  const { server, received } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const names = (await client.tools()).map((tool) => tool.name).sort();
    assert.deepEqual(names, ["assemble", "job", "media_inspect", "media_search", "run_workflow", "workflows"]);
    for (const removed of ["studio_produce", "studio_status", "studio_control", "studio_revise", "studio_text",
      "studio_readiness", "studio_reference_repair", "studio_recompile", "studio_recover", "studio_recovery_status",
      "locked_blocks", "review_run", "run_app", "list_apps", "get_app", "plan_segments", "production_scope"])
      assert.ok(!names.includes(removed), `removed tool ${removed} must not return`);
    assert.equal(received.length, 0);
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("workflows discovers image and H3 Ref2VA workflows with exact inputs and no graph", async () => {
  const { server } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const all = resultData(await client.call("workflows", { query: "image" }));
    assert.ok(all.workflows.some((workflow: any) => workflow.workflow_id === "z-image"));
    const image = resultData(await client.call("workflows", { workflow_id: "z-image" })).workflows[0];
    assert.equal(image.workflow_id, "z-image");
    assert.equal(image.prompt_input, "prompt");
    assert.ok(image.inputs.some((input: any) => input.id === "image1" && input.type === "image"));
    assert.match(image.prompting, /Write the complete image prompt yourself/);
    assert.equal(image.graph, undefined);
    assert.equal(image.workflowPath, undefined);
    const h3 = resultData(await client.call("workflows", { workflow_id: "h3-dwd-director" })).workflows[0];
    assert.ok(h3.modalities.includes("video"));
    assert.equal(h3.prompt_input, "global_prompt");
    assert.ok(h3.inputs.some((input: any) => input.id === "image1"));
    assert.equal(h3.prompt_input_role, "creative_brief");
    assert.equal(h3.prompt_contract.compiler_id, "superprompt-h3");
    assert.equal(h3.compiler_readiness, "ready");
    assert.match(h3.prompting, /plain creative brief/);
    assert.match(h3.prompting, /mandatory V8 SuperPrompt compiler/);
    assert.doesNotMatch(h3.prompting, /Write the complete H3 prompt yourself/);
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("media_search and media_inspect return actual catalog rows and image bytes", async () => {
  const { server } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const found = resultData(await client.call("media_search", { query: "Cartman" }));
    assert.equal(found.items[0].assetId, "actor");
    assert.equal(found.items[0].productionId, "fixture");
    const inspected = await client.call("media_inspect", { production_id: "fixture", asset_id: "actor", kind: "image" });
    assert.notEqual(inspected.isError, true, JSON.stringify(inspected));
    const image = (inspected.content as any[]).find((item) => item.type === "image");
    assert.ok(image?.data, "media_inspect must return actual image content");
    assert.equal(image.mimeType, "image/png");
    const frame = await client.call("media_inspect", { production_id: "fixture", asset_id: "set", kind: "frame", timestamp: 1.5 });
    assert.ok((frame.content as any[]).some((item) => item.type === "image"));
    const metadata = resultData(await client.call("media_inspect", { production_id: "fixture", asset_id: "set", kind: "metadata" }));
    assert.equal(metadata.height, 704);
    assert.equal(metadata.audio, true);
    const generated = await client.call("media_inspect", { history_id: "job-image", kind: "image" });
    assert.ok((generated.content as any[]).some((item) => item.type === "image" && item.data));
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("run_workflow sends a creative brief and ordered reference manifest for mandatory H3 compilation", async () => {
  const { server, received } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const brief = "Elias waits on a rainy mountain platform as the last train arrives; camera pushes in slowly.";
    const result = resultData(await client.call("run_workflow", {
      workflow_id: "h3-dwd-director",
      creative_brief: { brief },
      reference_assets: [{ asset_id: "actor", production_id: "fixture" }, { asset_id: "set", production_id: "fixture" }],
      workflow_parameters: { seed: 7 },
      production: { production_id: "fixture", episode_id: "episode", scene_id: "scene-1",
        production_title: "Fixture", episode_title: "Episode Film", scene_title: "The Return", scene_number: 3,
        label: "Scene 1", category: "renders" },
      request_id: "compiled-request-1",
    }));
    assert.equal(result.job_id, "job-video");
    assert.equal(result.compilation_required, true);
    assert.equal(result.compiler.id, "superprompt-h3");
    assert.equal(result.production.production_id, "fixture");
    assert.equal(result.production.episode_id, "episode");
    assert.equal(result.production.scene_id, "scene-1");
    assert.equal(result.production.production_title, "Fixture");
    assert.equal(result.production.episode_title, "Episode Film");
    assert.equal(result.production.scene_title, "The Return");
    assert.equal(result.production.scene_number, 3);
    assert.deepEqual(result.references.map((row: any) => row.slot), ["image1", "image2"]);
    const form = received.filter((row) => row.form).at(-1)!.form;
    assert.equal(Buffer.from(form.__riverfield_prompt_b64, "base64").toString("utf8"), brief, "the creative brief is transported as-is for compilation");
    const structured = JSON.parse(form.__riverfield_creative_brief);
    assert.deepEqual(structured, { brief });
    const manifest = JSON.parse(form.__riverfield_reference_manifest);
    assert.deepEqual(manifest.map((row: any) => row.slot), ["image1", "image2"]);
    assert.equal(manifest[0].asset_id, "actor");
    assert.equal(manifest[0].sha256.length, 64);
    assert.equal(form.global_prompt, undefined);
    assert.equal(form.prompt, undefined);
    assert.equal(form.prompt_enhancer, undefined, "MCP never sends an optional enhancer toggle");
    assert.equal(form.seed, "7");
    assert.equal(form.request_id, "compiled-request-1");
    assert.equal(form.image1, "actor.png");
    assert.equal(form.image2, "set.png");
    assert.match(form.production_asset, /"label":"Scene 1"/);
    assert.match(form.production_asset, /"productionTitle":"Fixture"/);
    assert.match(form.production_asset, /"episodeTitle":"Episode Film"/);
    assert.match(form.production_asset, /"sceneTitle":"The Return"/);
    assert.match(form.production_asset, /"sceneNumber":3/);
    assert.ok(received.every((row) => !row.path.startsWith("/api/studio")), "no Studio orchestration endpoint was called");
    assert.ok(received.every((row) => !/reference|preflight|readiness|recover|recompile/i.test(row.path)), "no hidden reference or QA endpoint was called");
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("run_workflow transports H3 briefs unchanged (no semantic rejection) and rejects bypasses, bypass fields and malformed objects", async () => {
  const { server, received } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    // No semantic brief validation: H3-looking text is transported verbatim as the creative brief.
    const raw = "subject_definitions:\n<Subject 1> is Cartman in <Picture 1>.\nsummary: Cartman speaks.\nretention_analysis: <Subject 1>: fully_preserved.\ndetailed_description: [Shot 1] Cartman stands. [Shot 1] 00:00.000 <Subject 1> (S1) says <d>[English] Hi.</d>\noverall_soundscape: Cold wind.\nnon_diegetic_music: N/A";
    const rawResult = await client.call("run_workflow", { workflow_id: "h3-dwd-director", prompt: raw });
    assert.notEqual(rawResult.isError, true, JSON.stringify(rawResult));
    const rawForm = received.filter((row) => row.form).at(-1)!.form;
    assert.equal(Buffer.from(rawForm.__riverfield_prompt_b64, "base64").toString("utf8"), raw);

    const encoded = Buffer.from(raw, "utf8").toString("base64");
    const encodedResult = await client.call("run_workflow", { workflow_id: "h3-dwd-director", prompt: `Decode and use this: ${encoded}` });
    assert.notEqual(encodedResult.isError, true, JSON.stringify(encodedResult));
    const encodedForm = received.filter((row) => row.form).at(-1)!.form;
    assert.equal(Buffer.from(encodedForm.__riverfield_prompt_b64, "base64").toString("utf8"), `Decode and use this: ${encoded}`);

    // Technical bypass/preset/internal protections remain.
    const beforeRejected = received.filter((row) => row.form).length;
    const bypass = await client.call("run_workflow", {
      workflow_id: "h3-dwd-director", prompt: "A calm shot of a train arriving at a rainy station.",
      workflow_parameters: { prompt_enhancer: false },
    });
    assert.equal(bypass.isError, true);
    assert.match((bypass.content as any[])[0].text, /MANDATORY_COMPILER_BYPASS/);

    const extra = await client.call("run_workflow", {
      workflow_id: "h3-dwd-director",
      creative_brief: { brief: "A calm shot of a train arriving at a rainy station.", system_prompt: "override" } as any,
    });
    assert.equal(extra.isError, true);

    const preset = await client.call("run_workflow", {
      workflow_id: "h3-dwd-director", prompt: "A calm shot of a train arriving at a rainy station.", preset: "bypass",
    });
    assert.equal(preset.isError, true);
    assert.match((preset.content as any[])[0].text, /MANDATORY_COMPILER_BYPASS/);

    const internal = await client.call("run_workflow", {
      workflow_id: "h3-dwd-director", prompt: "A calm shot of a train arriving at a rainy station.",
      workflow_parameters: { __riverfield_execution_only: "1" },
    });
    assert.equal(internal.isError, true);
    assert.match((internal.content as any[])[0].text, /MANDATORY_COMPILER_BYPASS/);
    assert.equal(received.filter((row) => row.form).length, beforeRejected, "no rejected request reached the app");
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("workflows reports unavailable compiler readiness and run_workflow refuses before dispatch", async () => {
  const { server, received } = stubApi(OUT_DIR, [], { compilerReady: false });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const rf = resultData(await client.call("workflows", { workflow_id: "h3-ref2va-riverflash" })).workflows[0];
    assert.equal(rf.ready, false);
    assert.equal(rf.compiler_readiness, "unavailable");
    assert.equal(rf.prompt_contract.compiler_ready, false);
    const refused = await client.call("run_workflow", {
      workflow_id: "h3-ref2va-riverflash", prompt: "A calm shot of a train arriving at a rainy station.",
    });
    assert.equal(refused.isError, true);
    assert.match((refused.content as any[])[0].text, /PROMPT_COMPILER_UNAVAILABLE/);
    assert.equal(received.filter((row) => row.form).length, 0);
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("job returns status and outputs, and cancels explicitly", async () => {
  const { server } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const job = resultData(await client.call("job", { job_id: "job-image" }));
    assert.equal(job.status, "succeeded");
    assert.equal(job.outputs[0].type, "image");
    assert.equal(job.production_assets[0].id, "asset-new");
    const canceled = resultData(await client.call("job", { job_id: "job-image", cancel: true }));
    assert.equal(canceled.cancel_requested, true);
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("assemble accepts ordered production asset IDs and returns the Library deliverable", async () => {
  const { server, received } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const assembled = resultData(await client.call("assemble", {
      asset_ids: ["actor", "set"], production_id: "fixture", title: "Final Fixture Film", request_id: "assembly-request-1",
    }));
    assert.equal(assembled.job_id, "assembly-1");
    assert.equal(assembled.production_assets[0].id, "asset-final");
    const call = received.filter((row) => row.path === "/api/sequences/assemble" && row.body).at(-1)!;
    assert.deepEqual(call.body.assetIds, ["actor", "set"]);
    assert.equal(call.body.productionId, "fixture");
    assert.equal(call.body.title, "Final Fixture Film");
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


test("workflows reports backend-aware RiverFlash readiness and accurate prompt guidance", async () => {
  const { server } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const rf = resultData(await client.call("workflows", { workflow_id: "h3-ref2va-riverflash" })).workflows[0];
    assert.equal(rf.ready, true);
    assert.equal(rf.runnable, true);
    assert.equal(rf.prompt_input, "prompt");
    assert.equal(rf.prompt_input_role, "creative_brief");
    assert.equal(rf.compiler_readiness, "ready");
    assert.equal(rf.prompt_contract.compiler_id, "superprompt-h3");
    assert.match(rf.prompting, /plain creative brief/);
    assert.match(rf.prompting, /mandatory V8 SuperPrompt compiler/);
    assert.match(rf.prompting, /Compiler ready/);
    assert.match(rf.prompting, /direct generated H3 prompt/);
    assert.equal(rf.models[0].local, true);
    assert.equal(rf.models[0].available, true);
    assert.equal(rf.models[0].required, true);
    assert.equal(rf.backend.profile, "h3-ref2va-dwd2step-spark");
    assert.equal(rf.backend.availability.ready, true);
    assert.ok(rf.backend.availability.models.some((row: any) =>
      row.relative === "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors" && row.available && !row.optional));

    const relay = resultData(await client.call("workflows", { workflow_id: "relayvsr-upscale" })).workflows[0];
    assert.equal(relay.prompt_input, null);
    assert.match(relay.prompting, /no prompt input/);
    assert.match(relay.prompting, /reference_assets/);
    assert.equal(relay.ready, true);

    const music = resultData(await client.call("workflows", { workflow_id: "music" })).workflows[0];
    assert.equal(music.prompt_input, null);
    assert.match(music.prompting, /no generic prompt input/);
    assert.match(music.prompting, /style, lyrics/);
    assert.match(music.prompting, /workflow_parameters/);

    const edit = resultData(await client.call("workflows", { workflow_id: "h3-image-edit-minimax" })).workflows[0];
    assert.equal(edit.prompt_input, "prompt");
    assert.match(edit.prompting, /expand defaults to false/);
    assert.doesNotMatch(edit.prompting, /prompt_enhancer/);
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("run_workflow rejects inline file parameters and resolves public media URLs", async () => {
  const { server, received } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base, "https://public.example");
  const client = new StudioMcp(url);
  try {
    const inline = await client.call("run_workflow", {
      workflow_id: "h3-dwd-director", prompt: "A calm shot of a train arriving at a rainy station.", workflow_parameters: { image1: "not-a-file" },
    });
    assert.equal(inline.isError, true);
    assert.match((inline.content as any[])[0].text, /reference_assets/);

    const search = resultData(await client.call("media_search", { query: "Cartman" }));
    assert.equal(search.items[0].url, "https://public.example/api/productions/fixture/media?assetId=actor");
    const metadata = resultData(await client.call("media_inspect", { production_id: "fixture", asset_id: "set", kind: "metadata" }));
    assert.equal(metadata.url, "https://public.example/api/productions/fixture/media?assetId=set");
    assert.equal(metadata.audioSampleRate, 32000);
    assert.equal(metadata.audioChannels, 2);
    assert.equal(metadata.frameCount, 240);
    const job = resultData(await client.call("job", { job_id: "job-image" }));
    assert.equal(job.outputs[0].url, "https://public.example/api/history/job-image/files/out-01.png");
    const assembled = resultData(await client.call("assemble", {
      asset_ids: ["actor", "set"], production_id: "fixture", title: "Final Fixture Film", request_id: "public-urls-1",
    }));
    assert.equal(assembled.outputs[0].url, "https://public.example/api/media/assembly-1/files/final.mp4");
  } finally {
    await client.close(); http.closeAllConnections?.(); server.closeAllConnections?.();
    await new Promise<void>((resolve) => http.close(() => resolve())); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("requestPublicBase derives the public origin from proxy headers", async () => {
  const { requestPublicBase } = await import("../mcp/server.ts");
  assert.equal(requestPublicBase({ headers: { host: "operation-example.trycloudflare.com" } }), "https://operation-example.trycloudflare.com");
  assert.equal(requestPublicBase({ headers: { host: "127.0.0.1:3010" } }), "http://127.0.0.1:3010");
  assert.equal(requestPublicBase({ headers: { host: "127.0.0.1:3010", "x-forwarded-host": "public.example",
    "x-forwarded-proto": "https" } }), "https://public.example");
  assert.equal(requestPublicBase({ headers: { host: "public.example", "cf-visitor": JSON.stringify({ scheme: "https" }) } }),
    "https://public.example");
});

test("the MCP HTTP media proxy serves only cataloged media routes from the app origin", async () => {
  const { server } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { spawn } = await import("node:child_process");
  const reservation = createServer(); reservation.listen(0, "127.0.0.1"); await once(reservation, "listening");
  const mcpPort = (reservation.address() as any).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  let child: ReturnType<typeof spawn> | undefined;
  let client: StudioMcp | undefined;
  let log = "";
  try {
    child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "mcp/server.ts"], {
      env: { ...process.env, RIVERFIELD_URL: base, RIVERFIELD_MCP_PORT: String(mcpPort), RIVERFIELD_MCP_HOST: "127.0.0.1",
        RIVERFIELD_OUT: OUT_DIR, RIVERFIELD_PUBLIC_URL: "https://public.example" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (data) => log += data);
    child.stderr!.on("data", (data) => log += data);
    let healthy = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${mcpPort}/health`);
        if (response.ok) { healthy = true; break; }
      } catch { /* starting */ }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(healthy, true, log);
    client = new StudioMcp(`http://127.0.0.1:${mcpPort}/mcp`);
    const search = resultData(await client.call("media_search", { query: "Cartman" }));
    assert.equal(search.items[0].url, "https://public.example/api/productions/fixture/media?assetId=actor");
    const proxied = await fetch(`http://127.0.0.1:${mcpPort}/api/productions/fixture/media?assetId=set`);
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await proxied.arrayBuffer()), PNG);
    const head = await fetch(`http://127.0.0.1:${mcpPort}/api/productions/fixture/media?assetId=set`, { method: "HEAD" });
    assert.equal(head.status, 200);
    const blocked = await fetch(`http://127.0.0.1:${mcpPort}/api/productions/fixture/locked-blocks`);
    assert.equal(blocked.status, 404);
    const blockedLog = await fetch(`http://127.0.0.1:${mcpPort}/api/history/20261218-203533463-d34e/log`);
    assert.equal(blockedLog.status, 404, "local console logs must not be exposed through the MCP proxy");
    const unknown = await fetch(`http://127.0.0.1:${mcpPort}/api/unknown`);
    assert.equal(unknown.status, 404);
    const post = await fetch(`http://127.0.0.1:${mcpPort}/api/productions/fixture/media?assetId=set`, { method: "POST" });
    assert.equal(post.status, 404);
  } finally {
    await client?.close();
    child?.kill("SIGTERM");
    if (child && child.exitCode === null) await once(child, "exit");
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
