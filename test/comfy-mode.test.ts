import {test} from "node:test";
import assert from "node:assert/strict";
import {comfyWorkerStaysResident} from "../server/comfy-mode.ts";

test("manual start keeps the ComfyUI worker resident until stop.sh", () => {
  assert.equal(comfyWorkerStaysResident({}), true, "a backend started by hand keeps ComfyUI up");
  assert.equal(comfyWorkerStaysResident({ RIVERFIELD_COMFY_KEEP: "1" }), true);
  assert.equal(comfyWorkerStaysResident({ RIVERFIELD_COMFY_KEEP: "0" }), false, "--on-demand may park the worker for a harness LLM task");
});
