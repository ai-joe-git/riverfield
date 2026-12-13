import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { resolveNativeWriter, validateWorkspaceWriter, workspaceWriterParameters, writerHash,
  writeWorkspaceCompletion, writeWorkspacePrompt, type WriterReceipt } from "../server/workspace-writer.ts";
import { compactWriterReceipt, localPromptEnhancerEligible, localText, workspaceWriterFromHalogen } from "../server/local-writer.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import type { HalogenStatus } from "../server/halogen-runtime.ts";

const app = loadRegistry(repoRoot()).apps.find((row) => row.id === "prompt-enhancer")!;
const writer = validateWorkspaceWriter({
  baseUrl: "http://127.0.0.1:8731/v1", model: "qwen4-35b-a3b-abliterated", vision: true, backend: "halogen",
  sampling: ["temperature", "top_p", "top_k", "min_p", "seed", "presence_penalty", "repetition_penalty"],
  reasoningNone: true, enableThinking: true, noStore: false, tokenCap: 1_048_576,
});

const status: HalogenStatus = {
  config: { engine: "podman", image: "ghcr.io/peonist-ai/halogen-flash-server:0.23.1", runtimeVersion: "0.23.1",
    container: "riverfield-halogen-flash", apiBase: "http://127.0.0.1:8731", hostPort: 8731, modelDir: "/models",
    profile: "1m", context: 1_048_576, prefillMaxTok: 8192, kv8: true, vision: true, weightsLock: true, init: true,
    checkpointVariant: "qwen4-35b-a3b-ht4-abliterated-mtp1207", checkpointRel: "presets/x/model.hgn",
    tokenizerRel: "presets/x/tokenizer", modelId: "qwen4-35b-a3b-abliterated",
    checkpointModelId: "qwen4-35b-a3b-ht4-abliterated", sourceConfig: "/tmp/owned.json" },
  running: true, ready: true, external: false, containerRunning: true,
  model: "qwen4-35b-a3b-abliterated", context: 1_048_576, vision: true, runtimeVersion: "0.23.1",
  health: { status: "ok", model: "qwen4-35b-a3b-abliterated", context: 1_048_576, engine: { responds: true },
    vision: { enabled: true }, slots: 1, kv_cache: "8-bit", max_tokens_cap: 1_048_576,
    sampling: { implemented: ["temperature", "top_p", "top_k", "min_p", "seed", "presence_penalty", "repetition_penalty"] },
    supported: ["enable_thinking"], reasoning_effort_values: ["low", "high", "xhigh", "off", "none"],
    structured_output: { enabled: true } },
  models: { data: [{ id: "qwen4-35b-a3b-abliterated", max_tokens_cap: 1_048_576, architecture: { input_modalities: ["text", "image"] } }] },
  identity: { ok: true, reasons: [], model: "qwen4-35b-a3b-abliterated" },
};

test("a verified Halogen status becomes the existing WorkspaceWriter contract", () => {
  const local = workspaceWriterFromHalogen(status)!;
  assert.equal(local.backend, "halogen");
  assert.equal(local.baseUrl, "http://127.0.0.1:8731/v1");
  assert.equal(local.model, "qwen4-35b-a3b-abliterated");
  assert.equal(local.vision, true);
  assert.equal(local.noStore, false);
  assert.equal(local.tokenCap, 1_048_576);
  assert.equal(local.runtimeVersion, "0.23.1");
  assert.equal(local.reasoningNone, true);
  assert.equal(local.enableThinking, true);
  assert.deepEqual(local.sampling, ["temperature", "top_k", "top_p", "min_p", "repetition_penalty", "presence_penalty", "seed"]);
  assert.equal(workspaceWriterFromHalogen({ ...status, identity: { ok: false, reasons: ["wrong"], model: "" } }), null);
});

