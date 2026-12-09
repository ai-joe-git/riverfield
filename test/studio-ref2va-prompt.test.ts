import { test } from "node:test";
import assert from "node:assert/strict";
import { ref2vaShotPrompt } from "../server/studio-ref2va-prompt.ts";
import type { SceneReferences } from "../server/studio-references.ts";

test("a Ref2VA shot anchors the speaker in subject_definitions with only its own pictures", () => {
  const snapshot = {
    assets: {
      env: { id: "env", label: "King Soopers lane", category: "environments" },
      prop: { id: "prop", label: "Self-checkout terminal", category: "props" },
    },
    lockedBlocks: { "lb-cartman": { id: "lb-cartman", kind: "CHARACTER", key: "ERIC_CARTMAN", characterTraits: { hatColors: "blue, yellow" } } },
  } as any;
  const scene = { location: "King Soopers self-checkout lane", soundscape: "Fluorescent hum and a scanner beep.", music: "N/A" } as any;
  const shot = {
    id: "s001-shot1", size: "medium", camera: "fixed eye-level lens", description: "Cartman stands at the terminal.",
    speaker: "lb-cartman", cast: [{ id: "lb-cartman", position: "left", depth: "midground" }],
    dialogue: [{ line: "Hello, sir. You weigh a lot.", startSeconds: 0.5, endSeconds: 2 }],
    startSeconds: 0, endSeconds: 6, maxHeadHeightPct: 55,
  } as any;
  const refs: SceneReferences = { assets: ["env", "prop", "asset-cartman"], byBlock: new Map([["lb-cartman", 2]]), missing: [] };
  const prompt = ref2vaShotPrompt({
    scene, shot, cast: [{ id: "lb-cartman", name: "Eric Cartman", position: "left", depth: "midground" }],
    speak: { id: "lb-cartman", name: "Eric Cartman" }, silent: [], snapshot, refs, explicitCount: 2,
    language: "English", style: "2D paper-cutout", framing: "Chest-up medium two-shot.",
  });
  assert.match(prompt, /^subject_definitions:/);
  assert.match(prompt, /<Subject 1>: King Soopers lane, the place in <Picture 1>/);
  assert.match(prompt, /<Subject 2>: Self-checkout terminal, the object in <Picture 2>/);
  assert.match(prompt, /<Subject 3>: Eric Cartman, the character in <Picture 3>/);
  assert.match(prompt, /<Subject 3> \(S1\) speaks/);
  assert.match(prompt, /At 00:00\.500/);
  assert.match(prompt, /retention_analysis:/);
  assert.match(prompt, /overall_soundscape: Fluorescent hum and a scanner beep\./);
  assert.match(prompt, /non_diegetic_music: N\/A/);
});
