import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalObserverComplete } from "../server/local-observer.ts";
import type { HalogenRuntime, HalogenStatus } from "../server/halogen-runtime.ts";
import type { Runner } from "../server/runner.ts";

const runner = {
  async workspaceComfy() { return new Response("{}", { status: 200 }); },
  async release() { return { released: true }; },
  async releaseTextPhase() {},
} as unknown as Runner;

const unsupported = { async ensure() { throw new Error("must not start for unsupported media"); } } as unknown as HalogenRuntime;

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
  models: { data: [{ id: "qwen4-35b-a3b-abliterated", architecture: { input_modalities: ["text", "image"] } }] },
  identity: { ok: true, reasons: [], model: "qwen4-35b-a3b-abliterated" },
};
const capable = { async ensure() { return status; }, async status() { return status; } } as unknown as HalogenRuntime;
const png = { bytes: Buffer.from("89504e470d0a1a0a00000000", "hex"), name: "reference.png", type: "image/png" };

test("the native observer is opt-in until its own contract validation is recorded", () => {
  const previous = process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
  try {
    delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    assert.equal(createLocalObserverComplete({ halogen: capable, runner, capability: "asset" }), undefined);
    process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
    assert.equal(typeof createLocalObserverComplete({ halogen: capable, runner, capability: "asset" }), "function");
  } finally {
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = previous;
  }
});

test("native video or audio is refused instead of being silently omitted", async () => {
  const previous = process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
  process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
  try {
    const complete = createLocalObserverComplete({ halogen: unsupported, runner, capability: "asset" })!;
    await assert.rejects(complete({ system_prompt: "system", prompt: "observe", video1: {} }), /does not accept native video or audio/);
    await assert.rejects(complete({ system_prompt: "system", prompt: "observe", audio1: {} }), /does not accept native video or audio/);
  } finally {
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = previous;
  }
});

test("a truncated observer answer is retried once with a larger token budget", async () => {
  const previousEnv = process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
  const previousFetch = globalThis.fetch;
  process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const truncated = bodies.length === 1;
    return Response.json({
      choices: [{ finish_reason: truncated ? "length" : "stop", message: { content: truncated ? "incomplete description that ends at" : "A complete description." } }],
      usage: { prompt_tokens: 20, completion_tokens: 10 }, timings: { prompt_n: 20, predicted_n: 10, cache_n: 0 },
    });
  }) as typeof fetch;
  try {
    const complete = createLocalObserverComplete({ halogen: capable, runner, capability: "asset" })!;
    const result = await complete({ system_prompt: "system", prompt: "observe", max_output_tokens: 1200,
      temperature: 0.1, top_p: 0.9, top_k: 64, seed: 0, thinking: false, frame1: png });
    assert.equal(result.text, "A complete description.");
    assert.deepEqual(bodies.map((body) => body.max_tokens), [1200, 2400]);
    assert.equal(result.receipt?.finishReason, "stop");
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = previousEnv;
  }
});

test("an unbalanced quoted phrase is retried, then rejected if it persists", async () => {
  const previousEnv = process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
  const previousFetch = globalThis.fetch;
  process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "The silhouette word is “disheveled." } }],
      usage: { prompt_tokens: 20, completion_tokens: 5 }, timings: { prompt_n: 20, predicted_n: 5 } });
  }) as typeof fetch;
  try {
    const complete = createLocalObserverComplete({ halogen: capable, runner, capability: "asset" })!;
    await assert.rejects(complete({ system_prompt: "system", prompt: "observe", max_output_tokens: 1200,
      temperature: 0.1, top_p: 0.9, top_k: 64, seed: 0, thinking: false, frame1: png }), /unbalanced/);
    assert.equal(bodies.length, 2);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = previousEnv;
  }
});

test("a complete JSON observer answer ending in } is accepted", async () => {
  const previousEnv = process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
  const previousFetch = globalThis.fetch;
  process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
  const json = '{"accept":true,"observed_subject":"human","evidence":"visible","reasons":["ok"]}';
  globalThis.fetch = (async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: json } }] })) as typeof fetch;
  try {
    const complete = createLocalObserverComplete({ halogen: capable, runner, capability: "asset" })!;
    const result = await complete({ system_prompt: "system", prompt: "observe", max_output_tokens: 1200,
      temperature: 0.1, top_p: 0.9, top_k: 64, seed: 0, thinking: false, frame1: png });
    assert.equal(result.text, json);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = previousEnv;
  }
});

test("a still-truncated observer answer is rejected, not returned as canonical text", async () => {
  const previousEnv = process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
  const previousFetch = globalThis.fetch;
  process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = "1";
  globalThis.fetch = (async () => Response.json({
    choices: [{ finish_reason: "length", message: { content: "still incomplete" } }],
    usage: { prompt_tokens: 20, completion_tokens: 2 }, timings: { prompt_n: 20, predicted_n: 2 },
  })) as typeof fetch;
  try {
    const complete = createLocalObserverComplete({ halogen: capable, runner, capability: "asset" })!;
    await assert.rejects(complete({ system_prompt: "system", prompt: "observe", max_output_tokens: 1200,
      temperature: 0.1, top_p: 0.9, top_k: 64, seed: 0, thinking: false, frame1: png }), /output token limit/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousEnv === undefined) delete process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET;
    else process.env.RIVERFIELD_HALOGEN_OBSERVER_ASSET = previousEnv;
  }
});
