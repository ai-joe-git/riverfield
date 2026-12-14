// Autonomous Studio contracts. These types are the durable shape of a commissioned
// production: the brief, the hierarchical plan, the compiled prompts, the QA ledger and the
// final delivery. They are persisted inside the Production Engine run so a studio production
// survives reconnects and process restarts without a second store.
//
// This module deliberately has no runtime imports: production-types.ts depends on it.
import type { StudioDesign } from "./studio-design.ts";
import type { NativePromptContractReceipt, NativePromptNormalization } from "./native-prompt-contract.ts";

export const STUDIO_VERSION = 1 as const;

export type StudioStage =
  | "resolve" | "design" | "write" | "plan" | "compile" | "preflight" | "render"
  | "observe" | "qa" | "repair" | "assemble" | "deliver"
  | "completed" | "needs_attention" | "canceled";

export type StudioProfile = "build" | "production";
export type StudioResolution = "720p" | "1080p" | "2k";

export type StudioOptions = {
  /** Rendering profile. A draft is 2+1 Fast at 720p; production is 3+1 Cinema at 1080p. */
  profile: StudioProfile;
  /** Explicit output resolution. Empty follows the profile: 720p draft, 1080p production. */
  resolution?: StudioResolution | "";
  /** Production is only allowed when the caller explicitly confirms it. */
  productionConfirmed: boolean;
  /** The harness LLM performs the text/vision tasks declared by the MCP instead of ComfyUI. */
  textTasks: boolean;
  /** Video app. Defaults to the pi-H3 1.5 Director. */
  app: string;
  language: string;
  aspect: string;
  /** Requested visual style. Empty means it is derived from the brief/production. */
  style: string;
  tone: string;
  audience: string;
  /** Pure T2VA unless the caller asked for reference conditioning. */
  pureT2V: boolean;
  seed: number;
  /** Per-scene regeneration budget. */
  maxRendersPerScene: number;
  maxTotalRenders: number;
  /** Wall-clock budget for the whole production, in minutes. */
  wallClockMinutes: number;
  /** Stop at each accepted scene for a human review? Off by default: an autonomous draft. */
  reviewCheckpoints: boolean;
  /** Existing production assets the caller explicitly wants as references. */
  references: string[];
  /** Explicit user staging constraint: at most this many visible characters per clip. */
  maxVisibleCharacters?: number;
  /** Explicit user staging constraint: at most this many distinct speaking characters per clip. */
  maxSpeakingCharacters?: number;
  /** native = creative clips + the native multimodal Ref2VA prompt generator (default for new
   *  commissions). legacy = the old screenplay/design/pacing pipeline (preserved productions). */
  creative: "native" | "legacy";
};

export type StudioDialogue = {
  speaker: string;
  line: string;
  /** Off-screen voice: injected as a VOICE identity, never as a visible character. */
  offscreen?: boolean;
};

export type StudioShot = {
  id: string;
  /** What the camera sees and what happens. Beats are grouped into native windows. */
  description: string;
  camera: string;
  speaker?: string | null;
  line?: string;
  size?: "wide" | "medium" | "close";
  cast?: Array<{ id: string; position: string; depth: string }>;
  dialogue?: Array<{ line: string; startSeconds: number; endSeconds: number; voice?: string }>;
  maxHeadHeightPct?: number;
  startSeconds?: number;
  endSeconds?: number;
};

