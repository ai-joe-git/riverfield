// Deterministic studio planning. The LLM writes story and dialogue; this module owns arithmetic:
// how many acts and scenes a requested runtime needs, how the duration is distributed, and what
// makes a screenplay invalid before any GPU time is spent.
import { windowBudget } from "./pacing.ts";
import type { StudioDialogue, StudioScenePlan, StudioShot } from "./studio-types.ts";

export const STUDIO_MIN_SECONDS = 20;
export const STUDIO_MAX_SECONDS = 36_000;

const clean = (value: string) => value.replace(/\s+/g, " ").trim();
const slug = (value: string) =>
  clean(value).toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

export type ActScaffold = {
  actCount: number;
  acts: Array<{ index: number; title: string; purpose: string; sceneCount: number; seconds: number }>;
  sceneCount: number;
  secondsPerScene: number;
  /** Long productions are written act by act; this bounds every writer context. */
  writerChunks: Array<{ act: number; from: number; to: number }>;
};

const roman = (n: number) => ["I", "II", "III", "IV", "V", "VI", "VII"][n - 1] ?? String(n);

/**
 * A 30-second sketch and a 30-minute episode use the same hierarchy; only the counts change.
 * Scenes are never forced to a fixed number of equal windows: this sets planning targets and
 * the compiler sizes every native window from its own content afterwards.
 */
export function planActs(durationSeconds: number): ActScaffold {
  const duration = Math.max(STUDIO_MIN_SECONDS, Math.min(STUDIO_MAX_SECONDS, Number(durationSeconds) || 180));
  let actCount: number;
  let sceneCount: number;
  if (duration <= 45) { actCount = 1; sceneCount = 2; }
  else if (duration <= 90) { actCount = 1; sceneCount = Math.max(3, Math.round(duration / 22)); }
  else if (duration <= 240) { actCount = 3; sceneCount = Math.max(6, Math.round(duration / 16)); }
  else if (duration <= 600) { actCount = 3; sceneCount = Math.round(duration / 18); }
  else { actCount = 5; sceneCount = Math.round(duration / 20); }
  sceneCount = Math.max(actCount, Math.min(240, sceneCount));
  const purposes = duration <= 45
    ? ["Open on the situation and land the joke."]
    : duration <= 240
      ? ["Establish the ordinary world and the comedic promise.", "Escalate: the plan fails in a surprising way.", "Pay off the promise and land the final button."]
      : ["Establish the world, the cast and the season question.", "Complicate the relationships and raise the stakes.", "Turn the midpoint: the plan visibly fails.", "Consequences: the cast has to choose.", "Resolve the episode and leave one new thread."];
  const acts: ActScaffold["acts"] = Array.from({ length: actCount }, (_, i) => ({
    index: i + 1, title: `Act ${roman(i + 1)}`, purpose: purposes[Math.min(i, purposes.length - 1)], sceneCount: 0, seconds: 0,
  }));
  const base = Math.floor(sceneCount / actCount);
  const remainder = sceneCount % actCount;
  const counts = acts.map((_, i) => base + (i < remainder ? 1 : 0));
  const secondsPerScene = Math.round((duration / sceneCount) * 100) / 100;
  let scenes = 0;
  const sized = acts.map((act, i) => {
    act.sceneCount = counts[i];
    scenes += counts[i];
    return { ...act, seconds: Math.round(counts[i] * secondsPerScene * 100) / 100 };
  });
  // The writer writes at most six scenes per inference so a long episode never needs one giant
  // context. Chunks never cross an act boundary.
  const writerChunks: ActScaffold["writerChunks"] = [];
  let from = 1;
  for (const act of sized) {
    for (let start = 0; start < act.sceneCount; start += 6) {
      const to = Math.min(act.sceneCount, start + 6);
      writerChunks.push({ act: act.index, from: from + start, to: from + to - 1 });
    }
    from += act.sceneCount;
  }
  return { actCount, acts: sized, sceneCount: scenes, secondsPerScene, writerChunks };
}

export function slugifyTitle(title: string) {
  const value = slug(title);
  return value || "studio-production";
}

export type ScaffoldScene = Pick<StudioScenePlan, "id" | "number" | "act" | "title" | "targetSeconds">;

