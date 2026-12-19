import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComfyEvent } from "@comfyorg/sdk";
import { loadRegistry } from "../server/registry.ts";
import { resolveValues } from "../server/runner.ts";
import { History, Meter, pickOutputs, replayableRequest, type JobLike } from "../server/history.ts";
import { parseSse, type Frame } from "../server/runner.ts";

const { apps } = loadRegistry();
const byId = (id: string) => apps.find((a) => a.id === id)!;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** A job that runs through queued → running → its end state when wait() is called. */
function fakeJob(end: "succeeded" | "failed", events: ComfyEvent[] = []): JobLike & { canceled: boolean } {
  let status = "queued";
  const started = new Date();
  return {
    id: "job-1",
    canceled: false,
    get status() { return status; },
    get outputs() {
      return status === "succeeded"
        ? [{ name: "ComfyUI_00001_.png", type: "image", nodeId: "9", contentType: "image/png", toBytes: async () => PNG },
           // core SaveVideo reports its mp4 under `images`, so the SDK says "image"
           { name: "video_00001_.mp4", type: "image", nodeId: "68", contentType: "video/mp4", toBytes: async () => PNG },
           { name: "latent.bin", type: "latent", nodeId: "3", contentType: "application/octet-stream", toBytes: async () => new Uint8Array() }]
        : [];
    },
    get error() { return status === "failed" ? { message: "CUDA out of memory", class_type: "KSampler", node_id: "3" } : null; },
    get startedAt() { return status === "queued" ? null : started; },
    get completedAt() { return status === "succeeded" || status === "failed" ? new Date(started.getTime() + 2500) : null; },
    async *events() { for (const e of events) yield e; },
    async wait() { status = "running"; await new Promise((r) => setTimeout(r, 20)); status = end; },
    async cancel() { this.canceled = true; status = "canceled"; },
  };
}

