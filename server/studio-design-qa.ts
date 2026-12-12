import type { StudioDesign } from "./studio-design.ts";

export type DesignFinding = {
  id: string;
  /** Blocking findings prevent the screenplay and any reference generation. */
  severity: "blocking" | "warning" | "info";
  category: "entity" | "anatomy" | "environment" | "fixture" | "spatial" | "prop" | "variant" | "policy" | "style" | "invention";
  requirement: string;
  evidence: string;
  finding: string;
  repair?: string;
  /** The relevant design JSON path, when the reviewer supplied one. */
  field?: string;
  /** The actual value at that path, captured during adjudication. */
  actualValue?: string;
  /** Deterministic/regression findings are confirmed; semantic findings are adjudicated. */
  adjudication?: "confirmed" | "unsupported" | "contradictory" | "advisory" | "unverified";
  originalSeverity?: "blocking" | "warning" | "info";
};

export type DesignReviewStep = {
  attempt: number;
  verdict: "pass" | "repair" | "block";
  reviewer: "deterministic+llm" | "unavailable";
  design: StudioDesign;
  findings: DesignFinding[];
  deterministic: DesignFinding[];
  regressions: DesignFinding[];
  /** Findings that were blocking in the previous step and are no longer present. */
  resolved: string[];
  checkedAt: string;
};

export type DesignQaReport = {
  status: "pass" | "warning" | "blocked";
  reviewer: "deterministic+llm" | "unavailable";
  /** Independent semantic validation actually ran and produced a verdict. */
  verification: "verified" | "unverified";
  attempts: number;
  /** The exact design the designer proposed before any repair. */
  proposed: StudioDesign;
  /** Every review/repair step, newest last. */
  history: DesignReviewStep[];
  /** Earlier history from a previous validation of the same persisted design. */
  previousHistory?: DesignReviewStep[];
  /** The final design: accepted, or rejected evidence when status is blocked. */
  finalDesign: StudioDesign;
  findings: DesignFinding[];
  deterministic: DesignFinding[];
  regressions: DesignFinding[];
  checkedAt: string;
  /** Present only when the design was repaired. */
  repaired?: boolean;
  error?: string;
};

export const DESIGN_QA_RUBRIC = `Validate the proposed structured production design against the COMPLETE original commission.
SCOPE: the design object contains only style, entities (physical identity/anatomy), settings (geography, zones, fixtures, variantOf, optionality), props (physical identity, critical/variantOf/optionality), constraints and dialogueFree. Do NOT require screenplay scenes, shot lists, duration targets, scene.cast bindings, camera plans, pipeline stage names, render settings, reference-execution instructions or operational/MCP instructions inside the design; those are downstream and are validated later. A commission sentence that describes story scenes or the production pipeline is not a design field. Never mark such a downstream detail as a blocking design omission.
Return ONLY one JSON object:
{"verdict":"pass"|"repair"|"block","findings":[{"id":"short-id","severity":"blocking"|"warning"|"info","category":"entity|anatomy|environment|fixture|spatial|prop|variant|policy|style|invention","requirement":"the exact commission requirement","evidence":"the exact commission words that establish it","field":"the relevant design field, e.g. entities[VELA-6].description","finding":"the actual omission or contradiction, not a speculation","repair":"the concrete correction the designer must make"}]}
BLOCKING requires ALL of these:
- an explicit mandatory requirement in the commission;
- exact commission evidence quoted in "evidence";
- the relevant design field named in "field";
- a genuine absence or contradiction in that field or record, not merely a formatting preference.
One finding is ONE requirement. Never combine a real omission with speculation, risk, style commentary or a second requirement. If two requirements are missing, return two findings.
Schema representation is not a contradiction:
- A detail present in ANY structured field of the relevant record (description, features, attributes, anatomy, materials, colors, geometry, layout, zones, fixtures) is PRESENT, not omitted. Do not block because it is not in "description" specifically.
- Adding a prop record for an object the commission explicitly describes is a valid schema choice, not an invention. Extra non-critical prop records for explicitly described objects are allowed. Block only if an object is invented, a required count is contradicted, or a story-critical identity is changed.
- A symmetric statement such as "two arms, each with three fingers" complies with "two arms with three fingers". Do not require disambiguation or treat symmetry as a contradiction.
- Separate fixture entries are valid when the canonical spatial relationships are preserved in the setting description, zones or fixture text. Do not require the bench, planter and fixture to be one combined list entry.
- Camera angles, lens choices, framing, acting, sound detail, palette nuance and harmless creative elaboration are not design defects.
NEVER block for: "might", "risks", "could confuse", "potentially", "if not handled", asset-management speculation, missing scene structure, missing pipeline stages, or a field-name preference. Those are warnings/info at most.
If the design preserves every explicit requirement, return verdict "pass" with no blocking findings.`;

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const norm = (value: string) => clean(value).toLowerCase().normalize("NFKD").replace(/[^\w\s]/g, " ");

