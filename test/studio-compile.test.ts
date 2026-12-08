import assert from "node:assert/strict";
import test from "node:test";
import { buildSegmentWindows, segmentIdentities } from "../server/studio.ts";

const scene = (location: string, prompts = ["one"]) => ({
  id: "scene-1", number: 1, act: 1, title: "Scene", location,
  characters: ["DAICHI"], synopsis: "", action: "", dialogue: [], shots: [],
  targetSeconds: 8, transition: "cut" as const, soundscape: "", music: "",
  status: "compiled" as const, prompts,
});

const identity = {
  productionTitle: "Suite 404", style: "anime", approval: "draft",
  cast: [{ key: "DAICHI", name: "Daichi", source: "writer-original", description: "", recurring: true }],
  settings: [
    { key: "SUITE_404_ELEVATOR_INTERIOR_MASTER", name: "Suite 404 Elevator Interior Master", description: "" },
    { key: "SUITE_404_HALLWAY_MASTER", name: "Suite 404 Hallway Master", description: "" },
  ],
};

test("the rendered segment windows never attach an unrelated place block", () => {
  const built = buildSegmentWindows(scene("Pachinko Parlor") as never, [192], identity as never, "suite-404");
  const spec = JSON.parse(built.segment_windows) as { windows: Array<{ identities?: { setting?: string } }> };
  assert.equal(spec.windows[0].identities?.setting, undefined,
    "a pachinko parlor is not the first registered room");
});

test("a written location that names a block still pins it", () => {
  const built = buildSegmentWindows(scene("Suite 404 Hallway Master") as never, [192], identity as never, "suite-404");
  const spec = JSON.parse(built.segment_windows) as { windows: Array<{ identities?: { setting?: string } }> };
  assert.equal(spec.windows[0].identities?.setting, "SUITE_404_HALLWAY_MASTER");
});

test("the compiler binds the same place as the rendered windows", () => {
  assert.equal(segmentIdentities(scene("Pachinko Parlor") as never, identity as never).setting, undefined);
  assert.equal(segmentIdentities(scene("Suite 404 Hallway Master") as never, identity as never).setting, "SUITE_404_HALLWAY_MASTER");
});