function tempHistory() {
  const dir = mkdtempSync(join(tmpdir(), "ff-history-"));
  return { dir, history: new History(dir), done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A job that stays running until the test cancels it, to exercise interruption boundaries. */
function cancelableJob(): JobLike & { cancelNow: () => void } {
  let status = "running";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Date();
  const cancel = async () => { status = "canceled"; release(); };
  return {
    id: "job-cancel",
    get status() { return status; },
    get outputs() { return []; },
    get error() { return null; },
    get startedAt() { return started; },
    get completedAt() { return status === "canceled" ? new Date() : null; },
    async *events() {},
    async wait() { await gate; },
    cancel,
    cancelNow: () => { void cancel(); },
  };
}

test("a run is recorded before it is submitted, with its inputs and the seed that was picked", () => {
  const { dir, history, done } = tempHistory();
  try {
    const app = byId("edit");
    const values = resolveValues(app, { image: { bytes: PNG, name: "me.PNG", type: "image/png" }, instruction: "add a hat" });
    const entry = history.start(app, values);
    assert.equal(entry.status, "starting");
    assert.equal(entry.values.instruction, "add a hat");
    assert.equal(typeof entry.values.seed, "number", "the resolved seed is kept, so the run can be repeated");
    assert.equal(entry.values.image, undefined, "files are not copied into the values");
    assert.deepEqual(entry.inputs.map((i) => i.file), ["input-image.png"]);
    assert.deepEqual([...readFileSync(join(dir, entry.id, "input-image.png"))], [...PNG]);
    assert.equal(history.list("edit")[0].inputs[0].url, `/api/history/${entry.id}/files/input-image.png`);
  } finally { done(); }
});

test("a job the proxy calls expired is checked again before marking it expired", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ff-history-"));
  const history = new History(dir, { recheck: async () => { const job = fakeJob("succeeded"); await job.wait(); return job; } });
  try {
    const app = byId("z-image");
    const entry = history.start(app, resolveValues(app, { prompt: "x" }));
    const expired: JobLike = {
      id: "job-1", status: "expired", outputs: [], error: null, startedAt: new Date(), completedAt: new Date(),
      async *events() {}, async wait() {}, async cancel() {},
    };
    const done = await history.follow(entry, expired);
    assert.equal(done.status, "succeeded");
    assert.deepEqual(done.outputs.map((o) => o.file), ["out-01.png", "out-02.mp4"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("following a job stores its media outputs and timings", async () => {
  const { dir, history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const entry = history.start(app, resolveValues(app, { prompt: "a fox" }));
    const progress: ComfyEvent = { kind: "progress", value: 0.5, message: null, nodesDone: 1, nodesTotal: 3, currentNode: "3",
      currentNodeClass: "KSampler", step: 4, steps: 8 };
    const done1 = await history.follow(entry, fakeJob("succeeded", [progress]));
    assert.equal(done1.status, "succeeded");
    assert.equal(done1.job, "job-1");
    assert.deepEqual(done1.outputs.map((o) => [o.file, o.type]), [["out-01.png", "image"], ["out-02.mp4", "video"]],
      "latents are skipped; an mp4 is a video whatever the SDK called it");
    assert.ok(existsSync(join(dir, entry.id, "out-01.png")));
    assert.equal(done1.seconds, 2.5);
    assert.equal(history.get(entry.id)!.progress, null, "live progress is dropped once the run ends");
    assert.equal(JSON.parse(readFileSync(join(dir, entry.id, "meta.json"), "utf-8")).status, "succeeded");
  } finally { done(); }
});

test("the app's declared output nodes come first; the backend also lists what LoadVideo was given", () => {
  const given = { name: "clip.mp4", type: "video", nodeId: "5001" };
  const made = { name: "mixed-media_00001_.mp4", type: "video", nodeId: "4852" };
  const latent = { name: "x.latent", type: "latent", nodeId: "3" };
  assert.deepEqual(pickOutputs([given, made, latent], ["4852"]), [made]);
  assert.deepEqual(pickOutputs([given, made], ["ff_hdr_save", "4852"]), [made], "declared nodes that made nothing are skipped");
  assert.deepEqual(pickOutputs([given, made, latent], []), [given, made], "no declaration: every media output");
  assert.deepEqual(pickOutputs([given, made], ["999"]), [given, made], "a wrong declaration still shows the results");
});

test("the progress bar is ours: nodes finished over the workflow's node count, never backwards, never full", () => {
  const m = new Meter(20, (id) => ({ "3": "KSampler" })[id] ?? null);
  // comfy-api-proxy's first progress_state: the one node touched so far has finished → it says 1/1 = 1.0
  assert.equal(m.feed({ value: 1, nodes_done: 1, nodes_total: 1, step: null, steps: null }).value, 0.05);
  // a per-node frame (nodes_total 0) carries the sampler steps of the running node
  const p = m.feed({ value: 0.5, nodes_done: 0, nodes_total: 0, step: 4, steps: 8, current_node: "3" });
  assert.deepEqual(p, { value: 0.075, step: 4, steps: 8, node: "KSampler" });
  // a lower frame after a drop does not move it back
  assert.equal(m.feed({ value: 0.1, nodes_done: 0, nodes_total: 0, step: 1, steps: 8 }).value, 0.075);
  // all nodes done but the job not over yet: 0.99, not 1
  assert.equal(m.feed({ value: 1, nodes_done: 20, nodes_total: 20 }).value, 0.99);
});

test("a job is followed through the raw event stream when the history has one", async () => {
  const { history, done } = tempHistory();
  const sent: Frame[] = [
    { event: "status", data: { status: "running", queue_position: null } },
    { event: "progress", data: { value: 1, nodes_done: 1, nodes_total: 1 } },
    { event: "progress", data: { value: 0.25, nodes_done: 0, nodes_total: 0, step: 2, steps: 8, current_node: "3" } },
  ];
  const seen: number[] = [];
  let entryId = "";
  const withFrames = new History(history.dir, {
    appInfo: () => ({ outputs: ["9"], nodes: 10, classOf: () => "KSampler" }),
    frames: async function* (jobId) { assert.equal(jobId, "job-1"); for (const f of sent) { yield f; seen.push(withFrames.get(entryId)!.progress?.value ?? -1); await new Promise((r) => setTimeout(r, 1)); } },
  });
  try {
    const app = byId("z-image");
    const entry = withFrames.start(app, resolveValues(app, { prompt: "a fox" }));
    entryId = entry.id;
    const ended = await withFrames.follow(entry, fakeJob("succeeded"));
    assert.equal(ended.status, "succeeded");
    assert.deepEqual(seen, [-1, 0.1, 0.125], "1/1 reads as one node of ten, then the sampler's 2/8 adds a quarter node");
    // A progress transition proves only that the node made progress; it is not a measured duration.
    assert.deepEqual(ended.timings?.nodes.map((node) => [node.id, node.class]), [["3", "KSampler"]]);
    assert.equal(ended.timings?.nodes[0].state, "last-known");
    assert.equal(ended.timings?.nodes[0].ms, undefined);
    assert.ok((ended.timings?.nodes[0].lastKnownMs ?? -1) >= 0);
  } finally { done(); }
});

test("server-sent events are read frame by frame, across chunk boundaries", async () => {
  const text = "event: progress\ndata: {\"value\": 0.5}\n\n: comment\nevent: preview\ndata: {\"data_base64\": \"AA==\",\ndata: \"content_type\": \"image/jpeg\"}\n\ndata: tail";
  const chunks = [text.slice(0, 17), text.slice(17, 40), text.slice(40)];
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch)); c.close(); } });
  const frames: Frame[] = [];
  for await (const f of parseSse(body)) frames.push(f);
  assert.deepEqual(frames, [
    { event: "progress", data: { value: 0.5 } },
    { event: "preview", data: { data_base64: "AA==", content_type: "image/jpeg" } },
    { event: "message", data: { text: "tail" } },
  ]);
});

test("a failed job keeps the node and the message", async () => {
  const { history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const entry = await history.follow(history.start(app, resolveValues(app, { prompt: "x" })), fakeJob("failed"));
    assert.equal(entry.status, "failed");
    assert.deepEqual(entry.error, { message: "CUDA out of memory", class_type: "KSampler", node: "3" });
  } finally { done(); }
});

test("a submit that never reached the backend is marked failed with the reason", () => {
  const { history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const entry = history.start(app, resolveValues(app, { prompt: "x" }));
    history.fail(entry, "Set COMFY_BASE_URL to the gateway URL");
    assert.equal(history.get(entry.id)!.status, "failed");
    assert.equal(history.get(entry.id)!.error!.message, "Set COMFY_BASE_URL to the gateway URL");
  } finally { done(); }
});

test("deleting a run that is still being submitted cancels its job once it exists", async () => {
  const { dir, history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const entry = history.start(app, resolveValues(app, { prompt: "x" }));
    assert.ok(history.remove(entry.id));
    assert.ok(!existsSync(join(dir, entry.id)));
    const job = fakeJob("succeeded");
    await history.follow(entry, job);
    assert.ok(job.canceled);
    assert.equal(history.list().length, 0);
  } finally { done(); }
});

test("runs that were going when the server stopped are lost or followed again", async () => {
  const { dir, history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const orphan = history.start(app, resolveValues(app, { prompt: "never submitted" }));
    const pending = history.start(app, resolveValues(app, { prompt: "submitted" }));
    const asFile = JSON.parse(readFileSync(join(dir, pending.id, "meta.json"), "utf-8"));
    asFile.job = "job-1"; asFile.status = "running";
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, pending.id, "meta.json"), JSON.stringify(asFile));

    const stale = history.start(app, resolveValues(app, { prompt: "submitted yesterday" }));
    const staleFile = JSON.parse(readFileSync(join(dir, stale.id, "meta.json"), "utf-8"));
    staleFile.job = "job-old"; staleFile.status = "running"; staleFile.created = new Date(Date.now() - 864e5).toISOString();
    writeFileSync(join(dir, stale.id, "meta.json"), JSON.stringify(staleFile));

    const production = history.start(app, resolveValues(app, { prompt: "long production" }));
    const productionPath = join(dir, production.id, "meta.json");
    const productionFile = JSON.parse(readFileSync(productionPath, "utf-8"));
    productionFile.job = "job-production";
    productionFile.status = "running";
    productionFile.created = new Date(Date.now() - 4 * 3600_000).toISOString();
    productionFile.production = { productionId: "fixture" };
    writeFileSync(productionPath, JSON.stringify(productionFile));

    const restarted = new History(dir);
    const asked: string[] = [];
    await restarted.resume(async (id) => { asked.push(id); return fakeJob("succeeded"); }, entry => entry.production ? 48 * 3600_000 : 3600_000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(restarted.get(orphan.id)!.status, "lost");
    assert.equal(restarted.get(pending.id)!.status, "succeeded");
    assert.equal(restarted.get(stale.id)!.status, "lost");
    assert.equal(restarted.get(production.id)!.status, "succeeded");
    assert.deepEqual(asked.sort(), ["job-1", "job-production"]);
  } finally { done(); }
});

