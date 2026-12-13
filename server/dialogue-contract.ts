// Strict H3 dialogue contract.
//
// A prompt writer may not silently drop, rewrite, reorder, retag or reassign a required spoken
// line. The same checker runs on the native Halogen path and on the ComfyUI fallback; an invalid
// output is rejected before any video render is submitted.

export type RequiredDialogueLine = {
  /** Speaker name from the brief, when it is explicit (`Akari: "..."`). */
  speaker?: string;
  /** Spoken text exactly as authored, without the language tag. */
  text: string;
  /** Optional explicit `[Language]` tag from the brief. */
  language?: string;
};

export type RenderedDialogueLine = {
  language?: string;
  text: string;
  speakerId?: string;
  index: number;
};

const LANGUAGE_ALIASES: Record<string, string> = {
  en: "en", eng: "en", english: "en",
  ja: "ja", jpn: "ja", japanese: "ja",
  zh: "zh", zho: "zh", chi: "zh", chinese: "zh", cmn: "zh", mandarin: "zh",
  ko: "ko", kor: "ko", korean: "ko",
  ru: "ru", rus: "ru", russian: "ru",
  ar: "ar", ara: "ar", arabic: "ar",
  fr: "fr", fra: "fr", fre: "fr", french: "fr",
  es: "es", spa: "es", spanish: "es",
  de: "de", deu: "de", ger: "de", german: "de",
  it: "it", ita: "it", italian: "it",
  pt: "pt", por: "pt", portuguese: "pt",
  hi: "hi", hin: "hi", hindi: "hi",
  th: "th", tha: "th", thai: "th",
  he: "he", heb: "he", hebrew: "he",
  vi: "vi", vie: "vi", vietnamese: "vi",
  tr: "tr", tur: "tr", turkish: "tr",
  pl: "pl", pol: "pl", polish: "pl",
  nl: "nl", nld: "nl", dutch: "nl",
  uk: "uk", ukr: "uk", ukrainian: "uk",
};

export function normalizeLanguageTag(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  const base = String(tag).trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_ALIASES[base] || base || undefined;
}

/** The language the authored text itself requires when the brief gives no tag. */
export function inferLanguage(text: string): string {
  if (/[\u3040-\u30ff]/u.test(text)) return "ja";
  if (/[\uac00-\ud7af]/u.test(text)) return "ko";
  if (/[\u0400-\u04ff]/u.test(text)) return "ru";
  if (/[\u0600-\u06ff]/u.test(text)) return "ar";
  if (/[\u0590-\u05ff]/u.test(text)) return "he";
  if (/[\u0e00-\u0e7f]/u.test(text)) return "th";
  if (/[\u0900-\u097f]/u.test(text)) return "hi";
  if (/[\u4e00-\u9fff]/u.test(text)) return "zh";
  return "en";
}

function requiredFromLine(raw: string): RequiredDialogueLine | undefined {
  const line = String(raw).trim();
  if (!line) return undefined;
  const tagged = /^(.{1,200}?):\s*(?:\[([^\]]+)\]\s*)?["“']([\s\S]+?)["”']\s*$/.exec(line);
  if (tagged) return { speaker: tagged[1].trim(), text: tagged[3].trim(), ...(tagged[2] ? { language: tagged[2].trim() } : {}) };
  return { text: line };
}

