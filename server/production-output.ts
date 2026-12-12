import { constants, copyFileSync, existsSync, linkSync, mkdirSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { Asset } from "./production-types.ts";
import type { ProductionStore } from "./production-store.ts";
import type { RenderProductionScope } from "./production-assets.ts";

type GeneratedOutput = { path: string; file: string; name?: string; type: string };

/** Slot-based identifiers reconcile the exact same outputs on every History read or retry. */
export function archiveProductionOutputs(store: ProductionStore, outDir: string, scope: RenderProductionScope,
    runId: string, app: string, outputs: GeneratedOutput[], buildId?: string) {
  let snapshot = store.snapshot(scope.productionId);
  const build = buildId ? snapshot.assetBuilds[buildId] : undefined;
  if (build?.status === "completed") return build.assetIds.map(id => snapshot.assets[id]).filter(Boolean);
  const actor = { kind: "system", id: "asset-build" } as const;
  const indexed: Asset[] = [];
  for (const [index, output] of outputs.entries()) {
    if (output.type !== "image" && output.type !== "video" && output.type !== "audio") continue;
    if (!output.path) continue;
    const id = build ? `build-${build.id}-${index + 1}` : `asset-${runId}-${index + 1}`;
    const existing = snapshot.assets[id];
    if (existing) { indexed.push(existing); continue; }
    const dir = resolve(outDir, "productions", scope.productionId, "generated-assets");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, id + extname(output.file));
    if (!existsSync(path)) {
      try { linkSync(output.path, path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        copyFileSync(output.path, path, constants.COPYFILE_EXCL);
      }
    }
    const label = scope.asset?.label || build?.label || `${app} — ${runId}`;
    snapshot = store.indexAsset(scope.productionId, {
      id, kind: output.type, sourceRunId: runId, path,
      label: outputs.length > 1 ? `${label} — ${output.name || output.file}` : label,
      category: scope.asset?.category || build?.category || (output.type === "video" ? "renders" : "references"),
      tags: [app, ...(scope.episodeId ? [`episode:${scope.episodeId}`] : []), ...(scope.sceneId ? [`scene:${scope.sceneId}`] : []),
        ...(scope.asset?.frameRole ? [`frame:${scope.asset.frameRole}`] : [])],
      ...(scope.lineage ? { lineage: { ...scope.lineage, sourceRunId: scope.lineage.sourceRunId ?? runId,
        scope: { productionId: scope.productionId, ...(scope.episodeId ? { episodeId: scope.episodeId } : {}),
          ...(scope.sceneId ? { sceneIds: [scope.sceneId] } : {}) } } } : {}),
    }, actor, `asset:history:${runId}:${index}`);
    if (snapshot.assets[id]) indexed.push(snapshot.assets[id]);
  }
  if (build?.status === "pending" && indexed.length)
    store.completeAssetBuild(scope.productionId, build.id, runId, indexed.map(asset => asset.id), actor);
  return indexed;
}