test("file names are checked before touching the disk", () => {
  const { history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const entry = history.start(app, resolveValues(app, { prompt: "x" }));
    assert.equal(history.file(entry.id, "../meta.json"), null);
    assert.equal(history.file(entry.id, "meta.json"), null);
    assert.equal(history.file("../../etc", "out-01.png"), null);
    assert.equal(history.remove("../x"), false);
  } finally { done(); }
});

test("a poll that cannot reach the backend is retried; a backend answer that the job is gone is not", async () => {
  const { waitPatiently, isTransient, patienceFor } = await import("../server/history.ts");
  let calls = 0;
  const flaky = { async wait() { calls++; if (calls < 3) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); } };
  const log: string[] = [];
  const t0 = Date.now();
  await waitPatiently(flaky, 60_000, 60_000, (m) => log.push(m));
  assert.equal(calls, 3);
  assert.equal(log.length, 2);
  assert.ok(Date.now() - t0 >= 2000, "backs off between attempts");

  const gone = { async wait() { throw Object.assign(new Error("job not found"), { httpStatus: 404 }); } };
  await assert.rejects(() => waitPatiently(gone, 60_000, 60_000), /job not found/);
  const proxy = Object.assign(new Error("Bad Gateway"), { httpStatus: 502 });
  assert.equal(isTransient(proxy), true);
  assert.equal(isTransient(new Error("job x not terminal after 10ms (status=running)")), false);
  assert.equal(isTransient(Object.assign(new Error("bad request"), { httpStatus: 400 })), false);
  assert.equal(patienceFor(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), 600_000), 120_000, "a dead local port is given up faster than a cold start");
  assert.equal(patienceFor(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }), 600_000), 600_000);
});

