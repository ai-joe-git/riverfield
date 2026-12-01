// The native prompt-writer contract, shared by the built-in writer and by MCP clients that
// write the prompts themselves.
//
// The prompt-enhancer app owns one system prompt per mode; its `prompt_mode` options write the
// `sys` node. A calling agent gets exactly those instructions, so "the MCP writes the prompts"
// and "the GUI runs the enhancer" are the same authoring contract, not two dialects.
import type { App } from "./registry.ts";

export const WRITER_MODES = ["t2va", "i2va", "fl2va", "l2va", "ref2va"] as const;
export type WriterMode = (typeof WRITER_MODES)[number];

export const WRITER_APP = "prompt-enhancer";

/** One mode's system prompt, or null when the manifest does not define it. */
export function writerSystemPrompt(app: Pick<App, "id" | "inputs">, mode: string) {
  if (app.id !== WRITER_APP) return null;
  const input = app.inputs.find((field) => field.id === "prompt_mode");
  const option = input?.options?.find((candidate) => String(candidate.value) === String(mode));
  if (!option) return null;
  const system = (option.sets ?? []).find((set) => set.field === "value")?.value;
  if (typeof system !== "string" || !system.trim()) return null;
  return { mode: String(mode), system };
}

/** The modes this install actually carries. */
export function writerModes(app: Pick<App, "id" | "inputs">) {
  if (app.id !== WRITER_APP) return [];
  const input = app.inputs.find((field) => field.id === "prompt_mode");
  return (input?.options ?? []).map((option) => String(option.value));
}
