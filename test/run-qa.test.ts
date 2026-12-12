import assert from "node:assert/strict";
import test from "node:test";
import { buildRunQaExpectations, evaluateObservationReport } from "../server/run-qa.ts";

const report = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1, reportVersion: 1, productionId: "p1", episodeId: "e1", sceneId: "s1", candidateId: "c1",
  sourceOutputHash: "hash", bindingIds: ["b1"], timebase: "final-output",
  observer: { model: "qwen", provider: "comfyui", version: "1", promptVersion: "1", configuration: {} },
  createdAt: new Date(0).toISOString(),
  technical: {}, nativeBoundaries: [], shots: [], observedEvents: [], evidence: [], confidence: "confirmed",
  uncertainties: [], limitations: [], stages: [
    { name: "asr", status: "succeeded" }, { name: "alignment", status: "succeeded" },
    { name: "visual", status: "succeeded" }, { name: "comparison", status: "succeeded" },
  ],
  ...overrides,
}) as never;

const expectations = {
  characters: ["KURODA", "REIKO"], speakers: ["KURODA_VOICE"], props: ["BROCHURE"],
  style: { medium: ["anime", "2d-animation"] },
  dialogue: [{ index: 0, lines: ["Exactly. That is the mystery."], startSeconds: 0, endSeconds: 7 }],
  segments: [{ index: 0, startSeconds: 0, endSeconds: 7, characters: ["KURODA", "REIKO"], props: ["BROCHURE"] }],
  missing: [],
};

const complete = {
  visual: {
    characters: [
      { description: "Kuroda, a hotel manager in a maroon suit.", identityMatch: "matches", evidenceIds: ["f1"] },
      { description: "Reiko at the reception desk.", identityMatch: "matches", evidenceIds: ["f2"] },
    ],
    props: [{ description: "a cream brochure", evidenceIds: ["f3"] }],
    actions: [], composition: [], expressions: [], artifacts: [], uncertainties: [], claims: [],
    stylisticEffects: [{ description: "hand-drawn cel animation", evidenceIds: ["f4"] }],
  },
  dialogue: { provider: "whisper-turbo", text: "Exactly. That is the mystery.", utterances: [], limitations: [], evidenceIds: ["a1"] },
  comparison: { findings: [], proposedChanges: [], limitations: [], comparedAt: new Date(0).toISOString(), comparisonPromptVersion: "1" },
  dialogueAlignment: {
    intended: [], transcript: [], matches: [{
      intendedId: "u1", intendedIds: ["u1"], grouping: "single", utteranceIds: ["t1"], textMatch: "exact",
      normalizedIntended: "exactly that is the mystery", normalizedObserved: "exactly that is the mystery",
      missingWords: [], extraWords: [], repeatedWords: [], hesitations: { intended: [], observed: [] },
      speaker: { status: "same_label" }, timing: { status: "aligned", precision: "coarse-asr-segment" },
      audioDelivery: "not_observable", evidenceIds: ["a1"],
    }], unmatchedIntended: [], unmatchedTranscript: [], limitations: [],
  },
};

test("a complete, matching observation passes without inventing a check", () => {
  const qa = evaluateObservationReport(report(complete), expectations);
  assert.equal(qa.status, "pass");
  assert.deepEqual(qa.missingChecks, []);
  assert.equal(qa.performed.visual, true);
  assert.equal(qa.performed.dialogue, true);
  assert.equal(qa.summary.matchedDialogueLines, 1);
});

test("an ASR-skipped render is incomplete, not a pass, and says which checks are missing", () => {
  const qa = evaluateObservationReport(report({ ...complete, dialogue: { provider: "none", text: "", utterances: [], limitations: [], evidenceIds: [] },
    stages: [{ name: "asr", status: "skipped" }, { name: "visual", status: "succeeded" }] }), expectations);
  assert.equal(qa.status, "incomplete");
  assert.ok(qa.missingChecks.some((check) => /ASR/.test(check)));
  assert.ok(qa.findings.some((finding) => finding.category === "evidence"));
});

test("a comparison finding names an unexpected character and a wrong prop with evidence", () => {
  const qa = evaluateObservationReport(report({ ...complete, comparison: { ...complete.comparison, findings: [
    { id: "f1", category: "character", expected: "Reiko", observed: "Penny, a different woman in a green coat", classification: "confirmed", rationale: "substitution", evidenceIds: ["f2"] },
    { id: "f2", category: "prop", expected: "a cream brochure", observed: "a smartphone", classification: "probable", rationale: "wrong prop", evidenceIds: ["f3"] },
  ] } }), expectations);
  assert.equal(qa.status, "fail");
  assert.ok(qa.findings.some((finding) => finding.category === "character" && /green coat/.test(finding.message) && finding.evidenceIds.includes("f2")));
  assert.ok(qa.findings.some((finding) => finding.category === "prop" && /smartphone/.test(finding.message)));
});

