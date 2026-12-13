// Production integration of the validated H3 optimized execution profile (baseline 9c2da46).
//
// The profile is a graph policy, not a new app: the DWD Ref2VA graph keeps its prompt, seed,
// references and DWD/SLA nodes, but the two conditioning nodes become
//   low  MiniMaxH3ReferenceToVideo  ref_image_size="match"
//   high RiverFieldH3Ref2VAVlmBudget ref_image_size="max", vlm_ref_size="768"
// behind a graph-enforced conditioning-first guard/release pair. The config node keeps the
// SLA-patched model so its sigma schedules are model-derived; the guard evicts it afterwards.
//
// The submitted graph is verified structurally before POST, and the managed ComfyUI worker is
// verified for the required TE flags and node classes. A missing flag, class or worker fails
// closed before a single prompt is queued.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./registry.ts";

type Graph = Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
type Ref = [string, number];

export type H3OptimizedProfile = {
  id: string;
  status: string;
  baselineCommit: string;
  activation: { kind?: string; variables: Record<string, string>; default?: boolean; optOut?: string };
  workerEnv?: Record<string, string>;
  diagnostics?: Record<string, string>;
  graph: { template: string; sha256: string; promptSha256?: string; nodes?: number; normalizedSha256?: string };
  conditioning: { low: string; high: string; frames: number; vlm_ref_size: string; vlm_ref_megapixels: number; ref_image_size: string; seeds?: number[]; sampler?: string; mode?: string };
  barriers: { guard: { node: string; capMB: number }; release: { node: string; capMB: number }; nonce?: string; sigmaSource?: string };
  models: Record<string, { bytes: number; present: boolean }>;
  submission?: { lease?: string; watchdog?: string; entrypoint?: string; directPromptForbidden?: boolean };
};

export type H3OptimizedPlan = {
  id: string;
  templateSha256: string;
  nonce: string;
  applied: boolean;
  guardId?: string;
  releaseId?: string;
  graphSha256?: string;
  normalizedSha256?: string;
};

export const H3_OPTIMIZED_PROFILE_FILE = "profiles/h3-optimized.json";
export const H3_OPTIMIZED_CLASSES = ["RiverFieldConditioningGuard", "RiverFieldConditioningRelease", "RiverFieldH3Ref2VAVlmBudget"] as const;
export const H3_OPTIMIZED_TRIGGER_APP = "h3-dwd-ultraframe";

const GUARD_ID = "__rf_conditioning_guard__";
const RELEASE_ID = "__rf_conditioning_release__";

let cachedProfile: H3OptimizedProfile | null = null;

export function h3OptimizedProfile(root = repoRoot()): H3OptimizedProfile {
  if (cachedProfile) return cachedProfile;
  const path = join(root, H3_OPTIMIZED_PROFILE_FILE);
  if (!existsSync(path)) throw new Error(`H3 optimized profile is missing: ${H3_OPTIMIZED_PROFILE_FILE}`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as H3OptimizedProfile;
  if (!parsed?.id || !parsed.graph?.sha256 || parsed.baselineCommit !== "9c2da46")
    throw new Error("The H3 optimized profile is unreadable or no longer targets baseline 9c2da46.");
  cachedProfile = parsed;
  return parsed;
}

/** The optimized profile is the production DWD path. `RIVERFIELD_H3_PROFILE=standard` opts out. */
export function h3OptimizedProfileSelected(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.RIVERFIELD_H3_PROFILE ?? "").trim().toLowerCase();
  if (["standard", "off", "0", "false", "no"].includes(raw)) return false;
  if (raw) return ["optimized", "optimized-20261213", "production", "1", "true", "yes", "on"].includes(raw);
  return !["0", "false", "no", "off"].includes(String(env.RIVERFIELD_H3_OPTIMIZED ?? "1").toLowerCase());
}

function hasReferenceImages(values: Record<string, unknown>): boolean {
  return Object.entries(values).some(([key, value]) => /^image\d+$/.test(key) && value && typeof value === "object"
    && (value as { bytes?: unknown }).bytes instanceof Uint8Array);
}

