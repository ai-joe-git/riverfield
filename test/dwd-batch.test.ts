import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  batchSummary, childCompatibility, manifestFromChildren, partCompatibilityKey, readManifest, reconcileManifest,
  sampleResources, summarizeResources, writeManifest,
  type DwdBatchManifest, type DwdBatchPart, type DwdChildEntry,
} from "../server/dwd-batch.ts";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const root = mkdtempSync(join(tmpdir(), "dwd-batch-"));
const bytes = (name: string, text = name) => {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "out-01.mp4");
  writeFileSync(file, text);
  return file;
};
const deps = {
  entryFor: (_id: string): DwdChildEntry | null => null,
  fileOf: (entry: DwdChildEntry, file: string) => join(root, entry.id, file),
  hashFile: (path: string) => sha(readFileSync(path)),
  probe: async () => ({ width: 640, height: 352, fps: 24, duration: 7.29, audio: true, format: "mov" }),
};

const key = (over: Partial<Parameters<typeof partCompatibilityKey>[0]> = {}) => partCompatibilityKey({
  prompt: "VELA-6 rolls in.", seed: 4015, frames: 169, app: "h3-dwd-ultraframe",
  mode: "2+1 Fast (3 steps — Recommended)", preset: "RTX 3090 / 24GB Fast 720p (1280x704 <- 640x352)",
  resolution: { width: 640, height: 352, highWidth: 1280, highHeight: 704 },
  references: [{ picture: 1, assetId: "asset-vela", hash: "hash-vela" }], ...over,
});

const part = (over: Partial<DwdBatchPart> = {}): DwdBatchPart => ({
  index: 1, part: 1, label: "window 1", prompt: "VELA-6 rolls in.", promptHash: sha("VELA-6 rolls in."), seed: 4015, frames: 169,
  app: "h3-dwd-ultraframe", mode: "2+1 Fast (3 steps — Recommended)",
  preset: "RTX 3090 / 24GB Fast 720p (1280x704 <- 640x352)",
  resolution: { width: 640, height: 352, highWidth: 1280, highHeight: 704 },
  references: [{ picture: 1, assetId: "asset-vela", hash: "hash-vela" }], submittedPictures: ["image1"],
  compatibilityKey: key(), state: "pending", attempt: 0, ...over,
});

const child = (over: Partial<DwdChildEntry> = {}): DwdChildEntry => ({
  id: "c1", app: "h3-dwd-ultraframe", status: "succeeded", created: "2026-12-12T14:22:39.337Z",
  finished: "2026-12-12T14:38:57.564Z", total: 978.2, seconds: 970,
  values: { prompt: "VELA-6 rolls in.", seed: 4015, frames: 169, mode: "2+1 Fast (3 steps — Recommended)",
    resolution_preset: "RTX 3090 / 24GB Fast 720p (1280x704 <- 640x352)" },
  render: { submittedPictures: ["image1"], referenceManifest: [{ picture: 1, assetId: "asset-vela", hash: "hash-vela" }] },
  inputs: [{ id: "image1", file: "in-01.png" }], outputs: [{ file: "out-01.mp4", type: "video" }],
  lineage: { parentEntry: "p", window: 1, part: 1 }, error: null, ...over,
});

test("the compatibility key changes when the prompt, seed, reference bytes or workflow change", () => {
  const base = key();
  assert.equal(key({ prompt: "VELA-6 rolls in." }), base);
  assert.notEqual(key({ prompt: "VELA-6 stops." }), base);
  assert.notEqual(key({ seed: 4016 }), base);
  assert.notEqual(key({ frames: 170 }), base);
  assert.notEqual(key({ references: [{ picture: 1, assetId: "asset-vela", hash: "other" }] }), base);
  assert.notEqual(key({ workflowHash: "new-workflow" }), base);
  assert.notEqual(key({ modelIdentity: "checkpoint-v2" }), base);
});

test("a legacy child is reusable only when every recorded execution fact agrees, with a stated limitation", () => {
  const target = part();
  const compatible = childCompatibility(target, child());
  assert.equal(compatible.compatible, true);
  assert.match(compatible.limitation ?? "", /model\/workflow identity/i);
  assert.equal(childCompatibility(target, child({ values: { ...child().values, prompt: "different" } })).compatible, false);
  assert.equal(childCompatibility(target, child({ render: { submittedPictures: ["image1"],
    referenceManifest: [{ picture: 1, assetId: "other", hash: "hash-vela" }] } })).compatible, false);
  assert.equal(childCompatibility(target, child({ status: "failed" })).compatible, false);
});

