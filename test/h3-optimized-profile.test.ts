import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { applyInputs, resolveValues } from "../server/runner.ts";
import { partCompatibilityKey } from "../server/dwd-batch.ts";
import {
  applyH3OptimizedGraph, clearH3OptimizedRuntimeCache, createH3OptimizedPlan, h3OptimizedGraphHash,
  h3OptimizedProfile, h3OptimizedProfileSelected, shouldApplyH3OptimizedProfile,
  verifyH3OptimizedGraph, verifyH3OptimizedRuntime, workerEnvProblemsFrom,
} from "../server/h3-optimized-profile.ts";

const root = repoRoot();
const profile = h3OptimizedProfile(root);
const standardGraph = () => JSON.parse(readFileSync(join(root, "apps/h3-dwd-ultraframe/workflow.api.json"), "utf8")) as Record<string, any>;
const template = JSON.parse(readFileSync(join(root, profile.graph.template), "utf8")) as { graph: Record<string, any> };

test("the profile freezes the validated 9c2da46 graph and production defaults", () => {
  assert.equal(profile.baselineCommit, "9c2da46");
  assert.equal(profile.status, "production");
  assert.equal(profile.activation.default, true);
  assert.equal(profile.activation.optOut, "RIVERFIELD_H3_PROFILE=standard");
  assert.deepEqual(profile.activation.variables, {
    RIVERFIELD_TE_QUANTIZED_MM: "1", RIVERFIELD_TE_W4A8_PREFILL: "1", RIVERFIELD_TE_SELECTIVE_DONOR: "1",
  });
  assert.deepEqual(profile.workerEnv, {
    RIVERFIELD_H3_COND_SYNC: "0", RIVERFIELD_TE_LORA_CACHE: "0", RIVERFIELD_H3_CONDITION_DIAG: "1",
    RIVERFIELD_SLA_DIAG: "1", RIVERFIELD_TE_QUANTIZED_MM: "1", RIVERFIELD_TE_W4A8_PREFILL: "1",
    RIVERFIELD_TE_SELECTIVE_DONOR: "1",
  });
  assert.equal(profile.graph.sha256, "b1e3ce841add5ba1d82dd88ea0628976f8d4bac138a902131d8c887b3d1fe77b");
  assert.equal(template.graph["14"].class_type, "RiverFieldH3Ref2VAVlmBudget");
  assert.equal(template.graph["14"].inputs.vlm_ref_size, "768");
  assert.equal(template.graph["14"].inputs.ref_image_size, "max");
  assert.equal(template.graph["14"].inputs.vlm_ref_megapixels, 0);
  assert.equal(template.graph["13"].inputs.ref_image_size, "match");
  assert.deepEqual(template.graph["8"].inputs.model, ["sla", 0]);
  assert.equal(template.graph["guard"].inputs.guard_cap_mb, 2048);
  assert.equal(template.graph["release"].inputs.release_cap_mb, 3072);
  assert.equal(template.graph["13"].inputs.prompt, template.graph["14"].inputs.prompt);
});

