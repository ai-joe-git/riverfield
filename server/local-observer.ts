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
import { qwen4Profile } from "./qwen4-quality.ts";

export type ObserverCapability = "asset" | "reference-qa" | "continuity" | "visual" | "comparison";
export type LocalObserverComplete = (values: Record<string, unknown>, signal?: AbortSignal) => Promise<{ text: string; jobId?: string; maxOutputTokens?: number; receipt?: LocalWriterReceipt }>;

const CAPABILITY_FLAGS: Record<ObserverCapability, string> = {
  asset: "RIVERFIELD_HALOGEN_OBSERVER_ASSET",
  "reference-qa": "RIVERFIELD_HALOGEN_OBSERVER_REFERENCE_QA",
  continuity: "RIVERFIELD_HALOGEN_OBSERVER_CONTINUITY",
  visual: "RIVERFIELD_HALOGEN_OBSERVER_VISUAL",
  comparison: "RIVERFIELD_HALOGEN_OBSERVER_COMPARISON",
};

function observerTextProblem(text: string, finishReason?: string, jsonOutput = false): string {
  const trimmed = text.trim();
  if (!trimmed) return "empty output";
  if (finishReason === "length") return "output token limit";
  if (jsonOutput && trimmed.startsWith("{") && !trimmed.endsWith("}") && !trimmed.endsWith("```"))
    return "incomplete JSON object";
  if (!jsonOutput && trimmed.length > 200
    && !/[.!?…]["'”’)\]}`]*$/.test(trimmed)
    && !/["'”’)\]}`]+$/.test(trimmed)) return "missing terminal punctuation";
  const pairs: Array<[string, string]> = [['"', '"'], ["“", "”"], ["‘", "’"], ["(", ")"], ["[", "]"]];
  for (const [open, close] of pairs) {
    const left = trimmed.split(open).length - 1;
    const right = trimmed.split(close).length - 1;
    if (open === close ? left % 2 !== 0 : left !== right) return `unbalanced ${open}${close}`;
  }
  return "";
}

export function createLocalObserverComplete({ halogen, runner, capability }: {
  halogen: HalogenRuntime; runner: Runner; capability: ObserverCapability;
}): LocalObserverComplete | undefined {
  const jsonOutput = capability !== "asset";
  if (!localWriterEnabled()) return undefined;
  // Each observer capability has its own validation gate. An asset-transcription pass does not
  // authorize reference QA, visual comparison or continuity review.
  // Validated capabilities are the default intelligence path. An explicit 0 disables one; the
  // caller then fails closed instead of falling back to a ComfyUI observer.
  if (["0", "false", "no", "off"].includes(String(process.env[CAPABILITY_FLAGS[capability]] ?? "1").toLowerCase()))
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
      const prompt = String(values.prompt ?? "");
      const quality = qwen4Profile(capability === "asset" ? "observer" : capability);
      const result = await localText(writer, {
        system, prompt, images,
        quality,
        imagesFirst: true,
        promptCacheKey: localWriterCacheKey("observer", "json", system),
        signal,
      });
      const problem = observerTextProblem(result.text, result.choice?.finish_reason, jsonOutput);
      if (problem)
        throw new Error(`The native observer returned an incomplete description (${problem}); the task was not accepted.`);
      const text = result.text.trim();
      return { text, maxOutputTokens: quality.answerRoom, receipt: result.receipt };
    } finally {
      await release().catch(() => undefined);
    }
  };
}
