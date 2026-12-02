import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProductionStore } from "../server/production-store.ts";
import { ensureLockedBlocks, needsLockedBlockInitialization, subjectMatchesAsset } from "../server/locked-block-init.ts";
import type { Asset, LockedBlock } from "../server/production-types.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5m0AAAAASUVORK5CYII=", "base64");
const actor = { kind: "human" as const, id: "tester" };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-init-"));
  mkdirSync(join(dir, "media", "suite"), { recursive: true });
  const write = (name: string) => { const path = join(dir, "media", "suite", name); writeFileSync(path, PNG); return path; };
  const store = new ProductionStore(dir);
  store.createProduction({ id: "suite-404", title: "SUITE 404", style: "anime" }, actor);
  store.createSeason("suite-404", { id: "s1", number: 1, title: "Season 1" }, actor);
  store.createEpisode("suite-404", { id: "e20", seasonId: "s1", number: 20, title: "Episode 20" }, actor);
  store.createScene("suite-404", { id: "scene", episodeId: "e20", number: 1, title: "Five Stars", characterIds: ["kuroda"], locationIds: ["lobby-reception"] }, actor);
  store.indexAsset("suite-404", { id: "a-kuroda", kind: "image", label: "Kuroda_Manager_Character_Sheet", path: write("kuroda.png"), category: "characters" }, actor);
  store.indexAsset("suite-404", { id: "a-lobby", kind: "image", label: "Suite_404_Lobby_Reception_Master", path: write("lobby.png"), category: "environments" }, actor);
  store.indexAsset("suite-404", { id: "a-extra", kind: "image", label: "Unrelated_Costume", path: write("extra.png"), category: "characters" }, actor);
  const record = ({ asset, kind, text, assetHash, model }: { asset: Asset; kind: "CHARACTER" | "SETTING" | "PROP" | "STYLE"; text: string; assetHash: string | null; model: string }): LockedBlock | undefined => {
    const key = asset.label.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    const next = store.recordLockedBlock("suite-404", {
      kind, key, label: asset.label, text,
      source: { method: "asset-analysis", assetIds: [asset.id], assetHashes: { [asset.id]: assetHash ?? "" }, analysisVersion: "test-v1", model },
    }, actor, `test:auto:${asset.id}`);
    return Object.values(next.lockedBlocks).find((block) => block.kind === kind && block.source.assetIds.includes(asset.id));
  };
  return { dir, store, record, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("an existing production with assets and no blocks is initialized from the actual scene assets", async () => {
  const fx = fixture(); try {
    const snapshot = fx.store.snapshot("suite-404");
    const analyzed: string[] = [];
    const result = await ensureLockedBlocks({
      snapshot, sceneId: "scene", prompts: ["Kuroda waits in the lobby."],
      analyze: async (asset) => { analyzed.push(asset.id); return { text: `A description of ${asset.label}.`, assetHash: snapshot.assets[asset.id].hash!, model: "fake-observer" }; },
      record: fx.record,
    });
    assert.deepEqual(analyzed.sort(), ["a-kuroda", "a-lobby"], "only the scene's character and location are analyzed");
    assert.equal(result.created.length, 2);
    assert.ok(!analyzed.includes("a-extra"), "an unrelated asset is not guessed into the cast");
    const after = fx.store.snapshot("suite-404");
    assert.equal(Object.values(after.lockedBlocks).length, 2);
    assert.ok(Object.values(after.lockedBlocks).every((block) => block.status === "draft" && block.source.method === "asset-analysis"));
  } finally { fx.cleanup(); }
});

test("cached analysis is reused, never re-run before every generation", async () => {
  const fx = fixture(); try {
    const first = await ensureLockedBlocks({
      snapshot: fx.store.snapshot("suite-404"), sceneId: "scene", prompts: [],
      analyze: async (asset) => ({ text: `A first transcription of ${asset.label}.`, assetHash: fx.store.snapshot("suite-404").assets[asset.id].hash!, model: "fake" }),
      record: fx.record,
    });
    assert.equal(first.analyzed.length, 2);
    let calls = 0;
    const second = await ensureLockedBlocks({
      snapshot: fx.store.snapshot("suite-404"), sceneId: "scene", prompts: [],
      analyze: async (asset) => { calls += 1; return { text: "should not run", assetHash: null, model: "fake" }; },
      record: fx.record,
      isFresh: (block, asset) => block.source.assetHashes[asset.id] === asset.hash,
    });
    assert.equal(calls, 0);
    assert.equal(second.cached.length, 2);
    assert.equal(second.analyzed.length, 0);
  } finally { fx.cleanup(); }
});

test("an unavailable observer fails the request instead of silently proceeding with no identity", async () => {
  const fx = fixture(); try {
    await assert.rejects(() => ensureLockedBlocks({
      snapshot: fx.store.snapshot("suite-404"), sceneId: "scene", prompts: [],
      analyze: async () => { throw new Error("Select a ready local BlackRiver model"); },
      record: fx.record,
    }), /LOCKED_BLOCK_INIT_FAILED: .*Select a ready local BlackRiver model/);
  } finally { fx.cleanup(); }
});

test("an unbounded automatic cast is refused with an explicit batch instruction", async () => {
  const fx = fixture(); try {
    await assert.rejects(() => ensureLockedBlocks({
      snapshot: fx.store.snapshot("suite-404"), sceneId: "scene", prompts: [], maxAssets: 1,
      analyze: async (asset) => ({ text: `A description of ${asset.label}.`, assetHash: null, model: "fake" }),
      record: fx.record,
    }), /LOCKED_BLOCKS_TOO_MANY/);
  } finally { fx.cleanup(); }
});

test("the explicit off policy is the only silent opt-out, and it changes nothing", async () => {
  const fx = fixture(); try {
    let calls = 0;
    const result = await ensureLockedBlocks({
      snapshot: fx.store.snapshot("suite-404"), sceneId: "scene", prompts: [], policy: "off",
      analyze: async () => { calls += 1; return { text: "x", assetHash: null, model: "fake" }; }, record: fx.record,
    });
    assert.equal(calls, 0);
    assert.equal(result.targets.length, 0);
    assert.equal(Object.values(fx.store.snapshot("suite-404").lockedBlocks).length, 0);
  } finally { fx.cleanup(); }
});

test("scene subjects and asset labels match by token, not by substring accident", () => {
  const asset = { label: "Suite_404_Lobby_Reception_Master", id: "suite404-asset", tags: ["suite404"] } as Asset;
  assert.equal(subjectMatchesAsset("lobby-reception", asset), true);
  assert.equal(subjectMatchesAsset("kuroda", asset), false);
  assert.equal(subjectMatchesAsset("lobby", asset), true);
});

test("initialization is needed only while a named identity lacks a fresh block", async () => {
  const fx = fixture(); try {
    const before = fx.store.snapshot("suite-404");
    assert.equal(needsLockedBlockInitialization({ snapshot: before, sceneId: "scene", prompts: [] }), true);
    await ensureLockedBlocks({
      snapshot: before, sceneId: "scene", prompts: [],
      analyze: async (asset) => ({ text: `A description of ${asset.label}.`, assetHash: before.assets[asset.id].hash!, model: "fake" }),
      record: fx.record,
    });
    const after = fx.store.snapshot("suite-404");
    const fresh = (block: LockedBlock, asset: Asset) => block.source.assetHashes[asset.id] === asset.hash;
    assert.equal(needsLockedBlockInitialization({ snapshot: after, sceneId: "scene", prompts: [], isFresh: fresh }), false);
  } finally { fx.cleanup(); }
});
