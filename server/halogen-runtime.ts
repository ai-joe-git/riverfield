// Riverfield-owned Halogen Flash runtime.
//
// The model, image and optimized launch profile already exist in the BlackRiver Workspace
// installation. Riverfield reads that immutable selection, then starts its own container so a
// Workspace update, stop or cleanup cannot unload Riverfield's writer. It never downloads a
// checkpoint, never pulls an image and never adopts a foreign container for stopping.
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { gttTotalMb, sampleResources } from "./dwd-batch.ts";

export const HALOGEN_TARGET_PRESET = "qwen4-35b-a3b-ht4-abliterated-mtp1207";
export const HALOGEN_TARGET_MODEL_ID = "qwen4-35b-a3b-abliterated";
export const HALOGEN_OWNED_CONTAINER = "riverfield-halogen-flash";
export const HALOGEN_FOREIGN_CONTAINERS = ["blackriver-halogen-flash"] as const;
export const HALOGEN_API_BASE = "http://127.0.0.1:8731";
export const HALOGEN_OWNER_LABEL = "io.riverfield.halogen";
const GIB = 1024 ** 3;

export type HalogenLaunchConfig = {
  engine: "podman" | "docker";
  image: string;
  runtimeVersion: string;
  container: string;
  apiBase: string;
  hostPort: number;
  modelDir: string;
  profile: string;
  context: number;
  prefillMaxTok: number;
  kv8: boolean;
  vision: boolean;
  weightsLock: boolean;
  init: boolean;
  checkpointVariant: string;
  checkpointRel: string;
  ngramRel?: string;
  tokenizerRel: string;
  visionRel?: string;
  /** The id the API serves (`HALOGEN_MODEL_ID`). */
  modelId: string;
  /** The checkpoint's own HGN header id, recorded for identity evidence. */
  checkpointModelId: string;
  sourceConfig: string;
};

export type HalogenHealth = {
  status?: string;
  model?: string;
  context?: number;
  vision?: { enabled?: boolean; [key: string]: unknown } | false | null;
  version?: string | { engine?: string; image?: string; [key: string]: unknown };
  engine?: { responds?: boolean; [key: string]: unknown };
  slots?: number;
  kv_pool_positions?: number;
  kv_cache?: string;
  checkpoint_format?: string;
  supported?: string[];
  sampling?: { implemented?: string[] };
  reasoning_effort_values?: string[];
  structured_output?: { enabled?: boolean; [key: string]: unknown };
  max_tokens_cap?: number;
  drafter_default?: string;
  drafters_available?: string[];
  prompt_cache?: { enabled?: boolean; mode?: number; [key: string]: unknown };
  [key: string]: unknown;
};

export type HalogenModels = {
  data?: Array<{
    id?: string;
    max_model_len?: number;
    context_length?: number;
    max_tokens_cap?: number;
    architecture?: { input_modalities?: string[] };
    [key: string]: unknown;
  }>;
};

export type HalogenStatus = {
  config: HalogenLaunchConfig;
  running: boolean;
  ready: boolean;
  external: boolean;
  containerRunning: boolean;
  model: string;
  context: number;
  vision: boolean;
  runtimeVersion: string;
  health: HalogenHealth | null;
  models: HalogenModels | null;
  identity: { ok: boolean; reasons: string[]; model: string };
};

type Capture = { code: number; stdout: string; stderr: string };
export type HalogenExec = (command: string, args: string[], options?: { timeout?: number; allowFailure?: boolean }) => Promise<Capture>;

const capture: HalogenExec = (command, args, options = {}) => new Promise((resolve) => {
  const timeout = options.timeout ?? 30_000;
  execFile(command, args, { timeout, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
    resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
  });
});

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const semverParts = (value = "") => {
  const m = String(value).replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)$/);
  return m ? m.slice(1).map(Number) : null;
};
const compareSemver = (a: string, b: string) => {
  const aa = semverParts(a), bb = semverParts(b);
  if (!aa || !bb) return a.localeCompare(b, undefined, { numeric: true });
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return 0;
};
const containerPath = (path: string) => path.split(sep).join("/");
const relativeModelPath = (root: string, path: string) => containerPath(relative(root, path));

