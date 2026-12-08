/**
 * Whether Riverfield may park the managed ComfyUI worker on its own.
 *
 * `./start.sh` (manual use) keeps the worker resident: the page on :8189 stays reachable
 * and the studio never shuts it down behind the user's back. Only `./stop.sh` stops it.
 * `./start.sh --on-demand` starts without waking ComfyUI and lets the studio park the
 * worker before a harness LLM task, so the GPU can be handed over.
 *
 * Anything other than the explicit "0" keeps the worker; a backend started by hand without
 * the variable also keeps it, which is the least surprising default for someone running it.
 */
export function comfyWorkerStaysResident(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RIVERFIELD_COMFY_KEEP !== "0";
}
