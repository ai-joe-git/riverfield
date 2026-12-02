// Durable server-side Director plans.
//
// A validated plan owns its exact window geometry and prompts. External agents execute it by
// id, so a large timeline never has to be copied back into a tool argument and re-parsed (and
// never gets truncated by an intermediate bridge). The store is file-backed, local-only and
// bounded; expired plans are removed on access.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashValue, type ProductionSnapshot } from "./production-types.ts";

export type DirectorPlanWindow = {
  start: number;
  end: number;
  prompt: string;
  /** Typed, per-window identity bindings; authoritative over prompt-name inference. */
  identities?: Record<string, unknown>;
  images?: number[];
  audios?: number[];
  first_frame?: number;
  last_frame?: number;
};

export type DirectorPlanMode = "t2v" | "fl2va" | "i2v" | "ref2va" | "pika" | "ltx";

export type DirectorPlanInput = {
  app: string;
  mode: DirectorPlanMode;
  productionId?: string;
  sceneId?: string;
  requestedSeconds?: number | null;
  requiredPrompts?: number;
  windows: DirectorPlanWindow[];
  frames: number;
  seconds: number;
  segmentLengths?: number[];
  overlapFrames?: number;
  requiredWords?: Array<{ seconds: number; language: string; unit: "word" | "char"; min: number; comfortable: number; max: number }>;
  pacing?: unknown;
  /** The result of an actual prompt audit, never a hard-coded status. */
  promptValidation?: unknown;
  shortfallSeconds?: number;
  overrunSeconds?: number;
  note?: string;
  /** Optional render defaults validated with the plan (seed, enhancer choice). */
  defaults?: Record<string, unknown>;
};

export type DirectorPlan = DirectorPlanInput & {
  id: string;
  revision: number;
  createdAt: string;
  expiresAt: string;
  hash: string;
};

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOWS = 64;
const MAX_PROMPT = 12000;

const legal = (length: number) => Number.isInteger(length) && length >= 5 && length <= 3592 && (length - 5) % 17 === 0;

function planHash(plan: Omit<DirectorPlan, "hash" | "createdAt" | "expiresAt" | "revision">): string {
  return hashValue({
    app: plan.app, mode: plan.mode, productionId: plan.productionId ?? null, sceneId: plan.sceneId ?? null,
    requestedSeconds: plan.requestedSeconds ?? null, windows: plan.windows,
    frames: plan.frames, seconds: plan.seconds, segmentLengths: plan.segmentLengths ?? null,
    overlapFrames: plan.overlapFrames ?? 0, requiredWords: plan.requiredWords ?? null,
    defaults: plan.defaults ?? null,
  });
}

function validate(input: DirectorPlanInput): DirectorPlanInput {
  if (!input || typeof input.app !== "string" || !input.app.trim()) throw new Error("A plan needs an app id.");
  if (!Array.isArray(input.windows) || input.windows.length < 1 || input.windows.length > MAX_WINDOWS)
    throw new Error(`A plan needs 1..${MAX_WINDOWS} windows.`);
  const overlap = input.overlapFrames ?? 0;
  if (!(overlap === 0 || overlap === 1 || legal(overlap))) throw new Error("Plan overlap must be 0, 1 or 5 + 17*n frames.");
  let previousEnd = 0;
  const windows = input.windows.map((window, index) => {
    if (!window || !Number.isInteger(window.start) || !Number.isInteger(window.end) ||
        window.start < 0 || !legal(window.end - window.start))
      throw new Error(`Window ${index + 1} needs integer boundaries and a 5 + 17*n length.`);
    if (index && window.start !== previousEnd - overlap)
      throw new Error(`Window ${index + 1} does not continue the hard-cut timeline.`);
    if (typeof window.prompt !== "string" || window.prompt.length > MAX_PROMPT)
      throw new Error(`Window ${index + 1} needs a prompt under ${MAX_PROMPT} characters.`);
    previousEnd = window.end;
    return {
      start: window.start, end: window.end, prompt: window.prompt,
      ...(window.identities && typeof window.identities === "object" && !Array.isArray(window.identities) ? { identities: window.identities } : {}),
      ...(Array.isArray(window.images) ? { images: window.images.map(Number) } : {}),
      ...(Array.isArray(window.audios) ? { audios: window.audios.map(Number) } : {}),
      ...(Number.isInteger(window.first_frame) ? { first_frame: window.first_frame } : {}),
      ...(Number.isInteger(window.last_frame) ? { last_frame: window.last_frame } : {}),
    };
  });
  const frames = windows.at(-1)!.end;
  if (input.frames !== undefined && input.frames !== frames) throw new Error("The plan frames do not match its windows.");
  return {
    ...input,
    windows,
    frames,
    seconds: Math.round((frames / 24) * 1000) / 1000,
    segmentLengths: windows.map((window) => window.end - window.start),
    overlapFrames: overlap,
    requiredPrompts: input.requiredPrompts ?? windows.length,
  };
}

export class DirectorPlanStore {
  private readonly dir: string;
  private readonly ttlMs: number;

  constructor(outDir: string, options: { ttlMs?: number } = {}) {
    this.dir = join(outDir, "plans");
    this.ttlMs = Math.max(60_000, Math.min(7 * 24 * 60 * 60 * 1000, Number(options.ttlMs) || DEFAULT_TTL_MS));
  }

  private file(id: string) {
    if (!/^plan_[a-f0-9-]{20,}$/i.test(id)) throw new Error("Invalid plan id.");
    return join(this.dir, `${id}.json`);
  }

