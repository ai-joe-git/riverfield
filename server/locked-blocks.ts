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

function aliasTokens(label: string, assetId?: string): string[] {
  const cleaned = label.replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]+/gi, " ").trim().toLowerCase();
  const fromId = String(assetId ?? "").replace(/^sp-(?:char|loc|prop)-/, "").replace(/[^a-z0-9]+/gi, " ").trim().toLowerCase();
  return [...new Set(`${cleaned} ${fromId}`.split(/\s+/).filter((word) => word.length >= 3 && !STOP_ALIASES.has(word)))];
}

/** The writer-facing contract. Riverfield, not the LLM, owns the identity bytes. */
export const LOCKED_BLOCK_RULES: readonly string[] = [
  "IDENTITY IS LOCKED AND OUTSIDE YOUR CONTROL.",
  "Riverfield keeps a production-scoped registry of canonical identity blocks: STYLE, CHARACTERS, SETTING, PROPS, VOICES and CAMERA.",
  "When a canonical block is supplied with the request, treat it as immutable. Never rewrite, shorten, reorder, paraphrase, translate or regenerate it, and do not copy it into your answer unless the request explicitly shows it as the draft.",
  "Write only the variable scene content: action beats, dialogue, delivery, reactions, camera decisions and sound. Keep every named character, setting and prop that the request supplies.",
  "Riverfield removes any block copy an LLM produced and injects the registry's exact bytes after the rewrite. A paraphrased identity is a different character.",
  "If the request names a character, setting or prop that has no canonical block, say so in one short line. Never invent a canonical description from a filename, a costume name or your own memory.",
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
  variantOf?: string;
  isDefault?: boolean;
  status?: LockedBlockStatus;
  source?: Partial<LockedBlock["source"]>;
};

export function makeLockedBlock(productionId: string, input: LockedBlockInput, actor: { kind?: string; id?: string } = {}, at = new Date().toISOString()): LockedBlock {
  const text = withIdentityPrefix(input.kind, String(input.key ?? input.label ?? "").trim().toUpperCase().replace(/\s+/g, "_"), normalizeBlockText(input.text));
  if (!text) throw new InputError("A locked block needs canonical text.");
  if (text.length > 2400) throw new InputError("A locked block is limited to 2400 characters.");
  const label = String(input.label ?? "").trim();
  if (!label) throw new InputError("A locked block needs a label.");
  const key = String(input.key ?? label).trim().toUpperCase().replace(/\s+/g, "_") || label.toUpperCase();
  const id = input.id || blockIdFor(input.kind, key, input.variantOf);
  return {
    id, productionId, kind: input.kind, key, label,
    aliases: [...new Set([...(input.aliases ?? []), key.replace(/_/g, " "), label, ...aliasTokens(label, input.source?.assetIds?.[0])].map((item) => item.trim()).filter(Boolean))],
    text, hash: blockHash(text), version: 1,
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
}, actor: { kind?: string; id?: string } = {}, at = new Date().toISOString()): LockedBlock {
  const text = patch.text === undefined ? block.text : withIdentityPrefix(block.kind, block.key, normalizeBlockText(patch.text));
  if (!text) throw new InputError("A locked block needs canonical text.");
  if (text.length > 2400) throw new InputError("A locked block is limited to 2400 characters.");
  const changed = text !== block.text;
  const label = String(patch.label ?? block.label).trim() || block.label;
  return {
    ...block,
    label,
    text,
    hash: blockHash(text),
    version: changed ? block.version + 1 : block.version,
    aliases: [...new Set([...(patch.aliases ?? block.aliases), label, ...aliasTokens(label, block.source.assetIds[0])].map((item) => item.trim()).filter(Boolean))],
    status: patch.status ?? (changed && block.status === "approved" ? "draft" : block.status),
    ...(patch.isDefault === undefined ? {} : { isDefault: patch.isDefault }),
    source: { ...block.source, ...(patch.source ?? {}) },
    updatedAt: at,
    ...(changed ? { approvedAt: undefined, approvedBy: undefined } : {}),
  };
}

export type LockedBlockReportEntry = {
  id: string; kind: LockedBlockKind; key: string; label: string;
  hash: string; version: number; status: LockedBlockStatus; text: string;
};
export type LockedBlockReport = {
  protocol: typeof LOCKED_BLOCK_PROTOCOL_VERSION;
  applied: boolean;
  mode: "t2v" | "ref2va" | "image";
  productionId?: string;
  segments: Array<{
    index: number; used: LockedBlockReportEntry[]; warnings: string[]; issues: string[];
    characters: string[]; setting?: string; camera?: string;
  }>;
  warnings: string[];
  issues: string[];
  missing: Array<{ assetId: string; label: string; category: string }>;
  unapproved: string[];
  skipped?: string;
};

