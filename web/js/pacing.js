// Browser mirror of server/pacing.ts: the Director timeline needs the speech budget while the
// user types, and the browser cannot import the TypeScript module. The formulas below are the
// same ones; test/pacing-parity.test.ts compares both implementations over a matrix of prompts,
// languages and window lengths, so the two can never silently drift.
//
// Everything is pure: no DOM, no I/O.

export const FPS = 24;

/** Native H3 segment length: 5 + 17n frames. */
export const legalLength = (frames) => Number.isInteger(frames) && frames >= 5 && frames <= 3592 && (frames - 5) % 17 === 0;
export const snapLength = (frames) => Math.min(3592, Math.max(5, 5 + 17 * Math.max(0, Math.round((frames - 5) / 17))));

export const SPEECH_RATE = {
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

const LOW_TOLERANCE = 0.7;
const HIGH_TOLERANCE = 1.15;
export const SEVERE_LOW = 0.5;
export const MAX_STRETCH = 1.25;

export function detectLanguage(text) {
  const sample = String(text ?? "");
  if (/[\u3040-\u30ff]/.test(sample)) return "ja";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko";
  if (/[\u4e00-\u9fff]/.test(sample)) return "zh";
  if (/[\u0400-\u04ff]/.test(sample)) return "ru";
  if (/[\u0600-\u06ff]/.test(sample)) return "ar";
  if (/[\u0900-\u097f]/.test(sample)) return "hi";
  const words = sample.toLowerCase().match(/[a-zà-ÿ']+/g) ?? [];
  const pick = (list) => list.filter((w) => words.includes(w)).length;
  const found = [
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

const wordCount = (text) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;
const charCount = (text) => text.replace(/[\s\p{P}]/gu, "").length;

/** Spoken content of an H3 prompt: every `<d>[lang] …</d>` line, `dialogue:` lines, quoted lines after a speech verb. */
export function spokenText(prompt) {
  const text = String(prompt ?? "");
  const blocks = [...text.matchAll(/<d>\s*(?:\[[^\]]*\])?\s*([\s\S]*?)\s*<\/d>/gi)].map((m) => m[1]);
  const inline = [...text.matchAll(/^[ \t]*dialogue[ \t]*:[ \t]*(\S.+)$/gim)].map((m) => m[1]);
  const section = [...text.matchAll(/^[ \t]*dialogue[ \t]*:[ \t]*\r?\n?([\s\S]*?)(?=\r?\n[ \t]*(?:integrated_multimodal_description|overall_soundscape|non_diegetic_music|dialogue)[ \t]*:|$)/gim)]
    .flatMap((m) => m[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  const quoted = [...text.matchAll(/(?:says|say|asks|replies|answers|shouts|yells|whispers|murmurs|calls)[^"“”\n]{0,180}?[:,]?\s*["“]([^"”\n]+)["”]/gi)].map((m) => m[1]);
  return [...blocks, ...inline, ...section, ...quoted].join("\n");
}

export function visualText(prompt) {
  return String(prompt ?? "").replace(/<d>[\s\S]*?<\/d>/gi, " ").replace(/^[ \t]*dialogue[ \t]*:.*$/gim, " ");
}

export const SILENCE_MARKERS = [
  /\[no dialogue\]/i, /\[silence\]/i, /\(\s*silent\s*\)/i, /wordless/i, /without (?:any )?(?:spoken )?dialogue/i,
  /no one speaks/i, /nobody speaks/i, /dialogue\s*:\s*(?:none|n\/a)/i, /atmospheric (?:sequence|beat|insert)/i,
];
export const marksSilence = (prompt) => SILENCE_MARKERS.some((re) => re.test(String(prompt ?? "")));

const sceneWeight = (scene) => (scene === "action" ? 0.45 : scene === "atmosphere" ? 0.2 : 1);

/** How much speech a window of this length should carry. */
export function windowBudget(frames, { language, scene } = {}) {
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

/** Judge one window's spoken density against its own duration. */
export function auditWindow(prompt, frames, opts = {}) {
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
  if (!count) return { ...base, level: "sparse", severe: false, message: `${budget.seconds.toFixed(2)} s carries no spoken line. Fine for a visual scene; write "[no dialogue]" so the absence is intentional.` };
  const severe = count < Math.max(1, Math.floor(budget.min * SEVERE_LOW));
  return { ...base, level: severe ? "stretched" : "sparse", severe,
    message: severe
      ? `${budget.seconds.toFixed(2)} s with only ${count} spoken ${budget.unit}(s): the model stretches the silence into pauses, sighs and gibberish. Write about ${budget.comfortable} or mark the segment "[no dialogue]".`
      : `${budget.seconds.toFixed(2)} s is a little under-filled (${count} ${budget.unit}s, comfortable ${budget.comfortable}); add a reaction line or shorten the window.` };
}

/** Frames a piece of content needs, so a short line never fills a long window. */
export function framesForContent(prompt, { language, scene, min = 5, max = 3592, speechOnly = false } = {}) {
  const spoken = spokenText(prompt);
  const lang = language ?? detectLanguage(spoken || prompt);
  const rate = SPEECH_RATE[lang] ?? DEFAULT_RATE;
  const weight = sceneWeight(scene);
  const count = (rate.unit === "char" ? charCount : wordCount)(spoken);
  const speech = count ? (count / Math.max(0.5, rate.mean * weight)) * 1.06 + 0.3 : 0;
  const beats = Math.max(1, (visualText(prompt).match(/[.!?。！？]+/g) ?? []).length + 1);
  const visual = Math.min(9, 2.2 + 0.6 * (beats - 1));
  // speechOnly: the Fit-lengths action sizes a spoken window to its line so the model never has
  // to stretch the silence; a silent window still keeps its visual staging time.
  const seconds = speechOnly && count && !marksSilence(prompt) ? Math.max(min / FPS, speech) : Math.max(2.2, speech, visual);
  return Math.min(max, Math.max(min, snapLength(Math.round(seconds * FPS))));
}

/** Largest legal length at or below `frames` whose spoken density is not severely under-filled.
 *  Keeps the shot's visual time when the line can carry it, trims it just enough otherwise. */
export function fitWithoutStretch(prompt, frames, { language, scene, min = 5, max = 3592 } = {}) {
  let length = snapLength(Math.min(max, Math.max(min, frames)));
  for (let guard = 0; guard < 64 && length > min; guard += 1) {
    if (auditWindow(prompt, length, { language, scene }).level !== "stretched") break;
    length = snapLength(Math.max(min, length - 17));
  }
  return Math.max(min, length);
}

/** Distribute a requested total across prompts by weighing what each prompt actually contains. */
export function allocateWindows(prompts, { totalSeconds, overlapFrames = 0, language } = {}) {
  const wants = prompts.map((p) => framesForContent(p, { language }));
  const contentFrames = wants.reduce((a, b) => a + b, 0);
  const overlap = overlapFrames > 0 && legalLength(overlapFrames) ? overlapFrames : 0;
  const overlaps = overlap * Math.max(0, prompts.length - 1);
  const target = totalSeconds && totalSeconds > 0 ? snapLength(Math.round(totalSeconds * FPS)) + overlaps : contentFrames;
  const rawScale = target / Math.max(1, contentFrames);
  const scale = Math.max(1, Math.min(MAX_STRETCH, rawScale));
  const minWant = Math.max(1, Math.min(...wants));
  const weights = wants.map((w) => Math.max(0.35, w / minWant));
  const lengths = wants.map((w) => snapLength(Math.round(w * scale)));
  const drift = target - (lengths.reduce((a, b) => a + b, 0) - overlaps);
  if (drift && Math.abs(drift) < Math.max(...lengths)) lengths[0] = snapLength(lengths[0] + drift);
  let position = 0;
  const windows = lengths.map((length, i) => {
    const start = i === 0 ? 0 : position - overlap;
    position = start + length;
    return { start, end: position, length, weight: Math.round(weights[i] * 100) / 100 };
  });
  const plannedFrames = windows.at(-1).end;
  const shortfallSeconds = Math.max(0, Math.round((target - plannedFrames) / FPS * 1000) / 1000);
  const overrunSeconds = Math.max(0, Math.round((plannedFrames - target) / FPS * 1000) / 1000);
  const note = shortfallSeconds > 1.5
    ? `${(plannedFrames / FPS).toFixed(2)} s of written content cannot fill the requested ${totalSeconds}s without stretching speech and action. Add scenes or accept the shorter timeline.`
    : overrunSeconds > 1.5
      ? `The content needs ${(plannedFrames / FPS).toFixed(2)} s, longer than the requested ${totalSeconds}s. It is not compressed: cut material or accept the longer timeline.`
      : undefined;
  return { windows, contentFrames, plannedFrames, scale: Math.round(scale * 1000) / 1000, shortfallSeconds, overrunSeconds, note };
}

/** Audit every window of a Director plan. */
export function auditWindows(windows, { language } = {}) {
  const issues = [];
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
export function pacingBrief(frames, { language, scene } = {}) {
  const budget = windowBudget(frames, { language, scene });
  return `PACING for this window: ${budget.seconds.toFixed(2)} s. Spoken content should be about ${budget.comfortable} ${budget.unit}s (no fewer than ${budget.min}, no more than ${budget.max}) at a natural conversational rate. Real-time movement, reactions and camera; no slow motion, no stretched pauses, no filler sounds. If the scene is intentionally wordless, write "[no dialogue]" and describe ambience and action instead.`;
}

/**
 * Display model for the segment editor: the budget plus the live count, formatted for a line of
 * UI text. Pure data so it stays testable; the DOM layer only paints it.
 */
export function pacingStatus(frames, prompt) {
  const audit = auditWindow(prompt, frames);
  const { budget, count, seconds, level, severe } = audit;
  const unit = budget.unit === "char" ? "chars" : "words";
  const one = budget.unit === "char" ? "char" : "word";
  const range = `${budget.min}–${budget.max} ${unit}`;
  const at = seconds.toFixed(2);
  if (level === "silent")
    return { level, severe, count, unit, one, seconds, budget, headline: "No dialogue", detail: "intentionally wordless", tone: "silent" };
  if (level === "stretched")
    return { level, severe, count, unit, one, seconds, budget, headline: `${count} / ${range}`, detail: `too little for ${at} s — the model stretches it`, tone: "bad" };
  if (level === "overfull")
    return { level, severe, count, unit, one, seconds, budget, headline: `${count} / ${range}`, detail: `too much for ${at} s — cut lines or lengthen`, tone: "bad" };
  if (level === "sparse" && !count)
    return { level, severe, count, unit, one, seconds, budget, headline: `≈${budget.comfortable} ${unit} fit here`, detail: `${range} · ${at} s — or mark [no dialogue]`, tone: "warn" };
  if (level === "sparse")
    return { level, severe, count, unit, one, seconds, budget, headline: `${count} / ${range}`, detail: `a little sparse for ${at} s — add a reaction`, tone: "warn" };
  return { level, severe, count, unit, one, seconds, budget, headline: `${count} / ${range}`, detail: `natural pace for ${at} s`, tone: "ok" };
}
