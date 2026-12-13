// Backfill the content-addressed compilation key for scenes that were compiled before durable
// checkpoints existed. It keeps the existing native prompts and window lengths byte-for-byte and
// only records which dependency set they belong to, so a later recompile can reuse them safely.
// It never resumes, recompiles, renders or generates media.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../server/registry.ts";
import { ProductionStore } from "../server/production-store.ts";
import { loadRegistry } from "../server/registry.ts";
import { sceneReferences } from "../server/studio-references.ts";
import { studioSceneCompileKey } from "../server/studio-compile.ts";

const ROOT = repoRoot();
const PRODUCTION = "suite-404";
const STUDIO = "studio-suite-404-mxlr54a4";
const actor = { kind: "agent" as const, id: "studio-recovery" };

if (!process.argv.includes("--apply")) {
  console.error(`Refusing to modify production state without --apply. This is the checkpoint backfill for ${STUDIO}.`);
  process.exit(1);
}

const store = new ProductionStore(join(ROOT, "out"));
const snapshot = store.snapshot(PRODUCTION);
const run = snapshot.productionRuns?.[STUDIO];
if (!run?.studio) throw new Error(`Unknown studio ${STUDIO}`);
const studio: any = run.studio;
const apps = new Map(loadRegistry(ROOT).apps.map((app) => [app.id, app]));
const enhancer = apps.get("prompt-enhancer");

let changed = 0;
const scenes = studio.scenes.map((scene: any) => {
  if (scene.compileKey) return scene;
  if (!scene.prompts?.length || !scene.windowSeconds?.length) return scene;
  const refs = studio.options.pureT2V
    ? { assets: [], byBlock: new Map<string, number>(), missing: [] }
    : sceneReferences(snapshot, studio.identity, scene, studio.options.references, studio.design);
  const compileKey = studioSceneCompileKey({
    scene, identity: studio.identity, snapshot, ...(enhancer ? { enhancer } : {}),
    style: studio.options.style, tone: studio.options.tone, language: studio.options.language,
    pureT2V: studio.options.pureT2V, shotContract: !!studio.shotContract,
    dialogueFree: studio.design?.dialogueFree === true,
    ...(studio.design ? { design: studio.design } : {}), refs,
  });
  changed += 1;
  return { ...scene, compileKey };
});

if (changed) {
  store.updateProductionRun(PRODUCTION, STUDIO, {
    studio: { ...studio, scenes, updatedAt: new Date().toISOString() },
  }, actor, `backfill:${STUDIO}:compile-keys:${run.revision}`);
}

const report = {
  schema: 1, backfilledAt: new Date().toISOString(), productionId: PRODUCTION, studioId: STUDIO,
  scenes: scenes.map((scene: any) => ({ id: scene.id, title: scene.title, prompts: scene.prompts?.length ?? 0,
    windowSeconds: scene.windowSeconds, compileKey: scene.compileKey, compileWindows: scene.compileWindows?.length ?? 0 })),
  changed, note: "Native prompts and window lengths are unchanged; only the dependency key was recorded. No resume, render or media.",
};
mkdirSync(join(ROOT, "docs", "validation", "studio-compile"), { recursive: true });
writeFileSync(join(ROOT, "docs", "validation", "studio-compile", `${STUDIO}-backfill.json`),
  JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