test("the optimized transform rewires the standard DWD Ref2VA graph without touching its inputs", () => {
  const graph = standardGraph();
  const before = JSON.parse(JSON.stringify(graph));
  const plan = createH3OptimizedPlan();
  applyH3OptimizedGraph(graph, plan);
  assert.equal(plan.applied, true);
  assert.equal(graph["14"].class_type, "RiverFieldH3Ref2VAVlmBudget");
  assert.equal(graph["14"].inputs.vlm_ref_size, "768");
  assert.equal(graph["14"].inputs.vlm_ref_megapixels, 0);
  assert.equal(graph["14"].inputs.ref_image_size, "max");
  assert.equal(graph["13"].inputs.ref_image_size, "match");
  assert.deepEqual(graph["13"].inputs.width, [plan.guardId, 0]);
  assert.deepEqual(graph["14"].inputs.width, [plan.guardId, 2]);
  assert.equal(graph[plan.guardId!].inputs.guard_cap_mb, 2048);
  assert.equal(graph[plan.releaseId!].inputs.release_cap_mb, 3072);
  assert.deepEqual(graph["17"].inputs.conditioning, [plan.releaseId, 0]);
  assert.deepEqual(graph["21"].inputs.conditioning, [plan.releaseId, 1]);
  assert.deepEqual(graph["18"].inputs.latent_image, [plan.releaseId, 2]);
  assert.deepEqual(graph["8"].inputs.model, ["sla", 0]);
  for (const key of ["prompt"]) {
    assert.equal(graph["13"].inputs[key], before["13"].inputs[key]);
    assert.equal(graph["14"].inputs[key], before["14"].inputs[key]);
  }
  for (const key of Object.keys(before["13"].inputs).filter((key) => key.startsWith("ref_images"))) {
    assert.deepEqual(graph["13"].inputs[key], before["13"].inputs[key]);
    assert.deepEqual(graph["14"].inputs[key], before["14"].inputs[key]);
  }
  const checked = verifyH3OptimizedGraph(graph);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.ok, true);
  assert.throws(() => applyH3OptimizedGraph(graph, createH3OptimizedPlan()), /twice|barrier/);
});

test("the production-bound DWD graph (literal frames from the app input) also transforms", () => {
  const app = loadRegistry(root).apps.find((row) => row.id === "h3-dwd-ultraframe")!;
  const graph = JSON.parse(readFileSync(app.workflowPath!, "utf8")) as Record<string, any>;
  const image = { bytes: new Uint8Array([1, 2, 3]), name: "ref.png", type: "image/png" };
  applyInputs(app, resolveValues(app, {
    prompt: "subject_definitions: <Subject 1> is Akari in <Picture 1>.", frames: 124, seed: 4015,
    mode: "2+1 Fast (3 steps — Recommended)", resolution_preset: "Custom (use Low-Res & High-Res below)",
    low_res_width: 640, low_res_height: 352, high_res_width: 1280, high_res_height: 704,
    image1: image, image2: image, image3: image, image4: image,
  }), { json: graph, setInput(node, field, value) { graph[node].inputs = { ...(graph[node].inputs ?? {}), [field]: value }; } }, () => "asset");
  const plan = createH3OptimizedPlan();
  applyH3OptimizedGraph(graph, plan);
  const checked = verifyH3OptimizedGraph(graph);
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(graph["13"].inputs.length, [plan.guardId, 4]);
  assert.deepEqual(graph["14"].inputs.length, [plan.guardId, 4]);
});

test("the profile hash masks only the per-submission nonce", () => {
  const first = standardGraph();
  const second = standardGraph();
  const planA = createH3OptimizedPlan();
  const planB = createH3OptimizedPlan();
  applyH3OptimizedGraph(first, planA);
  applyH3OptimizedGraph(second, planB);
  assert.notEqual(planA.graphSha256, planB.graphSha256);
  assert.equal(h3OptimizedGraphHash(first, planA), h3OptimizedGraphHash(second, planB));
  assert.notEqual(planA.nonce, planB.nonce);
});

test("the standard graph and a bypassed conditioning fail verification", () => {
  assert.equal(verifyH3OptimizedGraph(standardGraph()).ok, false);
  const graph = standardGraph();
  const plan = createH3OptimizedPlan();
  applyH3OptimizedGraph(graph, plan);
  graph["17"].inputs.conditioning = ["13", 0];
  const checked = verifyH3OptimizedGraph(graph);
  assert.equal(checked.ok, false);
  assert.ok(checked.problems.some((problem) => /bypass|release/.test(problem)));
});

