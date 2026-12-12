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
};

export type DesignQaReport = {
  status: "pass" | "warning" | "blocked";
  reviewer: "deterministic" | "deterministic+llm";
  attempts: number;
  findings: DesignFinding[];
  deterministic: DesignFinding[];
  checkedAt: string;
  /** Present only when the design was repaired. */
  repaired?: boolean;
};

export const DESIGN_QA_RUBRIC = `Validate the proposed structured production design against the COMPLETE original commission.
SCOPE: the design object contains only style, entities (physical identity/anatomy), settings (geography, zones, fixtures, variantOf, optionality), props (physical identity, critical/variantOf/optionality), constraints and dialogueFree. Do NOT require screenplay scenes, shot lists, duration targets, scene.cast bindings, camera plans, pipeline stage names, render settings, reference-execution instructions or operational/MCP instructions inside the design; those are downstream and are validated later. A commission sentence that describes story scenes or the production pipeline is not a design field. Never mark such a downstream detail as a blocking design omission.
Return ONLY one JSON object:
{"verdict":"pass"|"repair"|"block","findings":[{"id":"short-id","severity":"blocking"|"warning"|"info","category":"entity|anatomy|environment|fixture|spatial|prop|variant|policy|style|invention","requirement":"the exact commission requirement","evidence":"the commission words that establish it","finding":"what the design omits, contradicts, invents or gets wrong","repair":"the concrete correction the designer must make"}]}
Rules:
- Compare against the commission only. Do not invent requirements that are not in it.
- An omitted explicit character, physical attribute, anatomy, environment geography, fixture, fixture position, spatial relationship, object count, material, colour, story-critical prop, critical flag, variant parent, variant transformation, optionality, dialogue/audio policy, prohibition or style requirement is BLOCKING.
- A contradiction of an explicit requirement is BLOCKING.
- An unsupported invention that adds a different room, character, anatomy or story-critical object is BLOCKING. Harmless creative detail that does not contradict the commission is a warning or info, never blocking.
- Every finding cites the commission evidence and a concrete repair. Do not paraphrase away a detail.
- If the design preserves every explicit requirement, return verdict "pass" with no blocking findings.`;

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
      evidence: String(row.evidence ?? ""), finding: String(row.finding ?? ""), ...(row.repair ? { repair: String(row.repair) } : {}),
    })).filter((row) => row.finding || row.requirement).slice(0, 40);
    const verdict = raw.verdict === "pass" || raw.verdict === "repair" || raw.verdict === "block" ? raw.verdict : "repair";
    return { verdict, findings };
  } catch { return { verdict: "block", findings: [] }; }
}

export function mergeDesignFindings(...lists: DesignFinding[][]): DesignFinding[] {
  const seen = new Set<string>();
  const out: DesignFinding[] = [];
  for (const list of lists) for (const row of list) {
    const key = `${row.category}:${row.requirement.toLowerCase()}:${row.finding.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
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
    "Return the COMPLETE corrected production design JSON in the same shape. Preserve every correct detail already present. Apply every blocking repair exactly. Do not add requirements that are not in the commission. Keep the same keys unless a finding explicitly requires a new one.",
  ].join("\n");
}
