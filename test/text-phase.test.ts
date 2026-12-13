import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireTextPhase, textPhaseState, type TextPhaseRunner } from "../server/text-phase.ts";

function fixture(options: { releaseError?: Error } = {}) {
  const calls: string[] = [];
  const leases: string[] = [];
  const runner: TextPhaseRunner = {
    async workspaceComfy(park) { calls.push(`park:${park}`); return new Response("{}", { status: 200 }); },
    async release(_signal, lease) {
      calls.push("release");
      if (lease) leases.push(lease);
      if (options.releaseError) throw options.releaseError;
      return { released: true };
    },
    async releaseTextPhase(lease) { calls.push("releaseTextPhase"); leases.push(lease); },
  };
  return { runner, calls, leases };
}

test("an on-demand text phase parks ComfyUI, releases models, then closes its lease", async () => {
  const { runner, calls } = fixture();
  const release = await acquireTextPhase(runner, { staysResident: false });
  assert.deepEqual(calls, ["park:true", "release"]);
  await release();
  assert.deepEqual(calls, ["park:true", "release", "releaseTextPhase"]);
  assert.equal(textPhaseState(), null);
  await release();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 1);
});

test("a resident ComfyUI worker keeps its process but still releases cached models", async () => {
  const { runner, calls } = fixture();
  const release = await acquireTextPhase(runner, { staysResident: true });
  assert.deepEqual(calls, ["release"]);
  await release();
  assert.deepEqual(calls, ["release", "releaseTextPhase"]);
  assert.equal(textPhaseState(), null);
});

test("nested tasks inside one operation group share its lease and close it once", async () => {
  const { runner, calls } = fixture();
  const outer = await acquireTextPhase(runner, { staysResident: false });
  const inner = await outer.run(() => acquireTextPhase(runner, { staysResident: false }));
  assert.deepEqual(calls, ["park:true", "release"]);
  await inner();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 0);
  await outer();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 1);
  assert.equal(textPhaseState(), null);
});

test("an unrelated concurrent operation waits instead of silently joining the lease", async () => {
  const { runner, calls } = fixture();
  const first = await acquireTextPhase(runner, { staysResident: true });
  let secondAcquired = false;
  const secondPromise = acquireTextPhase(runner, { staysResident: true }).then((release) => {
    secondAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(secondAcquired, false);
  assert.deepEqual(calls, ["release"]);
  await first();
  const second = await secondPromise;
  assert.equal(secondAcquired, true);
  assert.deepEqual(calls, ["release", "releaseTextPhase", "release"]);
  await second();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 2);
  assert.equal(textPhaseState(), null);
});

test("a stale or foreign release cannot close another operation's lease", async () => {
  const { runner, calls } = fixture();
  const first = await acquireTextPhase(runner, { staysResident: true });
  const controller = new AbortController();
  const foreign = acquireTextPhase(runner, { staysResident: true, group: "other", signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.includes("releaseTextPhase"), false);
  controller.abort(new Error("foreign canceled"));
  await assert.rejects(foreign, /foreign canceled/);
  await first();
  assert.deepEqual(calls, ["release", "releaseTextPhase"]);
});

test("an aborted waiter never takes the phase after the active group closes", async () => {
  const { runner, calls } = fixture();
  const first = await acquireTextPhase(runner, { staysResident: true });
  const controller = new AbortController();
  const waiter = acquireTextPhase(runner, { staysResident: true, signal: controller.signal });
  controller.abort(new Error("canceled"));
  await assert.rejects(waiter, /canceled/);
  await first();
  assert.deepEqual(calls, ["release", "releaseTextPhase"]);
});

test("a failed model release closes the text lease and never claims the phase", async () => {
  const { runner, calls } = fixture({ releaseError: new Error("release not confirmed") });
  await assert.rejects(acquireTextPhase(runner, { staysResident: true }), /release not confirmed/);
  assert.deepEqual(calls, ["release", "releaseTextPhase"]);
});

test("two simultaneous acquisitions reserve one ownership and the second waits", async () => {
  const { runner, calls } = fixture();
  const firstPromise = acquireTextPhase(runner, { staysResident: false });
  const secondPromise = acquireTextPhase(runner, { staysResident: false });
  const first = await firstPromise;
  assert.deepEqual(calls, ["park:true", "release"]);
  let secondSettled = false;
  void secondPromise.then(() => { secondSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(secondSettled, false);
  await first();
  const second = await secondPromise;
  assert.equal(secondSettled, true);
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 1);
  await second();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 2);
});

test("ownership is retained until the asynchronous release completes", async () => {
  const calls: string[] = [];
  let finishClose!: () => void;
  const closing = new Promise<void>((resolve) => { finishClose = resolve; });
  const runner: TextPhaseRunner = {
    async workspaceComfy() { calls.push("park"); return new Response("{}", { status: 200 }); },
    async release() { calls.push("release"); return { released: true }; },
    async releaseTextPhase() { calls.push("close-start"); await closing; calls.push("close-end"); },
  };
  const first = await acquireTextPhase(runner, { staysResident: false });
  const release = first();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls, ["park", "release", "close-start"]);
  assert.equal(textPhaseState()?.releasing, true);
  let acquired = false;
  const secondPromise = acquireTextPhase(runner, { staysResident: false }).then((value) => { acquired = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(acquired, false);
  finishClose();
  await release;
  await secondPromise;
  assert.equal(acquired, true);
  assert.deepEqual(calls, ["park", "release", "close-start", "close-end", "park", "release"]);
});
