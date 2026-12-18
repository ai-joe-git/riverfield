import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aKX0AAAAASUVORK5CYII=", "base64");

async function listen(server: any) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

test("five H3 submissions queue FIFO without a 409 and execute one at a time", { timeout: 30_000 }, async () => {
  const out = mkdtempSync("/tmp/riverfield-mcp-queue-");
  const jobs = new Map<string, { id: string; status: string; created: string; started: string; finished: string | null; kind?: string }>();
  let nextJob = 0;
  let nextCompilerJob = 0;
  const COMPILED_ENVELOPE = [
    "<<<PREPEND>>>",
    "integrated_multimodal_description: A quiet animated scene in a rainy mountain station at night.",
    "<<<PROMPTS>>>",
    "<<<CLIP>>>",
    "[Shot 1] [no dialogue] Rain falls as the camera slowly pushes in.",
    "<<<APPEND>>>",
    "overall_soundscape: Steady gentle rain continues throughout the shot.",
    "non_diegetic_music: N/A",
    "<<<END>>>",
  ].join("\n");
  let active: string | null = null;
  let memoryBlockedUntil = 0;
  let maxConcurrent = 0;
  let backendPort = 0;
  const started: string[] = [];
  const finish = (id: string) => {
    const job = jobs.get(id); if (!job) return;
    job.status = "succeeded"; job.finished = new Date().toISOString();
    if (active === id) active = null;
  };
  const backend = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://mock");
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/") return send(200, { ok: true });
    if (url.pathname === "/riverfield/admission") {
      if (Date.now() < memoryBlockedUntil)
        return send(409, { code: "MEMORY_PRESSURE", error: "MEMORY_PRESSURE: render needs 101417 MiB RAM and 24576 MiB device headroom." });
      return send(200, { admitted: true });
    }
    if (url.pathname === "/riverfield/prepare") return send(200, { freed: false });
    if (/^\/api\/v2\/assets\/[^/]+\/content$/.test(url.pathname) && /-text\/content$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(COMPILED_ENVELOPE);
    }
    if (url.pathname === "/fixture.png" || /^\/api\/v2\/assets\/[^/]+\/content$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      return res.end(PNG);
    }
    if (url.pathname === "/fixture.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(COMPILED_ENVELOPE);
    }
    if (url.pathname.startsWith("/object_info/")) return send(200, { [url.pathname.split("/").at(-1)!]: {} });
    if (url.pathname === "/api/v2/jobs" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = Buffer.concat(chunks).toString("utf8");
      const now = new Date().toISOString();
      if (/TextGenerateV2|SaveText/.test(payload)) {
        const id = `compiler-job-${++nextCompilerJob}`;
        jobs.set(id, { id, status: "succeeded", created: now, started: now, finished: now, kind: "compiler" });
        return send(201, { id, status: "queued", created_at: now, started_at: now, completed_at: null,
          urls: { self: `http://127.0.0.1:${backendPort}/api/v2/jobs/${id}` }, outputs: [] });
      }
      const id = `queue-job-${++nextJob}`;
      jobs.set(id, { id, status: "running", created: now, started: now, finished: null });
      active = id; started.push(id); maxConcurrent = Math.max(maxConcurrent, active ? 1 : 0);
      return send(201, { id, status: "queued", created_at: now, started_at: now, completed_at: null,
        urls: { self: `http://127.0.0.1:${backendPort}/api/v2/jobs/${id}` }, outputs: [] });
    }
    if (url.pathname.startsWith("/api/v2/jobs/")) {
      const id = url.pathname.split("/").at(-1)!;
      const job = jobs.get(id);
      if (!job) return send(404, {});
      if (req.method === "DELETE") { finish(id); return send(200, { canceled: true }); }
      return send(200, { id: job.id, status: job.status, created_at: job.created, started_at: job.started,
        completed_at: job.finished, urls: { self: `http://127.0.0.1:${backendPort}/api/v2/jobs/${id}` },
        outputs: job.status === "succeeded" ? [job.kind === "compiler"
          ? { id: `${id}-text`, node_id: "save", name: "out.txt", file_path: "output/out.txt",
              type: "text", content_type: "text/plain", url: `http://127.0.0.1:${backendPort}/fixture.txt` }
          : { id: `${id}-image`, node_id: "9", name: "image.png", file_path: "output/image.png",
              type: "image", content_type: "image/png", url: `http://127.0.0.1:${backendPort}/fixture.png` }] : [] });
    }
    return send(404, {});
  });
  backendPort = await listen(backend);
  const reservation = createServer(), port = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts"], {
    env: { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
      COMFY_BASE_URL: `http://127.0.0.1:${backendPort}`, RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0",
      RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0", RIVERFIELD_MEMORY_RETRY_MS: "50,50,50" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout!.on("data", (data) => log += data);
  server.stderr!.on("data", (data) => log += data);
  let client: StudioMcp | undefined;
  const wait = async <T>(read: () => Promise<T | undefined>, timeoutMs = 8_000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`condition not reached: ${log}`);
  };
  try {
    await wait(async () => log.includes("riverfield on") ? true : undefined, 15_000);
    client = new StudioMcp(base + "/mcp");
    const submitted: any[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const result = await client.call("run_workflow", {
        workflow_id: "h3-dwd-t2v",
        prompt: `Queue test ${index}: a calm animated train platform at night as rain falls gently.`,
        request_id: `queue-request-${index}`,
      });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      submitted.push(resultData(result));
    }
    await wait(async () => started.length >= 1 ? true : undefined);
    assert.equal(started.length, 1, "only the first job reaches GPU admission while it runs");
    const first = await wait(async () => {
      const job = resultData(await client!.call("job", { job_id: submitted[0].job_id }));
      return job.status === "running" ? job : undefined;
    });
    assert.equal(first.status, "running");
    const queued = [];
    for (const job of submitted.slice(1)) {
      const state = resultData(await client.call("job", { job_id: job.job_id }));
      queued.push(state);
    }
    assert.ok(queued.every((job: any) => job.status === "queued"), JSON.stringify(queued.map((job: any) => [job.status, job.queue])));
    assert.deepEqual(queued.map((job: any) => job.queue), [1, 2, 3, 4]);
    assert.equal(maxConcurrent, 1, "the queue never starts two GPU jobs at once");

    // A queued job can be canceled before it ever reaches the backend.
    const sixth = resultData(await client.call("run_workflow", {
      workflow_id: "h3-dwd-t2v", prompt: "Queue cancel test: an empty quiet station platform at night with rain.", request_id: "queue-request-6",
    }));
    const canceled = resultData(await client.call("job", { job_id: sixth.job_id, cancel: true }));
    assert.equal(canceled.cancel_requested, true);
    const sixthState = await wait(async () => {
      const job = resultData(await client!.call("job", { job_id: sixth.job_id }));
      return job.status === "canceled" ? job : undefined;
    });
    assert.equal(sixthState.status, "canceled");
    assert.equal(started.length, 1, "a canceled queued job is never submitted");

    // Drain the first job. The next admission is briefly memory-blocked, so it stays queued
    // and retries instead of failing or loading another model.
    memoryBlockedUntil = Date.now() + 200;
    finish(started[0]);
    await wait(async () => started.length >= 2 ? true : undefined, 5_000);
    const second = await wait(async () => {
      const job = resultData(await client!.call("job", { job_id: submitted[1].job_id }));
      return job.status === "running" ? job : undefined;
    }, 5_000);
    assert.equal(second.status, "running");
    // Finish each H3 job as it starts; compilation happens between GPU jobs.
    await wait(async () => {
      for (const id of [...jobs.keys()]) if (jobs.get(id)?.status === "running") finish(id);
      const statuses = [];
      for (const job of submitted) statuses.push(resultData(await client!.call("job", { job_id: job.job_id })).status);
      return statuses.every((status: string) => status === "succeeded") ? statuses : undefined;
    }, 10_000);
    assert.deepEqual(started, ["queue-job-1", "queue-job-2", "queue-job-3", "queue-job-4", "queue-job-5"]);
    assert.equal(maxConcurrent, 1);
    assert.ok(!log.includes("MEMORY_PRESSURE"), "the accepted requests were not rejected with 409");

    // A job that reaches the head while memory is unavailable stays queued and cancellable.
    memoryBlockedUntil = Date.now() + 60_000;
    const waiting = resultData(await client.call("run_workflow", {
      workflow_id: "h3-dwd-t2v", prompt: "Queue memory test: a calm rainy station platform at night with no people.", request_id: "queue-request-7",
    }));
    const waitingState = await wait(async () => {
      const job = resultData(await client!.call("job", { job_id: waiting.job_id }));
      return job.status === "queued" && job.queue === 0 ? job : undefined;
    }, 5_000);
    assert.equal(waitingState.status, "queued");
    assert.equal(waitingState.queue, 0, "the head-of-queue job reports waiting for memory");
    assert.equal(started.length, 5, "a memory-blocked job is not submitted to the backend");
    const canceledWaiting = resultData(await client.call("job", { job_id: waiting.job_id, cancel: true }));
    assert.equal(canceledWaiting.cancel_requested, true);
    const canceledState = await wait(async () => {
      const job = resultData(await client!.call("job", { job_id: waiting.job_id }));
      return job.status === "canceled" ? job : undefined;
    }, 5_000);
    assert.equal(canceledState.status, "canceled");
    assert.equal(started.length, 5, "a canceled memory-waiting job never reaches the backend");
    memoryBlockedUntil = 0;

    const replay = resultData(await client.call("run_workflow", {
      workflow_id: "h3-dwd-t2v", prompt: "Queue test 1: a calm animated train platform at night as rain falls gently.", request_id: "queue-request-1",
    }));
    assert.equal(replay.job_id, submitted[0].job_id, "the same request key returns the original job");
    assert.equal(started.length, 5, "a duplicate request never reaches the backend again");
  } finally {
    await client?.close();
    server.kill("SIGTERM");
    if (server.exitCode === null) await once(server, "exit");
    backend.closeAllConnections();
    await new Promise<void>((done) => backend.close(() => done()));
    rmSync(out, { recursive: true, force: true });
  }
});
