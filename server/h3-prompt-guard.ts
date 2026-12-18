// Hard invariants for every MiniMax H3 prompt that reaches the backend, whichever path wrote it
// (studio compiler, MCP run_app, a manual caller). They come from the H3 prompt guides and from
// the community reports collected on the HF discussion #76 and the HelloGen/Seedance write-ups:
//
//  1. H3 always generates audio. A prompt with no `overall_soundscape` turns every non-speaking
//     moment into mumbling, so the field must exist and describe a continuous ambience.
//  2. A spoken line must end with `.`, `?` or `!` *inside* `<d>`, otherwise H3 mumbles past it.
//  3. A wordless window must say `[no dialogue]` and use the adverb "silently", otherwise the
//     model fills the silence with invented speech.
//  4. A voice-timbre reference longer than ~4 s makes H3 mumble at the start of the clip. The
//     server rejects such a reference (see `guardH3Inputs`) instead of letting it through.

const VOICE_WORDS = /\b(?:voice|voices|says|speaks|speaking|dialogue|whispers|shouts)\b/i;
const DEFAULT_AMBIENCE = "A steady, quiet room tone continues throughout the shot.";

export type PromptGuardResult = { prompt: string; changed: string[] };

/** Ensure every `<d>` line ends with terminal punctuation before its closing tag. */
function dialoguePeriods(prompt: string, changed: string[]) {
  return prompt.replace(/<d>([\s\S]*?)<\/d>/g, (whole, inner: string) => {
    const text = String(inner).replace(/[ \t]+$/, "");
    if (!text) return whole;
    if (/[.!?]$/.test(text)) return `<d>${text}</d>`;
    changed.push("dialogue period");
    return `<d>${text}.</d>`;
  });
}

/** Drop voice clauses from a soundscape, then guarantee a non-empty continuous ambience. */
function soundscape(prompt: string, changed: string[]) {
  // SuperPrompt V7 stitches prepend/clip/append with ", " on one line, so a section can begin
  // after a comma as well as at the start of a line. Never append a duplicate soundscape.
  const section = /(^|[,\n][ \t]*)overall_soundscape:[ \t]*([^\n]*)/im.exec(prompt);
  const cleaned = (value: string) => value
    .split(/(?<=[.,])\s+|\s+and\s+/)
    .filter((clause) => !VOICE_WORDS.test(clause))
    .map((clause) => clause.replace(/[,\s]+$/, "").trim())
    .filter(Boolean)
    .join(", ");
  if (!section) {
    changed.push("soundscape added");
    return `${prompt.trimEnd()}\noverall_soundscape: ${DEFAULT_AMBIENCE}`;
  }
  const separator = section[1];
  const body = section[2].trim();
  // An explicit N/A is the user asking for complete silence; never override it.
  if (/^N\/A\.?$/i.test(body)) return prompt;
  // Only rewrite clauses when a voice word actually needs removing; otherwise keep the
  // writer's exact ambience wording and punctuation.
  const value = VOICE_WORDS.test(body) ? (cleaned(body) || DEFAULT_AMBIENCE) : body;
  const withBed = /continues (?:steadily )?(?:through|throughout)/i.test(value)
    ? value : `${/[.!?]$/.test(value) ? value : `${value}.`} The ambience continues steadily through the whole shot.`;
  if (withBed === body) return prompt;
  changed.push(body ? "soundscape cleaned" : "soundscape filled");
  return prompt.replace(section[0], `${separator}overall_soundscape: ${withBed}`);
}

/** A window with no `<d>` is wordless: name it and put "silently" in the action. */
function wordless(prompt: string, changed: string[]) {
  if (/<d>[\s\S]*?<\/d>/.test(prompt)) return prompt;
  const additions: string[] = [];
  if (!/\[no dialogue\]/i.test(prompt))
    additions.push("[no dialogue] No character speaks, sings or vocalises in this shot.");
  if (!/\bsilently\b/i.test(prompt))
    additions.push("Everyone in frame moves and reacts silently.");
  if (!additions.length) return prompt;
  changed.push("wordless window");
  const at = /(^|[,\n][ \t]*)overall_soundscape:/im.exec(prompt);
  if (at) {
    const head = prompt.slice(0, at.index).trimEnd();
    const separator = at[1];
    const tail = prompt.slice(at.index + separator.length);
    if (!separator) return `${additions.join(" ")} ${tail}`;
    return `${head} ${additions.join(" ")}${separator}${tail}`;
  }
  return `${prompt.trimEnd()} ${additions.join(" ")}`;
}

/** Apply the four prompt-side invariants to one H3 window. */
export function enforceH3Prompt(prompt: string): PromptGuardResult {
  const changed: string[] = [];
  let next = String(prompt ?? "");
  if (!next.trim()) return { prompt: next, changed };
  next = dialoguePeriods(next, changed);
  next = soundscape(next, changed);
  next = wordless(next, changed);
  return { prompt: next, changed };
}

/** The maximum duration of a voice-timbre reference before H3 starts mumbling. */
export const MAX_VOICE_REFERENCE_SECONDS = 4;

/** True when this app is an H3 video app that accepts prompts/segment windows. */
export function isH3App(id: string, inputs: Array<{ id?: string }> = []) {
  // h3-image, h3-image-edit and their variants are still-image apps. The video audio invariants
  // would append "[no dialogue] ... everyone moves and reacts silently" and an overall_soundscape
  // to a picture prompt: the model then paints a person reacting, or a flat speaker box in the sky.
  if (/-image(?:-|$)/i.test(id)) return false;
  return id.startsWith("h3-") || inputs.some((input) => input.id === "segment_windows" || input.id === "flex_mode");
}

const PROMPT_KEYS = ["global_prompt", "prompt", "segment_prompts", "segment_windows"] as const;

/** Apply the invariants to every prompt-bearing value of a render request, in place. */
export function guardH3Values(values: Record<string, unknown>): string[] {
  const changed: string[] = [];
  const apply = (text: string, label: string) => {
    const result = enforceH3Prompt(text);
    for (const item of result.changed) changed.push(`${label}: ${item}`);
    return result.prompt;
  };
  const windows = (spec: { windows?: Array<{ prompt?: string }> }) => {
    if (!Array.isArray(spec.windows)) return false;
    for (const [index, window] of spec.windows.entries()) {
      if (typeof window?.prompt === "string") window.prompt = apply(window.prompt, `window ${index + 1}`);
    }
    return true;
  };
  for (const key of PROMPT_KEYS) {
    const value = values[key];
    if (key === "segment_windows") {
      if (typeof value === "string" && value.trim()) {
        try {
          const spec = JSON.parse(value) as { windows?: Array<{ prompt?: string }> };
          if (windows(spec)) values[key] = JSON.stringify(spec);
        } catch { /* the input validator will explain a malformed timeline */ }
      } else if (value && typeof value === "object") {
        windows(value as { windows?: Array<{ prompt?: string }> });
      }
      continue;
    }
    if (typeof value !== "string" || !value.trim()) continue;
    values[key] = key === "segment_prompts"
      ? value.split(/\r?\n/).map((line) => line.trim() ? apply(line, key) : line).join("\n")
      : apply(value, key);
  }
  return changed;
}
