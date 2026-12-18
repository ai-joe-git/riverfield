import { z } from "zod";
import { InputError } from "./input-error.ts";
import type { ProductionSnapshot } from "./production-types.ts";

export const productionSlug = z.string().max(128)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "must be a lowercase slug (a-z, 0-9, hyphen)");
export const productionAssetInput = z.object({
  productionId: productionSlug,
  episodeId: productionSlug.optional(),
  sceneId: productionSlug.optional(),
  productionTitle: z.string().trim().min(1).max(200).optional(),
  episodeTitle: z.string().trim().min(1).max(200).optional(),
  sceneTitle: z.string().trim().min(1).max(200).optional(),
  sceneNumber: z.number().int().min(1).max(100000).optional(),
  label: z.string().trim().min(1).max(160),
  category: z.enum(["characters", "environments", "props", "scene-frames", "renders", "episodes", "references"]),
  frameRole: z.enum(["first", "last"]).optional(),
});

export type ProductionAssetScope = z.infer<typeof productionAssetInput>;
export type RenderProductionScope = { productionId: string; episodeId?: string; sceneId?: string; asset?: ProductionAssetScope; lineage?: import("./production-types.ts").AssetLineage };

export function checkedProductionScope(snapshot: ProductionSnapshot, scope: RenderProductionScope): RenderProductionScope {
  const scene = scope.sceneId && snapshot.scenes.find(item => item.id === scope.sceneId);
  if (scope.sceneId && !scene) throw new InputError("Unknown scene in this production.");
  if (scope.episodeId && !snapshot.episodes.some(item => item.id === scope.episodeId))
    throw new InputError("Unknown episode in this production.");
  if (scene && scope.episodeId && scene.episodeId !== scope.episodeId)
    throw new InputError("The scene belongs to a different episode.");
  const episodeId = scope.episodeId || (scene ? scene.episodeId : undefined);
  return { ...scope, ...(episodeId ? { episodeId } : {}) };
}

const referenceArt: Partial<Record<ProductionAssetScope["category"], string>> = {
  characters: "Make a professional character reference sheet on a plain neutral background. Include full-body front, three-quarter, side and back views at the same scale and a head close-up. Every view shows the same person, proportions, facial features, colors, clothing and accessories. Align the views cleanly, leave space between them and keep the entire silhouette visible. Keep the production's visual style. No text, decorative frames or extra characters.",
  environments: "Make a polished, consistently lit environment reference with a readable layout, clear materials, foreground and background depth, and the defining architectural details. Show the place empty. No people, figures, silhouettes, reflections of people, crowds or character portraits.",
  props: "Make a clean reference of one prop on a neutral background. Show its overall silhouette and useful alternate views with consistent construction, materials, scale and color. Keep the object fully visible. No hands or people.",
};

export function productionImageValues(app: string, values: Record<string, unknown>, asset?: ProductionAssetScope,
  options: { preserveValues?: boolean } = {}) {
  if (app !== "h3-image" && app !== "h3-image-edit") {
    if (asset?.frameRole || asset?.category === "scene-frames") throw new InputError("Scene frames require h3-image-edit.");
    return values;
  }
  if (asset?.category === "scene-frames" && (app !== "h3-image-edit" || !asset.frameRole))
    throw new InputError("For a scene frame, use h3-image-edit and select frameRole first or last.");
  if (asset?.frameRole && asset.category !== "scene-frames")
    throw new InputError("frameRole belongs to the scene-frames category.");
  // Execution-only MCP calls own the exact prompt and every workflow parameter. Production
  // metadata is recorded for archiving, never appended to the prompt or used to change values.
  if (options.preserveValues) return values;
  const format = asset?.category === "scene-frames"
    ? `Compose the ${asset.frameRole} frame as one complete cinematic still for this scene. Use the supplied pictures as identity, costume, prop and environment references. Show the actual shot composition and action pose. No reference-sheet panels, borders or text. Keep the camera, lighting and identities consistent with the scene brief.`
    : asset ? referenceArt[asset.category] : undefined;
  const prompt = typeof values.prompt === "string" ? values.prompt.trim() : "";
  return { ...values, resolution: values.resolution ?? 2, ...(app === "h3-image-edit" ? { resize: true } : {}),
    ...(format && prompt ? { prompt: `${prompt}\n\n${format}` } : {}) };
}
