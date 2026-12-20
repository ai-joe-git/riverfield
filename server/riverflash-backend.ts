// RiverFlash native video backend adapter for Riverfield.
//
// RiverFlash remains an independent project: this module only prepares a constrained,
// structured argv for the configured `rf_cli` executable, runs it as a child process with
// `shell: false`, streams its progress/logs into Riverfield's existing History job lifecycle,
// and records a complete generation receipt. There is no PyTorch, ComfyUI or Python in this
// backend and no silent fallback: an explicitly selected ComfyUI backend is a separate path.
import { spawn, execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, createReadStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ComfyEvent } from "@comfyorg/sdk";
import { InputError } from "./input-error.ts";
import type { JobLike, Status, Entry } from "./history.ts";
import type { App } from "./registry.ts";
import type { FileValue, Values } from "./runner.ts";

const execFileAsync = promisify(execFile);

/** The RiverFlash revision validated for this Riverfield integration. Updated only with a
 *  newly executed production validation; receipts record it and optionally verify the checkout. */
export const RIVERFLASH_PINNED_REVISION = "9328cb11c9375cc0cd672e8f89beb0a2edfd6232";

export const RIVERFLASH_ADAPTER_VERSION = "riverfield-riverflash-adapter-v1";
export const RIVERFLASH_DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const RIVERFLASH_PROFILES = {
  "h3-ref2va-dwd2step-spark": {
    id: "h3-ref2va-dwd2step-spark",
    description: "H3 Ref2VA V8: FL2VA INT8 ConvRot DiT + true multi-reference conditioning + pi-H3 1.5 2/4-step DWD + pi-Flow + attention-profile v8; native video and audio; no video VAE decode.",
  },
  "h3-fl2va-dwd2step-v8": {
    id: "h3-fl2va-dwd2step-v8",
    description: "H3 FL2VA/I2VA/L2VA/T2VA V8: FL2VA INT8 ConvRot DiT + optional first/last frame conditioning + pi-H3 1.5 2/4-step DWD + pi-Flow + attention-profile v8; native video and audio; no video VAE decode.",
  },
  "relayvsr-upscale": {
    id: "relayvsr-upscale",
    description: "Native RelayVSR x2/x4 video upscaling; original FPS, frame count and audio preserved.",
  },
} as const;

export type RiverFlashProfileId = keyof typeof RIVERFLASH_PROFILES;
export type RiverFlashH3ProfileId = "h3-ref2va-dwd2step-spark" | "h3-fl2va-dwd2step-v8";
export function isH3RiverFlashProfile(profile: string): profile is RiverFlashH3ProfileId {
  return profile === "h3-ref2va-dwd2step-spark" || profile === "h3-fl2va-dwd2step-v8";
}

export type RiverFlashManifest = {
  profile: RiverFlashProfileId;
  comfyui_app?: string;
  capabilities?: Record<string, unknown>;
};

export type RiverFlashConfig = {
  executable: string;
  modelsDir: string;
  sourceDir?: string;
  timeoutMs: number;
  env: Record<string, string>;
};

export type RiverFlashAvailability = {
  available: boolean;
  executable: string;
  executableAvailable: boolean;
  modelsDir: string;
  modelsDirAvailable: boolean;
  pinnedRevision: string;
  pinned_revision: string;
  revisionVerified: boolean;
  revision_verified: boolean;
  revision: string;
  engineRevision: string;
  engine_revision: string;
  engineRevisionVerified: boolean;
  engine_revision_verified: boolean;
  revisionDetails?: string;
  revisionSource?: "git" | "pinned";
  engineRevisionDetails?: string;
  engine_revision_details?: string;
  revision_details?: string;
  missingModels: string[];
  configError?: string;
};

export type RiverFlashModelStatus = {
  file: string;
  dir: string;
  relative: string;
  optional: boolean;
  available: boolean;
  bytes: number | null;
  repo?: string;
  gb?: number;
  phase?: string;
  license?: string;
};

export function isRiverFlashApp(app: Pick<App, "riverflash"> | undefined | null): boolean {
  return Boolean(app?.riverflash?.profile);
}

function truthy(value: unknown): boolean {
  return value === true || value === "true" || value === "1" || value === "on";
}

export function parseRiverFlashEnv(env: NodeJS.ProcessEnv = process.env): RiverFlashConfig {
  const executableRaw = String(env.RIVERFLASH_BIN ?? env.RIVERFLASH_EXECUTABLE ?? "rf_cli").trim();
  if (!executableRaw) throw new Error("RIVERFLASH_BIN is empty.");
  let executable = executableRaw;
  if (!executableRaw.includes("/") && !executableRaw.includes("\\")) {
    const found = (env.PATH ?? "").split(":").map((dir) => join(dir, executableRaw)).find((path) => existsSync(path));
    if (found) executable = found;
  }
  executable = resolve(executable);
  const modelsDir = String(env.RIVERFLASH_MODELS ?? env.TELA_MODELS ?? "").trim();
  const timeoutRaw = String(env.RIVERFLASH_TIMEOUT_MS ?? "").trim();
  let timeoutMs = RIVERFLASH_DEFAULT_TIMEOUT_MS;
  if (timeoutRaw) {
    const parsed = Number(timeoutRaw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error("RIVERFLASH_TIMEOUT_MS must be a positive integer in milliseconds.");
    timeoutMs = parsed;
  }
  const extra: Record<string, string> = {};
  const rawExtra = String(env.RIVERFLASH_ENV ?? "").trim();
  if (rawExtra) {
    let parsed: unknown;
    try { parsed = JSON.parse(rawExtra); } catch { throw new Error("RIVERFLASH_ENV must be a JSON object of environment string values."); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("RIVERFLASH_ENV must be a JSON object of environment string values.");
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`RIVERFLASH_ENV has an invalid variable name: ${key}`);
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
        throw new Error(`RIVERFLASH_ENV.${key} must be a string, number or boolean.`);
      extra[key] = String(value);
    }
  }
  const sourceDir = String(env.RIVERFLASH_SOURCE_DIR ?? "").trim();
  return {
    executable,
    modelsDir: modelsDir ? resolve(modelsDir) : "",
    ...(sourceDir ? { sourceDir: resolve(sourceDir) } : {}),
    timeoutMs,
    env: extra,
  };
}

export function riverFlashConfig(env: NodeJS.ProcessEnv = process.env): RiverFlashConfig {
  return parseRiverFlashEnv(env);
}

export function checkRiverFlashAvailability(env: NodeJS.ProcessEnv = process.env,
  requiredFiles: ReadonlyArray<readonly [string, string]> = []): RiverFlashAvailability {
  let config: RiverFlashConfig | null = null;
  let parseError: string | null = null;
  try { config = parseRiverFlashEnv(env); }
  catch (error) { parseError = (error as Error).message; }
  const executable = config?.executable ?? "";
  const modelsDir = config?.modelsDir ?? "";
  const executableAvailable = Boolean(config && existsSync(config.executable));
  let executableExecutable = false;
  if (executableAvailable) {
    try { accessSync(config!.executable, fsConstants.X_OK); executableExecutable = true; }
    catch { /* reported below */ }
  }
  const modelsDirAvailable = Boolean(config?.modelsDir && existsSync(config.modelsDir) && statSync(config.modelsDir).isDirectory());
  const errors: string[] = [];
  if (parseError) errors.push(parseError);
  if (config) {
    if (!executableAvailable) errors.push(`RiverFlash executable not found: ${config.executable}`);
    else if (!executableExecutable) errors.push(`RiverFlash executable is not executable: ${config.executable}`);
    if (!config.modelsDir) errors.push("RIVERFLASH_MODELS (or TELA_MODELS) is not configured.");
    else if (!modelsDirAvailable) errors.push(`RiverFlash model directory not found: ${config.modelsDir}`);
  }
  let revisionInfo: RiverFlashRevisionInfo = {
    verified: false, revision: RIVERFLASH_PINNED_REVISION, pinnedRevision: RIVERFLASH_PINNED_REVISION,
    source: "pinned", details: config ? "RiverFlash revision is unavailable; using pinned metadata." : undefined,
  };
  if (config) {
    try { revisionInfo = verifyRiverFlashRevision(config); }
    catch (error) { revisionInfo = { ...revisionInfo, details: (error as Error).message }; }
  }
  const missingModels: string[] = [];
  if (config && modelsDirAvailable) {
    for (const [dir, file] of requiredFiles) {
      const path = join(config.modelsDir, dir, file);
      let present = false;
      try { const st = statSync(path); present = st.isFile() && st.size > 0; } catch { /* missing */ }
      if (!present) missingModels.push(`${dir}/${file}`);
    }
    if (missingModels.length) errors.push(`RIVERFLASH_MODEL_MISSING: RIVERFLASH_MODELS is missing ${missingModels.join(", ")}.`);
  }
  return {
    available: errors.length === 0,
    executable, executableAvailable,
    modelsDir, modelsDirAvailable,
    pinnedRevision: RIVERFLASH_PINNED_REVISION, pinned_revision: RIVERFLASH_PINNED_REVISION,
    revisionVerified: revisionInfo.verified, revision_verified: revisionInfo.verified,
    revision: revisionInfo.revision,
    engineRevision: revisionInfo.revision, engine_revision: revisionInfo.revision,
    engineRevisionVerified: revisionInfo.verified, engine_revision_verified: revisionInfo.verified,
    ...(revisionInfo.details ? {
      revisionDetails: revisionInfo.details, engineRevisionDetails: revisionInfo.details,
      revision_details: revisionInfo.details, engine_revision_details: revisionInfo.details,
    } : {}),
    revisionSource: revisionInfo.source,
    missingModels,
    ...(errors.length ? { configError: errors.join(" | ") } : {}),
  };
}

export type RiverFlashRevisionInfo = {
  verified: boolean;
  revision: string;
  pinnedRevision: string;
  source: "git" | "pinned";
  details?: string;
  dirty?: boolean;
};

/** Read the actual RiverFlash checkout revision, without ever failing execution on mismatch or
 *  dirty tracked files. Source-dir git HEAD wins when available; otherwise fall back to the pinned
 *  revision metadata and report verified=false with details. */
