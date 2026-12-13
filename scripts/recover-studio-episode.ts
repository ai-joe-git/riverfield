// One-off, idempotent recovery for the paused S01E01-scoped studio commission. It allocates
// S01E26, moves the empty placeholder scenes, restores the canonical character blocks that the
// paused design overwrote, and re-points the run/design at the production's existing SUITE 404
// assets. It never resumes the Studio and never generates media.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../server/registry.ts";
import { ProductionStore } from "../server/production-store.ts";

const ROOT = repoRoot();
const PRODUCTION = "suite-404";
const STUDIO = "studio-suite-404-mxlr54a4";
const EPISODE_TITLE = "The Silent Karaoke";

if (!process.argv.includes("--apply")) {
  console.error(`Refusing to modify production state without --apply. This script is the one-off, idempotent recovery for ${STUDIO}.`);
  process.exit(1);
}
const actor = { kind: "agent" as const, id: "studio-recovery" };
const store = new ProductionStore(join(ROOT, "out"));
const before = store.snapshot(PRODUCTION);
const run = before.productionRuns?.[STUDIO];
if (!run?.studio) throw new Error(`Unknown studio ${STUDIO}`);
const studio: any = run.studio;
const season = before.seasons.find((row) => row.id === (run.seasonId ?? studio.seasonId ?? before.seasons[0]?.id));
if (!season) throw new Error("The production has no season");

const events = readdirSync(join(ROOT, "out", "productions", PRODUCTION, "events"))
  .filter((file) => file.endsWith(".json")).sort()
  .map((file) => JSON.parse(readFileSync(join(ROOT, "out", "productions", PRODUCTION, "events", file), "utf8")) as any);

function blockBefore(id: string, at: string): any | null {
  let found: any = null;
  for (const event of events) {
    if (event.type !== "locked_block.recorded" || event.at >= at) continue;
    const block = event.payload?.block;
    if (block?.id === id) found = block;
  }
  return found;
}

