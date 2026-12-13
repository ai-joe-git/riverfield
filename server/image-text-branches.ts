// Image and audio prompt-expansion branches that Riverfield can run on the native Halogen
// writer instead of a ComfyUI TextGenerate/TextGenerateV2 node.
//
// The workflow still owns the specialized system prompt, the user prompt wrapper, the ordered
// reference images and the diffusion/audio consumer. This module only:
//   1. reads those exact strings from the app's final graph;
//   2. rewires the graph so the generated prompt reaches the consumer directly;
//   3. removes the autoregressive nodes that are no longer executed.
//
// Diffusion conditioning, VAE, upscalers and every model-specific node are left untouched.
// Each family keeps its own gate; the master image gate stays off until a family is approved.

export type ImageTextFamily = "h3-image" | "h3-image-edit" | "h3-image-edit-minimax" | "moss" | "flux3" | "qwen-image" | "krea2" | "sfx";

/** Where the specialized instruction came from. A node with no explicit `system_prompt` used the
 *  checkpoint's built-in template; only the graph text can be preserved, so semantic equivalence
 *  with the checkpoint's learned behavior is never claimed. */
export type ImageTextPromptSource = "explicit-system+user" | "replacement-system+user" | "graph-user-only" | "graph-combined-instruction";

export type ImageTextBranch = {
  appId: string;
  family: ImageTextFamily;
  promptSource: ImageTextPromptSource;
  /** The autoregressive node. */
  ar: string;
  /** App toggle input and the graph node/field it controls. */
  toggle: { input: string; node: string; field: string };
  /** The node that receives the authored prompt; after local generation it receives the result. */
  raw: { node: string; field: string };
  /** The switch whose output is the selected prompt, when it is not the toggle node itself. */
  evidenceNode?: string;
  /** Optional explicit system prompt. When absent, the node used the model's built-in template. */
  system?: { node: string; slot?: number };
  /** A replacement system instruction when the graph has none and the node's learned template
   *  cannot be reproduced. The graph user prompt is still preserved exactly. */
  replacementSystem?: string;
  /** The final user message the autoregressive node received. `field` reads a node input. */
  user: { node: string; slot?: number; field?: string };
  /** The diffusion/audio consumer field that must receive the final text. */
  consumer: { node: string; field: string };
  /** Nodes that belong only to the autoregressive branch. All are removed after rewiring. */
  branchNodes: string[];
  /** Ordered app image inputs supplied to the writer. */
  media?: string[];
  /** How to read the final prompt out of the model answer. */
  extract: { kind: "text" } | { kind: "json"; key: string };
  /** Original native max_length, kept as a lower bound for the local output budget. */
  maxLength: number;
  /** Environment gate for this family. */
  flag: string;
};

const h3Json = { kind: "json" as const, key: "expanded_caption" };