export function shouldApplyH3OptimizedProfile(appId: string, values: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (appId !== H3_OPTIMIZED_TRIGGER_APP) return false;
  // The profile reads the managed worker's /proc environment and runs on the local GPU only.
  if (env.COMFY_BASE_URL) {
    try {
      const host = new URL(env.COMFY_BASE_URL).hostname;
      if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) return false;
    } catch { return false; }
  }
  if (values.pure_t2v === true || values.pure_t2v === "true") return false;
  if (!hasReferenceImages(values)) return false;
  return h3OptimizedProfileSelected(env);
}

export function createH3OptimizedPlan(): H3OptimizedPlan {
  const profile = h3OptimizedProfile();
  return { id: profile.id, templateSha256: profile.graph.sha256, nonce: `rf-${randomUUID()}`, applied: false };
}

function isRef(value: unknown): value is Ref {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1]);
}

function refNode(value: unknown): string | null {
  return isRef(value) ? value[0] : null;
}

function setInput(graph: Graph, id: string, field: string, value: unknown) {
  const node = graph[id];
  if (!node) throw new Error(`The DWD graph is missing node ${id}.`);
  node.inputs = { ...(node.inputs ?? {}), [field]: value };
}

function canonicalJson(value: unknown): string {
  const walk = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(item as Record<string, unknown>).sort()) out[key] = walk((item as Record<string, unknown>)[key]);
      return out;
    }
    return item;
  };
  return JSON.stringify(walk(value));
}

function graphHash(graph: Graph): string {
  return createHash("sha256").update(canonicalJson(graph)).digest("hex");
}

/** Hash a submitted graph with the per-submission nonce masked, so resubmissions compare. */
export function h3OptimizedGraphHash(graph: Graph, plan?: Pick<H3OptimizedPlan, "nonce">): string {
  const masked = JSON.parse(JSON.stringify(graph)) as Graph;
  if (plan?.nonce) {
    for (const node of Object.values(masked)) {
      if (!node.inputs) continue;
      for (const [key, value] of Object.entries(node.inputs)) {
        if (value === plan.nonce) node.inputs[key] = "<nonce>";
      }
    }
  }
  return graphHash(masked);
}

function findConditioning(graph: Graph): { lowId: string; highId: string; low: any; high: any } {
  const rows = Object.entries(graph).filter(([, node]) => node.class_type === "MiniMaxH3ReferenceToVideo");
  if (rows.length !== 2) throw new Error(`The DWD Ref2VA graph must have exactly two native conditioning nodes; found ${rows.length}.`);
  const low = rows.find(([, node]) => node.inputs?.ref_image_size === "match")
    ?? rows.find(([, node]) => (node.inputs?.width as Ref | undefined)?.[1] === 0);
  const high = rows.find(([, node]) => node !== low?.[1]);
  if (!low || !high) throw new Error("Could not identify the low/high DWD conditioning nodes.");
  return { lowId: low[0], low: low[1], highId: high[0], high: high[1] };
}

