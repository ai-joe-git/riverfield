// Strict H3 dialogue contract.
//
// A prompt writer may not silently drop, rewrite, reorder, retag or reassign a required spoken
// line. The same checker runs on the native Halogen path and on the ComfyUI fallback; an invalid
// output is rejected before any video render is submitted.

export type RequiredDialogueLine = {
  /** Speaker name from the brief, when it is explicit (`Akari: "..."`). */
  speaker?: string;
  /** Stable speaker ID resolved by Riverfield (`S1`, `S2`, ...). */
  speakerId?: string;
  /** Reference picture the character comes from, when authored. */
  picture?: number;
  /** Subject label the character is defined as, when authored. */
  subject?: string;
  /** Spoken text exactly as authored, without the language tag. */
  text: string;
  /** Optional explicit `[Language]` tag from the brief. */
  language?: string;
};

export type RenderedDialogueLine = {
  language?: string;
  text: string;
  speakerId?: string;
  /** Nearest `<Subject N>` before the line. */
  subject?: string;
  /** Nearest `<Picture N>` before the line. */
  picture?: number;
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

/** The script a language is normally written in. Latin-script languages are grouped because
 *  the text alone cannot distinguish English from French, Spanish or Portuguese. */
const LANGUAGE_SCRIPTS: Record<string, string> = {
  en: "latin", fr: "latin", es: "latin", de: "latin", it: "latin", pt: "latin",
  nl: "latin", pl: "latin", tr: "latin", vi: "latin",
  ja: "japanese", zh: "han", ko: "hangul", ru: "cyrillic", uk: "cyrillic",
  ar: "arabic", he: "hebrew", th: "thai", hi: "devanagari",
};

function scriptOfText(text: string): Set<string> {
  const scripts = new Set<string>();
  if (/[A-Za-z\u00c0-\u024f]/u.test(text)) scripts.add("latin");
  if (/[\u3040-\u30ff]/u.test(text)) scripts.add("japanese");
  if (/[\u4e00-\u9fff]/u.test(text)) scripts.add("han");
  if (/[\uac00-\ud7af]/u.test(text)) scripts.add("hangul");
  if (/[\u0400-\u04ff]/u.test(text)) scripts.add("cyrillic");
  if (/[\u0600-\u06ff]/u.test(text)) scripts.add("arabic");
  if (/[\u0590-\u05ff]/u.test(text)) scripts.add("hebrew");
  if (/[\u0e00-\u0e7f]/u.test(text)) scripts.add("thai");
  if (/[\u0900-\u097f]/u.test(text)) scripts.add("devanagari");
  return scripts;
}

/** The language the authored text itself requires when the brief gives no tag. A Latin-script
 *  line does not reveal English versus French or Spanish, so it stays unresolved instead of
 *  pretending to be English. */
export function inferLanguage(text: string): string | undefined {
  const scripts = scriptOfText(text);
  if (scripts.has("japanese")) return "ja";
  if (scripts.has("hangul")) return "ko";
  if (scripts.has("cyrillic")) return "ru";
  if (scripts.has("arabic")) return "ar";
  if (scripts.has("hebrew")) return "he";
  if (scripts.has("thai")) return "th";
  if (scripts.has("devanagari")) return "hi";
  if (scripts.has("han")) return "zh";
  return undefined;
}

/** Whether a language tag is compatible with the script actually written. */
export function languageMatchesText(language: string | undefined, text: string): boolean {
  const script = language ? LANGUAGE_SCRIPTS[language] : undefined;
  if (!script) return true;
  const scripts = scriptOfText(text);
  if (script === "japanese") return scripts.has("japanese") || scripts.has("han");
  if (script === "han") return scripts.has("han");
  return scripts.has(script);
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

/** Map each `<Subject N>` to the pictures and identity words defined for it. */
export function subjectIdentities(prompt: string): Map<string, { pictures: number[]; text: string }> {
  const rows = new Map<string, { pictures: number[]; text: string }>();
  for (const sentence of String(prompt ?? "").split(/(?<=[.!?])\s+|\n+/)) {
    for (const match of sentence.matchAll(/<Subject\s+(\d{1,3})>/g)) {
      const key = `<Subject ${match[1]}>`;
      const previous = rows.get(key);
      const pictures = [...sentence.matchAll(/<Picture\s+(\d{1,3})>/g)].map((item) => Number(item[1]));
      rows.set(key, {
        pictures: [...new Set([...(previous?.pictures ?? []), ...pictures])],
        text: `${previous?.text ?? ""} ${sentence}`.trim().slice(0, 600),
      });
    }
  }
  return rows;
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
    // Attribution must come from the immediate sentence, not from an earlier character's label.
    const clause = before.slice(Math.max(before.lastIndexOf("."), before.lastIndexOf("\n"), before.lastIndexOf("!"), before.lastIndexOf("?")) + 1);
    let speakerId = [...clause.matchAll(/\((S\d+(?:,S\d+)*)\)/g)].at(-1)?.[1];
    if (!speakerId) {
      // A name only assigns the speaker when exactly one assigned character is named in the
      // immediate clause. Two names would make the attribution a guess, so it is rejected.
      const named = assignments.filter((row) => row.at < at && clause.includes(row.name));
      const names = [...new Set(named.map((row) => row.name))];
      if (names.length === 1) speakerId = named.sort((a, b) => b.at - a.at)[0].id;
    }
    const subject = [...clause.matchAll(/<Subject\s+(\d{1,3})>/g)].at(-1)?.[1];
    const picture = [...clause.matchAll(/<Picture\s+(\d{1,3})>/g)].at(-1)?.[1];
    rendered.push({ ...(match[1] ? { language: match[1].trim() } : {}), text: spoken,
      ...(speakerId ? { speakerId } : {}), ...(subject ? { subject: `<Subject ${subject}>` } : {}),
      ...(picture ? { picture: Number(picture) } : {}), index: rendered.length + 1 });
  }
  return rendered;
}

export function validateDialogueContract(prompt: string, required: RequiredDialogueLine[]): { ok: boolean; problems: string[] } {
  if (!required.length) return { ok: true, problems: [] };
  const rendered = extractRenderedDialogue(prompt);
  const subjects = subjectIdentities(prompt);
  const problems: string[] = [];
  /** First tag used for an untyped Latin-script brief; later lines must agree with it. */
  let latinLanguage: string | undefined;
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
    else if (!languageMatchesText(actualLanguage, got.text))
      problems.push(`spoken line ${index + 1} is tagged [${got.language}] but its text is not written in that script`);
    else if (expectedLanguage) {
      if (actualLanguage !== expectedLanguage)
        problems.push(`spoken line ${index + 1} language is [${got.language}], expected [${expectedLanguage}]`);
    } else if (!latinLanguage) latinLanguage = actualLanguage;
    else if (actualLanguage !== latinLanguage)
      problems.push(`spoken line ${index + 1} language is [${got.language}], but the brief's other untagged lines use [${latinLanguage}]`);
    if (!got.speakerId) problems.push(`spoken line ${index + 1} has no speaker ID`);
    else if (want.speakerId && got.speakerId !== want.speakerId)
      problems.push(`spoken line ${index + 1} uses speaker ID ${got.speakerId}, expected ${want.speakerId}${want.speaker ? ` for ${want.speaker}` : ""}`);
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
    // Subject-to-speaker attribution: the line must be staged on the character the metadata
    // names, not merely carry some speaker ID. A `<Subject N>` resolves through its own
    // definition; a `<Picture N>` label is accepted directly.
    if (want.picture !== undefined || want.subject) {
      const definition = got.subject ? subjects.get(got.subject) : undefined;
      const resolvedPictures = [
        ...(got.picture !== undefined ? [got.picture] : []),
        ...(definition?.pictures ?? []),
      ];
      const identityText = definition?.text ?? "";
      const named = want.speaker ? new RegExp(`\\b${want.speaker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(identityText) : false;
      const byPicture = want.picture !== undefined && resolvedPictures.includes(want.picture);
      const bySubject = !!want.subject && got.subject === want.subject;
      if (!got.subject && got.picture === undefined)
        problems.push(`spoken line ${index + 1} is not attributed to ${want.subject ?? `<Picture ${want.picture}>`}`);
      else if (!byPicture && !bySubject && !named)
        problems.push(`spoken line ${index + 1} is attributed to ${got.subject ?? `<Picture ${got.picture}>`}, expected ${want.subject ?? `<Picture ${want.picture}>`}${want.speaker ? ` for ${want.speaker}` : ""}`);
    }
  }
  return { ok: problems.length === 0, problems };
}
