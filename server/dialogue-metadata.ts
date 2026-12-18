// Authoritative dialogue metadata for H3 prompt writers.
//
// Riverfield already knows the authored speaker, the reference picture and the spoken order.
// Asking the model to infer them from prose is where Ref2VA lost speaker IDs. This module turns
// the available authored facts into an explicit block for the user message and into the expected
// dialogue contract for validation. It never invents a character or a reference that the brief
// and the supplied media do not support.
import { inferLanguage, normalizeLanguageTag } from "./dialogue-contract.ts";

export type DialogueCue = {
  /** 1-based spoken order in the authored brief. */
  order: number;
  speaker?: string;
  /** Stable S1, S2, ... ID. Authored when the brief gives one, otherwise derived from order. */
  speakerId?: string;
  /** Reference label, e.g. `<Picture 1>`. */
  picture?: number;
  /** Subject label, e.g. `<Subject 1>`. */
  subject?: string;
  /** Authored language tag, verbatim when given. */
  language?: string;
  text: string;
};

export type DialogueCharacter = {
  name: string;
  speakerId?: string;
  picture?: number;
  subject?: string;
  imageSlot?: string;
  source: "authored" | "reference" | "media";
};

export type DialogueMetadata = {
  cues: DialogueCue[];
  characters: DialogueCharacter[];
};

export type DialogueMedia = { slot: string; name?: string };

