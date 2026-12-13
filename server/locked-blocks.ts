// Locked Block Protocol — the native, deterministic identity layer for production prompts.
//
// In pure T2V there is no image conditioning, so consistency is a property of the prompt text:
// the same canonical words in every segment, joined to one shared inference. This module owns
// that text. It never writes creative action or dialogue; it resolves the production's canonical
// blocks, strips any copies an LLM produced, and injects the registry's bytes in a stable order.
//
// The registry itself lives in the Production Engine snapshot (server/production-store.ts),
// next to the assets it was transcribed from. This module is pure: no I/O, no Runner, no HTTP.
import { createHash } from "node:crypto";
import { InputError } from "./input-error.ts";
import { auditWindow } from "./pacing.ts";
import { auditVisualStyle, styleConflictMessage, type StyleAudit } from "./visual-style.ts";
import {
  type Asset,
  type LockedBlock,
  type LockedBlockKind,
  type LockedBlockStale,
  type LockedBlockStatus,
  type ProductionSnapshot,
} from "./production-types.ts";

export const LOCKED_BLOCK_PROTOCOL_VERSION = "lbp-v1";
/** Fixed prefix order. The text encoder attends positionally; a shuffled prefix is a new prompt. */
export const LOCKED_BLOCK_ORDER: readonly LockedBlockKind[] = ["STYLE", "SETTING", "CHARACTER", "PROP", "VOICE", "CAMERA"];
const KIND_RANK = new Map(LOCKED_BLOCK_ORDER.map((kind, index) => [kind, index]));
/** Never stage more named subjects than a short H3 window can actually carry. */
export const MAX_SEGMENT_CHARACTERS = 4;

const STOP_ALIASES = new Set([
  "included", "robe", "head", "model", "character", "sheet", "turnaround", "reference", "costume",
  "variant", "new", "old", "the", "and", "with", "for", "base", "front", "back", "side", "yellow",
  "suite", "master", "asset", "character", "location", "prop", "background", "scene", "final",
  "hotel", "display", "service", "room", "floor", "wall", "door",
]);