test("style drift and dialogue hallucinations come from actual evidence", () => {
  const qa = evaluateObservationReport(report({ ...complete,
    visual: { ...complete.visual, stylisticEffects: [{ description: "photoreal live-action skin texture", evidenceIds: ["f9"] }] },
    dialogueAlignment: { ...complete.dialogueAlignment,
      unmatchedTranscript: ["I added a line the writer never wrote"] },
  }), expectations);
  assert.ok(qa.findings.some((finding) => finding.category === "style" && /photoreal/.test(finding.message) && finding.evidenceIds.includes("f9")));
  assert.ok(qa.findings.some((finding) => finding.category === "dialogue" && /not in the written script/.test(finding.message)));
  assert.equal(qa.summary.hallucinatedLines, 1);
});

test("timing offsets are reported from alignment, never guessed from the plan", () => {
  const qa = evaluateObservationReport(report({ ...complete, dialogueAlignment: { ...complete.dialogueAlignment,
    matches: [{ ...complete.dialogueAlignment.matches[0], timing: { status: "offset", startDeltaSeconds: 1.4, precision: "coarse-asr-segment" } }] } }), expectations);
  assert.equal(qa.summary.timingIssues, 1);
  assert.ok(qa.findings.some((finding) => finding.category === "timing" && /1.40 s/.test(finding.message)));
});

test("run expectations come from the recorded composed prompts and locked identities", () => {
  const values = { segment_windows: JSON.stringify({ windows: [{ start: 0, end: 168, prompt: "Kuroda says: <d>[English] Exactly. That is the mystery.</d>" }] }) };
  const render = { lockedBlocks: {
    style: { medium: { canonical: ["anime"] } },
    segments: [{ index: 0, identities: { characters: ["KURODA_MANAGER_CHARACTER_SHEET"], speakers: ["KURODA_VOICE"], props: [] } }],
  } };
  const built = buildRunQaExpectations(values, render);
  assert.deepEqual(built.characters, ["KURODA_MANAGER_CHARACTER_SHEET"]);
  assert.deepEqual(built.dialogue[0].lines, ["Exactly. That is the mystery."]);
  assert.equal(built.dialogue[0].endSeconds, 7);
  assert.deepEqual(built.style?.medium, ["anime"]);
});


test("a confirmed tracked prop mismatch blocks, an incidental prop does not", () => {
  const tracked = { ...complete, comparison: { ...complete.comparison, findings: [
    { id: "f9", category: "prop", expected: "BROCHURE", observed: "a smartphone", classification: "confirmed", rationale: "swap", evidenceIds: ["f3"] },
  ] } };
  const blocking = evaluateObservationReport(report(tracked), expectations);
  assert.equal(blocking.status, "fail");
  assert.ok(blocking.findings.some((finding) => finding.category === "prop" && finding.severity === "fail"));

  const incidental = { ...complete, comparison: { ...complete.comparison, findings: [
    { id: "f10", category: "prop", expected: "plastic fork", observed: "white fork", classification: "confirmed", rationale: "colour", evidenceIds: ["f3"] },
  ] } };
  const warned = evaluateObservationReport(report(incidental), expectations);
  assert.equal(warned.status, "warn");
  assert.ok(warned.findings.some((finding) => finding.category === "prop" && finding.severity === "warn"));
});


test("a generic subject description is not a confirmed character substitution", () => {
  const qa = evaluateObservationReport(report({ ...complete, comparison: { ...complete.comparison, findings: [
    { id: "f11", category: "character", expected: "Sheldon Cooper", observed: "a man with short dark hair and a purple button-down shirt", classification: "confirmed", rationale: "generic visual description", evidenceIds: ["f3"] },
  ] } }), { ...expectations, characters: ["SHELDON_COOPER", "LEONARD_HOFSTADTER"] });
  assert.equal(qa.status, "warn");
  assert.ok(qa.findings.some((finding) => finding.category === "character" && finding.severity === "warn"));
  assert.ok(!qa.findings.some((finding) => finding.category === "character" && finding.severity === "fail"));
});

test("an observed subject that names the expected character is not a mismatch", () => {
  const qa = evaluateObservationReport(report({ ...complete, comparison: { ...complete.comparison, findings: [
    { id: "f12", category: "character", expected: "Sheldon Cooper", observed: "Sheldon Cooper in a purple button-down shirt", classification: "confirmed", rationale: "match", evidenceIds: ["f3"] },
  ] } }), { ...expectations, characters: ["SHELDON_COOPER"] });
  assert.ok(!qa.findings.some((finding) => finding.category === "character" && /Sheldon/.test(finding.message)));
});


