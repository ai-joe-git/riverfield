// Resolve who and where a production is, before writing a line. Existing tested identities are
// reused, never re-invented: the MiniMax-H3 character library, the production's own assets and its
// Locked Block registry. Original characters become text-defined draft blocks with their own keys.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProductionSnapshot } from "./production-types.ts";
import type { ProductionStore } from "./production-store.ts";
import type { StudioIdentityCast, StudioIdentityState } from "./studio-types.ts";

export type LibraryCharacter = {
  id: string; name: string; actor?: string; franchise: string; status: string;
  prompt?: string; poster?: string; clip?: string;
};
export type CharacterLibrary = { imported?: string; characters: LibraryCharacter[] };

const clean = (value: string) => value.replace(/\s+/g, " ").trim();
const norm = (value: string) => clean(value).toLowerCase().normalize("NFKD").replace(/[^\w\s]/g, "");
const keyOf = (name: string) => clean(name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 48);

/** The identity name inside a canonical block label: "Akari Character Sheet" -> "Akari",
 *  "Suite 404 Karaoke Lounge Master" -> "Karaoke Lounge", "Karaoke Microphone Prop" -> "Karaoke Microphone". */
export function identityName(label: string): string {
  return clean(label)
    .replace(/\b(?:suite\s*404|hotel)\b/gi, " ")
    .replace(/\b(?:character|turnaround|model|reference)\s*(?:sheet|turnaround)?\b/gi, " ")
    .replace(/\b(?:master|plate|prop|environment)\b/gi, " ")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ").trim();
}
const words = (value: string) => norm(value).split(/\s+/).filter((word) => word.length >= 4);
/** "Sheldon" must find "Sheldon Cooper" without treating a surname as a franchise token. */
const mentions = (text: string, name: string) => words(name)
  .some((word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text));
/** A full name must appear as one contiguous proper-name phrase. Separate ordinary words that
 *  happen to be capitalised ("Mark … Strong wind") are not a person. A single-token name still
 *  needs its proper capitalisation. */
const mentionsName = (text: string, name: string, brief: string) => {
  const parts = nameTokens(name);
  if (!parts.length) return false;
  const phrase = parts.map((word) => escapeRe(word)).join("[\\s.,'\u2019\\-]+");
  if (parts.length === 1) {
    const word = parts[0];
    return [word[0].toUpperCase() + word.slice(1), word.toUpperCase()]
      .some((form) => new RegExp(`(?<![\\w])${escapeRe(form)}(?![\\w])`).test(brief));
  }
  return new RegExp(`(?<![\\w])${phrase}(?![\\w])`, "i").test(clean(brief));
};

export function loadCharacterLibrary(outDir: string): CharacterLibrary {
  const file = join(outDir, "known-characters", "index.json");
  if (!existsSync(file)) return { characters: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as CharacterLibrary;
    return { ...raw, characters: Array.isArray(raw.characters) ? raw.characters : [] };
  } catch {
    return { characters: [] };
  }
}

export type FranchiseResolution = {
  franchise?: string;
  characters: LibraryCharacter[];
  score: number;
  productionId?: string;
};

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A franchise is named only as a whole, capitalised token sequence in the user's own words:
 *  "The Mask" the film, never "through the mask" the noun. A lowercase mention is matched through
 *  its characters instead, so a common word can never select a whole library franchise. */