export function verifyRiverFlashRevision(config: RiverFlashConfig): RiverFlashRevisionInfo {
  if (!config.sourceDir) return {
    verified: false, revision: RIVERFLASH_PINNED_REVISION, pinnedRevision: RIVERFLASH_PINNED_REVISION,
    source: "pinned", details: "RIVERFLASH_SOURCE_DIR is not configured; using pinned revision metadata.",
  };
  let revision: string | undefined;
  try {
    revision = execFileSyncCompat("git", ["-C", config.sourceDir, "rev-parse", "HEAD"]).stdout.trim() || undefined;
  } catch (error) {
    return {
      verified: false, revision: RIVERFLASH_PINNED_REVISION, pinnedRevision: RIVERFLASH_PINNED_REVISION,
      source: "pinned", details: `RIVERFLASH_REVISION_UNVERIFIED: cannot read git HEAD from ${config.sourceDir}: ${(error as Error).message}; using pinned revision metadata.`,
    };
  }
  if (!revision) return {
    verified: false, revision: RIVERFLASH_PINNED_REVISION, pinnedRevision: RIVERFLASH_PINNED_REVISION,
    source: "pinned", details: `RIVERFLASH_REVISION_UNVERIFIED: git HEAD is empty for ${config.sourceDir}; using pinned revision metadata.`,
  };
  let dirty = false;
  let details: string | undefined;
  try {
    dirty = Boolean(execFileSyncCompat("git", ["-C", config.sourceDir, "status", "--porcelain", "--untracked-files=no"]).stdout.trim());
  } catch (error) {
    return {
      verified: false, revision, pinnedRevision: RIVERFLASH_PINNED_REVISION, source: "git", dirty: true,
      details: `RIVERFLASH_REVISION_UNVERIFIED: cannot read git status from ${config.sourceDir}: ${(error as Error).message}.`,
    };
  }
  if (revision !== RIVERFLASH_PINNED_REVISION) {
    details = `RIVERFLASH_REVISION_MISMATCH: source checkout is ${revision}, pinned validated revision is ${RIVERFLASH_PINNED_REVISION}.`;
  } else if (dirty) {
    details = "RIVERFLASH_REVISION_UNVERIFIED: source checkout has uncommitted tracked changes.";
  }
  return {
    verified: revision === RIVERFLASH_PINNED_REVISION && !dirty,
    revision, pinnedRevision: RIVERFLASH_PINNED_REVISION, source: "git", dirty,
    ...(details ? { details } : {}),
  };
}

function execFileSyncCompat(command: string, args: string[]): { stdout: string; stderr: string } {
  // Structured argv, no shell. Synchronous only for the local git revision check.
  const stdout = execFileSync(command, args, { encoding: "utf8", timeout: 15_000 });
  return { stdout, stderr: "" };
}

export const H3_MODEL_FILES = [
  ["diffusion_models", "minimax_h3_fl2va_pruned_int8_convrot.safetensors"],
  ["text_encoders", "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors"],
  ["plato_keys", "minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors"],
  ["plato_keys", "h3_qwen32b_token0_sink.safetensors"],
  ["vae", "minimax_h3_lynnreal_light_vae_int8_convrot.safetensors"],
  ["vae", "minimax_h3_audio_vae_fp32.safetensors"],
  ["loras", "pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors"],
  ["loras", "pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors"],
] as const;

function relayvsrModelFiles(factor: "x2" | "x4"): ReadonlyArray<readonly [string, string]> {
  return factor === "x2"
    ? [["diffusion_models", "relayvsr_x2_lightx2v_int8_convrot.safetensors"], ["vae", "relayvsr_flash_vae_x2_fp32.safetensors"]]
    : [["diffusion_models", "relayvsr_x4_int8_convrot.safetensors"], ["vae", "relayvsr_flash_vae_x4_fp32.safetensors"]];
}

function requireModelFiles(modelsDir: string, files: ReadonlyArray<readonly [string, string]>) {
  const missing = files.filter(([dir, file]) => !existsSync(join(modelsDir, dir, file))).map(([dir, file]) => `${dir}/${file}`);
  if (missing.length) throw new InputError(`RIVERFLASH_MODEL_MISSING: RIVERFLASH_MODELS is missing ${missing.join(", ")}.`);
}

/** Required checkpoint files for a resolved native execution plan (including optional RelayVSR chaining). */
export function riverFlashPlanModelFiles(plan: RiverFlashExecutionPlan): ReadonlyArray<readonly [string, string]> {
  if (plan.backend !== "riverflash") return [];
  if (plan.profile === "relayvsr-upscale") return relayvsrModelFiles(plan.parameters.factor);
  const files: Array<readonly [string, string]> = [...H3_MODEL_FILES];
  if (plan.parameters.upscale !== "off") files.push(...relayvsrModelFiles(plan.parameters.upscale));
  return files;
}

// ---------------------------------------------------------------------------
// Native RiverFlash memory admission — the independent HIP engine's footprint model.
//
// The legacy ComfyUI H3 floor (gateway H3_UMA_FLOOR_MB = 101417 MiB) was calibrated from a
// historical ComfyUI H3 render that reached 93,225 MiB of GTT plus an 8 GiB reserve: it is a
// ComfyUI worker-process footprint, not this engine's. The native RiverFlash HIP engine is
// independent and far lighter — a verified native T2VA render (job 20261219-154718455-9984:
// FL2VA INT8 ConvRot DiT, 2-step DWD adapter, 864x480, 362 frames, no references, no upscale)
// reported a 22.24 GiB peak device usage from rf_cli's own perf measurement.
//
// Native admission therefore estimates the ACTUAL execution configuration instead:
//   required = host reserve + max(measured native peak, peak engine stage),
// where each stage = declared model allocations (manifest-verified file bytes; the on-disk
// files on gfx1151 agree within 0.1%) + the calibrated linear activation term (single-point
// calibration: the measured peak's residual above the denoise-stage model bytes, spread over
// the calibrated configuration's pixel-frame count, rounded up). Resolution, frames,
// conditioning mode, DWD adapter and the optional RelayVSR stage all move the estimate; it is
// not a global threshold and it never falls below the engine's own measured class.
// ---------------------------------------------------------------------------

/** Host/other-engine reserve — the same 8 GiB class the legacy floor uses (101417 = 93225 + 8192). */
export const NATIVE_HOST_RESERVE_MB = 8192;
/** rf_cli's own reported peak for the verified native configuration: 22.24 GiB (job
 *  20261219-154718455-9984). The native estimate never drops below this engine-class floor. */
export const NATIVE_MEASURED_PEAK_MB = 22774;
/** Calibrated activation rate (MiB per megapixel-frame): (22774 - (20018 + 2089)) /
 *  (0.41472 MP x 362 frames) ~= 4.44, rounded up. A single measured point; linear beyond it. */
export const NATIVE_ACTIVATION_MB_PER_MPIXEL_FRAME = 4.5;
/** Generous per-item adder for reference images / endpoint frames (light-VAE conditioning
 *  encode; not separately measured). */
export const NATIVE_CONDITIONING_ADDER_MB = 512;

/** Declared model allocations (MiB): the manifest-verified GB (decimal) values, converted.
 *  The on-disk files on gfx1151 agree within 0.1% (DiT 19998, text encoder 17069, adapter
 *  2090, light VAE 2038, audio VAE 577, Plato 819, RelayVSR x4 4924, Flash VAE x4 121);
 *  the declared values are the conservative canonical set. */
const NATIVE_MODEL_ALLOCATIONS_MB: Record<string, number> = {
  "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors": 20018,
  "text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors": 17168,
  "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors": 820,
  "plato_keys/h3_qwen32b_token0_sink.safetensors": 1,
  "vae/minimax_h3_lynnreal_light_vae_int8_convrot.safetensors": 2042,
  "vae/minimax_h3_audio_vae_fp32.safetensors": 582,
  "loras/pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors": 2089,
  "loras/pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors": 2089,
  "diffusion_models/relayvsr_x2_lightx2v_int8_convrot.safetensors": 4923,
  "vae/relayvsr_flash_vae_x2_fp32.safetensors": 124,
  "diffusion_models/relayvsr_x4_int8_convrot.safetensors": 4923,
  "vae/relayvsr_flash_vae_x4_fp32.safetensors": 124,
};

export type RiverFlashNativeMemoryEstimate = {
  /** Total host RAM the native render must be admitted against (host reserve included). */
  required_mb: number;
  components: {
    host_reserve_mb: number;
    measured_peak_mb: number;
    activation_mb_per_mpixel_frame: number;
    conditioning_adder_mb: number;
    config: {
      profile: string; width: number; height: number; megapixels: number; frames: number;
      steps: number; mode: string; references: number; first_frame: boolean; last_frame: boolean;
      upscale: string; output_width: number; output_height: number;
    };
    stages: Record<string, { model_mb: number; activation_mb: number; peak_mb: number }>;
    peak_stage: string;
  };
};

function nativeStage(modelFiles: ReadonlyArray<string>, activationMb: number) {
  const model = modelFiles.reduce((sum, file) => sum + (NATIVE_MODEL_ALLOCATIONS_MB[file] ?? 0), 0);
  const activation = Math.round(activationMb);
  return { model_mb: model, activation_mb: activation, peak_mb: model + activation };
}

/** The configuration-based native RiverFlash admission estimate (MiB) for a resolved native
 *  execution plan. Technical only — no validation of the render itself: the gateway compares
 *  `required_mb` against the actual host measurements (UMA-aware) and logs the components. */