/** Apply the validated profile to an already-bound DWD Ref2VA graph. */
export function applyH3OptimizedGraph(graph: Graph, plan: H3OptimizedPlan): H3OptimizedPlan {
  const profile = h3OptimizedProfile();
  if (graph[GUARD_ID] || graph[RELEASE_ID] || graph[plan.guardId ?? ""] || Object.values(graph).some((node) => node.class_type === "RiverFieldConditioningGuard"))
    throw new Error("The DWD graph already carries a conditioning barrier; refusing to apply it twice.");
  const { lowId, highId, low, high } = findConditioning(graph);
  const lowInputs = low.inputs ?? {};
  const highInputs = high.inputs ?? {};
  const configId = refNode(lowInputs.width);
  if (!configId || refNode(lowInputs.height) !== configId || refNode(highInputs.width) !== configId || refNode(highInputs.height) !== configId)
    throw new Error("The DWD conditioning nodes do not share one DWDUltraFrameConfig source.");
  // The app binds `frames` to both conditioning lengths directly. Accept either that literal
  // (when it equals the config frames) or the config length link; the guard becomes the single
  // source for both afterwards.
  const configFrames = Number((graph[configId]?.inputs?.frames ?? NaN));
  const lengthFromConfig = (value: unknown) => refNode(value) === configId
    || ((typeof value === "number" || (typeof value === "string" && value.trim() !== ""))
      && Number.isFinite(configFrames) && Number(value) === configFrames);
  if (!lengthFromConfig(lowInputs.length) || !lengthFromConfig(highInputs.length))
    throw new Error("The DWD conditioning lengths do not match DWDUltraFrameConfig.frames.");
  const config = graph[configId];
  if (config?.class_type !== "DWDUltraFrameConfig") throw new Error(`${configId} is not a DWDUltraFrameConfig node.`);
  if (config.inputs?.model === undefined || config.inputs?.model === null)
    throw new Error("DWDUltraFrameConfig must keep its model connection for the sigma schedules.");
  if (refNode(config.inputs.model) === null) throw new Error("DWDUltraFrameConfig model must be a connected node, not a literal.");
  if (lowInputs.prompt !== highInputs.prompt) throw new Error("The low and high conditioning prompts differ; the optimized profile requires identical prompts.");

  const guardId = GUARD_ID, releaseId = RELEASE_ID;
  graph[guardId] = { class_type: "RiverFieldConditioningGuard", inputs: {
    width: [configId, 0], height: [configId, 1], high_width: [configId, 2], high_height: [configId, 3], length: [configId, 4],
    guard_cap_mb: profile.barriers.guard.capMB, nonce: plan.nonce,
  } };
  setInput(graph, lowId, "width", [guardId, 0]);
  setInput(graph, lowId, "height", [guardId, 1]);
  setInput(graph, lowId, "length", [guardId, 4]);
  setInput(graph, lowId, "ref_image_size", "match");
  setInput(graph, highId, "width", [guardId, 2]);
  setInput(graph, highId, "height", [guardId, 3]);
  setInput(graph, highId, "length", [guardId, 4]);
  setInput(graph, highId, "ref_image_size", "max");
  graph[highId] = { class_type: "RiverFieldH3Ref2VAVlmBudget", inputs: {
    ...high.inputs,
    ref_image_size: "max",
    vlm_ref_size: String(profile.conditioning.vlm_ref_size),
    vlm_ref_megapixels: Number(profile.conditioning.vlm_ref_megapixels ?? 0),
  } };
  graph[releaseId] = { class_type: "RiverFieldConditioningRelease", inputs: {
    conditioning_low: [lowId, 0], conditioning_high: [highId, 0], latent: [lowId, 1],
    release_cap_mb: profile.barriers.release.capMB, nonce: plan.nonce,
  } };

  const guiders = Object.entries(graph).filter(([, node]) => node.class_type === "BasicGuider");
  const lowGuider = guiders.find(([, node]) => refNode(node.inputs?.conditioning) === lowId);
  const highGuider = guiders.find(([, node]) => refNode(node.inputs?.conditioning) === highId);
  if (!lowGuider || !highGuider) throw new Error("Could not find the low/high BasicGuider nodes.");
  setInput(graph, lowGuider[0], "conditioning", [releaseId, 0]);
  setInput(graph, highGuider[0], "conditioning", [releaseId, 1]);

  const samplers = Object.entries(graph).filter(([, node]) => node.class_type === "SamplerCustomAdvanced");
  const lowSampler = samplers.find(([, node]) => refNode(node.inputs?.latent_image) === lowId);
  if (!lowSampler) throw new Error("Could not find the low-resolution sampler consuming the low latent.");
  setInput(graph, lowSampler[0], "latent_image", [releaseId, 2]);

  // The profile's barrier must be the only consumer of the two conditioning tensor outputs.
  for (const [id, node] of Object.entries(graph)) {
    if (id === releaseId) continue;
    for (const [field, value] of Object.entries(node.inputs ?? {})) {
      if (!isRef(value)) continue;
      if ((value[0] === lowId || value[0] === highId) && value[1] === 0)
        throw new Error(`Node ${id}.${field} bypasses the conditioning release barrier.`);
    }
  }

  plan.applied = true;
  plan.guardId = guardId;
  plan.releaseId = releaseId;
  plan.normalizedSha256 = h3OptimizedGraphHash(graph, plan);
  plan.graphSha256 = graphHash(graph);
  return plan;
}

