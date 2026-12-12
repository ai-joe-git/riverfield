// Lightweight, read-only instrumentation for a DWD window.
//
// The installed H3/SLA nodes already log the facts that matter: the actual sequence length, the
// sparse attention summary, the dense fall-through warning and each model load. This module taps
// that append-only log from the Riverfield process and attaches the lines observed while one
// window ran to its durable part. It never talks to the GPU, never changes SLA settings and does
// nothing at all when no local log is configured/readable (a remote backend simply has no tap).
import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs";

export type AttentionEvent = {
  at: string;
  kind: "summary" | "dense-fallthrough" | "sparse-path" | "installed";
  seqLen?: number;
  sparsePct?: number;
  denseFallthroughs?: number;
  line: string;
};

export type ModelLoadEvent = { at: string; model?: string; loadedMb?: number; line: string };

/** The opt-in line emitted at the real attention dispatch boundary by the installed SLA node. */
export type AttentionStageEvent = {
  at: string;
  kind: "stage";
  seqLen?: number;
  q?: string;
  k?: string;
  v?: string;
  backend?: string;
  mode?: string;
  reason?: string;
  minSeqLen?: number;
  denseSteps?: string;
  denseLastSteps?: number;
  denseLayers?: string;
  step?: string;
  converted?: string;
  upcast?: string;
  patch?: string;
  model?: string;
  line: string;
};

/** Reference/text conditioning diagnostic emitted by MiniMaxH3ReferenceToVideo. */
export type ConditioningEvent = {
  at: string;
  kind: "cond";
  stage?: string;
  fields: Record<string, string>;
  line: string;
};

export type DiagnosticEvent = AttentionEvent | ModelLoadEvent | AttentionStageEvent | ConditioningEvent;

export type DwdDiagnostics = {
  lines: number;
  attention: AttentionEvent[];
  loads: ModelLoadEvent[];
  stages: AttentionStageEvent[];
  conditioning: ConditioningEvent[];
};