test("a resumed batch reuses the two valid windows and requires only the failed third", async () => {
  bytes("c1", "window-one"); bytes("c2", "window-two"); bytes("c3", "failed-window");
  const parts = [part({ index: 1, part: 1 }), part({ index: 2, part: 1, prompt: "The pour.", promptHash: sha("The pour."),
    compatibilityKey: key({ prompt: "The pour." }) }), part({ index: 3, part: 1, prompt: "The recovery.", promptHash: sha("The recovery."),
    compatibilityKey: key({ prompt: "The recovery." }), state: "failed", error: "CUDA error: unspecified launch failure" })];
  const children = [
    child({ id: "c1", lineage: { parentEntry: "p", window: 1, part: 1 } }),
    child({ id: "c2", values: { ...child().values, prompt: "The pour." },
      render: { submittedPictures: ["image1"], referenceManifest: [{ picture: 1, assetId: "asset-vela", hash: "hash-vela" }] },
      lineage: { parentEntry: "p", window: 2, part: 1 } }),
    child({ id: "c3", status: "failed", outputs: [], values: { ...child().values, prompt: "The recovery." },
      lineage: { parentEntry: "p", window: 3, part: 1 }, error: { message: "CUDA error: unspecified launch failure" } }),
  ];
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts, assembly: { state: "pending" }, createdAt: "2026-12-12T14:22:39.316Z", updatedAt: "" };
  const lookup = new Map(children.map((entry) => [entry.id, entry]));
  const result = await reconcileManifest(manifest, children, { ...deps, entryFor: (id) => lookup.get(id) ?? null });
  assert.deepEqual(result.manifest.parts.map((row) => row.state), ["reused", "reused", "pending"]);
  assert.equal(result.reused, 2);
  assert.equal(result.manifest.parts[2].state, "pending");
});

test("a corrupt recorded output is invalidated instead of being reused", async () => {
  bytes("c1", "corrupted");
  const saved = part({ state: "succeeded", historyId: "c1", outputPath: join(root, "c1", "out-01.mp4"), outputSha256: "not-the-file-hash" });
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts: [saved], assembly: { state: "pending" }, createdAt: "", updatedAt: "" };
  const result = await reconcileManifest(manifest, [child({ id: "c1" })], { ...deps, entryFor: () => child({ id: "c1" }) });
  assert.equal(result.manifest.parts[0].state, "pending");
  assert.match(result.notes.join(" "), /no longer matches its checkpoint/);
});

test("a child that succeeded before the checkpoint write is recovered on restart", async () => {
  bytes("c1", "finished-before-crash");
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts: [part()], assembly: { state: "pending" }, createdAt: "", updatedAt: "" };
  const result = await reconcileManifest(manifest, [child({ id: "c1" })], deps);
  assert.equal(result.manifest.parts[0].state, "reused");
  assert.equal(result.manifest.parts[0].outputSha256, sha(readFileSync(join(root, "c1", "out-01.mp4"))));
});

test("a crash during assembly retries the assembly instead of claiming a delivered scene", async () => {
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts: [part({ state: "succeeded", outputPath: join(root, "missing.mp4"), outputSha256: "x" })],
    assembly: { state: "succeeded", outputPath: join(root, "missing-assembly.mp4") }, createdAt: "", updatedAt: "" };
  const result = await reconcileManifest(manifest, [], { ...deps, entryFor: () => null });
  assert.equal(result.manifest.assembly.state, "pending");
});

test("the manifest never calls a partially rendered batch complete", () => {
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts: [part({ state: "reused" }), part({ index: 2, state: "failed", error: "GPU reset" })],
    assembly: { state: "pending" }, createdAt: "", updatedAt: "" };
  const summary = batchSummary(manifest);
  assert.equal(summary.state, "partial");
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 1);
});