export const blockHash = (text: string) => createHash("sha256").update(String(text ?? "")).digest("hex");
export const slug = (value: string) => String(value ?? "")
  .normalize("NFKD").replace(/['\u2019]/g, "")
  .replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();

export function blockIdFor(kind: LockedBlockKind, key: string, variant?: string) {
  const base = `lb-${kind.toLowerCase()}-${slug(key) || "block"}`;
  return variant ? `${base}--${slug(variant)}` : base;
}

/**
 * Aliases are explicit authoring aids, never tokens harvested from a filename. A shared word
 * like "akari" or "control" must never make Yumi or a bathroom panel match an unrelated window.
 */
function explicitAliases(label: string, key: string, aliases?: string[]): string[] {
  return [...new Set([...(aliases ?? []), key.replace(/_/g, " "), label].map((item) => item.trim()).filter(Boolean))];
}

/** The writer-facing contract. Riverfield, not the LLM, owns the identity bytes. */
export const LOCKED_BLOCK_RULES: readonly string[] = [
  "IDENTITY IS LOCKED AND OUTSIDE YOUR CONTROL.",
  "Riverfield keeps a production-scoped registry of canonical identity blocks: STYLE, CHARACTERS, SETTING, PROPS, VOICES and CAMERA.",
  "When a canonical block is supplied with the request, treat it as immutable. Never rewrite, shorten, reorder, paraphrase, translate or regenerate it, and do not copy it into your answer unless the request explicitly shows it as the draft.",
  "Write only the variable scene content: action beats, dialogue, delivery, reactions, camera decisions and sound. Keep every named character, setting and prop that the request supplies.",
  "Riverfield removes any block copy an LLM produced and injects the registry's exact bytes after the rewrite. A paraphrased identity is a different character.",
  "If the request names a character, setting or prop that has no canonical block, say so in one short line. Never invent a canonical description from a filename, a costume name or your own memory.",
  "Bind identities explicitly per window: on-screen characters, off-screen speakers, named-but-absent mentions and real props are different roles. A new recurring identity is declared with its own key and description, never mapped onto a similar existing name.",
  "A pure T2V request has no image, endpoint, video or reference-audio conditioning. Do not add one, and do not suggest switching to Ref2VA to improve consistency.",
];
export const LOCKED_BLOCK_MARKER_START = "<!-- RIVERFIELD LOCKED BLOCKS: generated from server/locked-blocks.ts -->";
export const LOCKED_BLOCK_MARKER_END = "<!-- /RIVERFIELD LOCKED BLOCKS -->";
export function lockedBlockPrompt() {
  return [LOCKED_BLOCK_MARKER_START, ...LOCKED_BLOCK_RULES.map((rule) => `- ${rule}`), LOCKED_BLOCK_MARKER_END].join("\n");
}

export type LockedBlockInput = {
  id?: string;
  kind: LockedBlockKind;
  key?: string;
  label: string;
  aliases?: string[];
  text: string;
  entityKind?: string;
  zones?: string[];
  fixtures?: string[];
  critical?: boolean;
  optional?: boolean;
  variantOf?: string;
  isDefault?: boolean;
  status?: LockedBlockStatus;
  source?: Partial<LockedBlock["source"]>;
  characterTraits?: LockedBlock["characterTraits"];
};

export function makeLockedBlock(productionId: string, input: LockedBlockInput, actor: { kind?: string; id?: string } = {}, at = new Date().toISOString()): LockedBlock {
  const text = withIdentityPrefix(input.kind, String(input.key ?? input.label ?? "").trim().toUpperCase().replace(/\s+/g, "_"), normalizeBlockText(input.text));
  if (!text) throw new InputError("A locked block needs canonical text.");
  if (text.length > 6000) throw new InputError("A locked block is limited to 6000 characters.");
  const label = String(input.label ?? "").trim();
  if (!label) throw new InputError("A locked block needs a label.");
  const key = String(input.key ?? label).trim().toUpperCase().replace(/\s+/g, "_") || label.toUpperCase();
  const id = input.id || blockIdFor(input.kind, key, input.variantOf);
  return {
    id, productionId, kind: input.kind, key, label,
    aliases: explicitAliases(label, key, input.aliases),
    ...(input.entityKind ? { entityKind: input.entityKind } : {}),
    ...(input.zones?.length ? { zones: [...input.zones] } : {}),
    ...(input.fixtures?.length ? { fixtures: [...input.fixtures] } : {}),
    ...(input.critical ? { critical: true } : {}),
    ...(input.optional ? { optional: true } : {}),
    text, hash: blockHash(text), version: 1,
    ...(input.kind === "CHARACTER" && input.characterTraits ? { characterTraits: input.characterTraits } : {}),
    status: input.status ?? "draft",
    ...(input.variantOf ? { variantOf: input.variantOf } : {}),
    ...(input.isDefault ? { isDefault: true } : {}),
    source: {
      method: input.source?.method ?? "text",
      assetIds: [...new Set(input.source?.assetIds ?? [])],
      assetHashes: { ...(input.source?.assetHashes ?? {}) },
      ...(input.source?.analysisVersion ? { analysisVersion: input.source.analysisVersion } : {}),
      ...(input.source?.model ? { model: input.source.model } : {}),
      ...(input.source?.observationId ? { observationId: input.source.observationId } : {}),
      ...(input.source?.promptVersion ? { promptVersion: input.source.promptVersion } : {}),
      ...(input.source?.sceneId ? { sceneId: input.source.sceneId } : {}),
      ...(input.source?.episodeId ? { episodeId: input.source.episodeId } : {}),
      ...(input.source?.authority ? { authority: input.source.authority } : {}),
      ...(input.source?.referenceRole ? { referenceRole: input.source.referenceRole } : {}),
      ...(input.source?.referenceView ? { referenceView: input.source.referenceView } : {}),
      ...(input.source?.designIntent ? { designIntent: input.source.designIntent } : {}),
      ...(input.source?.requiredAttributes?.length ? { requiredAttributes: [...input.source.requiredAttributes] } : {}),
      ...(input.source?.establishedAt ? { establishedAt: input.source.establishedAt } : {}),
      ...(input.source?.observedAppearance ? { observedAppearance: input.source.observedAppearance } : {}),
    },
    createdAt: at, createdBy: actor.id ?? actor.kind ?? "system", updatedAt: at,
  };
}

function withIdentityPrefix(kind: LockedBlockKind, key: string, text: string): string {
  if (kind !== "CHARACTER" && kind !== "VOICE") return text;
  if (/^[A-Z][A-Z0-9_ .'-]{0,48}\s+—\s+/u.test(text)) return text;
  return `${key.replace(/_/g, " ")} — ${text}`;
}

export function normalizeBlockText(text: string): string {
  return String(text ?? "")
    .replace(/^(?:\s*<(?:think|analysis)>[\s\S]*?<\/(?:think|analysis)>)+\s*/i, "")
    .replace(/```[\s\S]*?```/g, (match) => match.replace(/```[a-z]*\n?|```/gi, ""))
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
}

/** A new version, never a silent edit of an approved identity. */
export function reviseLockedBlock(block: LockedBlock, patch: {
  text?: string; label?: string; aliases?: string[]; isDefault?: boolean;
  status?: LockedBlockStatus; source?: Partial<LockedBlock["source"]>;
  characterTraits?: LockedBlock["characterTraits"];
  entityKind?: string; zones?: string[]; fixtures?: string[]; critical?: boolean; optional?: boolean;
  stale?: LockedBlock["stale"] | null;
}, actor: { kind?: string; id?: string } = {}, at = new Date().toISOString()): LockedBlock {
  const text = patch.text === undefined ? block.text : withIdentityPrefix(block.kind, block.key, normalizeBlockText(patch.text));
  if (!text) throw new InputError("A locked block needs canonical text.");
  if (text.length > 6000) throw new InputError("A locked block is limited to 6000 characters.");
  const traits = block.kind === "CHARACTER" ? patch.characterTraits ?? block.characterTraits : undefined;
  const changed = text !== block.text || JSON.stringify(traits) !== JSON.stringify(block.characterTraits);
  const label = String(patch.label ?? block.label).trim() || block.label;
  return {
    ...block,
    ...(traits ? { characterTraits: traits } : {}),
    ...(patch.entityKind !== undefined ? { entityKind: patch.entityKind } : block.entityKind ? { entityKind: block.entityKind } : {}),
    ...(patch.zones !== undefined ? { zones: [...patch.zones] } : block.zones ? { zones: block.zones } : {}),
    ...(patch.fixtures !== undefined ? { fixtures: [...patch.fixtures] } : block.fixtures ? { fixtures: block.fixtures } : {}),
    ...(patch.critical !== undefined ? { critical: patch.critical } : block.critical ? { critical: true } : {}),
    ...(patch.optional !== undefined ? { optional: patch.optional } : block.optional ? { optional: true } : {}),
    ...(patch.stale === null ? { stale: undefined } : patch.stale ? { stale: patch.stale } : {}),
    label,
    text,
    hash: blockHash(text),
    version: changed ? block.version + 1 : block.version,
    aliases: explicitAliases(label, block.key, patch.aliases ?? block.aliases),
    status: patch.status ?? (changed && block.status === "approved" ? "draft" : block.status),
    ...(patch.isDefault === undefined ? {} : { isDefault: patch.isDefault }),
    source: { ...block.source, ...(patch.source ?? {}) },
    updatedAt: at,
    ...(changed ? { approvedAt: undefined, approvedBy: undefined } : {}),
  };
}

export type LockedBlockReportEntry = {
  id: string; kind: LockedBlockKind; key: string; label: string;
  hash: string; version: number; status: LockedBlockStatus;
};
export type SegmentPacingReport = {
  level: "ok" | "sparse" | "stretched" | "overfull" | "silent";
  severe: boolean;
  seconds: number;
  count: number;
  unit: "word" | "char";
  min: number;
  comfortable: number;
  max: number;
  message?: string;
};
export type LockedBlockReport = {
  protocol: typeof LOCKED_BLOCK_PROTOCOL_VERSION;
  applied: boolean;
  mode: "t2v" | "ref2va" | "image";
  productionId?: string;
  segments: Array<{
    index: number; used: LockedBlockReportEntry[]; warnings: string[]; issues: string[];
    /** SHA-256 of the exact composed prompt the renderer receives. */
    promptSha256: string;
    promptChars: number;
    /** Explicit identity binding, not a guess. */
    identities: { characters: string[]; speakers: string[]; mentioned: string[]; props: string[]; setting?: string; style?: string; camera?: string };
    pacing: SegmentPacingReport;
    style?: StyleAudit;
    novel?: LockedBlockReportEntry[];
  }>;
  warnings: string[];
  issues: string[];
  style?: StyleAudit;
  missing: Array<{ assetId: string; label: string; category: string }>;
  unapproved: string[];
  skipped?: string;
};

export type NovelIdentityInput = {
  kind: LockedBlockKind;
  key?: string;
  label: string;
  text: string;
  /** Keep the identity for the rest of the scene/episode instead of this window only. */
  recurring?: boolean;
  variantOf?: string;
};

export type LockedSelection = {
  style?: string; setting?: string; characters?: string[]; props?: string[]; voices?: string[]; camera?: string;
  /** Off-screen speakers: their VOICE identity is used, never a visible CHARACTER block. */
  speakers?: string[];
  /** Named but not present: recorded for QA and reporting, never injected visually. */
  mentioned?: string[];
  /** A new identity declared by this window, so it never maps to an unrelated existing block. */
  novel?: NovelIdentityInput[];
  /** Base block id -> variant block id/key, for an intentional alternate identity. */
  variants?: Record<string, string>;
  /** True when the caller supplied identities (even an empty object): inference is disabled. */
  explicit?: boolean;
};

const normRef = (value: string) => slug(value);

/** The identity's own name. A character is owned by its first key token ("Kuroda"); a place or
 * prop by its first distinctive label word ("Lobby", "Elevator", "Key"). */
export function blockName(block: LockedBlock): string {
  if (block.kind === "CHARACTER" || block.kind === "VOICE")
    return normRef(String(block.key ?? "").split("_")[0] ?? block.label ?? "");
  // A leading numeric token is a production number ("Suite 404 ..."), never the identity's name:
  // keeping it would name every place in the production "404" and defeat name matching.
  const words = normRef(block.label).split("-").filter((word) => word.length >= 3 && !/^\d+$/.test(word) && !STOP_ALIASES.has(word));
  return words[0] ?? normRef(String(block.key ?? "").split("_")[0] ?? block.label ?? "");
}

export type BlockRefResolution = { block?: LockedBlock; ambiguous?: LockedBlock[] };

/**
 * Resolve an identity reference by exact id, canonical key, label or the block's own name.
 * Aliases are deliberately not used: a filename token shared by two identities is not a binding.
 */
export function resolveBlockRef(blocks: LockedBlock[], ref: string): BlockRefResolution {
  const wanted = normRef(ref);
  if (!wanted) return {};
  const exact = blocks.filter((block) => block.id === ref || normRef(block.key) === wanted || normRef(block.label) === wanted);
  if (exact.length === 1) return { block: exact[0] };
  if (exact.length > 1) return { ambiguous: exact };
  const named = blocks.filter((block) => blockName(block) === wanted);
  if (named.length === 1) return { block: named[0] };
  if (named.length > 1) return { ambiguous: named };
  // An explicit place/prop/camera/style ref may use one distinctive label token ("LOBBY").
  // Characters and voices are deliberately excluded: "Akari" must not resolve to Yumi.
  const tokenMatches = blocks.filter((block) => (block.kind !== "CHARACTER" && block.kind !== "VOICE") &&
    (normRef(block.key).split("-").includes(wanted) || normRef(block.label).split("-").includes(wanted)));
  if (tokenMatches.length === 1) return { block: tokenMatches[0] };
  if (tokenMatches.length > 1) return { ambiguous: tokenMatches };
  return {};
}

/** Resolve an explicit id, key, label or canonical name to one active block. */
export function findBlock(blocks: LockedBlock[], ref: string): LockedBlock | undefined {
  return resolveBlockRef(blocks, ref).block;
}

/** Whole-word mention of a canonical name (never a substring of another name). */
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (prompt: string, alias: string) => {
  const clean = alias.trim();
  if (clean.length < 3) return false;
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(clean)}(?:$|[^\\p{L}\\p{N}])`, "iu").test(prompt);
};

const defaultBlock = (blocks: LockedBlock[], kind: LockedBlockKind) => {
  const rows = blocks.filter((block) => block.kind === kind && !block.variantOf && block.status !== "archived");
  return rows.find((block) => block.isDefault) ?? (rows.length === 1 ? rows[0] : undefined);
};

/** Head nouns that describe no particular place ("the elevator interior" vs "the interior"). */
const GENERIC_PLACE_HEADS = new Set([
  "interior", "exterior", "space", "area", "place", "environment", "location", "main", "master",
]);

/**
 * The distinctive name of a place: its final meaningful label word ("Suite 404 Late Night Diner
 * Master" names a "Diner"). A generic modifier ("Late", "Night") or a shared production number is
 * never a name, so ordinary prose cannot pull in an unrelated room.
 */
function placeName(block: LockedBlock): string {
  const words = normRef(block.label).split("-")
    .filter((word) => word.length >= 3 && !/^\d+$/.test(word) && !STOP_ALIASES.has(word) && !GENERIC_PLACE_HEADS.has(word));
  return words.at(-1) ?? blockName(block);
}

/**
 * Conservative fallback when a caller supplies no typed bindings. It matches only the block's
 * own canonical name (or its full label/key), never a shared filename token. A character named
 * Akari therefore never pulls in "Yumi Akari Friend Character Sheet"; a prompt saying "control
 * room" never pulls in "Bathroom Toilet Control Prop".
 */
export function inferSelection(prompt: string, blocks: LockedBlock[]): LockedSelection {
  const text = String(prompt ?? "");
  const active = (kind: LockedBlockKind) => blocks.filter((block) => block.kind === kind && !block.variantOf && block.status !== "archived");
  const characters = active("CHARACTER").filter((block) => mentions(text, blockName(block))).map((block) => block.id);
  const props = active("PROP").filter((block) => {
    const label = normRef(block.label);
    const singleWord = !label.includes("-");
    return (singleWord && mentions(text, block.label)) || mentions(text, String(block.label).replace(/[-_]+/g, " "));
  }).map((block) => block.id);
  const setting = active("SETTING").find((block) => mentions(text, placeName(block)) || mentions(text, block.label))?.id
    ?? defaultBlock(blocks, "SETTING")?.id;
  const style = defaultBlock(blocks, "STYLE")?.id;
  const camera = defaultBlock(blocks, "CAMERA")?.id;
  const voices = blocks.filter((block) => block.kind === "VOICE" && !block.variantOf && block.status !== "archived" &&
    characters.includes(block.variantOf ?? "")).map((block) => block.id);
  return {
    ...(style ? { style } : {}), ...(setting ? { setting } : {}),
    characters, props, voices, ...(camera ? { camera } : {}),
  };
}

export function emptyReport(extra: Partial<LockedBlockReport> = {}): LockedBlockReport {
  return { protocol: LOCKED_BLOCK_PROTOCOL_VERSION, applied: false, mode: "t2v", segments: [], warnings: [], issues: [], missing: [], unapproved: [], ...extra };
}

export type BlockScope = { sceneId?: string; episodeId?: string };

export function activeBlocks(snapshot: ProductionSnapshot, scope?: BlockScope): LockedBlock[] {
  return Object.values(snapshot.lockedBlocks ?? {}).filter((block) => {
    if (block.status === "archived") return false;
    // A newly introduced identity belongs to the scene/episode that introduced it. It is never
    // silently applied to a different scene of the same production.
    if (scope?.sceneId && block.source?.sceneId && block.source.sceneId !== scope.sceneId) return false;
    if (scope?.episodeId && block.source?.episodeId && block.source.episodeId !== scope.episodeId) return false;
    return true;
  }).sort((a, b) => (KIND_RANK.get(a.kind) ?? 9) - (KIND_RANK.get(b.kind) ?? 9) || a.key.localeCompare(b.key));
}

function pickVariant(blocks: LockedBlock[], baseId: string, variant?: string): LockedBlock | undefined {
  if (!variant) return undefined;
  return blocks.find((block) => block.variantOf === baseId && (block.id === variant || block.key === variant || slug(block.label) === slug(variant)));
}

export type ResolvedSelection = {
  used: LockedBlock[];
  /** Bindings the caller named that do not resolve: never silently dropped or guessed. */
  unresolved: Array<{ field: string; ref: string; reason: "unknown" | "ambiguous" }>;
  /** Resolved ids for identities that are named but not staged (off-screen or mentioned). */
  mentioned: string[];
  speakers: string[];
};

function resolveUsed(blocks: LockedBlock[], selection: LockedSelection): ResolvedSelection {
  const used: LockedBlock[] = [];
  const unresolved: ResolvedSelection["unresolved"] = [];
  const mentioned: string[] = [];
  const speakers: string[] = [];
  const push = (block: LockedBlock | undefined) => { if (block && !used.some((item) => item.id === block.id)) used.push(block); };
  const resolve = (field: string, ref: string, { inject = true }: { inject?: boolean } = {}) => {
    const result = resolveBlockRef(blocks, ref);
    if (!result.block) {
      unresolved.push({ field, ref, reason: result.ambiguous ? "ambiguous" : "unknown" });
      return undefined;
    }
    if (inject) push(result.block);
    return result.block;
  };

  if (selection.style) resolve("style", selection.style); else push(defaultBlock(blocks, "STYLE"));
  if (selection.setting) resolve("setting", selection.setting); else push(defaultBlock(blocks, "SETTING"));

  // New identities are part of the cast: inject the block that was declared for this window.
  for (const novel of selection.novel ?? []) resolve("novel", novel.key ?? novel.label);

  for (const ref of [...new Set(selection.characters ?? [])].sort()) {
    const base = resolve("characters", ref, { inject: false });
    if (!base) continue;
    push(pickVariant(blocks, base.id, selection.variants?.[base.id]) ?? base);
  }
  // Off-screen speakers have a voice identity but no visible body in this window.
  for (const ref of [...new Set(selection.speakers ?? [])].sort()) {
    const base = resolve("speakers", ref, { inject: false });
    if (!base) continue;
    speakers.push(base.id);
    for (const voice of blocks.filter((block) => block.kind === "VOICE" && block.variantOf === base.id)) push(voice);
  }
  for (const ref of [...new Set(selection.mentioned ?? [])].sort()) {
    const base = resolve("mentioned", ref, { inject: false });
    if (base) mentioned.push(base.id);
  }
  for (const ref of [...new Set(selection.props ?? [])].sort()) resolve("props", ref);
  for (const ref of [...new Set(selection.voices ?? [])].sort()) resolve("voices", ref);
  if (selection.camera) resolve("camera", selection.camera); else push(defaultBlock(blocks, "CAMERA"));
  return {
    used: used.sort((a, b) => (KIND_RANK.get(a.kind) ?? 9) - (KIND_RANK.get(b.kind) ?? 9) || a.key.localeCompare(b.key)),
    unresolved, mentioned, speakers,
  };
}

export function blockLine(block: LockedBlock): string {
  switch (block.kind) {
    case "STYLE": return `STYLE, fixed: ${block.text}`;
    case "SETTING": return `SETTING, fixed: ${block.text}`;
    case "CHARACTER": return block.text;
    case "PROP": return `PROP, fixed: ${block.text}`;
    case "VOICE": return block.text;
    case "CAMERA": return `CAMERA: ${block.text}`;
  }
}

function blockSection(blocks: LockedBlock[]): string {
  const lines: string[] = [];
  const style = blocks.find((block) => block.kind === "STYLE");
  if (style) lines.push(blockLine(style));
  const setting = blocks.find((block) => block.kind === "SETTING");
  if (setting) lines.push(blockLine(setting));
  const characters = blocks.filter((block) => block.kind === "CHARACTER");
  if (characters.length) lines.push(`CHARACTERS, fixed: ${characters.map((block) => block.text).join(" ")}`);
  const props = blocks.filter((block) => block.kind === "PROP");
  if (props.length) lines.push(`PROP, fixed: ${props.map((block) => block.text).join(" ")}`);
  const voices = blocks.filter((block) => block.kind === "VOICE");
  if (voices.length) lines.push(`VOICES, fixed: ${voices.map((block) => block.text).join(" ")}`);
  const camera = blocks.find((block) => block.kind === "CAMERA");
  if (camera) lines.push(blockLine(camera));
  return lines.join("\n");
}

const BLOCK_LINE = /^\s*(?:(?:STYLE|SETTING|CHARACTERS|PROPS?|VOICES?)\s*,\s*(?:fixed|new)\s*:|CAMERA\s*:)[^\n]*$/gim;
const PSEUDO_TAG_LINE = /^\s*<[A-Z][A-Z0-9 _:<>-]*>[^\n]*$/gm;

/** Remove every known block (and block-like line) before Riverfield injects the canonical set. */
export function stripLockedBlocks(variable: string, blocks: LockedBlock[]): string {
  let text = String(variable ?? "");
  for (const block of blocks) {
    const bare = block.text;
    if (!bare) continue;
    text = text.split(bare).join(" ");
    const line = blockLine(block);
    if (line !== bare) text = text.split(line).join(" ");
  }
  text = text.replace(BLOCK_LINE, "").replace(PSEUDO_TAG_LINE, "");
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Insert the canonical prefix after the shot header so the model still receives a valid
 * integrated_multimodal_description. A bare prompt is wrapped in that field first.
 */
function insertPrefix(variable: string, prefix: string, seconds?: number): string {
  const text = String(variable ?? "").trim();
  const field = /integrated_multimodal_description:\s*([\s\S]*)/i.exec(text);
  const timedShot = /^\s*(\[Shot\s+1\]\s*[0-9.:–-]+\s*(?:seconds?|s)\.)[ \t]*([\s\S]*)$/i;
  if (!field) {
    // A hand-written prompt may start directly with its shot header, without the field label.
    // Keep that exact header, then the canonical prefix, then the rest of the scene. The timed
    // shot header is a separate line even when the writer put the action on the same line.
    const leading = timedShot.exec(text);
    if (leading) {
      const rest = leading[2].trim();
      return `integrated_multimodal_description:\n${leading[1]}${rest ? `\n${prefix}\n${rest}` : `\n${prefix}`}`.trim();
    }
    const plain = /^\s*(\[Shot\s+1\][^\n]*)\r?\n?/i.exec(text);
    if (plain) {
      const rest = text.slice(plain[0].length).trim();
      return `integrated_multimodal_description:\n${plain[1]}\n${prefix}${rest ? `\n${rest}` : ""}`.trim();
    }
    const shot = seconds ? `[Shot 1] 0–${Number(seconds).toFixed(2)} seconds.` : "[Shot 1]";
    return `integrated_multimodal_description:\n${shot}\n${prefix}\n${text}`.trim();
  }
  const head = "integrated_multimodal_description:";
  const preamble = text.slice(0, field.index).trim();
  const body = (field[1] ?? "").replace(/^(\s*\[Shot\s+1\]\s*[0-9.:–-]+\s*(?:seconds?|s)\.)[ \t]+(\S)/i, "$1\n$2");
  const lines = body.split(/\r?\n/);
  const shotLine = lines.findIndex((line) => /\[Shot\s+1\]/i.test(line));
  if (shotLine >= 0) {
    // Native writers often put the whole description on one line. Insert the canonical blocks
    // directly after the [Shot 1] header, keeping the writer's opening sentence after them.
    const line = lines[shotLine];
    const at = line.search(/\[Shot\s+1\]/i);
    const header = /\[Shot\s+1\]/i.exec(line)![0];
    const rest = line.slice(at + header.length).replace(/^[\s.:–-]+/, "").trim();
    const before = lines.slice(0, shotLine).join("\n").trimEnd();
    const after = lines.slice(shotLine + 1).join("\n").trimStart();
    return `${preamble ? `${preamble}\n` : ""}${head}\n${before ? `${before}\n` : ""}${header}\n${prefix}${rest ? `\n${rest}` : ""}${after ? `\n${after}` : ""}`.trim();
  }
  let insertAt = 0;
  for (const [index, line] of lines.entries()) {
    if (/^\s*\[Shot\s+1\]/i.test(line)) { insertAt = index + 1; break; }
    if (/^\s*\[Shot\s+\d+\]/i.test(line)) { insertAt = index; break; }
  }
  if (!insertAt) {
    // Keep a leading blank line readable, then the prefix before the first shot.
    while (insertAt < lines.length && !lines[insertAt].trim()) insertAt += 1;
  }
  const before = lines.slice(0, insertAt).join("\n").trimEnd();
  const after = lines.slice(insertAt).join("\n").trimStart();
  return `${preamble ? `${preamble}\n` : ""}${head}\n${before ? `${before}\n` : ""}${prefix}${after ? `\n${after}` : ""}`.trim();
}

export type ComposeResult = {
  prompt: string;
  used: LockedBlock[];
  warnings: string[];
  issues: string[];
  unresolved: ResolvedSelection["unresolved"];
  mentioned: string[];
  speakers: string[];
  novel: LockedBlock[];
};

export function composeLockedPrompt(input: {
  variable: string;
  blocks: LockedBlock[];
  selection?: LockedSelection;
  seconds?: number;
  /** Owning production, used to give a declared novel identity a stable scope. */
  productionId?: string;
  /** A caller that already selected a variant per base block. */
  variants?: Record<string, string>;
}): ComposeResult {
  const inferred = input.selection === undefined;
  const selection: LockedSelection = { ...(input.selection ?? inferSelection(input.variable, input.blocks)), ...(input.variants ? { variants: input.variants } : {}) };
  const productionId = input.productionId ?? input.blocks[0]?.productionId ?? "";
  const novel = (selection.novel ?? []).map((identity) => makeLockedBlock(productionId, {
    kind: identity.kind, key: identity.key, label: identity.label, text: identity.text,
    ...(identity.variantOf ? { variantOf: identity.variantOf } : {}),
    source: { method: "text" },
  }, { kind: "system", id: "novel-identity" }));
  const blocks = [...input.blocks];
  for (const block of novel) if (!blocks.some((item) => item.id === block.id)) blocks.push(block);
  const resolved = resolveUsed(blocks, selection);
  const used = resolved.used;
  const warnings: string[] = [];
  const issues: string[] = [];
  if (!used.length && !resolved.unresolved.length) return { prompt: String(input.variable ?? "").trim(), used, warnings, issues,
    unresolved: [], mentioned: [], speakers: [], novel: [] };
  for (const binding of resolved.unresolved) {
    issues.push(binding.reason === "ambiguous"
      ? `${binding.field} binding "${binding.ref}" is ambiguous: name the exact block id or key.`
      : `${binding.field} binding "${binding.ref}" does not name a canonical block. Declare it with identities.novel for a new recurring identity, or add a locked block.`);
  }
  if (inferred) warnings.push("No explicit identities were supplied for this window; Riverfield used conservative canonical-name inference. Add identities for exact casting.");
  const characters = used.filter((block) => block.kind === "CHARACTER");
  if (characters.length > MAX_SEGMENT_CHARACTERS)
    warnings.push(`${characters.length} named characters in one window; ${MAX_SEGMENT_CHARACTERS} is the practical limit for a short shot.`);
  for (const block of used) {
    if (block.status === "stale") issues.push(`Block ${block.key} (${block.id}) is stale; re-analyse its source asset or approve the new text.`);
    if (block.status === "draft") warnings.push(`Block ${block.key} is a draft, not yet approved.`);
    if (block.hash !== blockHash(block.text)) issues.push(`Block ${block.key} hash does not match its text.`);
  }
  const variable = stripLockedBlocks(input.variable, blocks);
  const prefix = blockSection(used);
  const prompt = insertPrefix(variable, prefix, input.seconds);
  issues.push(...validateComposedPrompt(prompt, used));
  if (prompt.length > 12000)
    issues.push(`The composed prompt is ${prompt.length} characters, over the native 12,000-character per-window limit. Shorten a block or split the shot.`);
  return { prompt, used, warnings, issues, unresolved: resolved.unresolved, mentioned: resolved.mentioned, speakers: resolved.speakers, novel };
}

/** Verify the immutable bytes are present, in order, and once. */
export function validateComposedPrompt(prompt: string, used: LockedBlock[]): string[] {
  const issues: string[] = [];
  const text = String(prompt ?? "");
  let cursor = -1;
  for (const block of used) {
    const at = text.indexOf(block.text);
    if (at < 0) { issues.push(`Block ${block.key} (${block.kind}) is missing from the final prompt.`); continue; }
    if (text.indexOf(block.text, at + block.text.length) >= 0)
      issues.push(`Block ${block.key} (${block.kind}) appears more than once; the writer paraphrased or duplicated it.`);
    if (at < cursor) issues.push(`Block ${block.key} (${block.kind}) is out of the canonical order.`);
    cursor = at;
  }
  return issues;
}

/** Compare recorded source hashes with the assets now in the production. */
export function blockStaleness(block: LockedBlock, assets: Record<string, Asset>, actual?: Record<string, string | null>): LockedBlockStale | null {
  if (!block.source.assetIds.length) return null;
  const expected: Record<string, string> = {};
  const observed: Record<string, string | null> = {};
  const changed: string[] = [];
  for (const assetId of block.source.assetIds) {
    const wanted = block.source.assetHashes[assetId];
    const asset = assets[assetId];
    const now = actual && assetId in actual ? actual[assetId] : asset?.hash ?? null;
    expected[assetId] = wanted ?? "";
    observed[assetId] = now;
    // An empty expected hash is unknown provenance, not evidence that the image changed. Every
    // attach path records the real hash, so a genuinely replaced file still compares unequal.
    if (wanted && now !== wanted) changed.push(assetId);
  }
  if (!changed.length) return null;
  const removed = changed.filter((id) => !assets[id]);
  return {
    at: new Date().toISOString(),
    reason: removed.length ? `source asset removed: ${removed.join(", ")}` : `source asset changed: ${changed.join(", ")}`,
    assetIds: changed, expected, actual: observed,
  };
}

export function staleOverlay(blocks: LockedBlock[], assets: Record<string, Asset>, actual?: Record<string, string | null>): LockedBlock[] {
  return blocks.map((block) => {
    if (block.status === "archived") return block;
    const stale = blockStaleness(block, assets, actual);
    return stale ? { ...block, status: "stale" as const, stale } : block;
  });
}

export function isPureT2V(values: Record<string, unknown>): boolean {
  return values.pure_t2v === true || values.pure_t2v === "true"
    || values.t2v === true || values.t2v === "true" || values.conditioning === "t2v" || values.mode === "t2v";
}

/** Pure T2V means no reference conditioning at all. Assets stay semantic sources, never files. */
export function enforcePureT2V(app: { id: string; inputs: Array<{ id: string; type: string }> }, values: Record<string, unknown>): Record<string, unknown> {
  if (String(values.flex_mode ?? "") === "ref2va")
    throw new InputError("Pure T2V forbids Ref2VA. Use Ref2VA only when the user explicitly asks for image references.", [{ code: "T2V_CONDITIONING", field: "flex_mode", message: "ref2va conditions on images" }]);
  const fileSlots = app.inputs.filter((input) => ["image", "video", "audio"].includes(input.type));
  for (const input of fileSlots) if (values[input.id] !== undefined)
    throw new InputError(`Pure T2V forbids the ${input.id} conditioning slot. Assets are read for their description, not attached to the render.`, [{ code: "T2V_CONDITIONING", field: input.id, message: "reference media is not allowed in pure T2V" }]);
  let spec: any; const raw = values.segment_windows;
  if (raw !== undefined) {
    try { spec = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { spec = undefined; }
    if (spec && Array.isArray(spec.windows)) {
      for (const [index, window] of spec.windows.entries()) {
        if (!window || typeof window !== "object") continue;
        for (const key of ["images", "audios", "videos"]) if (Array.isArray(window[key]) && window[key].length)
          throw new InputError(`Segment ${index + 1}: pure T2V forbids the ${key} conditioning list.`, [{ code: "T2V_CONDITIONING", field: `segment_windows.windows.${index}.${key}`, message: "no reference media in pure T2V" }]);
        for (const key of ["first_frame", "last_frame"]) if (window[key] !== undefined && window[key] !== null)
          throw new InputError(`Segment ${index + 1}: pure T2V forbids ${key}. Leave both endpoints empty.`, [{ code: "T2V_CONDITIONING", field: `segment_windows.windows.${index}.${key}`, message: "no endpoint conditioning" }]);
      }
      if (Array.isArray(spec.videos) && spec.videos.length) throw new InputError("Pure T2V forbids reference videos.");
      if (Array.isArray(spec.audios) && spec.audios.length) throw new InputError("Pure T2V forbids standalone reference audio.");
    }
  }
  return { ...values, flex_mode: "fl2va", t2v: true };
}

export type LockedRunInput = {
  app: { id: string; section?: string; inputs: Array<{ id: string; type: string }> };
  values: Record<string, unknown>;
  snapshot: ProductionSnapshot;
  /** Current on-disk hashes, when the caller already computed them. */
  assetHashes?: Record<string, string | null>;
  allowStale?: boolean;
  /** Report a style conflict without throwing (preflight/preview only). */
  allowStyleConflict?: boolean;
  /** Explicit per-window selection from the UI, keyed by segment index. */
  selections?: Record<number, LockedSelection>;
  variants?: Record<string, string>;
};

function selectionFor(value: unknown): LockedSelection | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const list = (key: string) => Array.isArray(raw[key]) ? (raw[key] as unknown[]).map(String) : undefined;
  const scalar = (key: string) => raw[key] === undefined || raw[key] === null ? undefined : String(raw[key]);
  const novel = Array.isArray(raw.novel) ? (raw.novel as unknown[]).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const kind = String(item.kind ?? "").toUpperCase();
    if (!["STYLE", "SETTING", "CHARACTER", "PROP", "VOICE", "CAMERA"].includes(kind)) return [];
    const label = String(item.label ?? "").trim();
    const text = String(item.text ?? "").trim();
    if (!label || !text) return [];
    return [{ kind: kind as LockedBlockKind, label, text,
      ...(item.key ? { key: String(item.key) } : {}), ...(item.recurring === true ? { recurring: true } : {}),
      ...(item.variantOf ? { variantOf: String(item.variantOf) } : {}) }];
  }) : [];
  return {
    explicit: true,
    ...(scalar("style") ? { style: scalar("style") } : {}), ...(scalar("setting") ? { setting: scalar("setting") } : {}),
    ...(scalar("camera") ? { camera: scalar("camera") } : {}),
    ...(list("characters") ? { characters: list("characters") } : {}),
    ...(list("speakers") ? { speakers: list("speakers") } : {}),
    ...(list("mentioned") ? { mentioned: list("mentioned") } : {}),
    ...(list("props") ? { props: list("props") } : {}),
    ...(list("voices") ? { voices: list("voices") } : {}),
    ...(novel.length ? { novel } : {}),
    ...(raw.variants && typeof raw.variants === "object" && !Array.isArray(raw.variants) ? { variants: raw.variants as Record<string, string> } : {}),
  };
}

function supportsLockedBlocks(app: LockedRunInput["app"]): boolean {
  if (app.section && app.section !== "video") return false;
  if (app.inputs.some((input) => input.id === "segment_windows" || input.id === "global_prompt")) return true;
  const hasPrompt = app.inputs.some((input) => input.id === "prompt");
  const hasMedia = app.inputs.some((input) => ["image", "video", "audio"].includes(input.type));
  return hasPrompt && !hasMedia;
}

/**
 * Resolve and inject the production's canonical blocks into one render request.
 *
 * The function is idempotent: any copy of a block an LLM wrote is removed first, then the
 * registry's exact text is inserted. That makes it safe to call before and after enhancement.
 */
export function applyLockedBlocks(input: LockedRunInput): { values: Record<string, unknown>; report: LockedBlockReport } {
  const { app, snapshot } = input;
  const productionId = String(input.values.production_id ?? "").trim();
  if (!productionId) return { values: input.values, report: emptyReport({ skipped: "no production_id" }) };
  if (String(input.values.locked_blocks_policy ?? "") === "off")
    return { values: input.values, report: emptyReport({ productionId, skipped: "locked_blocks_policy=off",
      warnings: ["Locked identity injection is explicitly disabled by locked_blocks_policy=off."] }) };
  if (productionId !== snapshot.production.id) throw new InputError("production_id does not match the loaded production.");
  if (!supportsLockedBlocks(app)) return { values: input.values, report: emptyReport({ productionId, skipped: "unsupported app" }) };
  const mode = String(input.values.flex_mode ?? "") === "ref2va" ? "ref2va" : "t2v";
  if (mode === "ref2va")
    return { values: input.values, report: emptyReport({ productionId, mode: "ref2va", skipped: "image-conditioned rendering uses its references; the registry still feeds the writer" }) };
  const sceneId = String(input.values.production_scene_id ?? "").trim() || undefined;
  const episodeId = String(input.values.production_episode_id ?? "").trim() || undefined;
  const blocks = staleOverlay(activeBlocks(snapshot, { sceneId, episodeId }), snapshot.assets, input.assetHashes);
  if (!blocks.length) {
    const empty = emptyReport({ productionId, skipped: "no locked blocks" });
    empty.missing = missingIdentities(input.values, snapshot, blocks);
    if (empty.missing.length) empty.warnings.push(`No locked block exists for: ${empty.missing.map((item) => item.label).join(", ")}. The automatic initialization uses the native observer when policy is auto.`);
    else if (Object.values(snapshot.assets ?? {}).some((asset) => /^(characters|environments|props|style)/.test(String(asset.category ?? "").toLowerCase())))
      empty.warnings.push("This production has canonical assets but this request names none of them; no identity block was injected. Name the subject or add a text identity with locked_blocks.");
    return { values: input.values, report: empty };
  }
  const requestedStyle = String(input.values.style_request ?? input.values.requested_medium ?? input.values.medium ?? "").trim() || undefined;
  const styleAuthorized = input.values.style_mode === "user_override" || input.values.authorized_style_change === true;
  const assetStyles = Object.values(snapshot.assets ?? {}).filter((asset) => /^style/i.test(String(asset.category ?? "")) || /^style/i.test(String(asset.label ?? "")))
    .flatMap((asset) => [asset.label, ...(asset.tags ?? [])]).filter(Boolean);
  const report: LockedBlockReport = emptyReport({ productionId, mode: "t2v" });
  const values = { ...input.values };
  const audits: StyleAudit[] = [];
  const apply = (variable: string, index: number, seconds: number | undefined, explicit?: LockedSelection) => {
    const selection = explicit ?? input.selections?.[index] ?? inferSelection(variable, blocks);
    const composed = composeLockedPrompt({ variable, blocks, selection, seconds, productionId, variants: input.variants });
    for (const speaker of unboundSpeakers([variable], [...blocks, ...composed.novel]))
      composed.warnings.push(`Speaker "${speaker}" has no canonical block. Declare a recurring identity with identities.novel so it is not silently left generic.`);
    for (const block of composed.used) {
      if (block.status === "stale" && !input.allowStale)
        throw new InputError(`Locked block ${block.key} is stale. Re-analyse ${block.source.assetIds.join(", ")} or approve the new description before rendering.`, [{ code: "LOCKED_BLOCK_STALE", field: "production_id", message: block.stale?.reason ?? "source asset changed" }]);
    }
    const styleBlock = composed.used.find((block) => block.kind === "STYLE");
    const style = auditVisualStyle({
      ...(requestedStyle ? { requested: requestedStyle } : {}),
      ...(snapshot.production.style ? { productionStyle: snapshot.production.style } : {}),
      ...(styleBlock ? { styleBlock: { id: styleBlock.id, text: styleBlock.text } } : {}),
      assetStyles, prompts: [variable], authorized: styleAuthorized, promptIndex: index,
    });
    audits.push(style);
    if (style.status === "conflict" && !input.allowStyleConflict)
      throw new InputError(styleConflictMessage(style), [{ code: "STYLE_CONFLICT", field: `segment_windows.windows.${index}.prompt`, message: style.conflicts.map((conflict) => conflict.message).join(" ") }]);
    for (const issue of composed.issues) if (!input.allowStale && !input.allowStyleConflict) throw new InputError(`Locked block drift: ${issue}`, [{ code: "LOCKED_BLOCK_DRIFT", field: `segment_windows.windows.${index}.prompt`, message: issue }]);
    const frames = seconds && seconds > 0 ? Math.round(seconds * 24) : 0;
    const pacing = auditWindow(composed.prompt, frames, { index });
    const keyFor = (ids: string[]) => ids.map((id) => blocks.find((block) => block.id === id)?.key ?? id);
    report.segments.push({
      index, used: composed.used.map((block) => ({ id: block.id, kind: block.kind, key: block.key, label: block.label, hash: block.hash, version: block.version, status: block.status })),
      warnings: composed.warnings, issues: composed.issues,
      promptSha256: blockHash(composed.prompt), promptChars: composed.prompt.length,
      identities: {
        characters: composed.used.filter((block) => block.kind === "CHARACTER").map((block) => block.key),
        speakers: keyFor(composed.speakers), mentioned: keyFor(composed.mentioned),
        props: composed.used.filter((block) => block.kind === "PROP").map((block) => block.key),
        ...(composed.used.find((block) => block.kind === "SETTING") ? { setting: composed.used.find((block) => block.kind === "SETTING")!.key } : {}),
        ...(styleBlock ? { style: styleBlock.key } : {}),
        ...(composed.used.find((block) => block.kind === "CAMERA") ? { camera: composed.used.find((block) => block.kind === "CAMERA")!.key } : {}),
      },
      pacing: { level: pacing.level, severe: pacing.severe, seconds: pacing.seconds, count: pacing.count,
        unit: pacing.budget.unit, min: pacing.budget.min, comfortable: pacing.budget.comfortable, max: pacing.budget.max,
        ...(pacing.message ? { message: pacing.message } : {}) },
      style,
      ...(composed.novel.length ? { novel: composed.novel.map((block) => ({ id: block.id, kind: block.kind, key: block.key, label: block.label, hash: block.hash, version: block.version, status: block.status })) } : {}),
    });
    return composed.prompt;
  };
  const rawWindows = values.segment_windows;
  if (rawWindows !== undefined && rawWindows !== null && rawWindows !== "") {
    let spec: any;
    try { spec = typeof rawWindows === "string" ? JSON.parse(rawWindows) : rawWindows; } catch { throw new InputError("segment_windows must be valid JSON before locked blocks can be composed."); }
    if (!spec || !Array.isArray(spec.windows) || !spec.windows.length) return { values: input.values, report: emptyReport({ productionId, skipped: "no windows" }) };
    spec.windows = spec.windows.map((window: any, index: number) => {
      const seconds = Number(window?.end) > Number(window?.start) ? (Number(window.end) - Number(window.start)) / 24 : undefined;
      const explicit = selectionFor(window?.identities);
      return { ...window, prompt: apply(String(window?.prompt ?? ""), index, seconds, explicit) };
    });
    values.segment_windows = typeof rawWindows === "string" ? JSON.stringify(spec) : spec;
  } else if (typeof values.global_prompt === "string" && values.global_prompt.trim()) {
    values.global_prompt = apply(values.global_prompt, 0, Number(values.duration) > 0 ? Number(values.duration) : undefined);
  } else if (typeof values.prompt === "string" && values.prompt.trim()) {
    values.prompt = apply(values.prompt, 0, Number(values.duration) > 0 ? Number(values.duration) : undefined);
  } else {
    return { values: input.values, report: emptyReport({ productionId, skipped: "no prompt" }) };
  }
  report.applied = true;
  report.unapproved = [...new Set(report.segments.flatMap((segment) => segment.used.filter((block) => block.status === "draft").map((block) => block.key)))];
  const allWarnings = [...new Set(report.segments.flatMap((segment) => segment.warnings))];
  const speakerWarnings = allWarnings.filter((warning) => /has no canonical block/.test(warning));
  report.warnings = [...new Set([
    ...allWarnings.filter((warning) => !/has no canonical block/.test(warning)),
    ...speakerWarnings.filter((warning) => !speakerWarnings.some((other) => other !== warning && other.includes(warning))),
  ])];
  report.issues = [...new Set(report.segments.flatMap((segment) => segment.issues))];
  report.missing = missingIdentities(values, snapshot, blocks);
  if (audits.length) {
    const conflicts = [...new Map(audits.flatMap((audit) => audit.conflicts)
      .map((conflict) => [`${conflict.source}|${conflict.index ?? ""}|${conflict.message}`, conflict])).values()];
    const warnings = [...new Set(audits.flatMap((audit) => audit.warnings))];
    const authorized = audits.every((audit) => audit.authorized);
    report.style = {
      ...audits[0], conflicts, warnings, authorized,
      status: conflicts.length ? "conflict" : audits.every((audit) => audit.status === "unspecified") ? "unspecified" : "ok",
      action: conflicts.length ? (audits.some((audit) => audit.action === "requires_override") ? "requires_override" : "reject")
        : audits.some((audit) => audit.action === "requires_style_block") ? "requires_style_block"
          : authorized ? "override_accepted" : "accepted",
      medium: { ...audits[0].medium, prompts: [...new Set(audits.flatMap((audit) => audit.medium.prompts))] },
    };
  }
  return { values, report };
}

/** Names that look like canonical production subjects but have no approved block yet. */
export function missingIdentities(values: Record<string, unknown>, snapshot: ProductionSnapshot, blocks: LockedBlock[] = activeBlocks(snapshot)) {
  const prompts = (() => {
    const raw = values.segment_windows;
    if (raw) {
      try {
        const spec = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (spec && Array.isArray(spec.windows)) return spec.windows.map((window: any) => String(window?.prompt ?? ""));
      } catch { /* fall through */ }
    }
    return [String(values.global_prompt ?? values.prompt ?? "")];
  })();
  const text = prompts.join("\n");
  const coveredNames = new Set(blocks.flatMap((block) => [normRef(block.key), normRef(block.label), blockName(block)]));
  const coveredAssets = new Set(blocks.flatMap((block) => block.source?.assetIds ?? []));
  const missing: LockedBlockReport["missing"] = [];
  for (const asset of Object.values(snapshot.assets ?? {})) {
    const category = String(asset.category ?? "").toLowerCase();
    if (!["characters", "environments", "props"].includes(category)) continue;
    if (coveredAssets.has(asset.id)) continue;
    // Match the asset's own name, never a word shared with another subject. "Yumi Akari Friend
    // Character Sheet" is owned by "Yumi"; a prompt naming Akari does not summon it.
    const label = asset.label.replace(/\([^)]*\)/g, " ").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    const primary = label.split(/\s+/).find((word) => word.length >= 3 && !/^\d+$/.test(word) && !STOP_ALIASES.has(word.toLowerCase()));
    if (!primary) continue;
    if (coveredNames.has(normRef(primary)) || coveredNames.has(normRef(label))) continue;
    if (!mentions(text, primary) && !mentions(text, label)) continue;
    if (missing.some((item) => item.assetId === asset.id)) continue;
    missing.push({ assetId: asset.id, label: asset.label, category });
  }
  return missing.slice(0, 12);
}

/** A speaker named before a speech verb or a speaker label, with no canonical block/declaration. */
export function unboundSpeakers(prompts: string[], blocks: LockedBlock[]): string[] {
  // Only a CHARACTER or VOICE block identifies a speaker. A mascot *prop* must never make the
  // mascot *performer* look bound.
  const known = new Set(blocks.filter((block) => block.kind === "CHARACTER" || block.kind === "VOICE")
    .flatMap((block) => [blockName(block), normRef(block.label), normRef(block.key)]).filter(Boolean));
  const ignored = new Set(["the", "shot", "english", "japanese", "camera", "dialogue", "soundscape", "n/a", "none",
    "he", "she", "it", "they", "we", "i", "you", "someone", "everyone", "nobody", "man", "woman", "boy", "girl", "voice"]);
  const roles = new Set(["mascot", "inspector", "manager", "receptionist", "housekeeper", "waiter", "waitress", "chef", "guest", "announcer", "narrator"]);
  const found = new Set<string>();
  const add = (raw: string) => {
    let value = raw.replace(/^the\s+/i, "").trim();
    // "revealing Takeshi (S8)" names Takeshi, not the whole clause.
    const words = value.split(/\s+/);
    if (words.length > 1 && /^[A-Z]/.test(words.at(-1) ?? "")) value = words.at(-1)!;
    const name = normRef(value);
    if (!name || ignored.has(name) || known.has(name)) return;
    if (words.some((word) => roles.has(normRef(word)))) found.add(value);
    else if (/^[A-Z]/.test(value)) found.add(value);
  };
  const speechVerb = "(?:says|asks|replies|answers|whispers|shouts|yells|mutters|announces|adds|continues|begins)";
  const properName = new RegExp(`\\b([A-Z][\\p{L}'-]{2,})\\s*(?:\\(S\\d+\\))?\\s*(?:,|:|—|-)?\\s*${speechVerb}\\b`, "gu");
  const labelled = /\b(?:The\s+)?([\p{L}][\p{L}'-]{2,}(?:\s+[\p{L}][\p{L}'-]{2,}){0,2})\s*\(S\d+\)/gu;
  const roleSpeaker = new RegExp(`\\b(?:The\\s+)?(${[...roles].join("|")})\\s+(?:\\(S\\d+\\)\\s*)?${speechVerb}\\b`, "giu");
  for (const prompt of prompts) {
    for (const match of String(prompt ?? "").matchAll(properName)) add(match[1]);
    for (const match of String(prompt ?? "").matchAll(labelled)) add(match[1]);
    for (const match of String(prompt ?? "").matchAll(roleSpeaker)) add(match[1]);
  }
  // "mascot inspector" subsumes the shorter "mascot" report; keep the explicit identity.
  return [...found].filter((name) => ![...found].some((other) => other !== name && normRef(other).includes(normRef(name))));
}

/** Every recurring novel identity declared by the request, with the scope it belongs to. */
export function collectNovelIdentities(values: Record<string, unknown>): Array<{ sceneId?: string; episodeId?: string; identity: NovelIdentityInput }> {
  const sceneId = String(values.production_scene_id ?? "").trim() || undefined;
  const episodeId = String(values.production_episode_id ?? "").trim() || undefined;
  const out: Array<{ sceneId?: string; episodeId?: string; identity: NovelIdentityInput }> = [];
  const raw = values.segment_windows;
  if (raw === undefined || raw === null) return out;
  let spec: any;
  try { spec = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return out; }
  if (!spec || !Array.isArray(spec.windows)) return out;
  for (const window of spec.windows) {
    const selection = selectionFor(window?.identities);
    for (const identity of selection?.novel ?? []) {
      if (out.some((item) => (item.identity.key ?? item.identity.label) === (identity.key ?? identity.label))) continue;
      out.push({ ...(sceneId ? { sceneId } : {}), ...(episodeId ? { episodeId } : {}), identity });
    }
  }
  return out;
}

/** Human-readable warnings for the pre-generation report / UI. */
export function lockedReportWarnings(report: LockedBlockReport): string[] {
  const out = [...report.warnings];
  if (report.missing.length) out.push(`No locked block for: ${report.missing.map((item) => item.label).join(", ")}. Analyse those assets so the description comes from the pixels, not a filename.`);
  if (report.unapproved.length) out.push(`Unapproved identity blocks in use: ${report.unapproved.join(", ")}. Inspect and approve them in the production.`);
  if (report.style?.status === "conflict") out.push(...report.style.conflicts.map((conflict) => `Style conflict: ${conflict.message}`));
  if (report.style?.status === "unspecified") out.push("No canonical STYLE block is in use; the render's medium is not locked.");
  for (const segment of report.segments) {
    if (segment.used.length === 0) out.push(`Segment ${segment.index + 1} resolved no canonical identities.`);
    if (segment.pacing.level === "stretched" || segment.pacing.level === "overfull") out.push(`Segment ${segment.index + 1}: ${segment.pacing.message}`);
  }
  return [...new Set(out)];
}
