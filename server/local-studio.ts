// Native Halogen completion for the Studio writer family.
//
// The installed studio-writer app still owns every mode's exact system prompt, sampling and
// output contract. This adapter only replaces the autoregressive backend. It is opt-in until
// the screenplay/design JSON contracts have their own A/B.
import type { App } from "./registry.ts";
import type { Runner } from "./runner.ts";
import { comfyWorkerStaysResident } from "./comfy-mode.ts";
import { acquireTextPhase } from "./text-phase.ts";
import { HalogenRuntime } from "./halogen-runtime.ts";
import { localWriterEnabled, resolveLocalWriter } from "./local-writer.ts";
import { writeWorkspacePrompt } from "./workspace-writer.ts";
import { qwen4OutputChars, qwen4Profile } from "./qwen4-quality.ts";
import type { StudioWriteMode } from "./studio-writer.ts";

export type LocalStudioComplete = (request: { mode: StudioWriteMode; prompt: string; maxTokens?: number; model?: string }) => Promise<string>;

export function createLocalStudioComplete({ halogen, runner, app }: {
  halogen: HalogenRuntime; runner: Runner; app: App;
}): LocalStudioComplete | undefined {
  if (!localWriterEnabled()) return undefined;
  if (!halogen.configured()) return undefined;
  if (["0", "false", "no", "off"].includes(String(process.env.RIVERFIELD_HALOGEN_STUDIO ?? "1").toLowerCase()))
    return undefined;
  return async (request) => {
    const release = await acquireTextPhase(runner, { staysResident: comfyWorkerStaysResident() });
    try {
      await halogen.ensure();
      const writer = await resolveLocalWriter(halogen);
      if (!writer) throw new Error("Halogen is not serving the target writer.");
      const task = request.mode === "design_qa" || request.mode === "design_adjudicate" || request.mode === "design_patch"
        ? "studio-review" as const
        : request.mode === "repair" || request.mode === "revise" ? "studio-repair" as const : "studio" as const;
      const quality = qwen4Profile(task);
      return await writeWorkspacePrompt(writer, app, {
        mode: request.mode,
        prompt: request.prompt,
        media: {},
        quality,
        maxChars: qwen4OutputChars(quality),
      });
    } finally {
      await release().catch(() => undefined);
    }
  };
}
