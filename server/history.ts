import type { RenderProductionScope } from "./production-assets.ts";
// The history: every run started from the web UI, kept on disk so results outlive the backend's
// retention, a closed tab and a server restart.
//   out/history/<id>/meta.json        what ran: app, values, preset, status, timings, outputs, error
//   out/history/<id>/input-<x>.<ext>  the files it was given
//   out/history/<id>/out-<n>.<ext>    what it made
// A run is recorded before it is submitted, because submitting to a cold GPU can take minutes:
// the UI shows it as "starting" right away instead of a spinner on a button.
// On a hosted demo each run belongs to the visitor who started it (`owner`, from guard.ts): every read, file,
// cancel and delete takes that visitor and sees only their runs. Locally there is no owner and nothing is filtered.
// @ts-ignore Shared Director render slot resolver.
import { endpointInput } from "../web/js/director-mode.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ComfyEvent } from "@comfyorg/sdk";
import { isFileInput, type App } from "./registry.ts";
import type { FileValue, Frame, Values } from "./runner.ts";
import type { LocalWriterReceipt } from "./local-writer.ts";

export type Status = "starting" | "queued" | "running" | "succeeded" | "failed" | "canceled" | "expired" | "lost";
const TERMINAL = new Set<Status>(["succeeded", "failed", "canceled", "expired", "lost"]);
const MEDIA = new Set(["image", "video", "audio", "file", "text"]);   // file: 3D models (.glb) from Save3DAdvanced
const execFileAsync = promisify(execFile);

/** Rendering facts recorded with a run: what was resolved, not what a form claimed. */
export type RenderMeta = Record<string, unknown>;
/** How a run relates to another one (a Production render points back to its preview). */
export type Lineage = {
  relation?: string;
  preview?: string;
  production?: string;
  productions?: string[];
  note?: string;
  [key: string]: unknown;
};

/** Last decoded frame of a clip, written as a normal JPEG next to the run. CPU-only. */
async function extractLastFrame(video: string, out: string): Promise<void> {
  const run = (seek: string) => execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-sseof", seek,
    "-i", video, "-update", "1", "-pix_fmt", "rgb24", out,
  ], { timeout: 120_000 });
  try {
    await run("-0.1");
  } catch {
    // Very short or odd containers can reject a 0.1 s seek; decode the tail instead.
    await run("-1");
  }
}

export type Entry = {
  id: string;
  app: string;
  requestKey?: string;
  status: Status;
  job: string | null;
  created: string;
  started: string | null;
  finished: string | null;
  /** execution time on the GPU (started → finished), when the backend reports both */
  seconds: number | null;
  /** wall time from pressing Generate to the result, cold starts and queueing included */
  total: number | null;
  values: Record<string, unknown>;
  preset: string | null;
  inputs: { id: string; type: string; file: string; name: string }[];
  outputs: { file: string; type: string; name: string; node: string }[];
  /** resolved render profile, native generation geometry, final output estimate and upscale factor */
  render?: RenderMeta;
  /** preview/production relationship; both outputs stay in the history */
  lineage?: Lineage;
  /** Optional Production Engine association; the canonical decision is never stored here. */
  production?: RenderProductionScope;
  productionAssetIds?: string[];
  /** Native local-writer evidence: backend, model, prompt/reference hashes and actual parameters. */
  writer?: LocalWriterReceipt[];
  /** Generation receipt: actual backend, pinned engine revision, parameters, timings, file hash and output metadata. */
  receipt?: Record<string, unknown>;
  /** Mandatory SuperPrompt compilation record (brief, compiled conditioning, compiler/model/config, timing, references). */
  compilation?: Record<string, unknown>;
  /** Audio duration contract and final assembly timeline audit, when applicable. */
  duration_contract?: Record<string, unknown>;
  error: { message: string; class_type?: string | null; node?: string | null; code?: string; issues?: string[]; details?: Record<string, unknown> } | null;
  /** Per-node wall time observed from the backend's own progress stream. Cheap: it never asks
   *  the device to synchronize. `ms` is set only when an actual ComfyUI execution boundary
   *  (`executed`) closed the node. A progress transition gives `lastKnownMs`, never a measured
   *  duration; a cancellation or lost stream gives `interrupted`/`unknown` and never closes a
   *  previously completed node at the cancellation timestamp. */
  timings?: {
    nodes: Array<{
      id: string;
      class: string | null;
      startedAt: string;
      /** Only for a node closed by an actual execution boundary. */
      endedAt?: string;
      /** Only a measured node duration, from an executed event. */
      ms?: number;
      /** Last progress observed for this node; a lower bound, not a measured duration. */
      lastKnownMs?: number;
      lastProgressAt?: string;
      state: "measured" | "last-known" | "unknown" | "interrupted";
      source: "executed-event" | "progress-transition" | "job-end" | "cancel";
      interruptedAt?: string;
    }>;
    totalMs?: number;
    terminalStatus?: Status;
    measuredNodes?: number;
    interruptedNodes?: number;
    unknownNodes?: number;
  };
  /** the visitor who started it, on a hosted demo; never sent to the browser */
  owner?: string;
};