export function verifyH3OptimizedGraph(graph: Graph): { ok: boolean; problems: string[]; plan?: H3OptimizedPlan } {
  const problems: string[] = [];
  const guards = Object.entries(graph).filter(([, node]) => node.class_type === "RiverFieldConditioningGuard");
  const releases = Object.entries(graph).filter(([, node]) => node.class_type === "RiverFieldConditioningRelease");
  if (guards.length !== 1) problems.push(`expected exactly one guard; found ${guards.length}`);
  if (releases.length !== 1) problems.push(`expected exactly one release; found ${releases.length}`);
  const guard = guards[0], release = releases[0];
  if (guard && release) {
    const nonce = guard[1].inputs?.nonce;
    if (typeof nonce !== "string" || nonce.length < 8) problems.push("guard nonce is missing or too short");
    if (release[1].inputs?.nonce !== nonce) problems.push("guard and release nonces differ");
    if (guard[1].inputs?.guard_cap_mb !== 2048) problems.push("guard cap is not 2048 MB");
    if (release[1].inputs?.release_cap_mb !== 3072) problems.push("release cap is not 3072 MB");
    const lowId = refNode(release[1].inputs?.conditioning_low);
    const highId = refNode(release[1].inputs?.conditioning_high);
    const low = lowId ? graph[lowId] : undefined;
    const high = highId ? graph[highId] : undefined;
    if (!low || low.class_type !== "MiniMaxH3ReferenceToVideo") problems.push("release conditioning_low is not the native low node");
    if (!high || high.class_type !== "RiverFieldH3Ref2VAVlmBudget") problems.push("release conditioning_high is not the VLM-budget node");
    if (low && low.inputs?.ref_image_size !== "match") problems.push("low reference VAE is not match");
    if (high) {
      if (high.inputs?.ref_image_size !== "max") problems.push("high reference VAE is not max");
      if (String(high.inputs?.vlm_ref_size) !== "768") problems.push("VLM reference size is not 768");
      if (Number(high.inputs?.vlm_ref_megapixels) !== 0) problems.push("VLM reference megapixels is not 0");
      const guardConfigId = guard ? refNode(guard[1].inputs?.width) : null;
      const config = guardConfigId ? graph[guardConfigId] : undefined;
      if (!config || config.class_type !== "DWDUltraFrameConfig") problems.push("the guard width is not sourced from DWDUltraFrameConfig");
      if (config) {
        for (const [field, slot] of [["width", 0], ["height", 1], ["high_width", 2], ["high_height", 3], ["length", 4]] as const) {
          const source = guard[1].inputs?.[field];
          if (!isRef(source) || source[0] !== guardConfigId || source[1] !== slot) problems.push(`guard ${field} is not sourced from DWDUltraFrameConfig output ${slot}`);
        }
      }
      if (config && config.inputs?.model === undefined) problems.push("DWDUltraFrameConfig lost its model (sigma schedules)");
      const modelId = config ? refNode(config.inputs?.model) : null;
      const modelNode = modelId ? graph[modelId] : undefined;
      if (!modelNode || modelNode.class_type !== "H3SLAAttentionROCM") problems.push("DWDUltraFrameConfig model is not the SLA-patched H3 model");
      else if (modelNode.inputs?.enabled === false) problems.push("H3 SLA attention is disabled");
    }
    if (low && guard) {
      if (refNode(low.inputs?.width) !== guard[0]) problems.push("low width does not come from the guard");
      if (refNode(low.inputs?.height) !== guard[0]) problems.push("low height does not come from the guard");
      if (refNode(low.inputs?.length) !== guard[0]) problems.push("low length does not come from the guard");
    }
    if (high && guard) {
      if (refNode(high.inputs?.width) !== guard[0]) problems.push("high width does not come from the guard");
      if (refNode(high.inputs?.height) !== guard[0]) problems.push("high height does not come from the guard");
      if (refNode(high.inputs?.length) !== guard[0]) problems.push("high length does not come from the guard");
    }
    const guiderAt = (slot: number) => Object.entries(graph).find(([, node]) => {
      const ref = node.inputs?.conditioning;
      return node.class_type === "BasicGuider" && isRef(ref) && ref[0] === release[0] && ref[1] === slot;
    });
    if (!guiderAt(0)) problems.push("low guider does not consume release output 0");
    if (!guiderAt(1)) problems.push("high guider does not consume release output 1");
    const samplerAt = (slot: number) => Object.entries(graph).find(([, node]) => {
      const ref = node.inputs?.latent_image;
      return node.class_type === "SamplerCustomAdvanced" && isRef(ref) && ref[0] === release[0] && ref[1] === slot;
    });
    if (!samplerAt(2)) problems.push("low sampler does not consume release latent output 2");
    // No node except the release may consume the conditioning tensors.
    for (const [id, node] of Object.entries(graph)) {
      if (id === release[0]) continue;
      for (const [field, value] of Object.entries(node.inputs ?? {})) {
        if (isRef(value) && (value[0] === lowId || value[0] === highId) && value[1] === 0)
          problems.push(`node ${id}.${field} bypasses the conditioning release`);
      }
    }
    if (lowId && highId && low && high) {
      const plan: H3OptimizedPlan = { id: h3OptimizedProfile().id, templateSha256: h3OptimizedProfile().graph.sha256,
        nonce: String(nonce ?? ""), applied: true, guardId: guard[0], releaseId: release[0],
        normalizedSha256: h3OptimizedGraphHash(graph, { nonce: String(nonce ?? "") }), graphSha256: graphHash(graph) };
      return { ok: problems.length === 0, problems, plan };
    }
  }
  return { ok: problems.length === 0, problems };
}

