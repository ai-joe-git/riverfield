// One authoritative contract for a native Ref2VA prompt and its ordered Picture manifest.
//
// The installed Ref2VA prompt guide defines <Subject N> as reusable visible content (people,
// environments, props), and <Picture N> as the source image or a concrete frame anchor. A scene,
// character or prop reference therefore has to be associated through its own <Subject N>
// definition; a standalone <Picture N> entry is only a frame/shot-planning anchor.
//
// The compiler, the execution preflight and the readiness audit all call this module. No second
// citation parser is allowed to disagree with it.
import { createHash } from "node:crypto";

export const NATIVE_PROMPT_CONTRACT_VERSION = 1;

export const NATIVE_PROMPT_SECTIONS = [
  "subject_definitions", "summary", "retention_analysis", "detailed_description",
  "overall_soundscape", "non_diegetic_music",
] as const;

export type NativePromptSection = typeof NATIVE_PROMPT_SECTIONS[number];

export type NativeManifestReference = {
  picture: number;
  assetId: string;
  label?: string;
  kind?: "character" | "setting" | "prop" | "style" | "explicit" | string;
  key?: string;
  blockId?: string;
  hash?: string;
  /** Canonical locked-block text, when available. */
  text?: string;
};

export type NativeWindowView = {
  prompt?: string;
  images?: Array<number | string>;
  first_frame?: number | null;
  last_frame?: number | null;
};

export type NativePromptIssueCode =
  | "PROMPT_SECTIONS"
  | "PROMPT_EMPTY_SECTION"
  | "SUBJECT_UNDEFINED"
  | "SUBJECT_UNUSED"
  | "PICTURE_NOT_ASSOCIATED"
  | "PICTURE_DEFINITION_NOT_SUBJECT"
  | "PICTURE_MULTIPLE_SUBJECTS"
  | "PICTURE_OUT_OF_RANGE"
  | "PICTURE_NOT_USED"
  | "REFERENCE_IDENTITY_MISMATCH"
  | "REFERENCE_IDENTITY_UNCLEAR"
  | "REFERENCE_MANIFEST_CHANGED"
  | "REFERENCE_WINDOW_MISSING_SLOT"
  | "REFERENCE_WINDOW_EXTRA_SLOT";

export type NativePromptIssue = {
  code: NativePromptIssueCode;
  message: string;
  picture?: number;
  subject?: number;
};

export type NativePromptDefinition = { subject: number; text: string; pictures: number[] };
export type NativePictureDefinition = { picture: number; text: string };

export type NativePromptNormalization = {
  changed: boolean;
  prompt: string;
  changes: Array<{ kind: "delimiter"; from: string; to: string; count: number }>;
  diff: string;
};

export type NativePromptAnalysis = {
  ok: boolean;
  sections: NativePromptSection[];
  subjectDefinitions: NativePromptDefinition[];
  pictureDefinitions: NativePictureDefinition[];
  subjectUsage: number[];
  pictureUsage: number[];
  citations: Array<{ kind: "Subject" | "Picture"; number: number; raw: string; offset: number; malformed: boolean }>;
  issues: NativePromptIssue[];
  warnings: NativePromptIssue[];
  rawPrompt: string;
  rawPromptHash: string;
  effectivePrompt: string;
  effectivePromptHash: string;
  normalization: NativePromptNormalization;
};

export type NativePromptContractReceipt = {
  version: number;
  ok: boolean;
  rawPromptHash: string;
  effectivePromptHash: string;
  normalization: { changed: boolean; changes: NativePromptNormalization["changes"]; diff: string };
  manifest: NativeManifestReference[];
  issues: NativePromptIssue[];
  sections: NativePromptSection[];
  checkedAt: string;
};

const clean = (value: unknown) => String(value ?? "").replace(/\r\n/g, "\n").trim();
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const normalizeAlias = (value: string) => clean(value).toLowerCase().normalize("NFKD")
  .replace(/[^a-z0-9]+/g, " ").trim();
const words = (value: string) => new Set(normalizeAlias(value).split(/\s+/).filter(Boolean));
const hasPhrase = (text: string, phrase: string) => new RegExp(`(?:^| )${normalizeAlias(phrase).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: |$)`).test(text);

/** Only an unambiguous closing-delimiter defect is normalized. The opening label, number and
 *  intended reference are already explicit; nothing else in the prompt changes. */
