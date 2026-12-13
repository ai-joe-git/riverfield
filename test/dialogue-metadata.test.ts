import assert from "node:assert/strict";
import { test } from "node:test";
import { dialogueBriefBlock, extractDialogueMetadata } from "../server/dialogue-metadata.ts";

const brief = `Use the two supplied character references in a short, warm scene inside a small neighbourhood café.
<Picture 1> is Akari, the young woman whose face, hair and clothing must stay consistent.
<Picture 2> is Daichi, the young man whose face, hair and clothing must stay consistent.
Akari sits by the window with a cup of tea; Daichi arrives with a folded letter and sits opposite her.
Dialogue: Akari: "You actually came." Daichi: "I said I would."
Keep the dialogue exactly as written.`;

test("authored pictures and dialogue become stable character and speaker metadata", () => {
  const metadata = extractDialogueMetadata({ brief });
  assert.deepEqual(metadata.cues, [
    { order: 1, speaker: "Akari", speakerId: "S1", picture: 1, subject: "<Subject 1>", text: "You actually came." },
    { order: 2, speaker: "Daichi", speakerId: "S2", picture: 2, subject: "<Subject 2>", text: "I said I would." },
  ]);
  const block = dialogueBriefBlock(metadata);
  assert.match(block, /speaker=Akari \| speaker_id=S1 \| reference=<Picture 1>/);
  assert.match(block, /speaker=Daichi \| speaker_id=S2 \| reference=<Picture 2>/);
  assert.match(block, /Do not infer, rename, renumber/);
});

test("existing subject definitions and explicit speaker IDs are preserved", () => {
  const metadata = extractDialogueMetadata({
    brief: `<Subject 1> is Akari in <Picture 1>. <Subject 2> is Daichi in <Picture 2>.
detailed_description: <Subject 1> (S1) says: <d>[English] You actually came.</d> <Subject 2> (S2) replies: <d>[English] I said I would.</d>`,
  });
  assert.deepEqual(metadata.cues.map((cue) => [cue.speaker, cue.speakerId, cue.picture, cue.subject, cue.language]), [
    ["Akari", "S1", 1, "<Subject 1>", "English"],
    ["Daichi", "S2", 2, "<Subject 2>", "English"],
  ]);
});

test("planned director lines keep their authored order and derive stable IDs", () => {
  const metadata = extractDialogueMetadata({
    brief: "Two friends meet at a station.",
    explicitLines: ["Akari: \"Late again.\"", "Daichi: \"The train was slow.\"", "Akari: \"I noticed.\""],
  });
  assert.deepEqual(metadata.cues.map((cue) => [cue.speaker, cue.speakerId, cue.order, cue.text]), [
    ["Akari", "S1", 1, "Late again."],
    ["Daichi", "S2", 2, "The train was slow."],
    ["Akari", "S1", 3, "I noticed."],
  ]);
});

test("a library reference filename supplies an identity only when it follows the sheet convention", () => {
  const metadata = extractDialogueMetadata({
    brief: "Two references meet.",
    media: [{ slot: "image1", name: "Akari_Character_Sheet.png" }, { slot: "image2", name: "IMG_4812.png" }],
  });
  assert.deepEqual(metadata.characters, [{ name: "Akari", picture: 1, imageSlot: "image1", source: "media", subject: "<Subject 1>" }]);
});

test("a Latin-script line without an authored tag stays unresolved instead of assuming English", () => {
  const metadata = extractDialogueMetadata({ brief: "Dialogue: Akari: \"Je ne sais pas.\"" });
  assert.equal(metadata.cues[0].language, undefined);
  assert.match(dialogueBriefBlock(metadata), /language=untagged \(use one consistent Latin-script tag\)/);
});
