// One-off, idempotent reset of the S01E26 Studio after a resume wrote deterministic fallback
// scenes while the persisted run was still paused. It restores the recovered pre-resume plan,
// invalidates the false screenplay review, corrects dialogueFree and the canonical environment,
// and removes the invented setting. It does not resume, render or create media.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../server/registry.ts";
import { ProductionStore } from "../server/production-store.ts";
import { planActs } from "../server/studio-plan.ts";

const ROOT = repoRoot();
const PRODUCTION = "suite-404";
const STUDIO = "studio-suite-404-mxlr54a4";
const actor = { kind: "agent" as const, id: "studio-recovery" };

if (!process.argv.includes("--apply")) {
  console.error(`Refusing to modify production state without --apply. This is the one-off reset for ${STUDIO}.`);
  process.exit(1);
}

const store = new ProductionStore(join(ROOT, "out"));
const before = store.snapshot(PRODUCTION);
const run = before.productionRuns?.[STUDIO];
if (!run?.studio) throw new Error(`Unknown studio ${STUDIO}`);
const studio: any = run.studio;

const events = readdirSync(join(ROOT, "out", "productions", PRODUCTION, "events"))
  .filter((file) => file.endsWith(".json")).sort()
  .map((file) => JSON.parse(readFileSync(join(ROOT, "out", "productions", PRODUCTION, "events", file), "utf8")) as any);

const recovered = events.find((event) => event.commandKey === `recover:${STUDIO}:run`);
const recoveredScenes: any[] = recovered?.payload?.run?.studio?.scenes ?? [];
const sceneById = new Map(recoveredScenes.map((scene) => [scene.id, scene]));

const productionScenes = new Map(before.scenes.filter((scene) => scene.episodeId === studio.episodeId).map((scene) => [scene.id, scene]));
const scenePlan = run.scenePlan.map((row: any, index: number) => {
  const id = `suite-404-e26-sc${String(index + 1).padStart(3, "0")}`;
  const plan = sceneById.get(id) ?? sceneById.get(row.sceneId) ?? {};
  const production = productionScenes.get(id) ?? productionScenes.get(row.sceneId);
  return {
    ...row, sceneId: id,
    title: production?.title ?? plan.title ?? row.title,
    objective: production?.title ?? plan.synopsis ?? plan.action ?? row.objective,
    characterIds: (production?.characterIds ?? plan.characters ?? row.characterIds ?? []) as string[],
    intendedEvents: [], dialogueRequirements: [], locationIds: [], propIds: [],
    observationIds: [], continuityReviewIds: [], jobIds: [],
    status: "planned" as const, attempts: 0, errors: [], candidateId: undefined,
  };
});

const scenes = scenePlan.map((row: any, index: number) => {
  const plan = sceneById.get(row.sceneId) ?? {};
  const production = productionScenes.get(row.sceneId);
  return {
    id: row.sceneId, number: index + 1, act: plan.act ?? 1,
    title: production?.title ?? plan.title ?? row.title,
    location: plan.location ?? "", characters: row.characterIds,
    synopsis: production?.summary ?? plan.synopsis ?? "", action: plan.action ?? "",
    dialogue: plan.dialogue ?? [], shots: plan.shots ?? [],
    targetSeconds: plan.targetSeconds ?? row.targetDurationSeconds ?? 22.5,
    transition: index === scenePlan.length - 1 ? "end" as const : "cut" as const,
    soundscape: plan.soundscape, music: plan.music,
    status: "planned" as const, attempts: 0,
  };
});