/** A placeholder scene plan the writer fills in; it carries only deterministic structure. */
export function scaffoldScenes(scaffold: ActScaffold, { productionSlug, episodeSlug = "e01" }: { productionSlug: string; episodeSlug?: string }): ScaffoldScene[] {
  const scenes: ScaffoldScene[] = [];
  let number = 1;
  for (const act of scaffold.acts) {
    for (let i = 0; i < act.sceneCount; i += 1) {
      scenes.push({
        id: `${productionSlug}-${episodeSlug}-sc${String(number).padStart(3, "0")}`,
        number, act: act.index, title: `${act.title} · Scene ${i + 1}`, targetSeconds: scaffold.secondsPerScene,
      });
      number += 1;
    }
  }
  return scenes;
}

export type ScriptIssue = { scene: number; code: string; message: string; blocking: boolean };
export type ScriptValidation = { performed: true; issues: ScriptIssue[]; totalSeconds: number; shortfallSeconds: number; overrunSeconds: number };

const MAX_LINES_PER_SECOND = 0.22;

/** Validate the written screenplay before prompt compilation. Arithmetic and completeness only. */
export function validateScreenplay(scenes: StudioScenePlan[], opts: {
  requestedSeconds: number; castKeys: string[]; language?: string; tolerance?: number;
}): ScriptValidation {
  const issues: ScriptIssue[] = [];
  const cast = new Set(opts.castKeys.map((key) => key.toUpperCase()));
  const ids = new Set<string>();
  let total = 0;
  scenes.forEach((scene, index) => {
    const at = index + 1;
    if (ids.has(scene.id)) issues.push({ scene: at, code: "duplicate-id", message: `Duplicate scene id ${scene.id}`, blocking: true });
    ids.add(scene.id);
    if (!Number.isFinite(scene.targetSeconds) || scene.targetSeconds < 3 || scene.targetSeconds > 150)
      issues.push({ scene: at, code: "duration", message: `Scene ${at} targets ${scene.targetSeconds}s; each scene must be 3–150s.`, blocking: true });
    if (!clean(scene.action)) issues.push({ scene: at, code: "no-action", message: `Scene ${at} has no action.`, blocking: true });
    if (!scene.shots.length) issues.push({ scene: at, code: "no-shots", message: `Scene ${at} has no shot.`, blocking: true });
    if (scene.shots.length > 8) issues.push({ scene: at, code: "too-many-shots", message: `Scene ${at} has ${scene.shots.length} shots; group beats so one native window stays coherent.`, blocking: false });
    for (const line of scene.dialogue) {
      if (!clean(line.line)) issues.push({ scene: at, code: "empty-line", message: `Scene ${at} has an empty dialogue line.`, blocking: true });
      if (!line.offscreen && line.speaker && line.speaker !== "AMBIENT" && cast.size && !cast.has(line.speaker.toUpperCase()))
        issues.push({ scene: at, code: "unknown-speaker", message: `Scene ${at}: speaker ${line.speaker} is not in the resolved cast.`, blocking: true });
    }
    const words = scene.dialogue.reduce((sum, line) => sum + clean(line.line).split(/\s+/).filter(Boolean).length, 0);
    if (words > Math.max(12, Math.ceil(scene.targetSeconds * 4.2 * MAX_LINES_PER_SECOND * 5)))
      issues.push({ scene: at, code: "overfull", message: `Scene ${at} writes ${words} words for ${scene.targetSeconds}s; cut dialogue or split the scene.`, blocking: false });
    total += scene.targetSeconds;
  });
  const tolerance = opts.tolerance ?? 0.15;
  const shortfall = Math.max(0, Math.round((opts.requestedSeconds * (1 - tolerance) - total) * 100) / 100);
  const overrun = Math.max(0, Math.round((total - opts.requestedSeconds * (1 + tolerance)) * 100) / 100);
  if (shortfall > 0) issues.push({ scene: 0, code: "shortfall", message: `The written scenes cover ${total.toFixed(1)}s, ${shortfall.toFixed(1)}s short of the requested runtime. Add real scenes, never padding.`, blocking: false });
  if (overrun > 0) issues.push({ scene: 0, code: "overrun", message: `The written scenes run ${overrun.toFixed(1)}s past the requested runtime. Cut material or accept the longer cut.`, blocking: false });
  return { performed: true, issues, totalSeconds: Math.round(total * 100) / 100, shortfallSeconds: shortfall, overrunSeconds: overrun };
}

/**
 * Group written shots into native H3 windows. A window is a coherent continuous beat: it may
 * carry several cuts, but it never splits a spoken exchange at the cut that matters. Windows are
 * content-sized later; this only decides the grouping and the dialogue budget.
 */