export const IMAGE_TEXT_BRANCHES: Record<string, ImageTextBranch> = {
  "h3-image": {
    appId: "h3-image", promptSource: "explicit-system+user", family: "h3-image", ar: "23:15",
    toggle: { input: "expand", node: "23:22", field: "switch" },
    raw: { node: "23:24", field: "value" },
    system: { node: "23:17" }, user: { node: "23:19" }, consumer: { node: "23:5", field: "prompt" },
    branchNodes: ["23:15", "23:16", "23:17", "23:18", "23:19", "23:20", "23:22", "23:24", "23:26"],
    extract: h3Json, maxLength: 8192, flag: "RIVERFIELD_HALOGEN_IMAGE_H3",
  },
  "h3-image-edit": {
    appId: "h3-image-edit", promptSource: "replacement-system+user", family: "h3-image-edit", ar: "29",
    replacementSystem: "You are the prompt writer for an image-editing model. Rewrite the user's editing instruction into one precise, self-contained description of the finished edited image. State the requested additions and changes, the exact identity and appearance that must be preserved, and every unrelated element that must stay unchanged. Describe the target image only. Do not answer the instruction, do not report what you did, do not add headings, lists, Markdown, confirmation or commentary. Return only the final image description.",
    toggle: { input: "expand", node: "23", field: "switch" },
    raw: { node: "24", field: "value" },
    user: { node: "24" }, consumer: { node: "9", field: "prompt" },
    branchNodes: ["4", "8", "23", "24", "29"],
    media: ["image", "image_2", "image_3", "image_4", "image_5", "image_6", "image_7", "image_8", "image_9"],
    extract: { kind: "text" }, maxLength: 1536, flag: "RIVERFIELD_HALOGEN_IMAGE_H3_EDIT",
  },
  "h3-image-edit-minimax": {
    appId: "h3-image-edit-minimax", promptSource: "explicit-system+user", family: "h3-image-edit-minimax", ar: "34",
    toggle: { input: "expand", node: "61", field: "value" },
    raw: { node: "43", field: "value" },
    system: { node: "36" }, user: { node: "40" }, consumer: { node: "32", field: "prompt" },
    branchNodes: ["34", "36", "37", "39", "40", "41", "43", "44", "61"],
    media: ["image", "image_2", "image_3", "image_4", "image_5", "image_6", "image_7", "image_8",
      "image_9", "image_10", "image_11", "image_12", "image_13", "image_14", "image_15"],
    extract: h3Json, maxLength: 8192, flag: "RIVERFIELD_HALOGEN_IMAGE_H3_MINIMAX",
  },
  "moss-image": {
    appId: "moss-image", promptSource: "explicit-system+user", family: "moss", ar: "18:11",
    toggle: { input: "rewrite", node: "18:16", field: "switch" },
    raw: { node: "18:17", field: "value" },
    system: { node: "18:14" }, user: { node: "18:17" }, consumer: { node: "18:4", field: "text" },
    branchNodes: ["18:11", "18:13", "18:14", "18:16", "18:17"],
    extract: { kind: "text" }, maxLength: 4096, flag: "RIVERFIELD_HALOGEN_IMAGE_MOSS_IMAGE",
  },
  "moss-turbo": {
    appId: "moss-turbo", promptSource: "explicit-system+user", family: "moss", ar: "18:11",
    toggle: { input: "rewrite", node: "18:16", field: "switch" },
    raw: { node: "18:17", field: "value" },
    system: { node: "18:14" }, user: { node: "18:17" }, consumer: { node: "18:4", field: "text" },
    branchNodes: ["18:11", "18:13", "18:14", "18:16", "18:17"],
    extract: { kind: "text" }, maxLength: 4096, flag: "RIVERFIELD_HALOGEN_IMAGE_MOSS",
  },
  "moss-turbo-jib-mix": {
    appId: "moss-turbo-jib-mix", promptSource: "explicit-system+user", family: "moss", ar: "18:11",
    toggle: { input: "rewrite", node: "18:16", field: "switch" },
    raw: { node: "18:17", field: "value" },
    system: { node: "18:14" }, user: { node: "18:17" }, consumer: { node: "18:4", field: "text" },
    branchNodes: ["18:11", "18:13", "18:14", "18:16", "18:17"],
    extract: { kind: "text" }, maxLength: 4096, flag: "RIVERFIELD_HALOGEN_IMAGE_MOSS_JIB",
  },
  "create-image": {
    appId: "create-image", promptSource: "explicit-system+user", family: "flux3", ar: "18:11",
    toggle: { input: "expand", node: "18:16", field: "switch" },
    raw: { node: "18:17", field: "value" },
    system: { node: "18:14" }, user: { node: "18:17" }, consumer: { node: "18:4", field: "text" },
    branchNodes: ["18:11", "18:12", "18:13", "18:14", "18:16", "18:17"],
    extract: { kind: "text" }, maxLength: 3584, flag: "RIVERFIELD_HALOGEN_IMAGE_FLUX3",
  },
  "qwen-image-2-1": {
    appId: "qwen-image-2-1", promptSource: "explicit-system+user", family: "qwen-image", ar: "459:471",
    toggle: { input: "expand", node: "459:474", field: "switch" },
    raw: { node: "459:471", field: "prompt" },
    system: { node: "459:475" }, user: { node: "459:471", field: "prompt" },
    consumer: { node: "459:452", field: "prompt" },
    branchNodes: ["459:471", "459:472", "459:473", "459:474", "459:475"],
    extract: { kind: "text" }, maxLength: 4096, flag: "RIVERFIELD_HALOGEN_IMAGE_QWEN",
  },
  "style-reference": {
    appId: "style-reference", promptSource: "graph-combined-instruction", family: "krea2", ar: "30:16",
    toggle: { input: "enhance", node: "30:24", field: "value" },
    raw: { node: "30:19", field: "value" },
    user: { node: "30:17" }, consumer: { node: "30:20", field: "source" },
    branchNodes: ["30:16", "30:17", "30:18", "30:19", "30:21", "30:24"],
    extract: { kind: "text" }, maxLength: 512, flag: "RIVERFIELD_HALOGEN_IMAGE_KREA2",
  },
  styles: {
    appId: "styles", promptSource: "graph-combined-instruction", family: "krea2", ar: "30:16",
    toggle: { input: "enhance", node: "30:24", field: "value" },
    raw: { node: "30:19", field: "value" },
    user: { node: "30:17" }, consumer: { node: "30:20", field: "source" },
    branchNodes: ["30:16", "30:17", "30:18", "30:19", "30:21", "30:24"],
    extract: { kind: "text" }, maxLength: 512, flag: "RIVERFIELD_HALOGEN_IMAGE_KREA2_STYLES",
  },
  sfx: {
    appId: "sfx", promptSource: "graph-combined-instruction", family: "sfx", ar: "52:28",
    toggle: { input: "reprompt", node: "52:35", field: "value" }, evidenceNode: "52:34",
    raw: { node: "52:31", field: "value" },
    user: { node: "52:40" }, consumer: { node: "52:6", field: "text" },
    branchNodes: ["52:28", "52:31", "52:34", "52:35", "52:38", "52:39", "52:40", "52:49"],
    extract: { kind: "text" }, maxLength: 256, flag: "RIVERFIELD_HALOGEN_IMAGE_SFX",
  },
};

