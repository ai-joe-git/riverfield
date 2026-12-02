// The native prompt-writer contract, shared by the built-in writer and by MCP clients that
// write the prompts themselves.
//
// The prompt-enhancer app owns one system prompt per mode; its `prompt_mode` options write the
// `sys` node. A calling agent gets exactly those instructions, so "the MCP writes the prompts"
// and "the GUI runs the enhancer" are the same authoring contract, not two dialects.
import { createHash } from "node:crypto";
import type { App } from "./registry.ts";

export const WRITER_MODES = ["t2va", "i2va", "fl2va", "l2va", "ref2va"] as const;
export type WriterMode = (typeof WRITER_MODES)[number];

export const WRITER_APP = "prompt-enhancer";
/** A bridge can truncate a tool result; 2,000 characters is the largest safe chunk. */
export const MAX_WRITER_CHUNK = 2000;
export const DEFAULT_WRITER_CHUNK = 1500;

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

export type WriterChunk = {
  mode: string;
  total: number;
  sha256: string;
  offset: number;
  limit: number;
  text: string;
  next_offset: number | null;
  complete: boolean;
  sections: Array<{ title: string; offset: number }>;
};

/** The exact bounded slice, with the identity of the complete guide. */
export function writerChunk(mode: string, system: string, offset = 0, limit = DEFAULT_WRITER_CHUNK): WriterChunk {
  const total = system.length;
  const start = Math.max(0, Math.min(total, Math.floor(Number(offset)) || 0));
  const size = Math.max(1, Math.min(MAX_WRITER_CHUNK, Math.floor(Number(limit)) || DEFAULT_WRITER_CHUNK));
  const text = system.slice(start, start + size);
  const next = start + size < total ? start + size : null;
  return {
    mode, total, sha256: createHash("sha256").update(system).digest("hex"),
    offset: start, limit: size, text, next_offset: next, complete: next === null,
    sections: [...system.matchAll(/^#{2,3}\s+(.+)$/gm)].map((match) => ({ title: match[1].trim(), offset: match.index ?? 0 })),
  };
}

/**
 * Verify a client's reassembly before it writes prompts. The agent passes the length and hash of
 * exactly what it concatenated; this never trusts a chunk count alone.
 */
export function verifyWriterAssembly(system: string, assembled: { length?: number; sha256?: string }) {
  const total = system.length;
  const sha256 = createHash("sha256").update(system).digest("hex");
  const problems: string[] = [];
  if (assembled.length !== undefined && assembled.length !== total)
    problems.push(`assembled length ${assembled.length} does not match the guide's ${total} characters`);
  if (assembled.sha256 !== undefined && assembled.sha256.toLowerCase() !== sha256)
    problems.push("assembled sha256 does not match the authoritative guide");
  return { verified: problems.length === 0, total, sha256, problems };
}