/** The part of the SDK's Job the history uses (tests pass a fake). */
export type JobLike = {
  readonly id: string;
  readonly status: string;
  readonly outputs: readonly { name: string; type: string; nodeId: string; contentType: string; toBytes(): Promise<Uint8Array> }[];
  readonly error: { message?: string; class_type?: string | null; node_id?: string | null } | null | undefined;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly progress?: { value: number; step: number | null; steps: number | null; currentNodeClass: string | null } | null;
  readonly queuePosition?: number | null;
  events(signal?: AbortSignal): AsyncIterable<ComfyEvent>;
  wait(timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
  cancel(signal?: AbortSignal): Promise<unknown>;
};


/** What the history needs to know about an app: its declared output nodes, how many nodes its workflow
 * has (for the progress bar) and the class of a node id (for the "KSampler 4/8" label). */
export type AppInfo = { outputs: string[]; nodes: number; classOf: (id: string) => string | null };

export type HistoryOptions = {
  onContact?: () => void;
  appInfo?: (appId: string) => AppInfo | undefined;
  /** The raw event stream of a job, read without the SDK (see Meter). Absent: job.events() is used. */
  frames?: (jobId: string, signal: AbortSignal) => AsyncIterable<Frame>;
  /** A fresh handle on a job, for a second look when the backend says "expired" the moment it ends (see follow). */
  recheck?: (jobId: string) => Promise<JobLike>;
};

type Live = {
  job?: JobLike;
  cancelRequested?: boolean;
  progress: { value: number; step: number | null; steps: number | null; node: string | null } | null;
  queue: number | null;
  preview: { bytes: Uint8Array; type: string; n: number } | null;
};

/**
 * Our own progress figure, because the stream's `value` cannot be shown as it comes. comfy-api-proxy derives it
 * from ComfyUI's progress_state, which only lists the nodes touched so far: after the first node finishes and
 * before the next starts the frame says 1/1 = 1.0. The SDK's job.events() then drops every later frame as
 * "going backwards" (first web runs through the gateway, 23 oct: the bar sat at 100 % for two minutes). So the
 * bar is (nodes finished + the running node's step fraction) / the workflow's node count, never backwards and
 * never full before the job ends. Per-node `progress` frames (nodes_total 0) carry the sampler steps.
 */
export class Meter {
  private done = 0;
  private total: number;
  private classOf: (id: string) => string | null;
  value = 0;
  step: number | null = null;
  steps: number | null = null;
  node: string | null = null;

  constructor(expectedNodes: number, classOf: (id: string) => string | null = () => null) {
    this.total = Math.max(1, expectedNodes);
    this.classOf = classOf;
  }

  /** Feed one progress snapshot (an SSE frame's data or the SDK's Progress); returns the figure to show. */
  feed(d: { value?: unknown; nodes_done?: unknown; nodes_total?: unknown; step?: unknown; steps?: unknown; current_node?: unknown }) {
    const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
    const nodesTotal = n(d.nodes_total) ?? 0;
    if (nodesTotal > 0) {
      this.done = Math.max(this.done, n(d.nodes_done) ?? 0);
      this.total = Math.max(this.total, nodesTotal);
    }
    const step = n(d.step), steps = n(d.steps);
    const inNode = steps && steps > 0 && step !== null ? Math.min(1, Math.max(0, step / steps)) : 0;
    this.value = Math.max(this.value, Math.min(0.99, (this.done + inNode) / this.total));
    if (steps && steps > 1) { this.step = step; this.steps = steps; } else if (nodesTotal > 0) { this.step = null; this.steps = null; }
    const id = typeof d.current_node === "string" ? d.current_node : null;
    if (id) this.node = this.classOf(id) ?? this.node;
    return { value: this.value, step: this.step, steps: this.steps, node: this.node };
  }
}

const ID = /^\d{8}-\d{9}-[0-9a-f]{4}$/;
const EXT: Record<string, string> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
  "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
  "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/flac": ".flac", "audio/ogg": ".ogg", "audio/mp4": ".m4a",
  "text/plain": ".txt",
};

function newId(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const day = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}`;
  const time = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}${p(now.getUTCMilliseconds(), 3)}`;
  return `${day}-${time}-${randomBytes(2).toString("hex")}`;
}

/** A short lowercase extension we are willing to put on disk. */
function safeExt(name: string | undefined, type: string | undefined): string {
  const fromName = extname(name ?? "").toLowerCase();
  if (/^\.[a-z0-9]{1,5}$/.test(fromName)) return fromName;
  return EXT[(type ?? "").split(";")[0].trim()] ?? ".bin";
}

const VIDEO_EXT = new Set([".mp4", ".webm", ".mov", ".mkv", ".gif"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".flac", ".ogg", ".m4a", ".opus"]);
const MODEL_EXT = new Set([".glb", ".gltf", ".obj", ".fbx", ".stl", ".ply", ".usdz", ".spz"]);

/** What the file is, by its extension first: core SaveVideo and CreateVideo report their mp4 under
 * `images` (with `animated: true`), so the SDK calls it an image and the web would draw it in an <img>.
 * (First web run of morph, 23 oct: a blank card for a good video.) */
function mediaKind(ext: string, sdkType: string): "image" | "video" | "audio" | "model" | "text" {
  if (ext === ".txt" || sdkType === "text") return "text";
  if (MODEL_EXT.has(ext)) return "model";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  return sdkType === "video" || sdkType === "audio" ? sdkType : "image";
}

function normStatus(s: string): Status {
  if (s === "canceling") return "running";
  return (["queued", "running", "succeeded", "failed", "canceled", "expired"] as string[]).includes(s) ? (s as Status) : "running";
}

/** A poll that failed to reach the backend, as opposed to the backend answering that the job is gone or the request is
 * wrong: node's fetch says "fetch failed" (connection reset, DNS, TLS), a proxy answers 502/503/504 while the GPU
 * container starts, or nothing answers in time. */
