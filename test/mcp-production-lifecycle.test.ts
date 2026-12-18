import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProductionStore } from "../server/production-store.ts";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const actor = { kind: "agent" as const, id: "lifecycle-test" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aKX0AAAAASUVORK5CYII=", "base64");

function makeClip(path: string, width = 320, height = 180, seconds = 1) {
  const result = spawnSync("ffmpeg", ["-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=black:s=${width}x${height}:r=24`,
    "-f", "lavfi", "-i", `sine=frequency=220:sample_rate=48000:duration=${seconds}`,
    "-t", String(seconds), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", path], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`ffmpeg clip failed: ${result.stderr}`);
}

function seedHistoryEntry(out: string, id: string, file: string, extra: Record<string, unknown> = {}) {
  const directory = join(out, "history", id);
  mkdirSync(directory, { recursive: true });
  copyFileSync(file, join(directory, "out-01.mp4"));
  writeFileSync(join(directory, "meta.json"), JSON.stringify({
    id, app: "h3-ref2va-riverflash", status: "succeeded",
    created: "2026-12-18T12:00:00.000Z", started: "2026-12-18T12:00:00.000Z", finished: "2026-12-18T12:00:02.000Z",
    seconds: 2, total: 2, values: {}, preset: null, inputs: [],
    outputs: [{ type: "video", file: "out-01.mp4", name: "out-01.mp4" }], error: null,
    ...extra,
  }));
}

test("MCP production auto-init, conflict errors, metadata provenance, assembly and film search work end to end", { timeout: 60_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-mcp-lifecycle-"));
  const sourceMedia = join(out, "media", "source-media");
  const clipGood = join(sourceMedia, "clip-good.mp4");
  const clipOther = join(sourceMedia, "clip-other.mp4");
  const badClip = join(sourceMedia, "bad.mp4");
  mkdirSync(sourceMedia, { recursive: true });
  makeClip(clipGood, 320, 180, 1);
  makeClip(clipOther, 640, 360, 1);
  writeFileSync(badClip, "not a media file");

  const historyId = "20261218-120000000-abcd";
  const otherHistoryId = "20261218-120002000-cafe";
  const rfLostId = "20261218-120001000-beef";
  seedHistoryEntry(out, historyId, clipGood, {
    receipt: { engine: "riverflash", backend: "riverflash-native", profile: "h3-ref2va-dwd2step-spark",
      parameters: { upscale: "x2", upscale_detail: 0.75 } },
    lineage: { relation: "studio-scene", production: "source-prod" },
  });
  seedHistoryEntry(out, otherHistoryId, clipOther);
  mkdirSync(join(out, "history", rfLostId), { recursive: true });
  writeFileSync(join(out, "history", rfLostId, "meta.json"), JSON.stringify({
    id: rfLostId, app: "h3-ref2va-riverflash", status: "running", job: "rf-fixture-job",
    created: new Date().toISOString(), started: new Date().toISOString(), finished: null,
    seconds: null, total: null, values: { prompt: "fixture" }, preset: null, inputs: [],
    outputs: [], error: null,
  }));

  const store = new ProductionStore(out, { mediaRoots: [out] });
  store.createProduction({ id: "source-prod", title: "Source Production" }, actor, "seed-production");
  store.indexAsset("source-prod", { id: "clip-good", kind: "video", label: "Good Clip", path: clipGood,
    sourceRunId: historyId, category: "renders", tags: ["clip"] }, actor, "seed-clip-good");
  store.indexAsset("source-prod", { id: "clip-other", kind: "video", label: "Other Clip", path: clipOther,
    category: "renders", tags: ["clip"] }, actor, "seed-clip-other");
  store.indexAsset("source-prod", { id: "bad-clip", kind: "video", label: "Corrupt Clip", path: badClip,
    category: "renders", tags: ["clip"] }, actor, "seed-bad-clip");

  // Mock ComfyUI backend for the lightweight h3-image workflow.
  const graphs: Array<Record<string, any>> = [];
  const jobs = new Map<string, any>();
  let backendPort = 0;
  let failNext = false;
  const backend = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://mock");
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : body as any);
    };
    if (url.pathname === "/riverfield/admission") return send(200, { admitted: true });
    if (url.pathname === "/riverfield/prepare") return send(200, { freed: false });
    if (url.pathname.startsWith("/object_info/")) return send(200, { [url.pathname.split("/").at(-1)!]: {} });
    if (url.pathname === "/fixture.png" || /^\/api\/v2\/assets\/[^/]+\/content$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      return res.end(PNG);
    }
    const request = new Request(url, { method: req.method, headers: req.headers as any,
      ...(req.method === "POST" ? { body: req as any, duplex: "half" } : {}) } as any);
    if (url.pathname === "/api/v2/assets" && req.method === "POST") {
      const form = await request.formData();
      return send(201, { id: `input-${graphs.length + 1}`, size_bytes: PNG.length, content_type: "image/png",
        file_path: String(form.get("file_path")), created_at: new Date().toISOString(),
        url: `http://127.0.0.1:${backendPort}/fixture.png` });
    }
    if (url.pathname === "/api/v2/jobs" && req.method === "POST") {
      const { workflow } = await request.json() as any;
      graphs.push(workflow);
      const id = `job-${graphs.length}`;
      const createdAt = new Date().toISOString();
      const urls = { self: `http://127.0.0.1:${backendPort}/api/v2/jobs/${id}` };
      const shouldFail = failNext;
      failNext = false;
      jobs.set(id, {
        id, status: shouldFail ? "failed" : "succeeded", created_at: createdAt, started_at: createdAt, completed_at: createdAt, urls,
        outputs: shouldFail ? [] : [{ id: `${id}-image`, node_id: "21", name: "image.png", file_path: "output/image.png",
          type: "image", content_type: "image/png", url: `http://127.0.0.1:${backendPort}/fixture.png` }],
        ...(shouldFail ? { error: { message: "fixture backend failure", class_type: "KSampler", node_id: "3" } } : {}),
      });
      return send(201, { id, status: "queued", created_at: createdAt, urls, outputs: [] });
    }
    if (url.pathname.startsWith("/api/v2/jobs/") && jobs.has(url.pathname.split("/").at(-1)!))
      return send(200, jobs.get(url.pathname.split("/").at(-1)!));
    return send(404, {});
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  backendPort = (backend.address() as any).port;

  const port = 37000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
    COMFY_BASE_URL: `http://127.0.0.1:${backendPort}`, RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0",
    RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0" };
  delete env.RIVERFIELD_PUBLIC_URL;
  delete env.RIVERFLASH_BIN;
  delete env.RIVERFLASH_MODELS;
  delete env.RIVERFLASH_SOURCE_DIR;
  let server: ReturnType<typeof spawn> | undefined;
  let client: StudioMcp | undefined;
  let log = "";
  const call = async (tool: string, args: Record<string, unknown>) => {
    const returned = await client!.call(tool, args);
    assert.ok(!returned.isError, JSON.stringify(returned));
    return resultData(returned);
  };
  const waitJob = async (jobId: string) => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      const job = await call("job", { job_id: jobId });
      if (["succeeded", "failed", "canceled", "expired", "lost"].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`job ${jobId} did not finish`);
  };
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

    // Read-only lookup of an unknown production never creates directories.
    const readOnly = await fetch(base + "/api/productions/never-created");
    assert.equal(readOnly.status, 400);
    assert.equal((await readOnly.json() as any).code, "UNKNOWN_PRODUCTION");
    assert.equal(existsSync(join(out, "productions", "never-created")), false);

    // A native RiverFlash job that was running when the server stopped reports the clear native loss reason.
    let lostEntry: any;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = await fetch(base + `/api/history/${rfLostId}`);
      if (response.ok) {
        lostEntry = await response.json();
        if (lostEntry.status === "lost") break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(lostEntry?.status, "lost", JSON.stringify(lostEntry));
    assert.match(lostEntry.error?.message ?? "", /RIVERFLASH_JOB_INTERRUPTED/);
    assert.match(lostEntry.error?.message ?? "", /native RiverFlash jobs cannot be reattached/);

    // First submission fails at the backend; the production and requested episode were auto-created once.
    failNext = true;
    const failedSubmission = await call("run_workflow", {
      workflow_id: "h3-image",
      prompt: "A single opening still, exterior at dawn.",
      workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", episode_id: "fresh-film-main",
        production_title: "Fresh Film", episode_title: "Fresh Film — Main", label: "Opening still", category: "renders" },
      request_id: "fresh-fail-1",
    });
    assert.equal(failedSubmission.production.production_id, "fresh-film");
    assert.equal(failedSubmission.production.production_title, "Fresh Film");
    assert.equal(failedSubmission.production.episode_id, "fresh-film-main");
    assert.equal(failedSubmission.production.episode_title, "Fresh Film — Main");
    const failedJob = await waitJob(failedSubmission.job_id);
    assert.equal(failedJob.status, "failed");
    assert.match(failedJob.error?.message ?? "", /fixture backend failure/);
    let fresh = await (await fetch(base + "/api/productions/fresh-film")).json() as any;
    assert.equal(fresh.production.title, "Fresh Film");
    assert.equal(fresh.production.status, "active");
    assert.deepEqual(fresh.episodes.map((episode: any) => [episode.id, episode.title]),
      [["fresh-film-main", "Fresh Film — Main"]]);
    assert.equal(fresh.seasons.length, 1);
    assert.equal(fresh.seasons[0].id, "fresh-film-s01");
    assert.equal(graphs.length, 1);
    const eventsAfterFirst = (await (await fetch(base + "/api/productions/fresh-film/events")).json() as any).events.length;

    // Retrying the failed request_id creates a fresh attempt, succeeds and keeps the auto-initialized metadata.
    const retried = await call("run_workflow", {
      workflow_id: "h3-image",
      prompt: "A single opening still, exterior at dawn.",
      workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", episode_id: "fresh-film-main",
        production_title: "Fresh Film", episode_title: "Fresh Film — Main", label: "Opening still", category: "renders" },
      request_id: "fresh-fail-1",
    });
    assert.notEqual(retried.job_id, failedSubmission.job_id);
    const retriedJob = await waitJob(retried.job_id);
    assert.equal(retriedJob.status, "succeeded", JSON.stringify(retriedJob));
    assert.equal(retriedJob.production.production_id, "fresh-film");
    assert.equal(retriedJob.production.production_title, "Fresh Film");
    assert.equal(retriedJob.production_assets.length, 1);
    assert.equal(graphs.length, 2);
    fresh = await (await fetch(base + "/api/productions/fresh-film")).json() as any;
    assert.equal(fresh.production.title, "Fresh Film");
    assert.equal(fresh.episodes.length, 1);
    assert.equal(eventsAfterFirst, 3, "auto-init wrote production, season and episode only");
    const retriedEvents = (await (await fetch(base + "/api/productions/fresh-film/events")).json() as any).events as any[];
    assert.equal(retriedEvents.filter((event) => event.type === "production.created").length, 1);
    assert.equal(retriedEvents.filter((event) => event.type === "season.created").length, 1);
    assert.equal(retriedEvents.filter((event) => event.type === "episode.created").length, 1);
    assert.equal(retriedEvents.filter((event) => event.type === "asset.indexed").length, 1);

    // A successful request_id replays the original job without another submission.
    const replay = await call("run_workflow", {
      workflow_id: "h3-image",
      prompt: "A second framing of the same still.",
      workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", episode_id: "fresh-film-main", label: "Second still", category: "renders" },
      request_id: "fresh-replay-1",
    });
    assert.equal((await waitJob(replay.job_id)).status, "succeeded");
    assert.equal(graphs.length, 3);
    const replayAgain = await call("run_workflow", {
      workflow_id: "h3-image",
      prompt: "A second framing of the same still.",
      workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", episode_id: "fresh-film-main", label: "Second still", category: "renders" },
      request_id: "fresh-replay-1",
    });
    assert.equal(replayAgain.job_id, replay.job_id);
    assert.equal(graphs.length, 3, "successful replay must not submit another job");

    // Existing production and episode metadata are never overwritten: differing titles are conflicts.
    const titleConflict = await client.call("run_workflow", {
      workflow_id: "h3-image", prompt: "Conflict.", workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", production_title: "Another Title", label: "Conflict", category: "renders" },
      request_id: "fresh-conflict-title",
    });
    assert.equal(titleConflict.isError, true);
    const titleConflictData = resultData(titleConflict);
    assert.equal(titleConflictData.status, 409);
    assert.equal(titleConflictData.code, "PRODUCTION_TITLE_CONFLICT");
    assert.match(titleConflictData.error, /already exists with title "Fresh Film"/);
    const episodeConflict = await client.call("run_workflow", {
      workflow_id: "h3-image", prompt: "Conflict.", workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", episode_id: "fresh-film-main", episode_title: "Another Episode",
        label: "Conflict", category: "renders" },
      request_id: "fresh-conflict-episode",
    });
    assert.equal(episodeConflict.isError, true);
    const episodeConflictData = resultData(episodeConflict);
    assert.equal(episodeConflictData.status, 409);
    assert.equal(episodeConflictData.code, "EPISODE_TITLE_CONFLICT");
    assert.match(episodeConflictData.error, /already exists with title "Fresh Film — Main"/);
    assert.equal(graphs.length, 3, "conflicts fail before creating any job");
    const orphanEpisodeTitle = await client.call("run_workflow", {
      workflow_id: "h3-image", prompt: "Conflict.", workflow_parameters: { expand: false },
      production: { production_id: "fresh-film", episode_title: "No Episode", label: "Conflict", category: "renders" },
      request_id: "fresh-conflict-orphan",
    });
    assert.equal(orphanEpisodeTitle.isError, true);
    assert.equal(resultData(orphanEpisodeTitle).status, 400);
    assert.match(resultData(orphanEpisodeTitle).error, /episode_title requires episode_id/);
    assert.equal(graphs.length, 3);
    fresh = await (await fetch(base + "/api/productions/fresh-film")).json() as any;
    assert.equal(fresh.production.title, "Fresh Film");
    assert.equal(fresh.episodes[0].title, "Fresh Film — Main");
    assert.equal(fresh.episodes.length, 1);

    // Invalid slugs are rejected with clear validation errors and path-traversal input creates nothing.
    const badForm = new FormData();
    badForm.append("prompt", "Bad scope.");
    badForm.append("expand", "false");
    badForm.append("production_asset", JSON.stringify({ productionId: "../escape", label: "Bad", category: "renders" }));
    const badScope = await fetch(base + "/api/apps/h3-image/run", { method: "POST", body: badForm });
    assert.equal(badScope.status, 400);
    assert.match((await badScope.json() as any).error, /productionId: must be a lowercase slug/);
    assert.equal(existsSync(join(out, "escape")), false);
    assert.equal(graphs.length, 3);

    // Enriched production and History media metadata includes codecs/audio details and source run provenance.
    const sourceMetadata = await call("media_inspect", { production_id: "source-prod", asset_id: "clip-good", kind: "metadata" });
    assert.equal(sourceMetadata.width, 320);
    assert.equal(sourceMetadata.height, 180);
    assert.equal(sourceMetadata.fps, 24);
    assert.equal(sourceMetadata.frameCount, 24);
    assert.equal(sourceMetadata.videoCodec, "h264");
    assert.equal(sourceMetadata.audio, true);
    assert.equal(sourceMetadata.audioCodec, "aac");
    assert.equal(sourceMetadata.audioSampleRate, 48000);
    assert.equal(sourceMetadata.audioChannels, 2);
    assert.ok(sourceMetadata.audioDuration > 0);
    assert.equal(sourceMetadata.sourceRunId, historyId);
    assert.equal(sourceMetadata.source_run.id, historyId);
    assert.equal(sourceMetadata.source_run.receipt.engine, "riverflash");
    assert.equal(sourceMetadata.source_run.receipt.parameters.upscale, "x2");
    assert.equal(sourceMetadata.source_run.lineage.relation, "studio-scene");
    assert.equal(sourceMetadata.url, `/api/productions/source-prod/media?assetId=clip-good`);
    const sourceHead = await fetch(base + sourceMetadata.url, { method: "HEAD" });
    assert.equal(sourceHead.status, 200);
    assert.match(sourceHead.headers.get("content-type") ?? "", /video\/mp4/);
    const sourceRange = await fetch(base + sourceMetadata.url, { headers: { Range: "bytes=0-255" } });
    assert.equal(sourceRange.status, 206);
    assert.equal((await sourceRange.arrayBuffer()).byteLength, 256);
    const historyMetadata = await call("media_inspect", { history_id: historyId, kind: "metadata" });
    assert.equal(historyMetadata.videoCodec, "h264");
    assert.equal(historyMetadata.audioCodec, "aac");
    assert.equal(historyMetadata.audioSampleRate, 48000);
    assert.equal(historyMetadata.audioChannels, 2);
    assert.equal(historyMetadata.frameCount, 24);
    assert.equal(historyMetadata.receipt.engine, "riverflash");

    // Assembly auto-initializes a brand-new production and episode, archives the Library deliverable,
    // and reports it in the film catalog with mediaType/downloadUrl.
    const assembled = await call("assemble", {
      asset_ids: ["clip-good"], production_id: "fresh-assembly-film", episode_id: "fresh-assembly-episode",
      production_title: "Fresh Assembly Film", episode_title: "Fresh Assembly Episode",
      title: "Fresh Assembly Cut", category: "episodes", request_id: "assembled-fresh-1",
    });
    assert.equal(assembled.production.production_id, "fresh-assembly-film");
    assert.equal(assembled.production.production_title, "Fresh Assembly Film");
    assert.equal(assembled.production.episode_id, "fresh-assembly-episode");
    assert.equal(assembled.production.episode_title, "Fresh Assembly Episode");
    assert.equal(assembled.production_assets.length, 1);
    assert.equal(assembled.production_assets[0].category, "episodes");
    const assembledAssetId = assembled.production_assets[0].id;
    const assembledMedia = await fetch(base + assembled.outputs[0].url, { method: "HEAD" });
    assert.equal(assembledMedia.status, 200);
    assert.match(assembledMedia.headers.get("content-type") ?? "", /video\/mp4/);
    const assembledRange = await fetch(base + assembled.outputs[0].url, { headers: { Range: "bytes=0-127" } });
    assert.equal(assembledRange.status, 206);
    assert.equal((await assembledRange.arrayBuffer()).byteLength, 128);
    const assembledProduction = await (await fetch(base + "/api/productions/fresh-assembly-film")).json() as any;
    assert.equal(assembledProduction.production.title, "Fresh Assembly Film");
    assert.deepEqual(assembledProduction.episodes.map((episode: any) => [episode.id, episode.title]),
      [["fresh-assembly-episode", "Fresh Assembly Episode"]]);
    const library = await (await fetch(base + "/api/library/episodes")).json() as any;
    const film = library.episodes.find((row: any) => row.assetId === assembledAssetId);
    assert.ok(film, JSON.stringify(library.episodes.map((row: any) => row.assetId)));
    assert.equal(film.title, "Fresh Assembly Cut");
    assert.equal(film.productionId, "fresh-assembly-film");
    assert.equal(film.exists, true);
    const filmHead = await fetch(base + `/api/productions/fresh-assembly-film/media?assetId=${encodeURIComponent(assembledAssetId)}`, { method: "HEAD" });
    assert.equal(filmHead.status, 200);
    assert.match(filmHead.headers.get("content-type") ?? "", /video\/mp4/);
    const filmSearch = await call("media_search", { type: "film", production: "fresh-assembly-film" });
    const filmRow = filmSearch.items.find((row: any) => row.assetId === assembledAssetId);
    assert.ok(filmRow, JSON.stringify(filmSearch));
    assert.equal(filmRow.mediaType, "film");
    assert.match(filmRow.downloadUrl, /\/api\/productions\/fresh-assembly-film\/media\?assetId=/);
    assert.equal(filmSearch.items.some((row: any) => row.kind !== "video"), false);
    const imageSearch = await call("media_search", { type: "image", production: "fresh-assembly-film" });
    assert.equal(imageSearch.items.some((row: any) => row.assetId === assembledAssetId), false);
    const sourceFilmSearch = await call("media_search", { type: "film", production: "source-prod" });
    assert.equal(sourceFilmSearch.items.some((row: any) => row.assetId === "clip-good"), false,
      "ordinary video assets are not returned by type=film");
    const assembledMetadata = await call("media_inspect", { production_id: "fresh-assembly-film", asset_id: assembledAssetId, kind: "metadata" });
    assert.equal(assembledMetadata.videoCodec, "h264");
    assert.equal(assembledMetadata.audioCodec, "aac");
    assert.equal(assembledMetadata.audioSampleRate, 48000);
    assert.equal(assembledMetadata.audioChannels, 2);
    assert.equal(assembledMetadata.frameCount, 24);
    const assembledAgain = await call("assemble", {
      asset_ids: ["clip-good"], production_id: "fresh-assembly-film", episode_id: "fresh-assembly-episode",
      production_title: "Fresh Assembly Film", episode_title: "Fresh Assembly Episode",
      title: "Fresh Assembly Cut", category: "episodes", request_id: "assembled-fresh-1",
    });
    assert.equal(assembledAgain.job_id, assembled.job_id);
    assert.equal(assembledAgain.production_assets[0].id, assembledAssetId);
    const assembledTitleConflict = await client.call("assemble", {
      asset_ids: ["clip-good"], production_id: "fresh-assembly-film", production_title: "Wrong Title",
      title: "Wrong", request_id: "assembled-conflict-1",
    });
    assert.equal(assembledTitleConflict.isError, true);
    const assembledConflictData = resultData(assembledTitleConflict);
    assert.equal(assembledConflictData.status, 409);
    assert.equal(assembledConflictData.code, "PRODUCTION_TITLE_CONFLICT");
    assert.match(assembledConflictData.error, /Fresh Assembly Film/);
    const assembledOrphanEpisode = await client.call("assemble", {
      asset_ids: ["clip-good"], production_id: "fresh-assembly-film", episode_title: "Orphan",
      title: "Wrong", request_id: "assembled-conflict-2",
    });
    assert.equal(assembledOrphanEpisode.isError, true);
    assert.equal(resultData(assembledOrphanEpisode).status, 400);
    assert.match(resultData(assembledOrphanEpisode).error, /episode_title requires episode_id/);

    const invalidAssemble = await fetch(base + "/api/sequences/assemble", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: ["clip-good"], productionId: "../escape", title: "Bad" }) });
    assert.equal(invalidAssemble.status, 400);
    assert.match((await invalidAssemble.json() as any).error, /production_id: must be a lowercase slug/);
    assert.equal(existsSync(join(out, "escape")), false);

    // A real ffmpeg concat failure is reported as structured ASSEMBLY_VIDEO_INCOMPATIBLE.
    const incompatible = await client.call("assemble", { asset_ids: ["bad-clip"], title: "Corrupt Assembly" });
    assert.equal(incompatible.isError, true);
    const incompatibleData = resultData(incompatible);
    assert.equal(incompatibleData.status, 400);
    assert.match(incompatibleData.error, /ASSEMBLY_VIDEO_INCOMPATIBLE/);
    assert.equal(incompatibleData.issues[0].code, "ASSEMBLY_VIDEO_INCOMPATIBLE");

    // History-segment assembly still works for short chains.
    const segmentFilm = await call("assemble", {
      segments: [{ history_id: historyId, file: "out-01.mp4" }],
      production_id: "segment-film", production_title: "Segment Film", title: "Segment Cut",
      category: "episodes", request_id: "segment-fresh-1",
    });
    assert.equal(segmentFilm.production.production_title, "Segment Film");
    assert.equal(segmentFilm.production_assets.length, 1);
    const segmentProduction = await (await fetch(base + "/api/productions/segment-film")).json() as any;
    assert.equal(segmentProduction.production.title, "Segment Film");
  } finally {
    await client?.close();
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    backend.closeAllConnections();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    rmSync(out, { recursive: true, force: true });
  }
});
