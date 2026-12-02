// Semantic identity analysis for the LockedBlock Protocol.
//
// A canonical asset is evidence: this module opens the actual image through Riverfield's native
// multimodal observer and asks it to transcribe what is visible. It never derives a character
// from a filename, and it never writes narrative action. The result is a draft block; a human (or
// the production UI) approves it, and the deterministic composer uses the approved bytes.
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { hashFile } from "./production-media.ts";
import type { Asset, LockedBlock, LockedBlockKind } from "./production-types.ts";
import { blockHash, normalizeBlockText } from "./locked-blocks.ts";

export const LOCKED_BLOCK_ANALYSIS_VERSION = "lbp-analysis-v1";
export const LOCKED_BLOCK_ANALYSIS_PROMPT_VERSION = "identity-grid-v1";

export type AnalysisComplete = (values: Record<string, unknown>, signal?: AbortSignal) => Promise<{ text: string; maxOutputTokens?: number }>;

export type AnalysableKind = Extract<LockedBlockKind, "STYLE" | "CHARACTER" | "SETTING" | "PROP">;

const GRID: Record<AnalysableKind, string> = {
  CHARACTER: [
    "head geometry", "eyes", "mouth", "headwear (colour, band or brim colour, pom-pom colour and its exact position)",
    "torso garment (colour, buttons, collar, trim)", "pockets and front details (count, outline colour, placement)",
    "hands or mittens colour", "legs and trousers colour", "the one silhouette word that recognises them at ten metres",
  ].join("; "),
  SETTING: [
    "wall or boundary material and colour", "trees or vegetation species and colour", "mountains and sky colour with cloud style",
    "ground and snow or road surface", "named equipment with its colours and left/centre/right screen position",
    "lighting direction and time of day",
  ].join("; "),
  PROP: "overall silhouette and proportions; construction and materials; colours and finish; scale next to a person; moving parts; markings as shapes, never words; current visible condition",
  STYLE: "line weight and outline; texture and paper or paint grain; shading model; palette and saturation; animation stiffness; construction of the characters from geometric shapes; any visible lens or film artefacts",
};

const SYSTEM = `You are Riverfield's identity transcriber for the Locked Block Protocol.
You receive one reference image and transcribe only what is actually visible in it.
Return one dense English paragraph of factual visual clauses. No list, no heading, no name, no title, no speculation.
Describe materials, colours, trims, shapes, counts and positions precisely. Never invent a detail you cannot see.
Never quote or transcribe writing, logos or labels from the image: describe their shape and colour instead.
Do not describe the pose if the image is a model sheet; do not mention panels, borders, multiple views or the background unless the image is a location.
Keep the whole answer under 700 characters. If the image is too small or unclear to answer a point, omit that point rather than guessing.`;

export function analysisPrompt(kind: AnalysableKind): string {
  return `Transcribe this ${kind.toLowerCase()} reference for reuse in every shot. Answer these points in order, joined into one paragraph: ${GRID[kind]}.`;
}

export function analysisAssetKind(asset: Pick<Asset, "category" | "label">): AnalysableKind | null {
  const category = String(asset.category ?? "").toLowerCase();
  if (category.startsWith("char")) return "CHARACTER";
  if (category.startsWith("env") || category.startsWith("loc")) return "SETTING";
  if (category.startsWith("prop")) return "PROP";
  if (category.startsWith("style") || /style|look|palette/i.test(asset.label)) return "STYLE";
  return null;
}

export function analysisCacheMatches(block: LockedBlock | undefined, asset: Asset, actualHash: string | null, model: string): boolean {
  if (!block) return false;
  if (block.status === "archived") return false;
  if (block.source.method !== "asset-analysis") return false;
  if (block.source.analysisVersion !== LOCKED_BLOCK_ANALYSIS_VERSION) return false;
  if (block.source.model !== model) return false;
  if (block.source.assetIds.length !== 1 || block.source.assetIds[0] !== asset.id) return false;
  return block.source.assetHashes[asset.id] === actualHash;
}

export type AssetAnalysis = {
  assetId: string;
  assetLabel: string;
  kind: AnalysableKind;
  text: string;
  hash: string;
  assetHash: string | null;
  model: string;
  cached: boolean;
  bytes: number;
  warnings: string[];
};

/**
 * Read one asset and return the canonical body text. The caller owns the runner/observer; this
 * function only proves the file exists, hashes it, builds the prompt and normalises the answer.
 */
export async function analyzeAsset(input: {
  asset: Asset;
  kind?: AnalysableKind;
  model: string;
  complete: AnalysisComplete;
  signal?: AbortSignal;
  cachedText?: string;
}): Promise<AssetAnalysis> {
  const kind = input.kind ?? analysisAssetKind(input.asset);
  if (!kind) throw new Error(`Asset ${input.asset.id} is not a character, setting, prop or style reference.`);
  if (!input.asset.path || !existsSync(input.asset.path)) throw new Error(`Asset ${input.asset.id} has no readable file.`);
  const bytes = readFileSync(input.asset.path);
  if (!bytes.byteLength) throw new Error(`Asset ${input.asset.id} is empty.`);
  const actualHash = hashFile(input.asset.path);
  if (input.asset.hash && input.asset.hash !== actualHash)
    throw new Error(`Asset ${input.asset.id} changed on disk since it was indexed (${input.asset.hash.slice(0, 12)} -> ${actualHash.slice(0, 12)}). Re-index it before analysing.`);
  if (input.cachedText) {
    const text = normalizeBlockText(input.cachedText);
    return { assetId: input.asset.id, assetLabel: input.asset.label, kind, text, hash: blockHash(text), assetHash: actualHash, model: input.model, cached: true, bytes: bytes.byteLength, warnings: [] };
  }
  const file = { bytes: new Uint8Array(bytes), name: basename(input.asset.path), type: input.asset.path.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg" };
  const result = await input.complete({
    system_prompt: SYSTEM, prompt: analysisPrompt(kind),
    temperature: 0.1, max_output_tokens: 1200, top_k: 0, top_p: 0.9, seed: 0, thinking: false,
    frame1: file,
  }, input.signal);
  const text = normalizeBlockText(result.text);
  if (text.length < 40) throw new Error(`The observer returned too little for ${input.asset.label} (${text.length} characters).`);
  if (text.length > 1600) throw new Error(`The observer returned an over-long description for ${input.asset.label}; keep identity text under 1600 characters.`);
  const warnings: string[] = [];
  if (/^(?:i\s+cannot|i\s+can't|unable to|no image)/i.test(text)) throw new Error(`The observer could not read ${input.asset.label}.`);
  if (!/[a-z]/i.test(text)) throw new Error(`The observer returned no readable description for ${input.asset.label}.`);
  return { assetId: input.asset.id, assetLabel: input.asset.label, kind, text, hash: blockHash(text), assetHash: actualHash, model: input.model, cached: false, bytes: bytes.byteLength, warnings };
}

/** Build the human-facing label/key for a block derived from one asset. */
export function blockIdentityFor(asset: Asset): { key: string; label: string } {
  const label = asset.label.replace(/\([^)]*\)/g, " ").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || asset.id;
  const key = label.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || asset.id.toUpperCase();
  return { key, label };
}