export type StudioScenePlan = {
  id: string;
  number: number;
  act: number;
  title: string;
  location: string;
  /** Canonical environment key resolved from the Production Design (never a free-text guess). */
  environmentKey?: string;
  /** Named area inside that environment, when the scene is staged in a zone. */
  environmentZone?: string;
  characters: string[];
  /** Canonical PROP keys the scene explicitly uses; a structured binding for reference planning. */
  propIds?: string[];
  /** Native clip: its reference manifest is exactly the declared participants. Text inference
   *  must never add an off-screen speaker or an unrelated catalog identity. */
  declaredOnly?: boolean;
  synopsis: string;
  action: string;
  dialogue: StudioDialogue[];
  shots: StudioShot[];
  targetSeconds: number;
  transition: "cut" | "end" | "dissolve";
  soundscape: string;
  music: string;
  status: "planned" | "written" | "compiled" | "rendered" | "accepted" | "rejected" | "failed";
  /** Final H3 window prompts, in order, after the native writer and the identity composer. */
  prompts?: string[];
  /** Measured content length of each compiled window, in seconds. */
  windowSeconds?: number[];
  compiledAt?: string;
  /** Content hash of every compilation dependency. A compiled scene is reused only while it
   *  matches the current scene, identity, style, references and native writer systems. */
  compileKey?: string;
  /** Durable per-window prompts keyed by their exact native request hash. */
  compileWindows?: Array<{ key: string; prompt: string }>;
  /** Native prompt lifecycle: generated, validated, failed, or invalidated by a dependency change. */
  promptState?: "generated" | "validated" | "failed" | "stale";
  /** Monotonic prompt revision for this clip. */
  promptRevision?: number;
  /** Prior raw/effective prompt revisions, never deleted. */
  promptHistory?: Array<{
    revision: number;
    rawPrompt: string;
    rawPromptHash: string;
    effectivePrompt: string;
    effectivePromptHash: string;
    promptValidation?: NativePromptContractReceipt;
    referenceManifest?: Array<{ picture: number; assetId: string; hash?: string; label?: string; kind?: string; key?: string }>;
    at: string;
    reason: string;
    status: "validated" | "failed" | "invalidated";
  }>;
  /** Why the current effective prompt is no longer executable. */
  promptInvalidation?: {
    reason: string;
    at: string;
    changedAssetIds: string[];
    previousAssetId?: string;
    replacementAssetId?: string;
  };
  /** Exactly what the prompt generator returned, before any deterministic normalization. */
  rawPrompt?: string;
  rawPromptHash?: string;
  effectivePromptHash?: string;
  promptNormalization?: Pick<NativePromptNormalization, "changed" | "changes" | "diff">;
  /** The durable native Ref2VA contract receipt for the effective prompt and manifest. */
  promptValidation?: NativePromptContractReceipt;
  qa?: StudioSceneQa;
  attempts?: number;
  candidateId?: string;
  runSceneId?: string;
  errors?: string[];
  /** Non-blocking compile warnings a reviewer must see (unpinned location, content shortfall). */
  warnings?: string[];
};

export type StudioSceneQa = {
  status: "pass" | "warn" | "fail" | "incomplete" | "not_run";
  /** A pass is verified; an incomplete/warn QA stays explicitly unverified. */
  verification?: "verified" | "unverified";
  performed: { visual: boolean; dialogue: boolean; comparison: boolean; alignment: boolean };
  findings: string[];
  defects: string[];
  missingChecks: string[];
  endingVerified?: boolean;
  checkedAt?: string;
  blockingFindings?: string[];
  matchedLines?: number;
  intendedLines?: number;
  maxHeadHeightPct?: number;
};

export	type StudioIdentityCast = {
  key: string;
  name: string;
  /** Provenance: character library, production asset, canonical design, or writer-original. */
  source: "character-library" | "production-asset" | "design" | "writer-original";
  libraryId?: string;
  actor?: string;
  description: string;
  blockId?: string;
  recurring: boolean;
};

export type StudioIdentityState = {
  franchise?: string;
  productionTitle: string;
  style: string;
  cast: StudioIdentityCast[];
  settings: Array<{ key: string; name: string; description: string; blockId?: string; zone?: string }>;
  /** Human-readable note about draft (non-canonical) identity blocks used by the draft. */
  approval: "draft" | "partly-approved" | "approved";
};

export type StudioDelivery = {
  productionId: string;
  episodeId: string;
  runId: string;
  video: { file: string; path: string; url: string; assetId?: string; bytes?: number; sha256?: string };
  requestedDurationSeconds: number;
  actualDurationSeconds: number;
  profile: StudioProfile;
  app: string;
  /** Final delivery is verified only when every scene passed QA. */
  verification?: "verified" | "unverified";
  /** completed_verified / completed_unverified; never a silent pass for incomplete QA. */
  verdict?: "completed_verified" | "completed_unverified";
  /** The requested-duration criterion, measured on the assembled file. */
  duration?: { requestedSeconds: number; actualSeconds: number; tolerance: number; criterion: "pass" | "fail" };
  megapixels: number;
  schedule?: string;
  steps: number;
  upscale_steps?: number;
  seed: number;
  resolution?: { width: number; height: number };
  /** Measured from the assembled file, not the planned tier. */
  fps?: number;
  media?: { width: number; height: number; fps: number; duration: number; audio: boolean };
  scenes: number;
  segments: number;
  qa: StudioQaSummary;
  limitations: string[];
  deliveredAt: string;
  audioMastering?: { integratedLufs: number; truePeakDbtp: number };
  endingVerified?: boolean;
};