export function groupShotsIntoWindows(scene: Pick<StudioScenePlan, "shots" | "dialogue" | "targetSeconds">): Array<{ shots: StudioShot[]; targetSeconds: number }> {
  const maxWindow = 15;
  const windows: Array<{ shots: StudioShot[]; targetSeconds: number }> = [];
  let current: StudioShot[] = [];
  const perShot = scene.targetSeconds / Math.max(1, scene.shots.length);
  let seconds = 0;
  for (const shot of scene.shots) {
    const projected = seconds + perShot;
    if (current.length && projected > maxWindow + 0.01) {
      windows.push({ shots: current, targetSeconds: Math.max(3, Math.min(maxWindow, seconds)) });
      current = [];
      seconds = 0;
    }
    current.push(shot);
    seconds += perShot;
  }
  if (current.length) windows.push({ shots: current, targetSeconds: Math.max(3, Math.min(maxWindow, seconds)) });
  return windows;
}

/** The natural spoken budget for a compiled window, reused by the compiler and the QA gate. */
export function dialogueBudget(seconds: number, language = "en") {
  return windowBudget(Math.round(seconds * 24), { language });
}

export function normalizeDialogue(value: unknown, castKeys: string[]): StudioDialogue[] {
  const cast = new Map(castKeys.map((key) => [key.toUpperCase(), key]));
  if (!Array.isArray(value)) return [];
  const out: StudioDialogue[] = [];
  for (const raw of value.slice(0, 40)) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const line = clean(String(row.line ?? row.text ?? ""));
    if (!line) continue;
    const requested = String(row.speaker ?? "").toUpperCase();
    const keys = [...cast.values()];
    const matched = cast.get(requested)
      ?? keys.find((key) => requested.includes(key))
      ?? keys.find((key) => key.startsWith(requested) || requested.startsWith(key.split("_")[0]));
    const speaker = matched ?? (requested.slice(0, 40) || "AMBIENT");
    out.push({ speaker, line: line.slice(0, 900), ...(row.offscreen === true ? { offscreen: true } : {}) });
  }
  return out;
}

/** Keep the first 8 shots and give each one a stable id. */
export function normalizeShots(value: unknown, sceneNumber: number): StudioShot[] {
  const rows = Array.isArray(value) ? value : [];
  const shots: StudioShot[] = [];
  rows.slice(0, 8).forEach((raw, index) => {
    const row = (raw && typeof raw === "object" ? raw : { description: String(raw ?? "") }) as Record<string, unknown>;
    const description = clean(String(row.description ?? row.action ?? row.shot ?? ""));
    if (!description) return;
    const rawSpeaker = typeof row.speaker === "string" ? clean(row.speaker).slice(0, 120) : "";
    const voice = /^(.*?)(?:[ _-]off[ _-]?screen)$/i.exec(rawSpeaker)?.[1]?.replace(/_/g, " ").trim();
    const speaker = row.speaker === null || voice ? null : rawSpeaker || undefined;
    const size = ["wide", "medium", "close"].includes(String(row.size)) ? row.size as StudioShot["size"] : undefined;
    const cast = Array.isArray(row.cast) ? row.cast.map((value) => ({
      id: String(value?.id ?? ""), position: clean(String(value?.position ?? "")), depth: clean(String(value?.depth ?? "")),
    })) : undefined;
    const dialogue = Array.isArray(row.dialogue) ? row.dialogue.map((value) => ({
      line: clean(String(value?.line ?? "")), startSeconds: Number(value?.startSeconds ?? NaN),
      endSeconds: Number(value?.endSeconds ?? NaN), ...(value?.voice || voice || row.voice ? { voice: clean(String(value?.voice || voice || row.voice)) } : {}),
    })) : undefined;
    const line = row.line ? clean(String(row.line)).slice(0, 900) : undefined;
    shots.push({ id: `s${String(sceneNumber).padStart(3, "0")}-shot${index + 1}`, description: description.slice(0, 1200),
      camera: clean(String(row.camera ?? row.camera_move ?? "")).slice(0, 240), ...(speaker !== undefined ? { speaker } : {}), ...(line ? { line } : {}),
      size, cast, dialogue, maxHeadHeightPct: row.maxHeadHeightPct == null ? undefined : Number(row.maxHeadHeightPct),
      startSeconds: row.startSeconds == null ? undefined : Number(row.startSeconds),
      endSeconds: row.endSeconds == null ? undefined : Number(row.endSeconds),
    });
  });
  return shots;
}
