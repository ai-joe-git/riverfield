// Native Halogen replacement for the ComfyUI observer's autoregressive completion.
//
// The observer app still owns the specialized system prompt, input prompt, frame order and
// token budget. This adapter only changes where the text is generated. It is intentionally a
// fresh two-message request: no previous observation, review, production or assistant state.
import type { FileValue, Runner } from "./runner.ts";
import { isFileValue } from "./runner.ts";
import { comfyWorkerStaysResident } from "./comfy-mode.ts";
import { acquireTextPhase } from "./text-phase.ts";
import { HalogenRuntime } from "./halogen-runtime.ts";
import { localText, localWriterCacheKey, localWriterEnabled, resolveLocalWriter, type LocalWriterReceipt } from "./local-writer.ts";

export type LocalObserverComplete = (values: Record<string, unknown>, signal?: AbortSignal) => Promise<{ text: string; jobId?: string; maxOutputTokens?: number; receipt?: LocalWriterReceipt }>;

export function createLocalObserverComplete({ halogen, runner }: { halogen: HalogenRuntime; runner: Runner }): LocalObserverComplete | undefined {
  if (!localWriterEnabled()) return undefined;
  // The observer family is migrated after the prompt-enhancer A/B. Until its own contract
  // validation is recorded, keep the installed ComfyUI observer unless explicitly enabled.
  if (!["1", "true", "yes", "on"].includes(String(process.env.RIVERFIELD_HALOGEN_OBSERVER ?? "0").toLowerCase()))
    return undefined;
  return async (values, signal) => {
    // The target Halogen API has no native video/audio content path. Never silently drop a
    // native media input: the observation caller must keep that pass on ComfyUI.
    if (values.video1 !== undefined || values.audio1 !== undefined)
      throw new Error("The native Halogen observer does not accept native video or audio; use the ComfyUI observer for this pass.");
    const release = await acquireTextPhase(runner, { signal, staysResident: comfyWorkerStaysResident() });
    try {
      await halogen.ensure(signal);
      const writer = await resolveLocalWriter(halogen);
      if (!writer) throw new Error("Halogen is not serving the target writer.");
      const images = Array.from({ length: 9 }, (_, index) => values[`frame${index + 1}`]).filter(isFileValue) as FileValue[];
      const system = String(values.system_prompt ?? "");
      const result = await localText(writer, {
        system,
        prompt: String(values.prompt ?? ""),
        images,
        maxTokens: Number(values.max_output_tokens ?? 4096),
        temperature: Number(values.temperature ?? 0.1),
        topP: Number(values.top_p ?? 0.9),
        topK: Number(values.top_k ?? 64),
        seed: Number(values.seed ?? 0),
        thinking: values.thinking === true,
        imagesFirst: true,
        promptCacheKey: localWriterCacheKey("observer", "json", system),
        signal,
      });
      return { text: result.text, receipt: result.receipt };
    } finally {
      await release().catch(() => undefined);
    }
  };
}