export function workerEnvProblemsFrom(raw: string | null | undefined, expected: Record<string, string>): string[] {
  if (!raw) return ["managed worker environment unreadable"];
  const env: Record<string, string> = {};
  for (const chunk of raw.split("\0")) {
    const at = chunk.indexOf("=");
    if (at > 0) env[chunk.slice(0, at)] = chunk.slice(at + 1);
  }
  const problems: string[] = [];
  for (const [key, want] of Object.entries(expected)) {
    const got = env[key];
    if (got === undefined) problems.push(`${key} absent from the worker environment`);
    else if (got !== want) problems.push(`${key}=${JSON.stringify(got)} expected ${JSON.stringify(want)}`);
  }
  return problems;
}

export function readWorkerEnvironment(pid: number): string | null {
  try { return readFileSync(`/proc/${pid}/environ`).toString("utf8"); } catch { return null; }
}

export type H3RuntimeRunner = {
  workspaceComfy(park: boolean): Promise<Response>;
  supportsNodeClass(cls: string): Promise<boolean>;
};

const verifiedWorkers = new Map<string, true>();

/** Fail closed before the prompt is queued: the worker must carry the TE flags and node classes. */
export async function verifyH3OptimizedRuntime(runner: H3RuntimeRunner, plan: Pick<H3OptimizedPlan, "id">,
  deps: { readEnv?: (pid: number) => string | null; supportsClass?: (cls: string) => Promise<boolean> } = {}): Promise<void> {
  const profile = h3OptimizedProfile();
  const response = await runner.workspaceComfy(false);
  const body = await response.json().catch(() => null) as any;
  const pid = Number(body?.comfyui?.worker_pid ?? body?.worker_pid ?? body?.worker?.pid ?? 0);
  if (!Number.isInteger(pid) || pid <= 0)
    throw new Error("H3_OPTIMIZED_PROFILE_UNAVAILABLE: the managed ComfyUI worker is not running. Start the backend with the optimized profile environment, then retry.");
  const cacheKey = `${plan.id}:${pid}`;
  if (verifiedWorkers.has(cacheKey)) return;
  const expected = profile.workerEnv ?? profile.activation.variables;
  const problems = workerEnvProblemsFrom((deps.readEnv ?? readWorkerEnvironment)(pid), expected);
  for (const cls of H3_OPTIMIZED_CLASSES) {
    const has = await (deps.supportsClass ?? ((name: string) => runner.supportsNodeClass(name)))(cls);
    if (!has) problems.push(`${cls} is not installed in the ComfyUI worker`);
  }
  if (problems.length)
    throw new Error(`H3_OPTIMIZED_PROFILE_UNAVAILABLE: ${problems.join("; ")}. Restart the backend with run-backend.sh (RIVERFIELD_H3_PROFILE=optimized) and install the 1.1.0/dev node pack. The render was not submitted.`);
  verifiedWorkers.set(cacheKey, true);
}

/** Test/reset hook; the cache is keyed by worker pid and profile id. */
export function clearH3OptimizedRuntimeCache(): void {
  verifiedWorkers.clear();
}