/** Flatten every canonical field the designer produced, including structured fixtures/zones. */
export function designText(design: StudioDesign): string {
  return [
    design.style,
    ...design.entities.map((entity) => `${entity.key} ${entity.label} ${entity.kind} ${entity.description}${entity.variantOf ? ` variantOf ${entity.variantOf} ${entity.variation ?? ""}` : ""}${entity.optional ? " optional" : ""}`),
    ...design.settings.map((setting) => `${setting.key} ${setting.label} ${setting.description} areas ${setting.zones.join(" ")} fixtures ${(setting.fixtures ?? []).join(" ")}${setting.variantOf ? ` variantOf ${setting.variantOf} ${setting.variation ?? ""}` : ""}${setting.optional ? " optional" : ""}`),
    ...design.props.map((prop) => `${prop.key} ${prop.label} ${prop.description}${prop.critical ? " critical" : ""}${prop.variantOf ? ` variantOf ${prop.variantOf} ${prop.variation ?? ""}` : ""}${prop.optional ? " optional" : ""}`),
    design.constraints.join(" "),
    design.dialogueFree ? "no spoken dialogue no narration" : "",
  ].join(" \n ");
}

const STOP = new Set(["that", "this", "with", "from", "into", "over", "under", "their", "there", "which", "where", "while", "then", "than", "have", "has", "are", "was", "were", "will", "must", "should", "same", "each", "every", "single", "small", "long", "short", "real", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "approximately", "explicitly", "canonical", "production", "design", "scene", "shot"]);
const contentWords = (value: string) => [...new Set(norm(value).split(/\s+/).filter((word) => word.length >= 4 && !STOP.has(word)))];
const TOKEN_SYNONYMS: Record<string, string> = {
  workbench: "bench", benches: "bench", pot: "planter", pots: "planter", unit: "fixture", units: "fixture",
  spout: "nozzle", spouts: "nozzle", caster: "wheel", casters: "wheel", band: "stripe", bands: "stripe",
  cylinder: "capsule", cylinders: "capsule", dispenser: "dispensing", dispense: "dispensing", dispensed: "dispensing",
  colored: "color", coloured: "color", colours: "color", colors: "color", fingered: "finger", fingers: "finger",
  arms: "arm", limbs: "limb", wheels: "wheel", nozzles: "nozzle", fixtures: "fixture", zones: "zone",
  materials: "material", positioned: "position", positions: "position", located: "location", locations: "location",
};
const canonicalToken = (value: string) => {
  let word = value.toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (TOKEN_SYNONYMS[word]) return TOKEN_SYNONYMS[word];
  if (word.length > 5 && word.endsWith("ing")) word = word.slice(0, -3);
  else if (word.length > 4 && word.endsWith("ed")) word = word.slice(0, -2);
  else if (word.length > 4 && word.endsWith("es")) word = word.slice(0, -2);
  else if (word.length > 3 && word.endsWith("s")) word = word.slice(0, -1);
  return TOKEN_SYNONYMS[word] ?? word;
};
const canonicalWords = (value: string) => [...new Set(contentWords(value).map(canonicalToken))];

