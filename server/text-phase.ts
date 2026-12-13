// The GPU text/render handoff, shared by the Studio harness tasks and Riverfield's native
// Halogen writer. It is the same contract the Studio already used: park the on-demand ComfyUI
// worker, release its cached models, let the text engine run, then close the text lease.
//
// The lease is reentrant inside one process: a prompt-writer task may hold the phase while an
// asset analysis or reference-QA task runs against the same resident Halogen model. Only the
// outermost release closes the gateway lease.
import { randomUUID } from "node:crypto";

export type TextPhaseRunner = {
  workspaceComfy(park: boolean): Promise<Response>;
  release(signal?: AbortSignal, textLease?: string): Promise<unknown>;
  releaseTextPhase(lease: string): Promise<void>;
};

export type TextPhaseOptions = {
  signal?: AbortSignal;
  /** Manual `./start.sh` keeps the worker process; models are still released. */
  staysResident: boolean;
};

type Active = { count: number; close: () => Promise<void> };
let active: Active | null = null;

function leaseRelease(close: () => Promise<void>): () => Promise<void> {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (!active) return;
    active.count -= 1;
    if (active.count > 0) return;
    const current = active;
    active = null;
    await current.close();
  };
}

/** Acquire a text phase and return the function that closes it. The caller owns the returned
 *  release function; it must always be called, after the last text task of the group. */
export async function acquireTextPhase(runner: TextPhaseRunner, { signal, staysResident }: TextPhaseOptions): Promise<() => Promise<void>> {
  if (active) {
    active.count += 1;
    return leaseRelease(active.close);
  }
  const lease = randomUUID();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await runner.releaseTextPhase(lease);
  };
  try {
    if (!staysResident) {
      const response = await runner.workspaceComfy(true);
      if (!response.ok) throw new Error(`ComfyUI could not release the text phase (HTTP ${response.status}).`);
    }
    await runner.release(signal, lease);
    active = { count: 1, close };
    return leaseRelease(close);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