export function normalizeNativePrompt(prompt: string): NativePromptNormalization {
  const raw = String(prompt ?? "");
  const changes: NativePromptNormalization["changes"] = [];
  const effective = raw.replace(/<\s*(Picture|Subject)\s+(\d{1,3})\s*([\)\]\}])/gi, (match, kind: string, number: string, closer: string) => {
    const from = match;
    const to = `<${kind[0].toUpperCase()}${kind.slice(1).toLowerCase()} ${number}>`;
    const existing = changes.find((row) => row.from === from && row.to === to);
    if (existing) existing.count += 1;
    else changes.push({ kind: "delimiter", from, to, count: 1 });
    return to;
  });
  return {
    changed: effective !== raw,
    prompt: effective,
    changes,
    diff: changes.map((row) => `${row.count}x ${JSON.stringify(row.from)} -> ${JSON.stringify(row.to)}`).join("\n"),
  };
}

function sectionRanges(prompt: string): Array<{ name: NativePromptSection; start: number; end: number; text: string }> {
  const matches = [...prompt.matchAll(/^[ \t]*(subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music)[ \t]*:/gim)];
  return matches.map((match, index) => ({
    name: match[1].toLowerCase() as NativePromptSection,
    start: match.index!,
    end: matches[index + 1]?.index ?? prompt.length,
    text: prompt.slice(match.index! + match[0].length, matches[index + 1]?.index ?? prompt.length).trim(),
  }));
}

function referenceLabels(text: string): Array<{ kind: "Subject" | "Picture" | "Video" | "Audio"; number: number; raw: string; index: number }> {
  return [...text.matchAll(/<\s*(Subject|Picture|Video|Audio)\s+(\d{1,3})\s*>/g)].map((match) => ({
    kind: match[1] as "Subject" | "Picture" | "Video" | "Audio",
    number: Number(match[2]),
    raw: match[0],
    index: match.index!,
  }));
}

function definitions(text: string): Array<{ kind: "Subject" | "Picture" | "Video" | "Audio"; number: number; text: string; pictures: number[] }> {
  // A <Subject N> always starts a definition. A <Picture N> starts one only at the beginning of a
  // line/sentence; a <Picture N> inside a subject sentence is that subject's source image.
  const starts: Array<{ kind: "Subject" | "Picture"; number: number; raw: string; index: number }> = [];
  for (const match of text.matchAll(/<\s*Subject\s+(\d{1,3})\s*>/g))
    starts.push({ kind: "Subject", number: Number(match[1]), raw: match[0], index: match.index! });
  for (const match of text.matchAll(/(?:^|\n)[ \t]*(<\s*Picture\s+(\d{1,3})\s*>)/g))
    starts.push({ kind: "Picture", number: Number(match[2]), raw: match[1], index: match.index! + match[0].indexOf(match[1]) });
  starts.sort((a, b) => a.index - b.index);
  return starts.map((label, index) => {
    const end = starts[index + 1]?.index ?? text.length;
    const body = text.slice(label.index + label.raw.length, end)
      .replace(/^[\s,;:]+/, "").replace(/[\s,;:]+$/, "").trim();
    return { kind: label.kind, number: label.number, text: body,
      pictures: label.kind === "Subject" ? referenceLabels(body).filter((row) => row.kind === "Picture").map((row) => row.number) : [] };
  });
}

/** Canonical place heads and their legitimate surface forms. A prompt may use any word from the
 *  manifest head's own family. A different head family is a genuine identity mismatch. */
const PLACE_FAMILIES: Record<string, string[]> = {
  playground: ["playground", "play area", "schoolyard", "yard", "play structure", "playground equipment", "swing set", "swing", "slide", "climbing frame", "climbing dome"],
  hallway: ["hallway", "hall", "corridor"],
  cafeteria: ["cafeteria", "lunchroom", "lunch room", "lunch line"],
  gymnasium: ["gymnasium", "gym"],
  classroom: ["classroom", "class room"],
  office: ["office", "principal s office"],
  street: ["street", "sidewalk", "road", "corner", "streetlamp", "streetlamps", "street lamp", "street lamps", "lamp post", "phone booth", "telephone booth", "pavement"],
  store: ["store", "shop", "supermarket", "grocery", "aisle", "checkout"],
  house: ["house", "home", "residence"],
  apartment: ["apartment", "flat"],
  room: ["room", "bedroom", "kitchen", "living room", "bathroom"],
  warehouse: ["warehouse", "depot"],
  plaza: ["plaza", "square"],
  bar: ["bar", "tavern", "pub"],
  restaurant: ["restaurant", "diner", "cafe", "cafeteria"],
  school: ["school"],
  park: ["park"],
  forest: ["forest", "woods"],
  beach: ["beach", "shore"],
  mountain: ["mountain"],
  hospital: ["hospital", "clinic"],
  laboratory: ["laboratory", "lab"],
  station: ["station", "platform"],
  stage: ["stage", "theater", "theatre"],
  church: ["church", "chapel"],
  basement: ["basement"],
  attic: ["attic"],
  garage: ["garage"],
  parking: ["parking lot", "parking"],
};