test("only the standalone text-only Prompt Enhancer is eligible for the native path", () => {
  assert.equal(localPromptEnhancerEligible("prompt-enhancer", { prompt_mode: "t2va", prompt: "A shot." }), true);
  assert.equal(localPromptEnhancerEligible("prompt-enhancer", { prompt_mode: "ref2va", prompt: "A shot.", writer_backend: "comfyui" }), false,
    "an explicit native Qwen3.8 selection must reach the installed ComfyUI graph, never Halogen");
  assert.equal(localPromptEnhancerEligible("prompt-enhancer", { prompt_mode: "ref2va", prompt: "A shot.", writer_backend: "halogen" }), true);
  const previous = process.env.RIVERFIELD_HALOGEN_LTX;
  delete process.env.RIVERFIELD_HALOGEN_LTX;
  assert.equal(localPromptEnhancerEligible("ltx-prompt-generator", { prompt_mode: "t2v", prompt: "A shot." }), true);
  process.env.RIVERFIELD_HALOGEN_LTX = "0";
  assert.equal(localPromptEnhancerEligible("ltx-prompt-generator", { prompt_mode: "t2v", prompt: "A shot." }), false);
  process.env.RIVERFIELD_HALOGEN_LTX = "1";
  try {
    assert.equal(localPromptEnhancerEligible("ltx-prompt-generator", { prompt_mode: "t2v", prompt: "A shot." }), true);
  } finally {
    if (previous === undefined) delete process.env.RIVERFIELD_HALOGEN_LTX;
    else process.env.RIVERFIELD_HALOGEN_LTX = previous;
  }
  assert.equal(localPromptEnhancerEligible("prompt-enhancer", { prompt_mode: "t2va", prompt: "A shot.", video1: {} }), false);
  assert.equal(localPromptEnhancerEligible("h3-dwd-t2v", { prompt_mode: "t2va", prompt: "A shot." }), false);
  assert.equal(localPromptEnhancerEligible("prompt-enhancer", { prompt_mode: "t2va", prompt: "  " }), false);
});

test("the prompt enhancer uses image-first content, its own system prompt and an explicit cache policy", async () => {
  const png = { bytes: Buffer.from("89504e470d0a1a0a00000000", "hex"), name: "reference.png" };
  let body: any;
  const text = await writeWorkspacePrompt(writer, app, {
    mode: "t2va", prompt: "A quiet room.", media: { image2: png, image1: png },
    imagesFirst: true, maxChars: 20_000, promptCacheKey: "riverfield:test:t2va:abc",
    audit: { segment: 1, brief: "A quiet room.", references: [], save: (receipt: WriterReceipt) => {
      const compact = compactWriterReceipt(receipt);
      assert.equal(compact.backend, "halogen");
      assert.equal(compact.model, writer.model);
      assert.equal(compact.systemSha256.length, 64);
    } },
  }, async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "x".repeat(13_500) } }],
      usage: { prompt_tokens: 120, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 100 } },
      timings: { prompt_n: 120, predicted_n: 400 } });
  });
  assert.equal(text.length, 13_500);
  assert.deepEqual(body.messages.map((m: any) => m.role), ["system", "user"]);
  assert.equal(body.messages[0].content, resolveNativeWriter(app, "t2va").system);
  assert.equal(body.messages[1].content[0].type, "image_url");
  assert.equal(body.messages[1].content[1].type, "image_url");
  assert.equal(body.messages[1].content[2].type, "text");
  assert.equal(body.messages[1].content[2].text, "A quiet room.");
  assert.equal(body.prompt_cache_policy, "default");
  assert.equal(body.prompt_cache_key, "riverfield:test:t2va:abc");
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.temperature, 0.7);
  assert.equal(body.top_k, 64);
  assert.equal(body.prompt_cache_policy, "default");
});

test("the Halogen path applies the official Qwen4 thinking parameters and budgets", async () => {
  const png = { bytes: Buffer.from("89504e470d0a1a0a00000000", "hex"), name: "reference.png" };
  const quality = qwen4Profile("prompt-writer");
  let body: any;
  const text = await writeWorkspacePrompt(writer, app, {
    mode: "t2va", prompt: "A quiet room.", media: { image1: png }, imagesFirst: true, quality,
    validateOutput: () => [],
  }, async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "integrated_multimodal_description: A room.\noverall_soundscape: Rain.\nnon_diegetic_music: N/A." } }],
      usage: { prompt_tokens: 3763, completion_tokens: 900, prompt_tokens_details: { cached_tokens: 3500 }, completion_tokens_details: { reasoning_tokens: 500 } } });
  });
  assert.match(text, /integrated_multimodal_description/);
  assert.equal(body.temperature, 1.0);
  assert.equal(body.top_p, 0.95);
  assert.equal(body.top_k, 20);
  assert.equal(body.min_p, 0);
  assert.equal(body.presence_penalty, 0);
  assert.equal(body.repetition_penalty, 1);
  assert.equal(body.enable_thinking, true);
  assert.equal(body.reasoning_effort, "high");
  assert.equal(body.preserve_thinking, true);
  assert.equal(body.max_tokens, quality.maxTokens);
  assert.equal(body.max_thinking_tokens, quality.maxThinkingTokens);
  assert.equal(body.seed, 0);
  assert.equal(body.drafter, undefined);
  assert.equal(body.prompt_cache_policy, "default");
});