const cleanName = (value: string) => value.replace(/^[*_"'“”]+|[*_"'“”]+$/g, "").replace(/\s+/g, " ").trim();
const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function pictureNameMap(brief: string): Map<string, { picture?: number; subject?: string }> {
  const map = new Map<string, { picture?: number; subject?: string }>();
  const add = (name: string, row: { picture?: number; subject?: string }) => {
    const key = cleanName(name).toLowerCase();
    if (!key || key.length > 80) return;
    const previous = map.get(key) ?? {};
    map.set(key, { ...previous, ...row });
  };
  // `<Picture 1> is Akari`, `<Picture 1> = Akari`, `Picture 1 is Akari`.
  for (const match of brief.matchAll(/<?Picture\s+(\d{1,2})>?\s*(?:is|=|shows|depicts)\s+([^\n.;]{2,80}?)(?=[,.;\n]|$)/gi))
    add(match[2], { picture: Number(match[1]) });
  // `Akari is <Subject 1>`, `<Subject 1> is Akari in <Picture 1>`.
  for (const match of brief.matchAll(/([A-Z][A-Za-z0-9 .'’-]{1,40}?)\s+is\s+<?Subject\s+(\d{1,2})>?/g))
    add(match[1], { subject: `<Subject ${match[2]}>` });
  for (const match of brief.matchAll(/<?Subject\s+(\d{1,2})>?\s+is\s+([^\n.;]{2,80}?)(?=[,.;\n]|$)/gi))
    add(match[2], { subject: `<Subject ${match[1]}>` });
  // Connect a subject definition to a picture when both appear in the same sentence.
  for (const sentence of brief.split(/(?<=[.!?])\s+|\n+/)) {
    const subject = /<?Subject\s+(\d{1,2})>?/i.exec(sentence)?.[1];
    const picture = /<?Picture\s+(\d{1,2})>?/i.exec(sentence)?.[1];
    if (!subject || !picture) continue;
    for (const [key, row] of map) {
      if (row.subject === `<Subject ${subject}>` && row.picture === undefined) map.set(key, { ...row, picture: Number(picture) });
    }
  }
  return map;
}

function subjectDefinitions(brief: string): Map<string, { name?: string; picture?: number }> {
  const map = new Map<string, { name?: string; picture?: number }>();
  for (const sentence of brief.split(/(?<=[.!?])\s+|\n+/)) {
    const subject = /<?Subject\s+(\d{1,3})>?/i.exec(sentence)?.[1];
    if (!subject) continue;
    const key = `<Subject ${subject}>`;
    const picture = /<?Picture\s+(\d{1,3})>?/i.exec(sentence)?.[1];
    const forward = new RegExp(`<?Subject\\s+${subject}>?\\s+is\\s+([^,.;\\n]{2,80}?)(?=\\s+in\\s+<?Picture|[,.;]|$)`, "i").exec(sentence)?.[1];
    const backward = new RegExp(`([A-Z][A-Za-z0-9 .'’-]{1,40}?)\\s+is\\s+<?Subject\\s+${subject}>?`, "i").exec(sentence)?.[1];
    const name = cleanName(forward ?? backward ?? "");
    const previous = map.get(key) ?? {};
    map.set(key, { ...previous, ...(name && !/^<?Picture/i.test(name) ? { name } : {}),
      ...(picture ? { picture: Number(picture) } : {}) });
  }
  return map;
}

/** A filename only supplies an identity when it follows the library sheet convention. */
function identityFromName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const stem = name.replace(/\.[a-z0-9]+$/i, "");
  const match = /^([A-Za-z][A-Za-z0-9'’-]{1,40})(?:_|-|\s)+(?:character|char|sheet|reference|ref|portrait|headshot)(?:_|-|\s|$)/i.exec(stem);
  return match ? cleanName(match[1]) : undefined;
}

function parseLine(raw: string): { speaker?: string; speakerId?: string; language?: string; text: string } | undefined {
  const line = String(raw).trim();
  if (!line) return undefined;
  // `[English] text`, `[en] text`
  let language: string | undefined;
  let rest = line;
  const leading = /^\[([^\]]{1,40})\]\s*([\s\S]*)$/.exec(rest);
  if (leading) { language = leading[1].trim(); rest = leading[2].trim(); }
  // `Akari (S1): "text"` / `Akari: [English] "text"` / `S1: text` / `Elias: [English] I thought I'd never come back.`
  const attributed = /^(.{1,120}?):\s*([\s\S]*)$/.exec(rest);
  if (attributed) {
    const who = attributed[1].trim();
    let body = attributed[2].trim();
    let attributedLanguage: string | undefined;
    const bodyLeading = /^\[([^\]]{1,40})\]\s*([\s\S]*)$/.exec(body);
    if (bodyLeading) { attributedLanguage = bodyLeading[1].trim(); body = bodyLeading[2].trim(); }
    const idFromName = /\((S\d{1,3}(?:,S\d{1,3})*)\)\s*$/.exec(who)?.[1];
    const speakerName = cleanName(who.replace(/\s*\(S\d{1,3}(?:,S\d{1,3})*\)\s*$/, ""));
    const directId = /^S\d{1,3}$/i.test(speakerName) ? speakerName.toUpperCase() : undefined;
    const speakerId = idFromName ?? directId;
    const speaker = speakerName && !/^S\d+$/i.test(speakerName) ? speakerName : undefined;
    // Strip one matching outer quote pair, but keep internal apostrophes/quotes verbatim.
    if (body.length >= 2) {
      const first = body[0], last = body[body.length - 1];
      if ((first === '"' && last === '"') || (first === "“" && last === "”") || (first === "'" && last === "'"))
        body = body.slice(1, -1).trim();
    }
    const lang = attributedLanguage ?? language;
    return {
      ...(speaker ? { speaker } : {}), ...(speakerId ? { speakerId } : {}),
      ...(lang ? { language: lang } : {}), text: body,
    };
  }
  return { ...(language ? { language } : {}), text: rest };
}

/** Lines the brief marks as spoken, in authored order. */
export function authoredDialogueLines(brief: string, explicit?: string[]): Array<{ speaker?: string; speakerId?: string; subject?: string; language?: string; text: string }> {
  const lines: Array<{ speaker?: string; speakerId?: string; subject?: string; language?: string; text: string }> = [];
  if (explicit?.length) {
    for (const raw of explicit) {
      const parsed = parseLine(raw);
      if (parsed?.text) lines.push(parsed);
    }
    if (lines.length) return lines;
  }
  // Native `<d>` blocks. A speaker may be written `<Subject 1> (S1) ... <d>...` or `Akari (S1):`.
  for (const match of brief.matchAll(/<d>\s*(?:\[([^\]]{1,40})\]\s*)?([\s\S]*?)<\/d>/gi)) {
    const before = brief.slice(Math.max(0, (match.index ?? 0) - 500), match.index ?? 0);
    const id = [...before.matchAll(/\((S\d{1,3}(?:,S\d{1,3})*)\)/g)].at(-1)?.[1];
    const named = /([A-Z][A-Za-z0-9 .'’-]{1,40}?)\s*(?:\((?:S\d{1,3}(?:,S\d{1,3})*)\))?\s*(?:says|replies|asks|whispers|shouts|answers|calls|adds|continues)\s*[,:]?\s*$/i.exec(before.slice(-160));
    const subject = [...before.matchAll(/<Subject\s+(\d{1,3})>/g)].at(-1)?.[1];
    lines.push({ ...(named ? { speaker: cleanName(named[1]) } : {}), ...(id ? { speakerId: id } : {}),
      ...(subject ? { subject: `<Subject ${subject}>` } : {}),
      ...(match[1] ? { language: match[1].trim() } : {}), text: match[2].trim() });
  }
  if (lines.length) return lines;
  // `Dialogue:` section, one `Name: "text"` per line.
  const marker = /(?:^|\n)\s*(?:Dialogue|DIALOGUE|Spoken lines?|VO|Voice[- ]?over)\s*:\s*/i.exec(brief);
  if (marker) {
    const section = brief.slice((marker.index ?? 0) + marker[0].length);
    const dialogue = /([A-Z][A-Za-z0-9 .'’-]{1,40}?)(?:\s*\((S\d{1,3}(?:,S\d{1,3})*)\))?\s*:\s*(?:\[([^\]]{1,40})\]\s*)?["“']([^"”'\n]+)["”']/g;
    for (const match of section.matchAll(dialogue)) {
      const text = match[4].trim();
      if (!text) continue;
      lines.push({ speaker: cleanName(match[1]), ...(match[2] ? { speakerId: match[2] } : {}),
        ...(match[3] ? { language: match[3].trim() } : {}), text });
    }
  }
  return lines;
}

export function extractDialogueMetadata(input: {
  brief: string;
  explicitLines?: string[];
  media?: DialogueMedia[];
  cast?: Array<{ name: string; imageSlot?: string }>;
}): DialogueMetadata {
  const brief = String(input.brief ?? "");
  const identities = pictureNameMap(brief);
  const subjects = subjectDefinitions(brief);
  const lines = authoredDialogueLines(brief, input.explicitLines).map((line) => {
    const definition = line.subject ? subjects.get(line.subject) : undefined;
    return { ...line, ...(!line.speaker && definition?.name ? { speaker: definition.name } : {}),
      ...(definition?.picture !== undefined ? { picture: definition.picture } : {}) };
  });
  const mediaIdentity = new Map<string, string>();
  for (const media of input.media ?? []) {
    const identity = identityFromName(media.name);
    if (identity) mediaIdentity.set(media.slot, identity);
  }
  for (const row of input.cast ?? []) {
    if (!row.imageSlot) continue;
    const key = cleanName(row.name).toLowerCase();
    if (key) identities.set(key, { ...(identities.get(key) ?? {}), picture: Number(String(row.imageSlot).replace(/\D/g, "")) || undefined });
  }
  const characters = new Map<string, DialogueCharacter>();
  const addCharacter = (name: string, extra: Partial<DialogueCharacter>) => {
    const clean = cleanName(name);
    if (!clean || /^S\d+$/i.test(clean)) return;
    const key = clean.toLowerCase();
    const previous = characters.get(key);
    characters.set(key, { name: previous?.name ?? clean, ...previous, ...extra, source: extra.source ?? previous?.source ?? "authored" });
  };
  const castNames = new Map<string, string>();
  for (const row of input.cast ?? []) {
    const key = cleanName(row.name).toLowerCase();
    if (key) castNames.set(key, cleanName(row.name));
  }
  for (const [name, row] of identities) addCharacter(castNames.get(name) ?? name, { ...(row.picture ? { picture: row.picture } : {}), ...(row.subject ? { subject: row.subject } : {}), source: "reference" });
  if (mediaIdentity.size) {
    // The filename identity is authoritative only when the brief does not define that Picture.
    for (const [slot, name] of mediaIdentity) {
      const picture = Number(String(slot).replace(/\D/g, "")) || undefined;
      if (picture && [...characters.values()].some((row) => row.picture === picture)) continue;
      addCharacter(name, { ...(picture ? { picture } : {}), imageSlot: slot, source: "media" });
    }
  }

  const cues: DialogueCue[] = [];
  const ids = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const line of lines) {
    const speaker = line.speaker;
    const key = speaker?.toLowerCase();
    let speakerId = line.speakerId ?? (key ? ids.get(key) : undefined);
    if (speakerId) {
      // An authored `S1,S2` group is not a single speaker ID; keep the first for the contract.
      speakerId = speakerId.split(",")[0].trim();
    }
    if (!speakerId && speaker) {
      let index = 1;
      while (usedIds.has(`S${index}`)) index += 1;
      speakerId = `S${index}`;
    }
    if (speakerId && key && !ids.has(key)) ids.set(key, speakerId);
    if (speakerId) usedIds.add(speakerId);
    const identity = key ? characters.get(key) : undefined;
    if (speaker) addCharacter(speaker, { ...(speakerId ? { speakerId } : {}), ...(identity ?? {}) });
    const picture = (line as { picture?: number }).picture ?? identity?.picture;
    cues.push({ order: cues.length + 1, ...(speaker ? { speaker } : {}), ...(speakerId ? { speakerId } : {}),
      ...(picture ? { picture } : {}), ...(line.subject ? { subject: line.subject } : identity?.subject ? { subject: identity.subject } : {}),
      ...(line.language ? { language: line.language } : {}), text: line.text });
  }
  // Riverfield can assign the subject label too when each character has its own reference
  // picture. This is the label the writer must use at the speaking line; the brief's own
  // `<Subject N>` definitions always win.
  const pictureOrder: number[] = [];
  for (const cue of cues) if (cue.picture && !pictureOrder.includes(cue.picture)) pictureOrder.push(cue.picture);
  for (const row of characters.values()) if (row.picture && !pictureOrder.includes(row.picture)) pictureOrder.push(row.picture);
  const subjectFor = (picture: number) => `<Subject ${Math.max(1, pictureOrder.indexOf(picture) + 1)}>`;
  for (const cue of cues) if (!cue.subject && cue.picture) cue.subject = subjectFor(cue.picture);
  for (const row of characters.values()) if (!row.subject && row.picture) row.subject = subjectFor(row.picture);
  return { cues, characters: [...characters.values()] };
}

/** The user-message block. It states only what Riverfield already resolved. */
export function dialogueBriefBlock(metadata: DialogueMetadata): string {
  if (!metadata.cues.length) return "";
  const characters = metadata.characters.filter((row) => row.speakerId || row.picture || row.subject);
  const lines = [
    "AUTHORITATIVE DIALOGUE METADATA — resolved by Riverfield. Do not infer, rename, renumber, merge, reorder or translate any field.",
    "Use each line's speaker ID and reference label exactly. Each spoken line must be staged on its named speaker with `<Subject N> (Sx)` immediately before its `<d>[Language] exact text</d>`.",
  ];
  if (characters.length) {
    lines.push("Characters: " + characters.map((row) => [
      row.name,
      row.picture ? `<Picture ${row.picture}>` : "",
      row.subject ?? "",
      row.speakerId ? `(${row.speakerId})` : "",
      row.imageSlot ?? "",
    ].filter(Boolean).join(" = ")).join("; ") + ".");
  }
  for (const cue of metadata.cues) {
    lines.push(`${cue.order}. ` + [
      cue.speaker ? `speaker=${cue.speaker}` : "",
      cue.speakerId ? `speaker_id=${cue.speakerId}` : "",
      cue.picture ? `reference=<Picture ${cue.picture}>` : "",
      cue.subject ? `subject=${cue.subject}` : "",
      `language=${cue.language ?? inferLanguage(cue.text) ?? "untagged (use one consistent Latin-script tag)"}`,
      `text=${JSON.stringify(cue.text)}`,
    ].filter(Boolean).join(" | "));
    const label = cue.subject ?? (cue.picture ? `<Picture ${cue.picture}>` : "");
    if (label && cue.speakerId)
      lines.push(`   Required speaking form: ${label} (${cue.speakerId}) ... <d>[${cue.language ?? inferLanguage(cue.text) ?? "Language"}] ${cue.text}</d>. The label and (${cue.speakerId}) must be in the same sentence as the <d> block; an earlier mention in the shot is not enough.`);
  }
  lines.push("The spoken order above is the authored order. If two lines share a speaker, reuse that speaker's ID.");
  return lines.join("\n");
}

/** Cues in the shape the deterministic contract validates. */
export function contractLines(metadata: DialogueMetadata) {
  return metadata.cues.map((cue) => ({
    ...(cue.speaker ? { speaker: cue.speaker } : {}),
    ...(cue.speakerId ? { speakerId: cue.speakerId } : {}),
    ...(cue.picture ? { picture: cue.picture } : {}),
    ...(cue.subject ? { subject: cue.subject } : {}),
    ...(cue.language ? { language: cue.language } : {}),
    text: cue.text,
  }));
}

export { normalizeLanguageTag };