export function riverFlashNativeMemoryEstimate(plan: RiverFlashExecutionPlan): RiverFlashNativeMemoryEstimate {
  if (plan.backend !== "riverflash")
    throw new InputError("riverFlashNativeMemoryEstimate: expected a native RiverFlash execution plan.");
  const base = {
    host_reserve_mb: NATIVE_HOST_RESERVE_MB, measured_peak_mb: NATIVE_MEASURED_PEAK_MB,
    activation_mb_per_mpixel_frame: NATIVE_ACTIVATION_MB_PER_MPIXEL_FRAME,
    conditioning_adder_mb: NATIVE_CONDITIONING_ADDER_MB,
  };
  if (plan.profile === "relayvsr-upscale") {
    const stage = nativeStage(relayvsrModelFiles(plan.parameters.factor).map(([dir, file]) => `${dir}/${file}`), 0);
    // Standalone RelayVSR: the plan carries no input-video dimensions, so its output-resolution
    // activation cannot be derived — the measured native engine-class peak stays the floor.
    return {
      required_mb: NATIVE_HOST_RESERVE_MB + Math.max(NATIVE_MEASURED_PEAK_MB, stage.peak_mb),
      components: {
        ...base,
        config: { profile: plan.profile, width: 0, height: 0, megapixels: 0, frames: 0, steps: 1,
          mode: "upscale", references: 0, first_frame: false, last_frame: false,
          upscale: plan.parameters.factor, output_width: 0, output_height: 0 },
        stages: { relayvsr: stage }, peak_stage: "relayvsr",
      },
    };
  }
  const p = plan.parameters;
  const inputMp = (p.width * p.height) / 1_000_000;
  const outputMp = (p.output_width * p.output_height) / 1_000_000;
  const activation = (mp: number, frames: number) => NATIVE_ACTIVATION_MB_PER_MPIXEL_FRAME * mp * frames;
  const adapter = p.steps === 4 ? "loras/pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors"
    : "loras/pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors";
  const conditioningItems = p.references + (p.first_frame ? 1 : 0) + (p.last_frame ? 1 : 0);
  const stages: Record<string, { model_mb: number; activation_mb: number; peak_mb: number }> = {
    encode: nativeStage(["text_encoders/qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
      "plato_keys/minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors",
      "plato_keys/h3_qwen32b_token0_sink.safetensors"],
      NATIVE_CONDITIONING_ADDER_MB * conditioningItems),
    denoise: nativeStage(["diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors", adapter],
      activation(inputMp, p.frames)),
    decode: nativeStage(["vae/minimax_h3_lynnreal_light_vae_int8_convrot.safetensors",
      "vae/minimax_h3_audio_vae_fp32.safetensors"], 0),
  };
  if (p.upscale !== "off")
    stages.upscale = nativeStage(relayvsrModelFiles(p.upscale).map(([dir, file]) => `${dir}/${file}`),
      activation(outputMp, p.frames));
  let peakStage = "denoise";
  for (const [name, stage] of Object.entries(stages))
    if (stage.peak_mb > stages[peakStage].peak_mb) peakStage = name;
  return {
    required_mb: NATIVE_HOST_RESERVE_MB + Math.max(NATIVE_MEASURED_PEAK_MB, stages[peakStage].peak_mb),
    components: {
      ...base,
      config: { profile: plan.profile, width: p.width, height: p.height, megapixels: p.megapixels,
        frames: p.frames, steps: p.steps, mode: p.mode, references: p.references,
        first_frame: p.first_frame, last_frame: p.last_frame, upscale: p.upscale,
        output_width: p.output_width, output_height: p.output_height },
      stages, peak_stage: peakStage,
    },
  };
}

export function checkRiverFlashExecutionAvailability(plan: RiverFlashExecutionPlan, env: NodeJS.ProcessEnv = process.env): RiverFlashAvailability {
  if (plan.backend !== "riverflash") throw new Error("checkRiverFlashExecutionAvailability requires a native RiverFlash plan");
  return checkRiverFlashAvailability(env, riverFlashPlanModelFiles(plan));
}

/** Per-file availability from the configured native model directory (never ComfyUI discovery). */
export function riverFlashModelStatuses(
  models: ReadonlyArray<{ dir: string; file: string; optional?: boolean; repo?: string; gb?: number; phase?: string; license?: string }>,
  env: NodeJS.ProcessEnv = process.env,
): RiverFlashModelStatus[] {
  let modelsDir = "";
  try { modelsDir = parseRiverFlashEnv(env).modelsDir; } catch { /* unconfigured */ }
  return models.map((model) => {
    const file = basename(model.file);
    const relative = `${model.dir}/${file}`;
    let bytes: number | null = null;
    if (modelsDir) {
      try { const st = statSync(join(modelsDir, model.dir, file)); if (st.isFile() && st.size > 0) bytes = st.size; } catch { /* missing */ }
    }
    return {
      file, dir: model.dir, relative, optional: Boolean(model.optional), available: bytes !== null, bytes,
      ...(model.repo ? { repo: model.repo } : {}), ...(model.gb !== undefined ? { gb: model.gb } : {}),
      ...(model.phase ? { phase: model.phase } : {}), ...(model.license ? { license: model.license } : {}),
    };
  });
}

export type RiverFlashAppReadiness = {
  ready: boolean;
  backend: "riverflash";
  profile?: string;
  executable_available: boolean;
  models_directory_configured: boolean;
  models_directory_available: boolean;
  revision_verified: boolean;
  revision: string;
  revision_details?: string;
  revision_source?: "git" | "pinned";
  pinned_revision: string;
  engine_revision: string;
  engine_revision_verified: boolean;
  engine_revision_details?: string;
  missing_models: string[];
  missing_optional_models: string[];
  models: RiverFlashModelStatus[];
  error?: string;
};

export function riverFlashAppReadiness(
  app: { models: ReadonlyArray<{ dir: string; file: string; optional?: boolean; repo?: string; gb?: number; phase?: string; license?: string }>;
    riverflash?: { profile?: string } },
  env: NodeJS.ProcessEnv = process.env,
): RiverFlashAppReadiness {
  const availability = checkRiverFlashAvailability(env);
  const declared = [...app.models];
  if (app.riverflash?.profile && isH3RiverFlashProfile(app.riverflash.profile)) {
    for (const [dir, file] of H3_MODEL_FILES) {
      if (!declared.some((model) => model.dir === dir && basename(model.file) === file))
        declared.push({ dir, file, ...(dir === "plato_keys" ? { phase: "encode", gb: 0.86 } : {}) });
    }
  }
  const models = riverFlashModelStatuses(declared, env);
  const missingRequired = models.filter((model) => !model.optional && !model.available).map((model) => model.relative);
  const missingOptional = models.filter((model) => model.optional && !model.available).map((model) => model.relative);
  const errors: string[] = [];
  if (availability.configError) errors.push(availability.configError);
  if (missingRequired.length && !availability.missingModels.length)
    errors.push(`RIVERFLASH_MODEL_MISSING: RIVERFLASH_MODELS is missing ${missingRequired.join(", ")}.`);
  return {
    ready: availability.available && missingRequired.length === 0,
    backend: "riverflash",
    ...(app.riverflash?.profile ? { profile: app.riverflash.profile } : {}),
    executable_available: availability.executableAvailable,
    models_directory_configured: Boolean(availability.modelsDir),
    models_directory_available: availability.modelsDirAvailable,
    revision_verified: availability.revisionVerified,
    revision: availability.revision,
    ...(availability.revisionDetails ? { revision_details: availability.revisionDetails } : {}),
    revision_source: availability.revisionSource,
    pinned_revision: availability.pinnedRevision,
    engine_revision: availability.revision,
    engine_revision_verified: availability.revisionVerified,
    ...(availability.revisionDetails ? { engine_revision_details: availability.revisionDetails } : {}),
    missing_models: missingRequired,
    missing_optional_models: missingOptional,
    models,
    ...(errors.length ? { error: errors.join(" | ") } : {}),
  };
}

function assertNoUnsupportedValues(values: Values, allowed: Set<string>, appId: string) {
  const unknown = Object.keys(values).filter((key) => !allowed.has(key));
  if (unknown.length) throw new InputError(`Unknown RiverFlash input(s) for ${appId}: ${unknown.join(", ")}.`);
}

function extensionFor(name: string | undefined, fallback = ".png"): string {
  const ext = extname(name ?? "").toLowerCase();
  return /^\.(png|jpe?g|webp|bmp|gif|avif)$/.test(ext) ? ext : fallback;
}

/** Python round(value) for non-negative values (ties round to even). */
function pythonRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Exact V8 frame formula: max(5, py_round(seconds*24)) + (5 - (max(5, py_round(seconds*24)) % 17)) % 17. */
export function nativeFramesForSeconds(seconds: number): number {
  const base = Math.max(5, pythonRound(Number(seconds) * 24));
  const offset = (((5 - (base % 17)) % 17) + 17) % 17;
  return base + offset;
}

/** The shared ResolutionSelector convention used by the H3 apps: decimal megapixels, sides
 *  rounded to 32 px. 0.4 MP at 16:9 resolves to the validated 832x480. */
export function riverFlashDimensions(aspect: string, megapixels: number): { width: number; height: number; megapixels: number } {
  const ratios: Record<string, [number, number]> = {
    "1:1 (Square)": [1, 1], "2:3 (Portrait Photo)": [2, 3], "3:2 (Photo)": [3, 2],
    "3:4 (Portrait Standard)": [3, 4], "4:3 (Standard)": [4, 3], "9:16 (Portrait Widescreen)": [9, 16],
    "16:9 (Widescreen)": [16, 9], "21:9 (Ultrawide)": [21, 9],
    "1:1": [1, 1], "2:3": [2, 3], "3:2": [3, 2], "3:4": [3, 4], "4:3": [4, 3],
    "9:16": [9, 16], "16:9": [16, 9], "21:9": [21, 9],
  };
  const ratio = ratios[String(aspect)] ?? (/^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/i.exec(String(aspect))
    ? [Number(RegExp.$1), Number(RegExp.$2)] as [number, number] : null);
  const mp = Number(megapixels);
  if (!ratio || !Number.isFinite(mp) || mp <= 0) throw new InputError(`Invalid RiverFlash resolution: aspect=${aspect}, megapixels=${megapixels}`);
  const scale = Math.sqrt((mp * 1_000_000) / (ratio[0] * ratio[1]));
  const roundTo32 = (v: number) => Math.max(32, Math.round(v / 32) * 32);
  const width = roundTo32(ratio[0] * scale);
  const height = roundTo32(ratio[1] * scale);
  return { width, height, megapixels: (width * height) / 1_000_000 };
}

type StagedReference = { slot: string; name: string; path: string; sha256: string; bytes: number };
export type H3ConditioningMode = "ref2va" | "t2va" | "i2va" | "fl2va" | "l2va";

export type RiverFlashExecutionPlan =
  | {
      backend: "riverflash";
      appId: string;
      profile: RiverFlashH3ProfileId;
      parameters: {
        width: number; height: number; frames: number; seed: number; duration: number; aspect: string;
        megapixels: number;
        duration_requested: number; duration_actual: number; snapped_duration_seconds: number;
        requested_duration_seconds: number; actual_duration_seconds: number;
        steps: 2 | 4; mode: H3ConditioningMode; references: number; first_frame: boolean; last_frame: boolean;
        prompt_chars: number; prompt_sha256: string;
        upscale: "off" | "x2" | "x4"; upscale_detail: number; output_width: number; output_height: number;
      };
    }
  | {
      backend: "riverflash";
      appId: string;
      profile: "relayvsr-upscale";
      parameters: {
        factor: "x2" | "x4"; detail: number; seed: number; input_sha256: string; input_name: string;
      };
    }
  | {
      backend: "comfyui";
      appId: string;
      targetAppId: string;
      profile: string;
      values: Values;
      parameters: Record<string, unknown>;
    };