const blocks = before.lockedBlocks;
const canonical = (id: string) => {
  const block = blocks[id];
  if (!block) throw new Error(`Canonical block ${id} is missing`);
  return block;
};
const style = canonical("lb-style-suite-404-anime-style");
const daichi = canonical("lb-character-daichi-character-sheet");
const akari = canonical("lb-character-akari-character-sheet");
const karaoke = canonical("lb-setting-suite-404-karaoke-lounge-master");
const microphone = canonical("lb-prop-karaoke-microphone-prop");
const stripPrefix = (text: string) => String(text ?? "").replace(/^[A-Z][A-Z0-9_ .'-]{0,48}\s+—\s+/u, "").trim();
const blockByLabel = (label: string) => Object.values(blocks).find((block: any) =>
  block.kind === "CHARACTER" && (block.label === label || block.key === label.toUpperCase()));

const design = JSON.parse(JSON.stringify(studio.design ?? {}));
design.style = style.text;
design.dialogueFree = false;
design.constraints = ["original brief musical phrases only", "concise natural dialogue", "no text overlays",
  "no narration", "keep native sound", "coherent audiovisual continuity", "expressive anime timing"];
design.entities = (design.entities ?? []).map((entity: any) => {
  const block = entity.key === "DAICHI" ? daichi : entity.key === "AKARI" ? akari : blockByLabel(entity.label);
  return block ? { ...entity, label: block.label.replace(/\s+(?:Character\s+)?Sheet$/i, ""), description: stripPrefix(block.text) } : entity;
});
design.settings = [{
  key: karaoke.key, label: karaoke.label, description: karaoke.text,
  // The canonical environment owns its zones and fixtures. Invented fixtures from the failed
  // design are discarded rather than preserved.
  zones: karaoke.zones ?? [], fixtures: karaoke.fixtures ?? [],
}];
design.props = [{
  key: microphone.key, label: microphone.label, description: microphone.text, critical: true,
}];

const identity = {
  ...(studio.identity ?? {}), style: style.text,
  cast: (studio.identity?.cast ?? []).map((row: any) => {
    const block = row.key === "DAICHI" ? daichi : row.key === "AKARI" ? akari : blockByLabel(row.name);
    return block ? { ...row, name: block.label.replace(/\s+(?:Character\s+)?Sheet$/i, ""), blockId: block.id,
      source: "production-asset" as const, description: stripPrefix(block.text) } : row;
  }),
  settings: [{ key: karaoke.key, name: karaoke.label, description: karaoke.text, blockId: karaoke.id }],
};

// Remove the invented "the established setting" that the fallback scenes created.
const invented = ["lb-setting-the-established-setting"];
for (const id of invented) {
  const block = store.snapshot(PRODUCTION).lockedBlocks[id];
  if (block && block.status !== "archived")
    store.archiveLockedBlock(PRODUCTION, id, actor, `reset:${STUDIO}:archive:${id}`);
}

const scaffold = planActs(studio.requestedDurationSeconds);
const nextStudio = {
  ...studio,
  // The production title is separate from the episode title. Keeping them apart makes the next
  // preparation allocate the same suite-404-e26 scene ids as the durable scene plan.
  title: before.production.title,
  episodeTitle: studio.episodeTitle ?? run.title,
  design, identity,
  designQa: undefined,
  scenes,
  options: { ...(studio.options ?? {}), style: style.text },
  scriptReview: {
    performed: false, issues: [], repairs: [],
    acts: scaffold.acts.map((act) => ({ index: act.index, title: act.title, scenes: act.sceneCount, seconds: act.seconds })),
    totalSeconds: 0,
  },
  intelligence: [],
  limitations: [],
  progress: {
    ...(studio.progress ?? {}), stage: "write", sceneIndex: 0, scenesTotal: scenes.length,
    completedScenes: 0, percent: 0,
    message: "Reset after a pre-Halogen resume wrote fallback scenes: the screenplay is unwritten, the false review is invalidated, and S01E26 is paused before writing.",
    updatedAt: new Date().toISOString(),
  },
};

store.updateProductionRun(PRODUCTION, STUDIO, {
  status: "paused", stage: "awaiting_human", currentSceneIndex: 0,
  scenePlan, jobs: [], errors: [], provisionalFacts: [], studio: nextStudio,
}, actor, `reset:${STUDIO}:run`);

const report = {
  schema: 1, resetAt: new Date().toISOString(), productionId: PRODUCTION, studioId: STUDIO,
  episodeId: studio.episodeId, episodeTitle: studio.episodeTitle, status: "paused",
  removedFallbackScenes: ["suite-404-the-silent-karaoke-e26-sc001", "suite-404-the-silent-karaoke-e26-sc002",
    "suite-404-the-silent-karaoke-e26-sc003", "suite-404-the-silent-karaoke-e26-sc004"],
  scenes: scenes.map((scene: any) => ({ id: scene.id, title: scene.title, status: scene.status })),
  scriptReviewPerformed: nextStudio.scriptReview.performed,
  dialogueFree: design.dialogueFree,
  environment: { key: karaoke.key, blockId: karaoke.id, assetIds: karaoke.source?.assetIds ?? [] },
  microphone: { key: microphone.key, blockId: microphone.id, assetIds: microphone.source?.assetIds ?? [] },
  archivedInventedBlocks: invented,
  noMediaGenerated: true, studioResumed: false,
};
const directory = join(ROOT, "docs", "validation", "studio-recovery");
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, `${STUDIO}-reset.json`), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
