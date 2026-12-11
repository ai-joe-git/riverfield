import { test } from "node:test";
import assert from "node:assert/strict";
import { assessTranscript } from "../server/transcript-sanity.ts";

const LOOP = Array.from({ length: 40 }, () => "I don't know what to do,").join(" ") + " but I don't know what to do.";

test("the Whisper degeneration loop is rejected", () => {
  const verdict = assessTranscript(LOOP, 10);
  assert.equal(verdict.usable, false);
  assert.match(verdict.reason ?? "", /repetition|repeated/i);
});

test("a normal dialogue transcript stays usable", () => {
  const verdict = assessTranscript("I wrote it. I always write it. Then I deleted it.", 5.4);
  assert.equal(verdict.usable, true);
});

test("a short line and a silent clip stay usable", () => {
  assert.equal(assessTranscript("It is cold.", 2).usable, true);
  assert.equal(assessTranscript("", 3).usable, true);
});

test("an impossible word rate is rejected even without a repeated phrase", () => {
  const words = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
  const verdict = assessTranscript(words, 2);
  assert.equal(verdict.usable, false);
  assert.match(verdict.reason ?? "", /words in/i);
});

test("a phrase repeated three times inside an otherwise normal line is not rejected", () => {
  const verdict = assessTranscript("No. No. No. I said no, and I meant it, so put the glass down now.", 4);
  assert.equal(verdict.usable, true);
});