const NUMBER_WORDS: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };
type FixtureFact = { raw: string; head: string; modifiers: Set<string>; positions: Set<string>; attributes: Map<string, string> };
const FIXTURE_HEADS = new Set(["fixture", "bench", "workbench", "planter", "pot", "window", "door", "panel", "beacon", "aisle", "roof", "wall", "stool", "counter", "socket", "nozzle", "rail", "shelf", "table"]);
const POSITION_WORDS = new Set(["left", "right", "north", "south", "east", "west", "central", "aisle", "wall", "bench", "end", "surface", "base", "side", "front", "back"]);
function parseFixture(raw: string): FixtureFact {
  let text = ` ${norm(raw)} `;
  const positions = new Set<string>();
  for (const match of text.matchAll(/\(([^)]*)\)/g)) {
    for (const word of canonicalWords(match[1])) if (POSITION_WORDS.has(word)) positions.add(word);
    text = text.replace(match[0], " ");
  }
  for (const match of text.matchAll(/\b(?:at|on|near|along|across from|beside)\s+(?:the\s+)?([a-z0-9 ]{2,40})/g)) {
    for (const word of canonicalWords(match[1])) if (POSITION_WORDS.has(word)) positions.add(word);
  }
  const attributes = new Map<string, string>();
  for (const match of text.matchAll(/\b(?:with|containing|including)\s+(one|two|three|four|five|6|7|8|9|10|\d+)\s+(?:narrow\s+|small\s+|round\s+)?([a-z-]+)/g))
    attributes.set(canonicalToken(match[2]), NUMBER_WORDS[match[1]] ?? match[1]);
  text = text.replace(/\b(?:with|containing|including)\s+(?:one|two|three|four|five|6|7|8|9|10|\d+)\s+(?:narrow\s+|small\s+|round\s+)?[a-z-]+/g, " ");
  const words = canonicalWords(text).filter((word) => !POSITION_WORDS.has(word) && !["small", "round", "long", "large", "narrow", "short", "the"].includes(word));
  const heads = words.filter((word) => FIXTURE_HEADS.has(word));
  const head = heads.at(-1) ?? words.at(-1) ?? "";
  const modifiers = new Set(words.filter((word) => word !== head && !FIXTURE_HEADS.has(word)));
  return { raw, head, modifiers, positions, attributes };
}
const sameFixtureIdentity = (a: FixtureFact, b: FixtureFact) => {
  if (!a.head || a.head !== b.head) return false;
  if (!a.modifiers.size || !b.modifiers.size) return true;
  const [small, large] = a.modifiers.size <= b.modifiers.size ? [a.modifiers, b.modifiers] : [b.modifiers, a.modifiers];
  return [...small].every((word) => large.has(word)) || [...a.modifiers].some((word) => b.modifiers.has(word));
};
const positionConflict = (a: FixtureFact, b: FixtureFact) => {
  const axes = ["left", "right", "north", "south", "east", "west"];
  const aAxis = axes.find((axis) => a.positions.has(axis));
  const bAxis = axes.find((axis) => b.positions.has(axis));
  return Boolean(aAxis && bAxis && aAxis !== bAxis);
};
function fixtureRegressionFindings(before: string[], after: string[], key: string): DesignFinding[] {
  const findings: DesignFinding[] = [];
  const current = after.map(parseFixture);
  for (const previousRaw of before) {
    const previous = parseFixture(previousRaw);
    const candidates = current.filter((row) => sameFixtureIdentity(previous, row));
    if (!candidates.length) {
      findings.push({ id: `regression-fixtures-${key}-${previous.head || previousRaw}`, severity: "blocking", category: "fixture",
        requirement: `${key} keeps ${previousRaw}`, evidence: previousRaw, finding: `The repair removed fixture ${previousRaw}.`, repair: `Restore ${previousRaw}.` });
      continue;
    }
    const samePosition = candidates.find((row) => !positionConflict(previous, row) && [...previous.positions].every((word) => row.positions.has(word)));
    const match = samePosition ?? candidates.sort((a, b) => (a.positions.size - b.positions.size))[0];
    if (positionConflict(previous, match)) {
      findings.push({ id: `regression-fixture-position-${key}-${previous.head}`, severity: "blocking", category: "spatial",
        requirement: `${previousRaw} keeps its position`, evidence: [...previous.positions].join(" "), finding: `The repair changed the position to ${[...match.positions].join(" ") || "none"}.`, repair: `Restore the original position ${[...previous.positions].join(" ")}.` });
    } else if (previous.positions.size && !match.positions.size) {
      findings.push({ id: `regression-fixture-position-${key}-${previous.head}`, severity: "blocking", category: "spatial",
        requirement: `${previousRaw} keeps its position`, evidence: [...previous.positions].join(" "), finding: `The repair removed the fixture position.`, repair: `Restore ${[...previous.positions].join(" ")}.` });
    }
    for (const [attribute, value] of previous.attributes) {
      const next = match.attributes.get(attribute);
      if (next === undefined) findings.push({ id: `regression-fixture-attribute-${key}-${previous.head}-${attribute}`, severity: "blocking", category: "fixture",
        requirement: `${previousRaw} keeps ${value} ${attribute}`, evidence: previousRaw, finding: `The repair removed ${value} ${attribute}.`, repair: `Restore ${value} ${attribute}.` });
      else if (next !== value) findings.push({ id: `regression-fixture-attribute-${key}-${previous.head}-${attribute}`, severity: "blocking", category: "fixture",
        requirement: `${previousRaw} keeps ${value} ${attribute}`, evidence: previousRaw, finding: `The repair changed ${attribute} from ${value} to ${next}.`, repair: `Restore ${value} ${attribute}.` });
    }
  }
  return findings;
}
const sentenceWith = (brief: string, term: string) => {
  const sentence = clean(brief).split(/(?<=[.!?;])\s+/).find((row) => row.toLowerCase().includes(term.toLowerCase()));
  return sentence ? sentence.slice(0, 500) : clean(brief).slice(0, 500);
};
const finding = (id: string, category: DesignFinding["category"], requirement: string, evidence: string, detail: string, repair: string): DesignFinding => ({
  id, severity: "blocking", category, requirement, evidence, finding: detail, repair,
});

/** Deterministic coverage catches explicit requirements even when the reviewer model is weak or
 *  unavailable. It is intentionally conservative and only checks language present in the commission. */
