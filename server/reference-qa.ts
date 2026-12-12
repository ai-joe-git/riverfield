import type { ReferenceJob } from "./studio-reference-plan.ts";

/** The deterministic part of reference QA: the model reports observations, this decides whether
 *  they satisfy the job. A derivative that does not preserve its canonical parent is rejected even
 *  when its own description looks right; a missing parent comparison is unverified, never a pass. */
export function referenceQaAcceptance(input: {
  job: Pick<ReferenceJob, "kind" | "entityKind" | "mode">;
  verdict: Record<string, unknown> | null;
  derived: boolean;
}): { accept: boolean; reasons: string[] } {
  if (!input.verdict) return { accept: false, reasons: ["the reference inspector returned no usable comparison"] };
  const observedType = String(input.verdict.observed_type ?? "").trim();
  const reasons = (Array.isArray(input.verdict.reasons) ? input.verdict.reasons : []).map((reason) => String(reason).trim()).filter(Boolean);
  const typeMismatch = input.job.kind === "CHARACTER" && input.job.entityKind && observedType
    && !observedType.toLowerCase().includes(String(input.job.entityKind).toLowerCase())
    && !(input.job.entityKind === "robot" && /machine|android|mechanical/i.test(observedType))
    && !(input.job.entityKind === "plant" && /botan|flower|tree|seedling/i.test(observedType));
  if (typeMismatch) reasons.unshift(`expected a ${input.job.entityKind}, observed ${observedType}`);
  const parentMismatch = input.derived && input.verdict.parent_match === false;
  if (parentMismatch) reasons.unshift("the derivative does not preserve the canonical parent's geography or identity");
  // An explicit failed comparison is evidence; a missing one is unverified, not a pass.
  const compared = !input.derived || typeof input.verdict.parent_match === "boolean";
  if (input.derived && !compared) reasons.push("the parent comparison was not performed");
  const accept = input.verdict.accept === true && input.verdict.matches_description !== false && !typeMismatch && !parentMismatch && compared;
  return { accept, reasons: reasons.length ? reasons : ["not accepted"] };
}
