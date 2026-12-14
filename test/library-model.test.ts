import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore Shared browser module.
import { productionGeneration, uniqueDeliveries } from "../web/js/library-model.js";

test("Studio generations are identified only from explicit production scope or request identity", () => {
  assert.equal(productionGeneration({ production: { productionId: "we-need-to-talk" } }), true);
  assert.equal(productionGeneration({ lineage: { production: "we-need-to-talk" } }), true);
  assert.equal(productionGeneration({ lineage: { productions: ["p"] } }), true);
  assert.equal(productionGeneration({ requestKey: "run:studio-abc:scene:render:1" }), true);
  assert.equal(productionGeneration({ requestKey: "director:abc", app: "h3-dwd-director" }), false);
  assert.equal(productionGeneration({ app: "h3-image", requestKey: "manual-1" }), false);
});

test("a delivered episode is represented once, newest delivery first", () => {
  const rows = [
    { studioId: "old", productionId: "p", episodeId: "e1", deliveredAt: "2026-01-01T00:00:00Z", url: "/old" },
    { studioId: "new", productionId: "p", episodeId: "e1", deliveredAt: "2026-01-02T00:00:00Z", url: "/new" },
    { studioId: "other", productionId: "q", episodeId: "e2", deliveredAt: "2026-01-03T00:00:00Z", url: "/other" },
    { studioId: "missing", productionId: "q", episodeId: "e3", deliveredAt: "2026-01-04T00:00:00Z", exists: false },
  ];
  const unique = uniqueDeliveries(rows);
  assert.equal(unique.length, 2);
  assert.deepEqual(unique.map((row: any) => row.url), ["/other", "/new"]);
  assert.equal(uniqueDeliveries([]).length, 0);
});
