import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireTextPhase, type TextPhaseRunner } from "../server/text-phase.ts";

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
  await release();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 1);
});

test("a resident ComfyUI worker keeps its process but still releases cached models", async () => {
  const { runner, calls } = fixture();
  const release = await acquireTextPhase(runner, { staysResident: true });
  assert.deepEqual(calls, ["release"]);
  await release();
  assert.deepEqual(calls, ["release", "releaseTextPhase"]);
});

test("nested intelligence tasks share one text lease and close it once", async () => {
  const { runner, calls } = fixture();
  const outer = await acquireTextPhase(runner, { staysResident: false });
  const inner = await acquireTextPhase(runner, { staysResident: false });
  assert.deepEqual(calls, ["park:true", "release"]);
  await inner();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 0);
  await outer();
  assert.equal(calls.filter((call) => call === "releaseTextPhase").length, 1);
});

test("a failed model release closes the text lease and never claims the phase", async () => {
  const { runner, calls } = fixture({ releaseError: new Error("release not confirmed") });
  await assert.rejects(acquireTextPhase(runner, { staysResident: true }), /release not confirmed/);
  assert.deepEqual(calls, ["release", "releaseTextPhase"]);
});
