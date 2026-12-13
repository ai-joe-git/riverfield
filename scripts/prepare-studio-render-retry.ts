// Prepare the paused S01E26 render for a fresh submission after the 13:26 replay. It clears the
// failed job/error and returns scene 1 to planned, but PRESERVES the render-attempt counter so the
// next request key (render:<attempts+1>) cannot collide with the failed History entry.
// It does not resume, submit or render.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../server/registry.ts";
import { ProductionStore } from "../server/production-store.ts";

const ROOT = repoRoot();
const PRODUCTION = "suite-404";
const STUDIO = "studio-suite-404-mxlr54a4";
const actor = { kind: "agent" as const, id: "studio-recovery" };

if (!process.argv.includes("--apply")) {
  console.error(`Refusing to modify production state without --apply. This is the retry preparation for ${STUDIO}.`);
  process.exit(1);
}

const store = new ProductionStore(join(ROOT, "out"));
const before = store.snapshot(PRODUCTION);
const run = before.productionRuns?.[STUDIO];
if (!run?.studio) throw new Error(`Unknown studio ${STUDIO}`);
if (run.status === "running") throw new Error("Pause the Studio before preparing a retry.");

const studio = run.studio;
const scene = run.scenePlan[0];
const preservedAttempts = scene.attempts;
const nextRequestKey = `run:${run.id}:${scene.sceneId}:render:${preservedAttempts + 1}`;
const staleJobs = run.jobs.filter((job) => job.sceneId === scene.sceneId && job.kind === "render");
const resolved = /H3_OPTIMIZED_PROFILE_UNAVAILABLE|LIVE_RENDER_failed/;

const scenePlan = run.scenePlan.map((row, index) => index !== 0 ? row : {
  ...row, status: "planned" as const, attempts: preservedAttempts, errors: [], jobIds: [],
  candidateId: undefined, observationIds: [], continuityReviewIds: [], validation: undefined,
});
const jobs = run.jobs.filter((job) => !staleJobs.includes(job));
const errors = run.errors.filter((error) => !resolved.test(error));

store.updateProductionRun(PRODUCTION, STUDIO, {
  status: "paused", stage: "awaiting_human", currentSceneIndex: 0, scenePlan, jobs, errors,
  studio: { ...studio, progress: { ...studio.progress, stage: "render",
    message: `Retry prepared after a replayed failed History entry; plan ${(studio.plannedDurationSeconds ?? 0).toFixed(2)}s, next render attempt ${preservedAttempts + 1}.`,
    updatedAt: new Date().toISOString() } },
}, actor, `retry:${STUDIO}:fresh-attempt:${run.revision}`);

const after = store.snapshot(PRODUCTION).productionRuns![STUDIO];
const report = {
  schema: 1, preparedAt: new Date().toISOString(), productionId: PRODUCTION, studioId: STUDIO,
  status: after.status, stage: after.stage,
  plannedDurationSeconds: after.studio!.plannedDurationSeconds,
  nativePrompts: after.studio!.scenes.reduce((sum, row) => sum + (row.prompts?.length ?? 0), 0),
  intelligenceReceipts: (after.studio!.intelligence ?? []).length,
  preservedAttempts, nextRequestKey,
  clearedFailedJobs: staleJobs.map((job) => ({ sceneId: job.sceneId, jobId: job.jobId, status: job.status })),
  clearedErrors: run.errors.filter((error) => resolved.test(error)).length,
  note: "The failed History entry stays on disk as evidence; the next attempt uses a new request key. No resume, submit or media.",
};
mkdirSync(join(ROOT, "docs", "validation", "studio-compile"), { recursive: true });
writeFileSync(join(ROOT, "docs", "validation", "studio-compile", `${STUDIO}-retry-prepared.json`),
  JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