test("the profile applies only to local Ref2VA DWD renders and can be opted out", () => {
  const image = { bytes: new Uint8Array([1, 2, 3]), name: "ref.png", type: "image/png" };
  assert.equal(shouldApplyH3OptimizedProfile("h3-dwd-ultraframe", { image1: image }, {}), true);
  assert.equal(shouldApplyH3OptimizedProfile("h3-dwd-ultraframe", { image1: image, pure_t2v: true }, {}), false);
  assert.equal(shouldApplyH3OptimizedProfile("h3-dwd-ultraframe", {}, {}), false);
  assert.equal(shouldApplyH3OptimizedProfile("h3-dwd-t2v", { image1: image }, {}), false);
  assert.equal(shouldApplyH3OptimizedProfile("h3-dwd-ultraframe", { image1: image }, { RIVERFIELD_H3_PROFILE: "standard" }), false);
  assert.equal(shouldApplyH3OptimizedProfile("h3-dwd-ultraframe", { image1: image }, { COMFY_BASE_URL: "https://cloud.example" }), false);
  assert.equal(h3OptimizedProfileSelected({}), true);
  assert.equal(h3OptimizedProfileSelected({ RIVERFIELD_H3_PROFILE: "standard" }), false);
  assert.equal(h3OptimizedProfileSelected({ RIVERFIELD_H3_PROFILE: "optimized" }), true);
});

test("the worker environment check fails closed on a missing or wrong TE flag", () => {
  const expected = profile.workerEnv ?? profile.activation.variables;
  const raw = Object.entries(expected).map(([key, value]) => `${key}=${value}`).join("\0");
  assert.deepEqual(workerEnvProblemsFrom(raw, expected), []);
  assert.match(workerEnvProblemsFrom(raw.replace("RIVERFIELD_TE_W4A8_PREFILL=1", "RIVERFIELD_TE_W4A8_PREFILL=0"), expected).join(" "), /W4A8_PREFILL/);
  assert.match(workerEnvProblemsFrom(raw.replace("RIVERFIELD_TE_SELECTIVE_DONOR=1", ""), expected).join(" "), /SELECTIVE_DONOR absent/);
  assert.match(workerEnvProblemsFrom(null, expected).join(" "), /unreadable/);
});

test("runtime verification refuses a worker without the flags or node classes", async () => {
  clearH3OptimizedRuntimeCache();
  const expected = profile.workerEnv ?? profile.activation.variables;
  const env = Object.entries(expected).map(([key, value]) => `${key}=${value}`).join("\0");
  const runner = {
    async workspaceComfy() { return Response.json({ comfyui: { worker_pid: 4242 } }); },
    async supportsNodeClass() { return true; },
  };
  await verifyH3OptimizedRuntime(runner, { id: profile.id }, { readEnv: () => env, supportsClass: async () => true });
  // The successful worker is cached by pid + profile id.
  await verifyH3OptimizedRuntime(runner, { id: profile.id }, { readEnv: () => null, supportsClass: async () => false });
  clearH3OptimizedRuntimeCache();
  await assert.rejects(verifyH3OptimizedRuntime(runner, { id: profile.id }, { readEnv: () => env.replace("RIVERFIELD_TE_QUANTIZED_MM=1", ""), supportsClass: async () => true }),
    /H3_OPTIMIZED_PROFILE_UNAVAILABLE.*QUANTIZED_MM/);
  clearH3OptimizedRuntimeCache();
  await assert.rejects(verifyH3OptimizedRuntime(runner, { id: profile.id }, { readEnv: () => env, supportsClass: async (cls) => cls !== "RiverFieldConditioningGuard" }),
    /H3_OPTIMIZED_PROFILE_UNAVAILABLE.*RiverFieldConditioningGuard/);
  clearH3OptimizedRuntimeCache();
  await assert.rejects(verifyH3OptimizedRuntime({ ...runner, async workspaceComfy() { return Response.json({ state: "parked" }); } }, { id: profile.id }),
    /worker is not running/);
});

test("the DWD compatibility key changes when the H3 profile changes", () => {
  const base = { prompt: "p", seed: 1, frames: 124, app: "h3-dwd-ultraframe", workflowHash: "w" };
  const standard = partCompatibilityKey(base);
  const optimized = partCompatibilityKey({ ...base, profile: `${profile.id}:${profile.graph.sha256}` });
  const changed = partCompatibilityKey({ ...base, profile: `${profile.id}:0000` });
  assert.notEqual(standard, optimized);
  assert.notEqual(optimized, changed);
});
