import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { resolveNativeWriter } from "../server/workspace-writer.ts";
import { createLocalStudioComplete } from "../server/local-studio.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import type { HalogenRuntime, HalogenStatus } from "../server/halogen-runtime.ts";
import type { Runner } from "../server/runner.ts";

const app = loadRegistry(repoRoot()).apps.find((row) => row.id === "studio-writer")!;
const runner = {
  async workspaceComfy() { return new Response("{}", { status: 200 }); },
  async release() { return { released: true }; },
  async releaseTextPhase() {},
} as unknown as Runner;

const status: HalogenStatus = {
  config: { engine: "podman", image: "image", runtimeVersion: "0.23.1", container: "c", apiBase: "http://127.0.0.1:8731",
    hostPort: 8731, modelDir: "/models", profile: "1m", context: 1_048_576, prefillMaxTok: 8192, kv8: true, vision: true,
    weightsLock: true, init: true, checkpointVariant: "qwen4-35b-a3b-ht4-abliterated-mtp1207", checkpointRel: "c.hgn",
    tokenizerRel: "tokenizer", modelId: "qwen4-35b-a3b-abliterated", checkpointModelId: "qwen4-35b-a3b-ht4-abliterated",
    sourceConfig: "/tmp/owned.json" },
  running: true, ready: true, external: false, containerRunning: true, model: "qwen4-35b-a3b-abliterated",
  context: 1_048_576, vision: true, runtimeVersion: "0.23.1",
  health: { status: "ok", engine: { responds: true }, sampling: { implemented: ["temperature", "top_p", "top_k", "min_p", "seed", "presence_penalty", "repetition_penalty"] },
    supported: ["enable_thinking"], reasoning_effort_values: ["none"], max_tokens_cap: 8192 },
  models: { data: [{ id: "qwen4-35b-a3b-abliterated", architecture: { input_modalities: ["text"] } }] },
  identity: { ok: true, reasons: [], model: "qwen4-35b-a3b-abliterated" },
};
const halogen = { async ensure() { return status; }, async status() { return status; }, configured() { return true; }, configurationError() { return null; } } as unknown as HalogenRuntime;

test("the Studio writer is mandatory and fail-closed when explicitly disabled", async () => {
  const previous = process.env.RIVERFIELD_HALOGEN_STUDIO;
  try {
    delete process.env.RIVERFIELD_HALOGEN_STUDIO;
    assert.equal(typeof createLocalStudioComplete({ halogen, runner, app }), "function");
    process.env.RIVERFIELD_HALOGEN_STUDIO = "0";
    const disabled = createLocalStudioComplete({ halogen, runner, app });
    await assert.rejects(disabled({ mode: "design", prompt: "COMMISSION: a room" }), /HALOGEN_UNAVAILABLE/);
    process.env.RIVERFIELD_HALOGEN_STUDIO = "1";
    assert.equal(typeof createLocalStudioComplete({ halogen, runner, app }), "function");
  } finally {
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_STUDIO;
    else process.env.RIVERFIELD_HALOGEN_STUDIO = previous;
  }
});

test("the Studio mode uses its exact installed system prompt and caps at the native token budget", async () => {
  const previous = process.env.RIVERFIELD_HALOGEN_STUDIO;
  const previousFetch = globalThis.fetch;
  process.env.RIVERFIELD_HALOGEN_STUDIO = "1";
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"title":"ok"}' } }] });
  }) as typeof fetch;
  try {
    const complete = createLocalStudioComplete({ halogen, runner, app })!;
    assert.equal((await complete({ mode: "design", prompt: "COMMISSION: a room", maxTokens: 300 })).text, '{"title":"ok"}');
    assert.equal(bodies[0].messages[0].content, resolveNativeWriter(app, "design").system);
    assert.equal(bodies[0].max_tokens, qwen4Profile("studio").maxTokens);
    assert.equal(bodies[0].reasoning_effort, "high");
    assert.equal(bodies[0].enable_thinking, true);
    await complete({ mode: "outline", prompt: "COMMISSION: an episode", maxTokens: 9000 });
    assert.equal(bodies[1].max_tokens, qwen4Profile("studio").maxTokens);
    assert.equal(bodies[1].messages.length, 2);
    assert.equal(JSON.stringify(bodies[1]).includes("COMMISSION: a room"), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_STUDIO;
    else process.env.RIVERFIELD_HALOGEN_STUDIO = previous;
  }
});
