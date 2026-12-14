// The MCP surface is execution-only. These tests exercise the real HTTP workflow submission path
// with a mocked ComfyUI backend; they do not invoke any Studio planner, reference model or QA model.
process.env.RIVERFIELD_MCP_SURFACE = "studio";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aKX0AAAAASUVORK5CYII=", "base64");

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

test("run_workflow archives real image outputs and feeds an explicit image edit", { timeout: 20_000 }, async () => {
  const out = mkdtempSync("/tmp/riverfield-assets-api-");
  const graphs: Array<Record<string, any>> = [];
  const jobs = new Map<string, any>();
  let backendPort: number;
  const backend = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://mock");
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/riverfield/admission") return send(200, { admitted: true });
    if (url.pathname === "/riverfield/prepare") return send(200, { freed: false });
    if (url.pathname.startsWith("/object_info/")) return send(200, { [url.pathname.split("/").at(-1)!]: {} });
    if (url.pathname === "/fixture.png" || /^\/api\/v2\/assets\/[^/]+\/content$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
      return res.end(png);
    }
    const request = new Request(url, { method: req.method, headers: req.headers as any,
      ...(req.method === "POST" ? { body: req as any, duplex: "half" } : {}) } as any);
    if (url.pathname === "/api/v2/assets" && req.method === "POST") {
      const form = await request.formData();
      return send(201, { id: `input-${graphs.length + 1}`, size_bytes: png.length, content_type: "image/png",
        file_path: String(form.get("file_path")), created_at: new Date().toISOString(),
        url: `http://127.0.0.1:${backendPort}/fixture.png` });
    }
    if (url.pathname === "/api/v2/jobs" && req.method === "POST") {
      const { workflow } = await request.json() as any;
      graphs.push(workflow);
      const id = `job-${graphs.length}`, createdAt = new Date().toISOString();
      const urls = { self: `http://127.0.0.1:${backendPort}/api/v2/jobs/${id}` };
      jobs.set(id, { id, status: "succeeded", created_at: createdAt, started_at: createdAt, completed_at: createdAt, urls, outputs: [
        { id: `${id}-image`, node_id: "21", name: "image.png", file_path: "output/image.png", type: "image",
          content_type: "image/png", url: `http://127.0.0.1:${backendPort}/fixture.png` },
      ] });
      return send(201, { id, status: "queued", created_at: createdAt, urls, outputs: [] });
    }
    if (url.pathname.startsWith("/api/v2/jobs/") && jobs.has(url.pathname.split("/").at(-1)!))
      return send(200, jobs.get(url.pathname.split("/").at(-1)!));
    return send(404, {});
  });
  backendPort = await listen(backend);
  const reservation = createServer(), port = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts"], {
    env: { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
      COMFY_BASE_URL: `http://127.0.0.1:${backendPort}`, RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0",
      RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (data) => log += data);
  server.stderr.on("data", (data) => log += data);
  let client: StudioMcp | undefined;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(response.ok, await response.clone().text());
    return response.json() as Promise<any>;
  };
  const call = async (tool: string, args: Record<string, unknown>) => {
    const returned = await client!.call(tool, args);
    assert.ok(!returned.isError, JSON.stringify(returned));
    return resultData(returned);
  };
  const waitJob = async (jobId: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = await call("job", { job_id: jobId });
      if (["succeeded", "failed", "canceled", "expired", "lost"].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`job ${jobId} did not finish`);
  };
  try {
    for (let tries = 0; !log.includes("riverfield on") && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(log, /riverfield on/);
    client = new StudioMcp(base + "/mcp");
    const productionId = "film", episodeId = "episode", sceneId = "scene";
    await post("/api/productions", { id: productionId, title: "Boat" });
    const root = `/api/productions/film`;
    await post(root + "/seasons", { id: "season", number: 1, title: "Season" });
    await post(root + "/episodes", { id: episodeId, seasonId: "season", number: 1, title: "Episode" });
    await post(root + "/scenes", { id: sceneId, episodeId, number: 1, title: "Scene" });

    const sheet = await call("run_workflow", {
      workflow_id: "h3-image",
      prompt: "A boat maker in a blue coat, isolated character reference sheet.",
      workflow_parameters: { expand: false },
      production: { production_id: productionId, episode_id: episodeId, scene_id: sceneId, label: "Boat maker", category: "characters" },
      request_id: "sheet-1",
    });
    const sheetDone = await waitJob(sheet.job_id);
    assert.equal(sheetDone.status, "succeeded", JSON.stringify(sheetDone));
    assert.equal(sheetDone.production_assets?.length, 1, JSON.stringify(sheetDone));
    const sheetAsset = sheetDone.production_assets[0];
    assert.ok(sheetAsset.id);
    assert.equal(graphs.length, 1);
    const megapixels = Number(graphs[0]?.["14"]?.inputs?.megapixels ?? 0);
    assert.ok(megapixels >= 0.1, "the selected h3-image workflow received an explicit/default megapixel value");

    const frame = await call("run_workflow", {
      workflow_id: "h3-image-edit",
      prompt: "Use Picture 1 for the character. Wide shot by the pond.",
      reference_assets: [{ asset_id: sheetAsset.id, production_id: productionId, slot: "image" }],
      workflow_parameters: { expand: false },
      production: { production_id: productionId, episode_id: episodeId, scene_id: sceneId, label: "Opening frame", category: "scene-frames", frame_role: "first" },
      request_id: "frame-1",
    });
    const frameDone = await waitJob(frame.job_id);
    assert.equal(frameDone.status, "succeeded", JSON.stringify(frameDone));
    const frameAsset = frameDone.production_assets[0];
    assert.ok(frameAsset.id);
    assert.ok(frameAsset.tags.includes("episode:episode") && frameAsset.tags.includes("scene:scene"));
    assert.equal(graphs.length, 2);
    // The final deliverable is visible through media_search and the Library after explicit assembly.
    const search = await call("media_search", { production: productionId, query: "Boat maker" });
    assert.ok(search.items.some((item: any) => item.assetId === sheetAsset.id), JSON.stringify(search.items));
    const frameSearch = await call("media_search", { production: productionId, category: "scene-frames" });
    assert.ok(frameSearch.items.some((item: any) => item.assetId === frameAsset.id));
    assert.ok(readFileSync(frameAsset.path).equals(png));
  } finally {
    await client?.close();
    server.kill("SIGTERM");
    if (server.exitCode === null) await once(server, "exit");
    backend.closeAllConnections();
    await new Promise<void>((done) => backend.close(() => done()));
    rmSync(out, { recursive: true, force: true });
  }
});