function sha256Bytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolvePromise());
  });
  return hash.digest("hex");
}

type ProbedMedia = {
  width?: number; height?: number; fps?: number; frameCount?: number; duration?: number;
  videoCodec?: string; pixFmt?: string; audio?: boolean; audioCodec?: string;
  audioSampleRate?: number; audioChannels?: number; audioDuration?: number; format?: string;
};

async function probeMediaDetailed(path: string): Promise<ProbedMedia> {
  const { stdout } = await execFileAsync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path], { timeout: 30_000 });
  const parsed = JSON.parse(stdout) as { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video") ?? {};
  const audio = streams.find((s) => s.codec_type === "audio");
  const rate = String(video.avg_frame_rate || video.r_frame_rate || "");
  const [num, den] = rate.split("/").map(Number);
  const fps = Number.isFinite(num) && Number.isFinite(den) && den ? num / den : Number(rate) || undefined;
  const frameCount = Number(video.nb_frames) || undefined;
  const duration = Number(video.duration) || Number(parsed.format?.duration) || (fps && frameCount ? frameCount / fps : undefined);
  return {
    ...(Number(video.width) ? { width: Number(video.width) } : {}),
    ...(Number(video.height) ? { height: Number(video.height) } : {}),
    ...(fps ? { fps } : {}),
    ...(frameCount ? { frameCount } : {}),
    ...(duration ? { duration } : {}),
    ...(video.codec_name ? { videoCodec: String(video.codec_name) } : {}),
    ...(video.pix_fmt ? { pixFmt: String(video.pix_fmt) } : {}),
    audio: Boolean(audio),
    ...(audio?.codec_name ? { audioCodec: String(audio.codec_name) } : {}),
    ...(Number(audio?.sample_rate) ? { audioSampleRate: Number(audio?.sample_rate) } : {}),
    ...(Number(audio?.channels) ? { audioChannels: Number(audio?.channels) } : {}),
    ...(Number(audio?.duration) ? { audioDuration: Number(audio?.duration) } : {}),
    ...(parsed.format?.format_name ? { format: String(parsed.format.format_name) } : {}),
  };
}

function stageReference(workDir: string, slot: string, file: FileValue): StagedReference {
  if (!file || !(file.bytes instanceof Uint8Array)) throw new InputError(`${slot}: expected an image file.`);
  const ext = extensionFor(file.name, ".png");
  const path = join(workDir, `${slot}${ext}`);
  writeFileSync(path, file.bytes, { mode: 0o600 });
  return { slot, name: file.name || `${slot}${ext}`, path, sha256: sha256Bytes(file.bytes), bytes: file.bytes.byteLength };
}

function h3Parameters(values: Values, profile: RiverFlashH3ProfileId, options?: { promptRequired?: boolean }) {
  const aspect = String(values.aspect ?? "16:9 (Widescreen)");
  const megapixels = Number(values.megapixels ?? 0.5);
  const duration = Number(values.duration ?? 10);
  if (!Number.isFinite(duration) || duration <= 0) throw new InputError("duration: expected a positive number of seconds.");
  const frames = nativeFramesForSeconds(duration);
  const durationActual = frames / 24;
  const seedRaw = values.seed;
  const seed = Number(seedRaw);
  if (!Number.isSafeInteger(seed) || seed < 0) throw new InputError(`seed: expected a non-negative integer after resolution, got ${String(seedRaw)}.`);
  const stepsRaw = values.steps ?? 2;
  const steps = Number(stepsRaw);
  if (steps !== 2 && steps !== 4) throw new InputError(`steps: expected 2 or 4; got ${String(stepsRaw)}.`);
  const dims = riverFlashDimensions(aspect, megapixels);
  const refs: Array<{ slot: string; file: FileValue }> = [];
  let firstFrame: FileValue | undefined;
  let lastFrame: FileValue | undefined;
  if (profile === "h3-fl2va-dwd2step-v8") {
    for (const key of Object.keys(values)) {
      if (/^image\d+$/.test(key) && values[key] !== undefined && values[key] !== null)
        throw new InputError(`Unknown RiverFlash input(s) for FL2VA app: ${key}. Use first_frame/last_frame only.`);
    }
    for (const slot of ["first_frame", "last_frame"] as const) {
      const file = values[slot];
      if (file === undefined || file === null) continue;
      if (!file || typeof file !== "object" || !((file as FileValue).bytes instanceof Uint8Array))
        throw new InputError(`${slot}: expected an image file.`);
      if (slot === "first_frame") firstFrame = file as FileValue; else lastFrame = file as FileValue;
    }
  } else {
    if (values.first_frame !== undefined && values.first_frame !== null || values.last_frame !== undefined && values.last_frame !== null)
      throw new InputError("Unknown RiverFlash input(s) for Ref2VA app: first_frame/last_frame are not accepted; supply reference image1..image4.");
    for (const slot of ["image1", "image2", "image3", "image4"] as const) {
      const file = values[slot];
      if (file === undefined || file === null) continue;
      if (!file || typeof file !== "object" || !((file as FileValue).bytes instanceof Uint8Array))
        throw new InputError(`${slot}: expected an image file.`);
      refs.push({ slot, file: file as FileValue });
    }
  }
  const prompt = typeof values.prompt === "string" ? values.prompt : "";
  // The native argv always needs a prompt, except for an explicit SimplePromptBatcher parent
  // resolution: its ordered scene briefs are the input and each compiled segment prompt arrives
  // later as an independent native child run that keeps the full enforcement.
  if (options?.promptRequired !== false && !prompt.trim()) throw new InputError("prompt: required");
  const upscaleRaw = String(values.upscale ?? "off").toLowerCase();
  const upscale = upscaleRaw === "" || upscaleRaw === "off" || upscaleRaw === "none" ? "off" : upscaleRaw;
  if (!["off", "x2", "x4"].includes(upscale)) throw new InputError(`upscale: expected off, x2 or x4; got ${upscaleRaw}`);
  const detailRaw = values.upscale_detail;
  const upscaleDetail = detailRaw === undefined || detailRaw === null || detailRaw === "" ? 1 : Number(detailRaw);
  if (!Number.isFinite(upscaleDetail) || upscaleDetail < 0 || upscaleDetail > 1)
    throw new InputError("upscale_detail: must be between 0 and 1.");
  let mode: H3ConditioningMode;
  if (profile === "h3-fl2va-dwd2step-v8") {
    mode = firstFrame && lastFrame ? "fl2va" : firstFrame ? "i2va" : lastFrame ? "l2va" : "t2va";
  } else {
    mode = refs.length ? "ref2va" : "t2va";
  }
  return { aspect, megapixels: dims.megapixels, duration, frames, durationActual, seed, steps: steps as 2 | 4,
    dims, refs, firstFrame, lastFrame, prompt, upscale: upscale as "off" | "x2" | "x4", upscaleDetail, mode };
}

function mapToComfyUIH3(values: Values): Values {
  const mapped: Values = { ...values };
  delete mapped.backend;
  delete mapped.upscale;
  // SuperPrompt production controls belong to the Riverfield orchestrator; the explicit
  // ComfyUI alternative workflow does not declare them. The explicit SimplePromptBatcher
  // production controls and compile_only are the same class of orchestrator input.
  delete mapped.superprompt;
  delete mapped.segment_duration;
  delete mapped.segment_count;
  delete mapped.batch_prepend;
  delete mapped.batch_briefs;
  delete mapped.batch_append;
  delete mapped.compile_only;
  const stepsRaw = Number(values.steps ?? 2);
  return {
    ...mapped,
    steps: stepsRaw === 4 ? 4 : 2,
    sampler: "euler",
    unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
    clip_name: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
    vae_name: "minimax_h3_lynnreal_light_vae_int8_convrot.safetensors",
    ...(typeof values.upscale === "string" && values.upscale && values.upscale !== "off" ? { upscale: values.upscale } : {}),
  };
}

function serializableValues(values: Values): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value && typeof value === "object" && (value as FileValue).bytes instanceof Uint8Array) {
      const file = value as FileValue;
      out[key] = { name: file.name ?? null, type: file.type ?? null, bytes: file.bytes.byteLength, sha256: sha256Bytes(file.bytes) };
    } else if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Resolve whether this Riverfield app run uses native RiverFlash or its explicit ComfyUI alternative. */