test("on a hosted demo each visitor sees, opens, cancels and deletes only their own runs", async () => {
  const { history, done } = tempHistory();
  try {
    const app = byId("edit");
    const run = (owner?: string, requestKey?: string) => history.start(app, resolveValues(app,
      { image: { bytes: PNG, name: "me.png", type: "image/png" }, instruction: "x" }), undefined, requestKey, owner);
    const alice = run("a".repeat(32), "alice-request");
    const bob = run("b".repeat(32), "bob-request");
    const old = run();   // from before owners existed
    const A = "a".repeat(32), B = "b".repeat(32);
    assert.deepEqual(history.list(undefined, 300, A).map((e) => e.id), [alice.id]);
    assert.equal(history.list().length, 3, "no owner asked for (local use, the active-run count): every run");
    assert.equal(history.get(bob.id, A), null);
    assert.equal(history.get(old.id, A), null, "a run without an owner belongs to no visitor");
    assert.ok(history.get(alice.id, A));
    assert.equal("owner" in history.list(undefined, 300, A)[0], false, "the owner id is never sent to the browser");
    assert.equal(history.findRequest("alice-request", A)?.id, alice.id);
    assert.equal(history.findRequest("bob-request", A), undefined);
    assert.equal(history.file(bob.id, "input-image.png", A), null);
    assert.ok(history.file(bob.id, "input-image.png", B));
    assert.equal(history.preview(bob.id, A), null);
    assert.equal(await history.cancel(bob.id, A), false);
    assert.equal(history.remove(bob.id, A), false);
    assert.ok(history.get(bob.id, B), "still there for its owner");
    assert.ok(history.remove(bob.id, B));
  } finally { done(); }
});

test("a completed node keeps its measured duration when a later node is interrupted", async () => {
  const { dir, done } = tempHistory();
  const job = cancelableJob();
  const frames = async function* () {
    yield { event: "status", data: { status: "running" } };
    yield { event: "progress", data: { value: 0.25, nodes_done: 0, nodes_total: 0, step: 1, steps: 2, current_node: "3" } };
    await new Promise((r) => setTimeout(r, 25));
    yield { event: "executed", data: { node: "3" } };
    yield { event: "progress", data: { value: 0.5, nodes_done: 0, nodes_total: 0, step: 2, steps: 2, current_node: "4" } };
    await new Promise((r) => setTimeout(r, 25));
  };
  const withFrames = new History(dir, {
    appInfo: () => ({ outputs: [], nodes: 10, classOf: () => "KSampler" }),
    frames,
  });
  try {
    const app = byId("z-image");
    const entry = withFrames.start(app, resolveValues(app, { prompt: "x" }));
    const following = withFrames.follow(entry, job);
    await new Promise((r) => setTimeout(r, 80));
    await withFrames.cancel(entry.id);
    const ended = await following;
    assert.equal(ended.status, "canceled");
    const nodes = ended.timings?.nodes ?? [];
    const completed = nodes.find((node) => node.id === "3");
    const interrupted = nodes.find((node) => node.id === "4");
    assert.equal(completed?.state, "measured");
    assert.ok((completed?.ms ?? -1) >= 0 && (completed?.ms ?? Infinity) < 5000);
    assert.equal(interrupted?.state, "interrupted");
    assert.equal(interrupted?.ms, undefined);
    assert.ok(interrupted?.interruptedAt);
    assert.equal(ended.timings?.terminalStatus, "canceled");
    assert.ok(!nodes.some((node) => (node.ms ?? 0) > 5000), "a cancellation never becomes a measured node duration");
  } finally { done(); }
});