function stripPrefix(text: string): string {
  return String(text ?? "").replace(/^[A-Z][A-Z0-9_ .'-]{0,48}\s+—\s+/u, "").trim();
}

// 1. Allocate the next episode atomically (25 existing episodes -> 26).
const allocated = store.createNextEpisode(PRODUCTION, { seasonId: season.id, title: EPISODE_TITLE }, actor,
  `recover:${STUDIO}:episode`);
if (allocated.episode.number !== 26) throw new Error(`Expected S01E26, got episode ${allocated.episode.number}`);
const episodeId = allocated.episode.id;

// 2. Move the empty placeholders from E01 to E26. They are new records from this paused run;
// no E01 episode metadata or existing scene is touched.
const placeholderIds = ["suite-404-e01-sc001", "suite-404-e01-sc002", "suite-404-e01-sc003", "suite-404-e01-sc004"];
const current = store.snapshot(PRODUCTION);
for (const id of placeholderIds) {
  const scene = current.scenes.find((row) => row.id === id);
  if (!scene) continue;
  if (scene.episodeId !== "suite-404-s01e01" || !id.startsWith("suite-404-e01-sc"))
    throw new Error(`Refusing to move ${id}: it is not a scene created by this commission.`);
  const hasCandidate = Object.values(current.candidates ?? {}).some((candidate: any) =>
    (candidate.bindings ?? []).some((binding: any) => binding.sceneId === id));
  if (hasCandidate) throw new Error(`Refusing to move ${id}: it already has a candidate.`);
}
const sceneTitles = (studio.scenes ?? []).map((scene: any) => scene.title);
for (const [index, title] of sceneTitles.entries()) {
  const id = `${PRODUCTION}-e26-sc${String(index + 1).padStart(3, "0")}`;
  const existing = store.snapshot(PRODUCTION).scenes.find((scene) => scene.id === id);
  const source = studio.scenes?.[index] ?? {};
  if (!existing) store.createScene(PRODUCTION, { id, episodeId, number: index + 1, title,
    characterIds: source.characters ?? [], summary: String(source.synopsis ?? source.action ?? "") },
    actor, `recover:${STUDIO}:scene:${index + 1}`);
  else store.updateScene(PRODUCTION, id, { title, characterIds: source.characters ?? existing.characterIds,
    summary: String(source.synopsis ?? source.action ?? existing.summary ?? "") }, actor, `recover:${STUDIO}:scene-update:${index + 1}`);
}
for (const id of placeholderIds) {
  const scene = store.snapshot(PRODUCTION).scenes.find((row) => row.id === id);
  if (scene) store.removeScene(PRODUCTION, id, actor, `recover:${STUDIO}:remove:${id}`);
}

// 3. Restore canonical CHARACTER blocks overwritten by the paused design.
const restorations = [
  { id: "lb-character-daichi-character-sheet", kind: "CHARACTER" as const },
  { id: "lb-character-yumi-akari-friend-character-sheet", kind: "CHARACTER" as const },
];
const restored: Array<Record<string, unknown>> = [];
for (const row of restorations) {
  const prior = blockBefore(row.id, run.createdAt);
  if (!prior) throw new Error(`No pre-commission version of ${row.id}; refusing a partial recovery.`);
  store.recordLockedBlock(PRODUCTION, {
    id: prior.id, kind: prior.kind, key: prior.key, label: prior.label, text: prior.text,
    aliases: prior.aliases, entityKind: prior.entityKind, status: prior.status,
    source: { ...prior.source, episodeId: undefined },
  }, actor, `recover:${STUDIO}:restore:${row.id}`);
  restored.push({ id: row.id, label: prior.label, version: prior.version });
}
// New duplicate design blocks are archived; existing canonical assets win.
const duplicates = ["lb-setting-karaoke-lounge", "lb-prop-microphone", "lb-prop-lyric-screen", "lb-style-studio-style"];
const archived: string[] = [];
for (const id of duplicates) {
  const block = store.snapshot(PRODUCTION).lockedBlocks[id];
  if (!block || block.status === "archived") continue;
  store.archiveLockedBlock(PRODUCTION, id, actor, `recover:${STUDIO}:archive:${id}`);
  archived.push(id);
}

// 4. Re-point the design and identity at the existing canonical SUITE 404 blocks.
const snapshot = store.snapshot(PRODUCTION);
const block = (id: string) => snapshot.lockedBlocks[id];
const akari = block("lb-character-akari-character-sheet");
const daichi = block("lb-character-daichi-character-sheet");
const karaoke = block("lb-setting-suite-404-karaoke-lounge-master");
const microphone = block("lb-prop-karaoke-microphone-prop");
const style = block("lb-style-suite-404-anime-style");
if (!akari || !daichi || !karaoke || !microphone || !style) throw new Error("Canonical SUITE 404 blocks are incomplete");

const design = JSON.parse(JSON.stringify(studio.design ?? {}));
design.style = style.text;
design.entities = (design.entities ?? []).map((entity: any) => {
  if (entity.key === "AKARI") return { ...entity, label: "Akari", description: stripPrefix(akari.text) };
  if (entity.key === "DAICHI") return { ...entity, label: "Daichi", description: stripPrefix(daichi.text) };
  return entity;
});
design.settings = (design.settings ?? []).map((setting: any) => setting.key === "KARAOKE_LOUNGE" ? {
  ...setting, key: karaoke.key, label: karaoke.label, description: karaoke.text,
  zones: karaoke.zones ?? setting.zones ?? [], fixtures: karaoke.fixtures ?? setting.fixtures ?? [],
} : setting);
design.props = (design.props ?? []).filter((prop: any) => prop.key !== "LYRIC_SCREEN").map((prop: any) =>
  prop.key === "MICROPHONE" ? { ...prop, key: microphone.key, label: microphone.label, description: microphone.text } : prop);

const canonicalCast = (studio.identity?.cast ?? []).map((row: any) => {
  if (row.key === "AKARI") return { ...row, name: "Akari", source: "production-asset", blockId: akari.id, description: stripPrefix(akari.text) };
  if (row.key === "DAICHI") return { ...row, name: "Daichi", source: "production-asset", blockId: daichi.id, description: stripPrefix(daichi.text) };
  return row;
});
const nextScenes = (studio.scenes ?? []).map((scene: any, index: number) => ({
  ...scene, id: `${PRODUCTION}-e26-sc${String(index + 1).padStart(3, "0")}`,
  prompts: undefined, windowSeconds: undefined, compiledAt: undefined, status: "planned",
}));
const nextPlan = (run.scenePlan ?? []).map((scene: any, index: number) => ({
  ...scene, sceneId: `${PRODUCTION}-e26-sc${String(index + 1).padStart(3, "0")}`,
  status: "planned", candidateId: undefined, observationIds: [], attempts: 0, errors: [],
}));
const nextStudio = {
  ...studio, seasonId: season.id, episodeId, episodeTitle: EPISODE_TITLE, episodeNumber: 26,
  design, identity: { ...(studio.identity ?? {}), style: style.text, cast: canonicalCast,
    settings: [{ key: karaoke.key, name: karaoke.label, description: karaoke.text, blockId: karaoke.id }] },
  scenes: nextScenes, options: { ...(studio.options ?? {}), style: style.text },
  progress: { ...(studio.progress ?? {}), stage: "write", message: `Recovered to S01E26 (${EPISODE_TITLE}) after an episode-scoping error; paused before writing.`, updatedAt: new Date().toISOString() },
};
store.updateProductionRun(PRODUCTION, STUDIO, {
  episodeId, seasonId: season.id, title: EPISODE_TITLE, scenePlan: nextPlan, studio: nextStudio,
}, actor, `recover:${STUDIO}:run`);

const report = {
  schema: 1, recoveredAt: new Date().toISOString(), productionId: PRODUCTION, studioId: STUDIO,
  episodeId, episodeNumber: allocated.episode.number, episodeTitle: allocated.episode.title,
  previousEpisodeId: run.episodeId, previousTitle: run.title,
  restoredBlocks: restored, archivedDuplicateBlocks: archived,
  canonicalBlocks: { akari: akari.id, daichi: daichi.id, karaoke: karaoke.id, microphone: microphone.id, style: style.id },
  scenes: nextStudio.scenes.map((scene: any) => ({ id: scene.id, title: scene.title })),
  runStatus: store.snapshot(PRODUCTION).productionRuns?.[STUDIO]?.status,
};
const directory = join(ROOT, "docs", "validation", "studio-recovery");
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, `${STUDIO}.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