  private write(plan: DirectorPlan) {
    mkdirSync(this.dir, { recursive: true });
    const file = this.file(plan.id);
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(plan), { mode: 0o600 });
    renameSync(temp, file);
    return plan;
  }

  save(input: DirectorPlanInput, id?: string): DirectorPlan {
    this.prune();
    const checked = validate(input);
    const now = Date.now();
    const existing = id ? this.get(id) : null;
    const planId = id ?? `plan_${randomUUID()}`;
    const plan: DirectorPlan = {
      ...checked,
      id: planId,
      revision: (existing?.revision ?? 0) + 1,
      createdAt: existing?.createdAt ?? new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlMs).toISOString(),
      hash: "",
    };
    plan.hash = planHash(plan);
    return this.write(plan);
  }

  get(id: string): DirectorPlan | null {
    try {
      const file = this.file(id);
      if (!existsSync(file)) return null;
      const plan = JSON.parse(readFileSync(file, "utf8")) as DirectorPlan;
      if (!plan || plan.id !== id || !plan.expiresAt) return null;
      if (Date.parse(plan.expiresAt) <= Date.now()) { this.remove(id); return null; }
      return plan;
    } catch {
      return null;
    }
  }

  remove(id: string): boolean {
    try { unlinkSync(this.file(id)); return true; } catch { return false; }
  }

  prune(): number {
    if (!existsSync(this.dir)) return 0;
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith(".json")) continue;
      const file = join(this.dir, name);
      try {
        const plan = JSON.parse(readFileSync(file, "utf8")) as DirectorPlan;
        if (!plan.expiresAt || Date.parse(plan.expiresAt) <= Date.now()) { unlinkSync(file); removed += 1; }
      } catch {
        try { if (Date.now() - statSync(file).mtimeMs > this.ttlMs) { unlinkSync(file); removed += 1; } } catch { /* ignore */ }
      }
    }
    return removed;
  }
}

/** The creative payload a plan owns; callers may only supply render settings around it. */
export const PLAN_OWNED_KEYS = ["segment_prompts", "global_prompt", "prompt", "advanced_timeline_json"] as const;

export function planSegmentWindows(plan: DirectorPlan): string {
  return JSON.stringify({ windows: plan.windows, videos: [], audios: [] });
}

/** Merge a plan into a render request without letting the caller replace its timeline. */
export function valuesFromPlan(plan: DirectorPlan, values: Record<string, unknown>): Record<string, unknown> {
  for (const key of PLAN_OWNED_KEYS)
    if (values[key] !== undefined) throw new Error(`A plan owns ${key}; execute it by plan_id and pass only render settings.`);
  // The executor may echo the plan's own compiled timeline back (the MCP does); it just may
  // not replace it with a different one.
  const compiled = planSegmentWindows(plan);
  if (values.segment_windows !== undefined && values.segment_windows !== compiled)
    throw new Error("A plan owns the timeline; its windows are authoritative.");
  if (plan.productionId && values.production_id && values.production_id !== plan.productionId)
    throw new Error("The plan belongs to another production.");
  if (plan.sceneId && values.production_scene_id && values.production_scene_id !== plan.sceneId)
    throw new Error("The plan belongs to another scene.");
  return {
    ...values,
    segment_windows: compiled,
    segment_count: plan.windows.length,
    ...(plan.productionId ? { production_id: values.production_id ?? plan.productionId } : {}),
    ...(plan.sceneId ? { production_scene_id: values.production_scene_id ?? plan.sceneId } : {}),
  };
}

/** A compact execution receipt: enough to prove identity, never the full timeline. */
export function planSummary(plan: DirectorPlan) {
  const validation = (plan.promptValidation ?? { performed: false, status: "not_performed" }) as { performed?: boolean; status?: string };
  return {
    plan_id: plan.id,
    plan_revision: plan.revision,
    plan_hash: plan.hash,
    app: plan.app,
    mode: plan.mode,
    ready: plan.windows.every((window) => window.prompt.trim().length > 0) && validation.performed !== false && validation.status !== "failed",
    requiredPrompts: plan.requiredPrompts,
    promptValidation: plan.promptValidation ?? {
      performed: false, status: "not_performed", checked: 0, issues: [],
      reason: "this plan predates prompt validation; recreate it with plan_segments to audit it",
    },
    frames: plan.frames,
    seconds: plan.seconds,
    segmentFrames: plan.segmentLengths?.[0] ?? null,
    segmentSeconds: plan.segmentLengths?.[0] ? Math.round((plan.segmentLengths[0] / 24) * 1000) / 1000 : null,
    segmentLengths: plan.segmentLengths,
    overlapFrames: plan.overlapFrames,
    requiredWords: plan.requiredWords,
    pacing: plan.pacing,
    ...(plan.requestedSeconds !== undefined ? { requestedSeconds: plan.requestedSeconds } : {}),
    ...(plan.shortfallSeconds !== undefined ? { shortfallSeconds: plan.shortfallSeconds } : {}),
    ...(plan.overrunSeconds !== undefined ? { overrunSeconds: plan.overrunSeconds } : {}),
    ...(plan.note ? { note: plan.note } : {}),
    execute: { tool: "run_app", plan_id: plan.id, note: "Pass render settings only; the plan owns the timeline, prompts and scope." },
    ...(plan.expiresAt ? { expires_at: plan.expiresAt } : {}),
  };
}

/** Used by the UI/CLI when a plan should be validated against a production scope. */
export function planMatchesProduction(plan: DirectorPlan, snapshot: ProductionSnapshot): boolean {
  return !plan.productionId || plan.productionId === snapshot.production.id;
}
