import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { StudioTextTasks } from "../server/studio-text-tasks.ts";

test("a harness task is published with its exact prompts and resumes on submit", async () => {
  const broker = new StudioTextTasks();
  const answer = broker.request({
    productionId: "p1", studioId: "studio-p1", kind: "asset_analysis",
    system: "exact observer system", prompt: "exact analysis prompt",
    images: ["/tmp/sheet.png"], audio: [], videos: [], maxTokens: 1200, responseFormat: "text",
  });
  await setImmediate();
  const [task] = broker.pendingFor("p1", "studio-p1");
  assert.equal(task.system, "exact observer system");
  assert.equal(task.prompt, "exact analysis prompt");
  assert.deepEqual(task.images, ["/tmp/sheet.png"]);
  broker.submit(task.id, "a canonical description");
  assert.equal(await answer, "a canonical description");
  assert.deepEqual(broker.pendingFor("p1"), []);
});

test("canceling a production rejects its pending task", async () => {
  const broker = new StudioTextTasks();
  const answer = broker.request({ productionId: "p1", kind: "h3_prompt", system: "s", prompt: "p", images: [], audio: [], videos: [], responseFormat: "text" });
  await setImmediate();
  broker.cancelProduction("p1");
  await assert.rejects(answer, /canceled/);
});

test("waiting status retains the task and reports the remaining reference work", async () => {
  const broker = new StudioTextTasks();
  const answer = broker.request({ productionId: "p1", studioId: "s1", kind: "asset_analysis",
    system: "system", prompt: "prompt", images: ["/tmp/sheet.png"], audio: [], videos: [], maxTokens: 1200,
    responseFormat: "text", progress: { index: 3, total: 25 } });
  await setImmediate();
  const first = broker.status("p1", "s1", ["Poll studio_status"]);
  const second = broker.status("p1", "s1", ["Poll studio_status"]);
  assert.equal(first.waiting_on, "asset_analysis");
  assert.deepEqual(first.text_task_progress, { kind: "asset_analysis", index: 3, total: 25, remaining: 23 });
  assert.ok(first.pending_text_task);
  assert.equal(second.pending_text_task?.id, first.pending_text_task.id);
  assert.match(first.next[0], new RegExp(first.pending_text_task.id));
  assert.equal(first.pending_text_task.max_tokens, 1200);
  broker.submit(first.pending_text_task.id, "description");
  assert.equal(await answer, "description");
  assert.equal(broker.status("p1", "s1", []).waiting_on, null);
});

test("render requires the exact Studio permit and holds text until release", async () => {
  const broker = new StudioTextTasks();
  let releases = 0;
  broker.setRelease(async () => { releases++; });
  const run = broker.beginRender("studio");
  await setImmediate();
  const permit = broker.renderWaiting("studio");
  assert.ok(permit);
  assert.equal(broker.allowRender("another", permit), false);
  assert.equal(broker.allowRender("studio", "expired"), false);
  assert.equal(broker.allowRender("studio", permit), true);
  const unlock = await run;
  const answer = broker.request({ productionId: "p", studioId: "studio", kind: "asset_analysis",
    system: "s", prompt: "p", images: [], audio: [], videos: [], responseFormat: "text" });
  await setImmediate();
  assert.equal(releases, 0);
  assert.deepEqual(broker.pendingFor("p", "studio"), []);
  unlock();
  await setImmediate();
  assert.equal(releases, 1);
  const [task] = broker.pendingFor("p", "studio");
  assert.ok(task);
  broker.submit(task.id, "answer");
  assert.equal(await answer, "answer");
});

test("a failed ComfyUI release never publishes a task", async () => {
  const broker = new StudioTextTasks();
  broker.setRelease(async () => { throw new Error("render models still loaded"); });
  await assert.rejects(broker.request({ productionId: "p", kind: "asr", system: "s", prompt: "p",
    images: [], audio: [], videos: [], responseFormat: "text" }), /still loaded/);
  assert.deepEqual(broker.pendingFor("p"), []);
});
