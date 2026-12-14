import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditNativeProductionReadiness } from "../server/studio-readiness.ts";
import { LiveProductionRunAdapters } from "../server/production-run-live.ts";
import { loadRegistry } from "../server/registry.ts";
import { analyzeNativePrompt, type NativeManifestReference } from "../server/native-prompt-contract.ts";
import { verifyReferenceExecution } from "../server/studio-references.ts";
import { classifyStudioFailure, isDeterministicNativeFailure } from "../server/studio-failure.ts";
import { nativeRecoveryPlan } from "../server/studio-recovery.ts";

const RUN_ID = "studio-south-park-suite-404-mxmxdars";
const apps = new Map(loadRegistry(process.cwd()).apps.map((app) => [app.id, app]));

function materialize() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-native-readiness-"));
  const media = join(out, "media"); mkdirSync(media, { recursive: true });
  const data = JSON.parse(readFileSync(new URL("./fixtures/south-park-native-prompts.json", import.meta.url), "utf8"));
  for (const [assetId, asset] of Object.entries<any>(data.assets)) {
    const path = join(media, `${assetId}.png`);
    const bytes = Buffer.from(`riverfield-readiness-${assetId}`);
    writeFileSync(path, bytes);
    asset.path = path;
    asset.hash = createHash("sha256").update(bytes).digest("hex");
  }
  const run = data.productionRuns[RUN_ID];
  for (const [index, scene] of run.scenePlan.entries()) {
    for (const row of scene.renderConfig.reference_manifest ?? []) {
      const asset = data.assets[row.assetId];
      if (asset) row.hash = asset.hash;
    }
    const manifest = (scene.renderConfig.reference_manifest ?? []) as NativeManifestReference[];
    const window = JSON.parse(scene.renderConfig.segment_windows).windows[0];
    const analysis = analyzeNativePrompt(run.studio.scenes[index].prompts[0], manifest, { window });
    scene.renderConfig.native_prompt_contract = {
      version: 1, promptHash: analysis.effectivePromptHash, rawPromptHash: analysis.rawPromptHash,
      manifest: manifest.map((row) => ({ picture: row.picture, assetId: row.assetId, hash: row.hash, label: row.label, kind: row.kind, key: row.key })),
      validation: { ok: analysis.ok, issues: analysis.issues }, mode: "ref2va",
    };
  }
  return { out, data };
}

