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

function stubApi(out: string, received: any[]) {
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
  const filler = Array.from({ length: 24 }, (_, index) => fixtureApp(`filler-${index}`, `Filler ${index}`, "image", []));
  const catalog = [app, h3, ...filler];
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
    if (url.pathname === "/api/productions/fixture/media-metadata") return send(200, { duration: 10, width: 1280, height: 704, fps: 24, audio: true, videoCodec: "h264" });
    if (url.pathname === "/api/productions/fixture/frame" || url.pathname === "/api/productions/fixture/contact-sheet") return send(200, PNG, "image/png");
    if (url.pathname === "/api/history/job-image/files/out-01.png") return send(200, PNG, "image/png");
    if (url.pathname === "/api/apps/z-image/run" || url.pathname === "/api/apps/h3-dwd-director/run") {
      const form = await request.formData();
      received.push({ path: url.pathname, form: Object.fromEntries([...form.entries()].map(([key, value]) =>
        [key, typeof value === "string" ? value : (value as File).name])) });
      return send(202, { id: url.pathname.includes("z-image") ? "job-image" : "job-video",
        app: url.pathname.includes("z-image") ? "z-image" : "h3-dwd-director", status: "starting" });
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

async function serve(base: string) {
  const { build } = await import("../mcp/server.ts");
  const http = createServer(async (req, res) => {
    const mcp = build(base, "studio");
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
    assert.match(h3.prompting, /six sections/);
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

test("run_workflow preserves the exact prompt and ordered references and creates no hidden creative call", async () => {
  const { server, received } = stubApi(OUT_DIR, []);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const prompt = "subject_definitions:\n<Subject 1> is Cartman in <Picture 1>.\n<Subject 2> is the playground environment in <Picture 2>.\nsummary: Cartman speaks.\nretention_analysis: <Subject 1>: fully_preserved. <Subject 2>: fully_preserved.\ndetailed_description: [Shot 1] Cartman stands in <Subject 2>.\noverall_soundscape: Cold wind.\nnon_diegetic_music: N/A";
    const result = resultData(await client.call("run_workflow", {
      workflow_id: "h3-dwd-director",
      prompt,
      reference_assets: [{ asset_id: "actor", production_id: "fixture" }, { asset_id: "set", production_id: "fixture" }],
      workflow_parameters: { prompt_enhancer: false, seed: 7 },
      production: { production_id: "fixture", label: "Scene 1", category: "renders" },
      request_id: "exact-request-1",
    }));
    assert.equal(result.job_id, "job-video");
    const form = received.filter((row) => row.form).at(-1)!.form;
    assert.equal(Buffer.from(form.__riverfield_prompt_b64, "base64").toString("utf8"), prompt, "the external prompt is passed byte-for-byte");
    assert.equal(form.global_prompt, undefined);
    assert.equal(form.prompt, undefined);
    assert.equal(form.prompt_enhancer, "false", "the caller controls prompt enhancement");
    assert.equal(form.seed, "7");
    assert.equal(form.request_id, "exact-request-1");
    assert.equal(form.image1, "actor.png");
    assert.equal(form.image2, "set.png");
    assert.match(form.production_asset, /"label":"Scene 1"/);
    assert.ok(received.every((row) => !row.path.startsWith("/api/studio")), "no Studio orchestration endpoint was called");
    assert.ok(received.every((row) => !/reference|preflight|readiness|recover|recompile/i.test(row.path)), "no hidden reference or QA endpoint was called");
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
