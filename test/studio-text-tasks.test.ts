import assert from "node:assert/strict";
import test from "node:test";
import { StudioTextTasks } from "../server/studio-text-tasks.ts";

test("a harness task is published with its exact prompts and resumes on submit", async () => {
  const broker = new StudioTextTasks();
  broker.enable("p1");
  const answer = broker.request({
    productionId: "p1", studioId: "studio-p1", kind: "asset_analysis",
    system: "exact observer system", prompt: "exact analysis prompt",
    images: ["/tmp/sheet.png"], audio: [], videos: [], maxTokens: 1200, responseFormat: "text",
  });
  const [task] = broker.pendingFor("p1", "studio-p1");
  assert.equal(task.system, "exact observer system");
  assert.equal(task.prompt, "exact analysis prompt");
  assert.deepEqual(task.images, ["/tmp/sheet.png"]);
  broker.submit(task.id, "a canonical description");
  assert.equal(await answer, "a canonical description");
  assert.deepEqual(broker.pendingFor("p1"), []);
});

test("a disabled production is not switched to harness tasks", () => {
  const broker = new StudioTextTasks();
  assert.equal(broker.isEnabled("p1"), false);
  broker.enable("p1");
  assert.equal(broker.isEnabled("p1"), true);
  broker.disable("p1");
  assert.equal(broker.isEnabled("p1"), false);
});

test("canceling a production rejects its pending task", async () => {
  const broker = new StudioTextTasks();
  const answer = broker.request({ productionId: "p1", kind: "h3_prompt", system: "s", prompt: "p", images: [], audio: [], videos: [], responseFormat: "text" });
  broker.cancelProduction("p1");
  await assert.rejects(answer, /canceled/);
});
