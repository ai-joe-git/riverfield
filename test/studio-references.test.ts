import { test } from "node:test";
import assert from "node:assert/strict";
import { sceneSettingBlock, sceneReferences } from "../server/studio-references.ts";

const snapshot = {
  production: { id: "p", title: "P", style: "paper" },
  assets: {
    plate: { id: "plate", kind: "image", label: "Checkout lane plate", category: "environments", path: "/tmp/plate.png" },
    cartman: { id: "cartman", kind: "image", label: "Cartman sheet", category: "characters", path: "/tmp/cartman.png" },
  },
  lockedBlocks: {
    "lb-setting-a": { id: "lb-setting-a", kind: "SETTING", key: "KING_SOOPERS_GROCERY_STORE_SELF_CHECKOUT_LANE",
      label: "King Soopers grocery store, self-checkout lane", text: "The store.", status: "draft", source: { method: "text", assetIds: [] } },
    "lb-setting-b": { id: "lb-setting-b", kind: "SETTING", key: "KING_SOOPERS_SELF_CHECKOUT_LANE_SOUTH_PARK",
      label: "King Soopers self-checkout lane, South Park", text: "The drawn store.", status: "draft",
      source: { method: "asset-analysis", assetIds: ["plate"] } },
    "lb-setting-c": { id: "lb-setting-c", kind: "SETTING", key: "KING_SOOPERS_SUPERMARKET_SELF_CHECKOUT_LANE",
      label: "King Soopers supermarket, self-checkout lane", text: "The paraphrase twin.", status: "draft",
      source: { method: "text", assetIds: [] } },
  },
} as any;

test("a paraphrased location resolves to the twin that owns the environment plate", () => {
  const scene = { location: "King Soopers supermarket, self-checkout lane", shots: [] } as any;
  assert.equal(sceneSettingBlock(snapshot, scene)?.id, "lb-setting-b");
  const refs = sceneReferences(snapshot, { cast: [], settings: [], style: "paper", productionTitle: "P", approval: "draft" } as any, scene, []);
  assert.equal(refs.settingIndex, 0);
  assert.equal(refs.assets[0], "plate");
  assert.deepEqual(refs.missing, []);
});
