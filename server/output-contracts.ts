// Deterministic output-contract checks for migrated writer families.
// These are not style preferences: a missing H3 section or an LTX prompt of the wrong shape is
// rejected before the prompt can reach a render.

const H3_BASE = ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"];
const REF2VA = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];

export function h3PromptProblems(mode: string, text: string): string[] {
  const names = mode === "ref2va" ? REF2VA : H3_BASE;
  const positions = names.map((name) => ({ name, at: text.search(new RegExp(`(^|\\n)\\s*${name}\\s*:`, "i")) }));
  const problems: string[] = [];
  for (const [index, row] of positions.entries()) {
    if (row.at < 0) { problems.push(`missing ${row.name}`); continue; }
    const colon = text.indexOf(":", row.at);
    const next = positions.slice(index + 1).map((item) => item.at).filter((at) => at > row.at).sort((a, b) => a - b)[0] ?? text.length;
    const body = text.slice(colon >= 0 ? colon + 1 : row.at, next).trim();
    if (!body) problems.push(`empty ${row.name}`);
    if (index > 0 && positions[index - 1].at >= 0 && row.at < positions[index - 1].at) problems.push(`${row.name} is out of order`);
  }
  if (/^```/.test(text.trim())) problems.push("the prompt is wrapped in a code fence");
  if (/(^|\n)\s*#{1,6}\s+/.test(text)) problems.push("the prompt contains a Markdown heading");
  if (/^(sure|here|as an ai|i can)/i.test(text.trim())) problems.push("the prompt starts with a preamble");
  return problems;
}

/** Sentence count for the LTX contract. Decimals, initials and common abbreviations are not
 *  sentence ends; a terminator followed by a closing quote still counts. */
export function ltxSentenceCount(text: string): number {
  const normalized = text
    .replace(/\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\./gi, (match) => match.slice(0, -1))
    .replace(/\b([A-Z])\.(?=\s*[A-Z]\.)/g, "$1");
  const matches = normalized.match(/[.!?]+["'”’)\]}]*\s+/g) ?? [];
  const tail = /[.!?]+["'”’)\]}]*\s*$/.test(normalized) ? 1 : 0;
  return matches.length + tail;
}

export function ltxPromptProblems(text: string): string[] {
  const trimmed = text.trim();
  const problems: string[] = [];
  if (!trimmed) return ["empty prompt"];
  if (trimmed.split(/\n+/).length !== 1) problems.push("LTX expects one flowing paragraph");
  const sentences = ltxSentenceCount(trimmed);
  if (sentences < 4 || sentences > 8) problems.push(`LTX expects 4-8 sentences, found ${sentences}`);
  if (/```/.test(trimmed)) problems.push("the prompt is wrapped in a code fence");
  if (/(^|\n)\s*#{1,6}\s+/.test(trimmed)) problems.push("the prompt contains a Markdown heading");
  if (/^(sure|here|as an ai|i can)/i.test(trimmed)) problems.push("the prompt starts with a preamble");
  return problems;
}

export function writerOutputProblems(enhancerId: string, mode: string, text: string): string[] {
  if (enhancerId === "prompt-enhancer") return h3PromptProblems(mode, text);
  if (enhancerId === "ltx-prompt-generator") return ltxPromptProblems(text);
  return [];
}


/** One bounded format-only repair for LTX. Returns the extra user instruction, or null when the
 *  failure is not a sentence-count violation that a retry can fix. */
export function ltxCorrection(problems: string[]): string | null {
  if (problems.length !== 1) return null;
  const match = /^LTX expects 4-8 sentences, found (\d+)$/.exec(problems[0]);
  if (!match) return null;
  const found = Number(match[1]);
  return `FORMAT CORRECTION: your previous answer used ${found} sentences, but the system contract allows 4 to 8. Merge or trim whole sentences so the corrected paragraph has between 4 and 8 sentences. Keep the same shot, the same visual details, the same dialogue and the same camera logic. Return only the corrected paragraph.`;
}