export function resolveRiverFlashExecution(app: App, values: Values, lookupApp: (id: string) => App | undefined,
  options?: { promptRequired?: boolean }): RiverFlashExecutionPlan | null {
  if (!app.riverflash) return null;
  const selected = String(values.backend ?? "riverflash").toLowerCase();
  if (selected === "comfyui") {
    const targetId = app.riverflash.comfyui_app ?? app.id;
    const target = lookupApp(targetId);
    if (!target?.workflowPath) throw new InputError(`RIVERFLASH_COMFYUI_UNAVAILABLE: the explicit ComfyUI alternative ${targetId} is not installed with a workflow.`);
    const mapped = isH3RiverFlashProfile(app.riverflash.profile) && targetId !== app.id
      ? mapToComfyUIH3(values) : { ...values };
    if (targetId === app.id) delete (mapped as Values).backend;
    const requested = serializableValues(values);
    return { backend: "comfyui", appId: app.id, targetAppId: targetId, profile: app.riverflash.profile, values: mapped,
      parameters: { selected_backend: "comfyui", target_app: targetId, requested } };
  }
  if (selected !== "riverflash") throw new InputError(`backend: expected riverflash or comfyui; got ${selected}`);
  if (isH3RiverFlashProfile(app.riverflash.profile)) {
    const profile = app.riverflash.profile;
    // superprompt/segment_duration/segment_count are Riverfield production control inputs:
    // they drive the server-side multi-segment orchestrator, never the native argv. The
    // explicit SimplePromptBatcher inputs (batch_prepend/batch_briefs/batch_append) and
    // compile_only are the same class of production control: the server-side orchestrator
    // consumes them and they never reach the native argv.
    const allowed = new Set(["backend", "prompt", "aspect", "megapixels", "duration", "seed", "steps", "upscale", "upscale_detail", "last_frame_export", "prompt_enhancer", "superprompt", "segment_duration", "segment_count", "batch_prepend", "batch_briefs", "batch_append", "compile_only"]);
    if (profile === "h3-fl2va-dwd2step-v8") {
      allowed.add("first_frame"); allowed.add("last_frame");
    } else {
      for (const slot of ["image1", "image2", "image3", "image4"]) allowed.add(slot);
    }
    assertNoUnsupportedValues(values, allowed, app.id);
    const parameters = h3Parameters(values, profile, options);
    const factor = parameters.upscale === "x2" ? 2 : parameters.upscale === "x4" ? 4 : 1;
    return { backend: "riverflash", appId: app.id, profile,
      parameters: {
        width: parameters.dims.width, height: parameters.dims.height, frames: parameters.frames, seed: parameters.seed,
        duration: parameters.duration, duration_requested: parameters.duration,
        duration_actual: parameters.durationActual, snapped_duration_seconds: parameters.durationActual,
        requested_duration_seconds: parameters.duration, actual_duration_seconds: parameters.durationActual,
        aspect: parameters.aspect, megapixels: parameters.megapixels,
        steps: parameters.steps, mode: parameters.mode,
        references: parameters.refs.length, first_frame: Boolean(parameters.firstFrame), last_frame: Boolean(parameters.lastFrame),
        prompt_chars: parameters.prompt.length,
        prompt_sha256: sha256Bytes(Buffer.from(parameters.prompt, "utf8")), upscale: parameters.upscale,
        upscale_detail: parameters.upscaleDetail,
        output_width: parameters.dims.width * factor, output_height: parameters.dims.height * factor,
      } };
  }
  if (app.riverflash.profile === "relayvsr-upscale") {
    const allowed = new Set(["backend", "video", "unet_name", "vae_name", "detail", "seed", "last_frame_export", "prompt_enhancer"]);
    assertNoUnsupportedValues(values, allowed, app.id);
    const video = values.video;
    if (!video || typeof video !== "object" || !((video as FileValue).bytes instanceof Uint8Array))
      throw new InputError("video: required");
    const unet = String(values.unet_name ?? "");
    const vae = String(values.vae_name ?? "");
    const factor = /x4/i.test(unet) || /x4/i.test(vae) ? "x4" : /x2/i.test(unet) || /x2/i.test(vae) ? "x2" : "";
    if (!factor) throw new InputError("unet_name/vae_name: expected a RelayVSR x2 or x4 checkpoint pair.");
    if ((factor === "x2" && (/x4/i.test(unet) || /x4/i.test(vae))) || (factor === "x4" && (/x2/i.test(unet) || /x2/i.test(vae))))
      throw new InputError("unet_name/vae_name: RelayVSR DiT and Flash VAE must use the same upscale factor.");
    const detail = Number(values.detail ?? 1);
    if (!Number.isFinite(detail) || detail < 0 || detail > 1) throw new InputError("detail: must be between 0 and 1.");
    let seed = Number(values.seed);
    if (values.seed === undefined || values.seed === null || values.seed === -1 || values.seed === "-1")
      seed = Math.floor(Math.random() * 2 ** 48);
    if (!Number.isSafeInteger(seed) || seed < 0) throw new InputError(`seed: expected a non-negative integer after resolution, got ${String(values.seed)}.`);
    const file = video as FileValue;
    return { backend: "riverflash", appId: app.id, profile: "relayvsr-upscale",
      parameters: { factor, detail, seed, input_sha256: sha256Bytes(file.bytes), input_name: file.name || "input.mp4" } };
  }
  throw new InputError(`Unsupported RiverFlash profile: ${String(app.riverflash.profile)}`);
}

type ProgressEvent = { event: string; data: Record<string, unknown> };

export class RiverFlashJob implements JobLike {
  readonly id = `rf-${randomUUID()}`;
  readonly native = true;
  status: Status = "queued";
  error: { message: string; class_type?: string | null; node_id?: string | null } | null = null;
  startedAt: Date | null = null;
  completedAt: Date | null = null;
  progress: { value: number; step: number | null; steps: number | null; currentNodeClass: string | null } = { value: 0, step: 0, steps: 100, currentNodeClass: "RiverFlash" };
  queuePosition: number | null = null;
  receipt: Record<string, unknown> | null = null;
  outputPath: string | null = null;
  workDir: string | null = null;
  logPath: string | null = null;
  readonly createdAt: string;
  private child: ReturnType<typeof spawn> | null = null;
  private cancelRequested = false;
  private timedOut = false;
  private terminalResolve!: () => void;
  private readonly terminalPromise: Promise<void>;
  private readonly eventQueue: ProgressEvent[] = [];
  private eventWake: (() => void) | null = null;
  private eventClosed = false;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private logBuffer = "";
  private stderrTail: string[] = [];
  private parsed: Record<string, unknown> = {};
  private readonly config: RiverFlashConfig;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly expected: Record<string, unknown>;
  private readonly plan: RiverFlashExecutionPlan & { backend: "riverflash" };
  private readonly stagedReferences: StagedReference[];
  private readonly stagedFrames: StagedReference[];
  private readonly promptPath: string;
  private readonly inputProbe: ProbedMedia | null;
  private readonly receiptInputs: Record<string, unknown>;
  private finalized = false;

  constructor(options: {
    plan: RiverFlashExecutionPlan & { backend: "riverflash" };
    config: RiverFlashConfig;
    args: string[];
    env: NodeJS.ProcessEnv;
    workDir: string;
    outputPath: string;
    logPath: string;
    expected: Record<string, unknown>;
    inputProbe?: ProbedMedia | null;
    receiptInputs: Record<string, unknown>;
    stagedReferences?: StagedReference[];
    stagedFrames?: StagedReference[];
    promptPath?: string;
    createdAt?: string;
  }) {
    this.plan = options.plan;
    this.config = options.config;
    this.args = options.args;
    this.env = options.env;
    this.workDir = options.workDir;
    this.outputPath = options.outputPath;
    this.logPath = options.logPath;
    this.expected = options.expected;
    this.inputProbe = options.inputProbe ?? null;
    this.receiptInputs = options.receiptInputs;
    this.stagedReferences = options.stagedReferences ?? [];
    this.stagedFrames = options.stagedFrames ?? [];
    this.promptPath = options.promptPath ?? "";
    this.createdAt = options.createdAt ?? new Date().toISOString();
    this.terminalPromise = new Promise<void>((resolvePromise) => { this.terminalResolve = resolvePromise; });
  }

  get outputs() {
    if (this.status !== "succeeded" || !this.outputPath || !existsSync(this.outputPath)) return [];
    const path = this.outputPath;
    return [{
      id: `${this.id}-video`,
      name: basename(path),
      type: "video",
      nodeId: this.plan.appId === "relayvsr-upscale" ? "relayvsr" : "riverflash",
      contentType: "video/mp4",
      toBytes: async () => new Uint8Array(readFileSync(path)),
      path,
    }];
  }

  private emit(event: string, data: Record<string, unknown>) {
    this.eventQueue.push({ event, data });
    this.eventWake?.();
    this.eventWake = null;
  }

  private setProgress(percent: number) {
    const value = Math.max(0, Math.min(0.99, percent / 100));
    if (value <= this.progress.value) return;
    this.progress = { value, step: Math.round(value * 100), steps: 100, currentNodeClass: "RiverFlash" };
    this.emit("progress", { value, nodes_done: 0, nodes_total: 1, step: Math.round(value * 100), steps: 100 });
  }

  private terminal(status: Status, error: string | null = null) {
    if (["succeeded", "failed", "canceled", "expired", "lost"].includes(this.status)) return;
    this.status = status;
    this.completedAt = new Date();
    if (error) this.error = { message: error };
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
    this.eventClosed = true;
    this.emit("status", { status, queue_position: null });
    this.terminalResolve();
  }

  private handleLine(line: string) {
    const text = line.trim();
    if (!text) return;
    this.stderrTail.push(text);
    if (this.stderrTail.length > 40) this.stderrTail.shift();
    try { writeFileSync(this.logPath!, line + "\n", { flag: "a" }); } catch { /* log is best-effort */ }
    // Structured progress lines emitted by RiverFlash when TELA_PROGRESS=1.
    const pm = /^\[tela:progress\]\s*(.*)$/.exec(text);
    if (pm) {
      const fields: Record<string, string> = {};
      for (const token of pm[1].split(/\s+/)) {
        const m = /^([a-z0-9_]+)=(.*)$/i.exec(token);
        if (m) fields[m[1]] = m[2];
      }
      this.parsed.progress = fields;
      const stage = String(fields.stage ?? "");
      if (stage === "encode_start") this.setProgress(5);
      else if (stage === "encode_done") this.setProgress(15);
      else if (stage === "sample_start") this.setProgress(18);
      else if (stage === "block") {
        const blk = Number(fields.block ?? 0), total = Math.max(1, Number(fields.blocks ?? 1));
        const step = Number(fields.step ?? 0), steps = Math.max(1, Number(fields.steps ?? 1));
        const frac = Math.max(0, Math.min(1, (step + Math.min(1, blk / total)) / steps));
        this.setProgress(18 + frac * 65);
      } else if (stage === "step_x0") {
        const step = Number(fields.step ?? 0), steps = Math.max(1, Number(fields.steps ?? 1));
        this.setProgress(18 + Math.max(0, Math.min(1, (step + 1) / steps)) * 65);
      }
      else if (stage === "decode_start") this.setProgress(87);
      else if (stage === "decode_done") this.setProgress(95);
      else if (stage === "done") this.setProgress(99);
      else if (fields.percent && Number.isFinite(Number(fields.percent))) this.setProgress(Number(fields.percent));
      return;
    }
    if (/\bmodel checkpoint=/.test(text)) this.setProgress(5);
    else if (/\bgpu\s+/.test(text) || /\bweights\s+/.test(text)) this.setProgress(8);
    else if (/^cuda_graph captured /.test(text)) {
      const m = /nodes=(\d+)\s+rows=(\d+)/.exec(text);
      this.parsed.cuda_graph = { captured: true, ...(m ? { nodes: Number(m[1]), rows: Number(m[2]) } : {}) };
      this.setProgress(12);
    } else if (/^dwd_head loaded /.test(text)) {
      this.parsed.dwd_head = text;
      this.setProgress(15);
    } else if (/^decode dwd_head:/.test(text)) {
      this.parsed.decode = text;
      this.setProgress(97);
    } else if (/^stages /.test(text)) {
      const fields: Record<string, number> = {};
      for (const token of text.slice(7).trim().split(/\s+/)) {
        const m = /^([a-z0-9_]+)=([0-9.]+)$/i.exec(token);
        if (m) fields[m[1]] = Number(m[2]);
      }
      this.parsed.stages = fields;
      this.setProgress(98);
    } else if (/^\[tela:perf\]/.test(text)) {
      const fields: Record<string, string> = {};
      for (const token of text.slice(11).trim().split(/\s+/)) {
        const m = /^([a-z0-9_]+)=(.+)$/i.exec(token);
        if (m) fields[m[1]] = m[2];
      }
      this.parsed.perf = fields;
      // Chained H3 + RelayVSR runs emit one [tela:perf] line per stage. Keep every run so the
      // receipt retains base-generation and upscaler timings instead of only the last line.
      if (!Array.isArray(this.parsed.perf_runs)) this.parsed.perf_runs = [];
      (this.parsed.perf_runs as Array<Record<string, string>>).push(fields);
    } else if (/^attention\s+/.test(text)) {
      this.parsed.attention = text;
    } else if (/^dwd_adapter conditioning=/.test(text)) {
      this.parsed.dwd_adapter = text;
    } else if (/^clip\s/.test(text)) {
      const fields: Record<string, string> = {};
      for (const token of text.split(/\s+/).slice(1)) {
        const m = /^([a-z0-9_]+)=(.+)$/i.exec(token);
        if (m) fields[m[1]] = m[2];
      }
      this.parsed.clip = fields;
      this.setProgress(99);
    } else if (/^render\s+·/.test(text)) {
      this.parsed.render = text;
    } else if (/^\[tela:warn\]/.test(text) || /^tela:/.test(text)) {
      // Preserve warnings/errors in the receipt log summary; no prompt or token data is emitted here.
    }
  }