export function isTransient(e: unknown): boolean {
  const err = e as { message?: string; httpStatus?: number; name?: string; cause?: { code?: string } };
  if (typeof err?.httpStatus === "number") return err.httpStatus >= 500 || err.httpStatus === 429;
  if (/not terminal after/.test(err?.message ?? "")) return false;   // the SDK's own wait timeout
  return /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|network|timed? ?out|aborted/i.test(`${err?.message ?? ""} ${err?.cause?.code ?? ""}`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A refused local connection will not heal by waiting: the backend process is gone. Keep the long patience for
 * cold starts and network timeouts, but give a refused port two minutes before declaring the job lost. */
export function patienceFor(e: unknown, patience: number): number {
  const err = e as { message?: string; cause?: { code?: string } };
  return /ECONNREFUSED/i.test(`${err?.message ?? ""} ${err?.cause?.code ?? ""}`) ? Math.min(patience, 2 * 60 * 1000) : patience;
}

/** job.wait() stops at the first poll that fails to reach the backend; a backend waking up (the Modal container's cold
 * start) drops one or two, so the wait is picked up again, for up to `patience` of continuous failures, before the
 * run is called lost. */
export async function waitPatiently(job: { wait(timeoutMs?: number): Promise<unknown> }, timeoutMs: number, patience = 10 * 60 * 1000,
  log: (msg: string) => void = () => {}, cancelled?: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let firstFailure: number | null = null;
  let failures = 0;
  for (;;) {
    if (cancelled?.()) return;
    try {
      await job.wait(Math.max(1000, deadline - Date.now()));
      return;
    } catch (e) {
      if (cancelled?.()) return;
      if (!isTransient(e) || Date.now() >= deadline) throw e;
      firstFailure ??= Date.now();
      if (Date.now() - firstFailure > patienceFor(e, patience)) throw e;
      failures++;
      const pause = Math.min(15_000, 2_000 * failures);
      log(`poll failed (${(e as Error).message}); trying again in ${pause / 1000}s`);
      await sleep(pause);
    }
  }
}

/** The media outputs worth keeping: those of the app's declared output nodes, in the declared order (the first one
 * is the card's thumbnail), and only when none of them produced anything, every media output of the job. The
 * backend lists more than the results: core LoadVideo reports the clip it was given (mixed-media's first web run,
 * 23 oct: the card showed the input clip, the result was out-02). */
export function pickOutputs<T extends { type: string; nodeId: string }>(outputs: readonly T[], wanted: readonly string[]): T[] {
  const media = outputs.filter((o) => MEDIA.has(o.type));
  const declared = wanted.flatMap((node) => media.filter((o) => o.nodeId === node));
  return declared.length ? declared : media;
}

const secondsBetween = (a: string | Date | null | undefined, b: string | Date | null | undefined) =>
  a && b ? Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 100) / 10) : null;

/** No owner asked for: everything. Otherwise only that visitor's runs (runs from before owners existed belong to nobody). */
const owns = (e: Entry, owner: string | undefined) => owner === undefined || e.owner === owner;

/** History states that a retry must replace with a fresh attempt instead of replaying. */
export const RESTARTABLE_HISTORY_STATUSES = new Set(["failed", "canceled", "expired", "lost"]);
/** True when a request key identifies the same still-valid/succeeded request. */
export function replayableRequest<T extends { status: string }>(entry: T | undefined): entry is T {
  return !!entry && !RESTARTABLE_HISTORY_STATUSES.has(entry.status);
}

export class History {
  private live = new Map<string, Live>();
  private removed = new Set<string>();

  readonly dir: string;
  private onContact: () => void;
  private appInfo: (appId: string) => AppInfo | undefined;
  private frames?: (jobId: string, signal: AbortSignal) => AsyncIterable<Frame>;
  private recheck?: (jobId: string) => Promise<JobLike>;

  constructor(dir: string, opts: HistoryOptions = {}) {
    this.dir = dir;
    this.onContact = opts.onContact ?? (() => {});
    this.appInfo = opts.appInfo ?? (() => undefined);
    this.frames = opts.frames;
    this.recheck = opts.recheck;
    mkdirSync(dir, { recursive: true });
  }

  /** Record a run before it is submitted. `values` are the resolved values (defaults filled, seed picked). */
  start(app: App, values: Values, preset?: string, requestKey?: string, owner?: string, meta?: { render?: RenderMeta; lineage?: Lineage; production?: RenderProductionScope }): Entry {
    const id = newId();
    const folder = join(this.dir, id);
    mkdirSync(folder);
    const inputs: Entry["inputs"] = [];
    const shown: Record<string, unknown> = {};
    for (const input of app.inputs) {
      const v = values[input.id];
      if (v === undefined) continue;
      if (isFileInput(input)) {
        const f = v as FileValue;
        const file = `input-${input.id}${safeExt(f.name, f.type)}`;
        writeFileSync(join(folder, file), f.bytes);
        inputs.push({ id: input.id, type: input.type, file, name: f.name || file });
      } else {
        shown[input.id] = v;
      }
    }
    for (const [slot, value] of Object.entries(values)) {
      if (app.inputs.some(input => input.id === slot) || !endpointInput(app, slot, values)) continue;
      const image = value as FileValue | undefined;
      if (!(image?.bytes instanceof Uint8Array)) continue;
      const file = `input-${slot}${safeExt(image.name, image.type)}`;
      writeFileSync(join(folder, file), image.bytes);
      inputs.push({ id: slot, type: "image", file, name: image.name || file });
    }
    const productionId = typeof values.production_id === "string" ? values.production_id.trim() : "";
    const productionSceneId = typeof values.production_scene_id === "string" ? values.production_scene_id.trim() : "";
    const entry: Entry = {
      id, app: app.id, requestKey, status: "starting", job: null, created: new Date().toISOString(), started: null, finished: null,
      seconds: null, total: null, values: shown, preset: preset ?? null, inputs, outputs: [], error: null,
      ...(meta?.render ? { render: meta.render } : {}),
      ...(meta?.lineage ? { lineage: meta.lineage } : {}),
      ...(meta?.production ? { production: meta.production } : productionId ? { production: { productionId, ...(productionSceneId ? { sceneId: productionSceneId } : {}) } } : {}),
      ...(owner ? { owner } : {}),
    };
    this.save(entry);
    this.live.set(id, { progress: null, queue: null, preview: null });
    return entry;
  }

