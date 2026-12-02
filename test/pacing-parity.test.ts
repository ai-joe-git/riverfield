import assert from "node:assert/strict";
import test from "node:test";
import * as server from "../server/pacing.ts";
// @ts-ignore Browser module is plain JavaScript; parity is asserted below.
import * as web from "../web/js/pacing.js";

// The Director editor must show the same budget the server enforces. The browser cannot import
// the TypeScript module, so web/js/pacing.js mirrors it; this test is the lock that keeps the
// two from drifting.
const PROMPTS = [
  "",
  "A slow push over an empty corridor.",
  'She says: <d>[English] It is late.</d>',
  "She says: <d>[English] " + Array(20).fill("word").join(" ") + "</d>",
  "integrated_multimodal_description: [Shot 1] A woman waits.\nShe (S1) says: <d>[English] I get off at the next station.</d>\noverall_soundscape: Rain.",
  "Dialogue:\nHe answers quietly.\nThe man (S2) whispers \"Not yet.\"\noverall_soundscape: Rain.",
  "Elle regarde par la fenêtre avec une tasse et attend une réponse.",
  "彼女は窓の外を見ている。",
  "她在窗边看着雨。",
  "Она смотрит в окно.",
  "A wordless insert. [no dialogue]",
  "Dialogue: none",
  'Cartman enthusiastically says in his distinctive high-pitched nasal American voice: "Guys, I found the greatest show ever made."',
  "A hand reaches for the glass. The glass tips. It falls. It shatters.",
];

const FRAMES = [0, 5, 56, 107, 175, 243, 3592];
const LANGUAGES = [undefined, "en", "fr", "ja", "zh"];

test("browser and server agree on language detection", () => {
  for (const prompt of PROMPTS) assert.equal(web.detectLanguage(prompt), server.detectLanguage(prompt), prompt.slice(0, 40));
});

test("browser and server agree on the spoken text of a prompt", () => {
  for (const prompt of PROMPTS) assert.equal(web.spokenText(prompt), server.spokenText(prompt), prompt.slice(0, 40));
});

test("browser and server agree on window budgets", () => {
  for (const frames of FRAMES) for (const language of LANGUAGES)
    assert.deepEqual(web.windowBudget(frames, { language }), server.windowBudget(frames, { language }), `${frames}f ${language}`);
});

test("browser and server agree on every audit level", () => {
  for (const prompt of PROMPTS) for (const frames of FRAMES) {
    const a = web.auditWindow(prompt, frames), b = server.auditWindow(prompt, frames);
    assert.deepEqual(a, b, `${frames}f: ${prompt.slice(0, 40)}`);
  }
});

test("browser and server agree on content sizing and allocation", () => {
  for (const prompt of PROMPTS) assert.equal(web.framesForContent(prompt), server.framesForContent(prompt), prompt.slice(0, 40));
  for (const totalSeconds of [undefined, 10, 30]) {
    const a = web.allocateWindows(PROMPTS.slice(0, 5), { totalSeconds });
    const b = server.allocateWindows(PROMPTS.slice(0, 5), { totalSeconds });
    assert.deepEqual(a, b, `total ${totalSeconds}`);
  }
});

test("browser and server agree on the window audit and the writer brief", () => {
  const windows = FRAMES.map((frames, i) => ({ start: i * frames, end: i * frames + frames, prompt: PROMPTS[i] }));
  assert.deepEqual(web.auditWindows(windows), server.auditWindows(windows));
  for (const frames of FRAMES) assert.equal(web.pacingBrief(frames), server.pacingBrief(frames));
});

test("the display model reports the count, the band and a usable tone", () => {
  const empty = web.pacingStatus(175, "");
  assert.equal(empty.level, "sparse");
  assert.equal(empty.tone, "warn");
  assert.match(empty.headline, /fit here/);

  const healthy = web.pacingStatus(175, "She says: <d>[English] " + Array(20).fill("word").join(" ") + "</d>");
  assert.equal(healthy.level, "ok");
  assert.equal(healthy.tone, "ok");
  assert.equal(healthy.count, 20);
  assert.equal(healthy.headline, "20 / 13–33 words");

  const broken = web.pacingStatus(175, "She says: <d>[English] Hi.</d>");
  assert.equal(broken.level, "stretched");
  assert.equal(broken.tone, "bad");
  assert.match(broken.detail, /stretches/);

  const silent = web.pacingStatus(175, "A held beat. [no dialogue]");
  assert.equal(silent.level, "silent");
  assert.equal(silent.headline, "No dialogue");

  const french = web.pacingStatus(175, "Elle regarde par la fenêtre et attend une réponse.");
  assert.equal(french.budget.language, "fr");
});