test("the readiness audit catches every deterministic prompt/reference failure without creating History work", () => {
  const { out, data } = materialize();
  try {
    const run = data.productionRuns[RUN_ID];
    const jobsBefore = JSON.stringify(run.jobs ?? []);
    const assetsBefore = Object.keys(data.assets).length;
    const report = auditNativeProductionReadiness({ snapshot: data, run, apps });
    assert.equal(report.ok, false);
    assert.equal(report.summary.clips, 8);
    assert.equal(report.summary.accepted, 1);
    assert.equal(report.summary.ready, 1);
    assert.equal(report.summary.failed, 7);
    assert.equal(report.summary.pendingReservations, 0);
    assert.deepEqual(report.clips.map((clip) => clip.ok), [true, false, false, false, false, false, false, false]);
    const clip2 = report.clips[1];
    assert.ok(clip2.prompt!.issues.some((issue) => issue.code === "PICTURE_NOT_ASSOCIATED"));
    assert.ok(clip2.execution!.issues.some((issue) => issue.code === "REFERENCE_PREFLIGHT" && /Picture 3/.test(issue.message)));
    assert.ok(clip2.references!.issues.some((issue) => issue.code === "CANONICAL_REFERENCE_IDENTITY_MISMATCH"));
    for (const index of [2, 3, 4, 6, 7]) {
      assert.ok(report.clips[index].prompt!.issues.some((issue) => issue.code === "REFERENCE_IDENTITY_MISMATCH"),
        `clip ${index + 1} must report the wrong environment identity`);
      assert.ok(report.clips[index].execution!.issues.some((issue) => issue.code === "REFERENCE_PREFLIGHT"));
    }
    assert.equal(report.clips[5].references!.ok, true, "the accepted hallway plate still names a corridor/hallway");
    assert.equal(JSON.stringify(run.jobs ?? []), jobsBefore, "the audit never adds a reservation");
    assert.equal(Object.keys(data.assets).length, assetsBefore, "the audit never creates an asset");
    assert.equal(run.scenePlan[0].status, "approved", "the accepted first clip is untouched");
    assert.equal(run.studio.scenes[0].status, "accepted", "the accepted Studio scene is untouched");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the real live render-preparation adapter agrees with the readiness preflight and never submits GPU work", async () => {
  const { out, data } = materialize();
  try {
    const run = data.productionRuns[RUN_ID];
    const calls: Array<{ method: string; path: string }> = [];
    const adapters = new LiveProductionRunAdapters({
      baseUrl: "http://fixture.invalid", apps,
      fetchImpl: (async (input: any, init?: RequestInit) => {
        const path = String(input).replace("http://fixture.invalid", "");
        calls.push({ method: init?.method ?? "GET", path });
        if (path.startsWith(`/api/productions/${encodeURIComponent(run.productionId)}`))
          return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({ error: "unexpected request" }), { status: 500, headers: { "content-type": "application/json" } });
      }) as any,
    });
    for (const [index, scene] of run.scenePlan.entries()) {
      const prepared = await adapters.renderRequest({ run, scene, sceneIndex: index, requestKey: `audit:${scene.sceneId}` });
      const manifest = prepared.values.reference_manifest as NativeManifestReference[];
      const windows = JSON.parse(String(prepared.values.segment_windows)).windows;
      const contract = prepared.values.native_prompt_contract as any;
      const preflight = verifyReferenceExecution(manifest, windows[0], Object.keys(prepared.files), { nativeContract: contract });
      if (index === 0) {
        assert.deepEqual(preflight, [], "the accepted clip's prompt and manifest still agree");
        assert.equal(Object.keys(prepared.files).length, 3);
        for (const [slot, file] of Object.entries<any>(prepared.files)) {
          const asset = data.assets[scene.referenceAssetIds[Number(slot.slice(5)) - 1]];
          assert.equal(createHash("sha256").update(file.bytes).digest("hex"), asset.hash);
        }
      } else {
        assert.ok(preflight.length > 0, `clip ${index + 1} must be rejected by the real execution preflight`);
      }
    }
    assert.ok(calls.every((call) => call.method === "GET"), "the audit path never POSTs a render");
    assert.ok(calls.every((call) => call.path.startsWith("/api/productions/")), "the audit path only reads the snapshot");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("deterministic native contract failures are classified separately from service or GPU errors", () => {
  assert.equal(classifyStudioFailure("REFERENCE_PREFLIGHT: window 1: the manifest carries <Picture 3> but the prompt never associates it with a subject"), "REFERENCE_MANIFEST_MISMATCH");
  assert.equal(classifyStudioFailure("NATIVE_PROMPT_CONTRACT_INVALID: PICTURE_NOT_ASSOCIATED"), "NATIVE_PROMPT_INVALID");
  assert.equal(classifyStudioFailure("LIVE_REFERENCE_HASH_MISMATCH: asset-x"), "REFERENCE_MANIFEST_MISMATCH");
  assert.equal(classifyStudioFailure("LIVE_SERVICE_500: ECONNRESET"), "TEMPORARY_SERVICE_FAILURE");
  assert.equal(classifyStudioFailure("MEMORY_PRESSURE: cannot release models"), "MEMORY_PRESSURE");
  assert.equal(isDeterministicNativeFailure("REFERENCE_PREFLIGHT: bad Picture 3"), true);
  assert.equal(isDeterministicNativeFailure("LIVE_SERVICE_500: ECONNRESET"), false);
});

test("the actual South Park fixture yields one deduplicated reference repair and seven targeted recompiles", () => {
  const { out, data } = materialize();
  try {
    const run = data.productionRuns[RUN_ID];
    const plan = nativeRecoveryPlan({ snapshot: data, run, apps });
    assert.equal(plan.summary.repairs, 1);
    assert.equal(plan.referenceRepairs[0].blockId, "lb-setting-south-park-elementary-playground-at-the-kiosk");
    assert.equal(plan.referenceRepairs[0].action, "adopt");
    assert.equal(plan.referenceRepairs[0].candidateAssetId, "sp-loc-school-playground");
    assert.deepEqual(plan.referenceRepairs[0].dependentSceneIds.sort(),
      ["south-park-e02-sc002", "south-park-e02-sc003", "south-park-e02-sc004", "south-park-e02-sc005", "south-park-e02-sc007", "south-park-e02-sc008"]);
    assert.deepEqual(plan.independentPromptSceneIds, ["south-park-e02-sc006"]);
    assert.deepEqual(plan.preserveSceneIds, ["south-park-e02-sc001"]);
    assert.equal(plan.recompileSceneIds.length, 7);
    assert.equal(plan.actions.filter((action) => action.type === "replace_reference").length, 1);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
