// The GPU text/render handoff, shared by the Studio harness tasks and Riverfield's native
// Halogen writer. It is the same contract the Studio already used: park the on-demand ComfyUI
// worker, release its cached models, let the text engine run, then close the text lease.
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

/** Acquire a text phase and return the function that closes it. The caller owns the returned
 *  release function; it must always be called, after the last text task of the group. */
export async function acquireTextPhase(runner: TextPhaseRunner, { signal, staysResident }: TextPhaseOptions): Promise<() => Promise<void>> {
  const lease = randomUUID();
  let released = false;
  const complete = async () => {
    if (released) return;
    released = true;
    await runner.releaseTextPhase(lease);
  };
  try {
    if (!staysResident) {
      const response = await runner.workspaceComfy(true);
      if (!response.ok) throw new Error(`ComfyUI could not release the text phase (HTTP ${response.status}).`);
    }
    await runner.release(signal, lease);
    return complete;
  } catch (error) {
    await complete().catch(() => undefined);
    throw error;
  }
}
