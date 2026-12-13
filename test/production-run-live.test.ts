import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRegistry } from "../server/registry.ts";
import { resolveValues } from "../server/runner.ts";
import { DIRECTOR_ENHANCER_MODEL } from "../server/director-request.ts";
import { LiveProductionRunAdapters } from "../server/production-run-live.ts";
import type { RunContext } from "../server/production-run.ts";
import type { ProductionRun, ProductionRunScene } from "../server/production-types.ts";

test("live render adapter carries the full scene plan, references and Build settings into the existing app route", async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-live-adapter-"));
  try {
    const image = join(out, "akari.png");
    writeFileSync(image, Buffer.from("89504e470d0a1a0a", "hex"));
    const hash = createHash("sha256").update(Buffer.from("89504e470d0a1a0a", "hex")).digest("hex");
    const snapshot = {
      production: { id: "live-test", style: "expressive Japanese anime romantic comedy" },
      assets: { "asset-akari": { id: "asset-akari", label: "Akari", path: image, hash } },
      candidates: {},
    };
    const scene: ProductionRunScene = {
      sceneId: "live-scene-1", title: "Toast", objective: "Akari challenges Daichi to a toast.",
      intendedEvents: ["Akari sets two glasses on the bar.", "Daichi raises a glass."], dialogueRequirements: ["Akari: You call that a toast?"],
      characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 7.3, intendedTransition: "cut",
      selectedApp: "h3-dwd-director", profile: "build", referenceAssetIds: ["asset-akari"],
      renderConfig: { prompt_enhancer: true, conditioning: "ref2va", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: "Akari raises a glass." }], videos: [], audios: [] }), target_frames: 175 }, observationIds: [], continuityReviewIds: [], status: "planned", jobIds: [], attempts: 0, errors: [],
    };
    const run = { id: "live-run", productionId: "live-test", title: "Live Test", scenePlan: [scene], budget: {}, provisionalFacts: [] } as unknown as ProductionRun;
    const context: RunContext = { run, scene, sceneIndex: 0, requestKey: "request" };
    const calls: { path: string; init?: RequestInit }[] = [];
    let form: FormData | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const path = String(input);
      calls.push({ path, ...(init ? { init } : {}) });
      if (path.endsWith("/api/productions/live-test") && (!init || init.method === undefined)) return new Response(JSON.stringify(snapshot), { status: 200 });
      if (path.endsWith("/api/apps/h3-dwd-director/run")) { form = init?.body as FormData; return new Response(JSON.stringify({ id: "history-live-1" }), { status: 202 }); }
      if (path.endsWith("/api/history/history-live-1")) return new Response(JSON.stringify({ id: "history-live-1", status: "succeeded" }), { status: 200 });
      if (path.endsWith("/api/productions/live-test/candidates")) return new Response(JSON.stringify({ candidates: { "run-live-run-live-scene-1": { id: "run-live-run-live-scene-1" } } }), { status: 201 });
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    };
    const app = loadRegistry(process.cwd()).apps.find(candidate => candidate.id === scene.selectedApp)!;
    const adapter = new LiveProductionRunAdapters({ baseUrl: "http://live.test", apps: new Map([[app.id, app]]), fetchImpl: mockFetch, pollMs: 1 });
    const handle = await adapter.startRender(context);
    const result = await handle.wait();
    assert.equal(result.candidateId, "run-live-run-live-scene-1");
    assert.ok(form);
    assert.equal(form.get("render_profile"), "build");
    const settings = resolveValues(app, { render_profile: "build", global_prompt: String(form.get("global_prompt")) });
    assert.equal(settings.megapixels, 0.4);
    assert.equal(form.get("flex_mode"), "ref2va");
    assert.equal(form.get("resolution_preset"), null);
    assert.match(String(form.get("global_prompt")), /Intended events/);
    assert.match(String(form.get("global_prompt")), /Dialogue requirements/);
    assert.match(String(form.get("global_prompt")), /Transition requirement/);
    assert.ok(form.get("image1"));
    assert.equal(calls.some((call) => call.path.endsWith("/api/apps/h3-dwd-director/run")), true);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a failed DWD batch with verified windows resumes with the same request key instead of a duplicate", async () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-live-resume-"));
  try {
    const image = join(out, "akari.png");
    writeFileSync(image, Buffer.from("89504e470d0a1a0a", "hex"));
    const hash = createHash("sha256").update(Buffer.from("89504e470d0a1a0a", "hex")).digest("hex");
    const snapshot = { production: { id: "live-test", style: "anime" },
      assets: { "asset-akari": { id: "asset-akari", label: "Akari", path: image, hash } }, candidates: {} };
    const scene: ProductionRunScene = {
      sceneId: "live-scene-1", title: "Toast", objective: "Akari raises a glass.", intendedEvents: [], dialogueRequirements: [],
      characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 7.3, intendedTransition: "cut",
      selectedApp: "h3-dwd-director", profile: "build", referenceAssetIds: ["asset-akari"],
      renderConfig: { prompt_enhancer: true, conditioning: "ref2va", segment_windows: JSON.stringify({ windows: [{ start: 0, end: 175, prompt: "Akari raises a glass." }], videos: [], audios: [] }), target_frames: 175 },
      observationIds: [], continuityReviewIds: [], status: "rendering", jobIds: ["failed-parent"], attempts: 0, errors: [],
    };
    const run = { id: "live-run", productionId: "live-test", title: "Live Test", scenePlan: [scene], budget: {}, provisionalFacts: [] } as unknown as ProductionRun;
    const context: RunContext = { run, scene, sceneIndex: 0, requestKey: "run:live-run:live-scene-1:render:1" };
    let submitted = false;
    let resumedForm: FormData | undefined;
    const mockFetch: typeof fetch = async (input, init) => {
      const path = String(input);
      if (path.endsWith("/api/productions/live-test") && (!init || init.method === undefined)) return new Response(JSON.stringify(snapshot), { status: 200 });
      if (path.endsWith("/api/history/failed-parent")) {
        const body = submitted
          ? { id: "failed-parent", status: "succeeded" }
          : { id: "failed-parent", status: "failed", render: { dwdBatch: { state: "partial", completed: 2, failed: 1 } } };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (path.endsWith("/api/apps/h3-dwd-director/run")) { submitted = true; resumedForm = init?.body as FormData;
        return new Response(JSON.stringify({ id: "failed-parent" }), { status: 202 }); }
      if (path.endsWith("/api/productions/live-test/candidates"))
        return new Response(JSON.stringify({ candidates: { "run-live-run-live-scene-1": { id: "run-live-run-live-scene-1" } } }), { status: 201 });
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    };
    const app = loadRegistry(process.cwd()).apps.find(candidate => candidate.id === scene.selectedApp)!;
    const adapter = new LiveProductionRunAdapters({ baseUrl: "http://live.test", apps: new Map([[app.id, app]]), fetchImpl: mockFetch, pollMs: 1 });
    const result = await adapter.reconcileRender("failed-parent", context);
    assert.equal(result?.candidateId, "run-live-run-live-scene-1");
    assert.equal(submitted, true);
    assert.equal(resumedForm?.get("request_id"), context.requestKey, "the same durable key reopens the same parent batch");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a transport failure names the exact live request that failed", async () => {
  const scene: ProductionRunScene = {
    sceneId: "live-scene-1", title: "Toast", objective: "Akari raises a glass.", intendedEvents: [], dialogueRequirements: [],
    characterIds: [], locationIds: [], propIds: [], targetDurationSeconds: 7.3, intendedTransition: "cut",
    selectedApp: "h3-dwd-director", profile: "build", referenceAssetIds: [],
    renderConfig: { prompt_enhancer: false, conditioning: "ref2va" },
    observationIds: [], continuityReviewIds: [], status: "candidate_registered", jobIds: [], attempts: 1, errors: [], candidateId: "candidate-1",
  };
  const run = { id: "live-run", productionId: "live-test", title: "Live Test", scenePlan: [scene], budget: {}, provisionalFacts: [], studio: { options: { textTasks: false } } } as unknown as ProductionRun;
  const context: RunContext = { run, scene, sceneIndex: 0, requestKey: "run:live-run:live-scene-1:observation:1" };
  const failingFetch: typeof fetch = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  };
  const adapter = new LiveProductionRunAdapters({ baseUrl: "http://live.test", apps: new Map(), fetchImpl: failingFetch, pollMs: 1 });
  await assert.rejects(() => adapter.startObservation(context),
    /LIVE_REQUEST_FAILED POST \/api\/productions\/live-test\/observation-jobs: fetch failed \/ ECONNRESET/);
});
