// Text and vision work that an external harness LLM performs for a studio production.
//
// Riverfield never calls the harness model: it publishes the exact task (system prompt, user
// prompt, image/audio paths, output shape) in the studio status and waits for studio_text. This
// is what keeps the harness and its model out of Riverfield's code.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

export type StudioTextTaskKind =
  | "style_direction" | "production_design" | "production_design_qa" | "screenplay_outline" | "screenplay_repair" | "screenplay_revise"
  | "h3_prompt" | "asset_analysis" | "qa_observation" | "asr";

export type StudioTextTask = {
  id: string;
  productionId: string;
  /** The studio run that needs it, when the task belongs to a studio commission. */
  studioId?: string;
  kind: StudioTextTaskKind;
  /** The exact system prompt the ComfyUI app would have used. */
  system: string;
  /** The exact user prompt. */
  prompt: string;
  images: string[];
  audio: string[];
  videos: string[];
  maxTokens?: number;
  responseFormat: "text" | "json";
  progress?: { index: number; total: number };
  createdAt: string;
};

type Pending = { task: StudioTextTask; resolve: (text: string) => void; reject: (error: Error) => void };

/** How long a published task may stay unanswered before the studio stops waiting. */
const TEXT_TASK_TIMEOUT_MS = Number(process.env.STUDIO_TEXT_TIMEOUT_MS ?? 10 * 60_000);

export class StudioTextTasks {
  private pending = new Map<string, Pending>();
  private ordinals = new Map<string, number>();
  private phase = Promise.resolve();
  private renders = new Map<string, { id: string; ready: () => void; cancel: () => void }>();

  private async lockPhase() {
    const before = this.phase;
    let unlock!: () => void;
    this.phase = new Promise<void>(resolve => { unlock = resolve; });
    await before;
    return unlock;
  }

  async beginRender(studioId: string): Promise<() => void> {
    const unlock = await this.lockPhase();
    const id = randomUUID();
    try {
      await new Promise<void>((ready, reject) => {
        this.renders.set(studioId, { id, ready, cancel: () => reject(new Error("The Studio render was canceled.")) });
      });
      return unlock;
    } catch (error) {
      unlock();
      throw error;
    } finally {
      this.renders.delete(studioId);
    }
  }

  renderWaiting(studioId: string) { return this.renders.get(studioId)?.id ?? null; }

  allowRender(studioId: string, id: string) {
    const render = this.renders.get(studioId);
    if (!render || render.id !== id) return false;
    render.ready();
    return true;
  }

  cancelRender(studioId: string) { this.renders.get(studioId)?.cancel(); }

  /** Release the media GPU before publishing a task, so the harness model can run. */
  private release?: (signal?: AbortSignal) => Promise<void | (() => Promise<void>)>;

  setRelease(release: (signal?: AbortSignal) => Promise<void | (() => Promise<void>)>) { this.release = release; }

  async request(input: Omit<StudioTextTask, "id" | "createdAt"> & { signal?: AbortSignal }): Promise<string> {
    const { signal, ...fields } = input;
    const unlock = await this.lockPhase();
    let complete: void | (() => Promise<void>) = undefined;
    try {
      signal?.throwIfAborted();
      // Releasing the GPU before a text task must never hang the whole studio: the request is
      // bounded, and a slow release still lets the harness answer on CPU.
      complete = await this.release?.(AbortSignal.timeout(120_000)).catch((error) => {
        if ((error as Error)?.name !== "TimeoutError") throw error;
        return undefined;
      });
      signal?.throwIfAborted();
      const task: StudioTextTask = { ...fields, id: `text-${randomUUID()}`, createdAt: new Date().toISOString() };
      return await new Promise<string>((resolve, reject) => {
        // A harness that never answers must not hold the phase lock forever: every later task
        // waits behind this one, the studio looks dead and no pending task is even visible.
        const timer = setTimeout(() => {
          if (this.pending.delete(task.id))
            reject(new Error(`The harness did not answer the ${task.kind} task within ${Math.round(TEXT_TASK_TIMEOUT_MS / 60_000)} minutes.`));
        }, TEXT_TASK_TIMEOUT_MS);
        timer.unref?.();
        const settle = () => clearTimeout(timer);
        const abort = () => {
          if (this.pending.delete(task.id)) { settle(); reject(signal?.reason ?? new Error("Text task aborted")); }
        };
        const cleanup = () => { settle(); signal?.removeEventListener("abort", abort); };
        this.pending.set(task.id, { task, resolve: text => { cleanup(); resolve(text); }, reject: error => { cleanup(); reject(error); } });
        signal?.addEventListener("abort", abort, { once: true });
      });
    } finally {
      try { await complete?.(); } finally { unlock(); }
    }
  }

  status(productionId: string, studioId: string, next: string[]) {
    const task = this.pendingFor(productionId, studioId)[0];
    if (!task) return { pending_text_task: null, waiting_on: null, text_task_progress: null, next };
    const key = JSON.stringify([productionId, studioId, task.kind, task.id]);
    if (!this.ordinals.has(key)) {
      const group = JSON.stringify([productionId, studioId, task.kind]);
      const index = (this.ordinals.get(group) ?? 0) + 1;
      this.ordinals.set(group, index);
      this.ordinals.set(key, index);
    }
    const index = task.progress?.index ?? this.ordinals.get(key)!;
    const total = task.progress?.total ?? null;
    const remaining = total === null ? null : Math.max(0, total - index + 1);
    const text_task_progress = { kind: task.kind, index, total, remaining };
    return { pending_text_task: { ...task, remaining, max_tokens: task.maxTokens, response_format: task.responseFormat },
      waiting_on: task.kind, text_task_progress,
      next: [`Call studio_text { studio_id, task_id, text } for task ${task.id}.`] };
  }

  submit(taskId: string, text: string): StudioTextTask | undefined {
    const entry = this.pending.get(taskId);
    if (!entry) return undefined;
    this.pending.delete(taskId);
    entry.resolve(text);
    return entry.task;
  }

  pendingFor(productionId: string, studioId?: string): StudioTextTask[] {
    return [...this.pending.values()]
      .map((entry) => entry.task)
      .filter((task) => task.productionId === productionId && (!studioId || !task.studioId || task.studioId === studioId));
  }

  cancelProduction(productionId: string, studioId?: string) {
    if (studioId) this.cancelRender(studioId);
    for (const [id, entry] of this.pending) {
      if (entry.task.productionId !== productionId || (studioId && entry.task.studioId && entry.task.studioId !== studioId)) continue;
      this.pending.delete(id);
      entry.reject(new Error("The studio was canceled"));
    }
  }
}

export const studioTextTasks = new StudioTextTasks();

/** Write a FileValue to a stable path the harness can open, keeping its real extension. */
export function taskFile(file: unknown, directory: string): string | undefined {
  if (!file || typeof file !== "object") return undefined;
  const bytes = (file as { bytes?: unknown }).bytes;
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return undefined;
  const name = String((file as { name?: unknown }).name ?? "");
  const type = String((file as { type?: unknown }).type ?? "");
  const extension = extname(name) || (type === "image/png" ? ".png" : type === "image/jpeg" ? ".jpg" : type === "audio/wav" ? ".wav" : type === "audio/mpeg" ? ".mp3" : type === "video/mp4" ? ".mp4" : ".bin");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `text-task-${randomUUID()}${extension}`);
  writeFileSync(path, bytes);
  return path;
}