const namesFranchise = (brief: string, franchise: string) => {
  const name = clean(franchise);
  if (!name) return false;
  // A quoted title is always an explicit request. The closing quote must be a real closing
  // quote: the apostrophe in `"Nobody's charging..."` is dialogue, not a title delimiter.
  if (new RegExp(`"${escapeRe(name)}"|\u201c${escapeRe(name)}\u201d|'${escapeRe(name)}'`).test(brief)) return true;
  // A one-word title ("Nobody", "Friends") is a common word: only quotes may select it.
  if (name.split(/\s+/).filter(Boolean).length < 2) return false;
  // A multi-word title must be framed as a title, not happen to appear as words: "The Office
  // Window" is a window, "an episode of The Office" is the show.
  for (const variant of new Set([name, name.replace(/^the\s+/i, "")])) {
    if (variant.length < 3 || variant.toLowerCase() === "the") continue;
    const title = escapeRe(variant).replace(/\\ +/g, "\\s+");
    if (new RegExp(`(?:episode|season|series|show|film|movie|production|sitcom|comedy|adaptation|remake|story|part|fan\\s+(?:episode|film|fiction|fic))\\s+(?:of|called|titled|named|in|from|based\\s+on|set\\s+in)?\\s*(?:a|an|the)?\\s*(?:brand[- ]new\\s+)?(?:original\\s+)?(?:unofficial\\s+)?${title}(?![\\w])`, "i").test(brief)) return true;
    if (new RegExp(`(?<![\\w])${title}\\s+(?:fan\\s+)?(?:episode|season|series|show|film|movie|style|universe|world|franchise|adaptation|remake|story)`, "i").test(brief)) return true;
  }
  return false;
};

const nameTokens = (name: string) => norm(name).split(/\s+/).filter(Boolean);
// Sentence words that carry no identity: "The Tenth Doctor" must not match on "The".
const STOP_WORDS = new Set(["the", "and", "with", "from", "that", "this", "for", "his", "her", "their",
  "its", "not", "but", "you", "are", "was", "were", "has", "had", "have", "she", "him", "they", "them",
  "then", "than", "into", "onto", "over", "under", "out", "all", "any", "can", "may", "who", "what",
  "when", "where", "why", "how", "one", "two", "man", "woman", "boy", "girl"]);
/** A brief that declares itself original must not import a library cast from a stray word. */
export function declaresOriginalProduction(brief: string): boolean {
  return /\b(?:brand[- ]new|entirely|completely|wholly|all[- ]new)\s+(?:original\s+)?(?:story|film|short|production|screenplay|episode|series|show)\b/i.test(brief)
    || /\b(?:brand[- ]new|entirely|completely|wholly|all[- ]new)\s+original\b/i.test(brief)
    || /\bnot\s+(?:a\s+)?(?:sequel|adaptation|remake|spin[- ]off|reboot)\b/i.test(brief)
    || /\bno\s+(?:existing|pre[- ]existing|known)\s+(?:characters?|franchise|ip|properties)\b/i.test(brief)
    || /\bfictional\s+(?:\w+\s+){0,3}(?:robot|character|creature|animal)\b/i.test(brief);
}

/** Two properly capitalised first names joined as a list are an unambiguous cast request:
 *  "Sheldon and Leonard", "Sheldon, Leonard and Penny". A single word is not. */
function pairsCapitalizedNames(brief: string, characters: LibraryCharacter[]): boolean {
  const formsFor = (name: string) => {
    const first = nameTokens(name).find((word) => word.length >= 3 && !STOP_WORDS.has(word));
    return first ? [first[0].toUpperCase() + first.slice(1), first.toUpperCase()] : [];
  };
  const forms = [...new Set(characters.flatMap((character) => formsFor(character.name).filter((form) =>
    new RegExp(`(?<![\\w])${escapeRe(form)}(?![\\w])`).test(brief))))];
  for (const a of forms) for (const b of forms) {
    if (a === b) continue;
    const joiner = "(?:\\band\\b|\\bwith\\b|&|,)";
    const forward = new RegExp(`(?<![\\w])${escapeRe(a)}(?![\\w])[^.!?]{0,40}${joiner}[^.!?]{0,40}(?<![\\w])${escapeRe(b)}(?![\\w])`);
    if (forward.test(brief)) return true;
  }
  return false;
}