export type LockedSelection = {
  style?: string; setting?: string; characters?: string[]; props?: string[]; voices?: string[]; camera?: string;
  /** Base block id -> variant block id/key, for an intentional alternate identity. */
  variants?: Record<string, string>;
};

export function emptyReport(extra: Partial<LockedBlockReport> = {}): LockedBlockReport {
  return { protocol: LOCKED_BLOCK_PROTOCOL_VERSION, applied: false, mode: "t2v", segments: [], warnings: [], issues: [], missing: [], unapproved: [], ...extra };
}

export function activeBlocks(snapshot: ProductionSnapshot): LockedBlock[] {
  return Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.status !== "archived")
    .sort((a, b) => (KIND_RANK.get(a.kind) ?? 9) - (KIND_RANK.get(b.kind) ?? 9) || a.key.localeCompare(b.key));
}

/** Resolve an explicit id or key to one active block. */
export function findBlock(blocks: LockedBlock[], ref: string): LockedBlock | undefined {
  const wanted = String(ref ?? "").trim();
  if (!wanted) return undefined;
  return blocks.find((block) => block.id === wanted)
    ?? blocks.find((block) => block.key.toLowerCase() === wanted.toLowerCase())
    ?? blocks.find((block) => block.label.toLowerCase() === wanted.toLowerCase());
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (prompt: string, alias: string) => {
  const clean = alias.trim();
  if (clean.length < 3) return false;
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(clean)}(?:$|[^\\p{L}\\p{N}])`, "iu").test(prompt);
};

/** Deterministic inference: only identities actually named in this window. Never invents a cast. */
export function inferSelection(prompt: string, blocks: LockedBlock[]): LockedSelection {
  const text = String(prompt ?? "");
  const characters = blocks.filter((block) => block.kind === "CHARACTER" && !block.variantOf && block.status !== "archived" &&
    [block.key, block.label, ...block.aliases].some((alias) => mentions(text, alias))).map((block) => block.id);
  const props = blocks.filter((block) => block.kind === "PROP" && !block.variantOf && block.status !== "archived" &&
    [block.key, block.label, ...block.aliases].some((alias) => mentions(text, alias))).map((block) => block.id);
  const settings = blocks.filter((block) => block.kind === "SETTING" && !block.variantOf && block.status !== "archived");
  const setting = settings.find((block) => [block.key, block.label, ...block.aliases].some((alias) => mentions(text, alias)))?.id
    ?? (settings.length === 1 ? settings[0].id : settings.find((block) => block.isDefault)?.id);
  const styles = blocks.filter((block) => block.kind === "STYLE" && !block.variantOf && block.status !== "archived");
  const style = styles.find((block) => block.isDefault)?.id ?? styles[0]?.id;
  const cameras = blocks.filter((block) => block.kind === "CAMERA" && !block.variantOf && block.status !== "archived");
  const camera = cameras.find((block) => block.isDefault)?.id ?? (cameras.length === 1 ? cameras[0].id : undefined);
  const voices = blocks.filter((block) => block.kind === "VOICE" && !block.variantOf && block.status !== "archived" &&
    (characters.includes(block.variantOf ?? "") || block.aliases.some((alias) => mentions(text, alias)))).map((block) => block.id);
  return {
    ...(style ? { style } : {}), ...(setting ? { setting } : {}),
    characters, props, voices, ...(camera ? { camera } : {}),
  };
}

function pickVariant(blocks: LockedBlock[], baseId: string, variant?: string): LockedBlock | undefined {
  if (!variant) return undefined;
  return blocks.find((block) => block.variantOf === baseId && (block.id === variant || block.key === variant || slug(block.label) === slug(variant)));
}

function resolveUsed(blocks: LockedBlock[], selection: LockedSelection): LockedBlock[] {
  const used: LockedBlock[] = [];
  const push = (block: LockedBlock | undefined) => { if (block && !used.some((item) => item.id === block.id)) used.push(block); };
  push(selection.style ? findBlock(blocks, selection.style) : blocks.find((block) => block.kind === "STYLE" && block.isDefault) ?? blocks.find((block) => block.kind === "STYLE"));
  const settings = blocks.filter((block) => block.kind === "SETTING" && !block.variantOf);
  push(selection.setting ? findBlock(blocks, selection.setting) : settings.find((block) => block.isDefault) ?? (settings.length === 1 ? settings[0] : undefined));
  // Sort characters/props by canonical key so the same cast produces the same byte order even
  // when the caller listed them differently between windows.
  const characterRefs = [...new Set(selection.characters ?? [])];
  for (const ref of characterRefs.sort()) {
    const base = findBlock(blocks, ref);
    if (!base) continue;
    push(pickVariant(blocks, base.id, selection.variants?.[base.id]) ?? base);
  }
  for (const ref of [...new Set(selection.props ?? [])].sort()) push(findBlock(blocks, ref));
  for (const ref of [...new Set(selection.voices ?? [])].sort()) push(findBlock(blocks, ref));
  const cameras = blocks.filter((block) => block.kind === "CAMERA" && !block.variantOf);
  push(selection.camera ? findBlock(blocks, selection.camera) : cameras.find((block) => block.isDefault) ?? (cameras.length === 1 ? cameras[0] : undefined));
  return used.sort((a, b) => (KIND_RANK.get(a.kind) ?? 9) - (KIND_RANK.get(b.kind) ?? 9) || a.key.localeCompare(b.key));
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

export type ComposeResult = { prompt: string; used: LockedBlock[]; warnings: string[]; issues: string[] };

export function composeLockedPrompt(input: {
  variable: string;
  blocks: LockedBlock[];
  selection?: LockedSelection;
  seconds?: number;
  /** A caller that already selected a variant per base block. */
  variants?: Record<string, string>;
}): ComposeResult {
  const selection: LockedSelection = { ...(input.selection ?? inferSelection(input.variable, input.blocks)), ...(input.variants ? { variants: input.variants } : {}) };
  const used = resolveUsed(input.blocks, selection);
  const warnings: string[] = [];
  const issues: string[] = [];
  if (!used.length) return { prompt: String(input.variable ?? "").trim(), used, warnings, issues };
  const characters = used.filter((block) => block.kind === "CHARACTER");
  if (characters.length > MAX_SEGMENT_CHARACTERS)
    warnings.push(`${characters.length} named characters in one window; ${MAX_SEGMENT_CHARACTERS} is the practical limit for a short shot.`);
  for (const block of used) {
    if (block.status === "stale") issues.push(`Block ${block.key} (${block.id}) is stale; re-analyse its source asset or approve the new text.`);
    if (block.status === "draft") warnings.push(`Block ${block.key} is a draft, not yet approved.`);
    if (block.hash !== blockHash(block.text)) issues.push(`Block ${block.key} hash does not match its text.`);
  }
  const variable = stripLockedBlocks(input.variable, input.blocks);
  const prefix = blockSection(used);
  const prompt = insertPrefix(variable, prefix, input.seconds);
  issues.push(...validateComposedPrompt(prompt, used));
  if (prompt.length > 12000)
    issues.push(`The composed prompt is ${prompt.length} characters, over the native 12,000-character per-window limit. Shorten a block or split the shot.`);
  return { prompt, used, warnings, issues };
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
    if (!wanted) changed.push(assetId);
    else if (now !== wanted) changed.push(assetId);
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
  /** Explicit per-window selection from the UI, keyed by segment index. */
  selections?: Record<number, LockedSelection>;
  variants?: Record<string, string>;
};

function selectionFor(value: unknown, blocks: LockedBlock[]): LockedSelection | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const list = (key: string) => Array.isArray(raw[key]) ? (raw[key] as unknown[]).map(String) : undefined;
  return {
    ...(raw.style ? { style: String(raw.style) } : {}), ...(raw.setting ? { setting: String(raw.setting) } : {}),
    ...(raw.camera ? { camera: String(raw.camera) } : {}),
    ...(list("characters") ? { characters: list("characters") } : {}),
    ...(list("props") ? { props: list("props") } : {}),
    ...(list("voices") ? { voices: list("voices") } : {}),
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
  const blocks = staleOverlay(activeBlocks(snapshot), snapshot.assets, input.assetHashes);
  if (!blocks.length) {
    const empty = emptyReport({ productionId, skipped: "no locked blocks" });
    empty.missing = missingIdentities(input.values, snapshot, blocks);
    if (empty.missing.length) empty.warnings.push(`No locked block exists for: ${empty.missing.map((item) => item.label).join(", ")}. The automatic initialization uses the native observer when policy is auto.`);
    else if (Object.values(snapshot.assets ?? {}).some((asset) => /^(characters|environments|props|style)/.test(String(asset.category ?? "").toLowerCase())))
      empty.warnings.push("This production has canonical assets but this request names none of them; no identity block was injected. Name the subject or add a text identity with locked_blocks.");
    return { values: input.values, report: empty };
  }
  const mode = String(input.values.flex_mode ?? "") === "ref2va" ? "ref2va" : "t2v";
  if (mode === "ref2va")
    return { values: input.values, report: emptyReport({ productionId, mode: "ref2va", skipped: "image-conditioned rendering uses its references; the registry still feeds the writer" }) };
  const report: LockedBlockReport = emptyReport({ productionId, mode: "t2v" });
  const values = { ...input.values };
  const apply = (variable: string, index: number, seconds: number | undefined, explicit?: LockedSelection) => {
    const selection = explicit ?? input.selections?.[index] ?? inferSelection(variable, blocks);
    const composed = composeLockedPrompt({ variable, blocks, selection, seconds, variants: input.variants });
    for (const block of composed.used) {
      if (block.status === "stale" && !input.allowStale)
        throw new InputError(`Locked block ${block.key} is stale. Re-analyse ${block.source.assetIds.join(", ")} or approve the new description before rendering.`, [{ code: "LOCKED_BLOCK_STALE", field: "production_id", message: block.stale?.reason ?? "source asset changed" }]);
    }
    for (const issue of composed.issues) if (!input.allowStale) throw new InputError(`Locked block drift: ${issue}`, [{ code: "LOCKED_BLOCK_DRIFT", field: `segment_windows.windows.${index}.prompt`, message: issue }]);
    report.segments.push({
      index, used: composed.used.map((block) => ({ id: block.id, kind: block.kind, key: block.key, label: block.label, hash: block.hash, version: block.version, status: block.status, text: block.text })),
      warnings: composed.warnings, issues: composed.issues,
      characters: composed.used.filter((block) => block.kind === "CHARACTER").map((block) => block.key),
      ...(composed.used.find((block) => block.kind === "SETTING") ? { setting: composed.used.find((block) => block.kind === "SETTING")!.key } : {}),
      ...(composed.used.find((block) => block.kind === "CAMERA") ? { camera: composed.used.find((block) => block.kind === "CAMERA")!.key } : {}),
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
      const explicit = selectionFor(window?.identities, blocks);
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
  report.warnings = [...new Set(report.segments.flatMap((segment) => segment.warnings))];
  report.issues = [...new Set(report.segments.flatMap((segment) => segment.issues))];
  report.missing = missingIdentities(values, snapshot, blocks);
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
  const covered = new Set(blocks.flatMap((block) => [block.key, block.label, ...block.aliases]).map((value) => value.toLowerCase()));
  const missing: LockedBlockReport["missing"] = [];
  for (const asset of Object.values(snapshot.assets ?? {})) {
    const category = String(asset.category ?? "").toLowerCase();
    if (!["characters", "environments", "props"].includes(category)) continue;
    const label = asset.label.replace(/\([^)]*\)/g, " ").replace(/[-_]+/g, " ").trim();
    const words = label.split(/\s+/)
      .map((word) => word.replace(/[^a-z0-9]/gi, ""))
      .filter((word) => word.length >= 4 && !/^\d+$/.test(word) && !STOP_ALIASES.has(word.toLowerCase()));
    if (!words.length) continue;
    if (words.some((word) => covered.has(word.toLowerCase()))) continue;
    if (!words.some((word) => mentions(text, word))) continue;
    if (missing.some((item) => item.assetId === asset.id)) continue;
    missing.push({ assetId: asset.id, label: asset.label, category });
  }
  return missing.slice(0, 12);
}

/** Human-readable warnings for the pre-generation report / UI. */
export function lockedReportWarnings(report: LockedBlockReport): string[] {
  const out = [...report.warnings];
  if (report.missing.length) out.push(`No locked block for: ${report.missing.map((item) => item.label).join(", ")}. Analyse those assets so the description comes from the pixels, not a filename.`);
  if (report.unapproved.length) out.push(`Unapproved identity blocks in use: ${report.unapproved.join(", ")}. Inspect and approve them in the production.`);
  for (const segment of report.segments) if (segment.used.length === 0) out.push(`Segment ${segment.index + 1} resolved no canonical identities.`);
  return [...new Set(out)];
}
