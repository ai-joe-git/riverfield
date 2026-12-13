import type { ReferenceJob } from "./studio-reference-plan.ts";

export type ReferenceDefect = { region?: string; expected?: string; observed?: string; severity?: "blocking" | "warning"; essential?: boolean; grounded?: boolean };

export type ReferenceQaCheck = {
  accept: boolean;
  reasons: string[];
  defects: ReferenceDefect[];
  /** A rejection with no concrete defect and only positive reasons is not usable evidence. */
  contradictory: boolean;
  /** The verdict omitted mandatory category checks; it is unverified, never accepted. */
  incomplete: boolean;
  /** Blocking defects whose "expected" value is not grounded in the canonical reference prompt. */
  unsupportedDefects: ReferenceDefect[];
  backgroundIsolated?: boolean;
  extraSubjects: string[];
  unauthorizedAdditions: string[];
  /** Evidence-grounded appearance from the accepted image, never invented. */
  observedAppearance?: string;
};

const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(String).map((row) => row.trim()).filter(Boolean) : [];
const positiveOnly = (reasons: string[]) => reasons.length > 0 && reasons.every((reason) =>
  !/\b(omit|missing|absent|wrong|incorrect|unauthor|extra|unrelated|contamin|intrud|violat|fail|reject|not|no |leak|panel|wheel|environment|scenery|background)\b/i.test(reason));

/** The deterministic part of reference QA. The model reports observations; this decides whether
 *  they satisfy the isolated reference contract. Positive-only rejections are marked
 *  contradictory so the caller reinspects instead of inventing a repair. */
