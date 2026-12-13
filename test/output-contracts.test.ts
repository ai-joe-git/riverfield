import assert from "node:assert/strict";
import { test } from "node:test";
import { h3PromptProblems, ltxCorrection, ltxPromptProblems, ltxSentenceCount } from "../server/output-contracts.ts";

test("H3 prompts require non-empty, ordered core sections", () => {
  const valid = "integrated_multimodal_description: [Shot 1] A room.\noverall_soundscape: Rain.\nnon_diegetic_music: N/A.";
  assert.deepEqual(h3PromptProblems("t2va", valid), []);
  assert.match(h3PromptProblems("t2va", "overall_soundscape: Rain.").join(" "), /missing integrated_multimodal_description/);
  assert.match(h3PromptProblems("t2va", valid.replace("overall_soundscape: Rain.", "overall_soundscape:")).join(" "), /empty overall_soundscape/);
  assert.match(h3PromptProblems("t2va", "overall_soundscape: Rain.\nintegrated_multimodal_description: A room.\nnon_diegetic_music: N/A.").join(" "), /out of order/);
  assert.match(h3PromptProblems("t2va", "```text\n" + valid + "\n```").join(" "), /code fence/);
});

test("Ref2VA requires its six sections in order", () => {
  const valid = "subject_definitions: A.\nsummary: B.\nretention_analysis: C.\ndetailed_description: D.\noverall_soundscape: E.\nnon_diegetic_music: F.";
  assert.deepEqual(h3PromptProblems("ref2va", valid), []);
  assert.match(h3PromptProblems("ref2va", valid.replace("summary: B.", "summary:")).join(" "), /empty summary/);
});

test("LTX prompts are one paragraph of four to eight sentences", () => {
  const valid = "A medium shot follows the keeper along the cliff. The camera glides beside him. Rain streaks the lens. Waves break below. The lantern swings against the wind.";
  assert.deepEqual(ltxPromptProblems(valid), []);
  assert.match(ltxPromptProblems(valid + " The sky darkens. The path narrows. The scene ends. A final beat.").join(" "), /4-8 sentences/);
  assert.match(ltxPromptProblems(valid + "\n\nA second paragraph.").join(" "), /one flowing paragraph/);
});


test("the LTX sentence counter ignores decimals and abbreviations but counts quoted endings", () => {
  assert.equal(ltxSentenceCount('At 00:05.000 the shot cuts. "Run." He obeys. Done.'), 4);
  assert.equal(ltxSentenceCount("Mr. Smith meets Dr. Ray at 3.5 seconds. They talk. It ends."), 3);
  assert.equal(ltxSentenceCount("One. Two. Three. Four. Five. Six. Seven. Eight. Nine."), 9);
});

test("the LTX format repair is bounded to a sentence-count failure", () => {
  assert.match(ltxCorrection(["LTX expects 4-8 sentences, found 9"]) ?? "", /used 9 sentences/);
  assert.equal(ltxCorrection(["LTX expects one flowing paragraph"]), null);
  assert.equal(ltxCorrection(["LTX expects 4-8 sentences, found 9", "LTX expects one flowing paragraph"]), null);
});

test("H3 and LTX reject Markdown headings before diffusion conditioning", () => {
  const h3 = "integrated_multimodal_description: [Shot 1] A room.\noverall_soundscape: Rain.\nnon_diegetic_music: N/A.";
  assert.match(h3PromptProblems("t2va", `# Shot\n${h3}`).join(" "), /Markdown heading/);
  assert.match(ltxPromptProblems("## Scene\nA shot. Another shot. A third. A fourth.").join(" "), /Markdown heading/);
});