export function readHgnModelId(path: string): string {
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(104);
    if (readSync(fd, header, 0, header.length, 0) !== header.length) return "";
    if (header.toString("ascii", 0, 4) !== "HGN1") return "";
    return header.subarray(40).toString("utf8").replace(/\0.*$/s, "").trim();
  } finally {
    closeSync(fd);
  }
}

function presetCandidates(modelDir: string, variant: string): string[] {
  const presets = join(modelDir, "presets");
  if (!existsSync(presets)) return [];
  return readdirSync(presets, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${variant}-`))
    .map((entry) => join(presets, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

export function locateHalogenPreset(modelDir: string, variant: string): {
  directory: string; checkpoint: string; ngram?: string; tokenizer: string; vision?: string;
} {
  for (const directory of presetCandidates(modelDir, variant)) {
    const checkpoint = join(directory, `${variant}.hgn`);
    if (!existsSync(checkpoint)) continue;
    const tokenizer = join(directory, "tokenizer");
    if (!existsSync(tokenizer)) continue;
    const files = readdirSync(directory);
    const ngram = files.find((name) => /ngram.*\.hgn$/i.test(name));
    const vision = files.find((name) => /vision.*\.hgn$/i.test(name));
    return {
      directory, checkpoint,
      ...(ngram ? { ngram: join(directory, ngram) } : {}),
      tokenizer,
      ...(vision ? { vision: join(directory, vision) } : {}),
    };
  }
  throw new Error(`Halogen preset ${variant} is not installed under ${join(modelDir, "presets")}.`);
}

/** Read the exact launch selection BlackRiver already validated. Read-only: nothing is rewritten. */
export function readHalogenLaunchConfig({
  root = join(homedir(), "BlackRiver-Halogen"),
  env = process.env,
}: { root?: string; env?: NodeJS.ProcessEnv } = {}): HalogenLaunchConfig {
  const sourceConfig = join(root, "owned-launch.json");
  if (!existsSync(sourceConfig)) throw new Error(`Halogen launch configuration not found at ${sourceConfig}.`);
  const raw = JSON.parse(readFileSync(sourceConfig, "utf8")) as { engine?: string; config?: Record<string, any> } & Record<string, any>;
  const config = (raw.config ?? raw) as Record<string, any>;
  const weights = config.weights ?? {};
  const variant = String(env.RIVERFIELD_HALOGEN_PRESET || weights.checkpointVariant || "");
  if (!variant) throw new Error("Halogen launch configuration names no checkpoint preset.");
  if (variant !== HALOGEN_TARGET_PRESET && env.RIVERFIELD_HALOGEN_ALLOW_OTHER_PRESET !== "1")
    throw new Error(`Halogen is configured for ${variant}, but Riverfield's first integration requires ${HALOGEN_TARGET_PRESET}. Select the target preset in BlackRiver, or set RIVERFIELD_HALOGEN_ALLOW_OTHER_PRESET=1 explicitly.`);
  if (weights.ggufPath) throw new Error("Riverfield's native Halogen integration supports the installed preset only, not a BYOG GGUF.");
  const modelDir = String(env.RIVERFIELD_HALOGEN_MODEL_DIR || join(root, "models"));
  if (!existsSync(modelDir)) throw new Error(`Halogen model directory not found: ${modelDir}.`);
  const preset = locateHalogenPreset(modelDir, variant);
  const profile = String(env.RIVERFIELD_HALOGEN_PROFILE || config.profile || "1m");
  const context = profile === "1m" ? 1_048_576 : profile === "native" ? 262_144 : 1_048_576;
  const prefillMaxTok = Number(env.RIVERFIELD_HALOGEN_PREFILL_MAX_TOK || config.prefillMaxTok || (profile === "1m" ? 8192 : 32768));
  if (!Number.isSafeInteger(prefillMaxTok) || prefillMaxTok < 1024) throw new Error("Invalid Halogen prefill budget.");
  const kv8 = env.RIVERFIELD_HALOGEN_KV8 !== undefined ? env.RIVERFIELD_HALOGEN_KV8 !== "0" : weights.kv8 === true;
  const vision = env.RIVERFIELD_HALOGEN_VISION !== undefined ? env.RIVERFIELD_HALOGEN_VISION !== "0" : config.vision !== false;
  const checkpointRel = relativeModelPath(modelDir, preset.checkpoint);
  const tokenizerRel = relativeModelPath(modelDir, preset.tokenizer);
  if (variant === HALOGEN_TARGET_PRESET && !preset.ngram)
    throw new Error(`The IQ4_NL N-gram table is missing beside ${preset.checkpoint}.`);
  const ngramRel = preset.ngram ? relativeModelPath(modelDir, preset.ngram) : undefined;
  const visionRel = preset.vision ? relativeModelPath(modelDir, preset.vision) : undefined;
  if (vision && !visionRel) throw new Error(`Halogen vision is enabled but no vision tower was found beside ${preset.checkpoint}.`);
  const image = String(env.RIVERFIELD_HALOGEN_IMAGE || config.image || "");
  const runtimeVersion = String(config.runtimeVersion || image.split(":").at(-1) || "");
  if (!image) throw new Error("Halogen launch configuration names no runtime image.");
  const checkpointModelId = readHgnModelId(preset.checkpoint);
  if (variant === HALOGEN_TARGET_PRESET && checkpointModelId && !checkpointModelId.startsWith("qwen4-35b-a3b"))
    throw new Error(`The selected checkpoint declares ${checkpointModelId}, not a Qwen4-35B-A3B model.`);
  const apiBase = String(env.RIVERFIELD_HALOGEN_API_BASE || HALOGEN_API_BASE).replace(/\/+$/, "");
  const hostPort = Number(new URL(apiBase).port || 8731);
  return {
    engine: (String(raw.engine || "podman") as "podman" | "docker"),
    image, runtimeVersion,
    container: String(env.RIVERFIELD_HALOGEN_CONTAINER || HALOGEN_OWNED_CONTAINER),
    apiBase, hostPort, modelDir, profile, context, prefillMaxTok, kv8, vision,
    weightsLock: profile === "1m",
    init: true,
    checkpointVariant: variant,
    checkpointRel,
    ...(ngramRel ? { ngramRel } : {}),
    tokenizerRel,
    ...(visionRel ? { visionRel } : {}),
    // BlackRiver serves the preset under its catalog id; the checkpoint header is stored as
    // separate identity evidence. The engine still validates the checkpoint's own tensors.
    modelId: variant === HALOGEN_TARGET_PRESET ? HALOGEN_TARGET_MODEL_ID : String(config.modelId || HALOGEN_TARGET_MODEL_ID),
    checkpointModelId,
    sourceConfig,
  };
}

function configFingerprint(config: HalogenLaunchConfig): string {
  return createHash("sha256").update(JSON.stringify({
    image: config.image, checkpoint: config.checkpointRel, ngram: config.ngramRel ?? "",
    tokenizer: config.tokenizerRel, vision: config.visionRel ?? "", profile: config.profile,
    prefill: config.prefillMaxTok, kv8: config.kv8, visionEnabled: config.vision, model: config.modelId,
  })).digest("hex").slice(0, 16);
}

/** Exact optimized launch. Exported so CPU tests can assert it without starting podman. */
export function buildHalogenRunArgs(config: HalogenLaunchConfig): string[] {
  const args = [
    "run", "-d", "--pull=never", "--name", config.container,
    "--label", `${HALOGEN_OWNER_LABEL}=1`,
    "--label", `${HALOGEN_OWNER_LABEL}.config=${configFingerprint(config)}`,
    "-p", `127.0.0.1:${config.hostPort}:8731`,
    "--device", "/dev/kfd", "--device", "/dev/dri",
  ];
  if (config.engine === "podman") args.push("--group-add", "keep-groups");
  else args.push("--group-add", "video", "--group-add", "render");
  if (config.init) args.push("--init");
  args.push("--security-opt", "seccomp=unconfined", "--ipc=host", "--ulimit", "memlock=-1:-1");
  const environment: Record<string, string | undefined> = {
    HALOGEN_CTX: String(config.context),
    HALOGEN_CHECKPOINT: `/models/${config.checkpointRel}`,
    ...(config.ngramRel ? { HALOGEN_NGRAM_TABLE: `/models/${config.ngramRel}` } : {}),
    HALOGEN_TOKENIZER: `/models/${config.tokenizerRel}`,
    HALOGEN_MODEL_ID: config.modelId,
    HALOGEN_CK_OVERLAY: "none",
    TMPDIR: "/tmp",
    ...(config.kv8 ? { HALOGEN_KV8: "1" } : {}),
    ...(config.weightsLock ? { HALOGEN_WEIGHTS_LOCK: "1" } : {}),
    HALOGEN_KV_SLOTS: "1",
    HALOGEN_KV_POOL_POSITIONS: String(config.context),
    HALOGEN_MAX_TOK: String(config.prefillMaxTok),
    HALOGEN_DRAFTER_DEFAULT: "1",
    HALOGEN_PROMPT_CACHE: "2",
    HALOGEN_RETRY_GRACE_S: "0",
    ...(config.vision && config.visionRel ? { HALOGEN_VISION_TOWER: `/models/${config.visionRel}` } : {}),
    HALOGEN_MAX_TOKENS_CAP: String(config.context),
    HALOGEN_QUEUE_TIMEOUT: String(Math.ceil(config.context / 10) + 1800),
    HALOGEN_KEEPALIVE_TIMEOUT: "300",
    HALOGEN_SSE_KEEPALIVE_S: "10",
  };
  for (const [name, value] of Object.entries(environment)) if (value !== undefined) args.push("-e", `${name}=${value}`);
  args.push("-v", `${config.modelDir}:/models:ro`, config.image);
  return args;
}

export function verifyHalogenIdentity(health: HalogenHealth | null, models: HalogenModels | null, config: HalogenLaunchConfig): { ok: boolean; reasons: string[]; model: string } {
  const reasons: string[] = [];
  const entry = models?.data?.[0];
  const model = String(entry?.id ?? health?.model ?? "");
  if (!health) reasons.push("the API did not answer /health");
  else {
    if (health.status !== "ok") reasons.push(`/health status is ${String(health.status || "unknown")}`);
    if (health.engine?.responds === false) reasons.push("the engine is not responding");
    if (Number(health.context) !== config.context) reasons.push(`context ${String(health.context)} != ${config.context}`);
    if (health.checkpoint_format && health.checkpoint_format !== "hgn") reasons.push(`checkpoint format ${health.checkpoint_format} != hgn`);
    if (health.slots !== undefined && Number(health.slots) !== 1) reasons.push(`slots ${health.slots} != 1`);
    if (config.kv8 && health.kv_cache && !/8|q8/i.test(String(health.kv_cache))) reasons.push(`KV cache ${health.kv_cache} is not 8-bit`);
  }
  if (model !== config.modelId) reasons.push(`served model ${model || "(none)"} != ${config.modelId}`);
  if (config.vision) {
    const enabled = health?.vision !== false && (health?.vision as { enabled?: boolean } | null | undefined)?.enabled !== false
      && (health?.vision !== undefined || entry?.architecture?.input_modalities?.includes("image") === true);
    if (!enabled) reasons.push("vision is not enabled");
  }
  return { ok: reasons.length === 0, reasons, model };
}

type ContainerRow = { name: string; status: string; image: string };

/** GTT release is proven only by a measured drop. Unknown samples never prove a release. */
export function gttReleaseVerified(beforeMb: number | null | undefined, afterMb: number | null | undefined, baselineMb: number | null | undefined): boolean {
  if (typeof beforeMb !== "number" || typeof afterMb !== "number") return false;
  if (afterMb <= beforeMb - 4 * 1024) return true;
  return typeof baselineMb === "number" && afterMb <= baselineMb + 4 * 1024;
}

export class HalogenRuntime {
  private configCache: HalogenLaunchConfig | null = null;
  private starting: Promise<HalogenStatus> | null = null;
  /** GTT in use before Riverfield created its container. Used to prove release, not just
   *  that the HTTP endpoint stopped answering. */
  private baselineGttMb: number | null = null;
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  private exec: HalogenExec;
  private fetchImpl: typeof fetch;
  private sleep: (ms: number) => Promise<void>;

  constructor({ root = join(homedir(), "BlackRiver-Halogen"), env = process.env, exec = capture, fetchImpl = fetch, sleep = pause }: {
    root?: string; env?: NodeJS.ProcessEnv; exec?: HalogenExec; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>;
  } = {}) {
    this.root = root; this.env = env; this.exec = exec; this.fetchImpl = fetchImpl; this.sleep = sleep;
  }

  config(force = false): HalogenLaunchConfig {
    if (force || !this.configCache) this.configCache = readHalogenLaunchConfig({ root: this.root, env: this.env });
    return this.configCache;
  }

  configured(): boolean { return this.configurationError() === null; }

  /** The exact reason the managed launch selection is unusable, or null. Never swallowed. */
  configurationError(force = false): string | null {
    try { this.config(force); return null; }
    catch (error) { return (error as Error).message || String(error); }
  }

  private async json<T>(path: string, timeout: number): Promise<T | null> {
    const config = this.config();
    try {
      const response = await this.fetchImpl(`${config.apiBase}${path}`, { signal: AbortSignal.timeout(timeout) });
      if (!response.ok) return null;
      return await response.json() as T;
    } catch { return null; }
  }

  async health(timeout = 2500): Promise<HalogenHealth | null> { return this.json<HalogenHealth>("/health", timeout); }
  async models(timeout = 2500): Promise<HalogenModels | null> { return this.json<HalogenModels>("/v1/models", timeout); }

  /** `null` means the engine could not be queried. A missing listing must never be mistaken
   *  for proof that the container is absent. */
  private async containers(): Promise<ContainerRow[] | null> {
    const config = this.config();
    const result = await this.exec(config.engine, ["ps", "-a", "--format", "{{.Names}}\t{{.Status}}\t{{.Image}}"], { timeout: 8000, allowFailure: true });
    if (result.code !== 0) return null;
    return result.stdout.split(/\r?\n/).map((line) => {
      const [name = "", status = "", image = ""] = line.split("\t");
      return { name: name.trim(), status: status.trim(), image: image.trim() };
    }).filter((row) => row.name);
  }

  /** Verify absence from a successful full listing, not from a failed inspect. */
  private async verifiedAbsent(name: string): Promise<boolean> {
    const rows = await this.containers();
    return rows !== null && !rows.some((row) => row.name === name);
  }

  private static running(row: ContainerRow | undefined) { return !!row && /^Up\b/i.test(row.status); }

  private async inspect(name: string, format: string): Promise<string> {
    const config = this.config();
    const result = await this.exec(config.engine, ["inspect", name, "--format", format], { timeout: 6000, allowFailure: true });
    return result.code === 0 ? result.stdout.trim() : "";
  }

  private async owned(name: string): Promise<boolean> {
    const labels = await this.inspect(name, "{{json .Config.Labels}}");
    if (!labels) return false;
    try { return (JSON.parse(labels) as Record<string, unknown>)[HALOGEN_OWNER_LABEL] === "1"; } catch { return false; }
  }

  async status(): Promise<HalogenStatus> {
    const config = this.config();
    const [health, models, rows] = await Promise.all([this.health(1800), this.models(2200), this.containers()]);
    if (rows === null) this.env; // a failed listing is reported as external/unknown below
    const own = rows?.find((row) => row.name === config.container);
    const foreign = rows?.find((row) => (HALOGEN_FOREIGN_CONTAINERS as readonly string[]).includes(row.name));
    const ready = !!health && health.status === "ok" && health.engine?.responds !== false;
    const containerRunning = HalogenRuntime.running(own);
    const external = ready && !containerRunning || (!own && HalogenRuntime.running(foreign));
    const identity = verifyHalogenIdentity(health, models, config);
    return {
      config, running: containerRunning || ready || HalogenRuntime.running(foreign), ready, external,
      containerRunning, model: identity.model, context: Number(health?.context || 0),
      vision: !!health?.vision && (health.vision as { enabled?: boolean }).enabled !== false,
      runtimeVersion: typeof health?.version === "string" ? health.version : String(health?.version?.engine || health?.version?.image || config.runtimeVersion),
      health, models, identity,
    };
  }

  async identity(): Promise<{ ok: boolean; reasons: string[]; model: string }> {
    const config = this.config();
    return verifyHalogenIdentity(await this.health(), await this.models(), config);
  }

  private preflight(config: HalogenLaunchConfig): void {
    const sample = sampleResources();
    const unverified = this.env.RIVERFIELD_ALLOW_UNVERIFIED_GPU === "1";
    const minFreeGiB = Number(this.env.RIVERFIELD_HALOGEN_MIN_FREE_GIB || 48);
    if (!Number.isFinite(sample.ramAvailableMb)) {
      if (!unverified) throw new Error("System memory telemetry is unavailable; refusing to start Halogen without a verified free-memory floor. Set RIVERFIELD_ALLOW_UNVERIFIED_GPU=1 only if you accept an unmeasured start.");
    } else if ((sample.ramAvailableMb as number) < minFreeGiB * 1024) {
      throw new Error(`Halogen needs about ${minFreeGiB} GiB free; only ${Math.round((sample.ramAvailableMb as number) / 1024)} GiB is available. Release ComfyUI models first.`);
    }
    const total = gttTotalMb();
    if (!total || !Number.isFinite(sample.gttUsedMb)) {
      if (!unverified) throw new Error("GPU GTT telemetry is unavailable; refusing to start Halogen without a verified free-VRAM floor. Set RIVERFIELD_ALLOW_UNVERIFIED_GPU=1 only if you accept an unmeasured start.");
    } else {
      const freeGiB = (total - (sample.gttUsedMb as number)) / 1024;
      if (freeGiB < 18)
        throw new Error(`Halogen needs about 18 GiB free GTT; only ${freeGiB.toFixed(1)} GiB is available. Stop other GPU workloads first.`);
    }
    const port = config.hostPort;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Halogen API port.");
  }

  private async waitReady(config: HalogenLaunchConfig, timeoutMs: number, signal?: AbortSignal): Promise<HalogenStatus> {
    const deadline = Date.now() + timeoutMs;
    let last: HalogenStatus | null = null;
    for (;;) {
      signal?.throwIfAborted();
      last = await this.status();
      if (last.ready && last.identity.ok) return last;
      if (Date.now() >= deadline) return last;
      await this.sleep(1000);
    }
  }

  private async logsOf(config: HalogenLaunchConfig, lines = 120): Promise<string> {
    const result = await this.exec(config.engine, ["logs", "--tail", String(lines), config.container], { timeout: 12000, allowFailure: true });
    return [result.stdout, result.stderr].filter(Boolean).join("\n").trim().slice(-12000);
  }

  async ensure(signal?: AbortSignal): Promise<HalogenStatus> {
    if (this.starting) return this.starting;
    this.starting = this.ensureOnce(signal).finally(() => { this.starting = null; });
    return this.starting;
  }

  private async ensureOnce(signal?: AbortSignal): Promise<HalogenStatus> {
    const config = this.config();
    const timeoutMs = Number(this.env.RIVERFIELD_HALOGEN_START_TIMEOUT_MS || 10 * 60_000);
    const current = await this.status();
    if (current.ready) {
      if (!current.identity.ok)
        throw new Error(`Halogen is answering on ${config.apiBase}, but it does not match the Riverfield target: ${current.identity.reasons.join("; ")}.`);
      return current;
    }
    if (current.running) {
      const waited = await this.waitReady(config, timeoutMs, signal);
      if (waited.ready && waited.identity.ok) return waited;
      throw new Error(`A Halogen container is already running but did not become ready (${waited.identity.reasons.join("; ") || "no identity answer"}). It will not be duplicated. Logs:\n${await this.logsOf(config, 80)}`);
    }
    this.preflight(config);
    this.baselineGttMb = sampleResources().gttUsedMb ?? null;
    const ownState = await this.inspect(config.container, "{{.State.Status}}");
    if (ownState) {
      if (!await this.owned(config.container))
        throw new Error(`A foreign container named ${config.container} exists. Riverfield will not start or modify it.`);
      const started = await this.exec(config.engine, ["start", config.container], { timeout: 120000, allowFailure: true });
      if (started.code !== 0) throw new Error(`Could not start the Riverfield Halogen container: ${(started.stderr || started.stdout).slice(-2000)}`);
    } else {
      const run = await this.exec(config.engine, buildHalogenRunArgs(config), { timeout: 120000, allowFailure: true });
      if (run.code !== 0) throw new Error(`Could not create the Riverfield Halogen container: ${(run.stderr || run.stdout).slice(-2000)}`);
    }
    const waited = await this.waitReady(config, timeoutMs, signal);
    if (waited.ready && waited.identity.ok) return waited;
    const logs = await this.logsOf(config, 160);
    await this.stopOwned().catch(() => undefined);
    throw new Error(`Halogen did not become ready with the target model (${waited.identity.reasons.join("; ") || "no identity answer"}). The failed Riverfield container was stopped. Logs:\n${logs}`);
  }

  private async waitContainerGone(config: HalogenLaunchConfig, timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.inspect(config.container, "{{.State.Status}}");
      if (!state || !/^(running|up|restarting|paused)$/i.test(state)) {
        // Inspect can fail for reasons other than absence; require a successful listing too.
        if (await this.verifiedAbsent(config.container)) return true;
      }
      if (Date.now() >= deadline) return false;
      await this.sleep(500);
    }
  }

  async stopOwned(): Promise<{ stopped: boolean; external: boolean; verifiedGone: boolean }> {
    const config = this.config();
    const state = await this.inspect(config.container, "{{.State.Status}}");
    if (!state) {
      // Never report "gone" unless a successful container listing proves it.
      const absent = await this.verifiedAbsent(config.container);
      return { stopped: false, external: false, verifiedGone: absent };
    }
    if (!await this.owned(config.container)) return { stopped: false, external: true, verifiedGone: false };
    await this.exec(config.engine, ["stop", "-t", "30", config.container], { timeout: 60000, allowFailure: true });
    await this.exec(config.engine, ["rm", "-f", config.container], { timeout: 30000, allowFailure: true });
    const verifiedGone = await this.waitContainerGone(config);
    return { stopped: true, external: false, verifiedGone };
  }

  /** A heavy ComfyUI render must not share the GPU with a resident Halogen model. */
  async parkForComfy(signal?: AbortSignal): Promise<{ parked: boolean; external: boolean; coexisting: boolean }> {
    if (["0", "false", "no", "off"].includes(String(this.env.RIVERFIELD_HALOGEN ?? "1").toLowerCase()))
      return { parked: false, external: false, coexisting: false };
    if (!this.configured()) return { parked: false, external: false, coexisting: false };
    const status = await this.status();
    if (!status.running) return { parked: false, external: false, coexisting: false };
    if (status.external) {
      if (this.env.RIVERFIELD_HALOGEN_ALLOW_COEXIST === "1") return { parked: false, external: true, coexisting: true };
      throw new Error(`Halogen is running outside Riverfield on ${status.config.apiBase}. Stop that instance before a heavy ComfyUI render, or set RIVERFIELD_HALOGEN_ALLOW_COEXIST=1 explicitly.`);
    }
    if (!status.containerRunning) {
      // A ready API without Riverfield's container is external even if podman could not list it.
      if (this.env.RIVERFIELD_HALOGEN_ALLOW_COEXIST === "1") return { parked: false, external: true, coexisting: true };
      throw new Error(`Halogen answers on ${status.config.apiBase} but is not a Riverfield-owned container. Refusing to stop it.`);
    }
    const beforeStopGtt = sampleResources().gttUsedMb ?? null;
    const unverified = this.env.RIVERFIELD_ALLOW_UNVERIFIED_GPU === "1";
    const stopped = await this.stopOwned();
    const deadline = Date.now() + 60_000;
    let lastState = "";
    let lastHealth = true;
    let lastGtt = beforeStopGtt;
    let lastAbsent = false;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      lastState = await this.inspect(status.config.container, "{{.State.Status}}");
      lastHealth = !!(await this.health(1200));
      const sample = sampleResources();
      lastGtt = sample.gttUsedMb ?? lastGtt;
      lastAbsent = await this.verifiedAbsent(status.config.container);
      const containerGone = lastAbsent && (!lastState || !/^(running|up|restarting|paused)$/i.test(lastState));
      // Release is only proven by a measured drop. Unknown telemetry is not a release.
      const gttReleased = gttReleaseVerified(beforeStopGtt, sample.gttUsedMb, this.baselineGttMb);
      if (stopped.verifiedGone && containerGone && !lastHealth && (gttReleased || unverified))
        return { parked: stopped.stopped, external: false, coexisting: false };
      await this.sleep(500);
    }
    throw new Error(`Halogen did not release the GPU cleanly (container ${lastState || (lastAbsent ? "absent" : "unverified")}, API ${lastHealth ? "answering" : "gone"}, GTT ${lastGtt ?? "unmeasured"} MB vs ${beforeStopGtt ?? "unmeasured"} MB before stop). ComfyUI was not started.`);
  }

  async logs(lines = 160): Promise<string> {
    return this.logsOf(this.config(), lines);
  }
}
