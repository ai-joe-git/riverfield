// Final operational handoff for a paused Studio whose only blocker was the H3 optimized runtime
// preflight. It verifies the live worker, then removes the superseded failed-render job and the
// resolved preflight error so the paused plan reports clean readiness. It never resumes or renders.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../server/registry.ts";
import { ProductionStore } from "../server/production-store.ts";
import { Runner } from "../server/runner.ts";
import { createH3OptimizedPlan, verifyH3OptimizedRuntime } from "../server/h3-optimized-profile.ts";

const ROOT = repoRoot();
const PRODUCTION = "suite-404";
const STUDIO = "studio-suite-404-mxlr54a4";
if (!process.argv.includes("--apply")) {
  console.error(`Refusing to modify production state without --apply. This is the readiness handoff for ${STUDIO}.`);
  process.exit(1);
}

// Live runtime preflight: worker pid, all seven environment flags and the three node classes.
await verifyH3OptimizedRuntime(new Runner(), createH3OptimizedPlan());

const store = new ProductionStore(join(ROOT, "out"));
const before = store.snapshot(PRODUCTION);
const run = before.productionRuns?.[STUDIO];
if (!run?.studio) throw new Error(`Unknown studio ${STUDIO}`);
if (run.status !== "paused") throw new Error(`The Studio is ${run.status}; this handoff only finalizes a paused run.`);
const studio = run.studio;
const planned = studio.plannedDurationSeconds ?? 0;
if (planned < 85) throw new Error(`The persisted plan is ${planned}s; the pacing replan did not complete.`);

const resolved = /H3_OPTIMIZED_PROFILE_UNAVAILABLE|RIVERFIELD_TE_|RIVERFIELD_H3_COND/;
const superseded = (job: (typeof run.jobs)[number]) => {
  if (job.kind !== "render" || job.status !== "failed") return false;
  const scene = run.scenePlan.find((row) => row.sceneId === job.sceneId);
  return !!scene && !scene.candidateId && scene.observationIds.length === 0 && scene.status === "planned";
};
const jobs = run.jobs.filter((job) => !superseded(job));
const errors = run.errors.filter((error) => !resolved.test(error));
const removedErrors = run.errors.filter((error) => resolved.test(error));
const removedJobs = run.jobs.filter((job) => superseded(job));

store.updateProductionRun(PRODUCTION, STUDIO, {
  jobs, errors,
  studio: { ...studio, progress: { ...studio.progress,
    message: `Runtime preflight verified; ${planned.toFixed(2)}s plan ready from ${studio.scenes.reduce((sum, scene) => sum + (scene.prompts?.length ?? 0), 0)} cached native prompts. Paused before rendering.`,
    updatedAt: new Date().toISOString() } },
}, { kind: "agent", id: "studio" }, `finalize:${STUDIO}:runtime-ready:${run.revision}`);

const after = store.snapshot(PRODUCTION).productionRuns![STUDIO];
const report = {
  schema: 1, finalizedAt: new Date().toISOString(), productionId: PRODUCTION, studioId: STUDIO,
  runtimePreflight: "verified: worker pid, seven environment flags and three node classes",
  status: after.status, stage: after.stage,
  episodeId: studio.episodeId, episodeTitle: studio.episodeTitle,
  plannedDurationSeconds: after.studio!.plannedDurationSeconds,
  compilePlanVersion: after.studio!.compilePlanVersion,
  nativePrompts: after.studio!.scenes.reduce((sum, scene) => sum + (scene.prompts?.length ?? 0), 0),
  intelligenceReceipts: (after.studio!.intelligence ?? []).length,
  removedResolvedErrors: removedErrors.length,
  removedSupersededJobs: removedJobs.map((job) => ({ kind: job.kind, sceneId: job.sceneId, status: job.status })),
  renderSubmitted: false, mediaGenerated: false, studioResumed: false,
};
mkdirSync(join(ROOT, "docs", "validation", "studio-compile"), { recursive: true });
writeFileSync(join(ROOT, "docs", "validation", "studio-compile", `${STUDIO}-readiness.json`),
  JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
