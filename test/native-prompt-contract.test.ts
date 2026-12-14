import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyzeNativePrompt, normalizeNativePrompt, referenceIdentityProblem, type NativeManifestReference } from "../server/native-prompt-contract.ts";

const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/south-park-native-prompts.json", import.meta.url), "utf8"));
const RUN_ID = "studio-south-park-suite-404-mxmxdars";
const liveRun = (data: any) => data.productionRuns[RUN_ID];
const scene = (data: any, index: number) => liveRun(data).studio.scenes[index];
const manifestFor = (data: any, index: number): NativeManifestReference[] =>
  (liveRun(data).scenePlan[index].renderConfig.reference_manifest ?? []).map((row: any) => row);
const windowFor = (data: any, index: number) => JSON.parse(liveRun(data).scenePlan[index].renderConfig.segment_windows).windows[0];

test("a native character + environment + one Picture per subject passes", () => {
  const data = fixture();
  const analysis = analyzeNativePrompt(scene(data, 0).prompts[0], manifestFor(data, 0), { window: windowFor(data, 0) });
  assert.equal(analysis.ok, true, analysis.issues.map((issue) => issue.message).join("; "));
  assert.equal(analysis.subjectDefinitions.length, 3);
  assert.deepEqual(analysis.subjectDefinitions.map((row) => row.pictures), [[1], [2], [3]]);
  assert.equal(analysis.subjectDefinitions[2].text.includes("environment"), true, "an environment is a Subject, not a speaking character");
});

test("an environment reference defined only as a standalone Picture is not a valid native identity association", () => {
  const data = fixture();
  const analysis = analyzeNativePrompt(scene(data, 5).prompts[0], manifestFor(data, 5), { window: windowFor(data, 5) });
  assert.equal(analysis.ok, false);
  assert.ok(analysis.issues.some((issue) => issue.code === "PICTURE_DEFINITION_NOT_SUBJECT" && issue.picture === 3));
});

test("a standalone Picture frame anchor is valid when the native mode explicitly uses frame anchors", () => {
  const prompt = [
    "subject_definitions:",
    "<Subject 1> is the boy in <Picture 1>, with a green hat.",
    "<Picture 2> is the first frame of [Shot 1], showing the boy already in the hallway.",
    "summary: <Subject 1> enters the hallway.",
    "retention_analysis: <Subject 1>: fully_preserved.",
    "detailed_description: [Shot 1] The shot begins from <Picture 2>; <Subject 1> walks forward.",
    "overall_soundscape: Room tone.",
    "non_diegetic_music: N/A",
  ].join("\n");
  const manifest = [
    { picture: 1, assetId: "char", label: "Boy", kind: "character" },
    { picture: 2, assetId: "frame", label: "Opening frame", kind: "explicit" },
  ];
  const analysis = analyzeNativePrompt(prompt, manifest, { allowStandalonePictures: true,
    window: { images: [0, 1], prompt }, fileSlots: ["image1", "image2"] });
  assert.equal(analysis.ok, true, analysis.issues.map((issue) => issue.message).join("; "));
});

test("an omitted environment association is a genuine semantic defect", () => {
  const data = fixture();
  const analysis = analyzeNativePrompt(scene(data, 1).prompts[0], manifestFor(data, 1), { window: windowFor(data, 1) });
  assert.equal(analysis.ok, false);
  assert.ok(analysis.issues.some((issue) => issue.code === "PICTURE_NOT_ASSOCIATED" && issue.picture === 3));
});

test("an environment that describes the wrong physical place is an identity mismatch", () => {
  const data = fixture();
  for (const index of [2, 3, 4, 7]) {
    const analysis = analyzeNativePrompt(scene(data, index).prompts[0], manifestFor(data, index), { window: windowFor(data, index) });
    assert.equal(analysis.ok, false, `clip ${index + 1} must fail`);
    assert.ok(analysis.issues.some((issue) => issue.code === "REFERENCE_IDENTITY_MISMATCH" && issue.picture === 3),
      `clip ${index + 1}: ${analysis.issues.map((issue) => issue.message).join("; ")}`);
  }
});