test("a progress-only stream never reports a measured duration", async () => {
  // comfy-api-proxy 0.1.6 translates only progress/progress_state to SSE frames:
  // ComfyUI's `executing`/`executed` never reach this process. The timing model must
  // therefore degrade to last-known, never invent a measured node duration.
  const { dir, done } = tempHistory();
  const job = cancelableJob();
  const frames = async function* () {
    yield { event: "status", data: { status: "running" } };
    yield { event: "progress", data: { value: 0.1, nodes_done: 0, nodes_total: 0, step: 1, steps: 2, current_node: "3" } };
    await new Promise((r) => setTimeout(r, 25));
    yield { event: "progress", data: { value: 0.5, nodes_done: 2, nodes_total: 4, step: 1, steps: 2, current_node: "4" } };
    await new Promise((r) => setTimeout(r, 25));
  };
  const withFrames = new History(dir, {
    appInfo: () => ({ outputs: [], nodes: 10, classOf: () => "KSampler" }),
    frames,
  });
  try {
    const app = byId("z-image");
    const entry = withFrames.start(app, resolveValues(app, { prompt: "x" }));
    const following = withFrames.follow(entry, job);
    await new Promise((r) => setTimeout(r, 80));
    await withFrames.cancel(entry.id);
    const ended = await following;
    const nodes = ended.timings?.nodes ?? [];
    assert.ok(nodes.length >= 1);
    assert.ok(!nodes.some((node) => node.state === "measured"), "no executed event means no measured duration");
    const first = nodes.find((node) => node.id === "3");
    assert.equal(first?.state, "last-known");
    assert.ok((first?.ms ?? -1) < 0, "last-known time is never exposed as ms");
    assert.ok((first?.lastKnownMs ?? 0) >= 0);
    assert.equal(ended.timings?.measuredNodes, 0);
    assert.equal(ended.timings?.terminalStatus, "canceled");
  } finally { done(); }
});

test("a failed request key is retried under a fresh key, never replayed", () => {
  const { history, done } = tempHistory();
  try {
    const first = history.start(byId("h3-dwd-director"), {}, undefined, "run:x", undefined);
    assert.equal(history.retryKey("run:x"), "run:x-r1");
    const second = history.start(byId("h3-dwd-director"), {}, undefined, "run:x-r1", undefined);
    assert.equal(history.retryKey("run:x"), "run:x-r2");
    assert.notEqual(first.id, second.id);
    assert.equal(replayableRequest({ status: "succeeded" }), true);
    assert.equal(replayableRequest({ status: "running" }), true);
    for (const status of ["failed", "canceled", "expired", "lost"])
      assert.equal(replayableRequest({ status }), false, status);
    assert.equal(replayableRequest(undefined), false);
  } finally { done(); }
});

test("a restart does not mark a DWD batch parent lost when it has a durable manifest", async () => {
  const { dir, history, done } = tempHistory();
  try {
    const app = byId("h3-dwd-director");
    const entry = history.start(app, resolveValues(app, { prompt: "batch", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 100, prompt: "x" }] }) }),
      undefined, "batch-request", undefined, { render: { dwdBatch: { total: 1, completed: 0, failed: 0 } } });
    const { writeFileSync } = await import("node:fs");
    const child = history.start(app, resolveValues(app, { prompt: "child" }), undefined, "child-request");
    const childFile = JSON.parse(readFileSync(join(dir, child.id, "meta.json"), "utf-8"));
    childFile.job = "child-job"; childFile.status = "running";
    writeFileSync(join(dir, child.id, "meta.json"), JSON.stringify(childFile));
    writeFileSync(join(dir, entry.id, "dwd-batch.json"), JSON.stringify({ version: 1, parts: [{ state: "running", historyId: child.id }] }));
    const restarted = new History(dir);
    await restarted.resume(async () => fakeJob("succeeded"), 3600_000);
    assert.notEqual(restarted.get(entry.id)!.status, "lost");
    assert.equal(restarted.get(entry.id)!.status, "queued");
  } finally { done(); }
});


