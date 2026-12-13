// The GPU text/render handoff, shared by the Studio harness tasks and Riverfield's native
// Halogen writer. It is the same contract the Studio already used: park the on-demand ComfyUI
// worker, release its cached models, let the text engine run, then close the text lease.
//
// Ownership is reserved synchronously before any asynchronous acquisition, and an active lease
// stays owned until its asynchronous close completes. Nested work joins only its own operation
// group; an unrelated concurrent operation waits. A release checks its group token, so it can
// never close another operation's lease.
import { AsyncLocalStorage } from "node:async_hooks";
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
  /** Join an existing operation group. Nested work normally inherits this automatically. */
  group?: string;
};

export type TextPhaseRelease = (() => Promise<void>) & {
  /** The operation token this lease belongs to. */
  readonly group: string;
  /** Run nested work inside this lease's group. */
  run<T>(work: () => Promise<T>): Promise<T>;
};

type Active = { group: string; count: number; close: () => Promise<void>; releasing: boolean };
type Claim = { group: string; done: Promise<void> };
type Waiter = { resolve: () => void; reject: (error: unknown) => void; signal?: AbortSignal; onAbort?: () => void };

const groups = new AsyncLocalStorage<string>();
let active: Active | null = null;
let claiming: Claim | null = null;
const waiting: Waiter[] = [];

export function currentTextGroup(): string | undefined {
  return groups.getStore();
}

/** Diagnostic state for tests and `/api/gpu`; null means no text phase is claimed. */
export function textPhaseState(): { group: string; count: number; releasing: boolean } | null {
  return active ? { group: active.group, count: active.count, releasing: active.releasing } : null;
}

function wakeNext() {
  const next = waiting.shift();
  if (!next) return;
  if (next.onAbort && next.signal) next.signal.removeEventListener("abort", next.onAbort);
  next.resolve();
}

function waitForTurn(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const waiter: Waiter = { resolve, reject, signal };
    if (signal) {
      waiter.onAbort = () => {
        const index = waiting.indexOf(waiter);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    waiting.push(waiter);
  });
}

function releaseFor(group: string, close: () => Promise<void>, claim?: () => void): TextPhaseRelease {
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (!active || active.group !== group) return;
    if (active.releasing) return;
    active.count -= 1;
    if (active.count > 0) return;
    active.releasing = true;
    const current = active;
    try {
      await current.close();
    } finally {
      if (active === current) active = null;
      claim?.();
      wakeNext();
    }
  };
  return Object.assign(release, {
    group,
    run: <T>(work: () => Promise<T>) => groups.run(group, work),
  });
}

/** Acquire a text phase and return the function that closes it. The caller owns the returned
 *  release function; it must always be called, after the last text task of the group. */
export async function acquireTextPhase(runner: TextPhaseRunner, { signal, staysResident, group: requested }: TextPhaseOptions): Promise<TextPhaseRelease> {
  const inherited = groups.getStore();
  const group = requested ?? inherited ?? randomUUID();
  for (;;) {
    if (active && active.group === group && !active.releasing) {
      active.count += 1;
      return releaseFor(group, active.close);
    }
    if (claiming?.group === group) {
      await claiming.done;
      continue;
    }
    if (!active && !claiming) break;
    signal?.throwIfAborted();
    await waitForTurn(signal);
  }

  // Reserve ownership synchronously before the first await. A second caller sees `claiming` and
  // waits instead of starting another park/release pair.
  let resolveClaim!: () => void;
  const done = new Promise<void>((resolve) => { resolveClaim = resolve; });
  claiming = { group, done };
  const claim = () => {
    if (claiming?.done === done) claiming = null;
    resolveClaim();
  };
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
    active = { group, count: 1, close, releasing: false };
    return releaseFor(group, close, claim);
  } catch (error) {
    await close().catch(() => undefined);
    claim();
    wakeNext();
    throw error;
  } finally {
    claim();
  }
}
