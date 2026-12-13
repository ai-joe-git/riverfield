import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { extractRequiredDialogue, validateDialogueContract } from "../server/dialogue-contract.ts";
import { validateWorkspaceWriter, writeWorkspacePrompt } from "../server/workspace-writer.ts";

const app = loadRegistry(repoRoot()).apps.find((row) => row.id === "prompt-enhancer")!;
const writer = validateWorkspaceWriter({
  baseUrl: "http://127.0.0.1:8731/v1", model: "qwen4-35b-a3b-abliterated", vision: true, backend: "halogen",
  sampling: ["temperature", "top_p", "top_k", "min_p", "seed", "presence_penalty", "repetition_penalty"],
  reasoningNone: true, enableThinking: true, noStore: false, tokenCap: 1_048_576,
});

const brief = `Use the two supplied character references in a short scene.
Dialogue: Akari: "You actually came." Daichi: "I said I would."`;
const valid = `subject_definitions: Akari is <Subject 1>. Daichi is <Subject 2>.
detailed_description: <Subject 1> (S1), the young woman, says: <d>[English] You actually came.</d> <Subject 2> (S2), the young man, replies: <d>[English] I said I would.</d>`;
const badLanguageAndMissing = `subject_definitions: Akari is <Subject 1>.
detailed_description: <Subject 1> (S1) says: <d>[Japanese] You actually came.</d>`;

test("the required dialogue is extracted with speaker and language", () => {
  assert.deepEqual(extractRequiredDialogue(brief), [
    { speaker: "Akari", text: "You actually came." },
    { speaker: "Daichi", text: "I said I would." },
  ]);
});

test("a complete, correctly tagged, independently assigned dialogue passes", () => {
  assert.deepEqual(validateDialogueContract(valid, extractRequiredDialogue(brief)), { ok: true, problems: [] });
});

test("a missing line and a script-incompatible language tag are contract violations", () => {
  const result = validateDialogueContract(badLanguageAndMissing, extractRequiredDialogue(brief));
  assert.equal(result.ok, false);
  assert.match(result.problems.join(" "), /expected 2 spoken line\(s\), found 1/);
  assert.match(result.problems.join(" "), /tagged \[Japanese\] but its text is not written in that script/);
  assert.match(result.problems.join(" "), /missing spoken line 2/);
});

test("Latin-script dialogue is not assumed to be English", () => {
  const french = `Use the references.\nDialogue: Akari: "Je ne sais pas." Daichi: "Moi non plus."`;
  const frenchRendered = `subject_definitions: Akari is <Subject 1>. Daichi is <Subject 2>.
detailed_description: <Subject 1> (S1) says: <d>[French] Je ne sais pas.</d> <Subject 2> (S2) replies: <d>[French] Moi non plus.</d>`;
  assert.deepEqual(validateDialogueContract(frenchRendered, extractRequiredDialogue(french)), { ok: true, problems: [] });
  const mixed = frenchRendered.replace("[French] Moi non plus.", "[English] Moi non plus.");
  assert.match(validateDialogueContract(mixed, extractRequiredDialogue(french)).problems.join(" "),
    /language is \[English\], but the brief's other untagged lines use \[fr\]/);
});

test("ambiguous name-only attribution is rejected instead of guessed", () => {
  const filler = "The room is quiet and the window light is soft. ".repeat(40);
  const ambiguous = `subject_definitions: Akari is <Subject 1>. Daichi is <Subject 2>.
detailed_description: ${filler}Akari and Daichi both turn toward the camera. They speak together: <d>[English] You actually came.</d>`;
  const result = validateDialogueContract(ambiguous, extractRequiredDialogue(brief));
  assert.match(result.problems.join(" "), /spoken line 1 has no speaker ID/);
});

test("reordered lines, rewritten text and shared speaker IDs are rejected", () => {
  const reordered = `subject_definitions: Akari is <Subject 1>. Daichi is <Subject 2>.
detailed_description: <Subject 1> (S1) says: <d>[English] I said I would.</d> <Subject 2> (S2) replies: <d>[English] You actually came.</d>`;
  assert.match(validateDialogueContract(reordered, extractRequiredDialogue(brief)).problems.join(" "), /spoken line 1 changed/);
  const shared = valid.replace("<Subject 2> (S2)", "<Subject 2> (S1)");
  assert.match(validateDialogueContract(shared, extractRequiredDialogue(brief)).problems.join(" "), /speaker ID S1 is used for both Akari and Daichi/);
  const missingTag = valid.replace("[English] You actually came.", "You actually came.");
  assert.match(validateDialogueContract(missingTag, extractRequiredDialogue(brief)).problems.join(" "), /no \[Language\] tag/);
});

test("the production writer rejects the invalid Ref2VA dialogue before downstream use", async () => {
  await assert.rejects(writeWorkspacePrompt(writer, app, { mode: "ref2va", prompt: brief, media: {},
    audit: { segment: 1, brief, references: [], save: () => undefined } }, async () =>
    Response.json({ choices: [{ finish_reason: "stop", message: { content: badLanguageAndMissing } }] })), /spoken-dialogue contract/);
});

test("the authored metadata requires the exact speaker ID and the matching character subject", async () => {
  const { extractDialogueMetadata, contractLines } = await import("../server/dialogue-metadata.ts");
  const pictured = `${brief}\n<Picture 1> is Akari, the young woman.\n<Picture 2> is Daichi, the young man.`;
  const cues = contractLines(extractDialogueMetadata({ brief: pictured }));
  assert.deepEqual(cues.map((cue) => [cue.speaker, cue.speakerId, cue.picture]), [["Akari", "S1", 1], ["Daichi", "S2", 2]]);
  const rendered = `subject_definitions: <Subject 1> is Akari in <Picture 1>. <Subject 2> is Daichi in <Picture 2>.
detailed_description: <Subject 1> (S1) says: <d>[English] You actually came.</d> <Subject 2> (S2) replies: <d>[English] I said I would.</d>`;
  assert.deepEqual(validateDialogueContract(rendered, cues), { ok: true, problems: [] });
  const wrongSubject = rendered.replace("<Subject 2> (S2) replies", "<Subject 1> (S2) replies");
  assert.match(validateDialogueContract(wrongSubject, cues).problems.join(" "), /attributed to <Subject 1>, expected <Subject 2> for Daichi/);
  const wrongId = rendered.replace("<Subject 1> (S1) says", "<Subject 1> (S2) says");
  assert.match(validateDialogueContract(wrongId, cues).problems.join(" "), /uses speaker ID S2, expected S1 for Akari/);
  const unlabelled = rendered.replace("<Subject 1> (S1) says: ", "");
  assert.match(validateDialogueContract(unlabelled, cues).problems.join(" "), /not attributed to <Subject 1>/);
});
