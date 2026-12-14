import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer, type Server } from "node:http";
import {once} from "node:events";
import {StreamableHTTPServerTransport} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {build} from "../mcp/server.ts";

// These tests exercise the engineering surface; external agents get the smaller studio surface.
process.env.RIVERFIELD_MCP_SURFACE = "full";
import {StudioMcp,resultData} from "../server/agent-mcp.ts";

/** A stub studio API, so the real MCP server can be exercised without ComfyUI or a GPU. */
function studio(received: any[] = []) {
  const app = { id: "z-image", name: "Z Image", section: "image", status: "ready", pack: "image",
    inputs: [
      { id: "prompt", type: "textarea", label: "Prompt" },
      { id: "render_profile", type: "select", label: "Render profile", options: [{ value: "build", label: "Build & Test" }, { value: "production", label: "Production" }] },
      { id: "production_megapixels", type: "slider", label: "Production resolution", min: 0.1, max: 3, step: 0.1, default: 0.4 },
      { id: "production_upscale", type: "select", label: "Production upscale", options: [{ value: "", label: "Off" }, { value: "x2", label: "X2" }, { value: "x4", label: "X4" }], default: "" },
      { id: "production_upscale_detail", type: "slider", label: "Production detail", min: 0, max: 1, step: 0.05, default: 1 },
    ],
    renderProfile: { supported: true, build_megapixels: 0.1, production_default_megapixels: 0.4, generation: { min: 0.1, max: 3, step: 0.1 }, upscale: null, detail: null },
    outputs: [{ node: "9", type: "image" }], models: [] };
  const h3 = {
    id: "h3-studio-director-flash", name: "H3 Studio Director Flash", section: "video", status: "ready", pack: "h3",
    inputs: [{ id: "segment_windows", type: "textarea", label: "Timeline" },
      { id: "segment_count", type: "number", label: "Segments", default: 1 },
      { id: "prompt_enhancer", type: "toggle", label: "Prompt enhancer", default: true },
      { id: "seed", type: "seed", label: "Seed", default: -1 }],
    outputs: [{ node: "1", type: "video" }], models: [],
  };
  const catalog = [app, ...Array.from({ length: 24 }, (_, i) => ({
    id: `flash-director-${i}`, name: `Flash Director ${i}`, section: "video", status: "ready", pack: "h3",
  })), h3];
  const snapshot = {
    schemaVersion: 1, production: { id: "fixture", title: "Fixture", status: "active" }, revision: 2,
    seasons: [{ id: "s1", productionId: "fixture", number: 1, title: "Season" }],
    episodes: [{ id: "e1", seasonId: "s1", number: 1, title: "Episode" }],
    scenes: [{ id: "scene", episodeId: "e1", number: 1, title: "Scene" }],
    assets: {
      actor: { id: "actor", label: "Actor reference", kind: "image", category: "characters", path: "/fixture/actor.png" },
      set: { id: "set", label: "Environment", kind: "image", category: "environments", path: "/fixture/set.png" },
    },
    observations: { heavy: { report: "long observation evidence ".repeat(65_000) } },
    continuityReviews: {},
  };
  const plans = new Map<string, any>();
  const server = createServer(async (req, res) => {
    const request = new Request(new URL(req.url!, "http://local"), { method: req.method, headers: req.headers as any, body: (["POST","PUT"].includes(req.method!) ? req : undefined) as any, duplex: "half" } as any);
    const url = new URL(request.url);
    const send = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/api/apps") return send({ apps: catalog });
    if (url.pathname === "/api/studio/studio-13/control" && req.method === "POST") {
      const body = await request.json() as any;
      received.push({ control: body });
      return send({ accepted: true, action: body.action });
    }
    if (url.pathname === "/api/studio" && req.method === "POST") {
      const body = await request.json() as any;
      received.push({ studio: body });
      return send({ studioId: "studio-13", productionId: "fixture", episodeId: "e1", runId: "studio-13",
        status: "queued", stage: "write", title: "13-second native clip", requestedDurationSeconds: body.duration_seconds,
        progress: { completedScenes: 0, scenesTotal: 1, percent: 0 }, next: [] });
    }
    if (url.pathname === "/api/productions/fixture") return send(snapshot);
    if (url.pathname === "/api/productions/fixture/candidates") {
      const body = await request.json() as any;
      const candidate = { id: body.id, sourceRunId: body.runId, label: "Draft",
        bindings: body.bindings.map((binding: any) => ({ ...binding, id: "binding-1", candidateId: body.id })) };
      return send({ ...snapshot, candidates: { unrelated: { id: "unrelated" }, [body.id]: candidate } });
    }
    if (url.pathname === "/api/plans" && req.method === "POST") {
      const body = await request.json() as any;
      const id = `plan_${plans.size + 1}`;
      const plan = { ...body, id, revision: 1, createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", hash: "test-plan" };
      plans.set(id, plan);
      return send({ plan_id: id, plan_revision: 1, plan_hash: "test-plan", app: body.app, mode: body.mode,
        ready: body.windows.every((window: any) => String(window.prompt ?? "").trim()), requiredPrompts: body.requiredPrompts,
        frames: body.frames, seconds: body.seconds, segmentFrames: body.segmentLengths?.[0] ?? null,
        segmentSeconds: body.segmentLengths?.[0] ? body.segmentLengths[0] / 24 : null,
        segmentLengths: body.segmentLengths, overlapFrames: body.overlapFrames, requiredWords: body.requiredWords, pacing: body.pacing,
        shortfallSeconds: body.shortfallSeconds, overrunSeconds: body.overrunSeconds, note: body.note, expires_at: plan.expiresAt });
    }
    if (url.pathname.startsWith("/api/plans/") && req.method === "GET") {
      const plan = plans.get(url.pathname.split("/").at(-1)!);
      if (!plan) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
      return send(plan);
    }
    if (url.pathname === "/api/productions/fixture/locked-blocks/analysis-jobs" && req.method === "POST") {
      const body = await request.json() as any;
      received.push({ analysis: body });
      return send({ id: "lbjob-1", status: "running", progress: { done: 0, total: (body.assetIds || []).length }, results: [] });
    }
    if (url.pathname === "/api/productions/fixture/locked-blocks/analysis-jobs/lbjob-1" && req.method === "GET") {
      return send({ id: "lbjob-1", status: "succeeded", progress: { done: 1, total: 1 },
        results: [{ assetId: "actor", key: "ACTOR", blockStatus: "draft", cached: false }] });
    }
    if (url.pathname === "/api/productions/fixture/observation-jobs" && req.method === "POST") {
      const body = await request.json() as any;
      received.push({ observation: body });
      return send({ id: "obs-1", status: "queued", observer: { requested: body.observer, mode: body.observer === "native" ? "native" : "workspace" } });
    }
    if (url.pathname === "/api/apps/h3-studio-director-flash/run") {
      received.push(Object.fromEntries((await request.formData()).entries()));
      return send({ id: "h3-job", app: h3.id, status: "starting" });
    }
    if (url.pathname === "/api/apps/z-image/run") {
      const form = await request.formData();
      received.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, typeof v === "string" ? v : (v as File).name])));
      return send({ id: "job-1", app: "z-image", status: "succeeded" });
    }
    if (url.pathname === "/api/history/job-1/production") { received.push({ production: await request.json() as any }); return send({ id: "job-2", app: "z-image", status: "starting", preview: "job-1", render: { profile: "production" }, lineage: { preview: "job-1" } }); }
    if (url.pathname === "/api/history/job-1") return send({ id: "job-1", app: "z-image", status: "succeeded", outputs: [{ file: "out-01.png", type: "image" }], inputs: [] });
    if (url.pathname === "/api/media") { received.push({ media: await request.json() as any }); return send({ id: "m1", outputs: [] }); }
    if (url.pathname === "/api/gpu/workspace") return send({ managed: true, state: "running", port: 8189, queue: { running: 0, pending: 0 } });
    if (url.pathname === "/api/gpu/wake" && req.method === "POST") { received.push({ gpu: "wake" }); return send({ managed: true, state: "running", port: 8189 }); }
    if (url.pathname === "/api/gpu/restart" && req.method === "POST") { received.push({ gpu: "restart" }); return send({ managed: true, state: "running", port: 8189 }); }
    res.writeHead(404); res.end("{}");
  });
  return { server, received };
}