export function deterministicDesignFindings(brief: string, design: StudioDesign): DesignFinding[] {
  const findings: DesignFinding[] = [];
  const all = norm(designText(design));
  const briefText = clean(brief);

  // Explicit fixture positions and spatial relationships. Inspect the canonical setting
  // description and fixtures, not a variant's paraphrase and not a bare zone name: "North Wall
  // Bench Area" does not say that the workbench actually stands on the north wall.
  const canonicalSettingsText = design.settings.filter((setting) => !setting.variantOf)
    .map((setting) => `${setting.description} ${(setting.fixtures ?? []).join(" ")}`).join(" ");
  const canonicalWithZones = design.settings.filter((setting) => !setting.variantOf)
    .map((setting) => `${setting.description} ${(setting.zones ?? []).join(" ")} ${(setting.fixtures ?? []).join(" ")}`).join(" ");
  for (const [id, requirement, evidenceTerm, pattern, haystack] of [
    ["fixture-north-wall", "the long oak workbench is on the north wall", "north wall", /(?:(?:workbench|bench)[\s\S]{0,120}north|north[\s\S]{0,120}(?:workbench|bench))/i, canonicalSettingsText],
    ["fixture-left-end", "the planter is at the left end of the workbench", "left end", /(?:(?:planter)[\s\S]{0,120}left|left[\s\S]{0,120}(?:planter))/i, canonicalSettingsText],
    ["fixture-right-end", "the brass water fixture is at the right end of the workbench", "right end", /(?:(?:brass|dispens|fixture)[\s\S]{0,120}right|right[\s\S]{0,120}(?:brass|dispens|fixture))/i, canonicalSettingsText],
    ["fixture-nozzle", "the brass dispensing fixture has one nozzle", "nozzle", /\bnozzle\b/i, canonicalSettingsText],
    ["fixture-aisle", "a central stone aisle separates the bench from the rest", "central stone aisle", /\bcentral\s+(?:stone\s+)?aisle\b/i, canonicalWithZones],
    ["fixture-spatial", "the fixtures keep their explicit spatial relationships", "spatial", /\b(?:spatial|positions?|beside|between|across from|left of|right of)\b/i, canonicalSettingsText],
  ] as const) {
    if (!norm(briefText).includes(norm(evidenceTerm))) continue;
    if (pattern.test(haystack)) continue;
    findings.push(finding(id, "spatial", requirement, sentenceWith(briefText, evidenceTerm),
      `The canonical environment does not state "${evidenceTerm}".`, `Add the explicit ${requirement} to the canonical environment description or fixtures.`));
  }

  // Important counts stated in the commission.
  for (const [id, pattern, words, requirement] of [
    ["count-nozzle", /one\s+nozzle/i, ["one nozzle", "1 nozzle", "single nozzle"], "the fixture has one nozzle"],
    ["count-stripe", /one\s+narrow\s+white\s+stripe/i, ["one narrow white stripe", "single narrow white stripe"], "the robot shell has one narrow white stripe"],
    ["count-wheels", /three\s+(?:small\s+)?black\s+rubber\s+wheels/i, ["three small black rubber wheels", "three wheels", "3 wheels"], "the robot has three small black rubber wheels"],
    ["count-fingers", /three\s+fingers/i, ["three fingers", "3 fingers", "three-finger"], "each robot arm has three fingers"],
    ["count-limbs", /four\s+(?:natural\s+)?limbs/i, ["four natural limbs", "four limbs", "4 limbs"], "the frog has four natural limbs"],
  ] as const) {
    if (!pattern.test(briefText)) continue;
    if (words.some((word) => all.includes(norm(word)))) continue;
    findings.push(finding(id, "spatial", requirement, sentenceWith(briefText, words[0].split(" ")[0]),
      `The design does not preserve the explicit count "${words[0]}".`, `Restore "${words[0]}" exactly.`));
  }

  // Story-critical props and their flag.
  for (const match of briefText.matchAll(/story-critical prop\s+([A-Z][A-Z0-9_]+)([^.;]*)/gi)) {
    const key = match[1].toUpperCase();
    const evidence = clean(match[0]).slice(0, 500);
    const prop = design.props.find((row) => row.key === key || row.label.toUpperCase().replace(/[^A-Z0-9]+/g, "_") === key);
    if (!prop) findings.push(finding(`critical-prop-${key}`, "prop", `${key} is a story-critical prop`, evidence,
      `${key} is missing from the design props.`, `Add ${key} with the exact commission description and set critical:true.`));
    else if (!prop.critical) findings.push(finding(`critical-flag-${key}`, "prop", `${key} must be marked critical`, evidence,
      `${key} is present but critical is not true.`, `Set ${key}.critical = true.`));
    const coverage = contentWords(match[2]);
    const missing = coverage.filter((word) => !norm(prop?.description ?? "").includes(word) && !norm(prop?.label ?? "").includes(word));
    if (prop && coverage.length >= 3 && missing.length > Math.ceil(coverage.length * 0.35))
      findings.push(finding(`critical-detail-${key}`, "prop", `${key} keeps its explicit physical description`, evidence,
        `The ${key} description omits: ${missing.slice(0, 10).join(", ")}.`, `Restore the missing ${key} attributes from the commission.`));
  }

  // Optional variant declaration.
  for (const match of briefText.matchAll(/(optional\s+)?visual\s+environment\s+variant\s+([A-Z][A-Z0-9_]+)\s*,?\s*variantOf\s+([A-Z][A-Z0-9_]+)/gi)) {
    const optional = Boolean(match[1]);
    const key = match[2].toUpperCase();
    const parent = match[3].toUpperCase();
    const evidence = clean(match[0]).slice(0, 500);
    const setting = design.settings.find((row) => row.key === key);
    if (!setting) findings.push(finding(`variant-missing-${key}`, "variant", `${key} is a declared environment variant of ${parent}`, evidence,
      `${key} is missing.`, `Add ${key} with variantOf ${parent} and the exact variation.`));
    else {
      if ((setting.variantOf ?? "").toUpperCase() !== parent)
        findings.push(finding(`variant-parent-${key}`, "variant", `${key} derives from ${parent}`, evidence,
          `${key}.variantOf is ${setting.variantOf ?? "missing"}.`, `Set ${key}.variantOf = ${parent}.`));
      if (optional && setting.optional !== true)
        findings.push(finding(`variant-optional-${key}`, "variant", `${key} is optional`, evidence,
          `${key} is not marked optional.`, `Set ${key}.optional = true.`));
    }
  }

  // Dialogue, narration and text policy.
  if (/\bno spoken dialogue\b/i.test(briefText) && !(design.dialogueFree && design.constraints.some((row) => /no (?:spoken )?dialogue/i.test(row))))
    findings.push(finding("policy-dialogue", "policy", "no spoken dialogue", sentenceWith(briefText, "no spoken dialogue"),
      "The design does not declare a dialogue-free production with a no-dialogue constraint.", "Set dialogueFree:true and add the no-spoken-dialogue constraint."));
  for (const [id, pattern, requirement] of [
    ["policy-narration", /\bno narration\b/i, "no narration"],
    ["policy-text", /\bno text(?: or logos)?\b/i, "no text or logos"],
  ] as const) {
    if (!pattern.test(briefText)) continue;
    const covered = id === "policy-text"
      ? design.constraints.some((row) => /no text/i.test(row)) && design.constraints.some((row) => /no logos?/i.test(row))
      : design.constraints.some((row) => norm(row).includes(norm(requirement)));
    if (covered) continue;
    findings.push(finding(id, "policy", requirement, sentenceWith(briefText, requirement), `The design constraints omit "${requirement}".`, `Add "${requirement}" to constraints.`));
  }

  // Explicitly named characters and their attribute coverage.
  for (const match of briefText.matchAll(/(?:canonical characters:\s*)?([A-Z][A-Z0-9-]{2,})\s+is\s+([^.;]+)/g)) {
    const label = match[1].toUpperCase();
    if (["STORY", "SCENE", "CANONICAL", "THE", "A"].includes(label)) continue;
    const evidence = clean(match[0]).slice(0, 500);
    const entity = design.entities.find((row) => row.key === label.replace(/-/g, "_") || row.label.toUpperCase() === label);
    if (!entity) findings.push(finding(`entity-${label}`, "entity", `${label} is an explicit canonical character`, evidence,
      `${label} is missing from the design entities.`, `Add ${label} with the exact commission description and anatomy.`));
    else {
      const coverage = contentWords(match[2]).filter((word) => !/^(palm|sized|non|humanoid|human|real|bright|small|round|short)$/.test(word));
      const missing = coverage.filter((word) => !norm(entity.description).includes(word));
      if (coverage.length >= 4 && missing.length > Math.ceil(coverage.length * 0.35))
        findings.push(finding(`entity-detail-${label}`, "anatomy", `${label} keeps every explicit physical attribute`, evidence,
          `The ${label} description omits: ${missing.slice(0, 12).join(", ")}.`, `Restore the missing ${label} attributes from the commission.`));
    }
  }

  return findings;
}

