// Post-hoc contract audit of the recorded Prompt Enhancer A/B outputs.
// It runs the same strict dialogue checker now used before any H3 render.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../server/registry.ts";
import { extractRequiredDialogue, validateDialogueContract } from "../server/dialogue-contract.ts";

const root = repoRoot();
const directory = join(root, "docs", "validation", "halogen-prompt-enhancer");

const fixtures = {
  t2va: `A short cinematic scene in a small bakery before sunrise.
The baker, a calm middle-aged woman with flour on her apron, opens the shutters and places a fresh loaf on the wooden counter.
A tired cyclist waits outside in the blue dawn, then steps in when she gestures.
Dialogue: Maya: "First one of the morning is yours."
Keep the dialogue exactly as written. Make the room sound intimate and real.`,
  ref2va: `Use the two supplied character references in a short, warm scene inside a small neighbourhood café.
<Picture 1> is Akari, the young woman whose face, hair and clothing must stay consistent.
<Picture 2> is Daichi, the young man whose face, hair and clothing must stay consistent.
Akari sits by the window with a cup of tea; Daichi arrives with a folded letter and sits opposite her.
Dialogue: Akari: "You actually came." Daichi: "I said I would."
Keep the dialogue exactly as written. Use both references in the order supplied.`,
};

const sections = {
  t2va: ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"],
  ref2va: ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"],
};

function audit(fixture: keyof typeof fixtures, file: string) {
  const text = readFileSync(join(directory, file), "utf8");
  const required = extractRequiredDialogue(fixtures[fixture]);
  const dialogue = validateDialogueContract(text, required);
  const positions = sections[fixture].map((name) => ({ name, at: text.search(new RegExp(`(^|\\n)\\s*${name}\\s*:`, "i")) }));
  const sectionProblems = positions.flatMap(({ name, at }, index) => {
    const problems: string[] = [];
    if (at < 0) problems.push(`missing section ${name}`);
    else if (!text.slice(at).replace(new RegExp(`^\\s*${name}\\s*:`, "i"), "").trim()) problems.push(`empty section ${name}`);
    if (index > 0 && at >= 0 && positions[index - 1].at >= 0 && at < positions[index - 1].at) problems.push(`${name} is out of order`);
    return problems;
  });
  const preamble = /^(sure|here|as an ai|i can)/i.test(text.trim());
  const fenced = /```/.test(text);
  return { fixture, file, requiredLines: required, dialogue, sections: positions.map(({ name, at }) => ({ name, present: at >= 0 })),
    sectionProblems, preamble, fenced, length: text.length,
    accepted: dialogue.ok && sectionProblems.length === 0 && !preamble && !fenced };
}

const files: Array<[keyof typeof fixtures, string]> = [
  ["t2va", "A-t2va-cold.txt"], ["t2va", "A-t2va-warm.txt"],
  ["ref2va", "A-ref2va-cold.txt"], ["ref2va", "A-ref2va-warm.txt"],
  ["t2va", "B-t2va-cold.txt"], ["t2va", "B-t2va-warm.txt"], ["t2va", "B-t2va-warm-different-prompt.txt"],
  ["ref2va", "B-ref2va-warm.txt"], ["ref2va", "B-ref2va-warm-different-prompt.txt"],
];
const results = files.map(([fixture, file]) => audit(fixture, file));
const report = { schema: 1, createdAt: new Date().toISOString(), results };
writeFileSync(join(directory, "dialogue-and-section-audit.json"), JSON.stringify(report, null, 2));
for (const row of results)
  console.log(`${row.accepted ? "ACCEPT" : "REJECT"} ${row.file} dialogue=${row.dialogue.ok ? "ok" : row.dialogue.problems.join(" | ")} sections=${row.sectionProblems.length ? row.sectionProblems.join(" | ") : "ok"}`);
