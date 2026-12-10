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
  const scene = { location: "King Soopers self-checkout lane", soundscape: "Fluorescent hum, plastic unwrapping, and a synthetic speaker voice", music: "N/A" } as any;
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
  assert.match(prompt, /<Subject 3> \(S1\) speaks/);
  assert.doesNotMatch(prompt, /At 00:00\.500/);
  assert.match(prompt, /retention_analysis:/);
  assert.match(prompt, /overall_soundscape: Fluorescent hum, plastic unwrapping\. The ambience continues steadily through the whole shot\./);
  assert.doesNotMatch(prompt, /overall_soundscape:.*synthetic speaker voice/);
  assert.match(prompt, /non_diegetic_music: N\/A/);
});

test("a machine speaker carries its declared synthetic voice and no off-screen reading", () => {
  const snapshot = {
    assets: { env: { id: "env", label: "Checkout lane", category: "environments" },
      sheet: { id: "sheet", label: "Scanner sheet", category: "characters" } },
    lockedBlocks: { "lb-scanner": { id: "lb-scanner", kind: "CHARACTER", key: "SELF_CHECKOUT_SCANNER",
      text: "A self-checkout terminal. Voice: a flat, monotone synthetic adult voice with a faint digital buzz, measured pace, never warm or human." } },
  } as any;
  const scene = { location: "King Soopers self-checkout lane", soundscape: "Fluorescent hum.", music: "N/A" } as any;
  const shot = {
    id: "s001-shot2", size: "close", camera: "fixed lens", description: "The terminal's green screen face turns toward him.",
    speaker: "lb-scanner", cast: [{ id: "lb-scanner", position: "center", depth: "foreground" }],
    dialogue: [{ line: "Welcome, user. Obesity level: catastrophic.", startSeconds: 0.5, endSeconds: 3 }],
    startSeconds: 0, endSeconds: 4, maxHeadHeightPct: 70,
  } as any;
  const refs: SceneReferences = { assets: ["env", "sheet"], byBlock: new Map([["lb-scanner", 1]]), settingIndex: 0, missing: [] };
  const prompt = ref2vaShotPrompt({
    scene, shot, cast: [{ id: "lb-scanner", name: "Self-Checkout Scanner", position: "center", depth: "foreground" }],
    speak: { id: "lb-scanner", name: "Self-Checkout Scanner" }, silent: [], snapshot, refs, explicitCount: 0,
    language: "English", style: "2D paper-cutout", framing: "Close shot, the speaking screen fully in frame.",
  });
  assert.match(prompt, /<Subject 1>: Self-Checkout Scanner, the character in <Picture 2>/);
  assert.match(prompt, /\(S1\) speaks with this voice: a flat, monotone synthetic adult voice/);
  assert.doesNotMatch(prompt, /clear, natural voice/);
  assert.match(prompt, /\[Shot 1\] close shot/);
  assert.doesNotMatch(prompt, /\[Shot 1\] At 00:00\.000/);
});

test("a wordless Ref2VA window says [no dialogue] and closes every mouth", () => {
  const snapshot = { assets: { env: { id: "env", label: "Lane", category: "environments" } }, lockedBlocks: {} } as any;
  const scene = { location: "King Soopers self-checkout lane", soundscape: "Fluorescent hum.", music: "N/A" } as any;
  const shot = { id: "s1", size: "medium", camera: "fixed", description: "An empty checkout lane.",
    speaker: null, cast: [{ id: "lb-boy", position: "center", depth: "midground" }], dialogue: [],
    startSeconds: 0, endSeconds: 5, maxHeadHeightPct: 55 } as any;
  const refs: SceneReferences = { assets: ["env"], byBlock: new Map([["lb-boy", 0]]), missing: [] };
  const prompt = ref2vaShotPrompt({ scene, shot, cast: [{ id: "lb-boy", name: "Boy", position: "center", depth: "midground" }],
    silent: ["Boy"], snapshot, refs, explicitCount: 0, language: "English", style: "2D paper-cutout", framing: "Insert." });
  assert.match(prompt, /\[no dialogue\] No character speaks/);
  assert.match(prompt, /remains completely silent with his mouth closed, speaking no dialogue/);
  assert.match(prompt, /The lips do not form words or move/);
});
