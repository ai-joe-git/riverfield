// Editable production planning from a natural-language brief. It does not write cinematic
// model prompts: the existing Director prompt enhancer remains responsible for that step.
import type { ProductionRunProfile, ProductionRunScene, ProductionSnapshot } from "./production-types.ts";
import { auditAssetCatalogue } from "./asset-audit.ts";
import { H3DirectorForMode } from "./h3-plan.ts";

export type ProductionPlanInput = {
  brief: string;
  sceneCount?: number;
  profile?: ProductionRunProfile;
  episodeId?: string;
  seasonId?: string;
  selectedApp?: string;
  sceneIds?: string[];
  targetDurationSeconds?: number;
};
export type ProductionPlan = {
  brief: string;
  profile: ProductionRunProfile;
  seasonId?: string;
  episodeId?: string;
  selectedApplications: string[];
  referenceAssets: string[];
  renderConfig: Record<string, unknown>;
  scenes: ProductionRunScene[];
  unresolved: string[];
  promptStrategy: "director-prompt-enhancer";
};

const unique = <T>(values: T[]) => [...new Set(values)];
const clean = (value: string) => value.replace(/\s+/g, " ").trim();
const sentences = (brief: string) => brief.split(/(?<=[.!?])\s+|\n+/).map(clean).filter(Boolean);
const quoted = (brief: string) => [...brief.matchAll(/["“]([^"”]+)["”]/g)].map((match) => clean(match[1]));

export function planProductionRun(snapshot: ProductionSnapshot, input: ProductionPlanInput): ProductionPlan {
  const brief = clean(input.brief || "");
  if (!brief) throw new Error("PRODUCTION_PLAN_BRIEF_REQUIRED: A creative brief is required");
  const count = Math.max(1, Math.min(8, input.sceneCount ?? 2));
  const profile = input.profile ?? "build";
  const requestedMode = /\b(ref2va|fl2va|i2v|t2v)\b/i.exec(brief)?.[1]?.toLowerCase();
  const parts = sentences(brief);
  const scenes: ProductionRunScene[] = [];
  const audit = auditAssetCatalogue(snapshot).filter((asset) => asset.trusted);
  const characterAssets = audit.filter((asset) => asset.currentCategory === "characters");
  const environmentAssets = audit.filter((asset) => asset.currentCategory === "environments");
  const propAssets = audit.filter((asset) => asset.currentCategory === "props");
  const existingScenes = [...snapshot.scenes].sort((a, b) => a.number - b.number);
  const proposedIds = input.sceneIds?.slice(0, count) ?? existingScenes.slice(0, count).map((scene) => scene.id);
  for (let index = 0; index < count; index += 1) {
    const text = parts[index] ?? parts.join(" ") ?? brief;
    // Match any distinctive word of the label: "Eric-cartman" matches "Eric", and
    // "Pajamas Randy (Yellow)" matches "Randy". Costume descriptors never name a character.
    const STOP = new Set(["included", "robe", "head", "model", "character", "sheet", "turnaround", "reference", "costume", "variant", "yellow", "base"]);
    const namesIn = (label: string) => label.replace(/\([^)]*\)/g, " ").split(/[^a-z0-9]+/i)
      .filter((word) => word.length >= 3 && !STOP.has(word.toLowerCase()));
    const mentionsLabel = (label: string, haystack: string) => namesIn(label)
      .some((word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(haystack));
    const characterIds = characterAssets.filter((asset) => mentionsLabel(asset.currentLabel, brief)).map((asset) => asset.assetId);
    const locationIds = environmentAssets.filter((asset) => text.toLowerCase().includes(asset.currentLabel.split("_").at(-2)?.toLowerCase() ?? "!")).map((asset) => asset.assetId);
    const propIds = propAssets.filter((asset) => asset.currentLabel.split("_").some((part) => part.length > 3 && text.toLowerCase().includes(part.toLowerCase()))).map((asset) => asset.assetId);
    const sceneId = proposedIds[index] ?? `${snapshot.episodes.find((episode) => episode.id === input.episodeId)?.id ?? "production"}-sc-${String(index + 1).padStart(2, "0")}`;
    const dialogueRequirements = quoted(text);
    const transition = index === count - 1 ? "end" : "cut";
    const referenceAssetIds = unique([...characterIds, ...locationIds, ...propIds]);
    const pureT2V = requestedMode === "t2v";
    // Ref2VA is the default: a brief that does not explicitly ask for FL2VA or T2V stays on the
    // reference path even before its references exist, so the studio pauses for them instead of
    // silently switching to a text-only or endpoint mode.
    const mode = requestedMode === "t2v" ? "t2v" : requestedMode === "fl2va" ? "fl2va" : "ref2va";
    scenes.push({
      sceneId, title: `Scene ${String(index + 1).padStart(2, "0")}`, objective: text,
      intendedEvents: [text], dialogueRequirements, characterIds: unique(characterIds),
      locationIds: unique(locationIds), propIds: unique(propIds), targetDurationSeconds: input.targetDurationSeconds ?? 8,
      intendedTransition: transition, selectedApp: input.selectedApp ?? H3DirectorForMode[pureT2V ? "fl2va" : mode as "fl2va" | "ref2va"], profile,
      referenceAssetIds,
      renderConfig: { render_profile: profile, prompt_enhancer: true,
        ...(pureT2V ? { conditioning: "t2v", t2v: true } : {}),
        ...(!input.selectedApp && requestedMode === "i2v" ? { requireOpeningFrame: true } : {}) },
      observationIds: [], continuityReviewIds: [], status: "planned", jobIds: [], attempts: 0, errors: [],
    });
  }
  const unresolved: string[] = [];
  if (!input.selectedApp && requestedMode === "i2v")
    unresolved.push("Assign a registered opening frame to each I2V scene before rendering. Keep general reference sheets as production assets.");
  if (requestedMode === "t2v") unresolved.push("Pure T2V: named reference assets are read for their canonical identity blocks only; they are never attached as image conditioning.");
  if (!scenes.some((scene) => scene.characterIds.length)) unresolved.push("No trusted character asset was named in the brief; cast remains editable.");
  if (!scenes.some((scene) => scene.locationIds.length)) unresolved.push("No trusted location asset was named in the brief; location remains editable.");
  return {
    brief, profile, ...(input.seasonId ? { seasonId: input.seasonId } : {}), ...(input.episodeId ? { episodeId: input.episodeId } : {}),
    selectedApplications: unique(scenes.map(scene => scene.selectedApp)), referenceAssets: unique(scenes.flatMap((scene) => scene.referenceAssetIds)),
    renderConfig: { render_profile: profile, prompt_enhancer: true },
    scenes, unresolved, promptStrategy: "director-prompt-enhancer",
  };
}
