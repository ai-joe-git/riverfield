import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  LOCKED_BLOCK_ANALYSIS_VERSION, analysisAssetKind, analysisCacheMatches, analyzeAsset, blockIdentityFor,
} from "../server/locked-block-analysis.ts";
import { makeLockedBlock } from "../server/locked-blocks.ts";
import type { Asset } from "../server/production-types.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5m0AAAAASUVORK5CYII=", "base64");

function asset(dir: string, overrides: Partial<Asset> = {}): Asset {
  mkdirSync(join(dir, "media"), { recursive: true });
  const file = join(dir, "media", "eric.png");
  writeFileSync(file, PNG);
  return {
    id: "a-eric", productionId: "p1", kind: "image", label: "Eric-cartman", path: file,
    category: "characters", tags: [], createdAt: new Date().toISOString(), createdBy: "tester", ...overrides,
  };
}

test("an asset is transcribed from the pixels and the analysis records the exact bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-analysis-"));
  try {
    const source = asset(dir);
    let seen: Record<string, unknown> | undefined;
    const result = await analyzeAsset({
      asset: source, model: "test-observer",
      complete: async (values) => { seen = values; return { text: "  A heavy round boy with a turquoise beanie and a red jacket. " }; },
    });
    assert.equal(result.text, "A heavy round boy with a turquoise beanie and a red jacket.");
    assert.equal(result.kind, "CHARACTER");
    assert.equal(result.hash.length, 64);
    assert.equal(result.assetHash?.length, 64);
    assert.equal(result.cached, false);
    assert.ok(seen?.frame1, "the actual image was supplied to the observer");
    assert.match(String(seen?.system_prompt), /transcriber/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the cache is keyed by asset hash, model and analysis version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-analysis-"));
  try {
    const source = asset(dir);
    let calls = 0;
    const result = await analyzeAsset({ asset: source, model: "m1", complete: async () => { calls += 1; return { text: "A heavy round boy with a turquoise beanie and a red jacket." }; } });
    assert.equal(calls, 1);
    const block = makeLockedBlock("p1", {
      kind: "CHARACTER", key: "ERIC", label: "Eric", text: result.text,
      source: { method: "asset-analysis", assetIds: [source.id], assetHashes: { [source.id]: result.assetHash! }, analysisVersion: LOCKED_BLOCK_ANALYSIS_VERSION, model: "m1" },
    });
    assert.equal(analysisCacheMatches(block, source, result.assetHash, "m1"), true);
    assert.equal(analysisCacheMatches(block, source, "different", "m1"), false);
    assert.equal(analysisCacheMatches(block, source, result.assetHash, "m2"), false);
    const older = { ...block, source: { ...block.source, analysisVersion: "old" } };
    assert.equal(analysisCacheMatches(older, source, result.assetHash, "m1"), false);
    const reused = await analyzeAsset({ asset: source, model: "m1", complete: async () => { calls += 1; return { text: "never" }; }, cachedText: result.text });
    assert.equal(reused.cached, true);
    assert.equal(calls, 1, "a cache hit never calls the observer");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a changed or unreadable asset cannot silently produce a canonical block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-analysis-"));
  try {
    const source = asset(dir, { hash: "0".repeat(64) });
    await assert.rejects(() => analyzeAsset({ asset: source, model: "m1", complete: async () => ({ text: "A character with a hat and a coat and boots." }) }), /changed on disk/);
    const noFile = asset(dir, { id: "a-missing", path: join(dir, "media", "missing.png") });
    await assert.rejects(() => analyzeAsset({ asset: noFile, model: "m1", complete: async () => ({ text: "A character." }) }), /no readable file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a too-short or unreadable observation is rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-analysis-"));
  try {
    const source = asset(dir);
    await assert.rejects(() => analyzeAsset({ asset: source, model: "m1", complete: async () => ({ text: "A boy." }) }), /too little/);
    await assert.rejects(() => analyzeAsset({ asset: source, model: "m1", complete: async () => ({ text: "I cannot read this image or describe the character at all." }) }), /could not read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("asset categories map to the right identity kind and label", () => {
  assert.equal(analysisAssetKind({ category: "characters", label: "Eric" }), "CHARACTER");
  assert.equal(analysisAssetKind({ category: "environments", label: "Playground" }), "SETTING");
  assert.equal(analysisAssetKind({ category: "props", label: "Bin" }), "PROP");
  assert.equal(analysisAssetKind({ category: "style", label: "Look" }), "STYLE");
  assert.equal(analysisAssetKind({ category: "renders", label: "Shot 1" }), null);
  assert.deepEqual(blockIdentityFor({ id: "x", label: "Pajamas Randy (Yellow, Robe included)", category: "characters" } as never), { key: "PAJAMAS_RANDY", label: "Pajamas Randy" });
});
