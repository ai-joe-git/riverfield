import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProductionStore } from "../server/production-store.ts";

const actor = { kind: "human" as const, id: "tester" };

test("locked blocks persist in the production journal and survive a store reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-store-"));
  try {
    const store = new ProductionStore(dir);
    store.createProduction({ id: "p1", title: "Blocks", style: "flat 2D" }, actor);
    const snap = store.recordLockedBlock("p1", { kind: "STYLE", key: "STYLE", label: "Style", text: "flat 2D cutout animation.", isDefault: true }, actor);
    const block = Object.values(snap.lockedBlocks)[0];
    assert.equal(block.status, "draft");
    assert.equal(block.version, 1);
    const approved = store.approveLockedBlock("p1", block.id, actor);
    assert.equal(approved.lockedBlocks[block.id].status, "approved");
    assert.equal(approved.lockedBlocks[block.id].approvedBy, "tester");
    const reopened = new ProductionStore(dir);
    assert.equal(reopened.snapshot("p1").lockedBlocks[block.id].text, "flat 2D cutout animation.");
    assert.equal(reopened.snapshot("p1").lockedBlocks[block.id].status, "approved");
    const unlocked = reopened.unlockLockedBlock("p1", block.id, actor);
    assert.equal(unlocked.lockedBlocks[block.id].status, "draft");
    assert.equal(unlocked.lockedBlocks[block.id].approvedAt, undefined);
    const archived = reopened.archiveLockedBlock("p1", block.id, actor);
    assert.equal(archived.lockedBlocks[block.id].status, "archived");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recording a block is idempotent with a command key and revisions are versioned", () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-store-"));
  try {
    const store = new ProductionStore(dir);
    store.createProduction({ id: "p1", title: "Blocks" }, actor);
    const first = store.recordLockedBlock("p1", { kind: "CHARACTER", key: "ERIC", label: "Eric", text: "heavy round boy." }, actor, "block:eric:v1");
    const again = store.recordLockedBlock("p1", { kind: "CHARACTER", key: "ERIC", label: "Eric", text: "heavy round boy." }, actor, "block:eric:v1");
    assert.equal(Object.keys(again.lockedBlocks).length, 1);
    assert.equal(Object.values(again.lockedBlocks)[0].version, 1);
    const id = Object.keys(first.lockedBlocks)[0];
    const v2 = store.recordLockedBlock("p1", { id, kind: "CHARACTER", label: "Eric", text: "heavy round boy with a teal beanie." }, actor);
    assert.equal(v2.lockedBlocks[id].version, 2);
    assert.equal(v2.lockedBlocks[id].status, "draft");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("staling a block keeps its identity text and records the expected and actual hashes", () => {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-store-"));
  try {
    const store = new ProductionStore(dir);
    store.createProduction({ id: "p1", title: "Blocks" }, actor);
    const snap = store.recordLockedBlock("p1", { kind: "CHARACTER", key: "ERIC", label: "Eric", text: "heavy round boy.", source: { method: "asset-analysis", assetIds: ["a1"], assetHashes: { a1: "aa" } } }, actor);
    const id = Object.keys(snap.lockedBlocks)[0];
    const stale = store.staleLockedBlock("p1", id, { at: new Date().toISOString(), reason: "source asset changed: a1", assetIds: ["a1"], expected: { a1: "aa" }, actual: { a1: "bb" } }, actor);
    assert.equal(stale.lockedBlocks[id].status, "stale");
    assert.equal(stale.lockedBlocks[id].text, "ERIC — heavy round boy.");
    assert.deepEqual(stale.lockedBlocks[id].stale?.actual, { a1: "bb" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
