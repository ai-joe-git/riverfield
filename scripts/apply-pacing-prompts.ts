#!/usr/bin/env node
// The native H3 writer system prompts are the authoritative guide. Riverfield used to append a
// PACING block and the Locked Block Protocol to every writer prompt; the locked-block rule
// ("never repeat the identity, write only variable content") contradicts Ref2VA's required
// subject_definitions, and the verified workflow runs the pure guide. This script removes any
// appendix and leaves the native guide byte-for-byte. Pacing is injected in the user brief by
// server/director-brief.ts instead of the system prompt.
//
// Usage: node --experimental-strip-types scripts/apply-pacing-prompts.ts [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { PACING_MARKER_END, PACING_MARKER_START } from "../server/pacing.ts";
import { LOCKED_BLOCK_MARKER_END, LOCKED_BLOCK_MARKER_START } from "../server/locked-blocks.ts";

export const WRITER_APPS = ["apps/prompt-enhancer/app.json"];
export const DIRECTOR_GRAPHS = [
  "apps/h3-piflow-director/workflow.api.json",
  "apps/h3-studio-director-flash/workflow.api.json",
  "apps/pika-studio-director/workflow.api.json",
  "apps/studio-director/workflow.api.json",
];
const check = process.argv.includes("--check");

function stripBlock(text: string, startMarker: string, endMarker: string): string {
  const start = text.indexOf(startMarker);
  if (start < 0) return text;
  const end = text.indexOf(endMarker, start);
  return end > start ? text.slice(0, start) + text.slice(end + endMarker.length) : text.slice(0, start);
}

/** Remove every Riverfield appendix, keeping the native guide exact. */
export function purify(text: string): string {
  return stripBlock(
    stripBlock(text, PACING_MARKER_START, PACING_MARKER_END),
    LOCKED_BLOCK_MARKER_START, LOCKED_BLOCK_MARKER_END,
  ).replace(/\s+$/, "");
}

/** `prompt-enhancer`: every `prompt_mode` option writes the `sys` value. */
function applyWriterApp(data: Record<string, unknown>): number {
  let count = 0;
  const inputs = data.inputs as Array<Record<string, unknown>> | undefined;
  for (const input of inputs ?? []) {
    if (input.id !== "prompt_mode") continue;
    for (const option of (input.options as Array<Record<string, unknown>> | undefined) ?? []) {
      for (const set of (option.sets as Array<Record<string, unknown>> | undefined) ?? []) {
        if (typeof set.value !== "string" || set.value.length <= 2000) continue;
        const next = purify(set.value);
        if (next !== set.value) { set.value = next; count += 1; }
      }
    }
  }
  return count;
}

/**
 * Director graphs: the inline writer system prompt nodes (`enh_sys`, `enh_sys_ref`, ...).
 *
 * The graph files are pretty-printed ComfyUI API JSON whose node ids are numeric-like keys.
 * `JSON.parse` reorders those keys, so rewriting the parsed object churns the whole file for a
 * no-op. Instead the raw text is edited in place: only the escaped string token of a system
 * prompt changes, and everything else stays byte-identical.
 */
function applyGraphRaw(raw: string, targets: Set<string>): { text: string; count: number } {
  let count = 0;
  const text = raw.replace(/"value"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (match, sep: string, body: string) => {
    let value: string;
    try { value = JSON.parse(`"${body}"`); } catch { return match; }
    if (!targets.has(value)) return match;
    targets.delete(value);
    const next = purify(value);
    if (next === value) return match;
    count += 1;
    return `"value"${sep}"${JSON.stringify(next).slice(1, -1)}"`;
  });
  return { text, count };
}

let changed = 0;
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const file of WRITER_APPS) {
    const before = readFileSync(file, "utf8");
    const data = JSON.parse(before);
    if (!applyWriterApp(data)) continue;
    changed += 1;
    if (!check) writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  }
  for (const file of DIRECTOR_GRAPHS) {
    const before = readFileSync(file, "utf8");
    const data = JSON.parse(before) as Record<string, any>;
    const targets = new Set<string>();
    for (const [name, node] of Object.entries(data)) {
      if (!/^(sys|enh_sys[a-z_]*)$/i.test(name)) continue;
      const value = node?.inputs?.value;
      if (typeof value === "string" && value.length > 2000) targets.add(value);
    }
    const { text, count } = applyGraphRaw(before, targets);
    if (!count) continue;
    changed += 1;
    if (!check) writeFileSync(file, text);
  }
  if (check && changed) {
    console.error(`Riverfield appendix found in ${changed} manifest(s). Run: node --experimental-strip-types scripts/apply-pacing-prompts.ts`);
    process.exit(1);
  }
  console.log(changed ? `${check ? "Would strip" : "Stripped"} ${changed} manifest(s).` : "Native writer prompts are already pure.");
}