const ANSI = /\x1b\[[0-9;]*m/g;

export function parseDiagnosticLine(raw: string, at = new Date().toISOString()): DiagnosticEvent | undefined {
  const line = raw.replace(ANSI, "").trim();
  if (!line) return undefined;
  const conditioning = /\[H3Utils\]\[cond\]\s+(.*)$/i.exec(line);
  if (conditioning) {
    const fields = Object.fromEntries([...conditioning[1].matchAll(/([A-Za-z_]+)=([^\s]+)/g)].map((match) => [match[1], match[2]]));
    return { at, kind: "cond", stage: fields.stage, fields, line };
  }
  const stage = /\[H3Utils\]\[diag\]\s+(.*)$/i.exec(line);
  if (stage) {
    const fields = Object.fromEntries([...stage[1].matchAll(/([A-Za-z_]+)=([^\s]+)/g)].map((match) => [match[1], match[2]]));
    const number = (value: string | undefined) => value !== undefined && Number.isFinite(Number(value)) ? Number(value) : undefined;
    return { at, kind: "stage", seqLen: number(fields.S), q: fields.q, k: fields.k, v: fields.v,
      backend: fields.backend, mode: fields.mode, reason: fields.reason,
      minSeqLen: number(fields.min_seq_len), denseSteps: fields.dense_steps,
      denseLastSteps: number(fields.dense_last_steps), denseLayers: fields.dense_layers,
      step: fields.step, converted: fields.converted, upcast: fields.upcast,
      patch: fields.patch, model: fields.model, line };
  }
  if (/\[H3Utils\]\s+SLA/i.test(line)) {
    const summary = /S=(\d+)\b.*?(\d+(?:\.\d+)?)%\s+sparse.*?(\d+)\s+dense fall-throughs/i.exec(line);
    if (summary) return { at, kind: "summary", seqLen: Number(summary[1]), sparsePct: Number(summary[2]),
      denseFallthroughs: Number(summary[3]), line };
    const dense = /(\d+)\s+dense fall-throughs/i.exec(line);
    if (dense) return { at, kind: "dense-fallthrough", denseFallthroughs: Number(dense[1]), line };
    const sparse = /sparse path\s*=\s*([^\s,]+)/i.exec(line);
    if (sparse) return { at, kind: "sparse-path", line };
    if (/SLA installed/i.test(line)) return { at, kind: "installed", line };
    return undefined;
  }
  const load = /Requested to load\s+([A-Za-z0-9_.-]+)/.exec(line);
  if (load) return { at, model: load[1], line };
  const loaded = /loaded completely;\s*([\d.]+)\s*MB loaded/i.exec(line);
  if (loaded) return { at, loadedMb: Number(loaded[1]), line };
  return undefined;
}

/**
 * Tail one append-only file. Bounded: at most 256 KiB per poll. A missing/rotated file resets the
 * offset instead of throwing; a read error simply returns no events.
 */
export class BackendLogTap {
  private readonly path: string;
  private offset = 0;
  private started = false;
  constructor(path = process.env.RIVERFIELD_COMFY_LOG || "/tmp/opencode/riverfield/backend.log") { this.path = path; }
  enabled(): boolean { return Boolean(this.path) && existsSync(this.path); }
  poll(maxBytes = 256 * 1024): DiagnosticEvent[] {
    if (!this.enabled()) return [];
    let size = 0;
    try { size = statSync(this.path).size; } catch { return []; }
    if (!this.started) { this.started = true; this.offset = size; return []; } // only lines from now on
    if (size < this.offset) this.offset = 0; // truncated/rotated
    if (size === this.offset) return [];
    const length = Math.min(maxBytes, size - this.offset);
    const buffer = Buffer.alloc(length);
    let fd: number | undefined;
    try {
      fd = openSync(this.path, "r");
      const read = readSync(fd, buffer, 0, length, this.offset);
      this.offset += read;
      const events: DiagnosticEvent[] = [];
      for (const line of buffer.subarray(0, read).toString("utf-8").split("\n")) {
        const event = parseDiagnosticLine(line);
        if (event) events.push(event);
      }
      return events;
    } catch { return []; }
    finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
  }
}

export function summarizeDiagnostics(events: DiagnosticEvent[]): DwdDiagnostics {
  const attention = events.filter((event): event is AttentionEvent => "kind" in event && event.kind !== "stage" && event.kind !== "cond");
  const stages = events.filter((event): event is AttentionStageEvent => "kind" in event && event.kind === "stage");
  const conditioning = events.filter((event): event is ConditioningEvent => "kind" in event && event.kind === "cond");
  const loads = events.filter((event): event is ModelLoadEvent => !("kind" in event));
  // Keep the durable record bounded: the last summary, the dense warning, the sparse path, one
  // line per distinct dispatch stage and the conditioning lines are enough to explain a window.
  return { lines: events.length,
    attention: attention.slice(-8),
    loads: loads.filter((event) => event.model || event.loadedMb).slice(-12),
    stages: stages.slice(-16),
    conditioning: conditioning.slice(-32) };
}

/** A compact History/MCP summary: actual S, dispatch and loaded model names for one window. */
export function diagnosticsSummary(diagnostics: DwdDiagnostics | undefined) {
  if (!diagnostics) return null;
  const summary = [...diagnostics.attention].reverse().find((event) => event.kind === "summary");
  const dense = diagnostics.attention.filter((event) => event.kind === "dense-fallthrough").at(-1);
  // A dense warning alone carries no sequence length. Keep seqLen null instead of borrowing
  // another window's S; that would turn an unproven threshold claim into a false fact.
  return {
    seqLen: summary?.seqLen ?? null,
    sparsePct: summary?.sparsePct ?? null,
    denseFallthroughs: summary?.denseFallthroughs ?? dense?.denseFallthroughs ?? null,
    sparsePath: diagnostics.attention.some((event) => event.kind === "sparse-path"),
    loadedModels: [...new Set(diagnostics.loads.map((event) => event.model).filter(Boolean))],
    loadedMb: diagnostics.loads.filter((event) => event.loadedMb).map((event) => event.loadedMb),
    dispatch: diagnostics.stages.map((stage) => ({
      seqLen: stage.seqLen ?? null, q: stage.q ?? null, k: stage.k ?? null, v: stage.v ?? null,
      backend: stage.backend ?? null, mode: stage.mode ?? null, reason: stage.reason ?? null,
      minSeqLen: stage.minSeqLen ?? null, denseSteps: stage.denseSteps ?? null,
      denseLayers: stage.denseLayers ?? null, step: stage.step ?? null,
      converted: stage.converted ?? null, upcast: stage.upcast ?? null,
    })),
    conditioning: diagnostics.conditioning.map((event) => ({ stage: event.stage ?? null, ...event.fields }) as Record<string, string | null>),
  };
}
