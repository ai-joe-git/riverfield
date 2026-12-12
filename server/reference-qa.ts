import type { ReferenceJob } from "./studio-reference-plan.ts";

export type ReferenceDefect = { region?: string; expected?: string; observed?: string; severity?: "blocking" | "warning" };

export type ReferenceQaCheck = {
  accept: boolean;
  reasons: string[];
  defects: ReferenceDefect[];
  /** A rejection with no concrete defect and only positive reasons is not usable evidence. */
  contradictory: boolean;
  /** The verdict omitted mandatory category checks; it is unverified, never accepted. */
  incomplete: boolean;
  backgroundIsolated?: boolean;
  extraSubjects: string[];
  unauthorizedAdditions: string[];
};

const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(String).map((row) => row.trim()).filter(Boolean) : [];
const positiveOnly = (reasons: string[]) => reasons.length > 0 && reasons.every((reason) =>
  !/\b(omit|missing|absent|wrong|incorrect|unauthor|extra|unrelated|contamin|intrud|violat|fail|reject|not|no |leak|panel|wheel|environment|scenery|background)\b/i.test(reason));

/** The deterministic part of reference QA. The model reports observations; this decides whether
 *  they satisfy the isolated reference contract. Positive-only rejections are marked
 *  contradictory so the caller reinspects instead of inventing a repair. */
export function referenceQaAcceptance(input: {
  job: Pick<ReferenceJob, "kind" | "entityKind" | "mode">;
  verdict: Record<string, unknown> | null;
  derived: boolean;
}): ReferenceQaCheck {
  if (!input.verdict) return { accept: false, reasons: ["the reference inspector returned no usable comparison"], defects: [], contradictory: false, incomplete: true, extraSubjects: [], unauthorizedAdditions: [] };
  const observedType = String(input.verdict.observed_type ?? "").trim();
  const reasons = strings(input.verdict.reasons);
  const defects = (Array.isArray(input.verdict.defects) ? input.verdict.defects : [])
    .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    .map((row) => ({ region: String(row.region ?? ""), expected: String(row.expected ?? ""), observed: String(row.observed ?? ""),
      severity: row.severity === "warning" ? "warning" as const : "blocking" as const }));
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
  if (parentMismatch) reasons.unshift("the derivative does not preserve the canonical parent's geography or identity");
  const compared = !input.derived || typeof input.verdict.parent_match === "boolean";
  if (input.derived && !compared) reasons.push("the parent comparison was not performed");
  const blockingDefects = defects.filter((defect) => defect.severity === "blocking");
  const missing: string[] = [];
  if (!observedType) missing.push("observed_type");
  if (input.verdict.matches_description !== true && input.verdict.matches_description !== false) missing.push("matches_description");
  if (!Array.isArray(input.verdict.defects)) missing.push("defects");
  if (!Array.isArray(input.verdict.extra_subjects)) missing.push("extra_subjects");
  if (!Array.isArray(input.verdict.unauthorized_additions)) missing.push("unauthorized_additions");
  if (["CHARACTER", "PROP", "STYLE"].includes(input.job.kind) && typeof input.verdict.background_isolated !== "boolean") missing.push("background_isolated");
  if (input.job.kind === "CHARACTER" && typeof input.verdict.turnaround_consistent !== "boolean") missing.push("turnaround_consistent");
  if (input.derived && typeof input.verdict.parent_match !== "boolean") missing.push("parent_match");
  const incomplete = missing.length > 0;
  if (incomplete) reasons.unshift(`incomplete QA verdict: missing ${missing.join(", ")}`);
  // Background isolation is mandatory for character, prop and style references. A setting is the
  // environment; its isolation is enforced by extra subjects instead.
  const backgroundViolation = ["CHARACTER", "PROP", "STYLE"].includes(input.job.kind) && backgroundIsolated === false;
  const reject = input.verdict.accept !== true || input.verdict.matches_description !== true || typeMismatch
    || parentMismatch || !compared || blockingDefects.length > 0 || extraSubjects.length > 0 || unauthorizedAdditions.length > 0
    || backgroundViolation || turnaroundConsistent === false;
  const contradictory = !incomplete && reject && !blockingDefects.length && !extraSubjects.length && !unauthorizedAdditions.length
    && !backgroundViolation && !typeMismatch && !parentMismatch && positiveOnly(reasons);
  const accept = !incomplete && !reject && !contradictory;
  return { accept, reasons: reasons.length ? reasons : [accept ? "accepted" : reject ? "the isolated reference contract was not met" : "unverified"],
    defects, contradictory, incomplete, ...(backgroundIsolated === undefined ? {} : { backgroundIsolated }),
    extraSubjects, unauthorizedAdditions };
}
