import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProductionStore } from "../server/production-store.ts";
import { planProductionRun } from "../server/production-run-plan.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5m0AAAAASUVORK5CYII=", "base64");
const actor = { kind: "human" as const, id: "tester" };

function snapshot() {
  const dir = mkdtempSync(join(tmpdir(), "riverfield-lbp-plan-"));
  mkdirSync(join(dir, "media", "cast"), { recursive: true });
  writeFileSync(join(dir, "media", "cast", "eric.png"), PNG);
  const store = new ProductionStore(dir);
  store.createProduction({ id: "p1", title: "Original series", style: "flat 2D" }, actor);
  store.createSeason("p1", { id: "s1", number: 1, title: "Season 1" }, actor);
  store.createEpisode("p1", { id: "e1", seasonId: "s1", number: 1, title: "Episode 1" }, actor);
  store.indexAsset("p1", { id: "a-eric", kind: "image", label: "Eric-cartman", path: join(dir, "media", "cast", "eric.png"), category: "characters" }, actor);
  return { snapshot: store.snapshot("p1"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a pure T2V brief plans the Director with no reference conditioning", () => {
  const fx = snapshot(); try {
    const plan = planProductionRun(fx.snapshot, { brief: "A pure t2v original episode. Eric finds a mysterious bin at the school.", sceneCount: 1, episodeId: "e1" });
    const scene = plan.scenes[0];
    assert.equal(scene.renderConfig.t2v, true);
    assert.equal(scene.renderConfig.conditioning, "t2v");
    assert.equal(scene.selectedApp, "h3-piflow-director");
    assert.ok(scene.referenceAssetIds.includes("a-eric"), "the named asset is still known for identity analysis");
    assert.ok(plan.unresolved.some((line) => /Pure T2V/.test(line)));
  } finally { fx.cleanup(); }
});

test("without an explicit mode the existing asset-driven Ref2VA choice is preserved", () => {
  const fx = snapshot(); try {
    const plan = planProductionRun(fx.snapshot, { brief: "Eric walks through the playground.", sceneCount: 1, episodeId: "e1" });
    assert.notEqual(plan.scenes[0].renderConfig.t2v, true);
    assert.equal(plan.scenes[0].renderConfig.conditioning, undefined);
  } finally { fx.cleanup(); }
});
