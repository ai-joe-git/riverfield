// Text and vision work that an external harness LLM performs for a studio production.
//
// Riverfield never calls the harness model: it publishes the exact task (system prompt, user
// prompt, image/audio paths, output shape) in the studio status and waits for studio_text. This
// is what keeps the harness and its model out of Riverfield's code.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

export type StudioTextTaskKind =
  | "screenplay_outline" | "screenplay_repair" | "screenplay_revise"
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
  createdAt: string;
};

type Pending = { task: StudioTextTask; resolve: (text: string) => void; reject: (error: Error) => void };

export class StudioTextTasks {
  private pending = new Map<string, Pending>();
  private enabled = new Set<string>();
  /** Release the media GPU before publishing a task, so the harness model can run. */
  private release?: () => Promise<void>;

  enable(productionId: string) { this.enabled.add(productionId); }
  disable(productionId: string) { this.enabled.delete(productionId); }
  isEnabled(productionId: string) { return this.enabled.has(productionId); }
  setRelease(release: () => Promise<void>) { this.release = release; }

  async request(input: Omit<StudioTextTask, "id" | "createdAt"> & { signal?: AbortSignal }): Promise<string> {
    // A text/vision task needs the harness LLM, not the video worker. Park the managed ComfyUI
    // worker first and ignore a 409: an active render keeps its GPU and the task simply waits.
    if (this.release) await this.release().catch(() => {});
    const { signal, ...fields } = input;
    const task: StudioTextTask = { ...fields, id: `text-${randomUUID()}`, createdAt: new Date().toISOString() };
    return new Promise<string>((resolve, reject) => {
      this.pending.set(task.id, { task, resolve, reject });
      const abort = () => {
        if (this.pending.delete(task.id)) reject(signal?.reason instanceof Error ? signal.reason : new Error("Text task aborted"));
      };
      if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    });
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

  cancelProduction(productionId: string) {
    for (const [id, entry] of this.pending) {
      if (entry.task.productionId !== productionId) continue;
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