export function referencePlaceForms(head: string): string[] {
  return PLACE_FAMILIES[head] ?? [head];
}

/** A deterministic check of the reference inspector's recorded observed appearance. It does not
 *  judge artistry: it only requires the declared physical environment head to be present. */
export function referenceIdentityProblem(head: string | undefined, observed: string | undefined): string | undefined {
  if (!head || !clean(observed)) return undefined;
  const text = normalizeAlias(String(observed));
  const forms = referencePlaceForms(head);
  if (forms.some((form) => hasPhrase(text, form))) return undefined;
  return `the accepted reference's observed appearance does not establish the declared "${head}" environment; inspect or regenerate it before rendering`;
}

const humanWords = ["boy", "man", "woman", "girl", "child", "adult", "person", "character", "kid", "teenager",
  "robot", "animal", "creature", "figure", "face", "hair", "wearing", "dressed", "human", "people"];

function placeHeads(text: string): Set<string> {
  const normalized = normalizeAlias(text);
  const heads = new Set<string>();
  for (const [head, forms] of Object.entries(PLACE_FAMILIES))
    if (forms.some((form) => hasPhrase(normalized, form))) heads.add(head);
  return heads;
}

export function referencePlaceHead(row: NativeManifestReference): string | undefined {
  if (row.kind !== "setting") return undefined;
  const head = clean(row.label ?? "").split(",")[0];
  const heads = placeHeads(`${head} ${row.key ?? ""}`);
  if (!heads.size) return undefined;
  // Prefer a specific place head over the generic "school".
  return [...heads].find((value) => value !== "school") ?? [...heads][0];
}

function identityIssues(row: NativeManifestReference, subjectText: string): NativePromptIssue[] {
  const issues: NativePromptIssue[] = [];
  const text = normalizeAlias(subjectText);
  if (row.kind === "setting") {
    const expected = referencePlaceHead(row);
    if (!expected) return issues;
    const found = placeHeads(text);
    const ownHead = found.has(expected);
    const foreign = [...found].filter((head) => head !== expected && head !== "school");
    if (foreign.length && !ownHead)
      issues.push({ code: "REFERENCE_IDENTITY_MISMATCH",
        message: `Picture ${row.picture} is a ${row.kind} reference for "${row.label ?? row.assetId}", but its subject definition describes ${foreign.map((head) => `"${head}"`).join(", ")} instead of "${expected}".`,
        picture: row.picture });
    else if (!found.size)
      issues.push({ code: "REFERENCE_IDENTITY_UNCLEAR",
        message: `Picture ${row.picture}'s subject definition does not name its environment ("${row.label ?? row.assetId}").`,
        picture: row.picture });
  } else if (row.kind === "character") {
    const found = placeHeads(text);
    const human = humanWords.some((word) => hasPhrase(text, word));
    if (found.size && !human)
      issues.push({ code: "REFERENCE_IDENTITY_MISMATCH",
        message: `Picture ${row.picture} is a character reference for "${row.label ?? row.assetId}", but its subject definition describes an environment.`,
        picture: row.picture });
  }
  return issues;
}

export type NativePromptValidationOptions = {
  /** Native Studio identity references require a <Subject N>; only a real frame anchor may use a
   *  standalone <Picture N>. */
  allowStandalonePictures?: boolean;
  window?: NativeWindowView;
  fileSlots?: string[];
  /** The immutable manifest receipt captured at compile time. */
  expectedManifest?: NativeManifestReference[];
  now?: string;
};

