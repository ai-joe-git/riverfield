// Temporal pacing: how much speech and action a generation window must carry, and how long a
// window needs to be for what it contains. One rule set, shared by the planners, the writers,
// the validators and the MCP tools, so no caller has to state it.
//
// The numbers below are speech-rate bands, not a word count from one success: a window is judged
// against the slowest and fastest natural rate of its language, and the tolerance lets a scene be
// a little under or over without being called broken. A window is "stretched" when its spoken
// content would take noticeably less time than the window at the *slowest* natural rate, which is
// exactly the shape that produced gibberish, sighs and slow motion.

export const FPS = 24;
/** Version of the window allocation policy. Bump when a pacing change must re-plan compiled
 *  scenes; the native prompts stay valid and are reused, only the window lengths change. */
export const PACING_VERSION = 2;
/** Native H3 segment length: 5 + 17n frames. */
export const legalLength = (frames: number) => Number.isInteger(frames) && frames >= 5 && frames <= 3592 && (frames - 5) % 17 === 0;
export const snapLength = (frames: number) => Math.min(3592, Math.max(5, 5 + 17 * Math.max(0, Math.round((frames - 5) / 17))));

/**
 * Natural conversational speaking rates. `min` and `max` are the slowest and fastest plausible
 * delivery for a character speaking that language; `mean` is an unhurried conversation.
 * CJK counts characters (no word separators), everything else counts words.
 */
export const SPEECH_RATE: Record<string, { min: number; mean: number; max: number; unit: "word" | "char" }> = {
  en: { min: 2.5, mean: 3.1, max: 3.9, unit: "word" },
  fr: { min: 2.7, mean: 3.3, max: 4.1, unit: "word" },
  es: { min: 2.8, mean: 3.4, max: 4.2, unit: "word" },
  it: { min: 2.7, mean: 3.3, max: 4.0, unit: "word" },
  pt: { min: 2.7, mean: 3.3, max: 4.0, unit: "word" },
  de: { min: 2.1, mean: 2.7, max: 3.4, unit: "word" },
  nl: { min: 2.3, mean: 2.9, max: 3.6, unit: "word" },
  ru: { min: 2.2, mean: 2.8, max: 3.5, unit: "word" },
  ar: { min: 2.4, mean: 3.0, max: 3.8, unit: "word" },
  hi: { min: 2.6, mean: 3.2, max: 4.0, unit: "word" },
  ja: { min: 4.6, mean: 6.0, max: 7.6, unit: "char" },
  zh: { min: 4.2, mean: 5.5, max: 7.0, unit: "char" },
  ko: { min: 4.4, mean: 5.8, max: 7.2, unit: "char" },
};
const DEFAULT_RATE = SPEECH_RATE.en;

/** Below this share of the slowest natural rate a window is stretched; above the max band, overcrowded. */
const LOW_TOLERANCE = 0.7;
const HIGH_TOLERANCE = 1.15;
/** A window under half the low bound is broken, not merely sparse. */
export const SEVERE_LOW = 0.5;
/** How far content may be stretched to reach a requested total before the planner refuses to pad. */
export const MAX_STRETCH = 1.25;