test("a succeeded job fails when its output download fails or it produced no media", async () => {
  const { history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const broken: JobLike = {
      id: "job-broken", status: "succeeded", error: null,
      get startedAt() { return new Date(); }, get completedAt() { return new Date(); },
      get outputs() { return [{ name: "result.png", type: "image", nodeId: "9", contentType: "image/png",
        toBytes: async () => { throw new Error("object storage unavailable"); } }]; },
      async *events() {}, async wait() {}, async cancel() {},
    };
    const failed = await history.follow(history.start(app, resolveValues(app, { prompt: "x" })), broken);
    assert.equal(failed.status, "failed");
    assert.match(failed.error?.message ?? "", /could not download result\.png.*object storage unavailable/);

    const empty: JobLike = {
      id: "job-empty", status: "succeeded", error: null,
      get startedAt() { return new Date(); }, get completedAt() { return new Date(); },
      outputs: [], async *events() {}, async wait() {}, async cancel() {},
    };
    const missing = await history.follow(history.start(app, resolveValues(app, { prompt: "x" })), empty);
    assert.equal(missing.status, "failed");
    assert.match(missing.error?.message ?? "", /finished without a text, image, video, audio or 3D output/);
  } finally { done(); }
});

test("a native RiverFlash job cannot be reattached after restart and reports that reason", async () => {
  const { dir, history, done } = tempHistory();
  try {
    const app = byId("z-image");
    const entry = history.start(app, resolveValues(app, { prompt: "native" }));
    const { writeFileSync } = await import("node:fs");
    const file = JSON.parse(readFileSync(join(dir, entry.id, "meta.json"), "utf-8"));
    file.job = "rf-fixture"; file.status = "running";
    writeFileSync(join(dir, entry.id, "meta.json"), JSON.stringify(file));
    const restarted = new History(dir);
    await restarted.resume(async (id) => {
      if (id.startsWith("rf-")) throw new Error("RIVERFLASH_JOB_INTERRUPTED: native RiverFlash jobs cannot be reattached after a server restart");
      return fakeJob("succeeded");
    }, 3600_000);
    const lost = restarted.get(entry.id)!;
    assert.equal(lost.status, "lost");
    assert.match(lost.error?.message ?? "", /RIVERFLASH_JOB_INTERRUPTED.*native RiverFlash/);
  } finally { done(); }
});

test("production segment progress folds into the overall production fraction, never the segment's own percentage", () => {
  const { history, done } = tempHistory();
  try {
    const app = byId("h3-fl2va-riverflash");
    const values = resolveValues(app, { prompt: "A 60-second brief.", duration: 60, segment_duration: 15, superprompt: true });
    const entry = history.start(app, values);
    history.begin(entry);
    // Segment 3 of 4 renders at 83% of the SEGMENT: the parent bar shows the production
    // fraction (2 + 0.83) / 4 = 45.75% and the stage names the current segment.
    history.setProductionSegmentProgress(entry.id, 3, 4, { value: 0.83, step: 41, steps: 50, node: "RiverFlash" },
      "Segment 3/4 — RiverFlash native HIP");
    const parent = history.get(entry.id)!;
    assert.ok(parent.progress, "the parent carries live progress");
    assert.ok(Math.abs(parent.progress!.value - (2 + 0.83) / 4) < 1e-9);
    assert.equal(parent.progress!.node, "Segment 3/4 — RiverFlash native HIP");
    assert.equal(parent.progress!.step, 41, "the segment's internal step stays visible next to its stage");
    // While the segment waits for GPU memory (no child progress yet) the bar sits at the
    // segment boundary and the stage says so.
    history.setProductionSegmentProgress(entry.id, 2, 4, null, "Waiting for GPU memory — segment 2/4");
    const waiting = history.get(entry.id)!;
    assert.ok(Math.abs(waiting.progress!.value - 1 / 4) < 1e-9);
    assert.equal(waiting.progress!.node, "Waiting for GPU memory — segment 2/4");
    // The last segment completing fills the production slice.
    history.setProductionSegmentProgress(entry.id, 4, 4, { value: 1, step: 50, steps: 50, node: "RiverFlash" },
      "Segment 4/4 — RiverFlash native HIP");
    const complete = history.get(entry.id)!;
    assert.ok(Math.abs(complete.progress!.value - 1) < 1e-9);
  } finally { done(); }
});
