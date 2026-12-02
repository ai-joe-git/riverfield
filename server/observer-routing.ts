// Observation routing: the desktop can hand Riverfield a BlackRiver workspace observer, but a
// missing model selection must not disable quality assurance. The auto route uses the workspace
// observer only when it can actually do the requested work; otherwise it falls back to
// Riverfield's installed ComfyUI observer and Whisper Turbo. An explicit "native" request always
// bypasses the desktop handoff.
import type { WorkspaceObserver } from "./workspace-observer.ts";

export type ObserverMode = "auto" | "native" | "workspace";
export type ObserverRoute = { mode: "native" | "workspace"; reason?: string };

export function parseObserverMode(value: unknown): ObserverMode {
  return value === "native" || value === "workspace" ? value : "auto";
}

export function chooseObserverRoute(input: {
  requested?: ObserverMode;
  workspace?: WorkspaceObserver;
  workspaceError?: string;
  wantsVisual: boolean;
  wantsAsr: boolean;
}): ObserverRoute {
  const requested = input.requested ?? "auto";
  if (requested === "native")
    return { mode: "native", ...(input.workspace ? { reason: "Explicit native observation requested; the BlackRiver handoff was bypassed." } : {}) };
  if (!input.workspace) {
    if (requested === "workspace")
      throw new Error(input.workspaceError || "Select a ready local BlackRiver model, or call analyze_scene_native to use Riverfield's observer.");
    return { mode: "native", ...(input.workspaceError ? { reason: `BlackRiver observer unavailable: ${input.workspaceError}` } : {}) };
  }
  if (requested === "workspace") return { mode: "workspace" };
  if (input.wantsVisual && !input.workspace.chat.vision)
    return { mode: "native", reason: "The BlackRiver observer has no image support; Riverfield's native observer was used." };
  if (input.wantsAsr && !input.workspace.asr)
    return { mode: "native", reason: input.workspace.asrError || "The BlackRiver observer has no ASR; Riverfield's Whisper Turbo was used." };
  return { mode: "workspace" };
}