/** Compact prompt for the reviewer model. Deterministic findings are supplied as evidence to
 *  verify and extend, not as a substitute for reading the commission. */
export function designQaPrompt(brief: string, design: StudioDesign, deterministic: DesignFinding[]): string {
  return [
    `COMMISSION:\n${brief}`,
    "",
    `PROPOSED PRODUCTION DESIGN:\n${JSON.stringify(design, null, 2)}`,
    "",
    `DETERMINISTIC COVERAGE FINDINGS (verify and add anything they miss; do not accept a false pass):\n${JSON.stringify(deterministic, null, 2)}`,
    "",
    DESIGN_QA_RUBRIC,
  ].join("\n");
}

export function parseDesignQa(text: string): { verdict: "pass" | "repair" | "block"; findings: DesignFinding[] } {
  const body = String(text ?? "").replace(/```[\s\S]*?```/g, (match) => match.replace(/```(?:json)?/gi, "")).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return { verdict: "block", findings: [] };
  try {
    const raw = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
    const rows = Array.isArray(raw.findings) ? raw.findings : [];
    const findings = rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object").map((row, index) => ({
      id: String(row.id ?? `llm-${index + 1}`), severity: (row.severity === "blocking" || row.severity === "warning" || row.severity === "info" ? row.severity : "warning") as DesignFinding["severity"],
      category: String(row.category ?? "style") as DesignFinding["category"], requirement: String(row.requirement ?? ""),
      evidence: String(row.evidence ?? ""), finding: String(row.finding ?? ""),
      ...(row.field ? { field: String(row.field) } : {}), ...(row.repair ? { repair: String(row.repair) } : {}),
    })).filter((row) => row.finding || row.requirement).slice(0, 40);
    const verdict = raw.verdict === "pass" || raw.verdict === "repair" || raw.verdict === "block" ? raw.verdict : "repair";
    return { verdict, findings };
  } catch { return { verdict: "block", findings: [] }; }
}

export function mergeDesignFindings(...lists: DesignFinding[][]): DesignFinding[] {
  const seen = new Set<string>();
  const out: DesignFinding[] = [];
  for (const list of lists) for (const row of list) {
    const key = row.id ? `id:${row.id}` : `${row.category}:${norm(row.requirement)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/** A repair must not restore one attribute while removing another. This compares the previous
 *  accepted facts (keys, flags, fixtures, mandatory commission words) with the repaired design. */
export function designRegressionFindings(before: StudioDesign, after: StudioDesign, brief: string): DesignFinding[] {
  const findings: DesignFinding[] = [];
  const briefWords = new Set(canonicalWords(brief));
  const IGNORE = new Set(["color", "colour", "appear", "feature", "include", "surface", "texture", "position", "locate", "via", "visible", "slight", "slightly"]);
  const keyed = (rows: Array<{ key: string; label: string; description: string }>) => new Map(rows.map((row) => [row.key, row]));
  const check = (kind: "entity" | "setting" | "prop", previous: Array<{ key: string; label: string; description: string }>, next: Array<{ key: string; label: string; description: string }>) => {
    const now = keyed(next);
    const category = kind === "setting" ? "environment" as const : kind === "entity" ? "entity" as const : "prop" as const;
    for (const row of previous) {
      const current = now.get(row.key);
      if (!current) {
        findings.push({ id: `regression-missing-${kind}-${row.key}`, severity: "blocking", category,
          requirement: `${row.label} remains in the design`, evidence: row.description.slice(0, 300), finding: `The repair removed ${kind} ${row.key}.`, repair: `Restore ${row.label} with its previous description and metadata.` });
        continue;
      }
      const previousWords = canonicalWords(row.description).filter((word) => briefWords.has(word) && !IGNORE.has(word));
      const afterWords = new Set(canonicalWords(current.description));
      const missing = previousWords.filter((word) => !afterWords.has(word));
      if (missing.length)
        findings.push({ id: `regression-${kind}-${row.key}`, severity: "blocking", category: kind === "entity" ? "anatomy" : category,
          requirement: `${row.label} keeps every previously correct commission attribute`, evidence: row.description.slice(0, 400),
          finding: `The repair removed: ${missing.slice(0, 12).join(", ")}.`, repair: `Restore the missing ${row.label} attributes without dropping the repair.` });
    }
  };
  check("entity", before.entities, after.entities);
  check("setting", before.settings as any, after.settings as any);
  check("prop", before.props as any, after.props as any);

  const beforeSettings = keyed(before.settings as any); const afterSettings = keyed(after.settings as any);
  for (const [key, row] of beforeSettings) {
    const current = afterSettings.get(key);
    if (!current) continue;
    const previous = row as unknown as StudioDesign["settings"][number];
    const next = current as unknown as StudioDesign["settings"][number];
    if (previous.variantOf && next.variantOf !== previous.variantOf)
      findings.push({ id: `regression-variantOf-${key}`, severity: "blocking", category: "variant", requirement: `${key} keeps its variant parent ${previous.variantOf}`, evidence: previous.variantOf, finding: `The repair changed variantOf to ${next.variantOf ?? "missing"}.`, repair: `Restore variantOf ${previous.variantOf}.` });
    if (previous.optional && !next.optional)
      findings.push({ id: `regression-optional-${key}`, severity: "blocking", category: "variant", requirement: `${key} remains optional`, evidence: "optional variant", finding: "The repair removed optionality.", repair: `Set ${key}.optional = true.` });
    findings.push(...fixtureRegressionFindings(previous.fixtures ?? [], next.fixtures ?? [], key));

    // Zones are identities too, but a rephrasing that keeps the same position/axis is not a loss.
    const afterZones = (next.zones ?? []).map((zone) => ({ raw: zone, tokens: new Set(canonicalWords(zone)) }));
    for (const zone of previous.zones ?? []) {
      const tokens = canonicalWords(zone);
      const axis = ["left", "right", "north", "south", "east", "west"].find((word) => tokens.includes(word));
      const covered = axis
        ? afterZones.some((row) => row.tokens.has(axis))
        : afterZones.some((row) => tokens.some((token) => token.length > 3 && row.tokens.has(token)));
      if (covered) continue;
      findings.push({ id: `regression-zone-${key}-${zone}`, severity: "blocking", category: "spatial",
        requirement: `${key} keeps the zone ${zone}`, evidence: zone, finding: `The repair removed or changed zone ${zone}.`, repair: `Restore the zone ${zone} or an equivalent zone with the same position.` });
    }
  }
  const beforeProps = keyed(before.props as any); const afterProps = keyed(after.props as any);
  for (const [key, row] of beforeProps) {
    const current = afterProps.get(key);
    if (current && (row as any).critical && !(current as any).critical)
      findings.push({ id: `regression-critical-${key}`, severity: "blocking", category: "prop", requirement: `${key} remains story-critical`, evidence: "critical prop", finding: "The repair removed the critical flag.", repair: `Set ${key}.critical = true.` });
  }
  const policy = (value: string) => {
    if (/no (?:spoken )?dialogue/i.test(value)) return "dialogue";
    if (/no narration/i.test(value)) return "narration";
    if (/no text/i.test(value)) return "text";
    if (/no logos?/i.test(value)) return "logo";
    return "";
  };
  for (const constraint of before.constraints) {
    const key = policy(constraint);
    if (key) {
      const covered = after.constraints.some((row) => policy(row) === key || (key === "text" && /no text/i.test(row)) || (key === "logo" && /no logos?/i.test(row)));
      if (!covered) findings.push({ id: `regression-policy-${key}`, severity: "blocking", category: "policy", requirement: constraint, evidence: constraint, finding: "The repair removed a mandatory policy constraint.", repair: `Restore "${constraint}".` });
      continue;
    }
    const tokens = canonicalWords(constraint);
    if (!tokens.length) continue;
    const covered = after.constraints.some((row) => {
      const afterTokens = new Set(canonicalWords(row));
      return tokens.filter((token) => afterTokens.has(token)).length >= Math.ceil(tokens.length * 0.5);
    });
    if (!covered) findings.push({ id: `regression-policy-${constraint.slice(0, 20)}`, severity: "blocking", category: "policy", requirement: constraint, evidence: constraint, finding: "The repair removed or contradicted a mandatory constraint.", repair: `Restore "${constraint}".` });
  }
  return findings;
}
const REASONING_MARKERS = ["let's", "wait", "actually", "i think", "re-evaluate", "what is missing", "the previous finding", "okay", "however", "in conclusion", "looking closer", "on second thought"];
const isReasoningDump = (value: string) => {
  const text = String(value ?? "").toLowerCase();
  if (text.length > 700) return true;
  const hits = REASONING_MARKERS.filter((marker) => text.includes(marker)).length;
  const sentences = text.split(/[.!?]+/).filter((row) => row.trim().length > 20).length;
  return hits >= 3 || (hits >= 1 && sentences >= 6);
};
export function designFieldValue(design: StudioDesign, field: string): { found: boolean; value?: string } {
  const path = String(field ?? "").replace(/^design\./, "").trim();
  if (!path) return { found: false };
  if (path === "style") return design.style ? { found: true, value: design.style } : { found: false };
  if (path === "constraints") return { found: true, value: design.constraints.join(" " ) };
  const match = /^(entities|settings|props)\[([^\]]+)\]\.([A-Za-z0-9_]+)$/.exec(path);
  if (!match) return { found: false };
  const rows = design[match[1] as "entities" | "settings" | "props"] as Array<Record<string, unknown>>;
  const wanted = match[2].toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const row = rows.find((item) => String(item.key ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_") === wanted
    || String(item.label ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_") === wanted);
  if (!row) return { found: false };
  const value = row[match[3]];
  if (value === undefined || value === null) return { found: true, value: "" };
  return { found: true, value: Array.isArray(value) ? value.join(", ") : String(value) };
}
export type FindingAdjudicator = (input: { finding: DesignFinding; actualValue: string; commission: string }) => Promise<"confirmed" | "unsupported" | "unverified">;

/** The model's severity label is not authoritative. A blocking semantic finding must name a real
 *  design field, quote commission evidence, and actually be absent/contradicted there. Reasoning
 *  dumps, satisfied requirements and speculative concerns are downgraded; only confirmed defects
 *  remain blocking. Deterministic and regression findings are already evidence-backed. */
export async function adjudicateDesignFindings(input: {
  design: StudioDesign;
  brief: string;
  findings: DesignFinding[];
  deterministicIds?: Set<string>;
  adjudicate?: FindingAdjudicator;
  maxAdjudications?: number;
}): Promise<DesignFinding[]> {
  const out: DesignFinding[] = [];
  let adjudications = 0;
  const briefCanonical = new Set(canonicalWords(input.brief));
  for (const row of input.findings) {
    const originalSeverity = row.severity;
    // A persisted regression finding may be stale: re-check fixture enrichment against the
    // current design before treating it as confirmed. Enrichment is not removal.
    const fixtureRegression = row.id.startsWith("regression-fixtures-");
    const currentFix = fixtureRegression
      ? fixtureRegressionFindings([row.evidence], input.design.settings.flatMap((setting) => setting.fixtures ?? []), "recheck")
      : [];
    if (fixtureRegression && !currentFix.length) {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "contradictory", finding: `${row.finding.slice(0, 280)} [the current design contains this fixture, possibly enriched]` });
      continue;
    }
    const deterministic = input.deterministicIds?.has(row.id) || row.id.startsWith("regression-");
    if (deterministic || row.severity !== "blocking") {
      out.push({ ...row, originalSeverity, ...(deterministic ? { adjudication: "confirmed" as const } : {}) });
      continue;
    }
    if (isReasoningDump(`${row.finding} ${row.requirement}`)) {
      out.push({ ...row, severity: "info", originalSeverity, adjudication: "advisory", finding: `${row.finding.slice(0, 280)} [reasoning dump rejected as a blocking finding]` });
      continue;
    }
    if (!row.field) {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "unverified", finding: `${row.finding.slice(0, 280)} [no design field was supplied]` });
      continue;
    }
    const actual = designFieldValue(input.design, row.field);
    if (!actual.found) {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "unverified", actualValue: "", finding: `${row.finding.slice(0, 280)} [the cited design field does not exist]` });
      continue;
    }
    const evidenceTokens = canonicalWords(row.evidence).filter((word) => briefCanonical.has(word));
    const evidenceCoverage = evidenceTokens.length ? evidenceTokens.filter((word) => canonicalWords(input.brief).includes(word)).length / evidenceTokens.length : 0;
    if (!row.evidence.trim() || evidenceCoverage < 0.6) {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "unsupported", actualValue: actual.value ?? "", finding: `${row.finding.slice(0, 280)} [the commission evidence could not be verified]` });
      continue;
    }
    const requirementTokens = canonicalWords(`${row.requirement} ${row.finding}`).filter((word) => !["missing", "omitted", "absent", "design", "commission"].includes(word));
    const actualTokens = new Set(canonicalWords(actual.value ?? ""));
    const covered = requirementTokens.length ? requirementTokens.filter((word) => actualTokens.has(word)).length / requirementTokens.length : 0;
    const acknowledges = /\b(present|complies|works|technically passes|has it|is there|satisfied|matches|okay)\b/i.test(row.finding);
    if (covered >= 0.8 || (acknowledges && covered >= 0.45)) {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "contradictory", actualValue: actual.value ?? "", finding: `${row.finding.slice(0, 280)} [the cited design field already satisfies this requirement]` });
      continue;
    }
    if (covered <= 0.2) {
      out.push({ ...row, severity: "blocking", originalSeverity, adjudication: "confirmed", actualValue: actual.value ?? "" });
      continue;
    }
    if (!input.adjudicate || adjudications >= (input.maxAdjudications ?? 6)) {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "unverified", actualValue: actual.value ?? "", finding: `${row.finding.slice(0, 280)} [independent adjudication unavailable]` });
      continue;
    }
    adjudications += 1;
    try {
      const status = await input.adjudicate({ finding: row, actualValue: actual.value ?? "", commission: input.brief });
      out.push(status === "confirmed"
        ? { ...row, severity: "blocking", originalSeverity, adjudication: "confirmed", actualValue: actual.value ?? "" }
        : { ...row, severity: status === "unsupported" ? "info" : "warning", originalSeverity, adjudication: status, actualValue: actual.value ?? "" });
    } catch {
      out.push({ ...row, severity: "warning", originalSeverity, adjudication: "unverified", actualValue: actual.value ?? "", finding: `${row.finding.slice(0, 280)} [adjudicator unavailable]` });
    }
  }
  return out;
}