test("unambiguous malformed delimiters are normalized idempotently without changing creative text", () => {
  const data = fixture();
  const raw = scene(data, 0).prompts[0].replace(/<Picture 2>/g, "<Picture 2)").replace(/<Subject 3>/g, "<Subject 3]");
  const normalized = normalizeNativePrompt(raw);
  assert.equal(normalized.changed, true);
  assert.match(normalized.prompt, /<Picture 2>/);
  assert.match(normalized.prompt, /<Subject 3>/);
  assert.doesNotMatch(normalized.prompt, /<Picture 2\)/);
  assert.equal(normalizeNativePrompt(normalized.prompt).changed, false, "normalization is idempotent");
  const effective = normalizeNativePrompt(normalized.prompt).prompt;
  assert.equal(effective.replace(/<Picture 2>/g, "<Picture 2)").replace(/<Subject 3>/g, "<Subject 3]"), raw,
    "only the delimiters changed");
  const analysis = analyzeNativePrompt(raw, manifestFor(data, 0), { window: windowFor(data, 0) });
  assert.equal(analysis.ok, true, analysis.issues.map((issue) => issue.message).join("; "));
  assert.equal(analysis.normalization.changed, true);
  assert.notEqual(analysis.rawPromptHash, analysis.effectivePromptHash);
});

test("unknown or out-of-range Picture slots are rejected", () => {
  const data = fixture();
  const raw = scene(data, 0).prompts[0].replace("<Picture 3>", "<Picture 9>");
  const analysis = analyzeNativePrompt(raw, manifestFor(data, 0));
  assert.ok(analysis.issues.some((issue) => issue.code === "PICTURE_OUT_OF_RANGE" && issue.picture === 9));
});

test("a missing window image and a changed manifest fail the execution contract", () => {
  const data = fixture();
  const manifest = manifestFor(data, 0);
  const window = { ...windowFor(data, 0), images: [0, 1] };
  const analysis = analyzeNativePrompt(scene(data, 0).prompts[0], manifest, { window, fileSlots: ["image1", "image2", "image3"] });
  assert.ok(analysis.issues.some((issue) => issue.code === "REFERENCE_WINDOW_MISSING_SLOT" && issue.picture === 3));
  const changed = manifest.map((row) => row.picture === 1 ? { ...row, hash: "changed" } : row);
  const manifestAnalysis = analyzeNativePrompt(scene(data, 0).prompts[0], manifest, { expectedManifest: changed });
  assert.ok(manifestAnalysis.issues.some((issue) => issue.code === "REFERENCE_MANIFEST_CHANGED"));
});

test("multiple subjects claiming one Picture are rejected", () => {
  const data = fixture();
  const raw = scene(data, 0).prompts[0].replace(
    "<Subject 2> is the adult man Mr. Mackey in <Picture 2>",
    "<Subject 2> is the adult man Mr. Mackey in <Picture 2>, also shown in <Picture 1>");
  const analysis = analyzeNativePrompt(raw, manifestFor(data, 0));
  assert.ok(analysis.issues.some((issue) => issue.code === "PICTURE_MULTIPLE_SUBJECTS" && issue.picture === 1));
});

test("the actual eight-clip South Park production fixture preserves one pass and seven contract failures", () => {
  const data = fixture();
  const results = data.productionRuns[RUN_ID].studio.scenes.map((row: any, index: number) =>
    analyzeNativePrompt(row.prompts[0], manifestFor(data, index), { window: windowFor(data, index) }));
  assert.deepEqual(results.map((row: any) => row.ok), [true, false, false, false, false, false, false, false]);
});

test("the reference QA's observed appearance must establish the declared environment", () => {
  assert.match(String(referenceIdentityProblem("playground", "a salmon-pink wall, two doors, a bench, a blue kiosk, a sidewalk and street lamps")),
    /does not establish the declared "playground"/);
  assert.equal(referenceIdentityProblem("hallway", "a one-point-perspective interior corridor with lavender walls"), undefined);
  assert.equal(referenceIdentityProblem("playground", undefined), undefined);
});