  /** A batch or a Director timeline is accepted by the API before its windows have rendered. */
  begin(entry: Entry): void {
    if (TERMINAL.has(entry.status)) return;
    entry.status = "running";
    entry.started ??= new Date().toISOString();
    const live = this.live.get(entry.id);
    if (live) live.progress = null;
    this.save(entry);
  }

  /** Mirror a batch's active window progress onto the entry the user follows. */
  mirrorProgress(id: string, source: string): void {
    const live = this.live.get(id), from = this.live.get(source);
    if (!live || !from) return;
    if (from.progress) live.progress = from.progress;
    live.queue = from.queue;
  }

  /** Fold one segment's live progress into a parent production's overall progress. The parent
   *  bar shows the production fraction — (completedSegments + segmentFraction) / segments — and
   *  the stage names the current segment, so a segment's internal percentage is never shown as
   *  a whole-production figure. `progress` is the segment job's live snapshot (or null while it
   *  waits for admission, where the fraction stays at the segment boundary). */
  setProductionSegmentProgress(id: string, segment: number, segments: number,
    progress: { value?: number | null; step?: number | null; steps?: number | null; node?: string | null } | null,
    stage: string): void {
    const live = this.live.get(id);
    if (!live) return;
    const total = Math.max(1, Math.trunc(segments) || 1);
    const index = Math.max(1, Math.min(total, Math.trunc(segment) || 1));
    const fraction = progress && typeof progress.value === "number" && Number.isFinite(progress.value)
      ? Math.max(0, Math.min(1, progress.value)) : 0;
    live.progress = {
      value: (index - 1 + fraction) / total,
      step: progress && typeof progress.step === "number" && Number.isFinite(progress.step) ? progress.step : null,
      steps: progress && typeof progress.steps === "number" && Number.isFinite(progress.steps) ? progress.steps : null,
      node: stage,
    };
  }

  /** True when the user asked to stop this run; a batch checks it between windows. */
  canceled(id: string): boolean {
    return this.removed.has(id) || (this.live.get(id)?.cancelRequested ?? false);
  }

  /** Record an assembled media file (a Director batch, a concat) as the run's own output. */
  finishWith(entry: Entry, paths: string[]): Entry {
    const folder = join(this.dir, entry.id);
    let n = 0;
    for (const source of paths) {
      if (!existsSync(source)) continue;
      const ext = extname(source) || ".mp4";
      const file = `out-${String(++n).padStart(2, "0")}${ext}`;
      copyFileSync(source, join(folder, file));
      entry.outputs.push({ file, type: mediaKind(ext, "video"), name: source.split("/").pop() || file, node: "assembled" });
    }
    if (!entry.outputs.length) { this.fail(entry, "the assembled run produced no video"); return entry; }
    entry.status = "succeeded";
    entry.started ??= new Date().toISOString();
    entry.finished = new Date().toISOString();
    entry.seconds = secondsBetween(entry.started, entry.finished);
    entry.total = secondsBetween(entry.created, entry.finished);
    entry.error = null;
    this.save(entry);
    this.live.delete(entry.id);
    return entry;
  }

  /** Complete a text-only app run without a ComfyUI job. The saved output is the same plain
   *  `.txt` the Graph's SaveText node would have produced, so the existing viewer and links
   *  keep working. */
  completeText(entry: Entry, text: string, meta: { writer?: LocalWriterReceipt[]; name?: string; node?: string } = {}): Entry {
    const folder = join(this.dir, entry.id);
    mkdirSync(folder, { recursive: true });
    const file = "out-01.txt";
    writeFileSync(join(folder, file), text, "utf8");
    entry.outputs = [{ file, type: "text", name: meta.name || "prompt-enhancer.txt", node: meta.node || "halogen" }];
    if (meta.writer?.length) entry.writer = meta.writer;
    entry.status = "succeeded";
    entry.started ??= new Date().toISOString();
    entry.finished = new Date().toISOString();
    entry.seconds = secondsBetween(entry.started, entry.finished);
    entry.total = secondsBetween(entry.created, entry.finished);
    entry.error = null;
    this.save(entry);
    this.live.delete(entry.id);
    return entry;
  }

  /** Complete a compile-only production run: one plain `.txt` output per generated native prompt,
   *  the same shape the existing viewer and links already render. No video is produced. */
  completeTexts(entry: Entry, texts: string[], meta: { name?: string; node?: string } = {}): Entry {
    const folder = join(this.dir, entry.id);
    mkdirSync(folder, { recursive: true });
    const base = meta.name || "native-h3-prompt";
    entry.outputs = texts.map((text, index) => {
      const file = `out-${String(index + 1).padStart(2, "0")}.txt`;
      writeFileSync(join(folder, file), text, "utf8");
      return { file, type: "text", name: `${base}-${String(index + 1).padStart(2, "0")}.txt`, node: meta.node || "prompt-generator" };
    });
    if (!entry.outputs.length) { this.fail(entry, "the compile-only run produced no prompts"); return entry; }
    entry.status = "succeeded";
    entry.started ??= new Date().toISOString();
    entry.finished = new Date().toISOString();
    entry.seconds = secondsBetween(entry.started, entry.finished);
    entry.total = secondsBetween(entry.created, entry.finished);
    entry.error = null;
    this.save(entry);
    this.live.delete(entry.id);
    return entry;
  }

  setProductionAssets(entry: Entry, assetIds: string[]): void {
    const current = this.read(entry.id);
    if (!current || current.status !== "succeeded") return;
    current.productionAssetIds = assetIds;
    this.save(current);
  }

  /** Attach or extend the render facts shown in the Library viewer (profile, sizes, batch). */
  setRender(entry: Entry, render: Record<string, unknown>): void {
    entry.render = { ...(entry.render ?? {}), ...render };
    this.save(entry);
  }