/** Language of a prompt from its script, then from a few high-frequency words. */
export function detectLanguage(text: string): string {
  const sample = String(text ?? "");
  if (/[\u3040-\u30ff]/.test(sample)) return "ja";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko";
  if (/[\u4e00-\u9fff]/.test(sample)) return "zh";
  if (/[\u0400-\u04ff]/.test(sample)) return "ru";
  if (/[\u0600-\u06ff]/.test(sample)) return "ar";
  if (/[\u0900-\u097f]/.test(sample)) return "hi";
  const words: string[] = sample.toLowerCase().match(/[a-zà-ÿ']+/g) ?? [];
  const pick = (list: string[]) => list.filter((w) => words.includes(w)).length;
  const found: Array<[string, number]> = [
    ["fr", pick(["le", "la", "les", "des", "une", "est", "pas", "pour", "avec", "elle", "nous", "vous"])],
    ["es", pick(["el", "la", "los", "las", "una", "es", "por", "para", "con", "pero", "muy", "yo"])],
    ["de", pick(["der", "die", "das", "und", "nicht", "ist", "mit", "ein", "eine", "ich", "sie", "wir"])],
    ["it", pick(["il", "la", "gli", "le", "una", "non", "per", "con", "che", "sono", "mio", "noi"])],
    ["pt", pick(["o", "a", "os", "as", "uma", "não", "para", "com", "mas", "muito", "ele", "nós"])],
    ["en", pick(["the", "and", "is", "not", "with", "this", "that", "you", "she", "he", "we", "for"])],
  ];
  const scores = found.sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0 ? scores[0][0] : "en";
}

const wordCount = (text: string) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;
const charCount = (text: string) => text.replace(/[\s\p{P}]/gu, "").length;

/** Spoken content of an H3 prompt: every `<d>[lang] …</d>` line, `dialogue:` lines, quoted lines after a speech verb. */
export function spokenText(prompt: string): string {
  const text = String(prompt ?? "");
  const blocks = [...text.matchAll(/<d>\s*(?:\[[^\]]*\])?\s*([\s\S]*?)\s*<\/d>/gi)].map((m) => m[1]);
  const inline = [...text.matchAll(/^[ \t]*dialogue[ \t]*:[ \t]*(\S.+)$/gim)].map((m) => m[1]);
  // A bare "Dialogue:" heading owns the lines below it until the next known section.
  const section = [...text.matchAll(/^[ \t]*dialogue[ \t]*:[ \t]*\r?\n?([\s\S]*?)(?=\r?\n[ \t]*(?:integrated_multimodal_description|overall_soundscape|non_diegetic_music|dialogue)[ \t]*:|$)/gim)]
    .flatMap((m) => m[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  const quoted = [...text.matchAll(/(?:says|say|asks|replies|answers|shouts|yells|whispers|murmurs|calls)[^"“”\n]{0,180}?[:,]?\s*["“]([^"”\n]+)["”]/gi)].map((m) => m[1]);
  return [...blocks, ...inline, ...section, ...quoted].join("\n");
}

/** Text that is not speech, used to estimate how much staged action and camera a window carries. */
export function visualText(prompt: string): string {
  return String(prompt ?? "").replace(/<d>[\s\S]*?<\/d>/gi, " ").replace(/^[ \t]*dialogue[ \t]*:.*$/gim, " ");
}

/** Explicit statements that a window is meant to be wordless, which the rules must respect. */
export const SILENCE_MARKERS = [
  /\[no dialogue\]/i, /\[silence\]/i, /\(\s*silent\s*\)/i, /wordless/i, /without (?:any )?(?:spoken )?dialogue/i,
  /no one speaks/i, /nobody speaks/i, /dialogue\s*:\s*(?:none|n\/a)/i, /atmospheric (?:sequence|beat|insert)/i,
];
export const marksSilence = (prompt: string) => SILENCE_MARKERS.some((re) => re.test(String(prompt ?? "")));

/** 0 for atmosphere, 1 for dialogue; action scenes carry less speech but the same real-time motion. */
const sceneWeight = (scene?: string) => (scene === "action" ? 0.45 : scene === "atmosphere" ? 0.2 : 1);

export type WindowBudget = {
  seconds: number;
  language: string;
  unit: "word" | "char";
  min: number;
  comfortable: number;
  max: number;
};

/** How much speech a window of this length should carry. */
export function windowBudget(frames: number, { language, scene }: { language?: string; scene?: string } = {}): WindowBudget {
  const lang = language && SPEECH_RATE[language] ? language : "en";
  const rate = SPEECH_RATE[lang] ?? DEFAULT_RATE;
  const seconds = Math.max(0, frames) / FPS;
  const weight = sceneWeight(scene);
  return {
    seconds: Math.round(seconds * 1000) / 1000,
    language: lang,
    unit: rate.unit,
    min: Math.ceil(seconds * rate.min * LOW_TOLERANCE * weight),
    comfortable: Math.round(seconds * rate.mean * 0.9 * weight),
    max: Math.ceil(seconds * rate.max * HIGH_TOLERANCE * Math.max(weight, 0.6)),
  };
}

export type WindowAudit = {
  index?: number;
  frames: number;
  seconds: number;
  count: number;
  budget: WindowBudget;
  level: "ok" | "sparse" | "stretched" | "overfull" | "silent";
  severe: boolean;
  message?: string;
};

/** Judge one window's spoken density against its own duration. */
export function auditWindow(prompt: string, frames: number, opts: { language?: string; scene?: string; silent?: boolean; index?: number } = {}): WindowAudit {
  const spoken = spokenText(prompt);
  const language = opts.language ?? detectLanguage(spoken || prompt);
  const budget = windowBudget(frames, { language, scene: opts.scene });
  const count = (budget.unit === "char" ? charCount : wordCount)(spoken);
  const base = { index: opts.index, frames, seconds: budget.seconds, count, budget };
  if (opts.silent || marksSilence(prompt)) return { ...base, level: "silent", severe: false };
  if (count > budget.max)
    return { ...base, level: "overfull", severe: count > budget.max * 1.4,
      message: `${budget.seconds.toFixed(2)} s of dialogue holds about ${budget.comfortable} ${budget.unit}s at a natural rate (max ${budget.max}); this window writes ${count}. Cut lines or lengthen the window.` };
  if (count >= budget.min) return { ...base, level: "ok", severe: false };
  // A window with no speech at all is a visual scene, not a broken dialogue: only spoken
  // content that is far too short for its window is the gibberish/slow-motion failure.
  if (!count) return { ...base, level: "sparse", severe: false, message: `${budget.seconds.toFixed(2)} s carries no spoken line. Fine for a visual scene; write "[no dialogue]" so the absence is intentional.` };
  const severe = count < Math.max(1, Math.floor(budget.min * SEVERE_LOW));
  return { ...base, level: severe ? "stretched" : "sparse", severe,
    message: severe
      ? `${budget.seconds.toFixed(2)} s with only ${count} spoken ${budget.unit}(s): the model stretches the silence into pauses, sighs and gibberish. Write about ${budget.comfortable} or mark the segment "[no dialogue]".`
      : `${budget.seconds.toFixed(2)} s is a little under-filled (${count} ${budget.unit}s, comfortable ${budget.comfortable}); add a reaction line or shorten the window.` };
}

/**
 * Frames a piece of content needs, so a short line never fills a long window.
 *
 * Speech time comes from the words at an unhurried rate plus the beat that closes the line.
 * A window with little or no dialogue is sized by its staged action instead: every sentence
 * of visual description costs real seconds, and a purely atmospheric insert still gets a floor.
 */
export function framesForContent(prompt: string, { language, scene, min = 5, max = 3592, speechOnly = false }: { language?: string; scene?: string; min?: number; max?: number; speechOnly?: boolean } = {}) {
  const spoken = spokenText(prompt);
  const lang = language ?? detectLanguage(spoken || prompt);
  const rate = SPEECH_RATE[lang] ?? DEFAULT_RATE;
  const weight = sceneWeight(scene);
  const count = (rate.unit === "char" ? charCount : wordCount)(spoken);
  // Speech time at an unhurried rate, plus a short beat for the reaction that closes the line.
  // This is the duration to *offer* the content (the budget targets the comfortable rate), not
  // the fastest it could be squeezed into.
  const speech = count ? (count / Math.max(0.5, rate.mean * weight)) * 1.06 + 0.3 : 0;
  // Visual staging: 2.2 s to establish the shot, then 0.6 s per further described beat, capped
  // at the longest window the scene planner groups (12 s). The cap must not be lower than a
  // legitimate window: a dense, complete H3 prompt otherwise looks like a shortfall and triggers
  // pointless duration repairs that cannot change the estimate.
  const beats = Math.max(1, (visualText(prompt).match(/[.!?。！？]+/g) ?? []).length + 1);
  const visual = Math.min(12, 2.2 + 0.6 * (beats - 1));
  // speechOnly: the Fit-lengths action sizes a spoken window to its line so the model never has
  // to stretch the silence; a silent window still keeps its visual staging time.
  const seconds = speechOnly && count && !marksSilence(prompt) ? Math.max(min / FPS, speech) : Math.max(2.2, speech, visual);
  return Math.min(max, Math.max(min, snapLength(Math.round(seconds * FPS))));
}

export type Allocation = {
  windows: Array<{ start: number; end: number; length: number; weight: number }>;
  contentFrames: number;
  plannedFrames: number;
  scale: number;
  shortfallSeconds: number;
  overrunSeconds: number;
  note?: string;
};

/** Largest legal length at or below `frames` whose spoken density is not severely under-filled. */
export function fitWithoutStretch(prompt: string, frames: number, { language, scene, min = 5, max = 3592 }: { language?: string; scene?: string; min?: number; max?: number } = {}) {
  let length = snapLength(Math.min(max, Math.max(min, frames)));
  for (let guard = 0; guard < 64 && length > min; guard += 1) {
    if (auditWindow(prompt, length, { language, scene }).level !== "stretched") break;
    length = snapLength(Math.max(min, length - 17));
  }
  return Math.max(min, length);
}

/**
 * Distribute a requested total across prompts by weighing what each prompt actually contains.
 *
 * Content is never compressed to hit a shorter target and never padded more than MAX_STRETCH
 * to hit a longer one: if the story needs more time it runs longer and says so, and if it needs
 * less the caller is told to add scenes instead of being given slow motion.
 */
export function allocateWindows(prompts: string[], { totalSeconds, overlapFrames = 0, language }: { totalSeconds?: number; overlapFrames?: number; language?: string } = {}): Allocation {
  const wants = prompts.map((p) => framesForContent(p, { language }));
  const contentFrames = wants.reduce((a, b) => a + b, 0);
  const overlap = overlapFrames > 0 && legalLength(overlapFrames) ? overlapFrames : 0;
  const overlaps = overlap * Math.max(0, prompts.length - 1);
  const target = totalSeconds && totalSeconds > 0 ? snapLength(Math.round(totalSeconds * FPS)) + overlaps : contentFrames;
  const rawScale = target / Math.max(1, contentFrames);
  const scale = Math.max(1, Math.min(MAX_STRETCH, rawScale));
  const minWant = Math.max(1, Math.min(...wants));
  const weights = wants.map((w) => Math.max(0.35, w / minWant));
  let lengths = wants.map((w) => snapLength(Math.round(w * scale)));
  // Correct the rounding drift on the longest window, which can absorb it without changing the rhythm.
  const drift = target - (lengths.reduce((a, b) => a + b, 0) - overlaps);
  if (drift && Math.abs(drift) < Math.max(...lengths)) lengths[0] = snapLength(lengths[0] + drift);
  let position = 0;
  const windows = lengths.map((length, i) => {
    const start = i === 0 ? 0 : position - overlap;
    position = start + length;
    return { start, end: position, length, weight: Math.round(weights[i] * 100) / 100 };
  });
  const plannedFrames = windows.at(-1)!.end;
  const shortfallSeconds = Math.max(0, Math.round((target - plannedFrames) / FPS * 1000) / 1000);
  const overrunSeconds = Math.max(0, Math.round((plannedFrames - target) / FPS * 1000) / 1000);
  // One legal snap step is 17 frames (0.71 s); report only a gap larger than two steps.
  const note = shortfallSeconds > 1.5
    ? `${(plannedFrames / FPS).toFixed(2)} s of written content cannot fill the requested ${totalSeconds}s without stretching speech and action. Add scenes or accept the shorter timeline.`
    : overrunSeconds > 1.5
      ? `The content needs ${(plannedFrames / FPS).toFixed(2)} s, longer than the requested ${totalSeconds}s. It is not compressed: cut material or accept the longer timeline.`
      : undefined;
  return { windows, contentFrames, plannedFrames, scale: Math.round(scale * 1000) / 1000, shortfallSeconds, overrunSeconds, note };
}

/** The directive handed to every prompt writer: no slow motion, no stretched lines. */
const rateLine = (() => {
  const en = SPEECH_RATE.en, cjk = SPEECH_RATE.ja;
  const band = (s: number) => {
    const b = windowBudget(Math.round(s * FPS), {});
    return `${s} s about ${b.min}–${b.max} ${b.unit}s`;
  };
  return `Write speech at a natural conversational rate: ${en.min}–${en.max} words per second in English (${cjk.min}–${cjk.max} characters per second in Japanese, Chinese or Korean). Match the amount of speech to the window: ${band(7.3)}, ${band(12)}.`;
})();

export const PACING_RULES: readonly string[] = [
  "PACING IS PART OF THE PROMPT, NOT A POST-PROCESS.",
  rateLine,
  "Fill the whole window with human-speed behaviour: the line, the reaction to it, the gesture that answers it, the camera move that follows it. Never stretch a short line across a long window with pauses, sighs, breathing, repeated words or silent stares.",
  "No slow motion, no drifting dreamlike motion, no artificially long pauses, no invented words and no filler or gibberish before or after the actual lines. Playback is real time, 1.0x.",
  'When a window is meant to be wordless, write "[no dialogue]" and describe ambience, action and camera instead. Intentional silence, a held beat and an atmospheric insert are allowed only when the prompt states them.',
];

export const PACING_MARKER_START = "<!-- RIVERFIELD PACING: generated from server/pacing.ts by scripts/apply-pacing-prompts.ts -->";
export const PACING_MARKER_END = "<!-- /RIVERFIELD PACING -->";
/** The exact block injected into every native writer system prompt. */
export function pacingBlock() {
  return [PACING_MARKER_START, ...PACING_RULES.map((rule) => `- ${rule}`), PACING_MARKER_END].join("\n");
}

export type PacingIssue = { index: number; level: WindowAudit["level"]; severe: boolean; message: string; frames: number; seconds: number; count: number; min: number; comfortable: number; max: number };

/** Audit every window of a Director plan. */
export function auditWindows(windows: Array<{ start?: number; end?: number; prompt?: string; silent?: boolean; dialogue?: string[] }>, { language }: { language?: string } = {}) {
  const issues: PacingIssue[] = [];
  windows.forEach((window, index) => {
    const frames = Math.max(0, Number(window.end ?? 0) - Number(window.start ?? 0));
    const prompt = String(window.prompt ?? "") + (Array.isArray(window.dialogue) && window.dialogue.length ? `\nDialogue:\n${window.dialogue.join("\n")}` : "");
    const audit = auditWindow(prompt, frames, { language, silent: window.silent, index });
    if (audit.level === "ok" || audit.level === "silent") return;
    issues.push({ index, level: audit.level, severe: audit.severe, message: audit.message ?? "", frames, seconds: audit.seconds,
      count: audit.count, min: audit.budget.min, comfortable: audit.budget.comfortable, max: audit.budget.max });
  });
  return { level: issues.some((i) => i.severe) ? "fail" : issues.length ? "warn" : "ok", issues };
}

/** The pacing paragraph a writer receives for one window. */
export function pacingBrief(frames: number, { language, scene }: { language?: string; scene?: string } = {}) {
  const budget = windowBudget(frames, { language, scene });
  return `PACING for this window: ${budget.seconds.toFixed(2)} s. Spoken content should be about ${budget.comfortable} ${budget.unit}s (no fewer than ${budget.min}, no more than ${budget.max}) at a natural conversational rate. Real-time movement, reactions and camera; no slow motion, no stretched pauses, no filler sounds. If the scene is intentionally wordless, write "[no dialogue]" and describe ambience and action instead.`;
}