test("the default writer contract remains text-first with its 12,000-character bound", async () => {
  const png = { bytes: Buffer.from("89504e470d0a1a0a00000000", "hex"), name: "reference.png" };
  let body: any;
  await writeWorkspacePrompt(writer, app, { mode: "t2va", prompt: "Draft", media: { image1: png } }, async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Finished prompt" } }] });
  });
  assert.equal(body.messages[1].content[0].type, "text");
  assert.equal(body.messages[1].content[1].type, "image_url");
  await assert.rejects(writeWorkspacePrompt(writer, app, { mode: "t2va", prompt: "Draft", media: {} }, async () =>
    Response.json({ choices: [{ finish_reason: "stop", message: { content: "x".repeat(12_001) } }] })), /12,000-character limit/);
});

test("multimodal receipts carry ordered reference hashes and reasoning accounting", async () => {
  const png = { bytes: Buffer.from("89504e470d0a1a0a00000000", "hex"), name: "reference.png", type: "image/png" };
  const quality = qwen4Profile("observer");
  let body: any;
  const result = await localText(writer, { system: "system", prompt: "observe", images: [png], quality }, async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }],
      usage: { prompt_tokens: 10, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 100 } } });
  });
  assert.deepEqual(result.receipt.references, [{ slot: "image1", kind: "image", sha256: writerHash(png.bytes) }]);
  assert.equal(body.reasoning_effort, "high");
  assert.equal(body.enable_thinking, true);
  assert.equal(body.max_tokens, quality.maxTokens);
  assert.equal(result.receipt.reasoningTokens, 100);
  assert.equal(result.receipt.answerTokens, 20);
});

test("MTP mode and cache policy are explicit, and every call is a fresh two-message context", async () => {
  const native = resolveNativeWriter(app, "t2va");
  const off = workspaceWriterParameters(writer, { ...native, mtp: "off" });
  assert.equal(off.requestParameters.drafter, "serial");
  assert.equal(off.requestParameters.prompt_cache_policy, "default");
  const pinned = workspaceWriterParameters(writer, { ...native, mtp: "tree2s1" });
  assert.equal(pinned.requestParameters.drafter, undefined);
  assert.match(pinned.differences.join(" "), /no exact Halogen equivalent/);

  const bodies: any[] = [];
  const request = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
  }) as typeof fetch;
  await writeWorkspaceCompletion(writer, { system: "Writer role", prompt: "First task", images: [], requestParameters: { stream: false, max_tokens: 16 } }, request);
  await writeWorkspaceCompletion(writer, { system: "Reviewer role", prompt: "Second task", images: [], requestParameters: { stream: false, max_tokens: 16 } }, request);
  assert.equal(bodies[0].messages.length, 2);
  assert.equal(bodies[1].messages.length, 2);
  assert.equal(bodies[0].messages[0].content, "Writer role");
  assert.equal(bodies[1].messages[0].content, "Reviewer role");
  assert.equal(bodies[1].messages[1].content, "Second task");
  assert.equal(JSON.stringify(bodies[1]).includes("First task"), false);
});

test("LTX gets exactly one bounded format correction and the corrected answer is revalidated", async () => {
  const ltx = loadRegistry(repoRoot()).apps.find((row) => row.id === "ltx-prompt-generator")!;
  const { ltxCorrection, ltxPromptProblems } = await import("../server/output-contracts.ts");
  const nine = "The keeper walks the cliff. Rain streaks the lens. Waves break below. The lantern swings. The wind tears at his coat. He pauses at the gap. He raises the light. He steps forward. The headland darkens.";
  const six = "The keeper walks the cliff. Rain streaks the lens. Waves break below. The lantern swings as he pauses at the gap and raises the light. He steps forward. The headland darkens.";
  const bodies: any[] = [];
  const text = await writeWorkspacePrompt(writer, ltx, {
    mode: "t2v", prompt: "A lighthouse keeper on a stormy cliff.", media: {}, imagesFirst: true,
    validateOutput: ltxPromptProblems, outputRepair: ltxCorrection,
  }, async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: bodies.length === 1 ? nine : six } }] });
  });
  assert.equal(text, six);
  assert.equal(bodies.length, 2);
  assert.match(String(bodies[1].messages[1].content), /FORMAT CORRECTION/);
  assert.equal(bodies[1].messages[0].content, bodies[0].messages[0].content);
  await assert.rejects(writeWorkspacePrompt(writer, ltx, {
    mode: "t2v", prompt: "A lighthouse keeper on a stormy cliff.", media: {}, imagesFirst: true,
    validateOutput: ltxPromptProblems, outputRepair: ltxCorrection,
  }, async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: nine } }] })), /found 9/);
});