  start(signal?: AbortSignal): this {
    if (!existsSync(this.workDir!)) mkdirSync(this.workDir!, { recursive: true });
    writeFileSync(this.logPath!, "");
    this.emit("status", { status: "running", queue_position: null });
    this.startedAt = new Date();
    this.status = "running";
    if (signal?.aborted) {
      void this.cancel();
      return this;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(this.config.executable, this.args, {
        shell: false, stdio: ["ignore", "pipe", "pipe"], env: this.env,
        cwd: this.workDir!, windowsHide: true, detached: false,
      });
    } catch (error) {
      this.terminal("failed", `RIVERFLASH_SPAWN_FAILED: ${(error as Error).message}`);
      return this;
    }
    this.child = child;
    let stdoutPending = "";
    let stderrPending = "";
    const consume = (chunk: Buffer, which: "stdout" | "stderr") => {
      const text = chunk.toString("utf8");
      const combined = (which === "stdout" ? stdoutPending : stderrPending) + text;
      const lines = combined.split(/\r?\n/);
      const rest = lines.pop() ?? "";
      if (which === "stdout") stdoutPending = rest; else stderrPending = rest;
      for (const line of lines) this.handleLine(line);
    };
    child.stdout?.on("data", (chunk: Buffer) => consume(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => consume(chunk, "stderr"));
    child.on("error", (error) => {
      if (this.status === "running" || this.status === "queued") this.terminal("failed", `RIVERFLASH_SPAWN_FAILED: ${error.message}`);
    });
    child.on("close", (code, signalName) => {
      if (stdoutPending) this.handleLine(stdoutPending);
      if (stderrPending) this.handleLine(stderrPending);
      this.onExit(code, signalName);
    });
    if (signal) signal.addEventListener("abort", () => { void this.cancel(); }, { once: true });
    this.timeoutTimer = setTimeout(() => {
      if (this.status !== "running" && this.status !== "queued") return;
      this.timedOut = true;
      this.terminateChild("SIGTERM");
    }, this.config.timeoutMs);
    this.timeoutTimer.unref?.();
    return this;
  }

  private terminateChild(signal: NodeJS.Signals) {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill(signal); } catch { /* best effort */ }
    if (signal !== "SIGKILL" && !this.killTimer) {
      this.killTimer = setTimeout(() => {
        if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
          try { this.child.kill("SIGKILL"); } catch { /* best effort */ }
        }
      }, 5000);
      this.killTimer.unref?.();
    }
  }

  private async onExit(code: number | null, signalName: NodeJS.Signals | null) {
    if (this.finalized) return;
    this.finalized = true;
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
    if (this.cancelRequested) {
      this.terminal("canceled");
      return;
    }
    if (this.timedOut) {
      this.terminal("failed", `RIVERFLASH_TIMEOUT: rf_cli exceeded ${this.config.timeoutMs} ms and was terminated.`);
      return;
    }
    if (code !== 0 || signalName) {
      const tail = this.stderrTail.slice(-8).join(" | ");
      this.terminal("failed", `RIVERFLASH_FAILED: rf_cli exited with code ${code ?? "null"}${signalName ? ` signal ${signalName}` : ""}${tail ? `: ${tail}` : ""}`);
      return;
    }
    let probe: ProbedMedia;
    let outputBytes = 0;
    let outputSha = "";
    try {
      if (!this.outputPath || !existsSync(this.outputPath)) throw new Error("rf_cli returned success but produced no output file");
      outputBytes = statSync(this.outputPath).size;
      if (!(outputBytes > 0)) throw new Error("rf_cli produced an empty output file");
      probe = await probeMediaDetailed(this.outputPath);
      if (!probe.videoCodec || !probe.width || !probe.height || !probe.fps)
        throw new Error("output media has no measurable video stream");
      if (isH3RiverFlashProfile(this.plan.profile)) {
        const expectedWidth = Number(this.expected.width), expectedHeight = Number(this.expected.height), expectedFrames = Number(this.expected.frames);
        if (probe.width !== expectedWidth || probe.height !== expectedHeight)
          throw new Error(`output is ${probe.width}x${probe.height}, expected ${expectedWidth}x${expectedHeight}`);
        if (probe.frameCount !== undefined && probe.frameCount !== expectedFrames)
          throw new Error(`output has ${probe.frameCount} frames, expected ${expectedFrames}`);
        if (!probe.audio) throw new Error("output has no native audio stream");
      } else if (this.plan.profile === "relayvsr-upscale") {
        const input = this.inputProbe;
        if (input) {
          if (probe.frameCount !== undefined && input.frameCount !== undefined && probe.frameCount !== input.frameCount)
            throw new Error(`RelayVSR output frame count ${probe.frameCount} differs from input ${input.frameCount}`);
          if (probe.fps && input.fps && Math.abs(probe.fps - input.fps) > 0.01)
            throw new Error(`RelayVSR output fps ${probe.fps} differs from input ${input.fps}`);
          if (Boolean(probe.audio) !== Boolean(input.audio))
            throw new Error(`RelayVSR audio stream mismatch: input audio=${Boolean(input.audio)}, output audio=${Boolean(probe.audio)}`);
          if (input.width && input.height && this.expected.factor) {
            const factor = Number(this.expected.factor);
            if (probe.width !== input.width * factor || probe.height !== input.height * factor)
              throw new Error(`RelayVSR output ${probe.width}x${probe.height} differs from expected ${input.width * factor}x${input.height * factor}`);
          }
        }
      }
      outputSha = await sha256File(this.outputPath);
    } catch (error) {
      this.terminal("failed", `RIVERFLASH_OUTPUT_INVALID: ${(error as Error).message}`);
      return;
    }
    const startedAt = this.startedAt ?? new Date();
    const completedAt = new Date();
    this.status = "succeeded";
    this.completedAt = completedAt;
    this.setProgress(100);
    if (this.timeoutTimer) { clearTimeout(this.timeoutTimer); this.timeoutTimer = null; }
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
    this.receipt = await buildReceipt({
      plan: this.plan, config: this.config, args: this.args, createdAt: this.createdAt,
      startedAt, completedAt, outputPath: this.outputPath!, outputBytes, outputSha, probe,
      parsed: this.parsed, stagedReferences: this.stagedReferences, stagedFrames: this.stagedFrames, promptPath: this.promptPath,
      receiptInputs: this.receiptInputs, logPath: this.logPath!, expected: this.expected,
      error: null,
    });
    this.eventClosed = true;
    this.emit("status", { status: "succeeded", queue_position: null });
    this.terminalResolve();
  }

  async *events(_signal?: AbortSignal): AsyncIterable<ComfyEvent> {
    // History uses frames() through the server's native routing; events() keeps the SDK Job
    // contract usable for callers that inspect a job directly.
    let index = 0;
    while (true) {
      if (index >= this.eventQueue.length) {
        if (this.eventClosed) return;
        await new Promise<void>((resolvePromise) => { this.eventWake = resolvePromise; });
        continue;
      }
      const event = this.eventQueue[index++];
      if (event.event === "progress") {
        yield { kind: "progress", value: Number(event.data.value ?? 0), message: null, nodesDone: 0, nodesTotal: 1,
          currentNode: null, currentNodeClass: "RiverFlash", step: Number(event.data.step ?? 0), steps: Number(event.data.steps ?? 100) };
      } else if (event.event === "status") {
        yield { kind: "statusChange", status: String(event.data.status ?? "running") as never, queuePosition: null };
      }
    }
  }

  async *frames(signal?: AbortSignal): AsyncIterable<{ event: string; data: Record<string, any> }> {
    let index = 0;
    while (true) {
      if (signal?.aborted) return;
      if (index >= this.eventQueue.length) {
        if (this.eventClosed) return;
        await new Promise<void>((resolvePromise) => {
          const done = () => { this.eventWake = null; resolvePromise(); };
          this.eventWake = done;
          signal?.addEventListener("abort", done, { once: true });
        });
        continue;
      }
      const event = this.eventQueue[index++];
      yield { event: event.event, data: event.data };
    }
  }

  async wait(_timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (signal) {
      if (signal.aborted) await this.cancel();
      else signal.addEventListener("abort", () => { void this.cancel(); }, { once: true });
    }
    await this.terminalPromise;
    return undefined;
  }

  async cancel(): Promise<unknown> {
    if (["succeeded", "failed", "canceled", "expired", "lost"].includes(this.status)) return undefined;
    this.cancelRequested = true;
    this.terminateChild("SIGTERM");
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) this.terminal("canceled");
    return undefined;
  }

  /** Persist a final failure receipt even when the child never produced media. */
  async failureReceipt(error?: string): Promise<Record<string, unknown> | null> {
    if (this.receipt) return this.receipt;
    return buildReceipt({
      plan: this.plan, config: this.config, args: this.args, createdAt: this.createdAt,
      startedAt: this.startedAt ?? new Date(), completedAt: this.completedAt ?? new Date(),
      outputPath: this.outputPath, outputBytes: null, outputSha: null, probe: null,
      parsed: this.parsed, stagedReferences: this.stagedReferences, stagedFrames: this.stagedFrames, promptPath: this.promptPath,
      receiptInputs: this.receiptInputs, logPath: this.logPath, expected: this.expected,
      error: error ?? this.error?.message ?? "failed before output validation",
    });
  }

  dispose() {
    if (this.workDir && existsSync(this.workDir)) {
      try { rmSync(this.workDir, { recursive: true, force: true }); } catch { /* cleanup is best effort */ }
    }
  }
}