/** Validate the effective prompt against the ordered manifest and, when supplied, the exact
 *  window images and submitted file slots. */
export function analyzeNativePrompt(prompt: string, manifest: NativeManifestReference[],
  options: NativePromptValidationOptions = {}): NativePromptAnalysis {
  const rawPrompt = String(prompt ?? "");
  const normalization = normalizeNativePrompt(rawPrompt);
  const effectivePrompt = normalization.prompt;
  const ranges = sectionRanges(effectivePrompt);
  const sections = ranges.map((row) => row.name);
  const issues: NativePromptIssue[] = [];
  const warnings: NativePromptIssue[] = [];

  if (sections.join(",") !== NATIVE_PROMPT_SECTIONS.join(","))
    issues.push({ code: "PROMPT_SECTIONS",
      message: `Use these Ref2VA sections once each, in order: ${NATIVE_PROMPT_SECTIONS.join(", ")} (found: ${sections.join(", ") || "none"}).` });
  for (const name of NATIVE_PROMPT_SECTIONS) {
    const range = ranges.find((row) => row.name === name);
    if (range && !range.text.trim()) issues.push({ code: "PROMPT_EMPTY_SECTION", message: `${name} must not be empty.` });
  }

  const definitionRange = ranges.find((row) => row.name === "subject_definitions");
  const allDefinitions = definitionRange ? definitions(definitionRange.text) : [];
  const subjectDefinitions: NativePromptDefinition[] = allDefinitions.filter((row) => row.kind === "Subject")
    .map((row) => ({ subject: row.number, text: row.text, pictures: row.pictures }));
  const pictureDefinitions: NativePictureDefinition[] = allDefinitions.filter((row) => row.kind === "Picture")
    .map((row) => ({ picture: row.number, text: row.text }));
  const subjectByNumber = new Map(subjectDefinitions.map((row) => [row.subject, row]));
  const pictureByNumber = new Map(pictureDefinitions.map((row) => [row.picture, row]));

  const bodyText = ranges.filter((row) => !["subject_definitions", "overall_soundscape", "non_diegetic_music"].includes(row.name))
    .map((row) => row.text).join("\n");
  const bodyLabels = referenceLabels(bodyText);
  const subjectUsage = [...new Set(bodyLabels.filter((row) => row.kind === "Subject").map((row) => row.number))];
  const pictureUsage = [...new Set(bodyLabels.filter((row) => row.kind === "Picture").map((row) => row.number))];
  const citations = referenceLabels(effectivePrompt)
    .filter((row): row is typeof row & { kind: "Subject" | "Picture" } => row.kind === "Subject" || row.kind === "Picture")
    .map((row) => ({ kind: row.kind, number: row.number, raw: row.raw, offset: row.index, malformed: false }));

  for (const subject of subjectUsage)
    if (!subjectByNumber.has(subject))
      issues.push({ code: "SUBJECT_UNDEFINED", message: `Subject ${subject} is used but not defined in subject_definitions.`, subject });
  for (const definition of subjectDefinitions)
    if (!subjectUsage.includes(definition.subject))
      warnings.push({ code: "SUBJECT_UNUSED", message: `Subject ${definition.subject} is defined but never used in the description.`, subject: definition.subject });
  for (const definition of subjectDefinitions)
    for (const picture of definition.pictures)
      if (!Number.isInteger(picture) || picture < 1 || picture > manifest.length)
        issues.push({ code: "PICTURE_OUT_OF_RANGE", message: `Picture ${picture} does not exist in a ${manifest.length}-picture manifest.`, picture });
  for (const definition of pictureDefinitions)
    if (!Number.isInteger(definition.picture) || definition.picture < 1 || definition.picture > manifest.length)
      issues.push({ code: "PICTURE_OUT_OF_RANGE", message: `Picture ${definition.picture} does not exist in a ${manifest.length}-picture manifest.`, picture: definition.picture });
  for (const picture of pictureUsage)
    if (picture < 1 || picture > manifest.length)
      issues.push({ code: "PICTURE_OUT_OF_RANGE", message: `The prompt cites Picture ${picture} but the manifest has ${manifest.length} pictures.`, picture });

  for (const row of manifest) {
    const owners = subjectDefinitions.filter((subject) => subject.pictures.includes(row.picture));
    if (owners.length > 1)
      issues.push({ code: "PICTURE_MULTIPLE_SUBJECTS",
        message: `Picture ${row.picture} is associated with multiple subjects (${owners.map((subject) => `Subject ${subject.subject}`).join(", ")}).`, picture: row.picture });
    if (!owners.length) {
      const standalone = pictureByNumber.get(row.picture);
      if (standalone && options.allowStandalonePictures === true) continue;
      if (standalone) {
        issues.push({ code: "PICTURE_DEFINITION_NOT_SUBJECT",
          message: `Picture ${row.picture} is a standalone frame/planning definition, but "${row.label ?? row.assetId}" is a ${row.kind ?? "reference"} and must be defined through a <Subject N> using <Picture ${row.picture}>.`, picture: row.picture });
        if (row.kind && row.kind !== "explicit" && row.kind !== "style")
          issues.push(...identityIssues(row, standalone.text));
      } else
        issues.push({ code: "PICTURE_NOT_ASSOCIATED",
          message: `Picture ${row.picture} ("${row.label ?? row.assetId}") is in the manifest but no <Subject N> definition associates it with a subject.`, picture: row.picture });
      continue;
    }
    const owner = owners[0];
    if (!subjectUsage.includes(owner.subject))
      issues.push({ code: "PICTURE_NOT_USED",
        message: `Picture ${row.picture} is defined as Subject ${owner.subject} but that subject is never used in the description.`, picture: row.picture, subject: owner.subject });
    if (row.kind && row.kind !== "explicit" && row.kind !== "style")
      issues.push(...identityIssues(row, owner.text));
  }

  if (options.expectedManifest) {
    const expected = options.expectedManifest;
    const changed = expected.length !== manifest.length || expected.some((row, index) => {
      const actual = manifest[index];
      return !actual || row.picture !== actual.picture || row.assetId !== actual.assetId
        || (row.hash ?? null) !== (actual.hash ?? null);
    });
    if (changed)
      issues.push({ code: "REFERENCE_MANIFEST_CHANGED", message: "The ordered reference manifest or an image hash changed after compilation." });
  }

  if (options.window) {
    const submitted = new Set((options.window.images ?? []).map((value) => Number(value)));
    for (const row of manifest)
      if (!submitted.has(row.picture - 1))
        issues.push({ code: "REFERENCE_WINDOW_MISSING_SLOT", message: `The window does not submit image${row.picture} for Picture ${row.picture}.`, picture: row.picture });
    for (const value of submitted)
      if (!Number.isInteger(value) || value < 0 || value >= manifest.length)
        issues.push({ code: "REFERENCE_WINDOW_EXTRA_SLOT", message: `The window submits image index ${value}, outside the ${manifest.length}-picture manifest.` });
    if (options.fileSlots)
      for (const value of submitted)
        if (!options.fileSlots.includes(`image${Number(value) + 1}`))
          issues.push({ code: "REFERENCE_WINDOW_MISSING_SLOT", message: `The window cites image index ${value}, but no image${Number(value) + 1} file was submitted.` });
  }

  return {
    ok: issues.length === 0,
    sections, subjectDefinitions, pictureDefinitions, subjectUsage, pictureUsage, citations, issues, warnings,
    rawPrompt, rawPromptHash: sha256(rawPrompt),
    effectivePrompt, effectivePromptHash: sha256(effectivePrompt), normalization,
  };
}

/** The compact durable receipt. Raw and effective prompts stay separately addressable. */
export function nativePromptReceipt(analysis: NativePromptAnalysis, manifest: NativeManifestReference[],
  now = new Date().toISOString()): NativePromptContractReceipt {
  return {
    version: NATIVE_PROMPT_CONTRACT_VERSION,
    ok: analysis.ok,
    rawPromptHash: analysis.rawPromptHash,
    effectivePromptHash: analysis.effectivePromptHash,
    normalization: { changed: analysis.normalization.changed, changes: analysis.normalization.changes, diff: analysis.normalization.diff },
    manifest: manifest.map((row) => ({ picture: row.picture, assetId: row.assetId, ...(row.label ? { label: row.label } : {}),
      ...(row.kind ? { kind: row.kind } : {}), ...(row.key ? { key: row.key } : {}), ...(row.blockId ? { blockId: row.blockId } : {}), ...(row.hash ? { hash: row.hash } : {}) })),
    issues: analysis.issues,
    sections: analysis.sections,
    checkedAt: now,
  };
}
