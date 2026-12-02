import assert from "node:assert/strict";
import test from "node:test";
import { segmentRewriteBrief } from "../server/director-brief.ts";

const base = {
  appName: "pi-H3 1.5 Director",
  index: 2,
  total: 4,
  timing: "Starts at 7.29 s and lasts 7.29 s.",
  frames: 175,
  draft: "Maya answers a call in a hospital corridor.",
  context: "Previous scenes, in order: [segment 1] Maya walks in.",
  references: "References in this segment's local encoder order: <Picture 1> = Maya.",
};

test("a Director window brief states its own speech budget before the writer works", () => {
  const brief = segmentRewriteBrief(base);
  assert.match(brief, /You are writing segment 2 of 4/);
  assert.match(brief, /Starts at 7\.29 s and lasts 7\.29 s\./);
  assert.match(brief, /PACING for this window: 7\.29 s\./);
  assert.match(brief, /no fewer than 1[34], no more than 3[34]/);
  assert.match(brief, /\[no dialogue\]/);
  assert.match(brief, /no slow motion/);
  assert.match(brief, /Do not pad the scene with filler words or silent pauses/);
});

test("a French draft is budgeted at the French rate, not the English one", () => {
  const french = segmentRewriteBrief({ ...base, draft: "Elle regarde par la fenêtre et attend une réponse." });
  assert.match(french, /no fewer than 1[45], no more than 3[56]/);
});

test("a fixed-duration non-Director app gets no window budget", () => {
  const short = segmentRewriteBrief({ ...base, frames: 0, timing: "" });
  assert.doesNotMatch(short, /PACING for this window/);
  assert.match(short, /Rewrite only segment 2/);
});

test("the brief keeps the continuity and reference contract intact", () => {
  const brief = segmentRewriteBrief(base);
  assert.match(brief, /Previous scenes, in order/);
  assert.match(brief, /References in this segment's local encoder order/);
  assert.match(brief, /preserve every named subject and spoken line/);
  assert.ok(brief.indexOf("PACING for this window") < brief.indexOf("Current draft for segment 2"), "the budget precedes the draft");
});

test("the writer brief carries the canonical identity as context, not as a copy instruction", () => {
  const brief = segmentRewriteBrief({ ...base, locked: "STYLE, fixed: flat 2D.\nCHARACTERS, fixed: ERIC — a round boy in a teal beanie." });
  assert.match(brief, /Canonical identity for this shot/);
  assert.match(brief, /verbatim/);
  assert.match(brief, /do not repeat, shorten or paraphrase/);
  assert.match(brief, /Riverfield inserts it after your rewrite/);
});