/** Match an explicit franchise, or a brief naming several of its characters. No fuzzy guessing. */
export function resolveFranchise(brief: string, library: CharacterLibrary, productions: Array<{ id: string; title: string; logline?: string }> = []): FranchiseResolution {
  // Character dialogue is story evidence, never a franchise-selection command. Keep short quoted
  // titles such as "The Office"; drop quoted sentences/paragraphs from character-name scoring.
  const evidenceBrief = clean(brief.replace(/"[^"]{20,}"/g, " ").replace(/\u201c[^\u201d]{20,}\u201d/g, " "));
  const text = norm(evidenceBrief);
  const original = declaresOriginalProduction(brief);
  const byFranchise = new Map<string, LibraryCharacter[]>();
  for (const character of library.characters) {
    const rows = byFranchise.get(character.franchise) ?? [];
    rows.push(character);
    byFranchise.set(character.franchise, rows);
  }
  let best: FranchiseResolution = { characters: [], score: 0 };
  const titledRows: FranchiseResolution[] = [];
  for (const [franchise, characters] of byFranchise) {
    let score = 0;
    // A short franchise name must be a whole word: "ER" is inside "univer", and a substring hit
    // turns an original series into a library franchise with the wrong title and cast.
    const titled = namesFranchise(brief, franchise);
    if (titled) { score += 12; titledRows.push({ franchise, characters, score }); }
    let fullNames = 0;
    for (const character of characters) {
      // ONLY a complete, properly capitalised name is evidence. A single shared word — "Mark
      // dialogue absence…", "winter light", "short film", "claws on wood" — is ordinary brief
      // vocabulary, never a character request.
      if (mentionsName(text, character.name, evidenceBrief)) { score += 5; fullNames += 1; }
    }
    // No full name, but two first names written as a cast list ("Sheldon and Leonard").
    const paired = !fullNames && pairsCapitalizedNames(evidenceBrief, characters);
    if (paired) score += 5;
    // An explicitly original production is not a franchise match on a passing word. It still
    // accepts a clearly quoted title or a real cast request.
    if (original && !titled && !fullNames && !paired) score = 0;
    if (score > best.score) best = { franchise, characters, score };
  }
  // An existing production whose title is named is a stronger signal than a library guess.
  for (const production of productions) {
    if (namesFranchise(brief, production.title)) {
      const characters = byFranchise.get(production.title) ?? [];
      return { franchise: production.title, characters, score: 20, productionId: production.id };
    }
  }
  // An explicitly named franchise outranks incidental character-name or production-title
  // scoring. A quoted or clearly framed title is a user command, not a hint to be outvoted by
  // words that happen to appear elsewhere in the brief or in dialogue.
  if (titledRows.length) {
    titledRows.sort((a, b) => b.score - a.score);
    const titledBest = titledRows[0];
    return { ...titledBest, score: Math.max(titledBest.score, best.score) };
  }
  // "SUITE 404" is an original Riverfield production, not a library franchise.
  const suite = productions.find((production) => /\bsuite\s*404\b/i.test(brief) && /suite\s*404/i.test(production.title));
  if (suite) return { ...best, productionId: suite.id, score: Math.max(best.score, 15) };
  return best.score >= 4 ? best : { characters: [], score: 0 };
}

export type StudioProduction = {
  productionId: string;
  seasonId: string;
  seasonNumber: number;
  episodeId: string;
  episodeNumber: number;
  episodeTitle: string;
  episodeCreated: boolean;
  created: boolean;
  /** Production title; the episode title is a separate field. */
  title: string;
};

const uniqueId = (store: ProductionStore, base: string) => {
  let id = base;
  for (let n = 2; store.list().some((row) => row.id === id); n += 1) id = `${base}-${n}`;
  return id;
};

/** Find the production this brief belongs to, or create an original one. Idempotent by command key. */
export function resolveProduction(store: ProductionStore, input: {
  brief: string; title?: string; episodeTitle?: string; franchise?: string; style?: string; commandKey?: string;
  existingProductionId?: string; seasonId?: string;
}): StudioProduction {
  const actor = { kind: "agent" as const, id: "studio" };
  const title = clean(input.title || input.franchise || briefTitle(input.brief)) || "Untitled Studio Production";
  const snapshotFor = (id: string) => store.snapshot(id);
  let productionId = input.existingProductionId;
  if (!productionId) {
    const match = store.list().find((row) => norm(row.title) === norm(title) ||
      (input.franchise && norm(row.title) === norm(input.franchise)));
    productionId = match?.id;
  }
  let created = false;
  if (!productionId) {
    productionId = uniqueId(store, title.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "studio-production");
    store.createProduction({ id: productionId, title, logline: input.brief,
      ...(input.style ? { style: input.style } : {}) }, actor, input.commandKey ? `${input.commandKey}:production` : undefined);
    created = true;
  } else {
    const snap = snapshotFor(productionId);
    if (!snap.production.logline && input.brief) store.updateProduction(productionId, { logline: input.brief }, actor, `studio:logline:${productionId}`);
    if (input.style && !snap.production.style) store.updateProduction(productionId, { style: input.style }, actor, `studio:style:${productionId}`);
  }
  const snap = snapshotFor(productionId);
  // Continue the season that already carries episodes. An explicit seasonId wins; otherwise the
  // highest-numbered season with content is the active season, never implicitly season/episode 1.
  const seasons = [...snap.seasons].sort((a, b) => a.number - b.number);
  const requestedSeason = input.seasonId ? seasons.find((season) => season.id === input.seasonId) : undefined;
  if (input.seasonId && !requestedSeason) throw new Error(`Unknown season ${input.seasonId}`);
  const populated = seasons.filter((season) => snap.episodes.some((episode) => episode.seasonId === season.id));
  const season = requestedSeason ?? populated.at(-1) ?? seasons.at(-1) ??
    store.createSeason(productionId, { number: 1, title: "Season 01" }, actor, `studio:season:${productionId}:1`).seasons[0];
  // The episode title is explicit. A `title` supplied with an existing production is the
  // episode title for backward compatibility; a new production keeps it as the production title.
  const requestedEpisodeTitle = clean(input.episodeTitle
    ?? (input.existingProductionId ? input.title : "")
    ?? "");
  const episode = store.createNextEpisode(productionId, {
    seasonId: season.id,
    ...(requestedEpisodeTitle ? { title: requestedEpisodeTitle } : {}),
  }, actor, input.commandKey ? `${input.commandKey}:episode` : undefined);
  return {
    productionId, seasonId: season.id, seasonNumber: season.number,
    episodeId: episode.episode.id, episodeNumber: episode.episode.number, episodeTitle: episode.episode.title,
    episodeCreated: episode.created, created,
    title: store.snapshot(productionId).production.title,
  };
}

/** "Create a hilarious new 3-minute episode of The Big Bang Theory." → "The Big Bang Theory". */
export function briefTitle(brief: string) {
  // A quoted name is the most reliable signal: `called "Off"`.
  const quoted = /\b(?:of|called|titled|named)\s+["“']([^"”']+)["”']/i.exec(brief);
  if (quoted?.[1]) return clean(quoted[1]);
  // "a new series called Off" without quotes. Never read through an article or the phrase
  // "brand new serie/season/show": that is boilerplate, not the title.
  const explicit = /\b(?:episode|series|serie|show|film|movie|production)\s+(?:called|titled|named)\s+(?:a|an|the)?\s*(?:brand[- ]new\s+)?(?:serie|series|season|show|film|movie|production)?\s*([^"”'.,!?]+)/i.exec(brief);
  if (explicit?.[1]) {
    const title = clean(explicit[1]).split(/\s+(?:about|where|which|who|with|that|set|in\s+which)\b/i)[0];
    if (title) return title;
  }
  const subject = brief.replace(/^[^A-Za-z0-9]*/, "").slice(0, 80);
  return clean(subject.split(/[.,!?;]/)[0] ?? subject).split(/\s+/).slice(0, 8).join(" ") || "Studio Production";
}

export type CastResolution = {
  cast: StudioIdentityCast[];
  franchise?: string;
  namedInBrief: string[];
};

/**
 * The cast is the intersection of the brief's named subjects and the library/production cast,
 * completed by the franchise's tested good characters. The writer may add an original recurring
 * character, which is then declared explicitly rather than mapped onto a similar name.
 */
export function resolveCast(input: {
  brief: string; franchise?: string; library: CharacterLibrary; snapshot: ProductionSnapshot; limit?: number;
}): CastResolution {
  // Quoted dialogue is story evidence, not a cast-selection command.
  const evidenceBrief = clean(input.brief.replace(/"[^"]{20,}"/g, " ").replace(/\u201c[^\u201d]{20,}\u201d/g, " "));
  const text = norm(evidenceBrief);
  const limit = input.limit ?? 6;
  const pool = input.franchise ? input.library.characters.filter((character) => character.franchise === input.franchise) : [];
  // A franchise roster is context, not a mandatory cast. A distinctive first or last name written
  // in the user's prose (Kyle, Cartman, Mackey) is an explicit cast request; unnamed franchise
  // extras never become dependencies just because the roster is large.
  const distinctive = (name: string) => norm(name).split(/\s+/)
    .filter((word) => word.length >= 4 && !STOP_WORDS.has(word))
    .some((word) => new RegExp(`(?<![\\w])${word[0].toUpperCase() + word.slice(1)}(?![\\w])`).test(evidenceBrief));
  const namedCharacter = (character: LibraryCharacter) => mentionsName(text, character.name, evidenceBrief) || distinctive(character.name);
  const ranked = [...pool].sort((a, b) => {
    const named = (character: LibraryCharacter) => namedCharacter(character) ? 1 : 0;
    return named(b) - named(a) || (b.status === "good" ? 1 : 0) - (a.status === "good" ? 1 : 0);
  }).filter((character) => character.status === "good" || namedCharacter(character));
  const namedLibrary = ranked.filter(namedCharacter);
  const namedInBrief = namedLibrary.map((character) => character.name);
  const chosen = namedLibrary.length ? namedLibrary : ranked.slice(0, limit);
  const cast: StudioIdentityCast[] = chosen.map((character) => ({
    key: keyOf(character.name), name: character.name, source: "character-library",
    libraryId: character.id, actor: character.actor,
    description: `${character.name}${character.actor ? `, portrayed by ${character.actor},` : ""} from ${character.franchise}.${character.status === "good" ? " Tested as rendering consistently in MiniMax-H3." : ""}`,
    recurring: true,
  }));
  if (input.franchise === "South Park" && /\bbutters\b/.test(text) && !cast.some(row => row.key === "BUTTERS_STOTCH")) {
    cast.push({ key: "BUTTERS_STOTCH", name: "Butters Stotch", source: "writer-original", recurring: true,
      description: "Butters Stotch from South Park. A small boy with a short visible blond tuft, no hat, an aqua jacket, dark green trousers and yellow mittens." });
  }
  // Named production assets join only when the whole identity, rather than a matching surname, is requested.
  for (const asset of Object.values(input.snapshot.assets ?? {})) {
    if (asset.kind !== "image" || !/character|cast|actor/i.test(`${asset.category ?? ""} ${asset.tags?.join(" ") ?? ""}`)) continue;
    const label = norm(asset.label).replace(/(?: character sheet| turnaround sheet| model sheet| reference sheet)$/, "").trim();
    if (!label || !(` ${text} `).includes(` ${label} `)) continue;
    const key = keyOf(label);
    if (cast.some((row) => row.key === key)) continue;
    cast.push({ key, name: asset.label, source: "production-asset", description: `From the production asset ${asset.label}.`,
      blockId: Object.values(input.snapshot.lockedBlocks ?? {}).find((block) => block.kind === "CHARACTER" && block.source.assetIds.includes(asset.id))?.id,
      recurring: true });
  }
  // A production-scoped CHARACTER block with its own approved image is an established identity.
  // When the brief names it verbatim, it joins the cast ahead of the library's unnamed extras —
  // this is how a recurring machine, puppet or object the story treats as a character is reused
  // instead of being re-invented or left as an off-screen voice. Only the whole label matches, so
  // a costume variant ("Mall Cop Randy") is never pulled in by a shared first name.
  const established = Object.values(input.snapshot.lockedBlocks ?? {})
    .filter((block) => block.kind === "CHARACTER" && block.status !== "archived")
    .filter((block) => {
      const name = identityName(block.label) || identityName((block.key ?? "").replace(/_/g, " "));
      const distinctive = norm(name).split(/\s+/).length >= 2 || name.length >= 4;
      return distinctive && mentionsName(text, name, input.brief);
    })
    .sort((a, b) => (b.source?.assetIds?.length ?? 0) - (a.source?.assetIds?.length ?? 0));
  for (const block of established) {
    if (cast.some((row) => row.key === block.key)) continue;
    cast.push({ key: block.key, name: block.label, source: "production-asset",
      description: block.text, blockId: block.id, recurring: true });
  }
  // The brief's named identities win over the unnamed library filler at the limit. Without this,
  // six tested extras would silently drop the machine (or Butters) the commission actually asks for.
  const namedRows = cast.filter((row) => mentions(text, row.name));
  const restRows = cast.filter((row) => !mentions(text, row.name));
  const ordered = [...namedRows, ...restRows].slice(0, limit);
  return { cast: ordered, ...(input.franchise ? { franchise: input.franchise } : {}), namedInBrief };
}

/** Reuse a block by key/label; create a draft otherwise. Approved canonical text is never rewritten. */
export function ensureIdentityBlocks(store: ProductionStore, input: {
  productionId: string; episodeId: string; cast: StudioIdentityCast[]; style: string; settings: Array<{ key: string; name: string; description: string }>;
}): StudioIdentityState {
  const actor = { kind: "agent" as const, id: "studio-identity" };
  const snap = store.snapshot(input.productionId);
  const blocks = Object.values(snap.lockedBlocks ?? {});
  const blockFor = (kind: string, key: string, label: string) => {
    const rows = blocks.filter((block) => block.status !== "archived" && block.kind === kind)
      .sort((a, b) => (b.source?.assetIds?.length ?? 0) - (a.source?.assetIds?.length ?? 0));
    const wanted = norm(identityName(label));
    // A reference-bearing canonical identity wins over a same-named text stub or an alias.
    const referenced = rows.find((block) => (block.source?.assetIds?.length ?? 0) > 0 && norm(identityName(block.label)) === wanted);
    if (referenced) return referenced;
    return rows.find((block) => block.key.toUpperCase() === key.toUpperCase())
      ?? rows.find((block) => norm(block.label) === norm(label))
      ?? rows.find((block) => {
        const want = key.toUpperCase().split("_").filter((token) => token.length >= 4);
        const have = new Set(block.key.toUpperCase().split("_"));
        return want.length > 0 && want.every((token) => have.has(token));
      })
      ?? rows.find((block) => norm(identityName(block.label)) === wanted)
      ?? rows.find((block) => block.aliases.some((alias) => norm(identityName(alias)) === wanted));
  };
  const cast = input.cast.map((row) => {
    const existing = blockFor("CHARACTER", row.key, row.name);
    const traits = studioCharacterTraits(row.libraryId ?? (row.key === "BUTTERS_STOTCH" ? "butters-stotch" : undefined));
    if (existing) {
      if (!existing.characterTraits && traits) store.recordLockedBlock(input.productionId, {
        id: existing.id, kind: "CHARACTER", key: existing.key, label: existing.label, text: existing.text,
        aliases: existing.aliases, status: existing.status, characterTraits: traits,
      }, actor, `studio:block:${existing.id}:character-traits`);
      return { ...row, blockId: existing.id };
    }
    const created = store.recordLockedBlock(input.productionId, {
      kind: "CHARACTER", key: row.key, label: row.name, text: row.description, characterTraits: traits,
      source: { method: "text", ...(row.libraryId ? { promptVersion: `character-library:${row.libraryId}` } : {}), episodeId: input.episodeId },
    }, actor, `studio:block:${row.key}:v1`).lockedBlocks;
    const block = Object.values(created).find((item) => item.kind === "CHARACTER" && item.key === row.key)!;
    return { ...row, blockId: block.id };
  });
  // A production with several places has no implicit default: marking one would inject that room
  // into every scene whose location has no block of its own. A single place needs no flag at all.
  const hasDefaultSetting = blocks.some((block) => block.kind === "SETTING" && block.isDefault);
  const settings = input.settings.map((row) => {
    const existing = blockFor("SETTING", row.key, row.name);
    if (existing) return { ...row, blockId: existing.id };
    const created = store.recordLockedBlock(input.productionId, {
      kind: "SETTING", key: row.key, label: row.name, text: row.description,
      isDefault: input.settings.length === 1 && !hasDefaultSetting,
      source: { method: "text", episodeId: input.episodeId },
    }, actor, `studio:block:${row.key}:v1`).lockedBlocks;
    const block = Object.values(created).find((item) => item.kind === "SETTING" && item.key === row.key)!;
    return { ...row, blockId: block.id };
  });
  const existingStyle = blocks.find((block) => block.kind === "STYLE" && !!block.text?.trim());
  if (!existingStyle && input.style) {
    store.recordLockedBlock(input.productionId, {
      kind: "STYLE", key: "STUDIO_STYLE", label: `${input.style} house style`, text: input.style, isDefault: true,
      source: { method: "text" },
    }, actor, "studio:block:STUDIO_STYLE:v1");
  }
  const after = store.snapshot(input.productionId);
  const all = Object.values(after.lockedBlocks ?? {});
  const relevant = all.filter((block) => block.kind === "STYLE" || cast.some((row) => row.blockId === block.id) || settings.some((row) => row.blockId === block.id));
  const approved = relevant.filter((block) => block.status === "approved").length;
  return {
    ...(input.cast.length ? {} : {}),
    productionTitle: after.production.title,
    style: input.style,
    cast, settings,
    approval: relevant.length && approved === relevant.length ? "approved" : approved ? "partly-approved" : "draft",
  };
}

/** Typed identities for one segment; the composer injects exactly these blocks. */
function studioCharacterTraits(libraryId?: string): import("./production-types.ts").LockedCharacterTraits | undefined {
  const traits: Record<string, import("./production-types.ts").LockedCharacterTraits> = {
    "kenny-mccormick": { hatShape: "no separate hat", hatColors: "none", hood: "up", outerwear: "parka", outerwearColor: "orange", mittenColor: "brown", hairVisibility: "hidden" },
    "kyle-broflovski": { hatShape: "earflap hat", hatColors: "green", hood: "down", outerwear: "jacket", outerwearColor: "orange", mittenColor: "green", hairVisibility: "hidden" },
    "stan-marsh": { hatShape: "pom-pom beanie", hatColors: "blue with red trim and pom-pom", hood: "none", outerwear: "jacket", outerwearColor: "brown", mittenColor: "red", hairVisibility: "hidden" },
    "butters-stotch": { hatShape: "none", hatColors: "none", hood: "none", outerwear: "jacket", outerwearColor: "aqua", hairVisibility: "visible blond tuft" },
    "eric-cartman": { hatShape: "pom-pom beanie", hatColors: "blue with yellow trim and pom-pom", hood: "none", outerwear: "jacket", outerwearColor: "red", mittenColor: "yellow", hairVisibility: "hidden" },
  };
  return libraryId ? traits[libraryId] : undefined;
}

export function segmentIdentities(scene: { characters: string[]; location?: string; environmentKey?: string; environmentZone?: string },
  identity: StudioIdentityState, explicit?: { key: string }) {
  const castKeys = new Set(identity.cast.map((row) => row.key));
  const characters = [...new Set(scene.characters.map((key) => key.toUpperCase()))].filter((key) => castKeys.has(key));
  // A structured environmentKey is authoritative: the scene was already bound to one designed
  // SETTING (possibly an accepted optional variant/zone). Text matching is only the fallback for
  // legacy scenes that carry no structured binding.
  const setting = explicit
    ?? (scene.environmentKey
      ? identity.settings.find((row) => row.key === scene.environmentKey || row.blockId === scene.environmentKey)
      : undefined)
    ?? identity.settings.find((row) => scene.location && row.name.toLowerCase() === scene.location.toLowerCase())
    ?? (identity.settings.length === 1 ? identity.settings[0] : undefined);
  return {
    characters,
    ...(setting?.key ? { setting: setting.key } : {}),
    style: "STUDIO_STYLE",
  };
}