  /** Record the immutable generation receipt for native/alternative backend accounting. */
  setReceipt(entry: Entry, receipt: Record<string, unknown>): void {
    entry.receipt = receipt;
    this.save(entry);
  }

  /** Record the mandatory compilation evidence on every compiled H3 run. */
  setCompilation(entry: Entry, compilation: Record<string, unknown>): void {
    entry.compilation = compilation;
    this.save(entry);
  }

  setDurationContract(entry: Entry, contract: Record<string, unknown>): void {
    entry.duration_contract = contract;
    this.save(entry);
  }

  /** Replace the recorded non-file values after a prompt preflight enhances a director timeline. */
  updateValues(entry: Entry, values: Values): void {
    const shown: Record<string, unknown> = { ...entry.values };
    for (const [key, value] of Object.entries(values)) {
      if (value && typeof value === "object" && (value as FileValue).bytes instanceof Uint8Array) continue;
      shown[key] = value;
    }
    entry.values = shown;
    this.save(entry);
  }

  setPreparationProgress(id: string, step: number, steps: number): void {
    const live = this.live.get(id);
    if (live) live.progress = { value: steps ? step / steps : 0, step, steps, node: "ComfyUI prompt enhancer" };
  }

  /** Pre-generation work that is not the prompt enhancer (canonical identity analysis). */
  setProgressStage(id: string, node: string, step: number, steps: number): void {
    const live = this.live.get(id);
    if (live) live.progress = { value: steps ? step / steps : 0, step, steps, node };
  }

  /** Position in RiverField's admission queue, before the backend receives a prompt. */
  setQueue(id: string, position: number | null): void {
    const entry = this.read(id), live = this.live.get(id);
    if (!entry || !live || TERMINAL.has(entry.status)) return;
    live.queue = position;
    if (position !== null) { entry.status = "queued"; this.save(entry); }
  }

  /** The submit failed (bad workflow, backend unreachable, missing models): keep the reason with the run. */
  fail(entry: Entry, message: string, status: Status = "failed",
    extra: { code?: string; issues?: string[]; details?: Record<string, unknown> } = {}): void {
    entry.status = status;
    entry.finished = new Date().toISOString();
    entry.total = secondsBetween(entry.created, entry.finished);
    entry.error = { message, ...(extra.code ? { code: extra.code } : {}), ...(extra.issues ? { issues: extra.issues } : {}),
      ...(extra.details ? { details: extra.details } : {}) };
    this.save(entry);
    this.live.delete(entry.id);
  }