export function blockingDesignFindings(findings: DesignFinding[]): DesignFinding[] {
  return findings.filter((row) => row.severity === "blocking");
}

export function designRepairPrompt(brief: string, design: StudioDesign, findings: DesignFinding[]): string {
  return [
    `COMMISSION:\n${brief}`,
    "",
    `CURRENT PRODUCTION DESIGN:\n${JSON.stringify(design, null, 2)}`,
    "",
    `BLOCKING REVIEW FINDINGS:\n${JSON.stringify(findings, null, 2)}`,
    "",
    "Return the COMPLETE corrected production design JSON in the same shape. Apply every blocking repair exactly. PRESERVE every attribute, key, fixture, zone, critical flag, optional flag and variant parent that is not named in a finding; do not rewrite correct descriptions or drop existing detail. Do not add requirements that are not in the commission. Keep the same keys unless a finding explicitly requires a new one.",
  ].join("\n");
}

export type DesignPatch = { path: string; value: unknown };

/** Targeted patches for findings with an unambiguous structured correction. Everything else is
 *  left byte-for-byte untouched. */
export function deterministicDesignPatches(design: StudioDesign, findings: DesignFinding[]): { design: StudioDesign; covered: Set<string> } {
  const next = JSON.parse(JSON.stringify(design)) as StudioDesign;
  const covered = new Set<string>();
  for (const row of findings) {
    const variant = /^variant-parent-(.+)$/.exec(row.id);
    if (variant) {
      const key = variant[1];
      const parent = /([A-Z][A-Z0-9_]{3,})/.exec(row.requirement.replace(key, ""))?.[1]
        ?? /([A-Z][A-Z0-9_]{3,})/.exec(row.evidence.replace(key, ""))?.[1];
      const setting = next.settings.find((item) => item.key === key);
      if (setting && parent) { setting.variantOf = parent; covered.add(row.id); }
    }
    if (/^variant-optional-/.test(row.id) || /^regression-optional-/.test(row.id)) {
      const key = row.id.replace(/^variant-optional-|^regression-optional-/, "");
      const setting = next.settings.find((item) => item.key === key);
      if (setting) { setting.optional = true; covered.add(row.id); }
    }
    if (/^critical-flag-/.test(row.id) || /^regression-critical-/.test(row.id)) {
      const key = row.id.replace(/^critical-flag-|^regression-critical-/, "");
      const prop = next.props.find((item) => item.key === key);
      if (prop) { prop.critical = true; covered.add(row.id); }
    }
  }
  return { design: next, covered };
}