test("legacy IT#006 children reconstruct a durable manifest without inventing a model identity", async () => {
  const legacyRoot = mkdtempSync(join(tmpdir(), "dwd-legacy-"));
  for (const id of ["w1", "w2", "w3"]) { mkdirSync(join(legacyRoot, id), { recursive: true });
    if (id !== "w3") writeFileSync(join(legacyRoot, id, "out-01.mp4"), `video-${id}`); }
  const legacyDeps = { ...deps, fileOf: (entry: DwdChildEntry, file: string) => join(legacyRoot, entry.id, file) };
  const base = child();
  const children = [
    child({ id: "w1", render: { ...base.render }, lineage: { parentEntry: "it006", window: 1, part: 1 } }),
    child({ id: "w2", values: { ...base.values, prompt: "The pour." }, render: { ...base.render }, lineage: { parentEntry: "it006", window: 2, part: 1 } }),
    child({ id: "w3", status: "failed", outputs: [], values: { ...base.values, prompt: "The recovery." },
      render: { ...base.render }, lineage: { parentEntry: "it006", window: 3, part: 1 }, error: { message: "CUDA error: unspecified launch failure" } }),
  ];
  const manifest = await manifestFromChildren({
    parent: { id: "it006", app: "h3-dwd-director", created: "2026-12-12T14:22:39.316Z", status: "failed",
      values: { production_id: "the-last-drop-fidelity-retest" }, render: {
        referenceManifest: [{ picture: 1, assetId: "asset-vela", label: "VELA-6" }, { picture: 2, assetId: "asset-moss", label: "MOSS" }] } },
    children, deps: legacyDeps,
  });
  assert.equal(manifest.parts.length, 3);
  assert.deepEqual(manifest.parts.map((row) => row.state), ["reused", "reused", "failed"]);
  assert.equal(manifest.parts[0].modelIdentity, undefined);
  assert.equal(manifest.parts[0].workflowHash, undefined);
  assert.match(manifest.parts[0].compatibility ?? "", /model\/workflow identity was not recorded/);
  assert.equal(manifest.parts[2].error, "CUDA error: unspecified launch failure");
  assert.match(manifest.compatibilityNotes?.join(" ") ?? "", /no GPU work/);
});

test("the manifest write is atomic and readable", () => {
  const folder = mkdtempSync(join(tmpdir(), "dwd-manifest-"));
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts: [part()], assembly: { state: "pending" }, createdAt: "", updatedAt: "" };
  writeManifest(folder, manifest);
  assert.deepEqual(readManifest(folder)?.parts[0].prompt, "VELA-6 rolls in.");
});

test("resource samples summarize peaks without pretending to be device-synchronized", () => {
  const summary = summarizeResources([
    { at: "", ramAvailableMb: 12000, gttUsedMb: 50000, gpuBusyPct: 99 },
    { at: "", ramAvailableMb: 9000, gttUsedMb: 66000, gpuBusyPct: 100, swapUsedMb: 4 },
  ]);
  assert.equal(summary.samples, 2);
  assert.equal(summary.ramAvailableMinMb, 9000);
  assert.equal(summary.gttUsedMaxMb, 66000);
  assert.equal(summary.gpuBusyMaxPct, 100);
  const live = sampleResources();
  assert.equal(typeof live.at, "string");
});

test("the memory preflight refuses a window only when the OS or GTT pool is genuinely exhausted", async () => {
  const { memoryPressure } = await import("../server/dwd-batch.ts");
  assert.match(memoryPressure({ at: "", ramAvailableMb: 1000 }, { minAvailableMb: 2048 }) ?? "", /MEMORY_PRESSURE/);
  assert.equal(memoryPressure({ at: "", ramAvailableMb: 20000, gttUsedMb: 1000 }, { minAvailableMb: 2048, maxGttPct: 94 }), undefined);
  assert.match(memoryPressure({ at: "", ramAvailableMb: 20000, gttUsedMb: 110000 }, { minAvailableMb: 2048, maxGttPct: 50 }) ?? "", /GTT/);
});

test("a succeeded retry wins over the older failed attempt for the same window", async () => {
  bytes("c1", "failed-attempt"); bytes("c2", "succeeded-retry");
  const manifest: DwdBatchManifest = { version: 1, batchId: "p", app: "h3-dwd-director", resolution: {}, referenceManifest: [],
    parts: [part()], assembly: { state: "pending" }, createdAt: "", updatedAt: "" };
  const failed = child({ id: "c1", status: "failed", outputs: [], error: { message: "GPU reset" } });
  const retry = child({ id: "c2" });
  const result = await reconcileManifest(manifest, [failed, retry], deps);
  assert.equal(result.manifest.parts[0].state, "reused");
  assert.equal(result.manifest.parts[0].historyId, "c2");
});
