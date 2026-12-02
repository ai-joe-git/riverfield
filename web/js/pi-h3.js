// pi-H3 release identity, shared by the server, the Director panel and the regression tests.
//
// pi-H3 1.5 is the global default. The 1.5 INT8 ConvRot DWD adapters are drop-in replacements:
// their diffusers config and every safetensors tensor key/shape are identical to 1.0, so the
// existing `Load LakonLab Adapter` node loads them unchanged. The official sampler contract is
// still 2 steps / max_raw_t 0.93 and 4 steps / max_raw_t 0.96, final_step_size_scale 0.6, with
// video/audio sigma shifts 12/3. Those values are asserted by the tests from the compiled graphs.
//
// The 1.0 names are retained only as migration inputs: a saved Director project, preset, custom
// graph or external payload that still names a 1.0 adapter is rewritten at execution time. Old
// History and immutable Production records are never rewritten.
export const PI_H3_VERSION = "1.5";

export const PI_H3_ADAPTERS = Object.freeze({
  2: "pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors",
  4: "pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors",
});

/** The exact filenames pi-H3 1.0 used; only used to migrate old inputs. */
export const PI_H3_LEGACY_ADAPTERS = Object.freeze({
  "pi_h3_2step_dwd_adapter_int8_convrot.safetensors": PI_H3_ADAPTERS[2],
  "pi_h3_4step_dwd_adapter_int8_convrot.safetensors": PI_H3_ADAPTERS[4],
});

/** Preserved render-profile defaults: Build & Test 0.4 MP/2 steps, Production 0.97 MP/4 steps. */
export const PI_H3_PROFILES = Object.freeze({
  build: Object.freeze({ megapixels: 0.4, steps: 2, adapter: PI_H3_ADAPTERS[2] }),
  production: Object.freeze({ megapixels: 0.97, steps: 4, adapter: PI_H3_ADAPTERS[4] }),
});

/** The adapter selected by the step count (6 keeps the 4-step adapter, as in 1.0). */
export function piH3AdapterForSteps(steps) {
  const count = Number(steps);
  return Number.isFinite(count) && count <= 2 ? PI_H3_ADAPTERS[2] : PI_H3_ADAPTERS[4];
}

/** Exact filename migration; never touches unrelated strings. */
export function migratePiH3AdapterName(value) {
  if (typeof value !== "string") return value;
  let out = value;
  for (const [legacy, current] of Object.entries(PI_H3_LEGACY_ADAPTERS)) out = out.split(legacy).join(current);
  return out;
}

/** Recursively migrate adapter names in a saved values object. Returns a new value. */
export function migratePiH3AdapterNames(value, depth = 0) {
  if (depth > 12) return value;
  if (typeof value === "string") return migratePiH3AdapterName(value);
  if (Array.isArray(value)) return value.map((item) => migratePiH3AdapterNames(item, depth + 1));
  if (value && typeof value === "object") {
    // FileValue bytes and other typed objects are not plain records: keep them as they are.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, migratePiH3AdapterNames(item, depth + 1)]));
  }
  return value;
}

/** In-place variant for a workflow graph that is about to be submitted. */
export function migratePiH3AdapterNamesInPlace(value, depth = 0) {
  if (depth > 12) return value;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1)
      value[index] = typeof value[index] === "string" ? migratePiH3AdapterName(value[index]) : migratePiH3AdapterNamesInPlace(value[index], depth + 1);
    return value;
  }
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    for (const [key, item] of Object.entries(value))
      value[key] = typeof item === "string" ? migratePiH3AdapterName(item) : migratePiH3AdapterNamesInPlace(item, depth + 1);
  }
  return value;
}

const adapterTitle = (node) => String(node?._meta?.title ?? "");

/**
 * Audit a compiled pi-H3 graph before submission. Returns every issue instead of throwing so a
 * caller can report it; the runner turns a non-empty list into an InputError.
 */
export function piH3GraphAudit(graph) {
  const issues = [];
  const adapters = { twoStep: undefined, fourStep: undefined, extra: [] };
  let scheduler;
  let shifts;
  for (const [id, node] of Object.entries(graph ?? {})) {
    if (!node || typeof node !== "object") continue;
    if (node.class_type === "Load LakonLab Adapter") {
      const name = String(node.inputs?.adapter_name ?? "");
      const title = adapterTitle(node);
      if (/2-step/i.test(title)) adapters.twoStep = name;
      else if (/4-step/i.test(title)) adapters.fourStep = name;
      else adapters.extra.push({ node: id, name });
    }
    if (node.class_type === "pi-Flow Scheduler") scheduler = { node: id, inputs: node.inputs ?? {} };
    if (node.class_type === "MiniMaxH3SigmaShift") shifts = { node: id, inputs: node.inputs ?? {} };
  }
  if (adapters.twoStep !== PI_H3_ADAPTERS[2])
    issues.push(`2-step adapter is ${adapters.twoStep || "missing"}, expected ${PI_H3_ADAPTERS[2]}`);
  if (adapters.fourStep !== PI_H3_ADAPTERS[4])
    issues.push(`4-step adapter is ${adapters.fourStep || "missing"}, expected ${PI_H3_ADAPTERS[4]}`);
  for (const extra of adapters.extra)
    issues.push(`unexpected adapter ${extra.name || "(empty)"} on node ${extra.node}`);
  if (!scheduler) issues.push("pi-Flow Scheduler is missing");
  else {
    if (scheduler.inputs.final_step_size_scale !== 0.6)
      issues.push(`final_step_size_scale is ${scheduler.inputs.final_step_size_scale}, expected 0.6`);
    if (scheduler.inputs.min_raw_t !== 0)
      issues.push(`min_raw_t is ${scheduler.inputs.min_raw_t}, expected 0`);
    const link = scheduler.inputs.max_raw_t;
    const expression = Array.isArray(link) ? graph?.[link[0]]?.inputs?.expression : undefined;
    if (expression !== "0.96 if a > 2 else 0.93")
      issues.push(`max_raw_t expression is ${expression || "missing"}, expected "0.96 if a > 2 else 0.93"`);
  }
  if (shifts) {
    if (shifts.inputs.shift_video !== 12) issues.push(`video sigma shift is ${shifts.inputs.shift_video}, expected 12`);
    if (shifts.inputs.shift_audio !== 3) issues.push(`audio sigma shift is ${shifts.inputs.shift_audio}, expected 3`);
  }
  return { version: PI_H3_VERSION, adapters, scheduler, shifts, issues };
}

/** Metadata recorded with each new pi-H3 run so its adapter release stays auditable. */
export function piH3PipelineMetadata(app, values = {}) {
  if (!String(app?.id ?? "").startsWith("h3-piflow-")) return null;
  const input = (id) => app.inputs?.find((field) => field.id === id);
  const profile = values.render_profile === "production" ? "production" : values.render_profile === "build" ? "build" : null;
  const profileSteps = profile ? values[`${profile}_steps`] ?? input(`${profile}_steps`)?.default : undefined;
  const steps = Number(values.steps ?? profileSteps ?? input("steps")?.options?.[0]?.value ?? 2);
  return {
    name: "pi-H3",
    version: PI_H3_VERSION,
    adapters: { two_step: PI_H3_ADAPTERS[2], four_step: PI_H3_ADAPTERS[4] },
    selected_adapter: piH3AdapterForSteps(steps),
    steps: Number.isFinite(steps) ? steps : 2,
  };
}