test("a confirmed creative deviation is recorded but does not hard-fail an autonomous draft", () => {
  const qa = evaluateObservationReport(report({ ...complete, comparison: { ...complete.comparison, findings: [
    { id: "f13", category: "creative_deviation", expected: "the labelled container", observed: "The man in the tan jacket is holding a blue bowl.", classification: "confirmed", rationale: "creative difference", evidenceIds: ["f3"] },
  ] } }), expectations);
  assert.equal(qa.status, "warn");
  assert.ok(qa.findings.some((finding) => finding.category === "style" && finding.severity === "warn"));
  assert.ok(!qa.findings.some((finding) => finding.severity === "fail"));
});

test("a dialogue-free production needs the audio inspection before claiming silence", () => {
  const silent = {
    characters: [], speakers: [], props: [], style: { medium: ["photorealistic", "live-action"] },
    dialogue: [], segments: [], missing: [], dialogueFree: true,
  };
  const visual = { characters: [{ description: "A brass clockwork robot at a hatch.", identityMatch: "matches", evidenceIds: ["f1"] }],
    props: [{ description: "a copper key", evidenceIds: ["f2"] }], actions: [], composition: [], expressions: [],
    stylisticEffects: [{ description: "photorealistic practical miniature", evidenceIds: ["f3"] }],
    artifacts: [], uncertainties: [], claims: [] };
  const comparison = { findings: [], proposedChanges: [], limitations: [], comparedAt: new Date(0).toISOString(), comparisonPromptVersion: "1" };
  const skipped = evaluateObservationReport(report({
    visual, dialogue: { provider: "none", text: "", utterances: [], limitations: [], evidenceIds: [] },
    dialogueAlignment: undefined, comparison,
    stages: [{ name: "asr", status: "skipped" }, { name: "alignment", status: "skipped" }, { name: "visual", status: "succeeded" }, { name: "comparison", status: "succeeded" }],
  }), silent as any);
  assert.equal(skipped.status, "incomplete");
  assert.ok(skipped.missingChecks.some((check) => /audio-verified|ASR/i.test(check)));
  const inspected = evaluateObservationReport(report({
    visual, dialogue: { provider: "whisper-turbo", text: "", utterances: [], limitations: [], evidenceIds: [] },
    dialogueAlignment: undefined, comparison,
    stages: [{ name: "asr", status: "succeeded" }, { name: "alignment", status: "skipped" }, { name: "visual", status: "succeeded" }, { name: "comparison", status: "succeeded" }],
  }), silent as any);
  assert.equal(inspected.status, "pass");
  assert.ok(!inspected.missingChecks.some((check) => /ASR|alignment/i.test(check)));
});

test("buildRunQaExpectations carries dialogueFree and drops the dialogue-line check", () => {
  const built = buildRunQaExpectations({ segment_windows: JSON.stringify({ windows: [{ start: 0, end: 240, prompt: "A robot turns a key." }] }) },
    { lockedBlocks: { segments: [{ identities: { characters: ["TIK-7"], speakers: [], props: [] } }],
      style: { medium: { STUDIO_STYLE: ["photorealistic live-action"] } }, dialogueFree: true } });
  assert.equal(built.dialogueFree, true);
  assert.ok(!built.missing.some((check) => /dialogue lines|STYLE medium/i.test(check)));
});

test("a dialogue-free production fails on unintended speech instead of rewarding a blank transcript", () => {
  const silent = {
    characters: [], speakers: [], props: [], style: { medium: ["photorealistic"] },
    dialogue: [], segments: [], missing: [], dialogueFree: true,
  };
  const qa = evaluateObservationReport(report({
    visual: { characters: [], props: [], actions: [], composition: [], expressions: [], stylisticEffects: [],
      artifacts: [], uncertainties: [], claims: [] },
    dialogue: { provider: "whisper-turbo", text: "I don't know what to do.", utterances: [], limitations: [], evidenceIds: ["a1"] },
    comparison: { findings: [], proposedChanges: [], limitations: [], comparedAt: new Date(0).toISOString(), comparisonPromptVersion: "1" },
    stages: [{ name: "asr", status: "succeeded" }, { name: "visual", status: "succeeded" }, { name: "comparison", status: "succeeded" }],
  }), silent);
  assert.equal(qa.status, "fail");
  assert.ok(qa.findings.some((finding) => finding.category === "dialogue" && finding.severity === "fail"));
});