const activeJobs = new Map<string, RiverFlashJob>();

export function nativeRiverFlashJob(jobId: string): RiverFlashJob | undefined {
  return activeJobs.get(jobId);
}

export function registerRiverFlashJob(job: RiverFlashJob): void {
  activeJobs.set(job.id, job);
}

export function forgetRiverFlashJob(jobId: string): void {
  activeJobs.delete(jobId);
}

export async function closeAllRiverFlashJobs(): Promise<void> {
  for (const job of activeJobs.values()) {
    try { await job.cancel(); } catch { /* best effort */ }
    job.dispose();
  }
  activeJobs.clear();
}

async function buildReceipt(input: {
  plan: RiverFlashExecutionPlan & { backend: "riverflash" };
  config: RiverFlashConfig;
  args: string[];
  createdAt: string;
  startedAt: Date;
  completedAt: Date;
  outputPath: string | null;
  outputBytes: number | null;
  outputSha: string | null;
  probe: ProbedMedia | null;
  parsed: Record<string, unknown>;
  stagedReferences: StagedReference[];
  stagedFrames?: StagedReference[];
  promptPath: string;
  receiptInputs: Record<string, unknown>;
  logPath: string | null;
  expected: Record<string, unknown>;
  error: string | null;
}): Promise<Record<string, unknown>> {
  let revision: RiverFlashRevisionInfo;
  try { revision = verifyRiverFlashRevision(input.config); }
  catch (error) { revision = { verified: false, revision: RIVERFLASH_PINNED_REVISION, pinnedRevision: RIVERFLASH_PINNED_REVISION, source: "pinned", details: (error as Error).message }; }
  let executableSha: string | null = null;
  try { executableSha = await sha256File(input.config.executable); } catch { /* metadata only */ }
  const queueMs = Math.max(0, input.startedAt.getTime() - new Date(input.createdAt).getTime());
  const wallMs = Math.max(0, input.completedAt.getTime() - input.startedAt.getTime());
  const perf = (input.parsed.perf as Record<string, string> | undefined) ?? undefined;
  const perfRuns = Array.isArray(input.parsed.perf_runs) ? input.parsed.perf_runs as Array<Record<string, string>> : [];
  const parsePerf = (row: Record<string, string>) => ({
    ...(row.dit ? { dit_s: Number(String(row.dit).replace(/s$/, "")) } : {}),
    ...(row.vae ? { vae_s: Number(String(row.vae).replace(/s$/, "")) } : {}),
    ...(row.enc ? { enc_s: Number(String(row.enc).replace(/s$/, "")) } : {}),
    ...(row.total ? { total_s: Number(String(row.total).replace(/s$/, "")) } : {}),
    ...(row.peak_vram ? { peak_vram: row.peak_vram } : {}),
    ...(row.cuda_graph ? { cuda_graph: row.cuda_graph } : {}),
  });
  const parsedStages = (input.parsed.stages as Record<string, number> | undefined) ?? undefined;
  const isRelayVsr = input.plan.profile === "relayvsr-upscale";
  const engineKind = isRelayVsr ? "relayvsr" : "h3-dwd";
  const stageLabelsRelayVsr = { dit_s: "RelayVSR DiT 1-step sampling", vae_s: "RelayVSR Flash VAE decode", enc_s: "Input/preprocess", total_s: "RelayVSR total engine time" };
  const stageLabelsH3Dwd = { dit_s: "H3 DWD pi-Flow sampling", vae_s: "SolH3DWDHead direct decode", enc_s: "H3 text + reference encode", total_s: "H3 DWD total engine time" };
  const stageLabels = isRelayVsr ? stageLabelsRelayVsr : stageLabelsH3Dwd;
  const stagedFrames = input.stagedFrames ?? [];
  const frameMeta = (ref: StagedReference) => ({ slot: ref.slot, name: ref.name, sha256: ref.sha256, bytes: ref.bytes });
  const firstFrame = stagedFrames.find((ref) => ref.slot === "first_frame");
  const lastFrame = stagedFrames.find((ref) => ref.slot === "last_frame");
  return {
    schema: "riverfield-generation-receipt-v1",
    engine: "riverflash",
    engine_revision: revision.revision,
    pinned_revision: revision.pinnedRevision,
    engine_revision_verified: revision.verified,
    engine_revision_source: revision.source,
    ...(revision.details ? { engine_revision_details: revision.details } : {}),
    backend: "riverflash-native",
    adapter_version: RIVERFLASH_ADAPTER_VERSION,
    profile: input.plan.profile,
    executable: input.config.executable,
    ...(executableSha ? { executable_sha256: executableSha } : {}),
    model_directory: input.config.modelsDir,
    parameters: {
      ...input.plan.parameters,
      argv: input.args,
    },
    inputs: {
      ...input.receiptInputs,
      ...(input.promptPath && existsSync(input.promptPath) ? { prompt_sha256: await sha256File(input.promptPath) } : {}),
      references: input.stagedReferences.map((ref) => ({
        slot: ref.slot, name: ref.name, sha256: ref.sha256, bytes: ref.bytes,
      })),
      ...(stagedFrames.length ? { conditioning_frames: stagedFrames.map(frameMeta) } : {}),
      ...(firstFrame ? { first_frame: frameMeta(firstFrame) } : {}),
      ...(lastFrame ? { last_frame: frameMeta(lastFrame) } : {}),
    },
    timings: {
      profile: input.plan.profile,
      engine_kind: engineKind,
      stage_labels: stageLabels,
      created_at: input.createdAt,
      started_at: input.startedAt.toISOString(),
      finished_at: input.completedAt.toISOString(),
      queue_ms: queueMs,
      wall_ms: wallMs,
      ...(parsedStages ? { stages: parsedStages } : {}),
      ...(perf ? { engine_perf: parsePerf(perf) } : {}),
      ...(perfRuns.length > 1 ? { engine_perf_runs: perfRuns.map((row, index) => {
        const runKind = isRelayVsr ? "relayvsr" : (index === 0 ? "h3-dwd" : "relayvsr");
        const runLabels = runKind === "relayvsr" ? stageLabelsRelayVsr : stageLabelsH3Dwd;
        return { engine_kind: runKind, stage_labels: runLabels, ...parsePerf(row) };
      }) } : {}),
    },
    output: input.outputPath && input.outputSha ? {
      file: basename(input.outputPath),
      path: input.outputPath,
      bytes: input.outputBytes,
      sha256: input.outputSha,
      metadata: input.probe,
    } : null,
    logs: {
      ...(input.logPath && existsSync(input.logPath) ? { file: "riverflash.log", bytes: statSync(input.logPath).size } : {}),
      ...input.parsed,
    },
    status: input.error ? "failed" : "succeeded",
    ...(input.error ? { error: input.error } : {}),
  };
}

const RIVERFLASH_ENV_BASE_KEYS = new Set(["PATH", "HOME", "USER", "LANG", "TMPDIR", "LD_LIBRARY_PATH", "ROCM_PATH", "HIP_PATH"]);

export function childEnvironment(config: RiverFlashConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (RIVERFLASH_ENV_BASE_KEYS.has(key) || /^LC_/.test(key)) env[key] = value;
  }
  env.TELA_MODELS = config.modelsDir;
  env.TELA_OFFLINE = "1";
  env.TELA_OVERWRITE = "1";
  env.TELA_PROGRESS = "1";
  env.HSA_USE_SVM = "0";
  env.HSA_ENABLE_SDMA = "0";
  Object.assign(env, config.env);
  return env;
}