export function designPatchPrompt(brief: string, design: StudioDesign, findings: DesignFinding[]): string {
  return [
    `COMMISSION:\n${brief}`,
    "",
    `CURRENT DESIGN:\n${JSON.stringify(design, null, 2)}`,
    "",
    `CONFIRMED FINDINGS:\n${JSON.stringify(findings, null, 2)}`,
    "",
    "Return ONLY one JSON object: {\"patches\":[{\"path\":\"settings[GREENHOUSE].fixtures\",\"value\":[...]}]}. Patch ONLY the fields required by the confirmed findings. Preserve every other field exactly. Allowed paths: style, constraints, entities[KEY].description, settings[KEY].description|fixtures|zones|variantOf|optional, props[KEY].description|critical|optional. No markdown, no commentary.",
  ].join("\n");
}

export function parseDesignPatches(text: string): DesignPatch[] {
  const body = String(text ?? "").replace(/```[\s\S]*?```/g, (match) => match.replace(/```(?:json)?/gi, "")).trim();
  const start = body.indexOf("{"); const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  try {
    const raw = JSON.parse(body.slice(start, end + 1)) as { patches?: unknown };
    return (Array.isArray(raw.patches) ? raw.patches : []).filter((row): row is DesignPatch => !!row && typeof row === "object"
      && typeof (row as DesignPatch).path === "string" && "value" in (row as DesignPatch)).slice(0, 20);
  } catch { return []; }
}

export function applyDesignPatches(design: StudioDesign, patches: DesignPatch[]): StudioDesign {
  const next = JSON.parse(JSON.stringify(design)) as StudioDesign;
  for (const patch of patches) {
    const match = /^(entities|settings|props)\[([^\]]+)\]\.([A-Za-z0-9_]+)$/.exec(patch.path);
    if (match) {
      const rows = next[match[1] as "entities" | "settings" | "props"] as Array<Record<string, unknown>>;
      const wanted = match[2].toUpperCase().replace(/[^A-Z0-9]+/g, "_");
      const row = rows.find((item) => String(item.key ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_") === wanted);
      if (!row) throw new Error(`Unknown design path ${patch.path}`);
      row[match[3]] = patch.value;
      continue;
    }
    if (patch.path === "style" && typeof patch.value === "string") { next.style = patch.value; continue; }
    if (patch.path === "constraints" && Array.isArray(patch.value)) { next.constraints = patch.value.map(String); continue; }
    throw new Error(`Unsupported design patch path ${patch.path}`);
  }
  return next;
}