  /**
   * comfy-api-proxy 0.1.6 reads ComfyUI's /history and then /queue: a job that ends between the two reads is in
   * neither, and the proxy calls it "expired" (seen on a 0.02 s smoke run, 15 nov). A job this server just watched
   * cannot have aged out, so before believing "expired" ask again a few times.
   */
  private async secondLook(job: JobLike, tries = 3, pauseMs = 1500): Promise<JobLike> {
    if (normStatus(job.status) !== "expired" || !this.recheck) return job;
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, pauseMs));
      try {
        const again = await this.recheck(job.id);
        if (normStatus(again.status) !== "expired") return again;
      } catch { /* keep the first answer */ }
    }
    return job;
  }

  /** Follow a submitted job to the end, then copy its outputs next to the record. */
  async follow(entry: Entry, job: JobLike): Promise<Entry> {
    if (this.removed.has(entry.id)) {   // deleted while it was being submitted
      await job.cancel().catch(() => {});
      return entry;
    }
    const live = this.live.get(entry.id) ?? { progress: null, queue: null, preview: null };
    this.live.set(entry.id, live);
    live.job = job;
    entry.job = job.id;
    entry.status = normStatus(job.status);
    if (job.startedAt) entry.started = job.startedAt.toISOString();
    else if (entry.status === "running") entry.started ??= new Date().toISOString();
    this.save(entry);
    if (live.cancelRequested) await job.cancel().catch(() => {});

    const setStatus = (s: Status) => {
      if (TERMINAL.has(s) || s === entry.status) return;
      entry.status = s;
      if (s === "running") entry.started ??= new Date().toISOString();
      this.save(entry);
    };
    const info = this.appInfo(entry.app);
    const meter = new Meter(info?.nodes ?? 0, info?.classOf);
    // Node wall-clock timings, from the stream the backend already sends. An explicit
    // executing/executed pair gives a measured duration. A progress change of `current_node`
    // only proves that the previous node made progress up to that point: it yields
    // `lastKnownMs`, never a measured duration. A cancellation or lost stream is
    // `interrupted`, not an execution boundary. No GPU synchronization is added.
    type TimingRow = { id: string; class: string | null; startMs: number; lastProgressMs?: number;
      lastProgressAt?: number; executedMs?: number; executedAt?: number };
    const nodeRows = new Map<string, TimingRow>();
    let currentNode: string | null = null;
    const rowFor = (id: string, at: number) => {
      const existing = nodeRows.get(id);
      if (existing) { existing.startMs = Math.min(existing.startMs, at); return existing; }
      const row: TimingRow = { id, class: info?.classOf(id) ?? null, startMs: at };
      nodeRows.set(id, row);
      return row;
    };
    const noteProgress = (id: string, at = Date.now()) => {
      const row = rowFor(id, at);
      row.lastProgressMs = at;
      row.lastProgressAt = at;
      currentNode = id;
    };
    const noteExecuting = (id: string, at = Date.now()) => {
      rowFor(id, at);
      currentNode = id;
    };
    const noteExecuted = (id: string, at = Date.now()) => {
      const row = nodeRows.get(id);
      if (!row) return; // no start boundary was observed: never invent a measured duration
      row.executedAt = at;
      row.executedMs = Math.max(0, at - row.startMs);
      if (currentNode === id) currentNode = null;
    };
    const stop = new AbortController();
    // live progress from the event stream; the poll in wait() below stays the source of truth
    const stream = (async () => {
      try {
        if (this.frames) {
          for await (const f of this.frames(job.id, stop.signal)) {
            this.onContact();
            if (f.event === "progress") {
              const node = typeof f.data.current_node === "string" ? f.data.current_node : undefined;
              if (node) noteProgress(node);
              else if (currentNode) noteProgress(currentNode);
              live.progress = meter.feed(f.data);
              setStatus("running");
            } else if (f.event === "executing") {
              const node = typeof f.data.node === "string" ? f.data.node : typeof f.data.node_id === "string" ? f.data.node_id : undefined;
              if (node) noteExecuting(node);
              else currentNode = null; // ComfyUI signals the end of execution with a null node
            } else if (f.event === "executed") {
              const node = typeof f.data.node === "string" ? f.data.node : typeof f.data.node_id === "string" ? f.data.node_id : undefined;
              if (node) noteExecuted(node);
            } else if (f.event === "preview" && typeof f.data.data_base64 === "string") {
              live.preview = { bytes: Buffer.from(f.data.data_base64, "base64"), type: String(f.data.content_type || "image/jpeg"), n: (live.preview?.n ?? 0) + 1 };
            } else if (f.event === "status") {
              live.queue = typeof f.data.queue_position === "number" ? f.data.queue_position : null;
              setStatus(normStatus(String(f.data.status ?? "")));
            }
          }
        } else {
          for await (const ev of job.events(stop.signal)) {
            this.onContact();
            if (ev.kind === "progress") {
              if (ev.currentNode) noteProgress(ev.currentNode);
              else if (currentNode) noteProgress(currentNode);
              live.progress = meter.feed({ nodes_done: ev.nodesDone, nodes_total: ev.nodesTotal, step: ev.step, steps: ev.steps, current_node: ev.currentNode });
              if (ev.currentNodeClass) live.progress.node = ev.currentNodeClass;
              setStatus("running");
            } else if (ev.kind === "preview") {
              live.preview = { bytes: ev.data, type: ev.contentType || "image/jpeg", n: (live.preview?.n ?? 0) + 1 };
            } else if (ev.kind === "statusChange") {
              live.queue = ev.queuePosition;
              setStatus(normStatus(ev.status));
            }
          }
        }
      } catch {
        /* streams drop; polling decides */
      }
    })();
    // the handle's own state moves while wait() polls; mirror it for backends without events
    const tick = setInterval(() => {
      setStatus(normStatus(job.status));
      if (job.queuePosition !== undefined) live.queue = job.queuePosition ?? live.queue;
      const p = job.progress;
      if (p && (p.step !== null || (p.value > 0 && p.value > meter.value))) {
        // a backend whose poll carries a live snapshot (comfy-api-proxy's does not: 0, 0/0)
        live.progress = meter.feed({ nodes_done: p.value * (info?.nodes ?? 0), nodes_total: info?.nodes ?? 0, step: p.step, steps: p.steps });
        if (p.currentNodeClass) live.progress.node = p.currentNodeClass;
      }
    }, 1000);

    let waitError: unknown = null;
    try {
      // Long productions (32 segments at 0.98 MP) run for 15-20 h; the SDK wait used to give up
      // after 6 h and the entry was marked lost while ComfyUI kept sampling. 48 h by default,
      // override with RIVERFIELD_JOB_TIMEOUT_MS.
      const jobTimeoutMs = Number(process.env.RIVERFIELD_JOB_TIMEOUT_MS) > 0
        ? Number(process.env.RIVERFIELD_JOB_TIMEOUT_MS)
        : 48 * 3600 * 1000;
      await waitPatiently(job, jobTimeoutMs, 10 * 60 * 1000, (msg) => console.warn(`[history] ${entry.id}: ${msg}`), () => this.removed.has(entry.id));
      this.onContact();
    } catch (e) {
      waitError = e;
    } finally {
      clearInterval(tick);
      stop.abort();
      await stream;
    }

    if (!waitError) job = await this.secondLook(job);
    entry.started = job.startedAt?.toISOString() ?? entry.started;
    entry.finished = (job.completedAt ?? new Date()).toISOString();
    // backends that do not report timings: fall back to when this server saw it start running
    entry.seconds = secondsBetween(job.startedAt, job.completedAt) ?? (entry.started ? secondsBetween(entry.started, entry.finished) : null);
    entry.total = secondsBetween(entry.created, entry.finished);
    const terminal: Status = waitError ? "lost" : normStatus(job.status);
    const interruptedAt = entry.finished ?? new Date().toISOString();
    if (nodeRows.size) {
      const nodes = [...nodeRows.values()].map((row) => {
        const base = { id: row.id, class: row.class, startedAt: new Date(row.startMs).toISOString() };
        if (row.executedMs !== undefined) return { ...base, endedAt: new Date(row.executedAt!).toISOString(),
          ms: row.executedMs, state: "measured" as const, source: "executed-event" as const };
        const lastKnownMs = row.lastProgressMs !== undefined ? Math.max(0, row.lastProgressMs - row.startMs) : undefined;
        const lastProgressAt = row.lastProgressAt !== undefined ? new Date(row.lastProgressAt).toISOString() : undefined;
        if (terminal !== "succeeded" && currentNode === row.id)
          return { ...base, ...(lastKnownMs !== undefined ? { lastKnownMs } : {}), ...(lastProgressAt ? { lastProgressAt } : {}),
            state: "interrupted" as const, source: terminal === "canceled" ? "cancel" as const : "job-end" as const,
            interruptedAt };
        if (lastKnownMs !== undefined)
          return { ...base, lastKnownMs, ...(lastProgressAt ? { lastProgressAt } : {}),
            state: "last-known" as const, source: "progress-transition" as const };
        return { ...base, state: "unknown" as const, source: "job-end" as const };
      });
      entry.timings = {
        nodes,
        ...(entry.total !== null ? { totalMs: Math.round(entry.total * 1000) } : {}),
        terminalStatus: terminal,
        measuredNodes: nodes.filter((node) => node.state === "measured").length,
        interruptedNodes: nodes.filter((node) => node.state === "interrupted").length,
        unknownNodes: nodes.filter((node) => node.state === "unknown").length,
      };
    }
    if (this.removed.has(entry.id)) {
      this.live.delete(entry.id);
      return entry;
    }
    if (waitError) {
      const detail = (waitError as Error).message;
      entry.status = "lost";
      entry.error = { message: `lost track of the job: ${detail}${/ECONNREFUSED|fetch failed/i.test(detail) ? " (backend unreachable; it may have stopped or been killed)" : ""}` };
    } else {
      entry.status = normStatus(job.status);
      if (entry.status === "succeeded") {
        const folder = join(this.dir, entry.id);
        let n = 0;
        for (const out of pickOutputs(job.outputs, info?.outputs ?? [])) {
          try {
            const bytes = await out.toBytes();
            const ext = safeExt(out.name, out.contentType);
            const file = `out-${String(++n).padStart(2, "0")}${ext}`;
            writeFileSync(join(folder, file), bytes);
            entry.outputs.push({ file, type: mediaKind(ext, out.type), name: out.name, node: out.nodeId });
          } catch (e) {
            entry.error = { message: `could not download ${out.name}: ${(e as Error).message}` };
          }
        }
        if (entry.values?.last_frame_export === true) {
          const clip = entry.outputs.find((o) => o.type === "video");
          if (clip) {
            const file = `out-${String(++n).padStart(2, "0")}.png`;
            try {
              await extractLastFrame(join(folder, clip.file), join(folder, file));
              entry.outputs.push({ file, type: "image", name: "last-frame.png", node: "post:last_frame" });
            } catch (e) {
              console.warn(`[history] ${entry.id}: could not extract the last frame: ${(e as Error).message}`);
            }
          }
        }
        if (!entry.outputs.length && !entry.error) entry.error = { message: "the job finished without a text, image, video, audio or 3D output" };
        if (entry.error) entry.status = "failed";
      } else {
        const err = job.error;
        entry.error = {
          message: (err?.message || entry.status).trim(), class_type: err?.class_type ?? null, node: err?.node_id ?? null,
        };
      }
    }
    this.save(entry);
    this.live.delete(entry.id);
    return entry;
  }

  /**
   * After a restart: recent runs that were still going get followed again (a job is rehydratable
   * from its id). Runs that never got a job id, or are too old for the backend to still hold them,
   * are marked lost without asking it: asking would start a GPU just to hear the job is gone.
   */
  resume(getJob: (id: string) => Promise<JobLike>, maxAgeMs: number | ((entry: Entry) => number) = 60 * 60 * 1000): Promise<void> {
    const recovering: Promise<unknown>[] = [];
    for (const entry of this.entries()) {
      if (TERMINAL.has(entry.status)) continue;
      if (!entry.job) {
        // A DWD parent owns child window jobs and a durable batch manifest; it never has a direct
        // backend job id. It is recovered by re-submitting the same request key, which reconciles
        // its verified children. Do not misclassify it as a lost single job.
        if (this.isDwdBatch(entry)) {
          if (entry.status !== "running") { entry.status = "queued"; this.save(entry); }
          continue;
        }
        this.fail(entry, "the server stopped before this run reached the backend", "lost");
        continue;
      }
      if (Date.now() - new Date(entry.started ?? entry.created).getTime() > (typeof maxAgeMs === "function" ? maxAgeMs(entry) : maxAgeMs)) {
        this.fail(entry, "the server stopped while this run was going, too long ago to pick it up again", "lost");
        continue;
      }
      this.live.set(entry.id, { progress: null, queue: null, preview: null });
      recovering.push(getJob(entry.job)
        .then((job) => this.follow(entry, job))
        .catch((e) => this.fail(entry, `could not pick this run up again: ${(e as Error).message}`, "lost")));
    }
    return Promise.all(recovering).then(() => {});
  }

  async cancel(id: string, owner?: string): Promise<boolean> {
    const entry = this.read(id, owner);
    if (!entry || TERMINAL.has(entry.status)) return false;
    const live = this.live.get(id);
    if (!live) return false;
    live.cancelRequested = true;
    if (live.job) await live.job.cancel().catch(() => {});
    return true;
  }

  remove(id: string, owner?: string): boolean {
    if (!ID.test(id) || !existsSync(join(this.dir, id))) return false;
    if (owner !== undefined && !this.read(id, owner)) return false;
    const live = this.live.get(id);
    if (live?.job) live.job.cancel().catch(() => {});
    this.removed.add(id);
    this.live.delete(id);
    rmSync(join(this.dir, id), { recursive: true, force: true });
    return true;
  }

  /** Absolute path of a file that belongs to a run, or null. */
  file(id: string, name: string, owner?: string): string | null {
    if (!ID.test(id) || !/^(input|out)-[a-z0-9_-]+\.[a-z0-9]{1,5}$/.test(name)) return null;
    if (owner !== undefined && !this.read(id, owner)) return null;
    const path = join(this.dir, id, name);
    return existsSync(path) ? path : null;
  }

  preview(id: string, owner?: string): { bytes: Uint8Array; type: string } | null {
    if (owner !== undefined && !this.read(id, owner)) return null;
    return this.live.get(id)?.preview ?? null;
  }

  /** `owner` undefined: every run (local use, and the server's own count of active runs). */
  list(app?: string, limit = 300, owner?: string, includeWindows = false) {
    return this.entries(owner)
      .filter((e) => (!app || e.app === app) && owns(e, owner)
        && (includeWindows || !(e.lineage?.parentEntry)))
      .slice(0, limit).map((e) => this.view(e));
  }
  findRequest(key: string, owner?: string) { return this.entries(owner).find((e) => e.requestKey === key && owns(e, owner)); }
  /** A fresh key for a retry of a failed request, leaving the failed record inspectable. */
  retryKey(key: string, owner?: string) {
    const prefix = `${key}-r`;
    const used = this.entries(owner).filter((entry) => entry.requestKey?.startsWith(prefix)).length;
    return `${prefix}${used + 1}`;
  }

  /** Child records (DWD windows and parts) of one parent batch, oldest first. */
  children(parentId: string): Entry[] {
    return this.entries().filter((entry) => String(entry.lineage?.parentEntry ?? "") === parentId)
      .sort((a, b) => String(a.created ?? a.id).localeCompare(String(b.created ?? b.id)));
  }

  private isDwdBatch(entry: Entry): boolean {
    const directory = this.directory(entry.id);
    if (!directory) return false;
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "dwd-batch.json"), "utf8")) as { parts?: Array<{ historyId?: string }> };
      return Boolean(manifest.parts?.some((part) => {
        const child = part.historyId ? this.entry(part.historyId) : null;
        return Boolean(child?.job) || ["succeeded", "failed", "canceled", "expired", "lost"].includes(String(child?.status));
      }));
    } catch {
      return Boolean(entry.render?.dwdBatch && Number((entry.render.dwdBatch as { completed?: number }).completed ?? 0) > 0);
    }
  }

  /** The entry's own directory, where its durable batch manifest lives. */
  directory(id: string): string | null {
    return ID.test(id) && existsSync(join(this.dir, id)) ? join(this.dir, id) : null;
  }

  /** The stored record (not the UI view), for durable internal reconciliation. */
  entry(id: string): Entry | null { return this.read(id); }

  /** Reopen an interrupted/failed batch parent for a durable resume. Child evidence is untouched. */
  reopen(id: string): Entry | null {
    const entry = this.read(id);
    if (!entry || entry.status === "succeeded") return entry;
    entry.status = "queued";
    entry.error = null;
    entry.finished = null;
    entry.seconds = null;
    this.live.set(id, { progress: null, queue: null, preview: null });
    this.save(entry);
    return entry;
  }

  /** Record both directions of a preview -> production relationship. Both runs stay in the history. */
  linkProduction(previewId: string, productionId: string, owner?: string): boolean {
    const preview = this.read(previewId, owner);
    const production = this.read(productionId, owner);
    if (!preview || !production) return false;
    const previous = preview.lineage?.productions ?? (preview.lineage?.production ? [preview.lineage.production] : []);
    preview.lineage = {
      ...(preview.lineage ?? {}),
      relation: preview.lineage?.relation ?? "preview",
      productions: [...new Set([...previous, productionId])],
    };
    production.lineage = {
      ...(production.lineage ?? {}),
      relation: "new_generation_from_preview",
      preview: previewId,
    };
    this.save(preview);
    this.save(production);
    return true;
  }

  /** `owner` undefined: every run (local use); otherwise only that visitor's. */
  get(id: string, owner?: string) {
    const e = this.read(id, owner);
    return e ? this.view(e) : null;
  }

  /** What the UI gets: the record plus URLs and live progress. */
  view(e: Entry) {
    const base = `/api/history/${e.id}`;
    const live = this.live.get(e.id);
    const { owner: _owner, ...shown } = e;
    return {
      ...shown,
      inputs: e.inputs.map((i) => ({ ...i, url: `${base}/files/${i.file}` })),
      outputs: e.outputs.map((o) => ({ ...o, url: `${base}/files/${o.file}` })),
      progress: live?.progress ?? null,
      queue: live?.queue ?? null,
      preview: live?.preview ? `${base}/preview?n=${live.preview.n}` : null,
    };
  }

  private entries(owner?: string): Entry[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((d) => ID.test(d))
      .sort()
      .reverse()
      .map((d) => this.read(d, owner))
      .filter((e): e is Entry => e !== null);
  }

  private read(id: string, owner?: string): Entry | null {
    if (!ID.test(id)) return null;
    try {
      const entry = JSON.parse(readFileSync(join(this.dir, id, "meta.json"), "utf-8")) as Entry;
      if (!owns(entry, owner)) return null;
      // entries saved before mediaKind() and pickOutputs() carry the SDK's type and every output the backend
      // listed, the given clip first: fix them as they are read (the files stay on disk)
      for (const o of entry.outputs ?? []) o.type = mediaKind(extname(o.file).toLowerCase(), o.type);
      const post = (entry.outputs ?? []).filter((o) => o.node?.startsWith("post:"));
      if (post.length) {
        const base = (entry.outputs ?? []).filter((o) => !o.node?.startsWith("post:"));
        entry.outputs = [
          ...pickOutputs(base.map((o) => ({ ...o, nodeId: o.node })), this.appInfo(entry.app)?.outputs ?? [])
            .map(({ nodeId: _, ...o }) => o),
          ...post,
        ];
      } else if (entry.outputs?.length > 1) {
        entry.outputs = pickOutputs(entry.outputs.map((o) => ({ ...o, nodeId: o.node })), this.appInfo(entry.app)?.outputs ?? [])
          .map(({ nodeId: _, ...o }) => o);
      }
      return entry;
    } catch {
      return null;
    }
  }

  private save(entry: Entry): void {
    const folder = join(this.dir, entry.id);
    if (!existsSync(folder)) return;   // deleted while running
    const tmp = join(folder, "meta.json.tmp");
    writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\n");
    renameSync(tmp, join(folder, "meta.json"));
  }
}
