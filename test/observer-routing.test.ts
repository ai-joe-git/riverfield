import assert from "node:assert/strict";
import test from "node:test";
import { chooseObserverRoute, parseObserverMode } from "../server/observer-routing.ts";
import type { WorkspaceObserver } from "../server/workspace-observer.ts";

const workspace: WorkspaceObserver = {
  chat: { baseUrl: "http://127.0.0.1:9000/v1", model: "local-vision", vision: true },
  asr: { baseUrl: "http://127.0.0.1:9000/v1", model: "qwen3-asr-0.6b" },
};

test("auto uses a complete BlackRiver observer", () => {
  assert.deepEqual(chooseObserverRoute({ requested: "auto", workspace, wantsVisual: true, wantsAsr: true }), { mode: "workspace" });
});

test("auto falls back to the native observer when the desktop model cannot do the work", () => {
  const noVision: WorkspaceObserver = { ...workspace, chat: { ...workspace.chat, vision: false } };
  const visual = chooseObserverRoute({ requested: "auto", workspace: noVision, wantsVisual: true, wantsAsr: true });
  assert.equal(visual.mode, "native");
  assert.match(String(visual.reason), /no image support/);
  const noAsr: WorkspaceObserver = { chat: workspace.chat, asrError: "No Halogen NPU ASR checkpoint" };
  const asr = chooseObserverRoute({ requested: "auto", workspace: noAsr, wantsVisual: true, wantsAsr: true });
  assert.equal(asr.mode, "native");
  assert.match(String(asr.reason), /No Halogen NPU ASR/);
  assert.equal(chooseObserverRoute({ requested: "auto", workspace: undefined, wantsVisual: true, wantsAsr: true }).mode, "native");
});

test("an explicit native request always bypasses the BlackRiver handoff", () => {
  const route = chooseObserverRoute({ requested: "native", workspace, wantsVisual: true, wantsAsr: true });
  assert.equal(route.mode, "native");
  assert.match(String(route.reason), /Explicit native/);
});

test("an explicit workspace request without a model says how to recover", () => {
  assert.throws(() => chooseObserverRoute({ requested: "workspace", wantsVisual: true, wantsAsr: true }), /analyze_scene_native/);
});

test("only auto, native and workspace are accepted", () => {
  assert.equal(parseObserverMode("native"), "native");
  assert.equal(parseObserverMode("workspace"), "workspace");
  assert.equal(parseObserverMode("something-else"), "auto");
  assert.equal(parseObserverMode(undefined), "auto");
});