/** Extract the exact lines the brief requires the writer to preserve. */
export function extractRequiredDialogue(brief: string): RequiredDialogueLine[] {
  const text = String(brief ?? "");
  const explicit: RequiredDialogueLine[] = [];
  const block = /<d>\s*(?:\[([^\]]+)\]\s*)?([\s\S]*?)<\/d>/gi;
  for (const match of text.matchAll(block)) {
    const spoken = match[2].trim();
    if (!spoken) continue;
    const before = text.slice(Math.max(0, (match.index ?? 0) - 240), match.index ?? 0);
    const speaker = [...before.matchAll(/([A-Z][A-Za-z0-9 .'’-]{1,40})\s*\((?:S\d+(?:,S\d+)*)\)/g)].at(-1)?.[1]?.trim();
    explicit.push({ ...(speaker ? { speaker } : {}), text: spoken, ...(match[1] ? { language: match[1].trim() } : {}) });
  }
  if (explicit.length) return explicit;

  const marker = /(?:^|\n)\s*(?:Dialogue|DIALOGUE|Spoken lines?|VO|Voice[- ]?over)\s*:\s*/i.exec(text);
  if (!marker) return [];
  const section = text.slice((marker.index ?? 0) + marker[0].length);
  const lines: RequiredDialogueLine[] = [];
  const dialogue = /([A-Z][A-Za-z0-9 .'’-]{1,40}):\s*(?:\[([^\]]+)\]\s*)?["“']([^"”'\n]+)["”']/g;
  for (const match of section.matchAll(dialogue)) {
    const spoken = match[3].trim();
    if (!spoken) continue;
    lines.push({ speaker: match[1].trim(), text: spoken, ...(match[2] ? { language: match[2].trim() } : {}) });
  }
  return lines;
}

export function extractRenderedDialogue(prompt: string): RenderedDialogueLine[] {
  const text = String(prompt ?? "");
  const rendered: RenderedDialogueLine[] = [];
  const assignments = [...text.matchAll(/([A-Z][A-Za-z0-9 .'’-]{1,40})\s*\((S\d+(?:,S\d+)*)\)/g)]
    .map((match) => ({ name: match[1].trim(), id: match[2], at: match.index ?? 0 }));
  const block = /<d>\s*(?:\[([^\]]+)\]\s*)?([\s\S]*?)<\/d>/gi;
  for (const match of text.matchAll(block)) {
    const spoken = match[2].trim();
    if (!spoken) continue;
    const at = match.index ?? 0;
    const before = text.slice(Math.max(0, at - 800), at);
    let speakerId = [...before.matchAll(/\((S\d+(?:,S\d+)*)\)/g)].at(-1)?.[1];
    if (!speakerId) {
      const named = assignments.filter((row) => row.at < at && before.slice(-320).includes(row.name)).sort((a, b) => b.at - a.at)[0];
      speakerId = named?.id;
    }
    rendered.push({ ...(match[1] ? { language: match[1].trim() } : {}), text: spoken, ...(speakerId ? { speakerId } : {}), index: rendered.length + 1 });
  }
  return rendered;
}

export function validateDialogueContract(prompt: string, required: RequiredDialogueLine[]): { ok: boolean; problems: string[] } {
  if (!required.length) return { ok: true, problems: [] };
  const rendered = extractRenderedDialogue(prompt);
  const problems: string[] = [];
  if (rendered.length !== required.length)
    problems.push(`expected ${required.length} spoken line(s), found ${rendered.length}`);
  const speakerMap = new Map<string, string>();
  const tokenOwners = new Map<string, string>();
  for (let index = 0; index < Math.max(required.length, rendered.length); index++) {
    const want = required[index];
    const got = rendered[index];
    if (!want) { problems.push(`extra spoken line ${index + 1}: ${got.text.slice(0, 80)}`); continue; }
    if (!got) { problems.push(`missing spoken line ${index + 1} (${want.speaker ? `${want.speaker}: ` : ""}${want.text.slice(0, 80)})`); continue; }
    if (got.text !== want.text)
      problems.push(`spoken line ${index + 1} changed: expected ${JSON.stringify(want.text)}, got ${JSON.stringify(got.text)}`);
    const expectedLanguage = normalizeLanguageTag(want.language) || inferLanguage(want.text);
    const actualLanguage = normalizeLanguageTag(got.language);
    if (!actualLanguage) problems.push(`spoken line ${index + 1} has no [Language] tag`);
    else if (actualLanguage !== expectedLanguage)
      problems.push(`spoken line ${index + 1} language is [${got.language}], expected [${expectedLanguage}]`);
    if (!got.speakerId) problems.push(`spoken line ${index + 1} has no speaker ID`);
    else if (want.speaker) {
      const previous = speakerMap.get(want.speaker);
      if (previous && previous !== got.speakerId)
        problems.push(`speaker ${want.speaker} is ${previous} on one line and ${got.speakerId} on line ${index + 1}`);
      else if (!previous) speakerMap.set(want.speaker, got.speakerId);
    }
    if (got.speakerId) {
      const owner = tokenOwners.get(got.speakerId);
      if (owner && want.speaker && owner !== want.speaker)
        problems.push(`speaker ID ${got.speakerId} is used for both ${owner} and ${want.speaker}`);
      else if (want.speaker && !owner) tokenOwners.set(got.speakerId, want.speaker);
    }
  }
  return { ok: problems.length === 0, problems };
}