export function imageTextBranch(appId: string): ImageTextBranch | undefined {
  return IMAGE_TEXT_BRANCHES[appId];
}

/** A family gate is on only when the master image gate and its family flag are both on. */
export function imageTextEnabled(appId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const branch = imageTextBranch(appId);
  if (!branch) return false;
  // Validated families are on by default; every other image/audio family stays opt-in.
  const defaultOn = new Set(["RIVERFIELD_HALOGEN_IMAGE", "RIVERFIELD_HALOGEN_IMAGE_H3", "RIVERFIELD_HALOGEN_IMAGE_MOSS", "RIVERFIELD_HALOGEN_IMAGE_FLUX3", "RIVERFIELD_HALOGEN_IMAGE_QWEN", "RIVERFIELD_HALOGEN_IMAGE_KREA2"]);
  const on = (name: string) => ["1", "true", "yes", "on"].includes(String(env[name] ?? (defaultOn.has(name) ? "1" : "0")).toLowerCase());
  const masterDisabled = ["0", "false", "no", "off"].includes(String(env.RIVERFIELD_HALOGEN ?? "1").toLowerCase());
  return !masterDisabled && on("RIVERFIELD_HALOGEN_IMAGE") && on(branch.flag);
}

export function toggleRequested(values: Record<string, unknown>, branch: ImageTextBranch): boolean {
  const value = values[branch.toggle.input];
  return value === true || value === "true" || value === "1" || value === 1;
}

type Graph = Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
type Ref = [string, number];

function isRef(value: unknown): value is Ref {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1]);
}

/** Resolve a small literal/string node chain. Files and model tensors are not resolved here. */
export function resolveGraphText(graph: Graph, ref: unknown, seen = new Set<string>()): string {
  if (typeof ref === "string") return ref;
  if (typeof ref === "number" || typeof ref === "boolean") return String(ref);
  if (!isRef(ref)) return "";
  const [id] = ref;
  if (seen.has(id)) throw new Error(`The prompt chain contains a cycle at node ${id}.`);
  seen.add(id);
  const node = graph[id];
  if (!node) throw new Error(`The prompt chain references missing node ${id}.`);
  const input = node.inputs ?? {};
  const text = (value: unknown) => resolveGraphText(graph, value, seen);
  switch (node.class_type) {
    case "PrimitiveStringMultiline":
    case "PrimitiveString":
      return text(input.value);
    case "PrimitiveBoolean":
    case "PrimitiveInt":
    case "PrimitiveFloat":
    case "PrimitiveNumber":
      return text(input.value);
    case "PrimitiveNode":
      return text(input.value);
    case "PreviewAny":
      return text(input.source);
    case "StringReplace": {
      const value = text(input.string);
      const find = text(input.find);
      const replace = text(input.replace);
      if (!find) return value;
      return value.split(find).join(replace);
    }
    case "StringConcatenate":
      return `${text(input.string_a)}${text(input.delimiter)}${text(input.string_b)}`;
    case "JsonExtractString": {
      const raw = text(input.json_string);
      const key = text(input.key);
      try {
        const value = JSON.parse(raw) as Record<string, unknown>;
        const found = value[key];
        return typeof found === "string" ? found : found === undefined ? "" : String(found);
      } catch {
        throw new Error(`JsonExtractString could not parse its source for key ${key}.`);
      }
    }
    case "ComfyMathExpression":
      return text(input["values.a"]);
    case "CustomCombo":
      return text(input.choice);
    case "TextGenerate":
    case "TextGenerateV2":
      return "";
    default:
      return "";
  }
}

/** The exact system and user messages the native branch received. */
export function imageTextPrompt(graph: Graph, branch: ImageTextBranch): { system: string; user: string } {
  const system = branch.system ? resolveGraphText(graph, [branch.system.node, branch.system.slot ?? 0]) : branch.replacementSystem ?? "";
  const user = branch.user.field
    ? resolveGraphText(graph, graph[branch.user.node]?.inputs?.[branch.user.field])
    : resolveGraphText(graph, [branch.user.node, branch.user.slot ?? 0]);
  if (!user.trim()) throw new Error(`${branch.appId} has an empty prompt-expansion message.`);
  return { system, user };
}