async function serve(base: string, surface?: "studio" | "full") {
  const http = createServer(async (req, res) => {
    const mcp = build(base, surface);   // one server per request, exactly like mcp/server.ts
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return { http, url: `http://127.0.0.1:${(http.address() as any).port}/mcp` };
}

test("the agent talks to the real MCP server: discovery, guidance, idempotent run and media", async () => {
  const { server: api, received } = studio();
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const tools = await client.tools();
    const names = tools.map((t) => t.name);
    for (const expected of ["list_apps", "get_app", "run_app", "job", "wait_job", "cancel_job", "history", "gpu", "examples", "media","plan_segments","render_production","locked_blocks","analyze_scene_native","prompt_writer"])
      assert.ok(names.includes(expected), `MCP must expose ${expected}`);
    assert.ok(!names.includes("autoshorts"), "AutoShorts must no longer be an MCP tool");

    const listed = resultData(await client.call("list_apps", {}));
    assert.equal(listed.apps[0].id, "z-image");
    assert.equal(listed.count, 26);
    assert.equal(listed.apps.length, 16);
    assert.equal(listed.nextOffset, 16);
    const page = resultData(await client.call("list_apps", { section: "video", query: "director flash", limit: 3, offset: 2 }));
    assert.deepEqual(page.apps.map((a: { id: string }) => a.id), ["flash-director-2", "flash-director-3", "flash-director-4"]);
    assert.equal(page.nextOffset, 5);

    const metadata = await client.call("get_production", { productionId: "fixture" });
    const summary = resultData(metadata);
    assert.equal(summary.production.id, "fixture");
    assert.equal(summary.counts.observations, 1);
    assert.ok(JSON.stringify(metadata).length < 1024);
    assert.equal(summary.observations, undefined);
    const scope = resultData(await client.call("production_scope", { productionId: "fixture", episodeId: "e1", assetCategory: "characters" }));
    assert.equal(scope.scenes[0].id, "scene");
    assert.deepEqual(scope.assets.map((a: { path: string }) => a.path), ["/fixture/actor.png"]);
    assert.equal(scope.assetCount, 1);
    const full = resultData(await client.call("get_production", { productionId: "fixture", includeSnapshot: true }));
    assert.ok(full.observations.heavy.report.length > 1_000_000);

    const described = resultData(await client.call("get_app", { app: "z-image" }));
    assert.ok(described.prompting?.rules?.length, "get_app must return workflow prompting guidance");
    assert.ok(described.inputs[0].id === "prompt");
    assert.equal(described.renderProfile?.supported, true, "get_app exposes the render-profile contract");
    const named=resultData(await client.call("get_app",{app:"Z Image"}));assert.equal(named.id,"z-image");

    const plan=resultData(await client.call("plan_segments",{prompts:["Arrival","Exit"]}));assert.ok(plan.frames<350&&plan.frames>0,"two short prompts get two short windows, not two stretched scenes");assert.deepEqual(plan.segmentLengths,[56,56]);assert.equal(plan.overlapFrames,0);assert.equal(plan.requiredWords.length,2);assert.ok(plan.requiredWords[0].seconds<7.292,"the budget follows the content-sized window");assert.ok(plan.pacing,"the native plan states its speech budget");assert.equal(received.length,0,"pure planning never submits a job");
    const fixed=resultData(await client.call("plan_segments",{prompts:["Arrival","Exit"],segment_seconds:7.3}));assert.equal(fixed.frames,350);assert.equal(fixed.segmentFrames,175);
    const timing = resultData(await client.call("plan_segments", {
      app: "h3-studio-director-flash", total_seconds: 50,
    }));
    assert.equal(timing.requiredPrompts, 7);
    assert.equal(timing.frames, 1225);
    assert.equal(timing.overlapFrames, 0);
    assert.deepEqual(timing.windows.map((window: any) => window.start), [0, 175, 350, 525, 700, 875, 1050]);
    const continuous = resultData(await client.call("plan_segments", {
      app: "h3-studio-director-flash", segment_seconds: 10,
      prompts: ["Same camera, first part", "Same camera, continuation"], overlap_frames: 39, include_timeline: true,
    }));
    assert.equal(continuous.overlapFrames, 39);
    assert.ok(continuous.seconds > 15);
    const continuousWindows = JSON.parse(continuous.segment_windows).windows;
    assert.equal(continuousWindows[1].start, continuousWindows[0].end - 39);
    const endpointPlan = resultData(await client.call("plan_segments", {
      app:"h3-studio-director-flash", prompts:["First scene", "Second scene"],
      segment_first_frames:[1,null], segment_last_frames:[0,1], include_timeline: true,
    }));
    assert.deepEqual(JSON.parse(endpointPlan.segment_windows).windows.map((w:any)=>[w.first_frame??null,w.last_frame??null]),[[1,0],[null,1]]);
    const invalidOverlap = await client.call("plan_segments", { app: "h3-studio-director-flash", overlap_frames: 2 });
    assert.equal(invalidOverlap.isError, true);
    assert.equal(received.length, 0);
    const invalid=await client.call("run_app",{app:"z-image",values:{prompt:"x",invented_model:"turbo"}});assert.equal(invalid.isError,true);assert.match(JSON.stringify(invalid),/Unknown input invented_model/);assert.equal(received.length,0,"invented parameters cannot be silently ignored");
    const compact = resultData(await client.call("plan_segments", { app: "h3-studio-director-flash", prompts: ["A", "B"] }));
    assert.ok(compact.plan_id, "the validated plan has a durable handle");
    assert.equal(compact.segment_windows, undefined, "the raw timeline is not retransmitted");
    assert.deepEqual(compact.segmentLengths, [56, 56]);
    const plannedRun = await client.call("run_app", { app: "h3-studio-director-flash", plan_id: compact.plan_id,
      values: { prompt_enhancer: false, seed: 7 } });
    assert.ok(!plannedRun.isError, JSON.stringify(plannedRun));
    const plannedForm = received.at(-1);
    assert.equal(plannedForm.plan_id, compact.plan_id);
    assert.deepEqual(JSON.parse(plannedForm.segment_windows).windows.map((window: any) => window.end - window.start), compact.segmentLengths);
    const bypass = await client.call("run_app", { app: "h3-studio-director-flash", plan_id: compact.plan_id,
      values: { segment_windows: JSON.stringify({ windows: [] }) } });
    assert.equal(bypass.isError, true, "a plan owns its timeline");
    const analysis = resultData(await client.call("locked_blocks", { productionId: "fixture", action: "analyze", assetIds: ["actor"] }));
    assert.ok(analysis.job_id, "analyze returns a job handle instead of blocking the MCP call");
    assert.equal(analysis.poll.action, "job");
    assert.equal(received.at(-1).analysis.assetIds[0], "actor");
    const analysisDone = resultData(await client.call("locked_blocks", { productionId: "fixture", action: "job", jobId: analysis.job_id }));
    assert.equal(analysisDone.status, "succeeded");
    assert.equal(analysisDone.results[0].key, "ACTOR");
    const nativeObservation = resultData(await client.call("analyze_scene_native", { productionId: "fixture", sceneId: "scene",
      candidateId: "candidate-1", visual: true, asr: true }));
    assert.equal(nativeObservation.observer.mode, "native");
    assert.equal(received.at(-1).observation.observer, "native");
    assert.equal(received.at(-1).observation.workspace_observer, undefined, "the native tool never forwards a BlackRiver observer");
    const forcedNative = resultData(await client.call("analyze_scene", { productionId: "fixture", sceneId: "scene",
      candidateId: "candidate-1", observer: "native", workspace_observer: { chat: { baseUrl: "http://x", model: "m", vision: false } } }));
    assert.equal(forcedNative.observer.mode, "native");
    assert.equal(received.at(-1).observation.observer, "native");
    assert.equal(received.at(-1).observation.workspace_observer, undefined, "observer:native bypasses the desktop handoff");


    await client.call("run_app", { app: "z-image", values: { prompt: "a grandmother" }, request_id: "conv:tool" });
    assert.equal(received.at(-1).request_id, "conv:tool", "run_app must forward the idempotency key");
    const namedRun=await client.call("run_app",{app:"Z Image",values:{prompt:"named app"}});assert.ok(!namedRun.isError);assert.equal(received.at(-1).prompt,"named app");
    const profiled=await client.call("run_app",{app:"z-image",values:{prompt:"preview",render_profile:"build"}});assert.ok(!profiled.isError);assert.equal(received.at(-1).render_profile,"build","run_app forwards an explicit render profile");
    const productionRun=await client.call("run_app",{app:"z-image",values:{prompt:"production",render_profile:"production",production_megapixels:0.8,production_upscale:"x2",production_upscale_detail:0.4}});
    assert.ok(!productionRun.isError,JSON.stringify(productionRun));
    assert.equal(received.at(-1).render_profile,"production");assert.equal(received.at(-1).production_megapixels,"0.8");assert.equal(received.at(-1).production_upscale,"x2");assert.equal(received.at(-1).production_upscale_detail,"0.4","MCP forwards the same production controls the Director UI writes");
    const promoted=await client.call("render_production",{id:"job-1",production_megapixels:0.8,production_upscale:"x2",production_upscale_detail:0.5});
    assert.ok(!promoted.isError,JSON.stringify(promoted));assert.equal(resultData(promoted).id,"job-2");
    assert.deepEqual(received.at(-1).production,{production_megapixels:0.8,production_upscale:"x2",production_upscale_detail:0.5},"render_production forwards only explicit rendering choices");

    const timeline = { windows: timing.windows.map((window: any) => ({ ...window, prompt: 'She says "Exit".\nHard cut.' })), videos: [], audios: [] };
    const h3Run = await client.call("run_app", { app: "h3-studio-director-flash", values: { segment_windows: timeline }, request_id: "hard-cut" });
    assert.equal(resultData(h3Run).id, "h3-job");
    assert.equal(received.at(-1).request_id, "hard-cut");
    assert.deepEqual(JSON.parse(received.at(-1).segment_windows), timeline);
    const registered = resultData(await client.call("register_candidate", { productionId: "fixture", runId: "h3-job",
      bindings: [{ sceneId: "scene", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 175 }] }));
    assert.match(registered.candidate_id, /^[a-f0-9-]{36}$/);
    assert.equal(registered.bindings[0].candidateId, registered.candidate_id);
    assert.equal(registered.run_id, "h3-job");
    assert.ok(JSON.stringify(registered).length < 1024);
    const job = resultData(await client.call("job", { id: "job-1" }));
    assert.equal(job.status, "succeeded");
    assert.ok(String(job.outputs[0].path).endsWith("out-01.png"), "job returns real absolute artifact paths");

    await client.call("media", { operation: "probe", path: "/etc/hostname" });
    assert.equal(received.at(-1).media.operation, "probe", "media is exposed through the same MCP server");
  } finally {
    await client.close(); http.closeAllConnections?.(); api.closeAllConnections?.(); await new Promise<void>(r => http.close(() => r())); await new Promise<void>(r => api.close(() => r()));
  }
});

test("the default MCP surface exposes the studio tools, the reference image path and the GPU probe", async () => {
  const { server: api } = studio();
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const { http, url } = await serve(base, "studio");
  const client = new StudioMcp(url);
  try {
    const names = (await client.tools()).map((tool) => tool.name).sort();
    assert.deepEqual(names, ["comfyui", "dwd_batches", "gpu", "job", "locked_blocks", "media_inspect", "production_scope", "review_run", "run_app", "studio_control", "studio_delivery", "studio_produce", "studio_readiness", "studio_recompile", "studio_recover", "studio_recovery_status", "studio_reference_repair", "studio_revise", "studio_status", "studio_text", "wait_job"]);
    const status = resultData(await client.call("comfyui", { action: "status" }));
    assert.equal(status.state, "running");
    assert.equal(status.port, 8189);
    const restarted = resultData(await client.call("comfyui", { action: "restart" }));
    assert.equal(restarted.state, "running");
  } finally {
    await client.close(); http.closeAllConnections?.(); api.closeAllConnections?.(); await new Promise<void>(r => http.close(() => r())); await new Promise<void>(r => api.close(() => r()));
  }
});

test("the agent refuses a non-loopback MCP endpoint", () => {
  assert.throws(() => new StudioMcp("https://example.com/mcp"), /local studio MCP/);
});

test("the MCP studio commission accepts a standalone 13-second native clip", async () => {
  const { server: api, received } = studio();
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const result = await client.call("studio_produce", {
      brief: "A 13-second multishot scene: a man argues with a talking ATM while his friend tries to reason with him.",
      duration_seconds: 13,
      options: { creative_architecture: "native" },
    });
    assert.equal(Boolean(result.isError), false, JSON.stringify(result));
    const body = received.find((row) => row.studio)?.studio;
    assert.equal(body.duration_seconds, 13, "the 3-second floor must accept a 13-second native commission");
    assert.equal(body.options.creative_architecture, "native");
    const receipt = resultData(result);
    assert.equal(receipt.requestedDurationSeconds, 13);
    assert.equal(receipt.progress.scenesTotal, 1);
  } finally { await client.close(); http.close(); api.close(); }
});

test("the MCP client can trigger the native reference bootstrap without manual identity work", async () => {
  const { server: api, received } = studio();
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  const base = `http://127.0.0.1:${(api.address() as any).port}`;
  const { http, url } = await serve(base);
  const client = new StudioMcp(url);
  try {
    const result = await client.call("studio_control", { studio_id: "studio-13", action: "references" });
    assert.equal(Boolean(result.isError), false, JSON.stringify(result));
    const body = received.find((row) => row.control)?.control;
    assert.equal(body.action, "references", "the external client only asks the Studio to bootstrap references");
    assert.equal(body.production_id, undefined, "the client does not orchestrate identities or blocks");
  } finally { await client.close(); http.close(); api.close(); }
});