export function referenceQaAcceptance(input: {
  job: Pick<ReferenceJob, "kind" | "entityKind" | "mode" | "authority" | "requiredAttributes" | "representation">;
  verdict: Record<string, unknown> | null;
  derived: boolean;
}): ReferenceQaCheck {
  if (!input.verdict) return { accept: false, reasons: ["the reference inspector returned no usable comparison"], defects: [], contradictory: false, incomplete: true, unsupportedDefects: [], extraSubjects: [], unauthorizedAdditions: [] };
  const observedType = String(input.verdict.observed_type ?? "").trim();
  const reasons = strings(input.verdict.reasons);
  const defects: ReferenceDefect[] = (Array.isArray(input.verdict.defects) ? input.verdict.defects : [])
    .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    .map((row) => ({ region: String(row.region ?? ""), expected: String(row.expected ?? ""), observed: String(row.observed ?? ""),
      severity: row.severity === "warning" ? "warning" as const : "blocking" as const,
      ...(typeof row.essential === "boolean" ? { essential: row.essential } : {}) }));
  const extraSubjects = strings(input.verdict.extra_subjects);
  const unauthorizedAdditions = strings(input.verdict.unauthorized_additions);
  const backgroundIsolated = typeof input.verdict.background_isolated === "boolean" ? input.verdict.background_isolated : undefined;
  const turnaroundConsistent = typeof input.verdict.turnaround_consistent === "boolean" ? input.verdict.turnaround_consistent : undefined;
  const typeMismatch = input.job.kind === "CHARACTER" && input.job.entityKind && observedType
    && !observedType.toLowerCase().includes(String(input.job.entityKind).toLowerCase())
    && !(input.job.entityKind === "robot" && /machine|android|mechanical/i.test(observedType))
    && !(input.job.entityKind === "plant" && /botan|flower|tree|seedling/i.test(observedType));
  if (typeMismatch) reasons.unshift(`expected a ${input.job.entityKind}, observed ${observedType}`);
  const parentMismatch = input.derived && input.verdict.parent_match === false;
  const establishing = !input.derived && (input.job.authority === "original-unestablished" || input.job.authority === "user-constrained");
  if (parentMismatch) reasons.unshift("the derivative does not preserve the canonical parent's geography or identity");
  const compared = !input.derived || typeof input.verdict.parent_match === "boolean";
  if (input.derived && !compared) reasons.push("the parent comparison was not performed");
  const kindContract: Record<string, string> = {
    STYLE: "transferable medium palette lighting surface camera plain neutral background no objects no environment geometry architecture furniture wheels characters creatures props",
    CHARACTER: "single subject four consistent turnaround views plain neutral background no environment panel no scenery no extra subjects own anatomy only",
    PROP: input.job.representation === "product"
      ? "single isolated product object one clean view plain neutral background no scenery no characters no hands no anatomy no extra subjects"
      : "single object consistent views plain neutral background no scenery no characters creatures anatomy",
    SETTING: "canonical environment required fixtures no characters creatures robot parts unrelated anatomy",
  };
  const contract = `${String((input.job as { prompt?: string }).prompt ?? "")} ${kindContract[input.job.kind] ?? ""}`;
  const contractTokens = new Set(contract.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((word) => word.length >= 4));
  const defectGrounded = (defect: ReferenceDefect) => {
    const expected = String(defect.expected ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((word) => word.length >= 4);
    if (!expected.length) return true;
    const matched = expected.filter((word) => contractTokens.has(word)).length;
    return matched / expected.length >= 0.5;
  };
  for (const defect of defects) defect.grounded = defectGrounded(defect);
  const blockingDefects = defects.filter((defect) => defect.severity === "blocking");
  // For a new original identity, only an essential blocking defect rejects. Flexible cosmetic
  // differences are downgraded even when the inspector labels them "blocking"/"essential"; a
  // structural violation is kept essential even when the inspector tries to downgrade it, and an
  // explicit user requirement always remains essential.
  const STRUCTURAL_DEFECT = /\b(?:species|entity type|animal|robot|plant|creature|vehicle|turnaround|inconsistent|extra subject|second (?:person|subject)|non-?isolated|environment panel|background scenery|background intrud|unauthorized|anatomy|deformed|malformed|missing (?:arm|leg|head|face|limb)|extra (?:arm|leg|head|limb))\b/i;
  const FLEXIBLE_DEFECT = /\b(?:hair|hairstyle|bangs|fringe|parted|parting|eye colou?r|iris|makeup|make-up|mascara|lipstick|mole|freckle|birthmark|clothing|outfit|shade|fabric|material|lighting|light|dusk|amber|studio|background tone|lens|depth of field|camera|framing|staging|expression|smile)\b/i;
  const requiredTokens = new Set(strings(input.job.requiredAttributes).join(" ").toLowerCase()
    .normalize("NFKD").replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((word) => word.length >= 4));
  const requiredDefect = (defect: ReferenceDefect) => [...requiredTokens].some((word) =>
    new RegExp(`\\b${word}\\b`, "i").test(`${defect.expected ?? ""} ${defect.region ?? ""}`));
  if (establishing) {
    for (const defect of blockingDefects) {
      const text = `${defect.region ?? ""} ${defect.expected ?? ""} ${defect.observed ?? ""}`;
      if (STRUCTURAL_DEFECT.test(text) && !requiredDefect(defect)) defect.essential = true;
      else if (FLEXIBLE_DEFECT.test(text) && !requiredDefect(defect)) defect.essential = false;
    }
  }
  const essentialBlockingDefects = establishing ? blockingDefects.filter((defect) => defect.essential !== false) : blockingDefects;
  const unsupportedDefects = essentialBlockingDefects.filter((defect) => defect.grounded === false);
  const missing: string[] = [];
  if (!observedType) missing.push("observed_type");
  if (input.verdict.matches_description !== true && input.verdict.matches_description !== false) missing.push("matches_description");
  if (!Array.isArray(input.verdict.defects)) missing.push("defects");
  if (!Array.isArray(input.verdict.extra_subjects)) missing.push("extra_subjects");
  if (!Array.isArray(input.verdict.unauthorized_additions)) missing.push("unauthorized_additions");
  if (["CHARACTER", "PROP", "STYLE"].includes(input.job.kind) && typeof input.verdict.background_isolated !== "boolean") missing.push("background_isolated");
  if (input.job.kind === "CHARACTER" && typeof input.verdict.turnaround_consistent !== "boolean") missing.push("turnaround_consistent");
  if (input.job.kind === "PROP" && input.job.representation !== "product" && typeof input.verdict.turnaround_consistent !== "boolean") missing.push("turnaround_consistent");
  if (input.derived && typeof input.verdict.parent_match !== "boolean") missing.push("parent_match");
  if (establishing && !String(input.verdict.observed_appearance ?? "").trim()) missing.push("observed_appearance");
  const incomplete = missing.length > 0;
  if (incomplete) reasons.unshift(`incomplete QA verdict: missing ${missing.join(", ")}`);
  // Background isolation is mandatory for character, prop and style references. A setting is the
  // environment; its isolation is enforced by extra subjects instead.
  const backgroundViolation = ["CHARACTER", "PROP", "STYLE"].includes(input.job.kind) && backgroundIsolated === false;
  const viewConsistencyApplies = input.job.kind === "CHARACTER"
    || (input.job.kind === "PROP" && input.job.representation !== "product");
  const essentialReject = typeMismatch || parentMismatch || !compared || essentialBlockingDefects.length > 0
    || extraSubjects.length > 0 || unauthorizedAdditions.length > 0 || backgroundViolation
    || (viewConsistencyApplies && turnaroundConsistent === false);
  const reject = establishing ? essentialReject
    : input.verdict.accept !== true || input.verdict.matches_description !== true || essentialReject;
  const contradictory = !incomplete && reject && !blockingDefects.length && !extraSubjects.length && !unauthorizedAdditions.length
    && !backgroundViolation && !typeMismatch && !parentMismatch && positiveOnly(reasons);
  const unsupported = unsupportedDefects.length > 0 && unsupportedDefects.length === blockingDefects.length;
  const accept = !incomplete && !reject && !contradictory && !unsupported;
  return { accept, reasons: reasons.length ? reasons : [accept ? "accepted" : reject ? "the isolated reference contract was not met" : "unverified"],
    defects, contradictory, incomplete, unsupportedDefects, ...(backgroundIsolated === undefined ? {} : { backgroundIsolated }),
    extraSubjects, unauthorizedAdditions,
    ...(String(input.verdict.observed_appearance ?? "").trim() ? { observedAppearance: String(input.verdict.observed_appearance).trim() } : {}) };
}