function setInput(graph: Graph, node: string, field: string, value: unknown) {
  const row = graph[node];
  if (!row) throw new Error(`The graph is missing node ${node}.`);
  row.inputs = { ...(row.inputs ?? {}), [field]: value };
}

function refsIn(value: unknown): string[] {
  if (isRef(value)) return [value[0]];
  if (Array.isArray(value)) return value.flatMap(refsIn);
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).flatMap(refsIn);
  return [];
}

function references(graph: Graph, node: string): string[] {
  return Object.entries(graph)
    .filter(([, row]) => refsIn(row.inputs ?? {}).includes(node))
    .map(([id]) => id);
}

/** Rewire the consumer to the final text and delete the autoregressive branch. */
export function rewireImageTextBranch(graph: Graph, branch: ImageTextBranch, finalText: string): { removed: string[] } {
  const text = String(finalText ?? "").trim();
  if (!text) throw new Error("The local image-prompt writer returned no text; the branch was not rewired.");
  setInput(graph, branch.toggle.node, branch.toggle.field, false);
  setInput(graph, branch.raw.node, branch.raw.field, text);
  setInput(graph, branch.consumer.node, branch.consumer.field, text);
  const removed: string[] = [];
  for (const id of branch.branchNodes) {
    if (!graph[id]) continue;
    // The consumer and toggle are already rewired. Any remaining reference would execute a
    // branch node the local path was meant to remove, so fail instead of leaving a half-graph.
    const owners = references(graph, id).filter((owner) => owner !== id && !branch.branchNodes.includes(owner));
    if (owners.length) throw new Error(`${branch.appId} cannot remove ${id}: still referenced by ${owners.join(", ")}.`);
    delete graph[id];
    removed.push(id);
  }
  return { removed };
}

const WRAPPER_LABEL = /^(?:#{1,6}\s*|(?:\*\*|__)\s*)?(?:expanded\s+)?(?:image\s+)?(?:prompt|caption|description|answer)\s*(?:(?:\*\*|__)\s*)?:\s*(?:\*\*|__)?\s*/i;

/** Remove headings, labels and Markdown wrappers before the text reaches diffusion conditioning.
 *  A prompt that still carries a heading or code fence is rejected rather than rendered. */
export function sanitizeImageText(text: string): string {
  let value = String(text ?? "").trim();
  const fenced = /^```[a-z0-9_-]*\s*\n([\s\S]*?)\n```$/i.exec(value);
  if (fenced) value = fenced[1].trim();
  for (let index = 0; index < 4; index += 1) {
    const next = value.replace(WRAPPER_LABEL, "").replace(/^#{1,6}\s+[^\n]*\n+/, "").trim();
    if (next === value) break;
    value = next;
  }
  value = value.replace(/^```[a-z0-9_-]*\s*/i, "").replace(/```$/, "").trim();
  const bold = /^(\*\*|__)([\s\S]*)(\*\*|__)$/.exec(value);
  if (bold) value = bold[2].trim();
  if (/(^|\n)\s*#{1,6}\s+/.test(value)) throw new Error("The local prompt writer returned a Markdown heading.");
  if (/```/.test(value)) throw new Error("The local prompt writer returned a Markdown code fence.");
  if (WRAPPER_LABEL.test(value)) throw new Error("The local prompt writer returned a prompt label instead of the prompt.");
  return value;
}

/** Read the final prompt from the raw model answer. */
export function imageTextOutput(branch: ImageTextBranch, raw: string): string {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("The local image-prompt writer returned an empty answer.");
  if (branch.extract.kind === "text") {
    if (/^(done\b|sure\b|of course\b|i\s|i've\b|we\s|here (?:is|are)\b|as an ai\b|i can\b)/i.test(text)
      || /^the (?:two|requested|edits?|changes?|additions?)\b[^.]*\b(?:applied|added|made|updated|complete)/i.test(text))
      throw new Error("The local image-prompt writer returned a conversational answer instead of a prompt.");
    return sanitizeImageText(text);
  }
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The local image-prompt writer did not return a JSON object.");
  let value: Record<string, unknown>;
  try { value = JSON.parse(text.slice(start, end + 1)); }
  catch { throw new Error("The local image-prompt writer returned invalid JSON."); }
  const caption = value[branch.extract.key];
  if (typeof caption !== "string" || !caption.trim())
    throw new Error(`The local image-prompt writer returned no ${branch.extract.key}.`);
  return sanitizeImageText(caption);
}
