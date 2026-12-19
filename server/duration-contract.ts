// Requested-vs-actual duration contracts for generated media.
//
// A workflow input bound to `max_duration` is an upper bound, not an exact-duration promise.
// Riverfield records both values, coverage, tolerance and the explicit mismatch policy on every
// job instead of silently treating a short render as exact. Nothing here loops, stretches,
// pads or replaces media: the output bytes are untouched.
import type { App } from "./registry.ts";
import { probe } from "./media.ts";
import { nativeFramesForSeconds } from "./riverflash-backend.ts";

export type DurationPolicy = "max" | "strict";

export type DurationContract = {
  schema: "riverfield-duration-contract-v1";
  app: string;
  input_id: string | null;
  bound_field: string | null;
  semantics: "max" | "exact" | "unknown";
  intent: "up_to" | "exact" | "partial";
  requested_seconds: number | null;
  requested_frames: number | null;
  expected_seconds: number | null;
  expected_frames: number | null;
  snap_delta_seconds: number;
  actual_seconds: number;
  actual_frames: number | null;
  tolerance_seconds: number;
  delta_seconds: number;
  requested_delta_seconds: number;
  coverage_ratio: number | null;
  within_tolerance: boolean;
  policy: DurationPolicy;
  status: "ok" | "short" | "long" | "unknown";
  warning: string | null;
  message: string;
  recommended_action: string | null;
  output: {
    file: string;
    type: string;
    duration_seconds: number;
    fps: number;
    frames: number | null;
  };
};

type DurationInput = {
  inputId: string;
  boundField: string;
  semantics: "max" | "exact";
  requestedSeconds: number;
  requestedFrames: number | null;
  expectedSeconds: number;
  expectedFrames: number | null;
  snapDeltaSeconds: number;
  fps: number;
  grid?: string;
};

const finitePositive = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function resolveDurationInput(app: Pick<App, "id" | "inputs">, values: Record<string, unknown>): DurationInput | null {
  // Explicit upper-bound duration fields. The workflow itself names the semantics.
  for (const input of app.inputs) {
    if (!input.bind?.some((binding) => binding.field === "max_duration")) continue;
    const requested = finitePositive(values[input.id] ?? input.default);
    if (requested === null) continue;
    return {
      inputId: input.id, boundField: "max_duration", semantics: "max",
      requestedSeconds: requested, requestedFrames: null,
      expectedSeconds: requested, expectedFrames: null, snapDeltaSeconds: 0, fps: 0,
    };
  }
  // Frame-count video workflows: frames are the exact native unit; container fps is fixed by the
  // H3 family (24) or declared by the workflow.
  const framesInput = app.inputs.find((input) => input.id === "frames");
  const requestedFrames = framesInput ? finitePositive(values.frames ?? framesInput.default) : null;
  if (framesInput && requestedFrames !== null) {
    const declaredFps = finitePositive(values.fps);
    const fps = declaredFps ?? (app.id.startsWith("h3-") ? 24 : 24);
    const roundedFrames = Math.round(requestedFrames);
    return {
      inputId: "frames", boundField: "frames", semantics: "exact",
      requestedSeconds: roundedFrames / fps, requestedFrames: roundedFrames,
      expectedSeconds: roundedFrames / fps, expectedFrames: roundedFrames, snapDeltaSeconds: 0, fps,
    };
  }
  // Plain duration or seconds inputs that are not max_duration bounds. Music apps bind seconds to
  // max_duration above; a seconds field without that binding is treated as an exact request.
  for (const id of ["duration", "seconds"]) {
    const input = app.inputs.find((row) => row.id === id);
    if (!input) continue;
    const requested = finitePositive(values[id] ?? input.default);
    if (requested === null) continue;
    const fps = finitePositive(values.fps) ?? (app.id.startsWith("h3-") ? 24 : 0);
    // H3 video duration inputs snap to the native 5+17n frame grid. The expected duration is the
    // snapped frame count, while requested_seconds preserves what the caller originally asked for.
    if (app.id.startsWith("h3-") && id === "duration" && fps === 24) {
      const expectedFrames = nativeFramesForSeconds(requested);
      const expectedSeconds = expectedFrames / fps;
      return {
        inputId: id, boundField: id, semantics: "exact",
        requestedSeconds: requested, requestedFrames: null,
        expectedSeconds, expectedFrames, snapDeltaSeconds: expectedSeconds - requested, fps, grid: "5+17n",
      };
    }
    return {
      inputId: id, boundField: id, semantics: "exact",
      requestedSeconds: requested, requestedFrames: null,
      expectedSeconds: requested, expectedFrames: null, snapDeltaSeconds: 0, fps,
    };
  }
  return null;
}

