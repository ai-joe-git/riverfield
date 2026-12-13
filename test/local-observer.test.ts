import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalObserverComplete } from "../server/local-observer.ts";
import type { HalogenRuntime } from "../server/halogen-runtime.ts";
import type { Runner } from "../server/runner.ts";

const runner = {
  async workspaceComfy() { return new Response("{}", { status: 200 }); },
  async release() { return { released: true }; },
  async releaseTextPhase() {},
} as unknown as Runner;

const halogen = { async ensure() { throw new Error("must not start for unsupported media"); } } as unknown as HalogenRuntime;

test("the native observer is opt-in until its own contract validation is recorded", () => {
  const previous = process.env.RIVERFIELD_HALOGEN_OBSERVER;
  try {
    delete process.env.RIVERFIELD_HALOGEN_OBSERVER;
    assert.equal(createLocalObserverComplete({ halogen, runner }), undefined);
    process.env.RIVERFIELD_HALOGEN_OBSERVER = "1";
    assert.equal(typeof createLocalObserverComplete({ halogen, runner }), "function");
  } finally {
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER = previous;
  }
});

test("native video or audio is refused instead of being silently omitted", async () => {
  const previous = process.env.RIVERFIELD_HALOGEN_OBSERVER;
  process.env.RIVERFIELD_HALOGEN_OBSERVER = "1";
  try {
    const complete = createLocalObserverComplete({ halogen, runner })!;
    await assert.rejects(complete({ system_prompt: "system", prompt: "observe", video1: {} }), /does not accept native video or audio/);
    await assert.rejects(complete({ system_prompt: "system", prompt: "observe", audio1: {} }), /does not accept native video or audio/);
  } finally {
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER = previous;
  }
});