export async function startRiverFlashJob(options: {
  app: App;
  plan: RiverFlashExecutionPlan & { backend: "riverflash" };
  values: Values;
  entry?: Entry;
  outDir: string;
  signal?: AbortSignal;
}): Promise<RiverFlashJob> {
  const { app, plan, values, outDir } = options;
  const config = parseRiverFlashEnv();
  if (!existsSync(config.executable)) throw new InputError(`RIVERFLASH_UNAVAILABLE: executable not found: ${config.executable}`);
  try { accessSync(config.executable, fsConstants.X_OK); } catch { throw new InputError(`RIVERFLASH_UNAVAILABLE: executable is not executable: ${config.executable}`); }
  if (!config.modelsDir) throw new InputError("RIVERFLASH_UNAVAILABLE: RIVERFLASH_MODELS (or TELA_MODELS) is not configured.");
  if (!existsSync(config.modelsDir)) throw new InputError(`RIVERFLASH_UNAVAILABLE: model directory not found: ${config.modelsDir}`);
  // Revision mismatch/dirty checkouts never block execution; the receipt records the actual HEAD
  // (or the pinned fallback metadata when RIVERFLASH_SOURCE_DIR is unavailable) and verified=false.
  verifyRiverFlashRevision(config);

  const workRoot = join(outDir, "riverflash-work");
  mkdirSync(workRoot, { recursive: true });
  const workDir = mkdtempSync(join(workRoot, "job-"));
  const outputPath = join(workDir, "out.mp4");
  const promptPath = join(workDir, "prompt.txt");
  const logPath = options.entry ? join(outDir, "history", options.entry.id, "riverflash.log") : join(workDir, "riverflash.log");
  if (options.entry) mkdirSync(join(outDir, "history", options.entry.id), { recursive: true });
  const env = childEnvironment(config);
  const args: string[] = [];
  let stagedReferences: StagedReference[] = [];
  let stagedFrames: StagedReference[] = [];
  let expected: Record<string, unknown> = {};
  let inputProbe: ProbedMedia | null = null;
  const receiptInputs: Record<string, unknown> = {};

  try {
    if (isH3RiverFlashProfile(plan.profile)) {
      const profile = plan.profile;
      requireModelFiles(config.modelsDir, H3_MODEL_FILES);
      const params = h3Parameters(values, profile);
      if (params.upscale !== "off") requireModelFiles(config.modelsDir, relayvsrModelFiles(params.upscale));
      const factor = params.upscale === "x2" ? 2 : params.upscale === "x4" ? 4 : 1;
      const upscaleArgs = params.upscale === "off" ? [] : ["--upscaler", `relayvsr-${params.upscale}:detail=${params.upscaleDetail}`];
      writeFileSync(promptPath, params.prompt, { encoding: "utf8", mode: 0o600 });
      stagedReferences = params.refs.map(({ slot, file }) => stageReference(workDir, slot, file));
      if (params.firstFrame) stagedFrames.push(stageReference(workDir, "first_frame", params.firstFrame));
      if (params.lastFrame) stagedFrames.push(stageReference(workDir, "last_frame", params.lastFrame));
      const dwdAdapter = params.steps === 4
        ? "pi_h3_1_5_4step_dwd_adapter_int8_convrot.safetensors"
        : "pi_h3_1_5_2step_dwd_adapter_int8_convrot.safetensors";
      args.push("render",
        "--checkpoint", "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
        "--quant", "dit=int8", "--quant", "text=int8", "--quant", "vae-video-dec=int8",
        "--lora", "none",
        "--dwd-adapter", dwdAdapter,
        "--sampler", "piflow", "--steps", String(params.steps), "--shift", "12/3", "--cfg", "1.0",
        "--text-encoder", "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
        "--plato-key", join(config.modelsDir, "plato_keys", "minimax_h3_32b_pk_lora_vision_qwen3.8_27b.safetensors"),
        "--video-vae", "minimax_h3_lynnreal_light_vae_int8_convrot.safetensors",
        "--attention-profile", "v8",
        ...stagedReferences.flatMap((ref) => ["--ref", ref.path]),
        ...stagedFrames.flatMap((frame) => frame.slot === "first_frame" ? ["--first-frame", frame.path] : ["--last-frame", frame.path]),
        "--size", `${params.dims.width}x${params.dims.height}`,
        "--frames", String(params.frames),
        "--audio", "generate",
        "--seed", String(params.seed),
        "--prompt", `@${promptPath}`,
        "--preview", "off",
        ...upscaleArgs,
        "-o", outputPath,
      );
      expected = { width: params.dims.width * factor, height: params.dims.height * factor,
        base_width: params.dims.width, base_height: params.dims.height, frames: params.frames, seed: params.seed,
        steps: params.steps, mode: params.mode, duration_requested: params.duration, duration_actual: params.durationActual,
        upscale: params.upscale, upscale_detail: params.upscaleDetail, references: stagedReferences.length };
      const stagedFrameMeta = (slot: string) => stagedFrames.find((row) => row.slot === slot);
      Object.assign(receiptInputs, {
        prompt_sha256: sha256Bytes(Buffer.from(params.prompt, "utf8")), prompt_chars: params.prompt.length,
        requested: { backend: "riverflash", aspect: params.aspect, megapixels: params.megapixels,
          duration: params.duration, duration_requested: params.duration,
          duration_actual: params.durationActual, snapped_duration_seconds: params.durationActual,
          requested_duration_seconds: params.duration, actual_duration_seconds: params.durationActual,
          frames: params.frames, seed: params.seed, steps: params.steps, mode: params.mode,
          upscale: params.upscale, upscale_detail: params.upscaleDetail,
          output_width: params.dims.width * factor, output_height: params.dims.height * factor },
        reference_count: stagedReferences.length,
        reference_mode: profile === "h3-ref2va-dwd2step-spark"
          ? (stagedReferences.length > 1 ? "multi-reference-ref2va" : stagedReferences.length === 1 ? "ref2va" : "fl2va-prompt-only")
          : params.mode,
        conditioning_mode: params.mode,
        ...(stagedFrameMeta("first_frame") ? { first_frame: stagedFrameMeta("first_frame")!.sha256 } : {}),
        ...(stagedFrameMeta("last_frame") ? { last_frame: stagedFrameMeta("last_frame")!.sha256 } : {}),
      });
    } else if (plan.profile === "relayvsr-upscale") {
      const factor = plan.parameters.factor;
      requireModelFiles(config.modelsDir, relayvsrModelFiles(factor));
      const video = values.video as FileValue;
      const ext = /\.(mp4|mov|webm|mkv)$/i.exec(video.name ?? "")?.[1]?.toLowerCase() ?? "mp4";
      const inputPath = join(workDir, `input.${ext}`);
      writeFileSync(inputPath, video.bytes, { mode: 0o600 });
      inputProbe = await probeMediaDetailed(inputPath).catch((error) => {
        throw new InputError(`video: input is not readable by ffprobe: ${(error as Error).message}`);
      });
      if (!inputProbe.videoCodec) throw new InputError("video: input has no video stream.");
      args.push("render", "-i", inputPath,
        "--upscaler", `relayvsr-${factor}:detail=${plan.parameters.detail}`,
        "--seed", String(plan.parameters.seed),
        "-o", outputPath);
      expected = { width: inputProbe.width, height: inputProbe.height, factor: Number(factor.slice(1)),
        frames: inputProbe.frameCount, fps: inputProbe.fps, audio: Boolean(inputProbe.audio) };
      Object.assign(receiptInputs, {
        input: { name: video.name ?? `input.${ext}`, sha256: plan.parameters.input_sha256, bytes: video.bytes.byteLength,
          metadata: inputProbe },
        requested: { backend: "riverflash", factor, detail: plan.parameters.detail, seed: plan.parameters.seed },
      });
    } else {
      throw new InputError(`Unsupported RiverFlash profile: ${String((plan as { profile?: unknown }).profile)}`);
    }
  } catch (error) {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }

  const job = new RiverFlashJob({
    plan, config, args, env, workDir, outputPath, logPath, expected, inputProbe, receiptInputs,
    stagedReferences, stagedFrames, promptPath, createdAt: options.entry?.created ?? new Date().toISOString(),
  });
  job.start(options.signal);
  registerRiverFlashJob(job);
  return job;
}

/** Build a receipt for the explicit ComfyUI alternative, so the chosen backend is unambiguous. */
export async function comfyReceiptForRiverFlash(options: {
  app: App; execution: RiverFlashExecutionPlan & { backend: "comfyui" }; values: Values;
  entry: Entry; outDir: string; jobId: string | null;
}): Promise<Record<string, unknown> | null> {
  if (!options.app.riverflash) return null;
  const files = options.entry.outputs.filter((o) => o.type === "video");
  let output: Record<string, unknown> | null = null;
  if (files.length) {
    const path = join(options.outDir, "history", options.entry.id, files[0].file);
    if (existsSync(path)) {
      const probe = await probeMediaDetailed(path).catch(() => null);
      const sha = await sha256File(path).catch(() => null);
      output = { file: files[0].file, bytes: statSync(path).size, sha256: sha, ...(probe ? { metadata: probe } : {}) };
    }
  }
  const started = options.entry.started ?? options.entry.created;
  const finished = options.entry.finished ?? new Date().toISOString();
  const prompt = typeof options.values.prompt === "string" ? options.values.prompt : "";
  const promptSha = prompt ? createHash("sha256").update(prompt).digest("hex") : null;
  const scalar = (source: Values) => Object.fromEntries(Object.entries(source).filter(([, value]) =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"));
  const requestedScalar = scalar(options.values);
  const effectiveScalar = scalar(options.execution.values);
  const modelConfiguration = Object.fromEntries(Object.entries(effectiveScalar).filter(([key]) =>
    /model|unet|clip|vae|adapter|lora|steps|sampler|schedule|shift|cfg|quant|profile|seed|frames|duration|width|height|aspect|megapixels/i.test(key)));
  return {
    schema: "riverfield-generation-receipt-v1",
    engine: "comfyui",
    engine_revision: null,
    backend: "comfyui",
    adapter_version: RIVERFLASH_ADAPTER_VERSION,
    profile: options.execution.profile,
    target_app: options.execution.targetAppId,
    parameters: {
      ...options.execution.parameters,
      ...(promptSha ? { prompt_sha256: promptSha } : {}),
      ...(prompt ? { prompt_chars: prompt.length } : {}),
    },
    inputs: {
      ...(promptSha ? { prompt_sha256: promptSha, prompt_chars: prompt.length } : {}),
      references: options.entry.inputs.filter((i) => i.type === "image").map((i) => ({ slot: i.id, name: i.name, file: i.file })),
    },
    requested_parameters: requestedScalar,
    effective_parameters: effectiveScalar,
    model_configuration: modelConfiguration,
    compilation: options.entry.compilation ?? null,
    duration_contract: options.entry.duration_contract ?? null,
    timings: {
      created_at: options.entry.created, started_at: started, finished_at: finished,
      queue_ms: Math.max(0, new Date(started).getTime() - new Date(options.entry.created).getTime()),
      wall_ms: Math.max(0, new Date(finished).getTime() - new Date(started).getTime()),
      ...(options.entry.seconds !== null ? { backend_seconds: options.entry.seconds } : {}),
    },
    output,
    job_id: options.jobId,
    status: options.entry.status,
    ...(options.entry.error?.message ? { error: options.entry.error.message } : {}),
  };
}

/** Finalize a receipt for either backend after History.follow has stored the output. */
export async function finalizeRiverFlashReceipt(options: {
  app: App; execution: RiverFlashExecutionPlan; values: Values; entry: Entry; outDir: string;
  job?: JobLike | null; nativeJob?: RiverFlashJob | null; jobId?: string | null;
}): Promise<Record<string, unknown> | null> {
  const { app, execution, entry, outDir } = options;
  if (!app.riverflash) return null;
  if (execution.backend === "comfyui") {
    return comfyReceiptForRiverFlash({ app, execution, values: options.values, entry, outDir, jobId: options.jobId ?? entry.job ?? null });
  }
  const job = options.nativeJob ?? null;
  let receipt = job?.receipt ?? (job ? await job.failureReceipt() : null);
  if (!receipt) return null;
  // Replace the temporary output path/name with the durable History output name.
  const output = entry.outputs.find((o) => o.type === "video");
  if (output && receipt.output && typeof receipt.output === "object") {
    const base = receipt.output as Record<string, unknown>;
    const { path: _temporaryPath, ...durable } = base;
    receipt = {
      ...receipt,
      output: { ...durable, file: output.file, history_id: entry.id, bytes: durable.bytes ?? null, sha256: durable.sha256 ?? null },
    };
  }
  const status = entry.status;
  return { ...receipt, status, ...(entry.error?.message ? { error: entry.error.message } : {}) };
}

export async function riverFlashDetailedProbe(path: string): Promise<ProbedMedia> {
  return probeMediaDetailed(path);
}

export { sha256File as riverFlashFileSha256, readFileSync as _rfReadFileSyncForTests };
