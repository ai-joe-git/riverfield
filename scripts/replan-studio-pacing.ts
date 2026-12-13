// One-off pacing replan for a paused Studio whose compiled native prompts predate the corrected
// allocator. It reuses the cached prompts, rebuilds the render plan, and leaves the Studio paused
// before any GPU work. Any attempt to call Halogen aborts the operation instead of spending tokens.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, loadRegistry } from "../server/registry.ts";
import { ProductionStore } from "../server/production-store.ts";
import { Runner } from "../server/runner.ts";
import { StudioService } from "../server/studio.ts";
import { sceneReferences } from "../server/studio-references.ts";
import { studioSceneCompileKey } from "../server/studio-compile.ts";
import { PACING_VERSION } from "../server/pacing.ts";

const ROOT = repoRoot();
const PRODUCTION = "suite-404";
const STUDIO = "studio-suite-404-mxlr54a4";

if (!process.argv.includes("--apply")) {
  console.error(`Refusing to modify production state without --apply. This is the pacing replan for ${STUDIO}.`);
  process.exit(1);
}

const outDir = join(ROOT, "out");
const store = new ProductionStore(outDir);
const before = store.snapshot(PRODUCTION);
const run = before.productionRuns?.[STUDIO];
if (!run?.studio) throw new Error(`Unknown studio ${STUDIO}`);
if (run.status === "running") throw new Error("The Studio is running; pause it before re-planning.");
const studio: any = run.studio;
if (studio.compilePlanVersion === PACING_VERSION && !process.argv.includes("--force"))
  throw new Error(`The plan is already at pacing version ${PACING_VERSION}; pass --force to rebuild the persisted render plan.`);

const apps = new Map(loadRegistry(ROOT).apps.map((app) => [app.id, app]));
const enhancer = apps.get("prompt-enhancer");
// The cached prompts are only reusable if every scene still matches its dependency key.
for (const scene of studio.scenes) {
  if (!scene.prompts?.length || !scene.windowSeconds?.length) throw new Error(`${scene.id} has no compiled prompts.`);
  const refs = studio.options.pureT2V ? { assets: [], byBlock: new Map(), missing: [] }
    : sceneReferences(before, studio.identity, scene, studio.options.references, studio.design);
  const key = studioSceneCompileKey({ scene, identity: studio.identity, snapshot: before,
    ...(enhancer ? { enhancer } : {}), style: studio.options.style, tone: studio.options.tone,
    language: studio.options.language, pureT2V: studio.options.pureT2V,
    shotContract: !!studio.shotContract, dialogueFree: studio.design?.dialogueFree === true,
    ...(studio.design ? { design: studio.design } : {}), refs });
  if (scene.compileKey !== key)
    throw new Error(`${scene.id}: the persisted prompts no longer match their dependencies; refusing a silent Halogen rewrite.`);
}

const receiptsBefore = (studio.intelligence ?? []).length;
let halogens = 0;
const service = new StudioService({
  store, runner: new Runner(), apps, outDir, autoStart: false, allowLegacyText: false,
  localText: async () => {
    halogens += 1;
    throw new Error("UNEXPECTED_HALOGEN_CALL: the replan must reuse the eight cached native prompts.");
  },
  localComplete: async () => {
    halogens += 1;
    throw new Error("UNEXPECTED_HALOGEN_CALL: the replan must not write a new screenplay.");
  },
  log: (message) => console.log(`[replan] ${message}`),
});

const beforeSeconds = studio.plannedDurationSeconds ?? 0;
const receipt = await service.replan(STUDIO, PRODUCTION);
const after = store.snapshot(PRODUCTION).productionRuns![STUDIO];
const afterStudio: any = after.studio;
if (halogens !== 0) throw new Error(`The replan attempted ${halogens} Halogen call(s); refusing to keep the result.`);
if ((afterStudio.intelligence ?? []).length !== receiptsBefore)
  throw new Error("The replan changed the durable intelligence receipts.");
if (after.status !== "paused") throw new Error(`The replan left the run ${after.status}; it must stay paused before rendering.`);

const report = {
  schema: 1, replannedAt: new Date().toISOString(), productionId: PRODUCTION, studioId: STUDIO,
  pacingVersion: PACING_VERSION,
  episodeId: studio.episodeId, episodeTitle: studio.episodeTitle,
  before: { plannedDurationSeconds: beforeSeconds,
    scenes: studio.scenes.map((scene: any) => ({ id: scene.id, windows: scene.windowSeconds })) },
  after: { plannedDurationSeconds: afterStudio.plannedDurationSeconds,
    scenes: afterStudio.scenes.map((scene: any) => ({ id: scene.id, windows: scene.windowSeconds,
      prompts: scene.prompts?.length ?? 0, reused: scene.compileWindows?.length ?? 0 })) },
  intelligenceReceiptsBefore: receiptsBefore, intelligenceReceiptsAfter: (afterStudio.intelligence ?? []).length,
  halogensCalled: halogens,
  status: after.status, stage: after.stage,
  receipt: { status: receipt.status, stage: receipt.stage, plannedDurationSeconds: receipt.plannedDurationSeconds },
  note: "Native prompts and receipts are unchanged; only window lengths, scene render plans and the pacing version were rewritten. No render, diffusion prompt, reference or media.",
};
mkdirSync(join(ROOT, "docs", "validation", "studio-compile"), { recursive: true });
writeFileSync(join(ROOT, "docs", "validation", "studio-compile", `${STUDIO}-replan.json`),
  JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
