// CPU-only production integration check for the H3 optimized profile. It builds the exact
// Studio/DWD Ref2VA child graph, applies the profile, verifies every required node/link/flag and
// reports whether the managed worker is ready. No prompt is submitted and no media is generated.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { applyInputs, resolveValues, Runner, type Values } from "../server/runner.ts";
import {
  applyH3OptimizedGraph, createH3OptimizedPlan, h3OptimizedProfile, h3OptimizedProfileSelected,
  verifyH3OptimizedGraph, verifyH3OptimizedRuntime, workerEnvProblemsFrom, readWorkerEnvironment,
} from "../server/h3-optimized-profile.ts";

const root = repoRoot();
const profile = h3OptimizedProfile(root);
const app = loadRegistry(root).apps.find((row) => row.id === "h3-dwd-ultraframe")!;
const graph = JSON.parse(readFileSync(app.workflowPath!, "utf8")) as Record<string, any>;
const image = (name: string) => ({ bytes: new Uint8Array([137, 80, 78, 71]), name, type: "image/png" });
const values: Values = {
  prompt: "subject_definitions: <Subject 1> is Akari in <Picture 1>.\nsummary: [reference generation] Akari turns to the window.\ndetailed_description: <Subject 1> turns to the rain-streaked window.\noverall_soundscape: Rain.\nnon_diegetic_music: N/A.",
  frames: 124, mode: "2+1 Fast (3 steps — Recommended)", resolution_preset: "Custom (use Low-Res & High-Res below)",
  low_res_width: 640, low_res_height: 352, high_res_width: 1280, high_res_height: 704, seed: 4015,
  image1: image("ref1.png"), image2: image("ref2.png"), image3: image("ref3.png"), image4: image("ref4.png"),
};
applyInputs(app, resolveValues(app, values), {
  json: graph,
  setInput(node, field, value) { graph[node].inputs = { ...(graph[node].inputs ?? {}), [field]: value }; },
}, () => "asset");

const plan = createH3OptimizedPlan();
applyH3OptimizedGraph(graph, plan);
const checked = verifyH3OptimizedGraph(graph);
const installedPack = join("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/custom_nodes/riverfield-nodes");
const packFiles = ["h3_barrier.py", "h3_vlm_budget.py"].map((file) => ({ file, present: existsSync(join(installedPack, "nodes", file)) }));
const backendScript = readFileSync(join(root, "run-backend.sh"), "utf8");
const profileEnv = profile.workerEnv ?? profile.activation.variables;
const backendFlags = Object.keys(profileEnv).map((key) => ({ key, exported: backendScript.includes(`export ${key}=`) || backendScript.includes(`export ${key}="`) }));

function gatewayPid(): number | null {
  try {
    const base = new URL(process.env.COMFY_BASE_URL ?? "http://127.0.0.1:8000");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) return null;
    const output = execFileSync("ss", ["-ltnp", `sport = :${base.port || "80"}`], { encoding: "utf8" });
    return Number(/pid=(\d+)/.exec(output)?.[1] ?? 0) || null;
  } catch { return null; }
}

const runner = new Runner();
let worker: Record<string, unknown> = { state: "unknown" };
const gateway = (() => {
  const pid = gatewayPid();
  if (!pid) return { pid: null, env: "gateway not found" };
  return { pid, problems: workerEnvProblemsFrom(readWorkerEnvironment(pid), profileEnv) };
})();
try {
  await runner.ping();
  const response = await runner.workspaceComfy(false);
  const body = await response.json().catch(() => ({})) as any;
  const pid = Number(body?.comfyui?.worker_pid ?? body?.worker_pid ?? 0);
  if (!pid) worker = { state: body?.state ?? "parked", env: "deferred: the worker starts on the next render" };
  else {
    const env = workerEnvProblemsFrom(readWorkerEnvironment(pid), profileEnv);
    const classes: Record<string, boolean> = {};
    for (const cls of ["RiverFieldConditioningGuard", "RiverFieldConditioningRelease", "RiverFieldH3Ref2VAVlmBudget"])
      classes[cls] = await runner.supportsNodeClass(cls);
    worker = { state: "running", pid, envProblems: env, classes };
    try { await verifyH3OptimizedRuntime(runner, plan); worker.verified = true; }
    catch (error) { worker.verified = false; worker.error = (error as Error).message; }
  }
} catch (error) {
  worker = { state: "unreachable", error: (error as Error).message };
}

const report = {
  schema: 1,
  checkedAt: new Date().toISOString(),
  profile: { id: profile.id, status: profile.status, baselineCommit: profile.baselineCommit,
    selectedByDefault: h3OptimizedProfileSelected({}), optOut: profile.activation.optOut,
    template: profile.graph.template, templateSha256: profile.graph.sha256, nonce: plan.nonce },
  trigger: { app: app.id, path: "Studio/DWD Director -> startDwdBatch -> startRun -> Runner.submit" },
  graph: { ok: checked.ok, problems: checked.problems, graphSha256: plan.graphSha256, normalizedSha256: plan.normalizedSha256,
    guard: plan.guardId, release: plan.releaseId,
    low: { class: graph["13"].class_type, refImageSize: graph["13"].inputs.ref_image_size },
    high: { class: graph["14"].class_type, refImageSize: graph["14"].inputs.ref_image_size,
      vlmRefSize: graph["14"].inputs.vlm_ref_size, vlmRefMegapixels: graph["14"].inputs.vlm_ref_megapixels },
    guardCap: graph[plan.guardId!].inputs.guard_cap_mb, releaseCap: graph[plan.releaseId!].inputs.release_cap_mb,
    configModel: graph[graph[plan.guardId!].inputs.width[0]].inputs.model,
    lowGuider: graph["17"].inputs.conditioning, highGuider: graph["21"].inputs.conditioning, lowLatent: graph["18"].inputs.latent_image },
  installation: { pack: realpathSync(installedPack), packFiles,
    classesPresent: packFiles.every((row) => row.present) },
  backend: { flags: backendFlags, gateway },
  worker,
  ready: checked.ok && packFiles.every((row) => row.present) && backendFlags.every((row) => row.exported)
    && (worker.verified === true || (worker.state === "parked" && (gateway.problems?.length ?? 1) === 0)),
  requiresBackendRestart: worker.state === "parked" && (gateway.problems?.length ?? 0) > 0,
  readyAfterBackendRestart: checked.ok && packFiles.every((row) => row.present) && backendFlags.every((row) => row.exported),
  caveat: worker.state === "parked"
    ? (gateway.problems?.length ?? 0) > 0
      ? `The current gateway worker environment is missing: ${gateway.problems!.join("; ")}. Restart the backend with run-backend.sh so the next worker inherits the optimized flags; the submit-time preflight still fails closed until then.`
      : "The worker is parked; the submit-time preflight starts it, reads /proc and verifies the TE flags and node classes before queueing the prompt."
    : worker.verified === true ? "Worker verified." : "Worker is not ready; restart the backend with run-backend.sh after installing the 1.1.0/dev node pack.",
};
const directory = join(root, "docs", "validation", "h3-optimized");
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, "production-integration.json"), JSON.stringify(report, null, 2));
writeFileSync(join(directory, "profile-graph.json"), JSON.stringify(graph, null, 1));
console.log(JSON.stringify(report, null, 2));
