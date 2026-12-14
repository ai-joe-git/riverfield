// Status authority for reference work.
//
// A historical reference failure is evidence, not an active blocker. It is active only when the
// current reference plan still contains the same mandatory job. A successfully computed empty
// plan means the production has no remaining reference dependency. A current execution error
// always takes precedence over old reference evidence.
export type ReferenceAuditRow = {
  label: string;
  blockId: string;
  historyId?: string;
  assetId?: string;
  accepted: boolean;
  reasons?: string[];
  defects?: unknown[];
  unsupportedDefects?: unknown[];
  contradictory?: boolean;
  incomplete?: boolean;
  skipped?: boolean;
  reinspected?: boolean;
  previous?: string;
};

export type ReferenceProgress = {
  startedAt: string;
  total: number;
  done: number;
  current: string;
  error?: string;
  finishedAt?: string;
  audit: ReferenceAuditRow[];
};

export type ReferencePlanPreview = {
  total: number;
  /** False while a native commission has not persisted its creative plan yet. */
  ready?: boolean;
  message?: string;
  jobs: Array<{ blockId?: string; label: string }>;
};

export function referenceStatusOverlay(input: {
  completed: boolean;
  currentBlockers: string[];
  progress?: Record<string, unknown>;
  refs?: ReferenceProgress;
  preview?: ReferencePlanPreview;
}) {
  const refs = input.refs;
  const preview = input.preview;
  const refsActive = Boolean(refs && !refs.finishedAt);
  const latestFailure = refs?.audit?.filter((row) => !row.accepted).at(-1);
  const planKnown = preview !== undefined;
  const plannedBlockIds = new Set((preview?.jobs ?? []).map((job) => job.blockId).filter(Boolean));
  const plannedFailure = !refsActive && planKnown && (preview?.total ?? 0) > 0 && latestFailure && plannedBlockIds.has(latestFailure.blockId)
    ? latestFailure : undefined;
  const planPending = !refsActive && planKnown && preview?.ready === false;
  const pendingBlocker = planPending
    ? preview!.message ?? "Native dependency plan pending: the creative plan does not exist yet."
    : !refsActive && !plannedFailure && planKnown && (preview?.total ?? 0) > 0
      ? `References pending: ${preview!.total} visual job(s) — ${preview!.jobs.map((job) => job.label).join(", ")}. The STYLE block is text-only and does not require an image.`
      : undefined;
  const referenceBlocker = plannedFailure
    ? `Reference QA ${plannedFailure.incomplete || (Array.isArray(plannedFailure.unsupportedDefects) && plannedFailure.unsupportedDefects.length) ? "returned an unverified inspection for" : "rejected"} ${plannedFailure.label}${plannedFailure.contradictory ? " (contradictory rejection)" : ""}: ${(Array.isArray(plannedFailure.defects) && plannedFailure.defects.some((defect: any) => defect.grounded !== false)
      ? plannedFailure.defects.filter((defect: any) => defect.grounded !== false).map((defect: any) => `${defect.region || "image"}: expected ${defect.expected || "contract"}, observed ${defect.observed || "deviation"}`).join("; ")
      : (plannedFailure.reasons ?? []).join("; "))}`
    : undefined;
  const activeReferenceBlocker = referenceBlocker ?? pendingBlocker;
  // A known current plan supersedes a historical reference error. The old compiler message names
  // only the subject that happened to fail first; keeping it alongside the current plan would
  // report two different dependency sets to the same caller.
  const currentBlockers = planKnown
    ? input.currentBlockers.filter((blocker) => !/^Ref2VA cannot render unreferenced subjects:|^References pending:/.test(blocker))
    : input.currentBlockers;
  const activeBlockers = input.completed ? []
    : [...currentBlockers, ...(activeReferenceBlocker && !currentBlockers.includes(activeReferenceBlocker) ? [activeReferenceBlocker] : [])];
  const currentError = activeBlockers[0];
  const referenceView = refsActive && refs ? {
    status: "running" as const,
    stage: "references" as const,
    progress: {
      ...(input.progress ?? {}),
      stage: "references" as const,
      percent: refs.total ? Math.round(refs.done / refs.total * 100) : 0,
      message: `references ${refs.done}/${refs.total}: ${refs.current}`,
    },
    next: ["Reference generation is running; poll studio_status."],
  } : {};
  return {
    refsActive,
    referenceView,
    activeBlockers,
    ...(activeBlockers.length ? { blocking: currentError, last_error: currentError } : {}),
    ...(refs ? { references: refs } : {}),
    ...(preview ? { reference_plan: preview } : {}),
    ...(refs?.error && !activeReferenceBlocker ? { resolved_reference_error: refs.error } : {}),
  };
}
