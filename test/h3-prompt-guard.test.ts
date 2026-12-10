import { test } from "node:test";
import assert from "node:assert/strict";
import { enforceH3Prompt, guardH3Values, isH3App, MAX_VOICE_REFERENCE_SECONDS } from "../server/h3-prompt-guard.ts";

test("a missing soundscape is filled with a continuous ambience", () => {
  const result = enforceH3Prompt("subject_definitions:\n<Subject 1>: a room.\ndetailed_description:\n[Shot 1] [no dialogue] The room is empty. Everyone in frame moves and reacts silently.");
  assert.match(result.prompt, /overall_soundscape: A steady, quiet room tone continues throughout the shot\./);
  assert.ok(result.changed.includes("soundscape added"));
});

test("a voice clause is removed from the soundscape and the ambience stays continuous", () => {
  const result = enforceH3Prompt("detailed_description:\n[Shot 1] [no dialogue] A room. Everyone in frame moves and reacts silently.\noverall_soundscape: Fluorescent hum and a synthetic speaker voice");
  assert.doesNotMatch(result.prompt, /synthetic speaker voice/);
  assert.match(result.prompt, /overall_soundscape: Fluorescent hum\. The ambience continues steadily through the whole shot\./);
});

test("an explicit N/A soundscape is never overridden", () => {
  const result = enforceH3Prompt("detailed_description:\n[Shot 1] [no dialogue] A room. Everyone in frame moves and reacts silently.\noverall_soundscape: N/A");
  assert.match(result.prompt, /overall_soundscape: N\/A/);
  assert.ok(!result.changed.includes("soundscape added"));
});

test("every spoken line ends with punctuation inside its dialogue tag", () => {
  const result = enforceH3Prompt("detailed_description:\n[Shot 1] He (S1) says: <d>[English] Hello there</d>\noverall_soundscape: Quiet hum.");
  assert.match(result.prompt, /<d>\[English\] Hello there\.<\/d>/);
  assert.ok(result.changed.includes("dialogue period"));
});

test("a wordless window names itself and uses silently", () => {
  const result = enforceH3Prompt("subject_definitions:\n<Subject 1>: a room.\ndetailed_description:\n[Shot 1] A static insert of the lane.\noverall_soundscape: Fluorescent hum.");
  assert.match(result.prompt, /\[no dialogue\]/);
  assert.match(result.prompt, /moves and reacts silently/);
  assert.ok(result.changed.includes("wordless window"));
});

test("segment windows are guarded one by one", () => {
  const windows = JSON.stringify({ windows: [
    { start: 0, end: 124, prompt: "detailed_description:\n[Shot 1] [no dialogue] Empty. Everyone in frame moves and reacts silently.\noverall_soundscape: Hum." },
    { start: 124, end: 248, prompt: "detailed_description:\n[Shot 1] He (S1) says: <d>[English] Hi</d>\noverall_soundscape: Hum." },
  ] });
  const values: Record<string, unknown> = { segment_windows: windows };
  const changed = guardH3Values(values);
  const spec = JSON.parse(String(values.segment_windows));
  assert.match(spec.windows[1].prompt, /Hi\.<\/d>/);
  assert.ok(changed.length >= 1);
});

test("H3 apps are recognized without matching unrelated video apps", () => {
  assert.equal(isH3App("h3-piflow-director"), true);
  assert.equal(isH3App("wan-2-2", [{ id: "prompt" }]), false);
  // A still-image app must never receive the video audio invariants.
  for (const id of ["h3-image", "h3-image-edit", "h3-image-edit-minimax", "h3-image-character-swap"])
    assert.equal(isH3App(id), false, id);
  assert.equal(MAX_VOICE_REFERENCE_SECONDS, 4);
});