export function buildDurationContract(input: {
  app: Pick<App, "id" | "inputs">;
  values: Record<string, unknown>;
  actualSeconds: number;
  output: { file: string; type: string };
  policy?: DurationPolicy;
  fpsHint?: number;
  /** Additive: a multi-segment SuperPrompt production plan. The assembled film is exact by
   *  construction — segmentCount segments, each exactly nativeFramesForSeconds(segment) frames,
   *  verified per segment at render time — so the contract compares the assembled output with
   *  the plan instead of a single-clip grid snap. */
  productionPlan?: {
    requestedSeconds: number;
    segmentRequestedSeconds: number;
    segmentFrames: number;
    segmentCount: number;
    expectedFrames: number;
    expectedSeconds: number;
  };
}): DurationContract {
  const actualSeconds = Number(input.actualSeconds);
  if (!Number.isFinite(actualSeconds) || actualSeconds < 0)
    throw new Error(`DURATION_CONTRACT_INVALID: unmeasurable actual duration ${String(input.actualSeconds)}.`);
  const plan = input.productionPlan;
  const resolved: DurationInput | null = plan ? {
    inputId: "duration", boundField: "duration", semantics: "exact",
    requestedSeconds: plan.requestedSeconds, requestedFrames: plan.expectedFrames,
    expectedSeconds: plan.expectedSeconds, expectedFrames: plan.expectedFrames,
    snapDeltaSeconds: plan.expectedSeconds - plan.requestedSeconds, fps: 24,
    grid: `5+17n per segment x ${plan.segmentCount} segment(s)`,
  } : resolveDurationInput(input.app, input.values);
  const fps = finitePositive(input.fpsHint) ?? resolved?.fps ?? 0;
  const actualFrames = fps > 0 ? Math.round(actualSeconds * fps) : null;
  if (!resolved) {
    return {
      schema: "riverfield-duration-contract-v1",
      app: input.app.id, input_id: null, bound_field: null, semantics: "unknown", intent: "partial",
      requested_seconds: null, requested_frames: null, expected_seconds: null, expected_frames: null,
      snap_delta_seconds: 0, actual_seconds: actualSeconds,
      actual_frames: actualFrames, tolerance_seconds: 0, delta_seconds: 0, requested_delta_seconds: 0, coverage_ratio: null,
      within_tolerance: true, policy: input.policy ?? "max", status: "unknown", warning: null,
      message: `No requested duration field is declared by ${input.app.id}; recorded actual duration ${actualSeconds.toFixed(3)} s.`,
      recommended_action: null,
      output: { file: input.output.file, type: input.output.type, duration_seconds: actualSeconds, fps, frames: actualFrames },
    };
  }
  const tolerance = resolved.semantics === "max"
    ? Math.max(0.5, resolved.requestedSeconds * 0.05)
    : Math.max(0.15, resolved.fps > 0 ? 1 / resolved.fps : 0.15);
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  const expectedSeconds = resolved.expectedSeconds;
  const delta = round(actualSeconds - expectedSeconds);
  const requestedDelta = round(actualSeconds - resolved.requestedSeconds);
  const coverage = expectedSeconds > 0 ? round(actualSeconds / expectedSeconds) : null;
  let status: DurationContract["status"] = "ok";
  if (resolved.semantics === "max") {
    if (delta > tolerance) status = "long";
    else if (delta < -tolerance) status = "short";
  } else if (delta < -tolerance) status = "short";
  else if (delta > tolerance) status = "long";
  const within = status === "ok";
  const policy: DurationPolicy = input.policy ?? (resolved.semantics === "max" ? "max" : "strict");
  const intent = resolved.semantics === "max" ? "up_to" : "exact";
  let message: string;
  if (within) {
    const target = resolved.expectedSeconds !== resolved.requestedSeconds
      ? ` (requested ${resolved.requestedSeconds.toFixed(3)} s snapped on the ${resolved.grid} H3 grid to ${resolved.expectedFrames} frames = ${expectedSeconds.toFixed(3)} s)`
      : "";
    message = resolved.semantics === "max"
      ? `Requested maximum ${resolved.requestedSeconds.toFixed(3)} s; actual ${actualSeconds.toFixed(3)} s (${Math.round((coverage ?? 0) * 100)}% coverage) within tolerance ${tolerance.toFixed(3)} s.`
      : `Requested ${resolved.requestedSeconds.toFixed(3)} s${target}; actual ${actualSeconds.toFixed(3)} s within tolerance ${tolerance.toFixed(3)} s.`;
  } else {
    const target = resolved.expectedSeconds !== resolved.requestedSeconds
      ? ` (requested ${resolved.requestedSeconds.toFixed(3)} s snapped on the ${resolved.grid} H3 grid to ${resolved.expectedFrames} frames = ${expectedSeconds.toFixed(3)} s)`
      : "";
    message = `${resolved.semantics === "max" ? "Maximum" : "Requested"} ${resolved.requestedSeconds.toFixed(3)} s${target}, actual ${actualSeconds.toFixed(3)} s (${delta >= 0 ? "+" : ""}${delta.toFixed(3)} s from expected, ${Math.round((coverage ?? 0) * 100)}% coverage) exceeds tolerance ${tolerance.toFixed(3)} s.`;
  }
  const warning = within
    ? null
    : `${status.toUpperCase()}_DURATION: ${message} Policy=${policy}${policy === "max" ? " (partial/over-max result accepted with explicit warning; no loop, stretch, padding or replacement was applied)." : " (strict policy rejects this mismatch)."}`;
  const recommended = within ? null
    : resolved.semantics === "max"
      ? "Regenerate for full requested duration or use duration_policy:'strict' to reject short audio/video; Riverfield never loops, stretches or replaces media."
      : "Regenerate with matching duration/frames; Riverfield never stretches, loops or replaces the output.";
  return {
    schema: "riverfield-duration-contract-v1",
    app: input.app.id, input_id: resolved.inputId, bound_field: resolved.boundField,
    semantics: resolved.semantics, intent,
    requested_seconds: resolved.requestedSeconds, requested_frames: resolved.requestedFrames,
    expected_seconds: expectedSeconds, expected_frames: resolved.expectedFrames ?? actualFrames,
    snap_delta_seconds: round(resolved.snapDeltaSeconds),
    actual_seconds: actualSeconds, actual_frames: actualFrames,
    tolerance_seconds: tolerance, delta_seconds: delta, requested_delta_seconds: requestedDelta, coverage_ratio: coverage,
    within_tolerance: within, policy, status, warning, message, recommended_action: recommended,
    output: { file: input.output.file, type: input.output.type, duration_seconds: actualSeconds, fps, frames: actualFrames },
  };
}

/** Probe a durable History output and build its duration contract. */
export async function contractForOutput(input: {
  app: Pick<App, "id" | "inputs">;
  values: Record<string, unknown>;
  path: string;
  file: string;
  type: string;
  policy?: DurationPolicy;
}): Promise<DurationContract> {
  const measured = await probe(input.path);
  return buildDurationContract({
    app: input.app, values: input.values, actualSeconds: measured.duration,
    output: { file: input.file, type: input.type }, policy: input.policy, fpsHint: measured.fps,
  });
}

export function durationContractFailure(contract: DurationContract): { code: string; message: string; issues: string[]; details: Record<string, unknown> } | null {
  if (contract.status === "ok" || contract.status === "unknown") return null;
  if (contract.policy !== "strict") return null;
  return {
    code: "DURATION_CONTRACT_MISMATCH",
    message: `DURATION_CONTRACT_MISMATCH: ${contract.message} Strict policy rejected the output; no media was looped, stretched, padded or replaced.`,
    issues: [contract.message],
    details: { duration_contract: contract },
  };
}