export type StudioQaSummary = {
  status: "pass" | "warn" | "fail" | "incomplete";
  scenes: number;
  accepted: number;
  warnings: number;
  failures: number;
  unverified: number;
  checksPerformed: string[];
  checksNotPerformed: string[];
};

export type StudioProgress = {
  stage: StudioStage;
  sceneIndex: number;
  scenesTotal: number;
  completedScenes: number;
  percent: number;
  message?: string;
  updatedAt: string;
};

/** Durable, user-visible compilation progress. `studio_status` used to show only the render
 *  scene index, so a long compile looked frozen at 0%. */
export type StudioCompileProgress = {
  sceneIndex: number;
  scenesTotal: number;
  windowIndex: number;
  windowsTotal: number;
  completedScenes: number;
  reusedScenes: number;
  reusedWindows: number;
  startedAt: string;
  updatedAt: string;
  message?: string;
};

export type StudioState = {
  version: typeof STUDIO_VERSION;
  shotContract?: 1;
  durationRepairs?: number;
  studioId: string;
  productionId: string;
  seasonId?: string;
  episodeId: string;
  episodeTitle?: string;
  episodeNumber?: number;
  /** Production title. The episode title is `episodeTitle`. */
  title: string;
  logline: string;
  brief: string;
  /** The duration the caller asked for. */
  requestedDurationSeconds: number;
  /** The duration the plan and the compiled content actually target. */
  plannedDurationSeconds: number;
  options: StudioOptions;
  /** Canonical production design: style, entities, environments, props and constraints. */
  design?: StudioDesign;
  /** Production-design fidelity review and bounded repair evidence. */
  designQa?: import("./studio-design-qa.ts").DesignQaReport;
  identity: StudioIdentityState;
  actCount: number;
  scenes: StudioScenePlan[];
  /** Compact review of the screenplay before rendering. */
  scriptReview: {
    performed: boolean;
    issues: string[];
    repairs: string[];
    acts: Array<{ index: number; title: string; scenes: number; seconds: number }>;
    totalSeconds: number;
  };
  qa: StudioQaSummary;
  /** Durable per-task intelligence receipts (backend, model, tokens, timings). */
  intelligence?: import("./studio-intelligence.ts").StudioIntelligenceReceipt[];
  delivery?: StudioDelivery;
  /** Durable native assembly checkpoint; never a substitute for delivery. */
  assembly?: { key: string; state: "assembled" | "archived"; path: string; hash?: string;
    assetId?: string; media?: Record<string, unknown>; createdAt: string };
  limitations: string[];
  unresolvedDefects: string[];
  /** Historical deterministic failures that a later repair resolved. They stay inspectable but
   *  are no longer current blockers. */
  resolvedErrors?: string[];
  progress: StudioProgress;
  /** Native creative clip plan, when this run uses the simplified pipeline. */
  creativePlan?: import("./studio-native.ts").NativePlan;
  /** How this production came to exist: a new original universe, a franchise adaptation, or a
   *  new episode of an existing production. Used only to decide who establishes identity. */
  provenance?: "original" | "franchise" | "existing";
  /** Live per-scene/per-window compilation checkpoints, independent of render progress. */
  compile?: StudioCompileProgress;
  /** Window-allocation policy version used by the persisted render plan. A mismatch forces a
   *  pacing replan from the cached native prompts before any render, never a Halogen rewrite. */
  compilePlanVersion?: number;
  /** Studio-level command key for idempotent creation. */
  commandKey?: string;
  pendingRevision?: { sceneId: string; notes: string };
  /** Bounded native recovery evidence, exposed through studio_status. */
  recovery?: {
    attempts: number;
    maxAttempts: number;
    lastAction?: string;
    lastReason?: string;
    lastError?: string;
    lastCommandKey?: string;
    referenceRepairs?: number;
    promptRecompiles?: number;
    updatedAt?: string;
  };
  createdAt: string;
  updatedAt: string;
};

/** The compact answer to a commissioning call. Never a manifest. */
export type StudioReceipt = {
  studioId: string;
  productionId: string;
  episodeId: string;
  runId: string;
  status: "queued" | "running" | "paused" | "needs_attention" | "completed" | "canceled" | "failed";
  stage: StudioStage;
  title: string;
  requestedDurationSeconds: number;
  plannedDurationSeconds?: number;
  progress?: { completedScenes: number; scenesTotal: number; percent: number };
  delivery?: Pick<StudioDelivery, "video" | "actualDurationSeconds" | "qa" | "verification" | "verdict">;
  next?: string[];
};
