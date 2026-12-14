// Riverfield Production Engine — Phase 0 data contracts.
// These types are engine-independent: H3, Pika, pi-H3 and LTX are execution clients.
import { createHash } from "node:crypto";
import type { DialogueAlignment } from "./dialogue-alignment.ts";
import type { AnalysisImage } from "./evidence-images.ts";

export const PRODUCTION_SCHEMA_VERSION = 1 as const;
export const MEMORY_CATEGORIES = ["identity", "state", "episodic", "narrative"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export type ActorKind = "agent" | "human" | "import" | "system";
export type Actor = { kind: ActorKind; id?: string };

export type Provenance = {
  source: ActorKind;
  actorId?: string;
  sourceEventId?: string;
  sourceRunId?: string;
  note?: string;
};

export type ProductionMeta = {
  id: string;
  title: string;
  logline: string;
  description?: string;
  style?: string;
  status: "draft" | "active" | "archived";
  createdAt: string;
  createdBy: string;
};

export type Season = {
  id: string;
  productionId: string;
  number: number;
  title: string;
  createdAt: string;
};

export type EpisodeStatus = "draft" | "active" | "archived";
export type Episode = {
  id: string;
  productionId: string;
  seasonId: string;
  number: number;
  title: string;
  status: EpisodeStatus;
  createdAt: string;
};

export type Scene = {
  id: string;
  productionId: string;
  episodeId: string;
  number: number;
  title: string;
  status: "draft" | "canon" | "archived";
  characterIds: string[];
  locationIds: string[];
  summary: string;
  createdAt: string;
};

export type CandidateOutput = {
  type: "video" | "image" | "audio" | "text" | "file";
  file: string;
  name: string;
  path: string;
  hash?: string;
  fps?: number;
  frameCount?: number;
  duration?: number;
  verified?: boolean;
  audio?: boolean;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
};

export type CandidateSegment = {
  index: number;
  prompt: string;
  images: number[];
  audios: number[];
  videos?: number[];
  startFrame?: number;
  endFrame?: number;
};

export type CandidateProvenance = {
  brief?: string;
  segments: CandidateSegment[];
  render?: Record<string, unknown>;
  output?: { fps?: number; frameCount?: number; duration?: number; verified: boolean };
  timebase: "final-output";
  overlaps?: number[];
};

export type Candidate = {
  id: string;
  productionId: string;
  label: string;
  source: "history" | "manual" | "import";
  sourceRunId?: string;
  app?: string;
  prompt?: string;
  outputs: CandidateOutput[];
  bindings: SceneRenderBinding[];
  render?: Record<string, unknown>;
  provenance?: CandidateProvenance;
  createdAt: string;
  createdBy: string;
  /** Immutable content hash; a different candidate can never reuse it silently. */
  contentHash: string;
};

export type SceneRenderBinding = {
  id: string;
  sceneId: string;
  candidateId: string;
  runId?: string;
  /** The frame coordinates below are in the final rendered output. */
  timebase: "final-output";
  timelineStartFrame: number;
  timelineEndFrame: number;
  segmentIndex: number;
  sourceStartFrame?: number;
  sourceEndFrame?: number;
  outputHash?: string;
  fps?: number;
};

export type BindingCorrection = {
  id: string;
  candidateId: string;
  originalBindingId: string;
  originalSceneId: string;
  correctedBindingId: string;
  correctedSceneId: string;
  timelineStartFrame: number;
  timelineEndFrame: number;
  sourceHash: string;
  candidateContentHash: string;
  sourceRunId?: string;
  reason: string;
  sources: string[];
  createdAt: string;
  createdBy: string;
  supersedesOriginal: true;
};

export type FactPhase = "opening" | "closing" | "global";

export type FactRevision = {
  revision: number;
  text: string;
  subjectIds: string[];
  tags: string[];
  sceneId?: string;
  phase: FactPhase;
  data?: unknown;
  provenance: Provenance;
  approvedAt: string;
  approvedBy: string;
  sourceEventId: string;
};

// Phase 1 — Audiovisual Observer contracts. These are evidence records, never canonical facts.
export const OBSERVATION_SCHEMA_VERSION = 1 as const;
export type ObservationConfidence = "confirmed" | "probable" | "uncertain" | "not_observable";
export type ObservationStateValueSource = "visual" | "comparison" | "dialogue" | "review";
export type ObservationStageName = "resolve" | "evidence" | "asr" | "alignment" | "visual" | "comparison" | "report";
export type ObservationStageStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "canceled";
export type ObservationStage = {
  name: ObservationStageName;
  status: ObservationStageStatus;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
};

export type ObservationEvidence = {
  id: string;
  kind: "opening_frame" | "closing_frame" | "shot_frame" | "sample_frame" | "reference_frame" | "audio" | "video";
  file: string;
  path?: string;
  hash?: string;
  mime?: string;
  timestampSeconds?: number;
  frame?: number;
  bindingId?: string;
  shotId?: string;
  label?: string;
};

export type ObservationTechnical = {
  sourcePath: string;
  sourceHash: string;
  sourceVerified: boolean;
  width?: number;
  height?: number;
  fps: number;
  frameCount?: number;
  duration: number;
  videoCodec?: string;
  audioStreams: { codec?: string; sampleRate?: number; channels?: number; duration?: number }[];
  sceneStartFrame: number;
  sceneEndFrame: number;
  sceneStartSeconds: number;
  sceneEndSeconds: number;
};

export type ObservationShot = {
  id: string;
  bindingId: string;
  segmentIndex: number;
  startFrame: number;
  endFrame: number;
  startSeconds: number;
  endSeconds: number;
  detector: "ffmpeg-scene" | "native-segment";
  evidenceIds: string[];
};

export type ObservationClaim = {
  text: string;
  evidenceIds: string[];
  confidence: ObservationConfidence;
};

export type ObservationCharacter = {
  description: string;
  identityMatch: "matches" | "probable" | "uncertain" | "not_observable";
  identitySubject?: string;
  clothing?: string;
  hair?: string;
  physicalAppearance?: string;
  evidenceIds: string[];
  uncertainties?: string[];
};

export type ObservationVisual = {
  characters: ObservationCharacter[];
  location?: { description: string; evidenceIds: string[]; confidence: ObservationConfidence };
  props: { description: string; state?: string; evidenceIds: string[] }[];
  actions: { description: string; evidenceIds: string[] }[];
  composition: { description: string; evidenceIds: string[] }[];
  expressions: { description: string; evidenceIds: string[] }[];
  stylisticEffects?: { description: string; evidenceIds: string[] }[];
  artifacts: { description: string; evidenceIds: string[] }[];
  openingState?: { description: string; evidenceIds: string[] };
  closingState?: { description: string; evidenceIds: string[] };
  uncertainties: string[];
  claims: ObservationClaim[];
};

export type ObservationNativeEvidence = {
  id: string;
  kind: "video" | "audio";
  file: string;
  path?: string;
  hash: string;
  mime: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  fps?: number;
  frameCount?: number;
  sampleRate?: number;
  bindingId?: string;
  sourceHash: string;
  /** How the backend consumes the native media, where it is known. */
  backendPreprocessing?: string;
};

export type ObservationAudiovisualClaim = {
  description: string;
  evidenceIds: string[];
  confidence: ObservationConfidence;
  /** Native-media claims are model observations until independently reviewed. */
  verification?: "unverified" | "independently_supported";
};

export type ObservationAudiovisual = {
  mode: "audiovisual";
  audioVerified?: boolean;
  supplied: { videoId?: string; audioId?: string };
  temporalActions: ObservationAudiovisualClaim[];
  dialogueAndReactions: ObservationAudiovisualClaim[];
  music: ObservationAudiovisualClaim[];
  environmentalSound: ObservationAudiovisualClaim[];
  soundEffects: ObservationAudiovisualClaim[];
  synchronization: ObservationAudiovisualClaim[];
  voiceDelivery: ObservationAudiovisualClaim[];
  audioArtifacts: ObservationAudiovisualClaim[];
  visualArtifacts: ObservationAudiovisualClaim[];
  limitations: string[];
};

export type ObservationUtterance = {
  id: string;
  startSeconds: number;
  endSeconds: number;
  startFrame?: number;
  endFrame?: number;
  text: string;
  language?: string;
  confidence?: number | null;
  speaker?: { label: string; attribution: "confirmed" | "probable" | "unknown" };
  unclear: boolean;
  evidenceIds: string[];
};

export type ObservationDialogue = {
  provider: "whisper-turbo" | "halogen-npu" | "harness" | "manual" | "none";
  model?: string;
  text: string;
  language?: string;
  utterances: ObservationUtterance[];
  limitations: string[];
  evidenceIds: string[];
  words?: Array<{ startSeconds: number; endSeconds: number; text: string }>;
  /** Raw adapter outputs retained for the review evidence package. */
  rawTranscript?: string;
  rawSegments?: string;
};

export type ObservationFinding = {
  id: string;
  category: "character" | "wardrobe" | "prop" | "action" | "dialogue" | "event" | "location" | "continuity" | "creative_deviation" | "coverage";
  expected: string;
  observed: string;
  classification: ObservationConfidence;
  rationale: string;
  evidenceIds: string[];
  dialogueMatch?: "exact" | "partial" | "mismatch" | "none";
  proposedChange?: FactChange;
};

export type RejectedFinding = {
  /** Exact model finding retained when its classification/category is invalid. */
  original: unknown;
  code: string;
  message: string;
};

export type BudgetAmendment = {
  id: string;
  at: string;
  approvedBy: string;
  fromBasis: "total-elapsed";
  toBasis: "active-production";
  previousLimitMinutes: number;
  newLimitMinutes: number;
  activeMinutesUsed: number;
  remainingActiveMinutes: number;
  countersUnchanged: Record<string, number>;
  note: string;
  originalWallClockAudit: string;
};

export type RejectedProposal = {
  /** Exact model output retained for audit; never cast into a valid FactChange. */
  original: unknown;
  code: string;
  message: string;
};

export type ObservationComparison = {
  findings: ObservationFinding[];
  proposedChanges: FactChange[];
  limitations: string[];
  comparedAt: string;
  comparisonPromptVersion: string;
  /** Optional proposals are rejected individually and preserved here. */
  rejectedProposals?: RejectedProposal[];
  rejectedFindings?: RejectedFinding[];
};

export type ObservationReport = {
  schemaVersion: typeof OBSERVATION_SCHEMA_VERSION;
  reportVersion: number;
  productionId: string;
  episodeId: string;
  sceneId: string;
  candidateId: string;
  sourceRunId?: string;
  sourceOutputHash: string;
  bindingIds: string[];
  timebase: "final-output";
  seniorReview?: {
    sourceObservationId: string;
    sourceRevision: number;
    reviewedAt: string;
    reusedEvidence: true;
    reusedVisual: boolean;
    reusedDialogue: boolean;
  };
  observer: {
    model: string;
    provider: "qwen-comfyui" | "comfyui" | "blackriver" | "mock";
    version: string;
    promptVersion: string;
    configuration: Record<string, unknown>;
    /** Exact selected checkpoint and modality evidence for both independent passes. */
    visualCheckpoint?: {
      id: string; file: string; label: string; family: string; quantization: string; clipType: string;
    };
    comparisonCheckpoint?: {
      id: string; file: string; label: string; family: string; quantization: string; clipType: string;
    };
    inputModalities?: { text: true; image: boolean; video: boolean; audio: boolean };
    observationMode?: "visual" | "audiovisual";
    profile?: "custom" | "fast" | "detailed" | "senior" | "experimental-av";
    experimental?: boolean;
    audioClaimsUnverified?: boolean;
    effectiveConfiguration?: Record<string, unknown>;
    nativeInputs?: {
      video?: { file: string; hash: string; startSeconds: number; endSeconds: number; sourceHash: string };
      audio?: { file: string; hash: string; startSeconds: number; endSeconds: number; sourceHash: string };
    };
  };
  createdAt: string;
  technical: ObservationTechnical;
  evidenceBudget?: {
    maxFrames: number;
    extractedFrames: number;
    visualFrames: number;
    reviewedShots?: number;
    mandatoryShotCoverage: true;
    semantics: "hard-cap-with-mandatory-shot-coverage";
  };
  nativeBoundaries: { bindingId: string; segmentIndex: number; startFrame: number; endFrame: number; startSeconds: number; endSeconds: number }[];
  shots: ObservationShot[];
  visual?: ObservationVisual;
  analysisImages?: AnalysisImage[];
  intendedBrief?: import("./dialogue-alignment.ts").IntendedBrief;
  dialogueAlignment?: DialogueAlignment;
  audiovisual?: ObservationAudiovisual;
  nativeEvidence?: ObservationNativeEvidence[];
  dialogue?: ObservationDialogue;
  comparison?: ObservationComparison;
  proposalAudit?: { accepted: FactChange[]; rejected: { change: FactChange; code: string; message: string }[] };
  observedEvents: { text: string; evidenceIds: string[]; confidence: ObservationConfidence }[];
  evidence: ObservationEvidence[];
  confidence: ObservationConfidence;
  uncertainties: string[];
  limitations: string[];
  stages: ObservationStage[];
  failure?: { stage: ObservationStageName; message: string };
};

export type Observation = {
  id: string;
  productionId: string;
  sceneId: string;
  candidateId?: string;
  runId?: string;
  text: string;
  evidence: { type: string; path: string; startFrame?: number; endFrame?: number }[];
  /** Manual notes and automated reports share this immutable record. */
  kind?: "manual" | "analysis";
  revision?: number;
  previousRevisionId?: string;
  report?: ObservationReport;
  createdAt: string;
  createdBy: string;
  source: ActorKind;
};

export type BibleFact = {
  id: string;
  productionId: string;
  category: MemoryCategory;
  text: string;
  subjectIds: string[];
  tags: string[];
  data?: unknown;
  /** Scene at which this fact becomes applicable; omitted means production-global. */
  sceneId?: string;
  /** opening applies before the scene; closing is the scene outcome. */
  phase: FactPhase;
  /** Previous canonical values, retained for historical context reconstruction. */
  history: FactRevision[];
  provenance: Provenance;
  revision: number;
  approvedAt: string;
  approvedBy: string;
  sourceEventId: string;
};

export type FactChange = {
  op: "add" | "update";
  category: MemoryCategory;
  factId?: string;
  text: string;
  subjectIds?: string[];
  tags?: string[];
  data?: unknown;
  evidenceIds?: string[];
  sceneId?: string;
  phase?: FactPhase;
  provenance?: Partial<Provenance>;
};

export type SceneDecision = {
  sceneId: string;
  status: "draft" | "canon";
  canonicalCandidateId?: string;
  canonicalBindingIds: string[];
  alternateCandidateIds: string[];
  rejectedCandidateIds: string[];
  revision: number;
  approvedAt?: string;
  approvedBy?: string;
};

export type ProposedSceneDecision = {
  sceneId: string;
  candidateId: string;
  decision: "canon" | "alternate" | "reject";
  bindingIds?: string[];
};

export type CanonProposal = {
  id: string;
  productionId: string;
  title: string;
  note: string;
  expectedRevision: number;
  sceneDecision?: ProposedSceneDecision;
  changes: FactChange[];
  fingerprint: string;
  status: "proposed" | "approved" | "rejected";
  createdAt: string;
  createdBy: string;
  createdByKind: ActorKind;
  approvedAt?: string;
  approvedBy?: string;
};

// Locked Block Protocol — production-scoped, versioned identity text. Blocks are not narrative
// facts and never enter the Bible: they are the canonical words used to describe an identity in
// every prompt. The text is immutable once approved; edits create a new version or a variant.
export const LOCKED_BLOCK_KINDS = ["STYLE", "CHARACTER", "SETTING", "PROP", "VOICE", "CAMERA"] as const;
export type LockedBlockKind = (typeof LOCKED_BLOCK_KINDS)[number];
export const LOCKED_BLOCK_STATUSES = ["draft", "approved", "stale", "archived"] as const;
export type LockedBlockStatus = (typeof LOCKED_BLOCK_STATUSES)[number];

/** Who owns a visual identity and how strictly it may be changed. */
export type IdentityAuthority = "original-unestablished" | "original-established" | "user-constrained" | "franchise" | "derivative";
/** Whether an identity needs its own canonical reference asset. Narrative importance and visual
 *  identity importance are separate: `critical` is story meaning, `referenceRole` is the actual
 *  image dependency. */
export type ReferenceRole = "required" | "optional" | "fixture";
/** The visual representation a reference needs. A simple prop does not require a four-view sheet. */
export type ReferenceView = "turnaround" | "product" | "multi-view" | "plate";

export type LockedBlockSource = {
  /** How the canonical text was obtained: read from actual pixels, or written by a human. */
  method: "asset-analysis" | "text" | "import";
  assetIds: string[];
  /** Asset id -> SHA-256 of the bytes that were inspected when the text was written. */
  assetHashes: Record<string, string>;
  analysisVersion?: string;
  model?: string;
  observationId?: string;
  promptVersion?: string;
  /** Visual parents for a derived reference/variant. */
  parentAssetIds?: string[];
  parentHashes?: Record<string, string>;
  derivation?: string;
  /** A newly introduced identity belongs to the scene (or episode) that introduced it. */
  sceneId?: string;
  episodeId?: string;
  /** Visual authority: a design proposal before its first accepted image, an established
   *  identity after it, or a strict franchise/user-constrained/derivative identity. */
  authority?: IdentityAuthority;
  /** required: a canonical reference is mandatory. optional: incidental object, scene text only.
   *  fixture: fixed furniture/installation represented by its environment plate. */
  referenceRole?: ReferenceRole;
  /** The reference representation chosen for this identity. */
  referenceView?: ReferenceView;
  /** The original creative description, preserved for audit after an accepted image reconciles
   *  the visible appearance. */
  designIntent?: string;
  /** Explicit user requirements that reference QA must honor. */
  requiredAttributes?: string[];
  /** When the first accepted image established this identity. */
  establishedAt?: string;
  /** Evidence-grounded appearance observed in the accepted canonical image. */
  observedAppearance?: string;
  /** Ordered activation history for this block's canonical reference asset(s). */
  referenceHistory?: Array<{
    assetId: string;
    hash?: string;
    activatedAt: string;
    reason?: string;
    previousAssetIds?: string[];
    supersededAssetIds?: string[];
    adoptedFrom?: string;
    commandKey?: string;
  }>;
  /** Assets replaced by the active reference. They remain inspectable, never deleted. */
  supersededAssetIds?: string[];
  /** Why the current reference was activated, when it differs from initial generation. */
  referenceReason?: string;
  /** Monotonic canonical-reference version, independent of the identity text version. */
  referenceVersion?: number;
  /** Prior identity descriptions, preserved when a reference repair corrects a stale setting text. */
  identityTextHistory?: Array<{ text: string; hash: string; reason: string; at: string; commandKey?: string }>;
};

export type LockedBlockStale = {
  at: string;
  reason: string;
  assetIds: string[];
  expected: Record<string, string>;
  actual: Record<string, string | null>;
};

export type LockedCharacterTraits = Partial<Record<"hatShape" | "hatColors" | "hood" | "outerwear" |
  "outerwearColor" | "mittenColor" | "hairVisibility", string>>;

export type LockedBlock = {
  characterTraits?: LockedCharacterTraits;
  /** Stable production-scoped id. A variant is a distinct id, never an edited base. */
  id: string;
  productionId: string;
  kind: LockedBlockKind;
  /** Human-facing canonical key, for example ERIC or PLAYGROUND. */
  key: string;
  label: string;
  aliases: string[];
  /** Non-human entities keep their own anatomy in reference generation and prompts. */
  entityKind?: string;
  /** Named areas of one physical environment (SETTING). */
  zones?: string[];
  /** Fixed environmental installations inside one SETTING (control panel, beacon, bench). */
  fixtures?: string[];
  /** A story-critical PROP must resolve before Ref2VA rendering. */
  critical?: boolean;
  /** An optional variant may fall back to its canonical parent when derivation fails. */
  optional?: boolean;
  text: string;
  /** SHA-256 of `text`; the value validated in every composed prompt. */
  hash: string;
  version: number;
  status: LockedBlockStatus;
  /** Base block id for an intentional variant (alternate outfit, lighting, damaged prop). */
  variantOf?: string;
  /** A default STYLE/SETTING/CAMERA is used when a segment does not name one. */
  isDefault?: boolean;
  source: LockedBlockSource;
  stale?: LockedBlockStale;
  approvedAt?: string;
  approvedBy?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
};

export type AssetLineage = {
  canonicalBlockId: string;
  canonicalKey: string;
  /** The derivative block, when this image is a variant rather than the canonical root. */
  variantBlockId?: string;
  variantKey?: string;
  /** The canonical asset this image embodies; for a derived image, the parent's identity. */
  canonicalAssetId?: string;
  parentAssetIds: string[];
  parentHashes: Record<string, string>;
  /** t2i creates an identity; i2i/variant derives from a canonical parent. */
  derivation: "t2i" | "i2i" | "angle" | "zone" | "state" | "damage" | "outfit" | "variant";
  editApp?: string;
  prompt: string;
  promptVersion: string;
  sourceRunId?: string;
  qa?: { status: "accepted" | "rejected" | "unverified" | "stale"; reasons?: string[]; checkedAt?: string;
    observedAppearance?: string; reinspectedAt?: string;
    previous?: { status: "accepted" | "rejected" | "unverified" | "stale"; reasons?: string[]; checkedAt?: string } };
  scope?: { productionId: string; episodeId?: string; sceneIds?: string[] };
  derivedAt: string;
};

export type Asset = {
  id: string;
  productionId: string;
  kind: "image" | "video" | "audio" | "file";
  label: string;
  sourceRunId?: string;
  path: string;
  hash?: string;
  category: string;
  tags: string[];
  /** Durable visual provenance for canonical references and their derivatives. */
  lineage?: AssetLineage;
  /** Reference lifecycle. Superseded assets remain inspectable and keep their bytes. */
  referenceStatus?: "active" | "superseded" | "rejected-for-current-purpose";
  supersededBy?: string;
  supersededAt?: string;
  supersededReason?: string;
  /** The asset this one replaced when it was activated as a canonical reference. */
  replacesAssetId?: string;
  /** Durable QA evidence for an adopted or regenerated canonical reference. */
  referenceQa?: { status: "accepted" | "rejected"; reasons: string[]; checkedAt: string;
    observedAppearance?: string; source: "adoption" | "generation" };
  /** Explicit adoption/alias provenance, for example a library model reused as a canonical plate. */
  adoptedBy?: string;
  adoptedAt?: string;
  adoptedReason?: string;
  adoptionSource?: string;
  createdAt: string;
  createdBy: string;
};

export type AssetBuild = {
  id: string;
  productionId: string;
  app: string;
  category: string;
  label: string;
  prompt: string;
  status: "pending" | "completed" | "failed";
  runId?: string;
  assetIds: string[];
  createdAt: string;
  createdBy: string;
};

export type ContinuityReviewStatus = "prepared" | "completed" | "superseded" | "rejected";

export type ContinuityReview = {
  id: string;
  productionId: string;
  seasonId?: string;
  episodeId?: string;
  sceneIds: string[];
  bindingIds: string[];
  candidateIds: string[];
  observations: { observationId: string; sceneId: string; revision: number; sourceHash: string }[];
  canonicalRevision: number;
  reviewer: { model: string; kind: "qwen" | "deterministic" | "human"; configuration: Record<string, unknown> };
  evidenceReferences: string[];
  status: ContinuityReviewStatus;
  findings: unknown[];
  stateRecords: unknown[];
  correctionPlans: unknown[];
  limitations: string[];
  /** Optional provenance for an executed reviewer; artifacts and raw output stay outside the immutable finding set. */
  execution?: Record<string, unknown>;
  revision: number;
  previousReviewId?: string;
  createdAt: string;
  createdBy: string;
};

export type ProductionRunProfile = "build" | "production";
export type ProductionRunStatus = "prepared" | "running" | "awaiting_human" | "paused" | "completed" | "canceled" | "failed";
export type ProductionRunStage =
  | "plan" | "render" | "candidate_registered" | "observation" | "deterministic_validation"
  | "continuity_review" | "awaiting_human" | "canonicalization" | "next_scene" | "completed";
export type ProductionRunBudget = {
  maxRendersPerScene: number;
  maxTotalRenders: number;
  maxPromptEnhancements: number;
  maxObservationJobs: number;
  maxComparisonCalls: number;
  maxSeniorReviewBatches: number;
  wallClockMinutes: number;
  /** Active-production accounting used after an explicit budget amendment. */
  activeProductionMinutesUsed?: number;
  activeProductionStartedAt?: string;
  rendersUsed: number;
  promptEnhancementsUsed: number;
  observationJobsUsed: number;
  comparisonCallsUsed: number;
  seniorReviewBatchesUsed: number;
  startedAt?: string;
};
export type ProductionRunAcceptedObservation = {
  observationId: string;
  revision: number;
  sourceHash: string;
  /** Latest observation selected automatically, or an explicit human selection. */
  selection: "accepted-latest" | "human-selected";
  selectedAt: string;
  selectedBy: string;
};

export type ProductionRunProp = {
  id: string;
  label: string;
  persistence: "persistent" | "temporary";
  description: string;
  state: string;
  possession?: string;
  /** Trusted reference asset only; omit for intended-only/untrusted props. */
  assetId?: string;
  assetStatus: "trusted-reference" | "intended-only-untrusted";
};

export type ProductionRunVoiceRequirement = {
  speaker: string;
  description: string;
  offscreen: boolean;
};

export type ProductionRunScene = {
  sceneId: string;
  title: string;
  objective: string;
  intendedEvents: string[];
  dialogueRequirements: string[];
  characterIds: string[];
  locationIds: string[];
  propIds: string[];
  /** Explicit prop identities, persistence, condition and possession for this scene. */
  props?: ProductionRunProp[];
  /** Voice-only speakers must remain explicit even when not visible. */
  voiceRequirements?: ProductionRunVoiceRequirement[];
  targetDurationSeconds: number;
  intendedTransition: string;
  selectedApp: string;
  profile: ProductionRunProfile;
  referenceAssetIds: string[];
  renderConfig: Record<string, unknown>;
  /** Exact run-scoped context supplied to the Director enhancer for this scene. */
  renderContext?: Record<string, unknown>;
  /** Hash of the effective context payload persisted before prompt enhancement. */
  renderContextHash?: string;
  /** Observation revision explicitly accepted for this scene's provisional state. */
  acceptedObservation?: ProductionRunAcceptedObservation;
  /** Generation references and observer references may differ to fit the nine-image budget. */
  observerReferenceAssetIds?: string[];
  /** Visual evidence frame count resolved before reserving the observation job. */
  observationVisualFrames?: number;
  /** Opt in only selected scenes to a budgeted Senior Review pass. */
  seniorReview?: boolean;
  reuseCandidateId?: string;
  candidateId?: string;
  observationIds: string[];
  continuityReviewIds: string[];
  status: "planned" | "rendering" | "candidate_registered" | "observed" | "validated" | "awaiting_human" | "approved" | "rejected" | "stale" | "skipped";
  validation?: { ok: boolean; errors: string[]; at: string };
  jobIds: string[];
  attempts: number;
  errors: string[];
};
export type ProductionRunProvisionalFact = {
  id: string;
  sceneId: string;
  /** Observed summary only; intended events live in scenePlan.intendedEvents. */
  text: string;
  intent: string[];
  openingState: Record<string, unknown[]>;
  closingState: Record<string, unknown[]>;
  observedEvents: string[];
  dialogueAlignment: string[];
  uncertainties: string[];
  sourceObservationId: string;
  sourceObservationHash?: string;
  previousSourceObservationId?: string;
  evidenceReferences: string[];
  revision: number;
  status: "provisional" | "approved" | "invalidated";
};
export type ProductionRunDecision = {
  id: string;
  sceneId: string;
  decision: "approved" | "rejected" | "replace" | "reuse";
  note: string;
  actor: string;
  at: string;
};
export type ProductionRunJob = {
  sceneId: string;
  kind: "render" | "observation" | "comparison" | "senior_review";
  jobId: string;
  requestKey: string;
  status: "reserved" | "submitted" | "succeeded" | "failed" | "canceled";
  note?: string;
  /** A pre-admission or terminal failure message, preserved for audit. */
  error?: string;
  reservedAt: string;
};
export type ProductionRun = {
  id: string;
  productionId: string;
  seasonId?: string;
  episodeId?: string;
  title: string;
  brief: string;
  profile: ProductionRunProfile;
  status: ProductionRunStatus;
  stage: ProductionRunStage;
  /**
   * "manual" (default) stops at every human checkpoint. "draft" is an autonomous draft:
   * the studio accepts or regenerates each scene from evidence-backed QA, never canonizing it.
   */
  autonomy?: "manual" | "draft";
  /** Hierarchical studio plan, compiled prompts, QA ledger and final delivery. */
  studio?: import("./studio-types.ts").StudioState;
  scenePlan: ProductionRunScene[];
  selectedApplications: string[];
  referenceAssets: string[];
  renderConfig: Record<string, unknown>;
  budget: ProductionRunBudget;
  jobs: ProductionRunJob[];
  provisionalFacts: ProductionRunProvisionalFact[];
  decisions: ProductionRunDecision[];
  errors: string[];
  currentSceneIndex: number;
  /** Explicit non-canonical closure limitations, if the run is complete. */
  limitations?: string[];
  /** Human-readable closure audit; never canonical memory. */
  closure?: Record<string, unknown>;
  /** Append-only human budget amendment for this run. */
  budgetDecision?: BudgetAmendment;
  revision: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  canonicalRevision: number;
};

export type ProductionSnapshot = {
  schemaVersion: typeof PRODUCTION_SCHEMA_VERSION;
  production: ProductionMeta;
  seasons: Season[];
  episodes: Episode[];
  scenes: Scene[];
  candidates: Record<string, Candidate>;
  bindings: Record<string, SceneRenderBinding[]>;
  /** Append-only non-canonical binding corrections; never rewrites the historical binding. */
  bindingCorrections: BindingCorrection[];
  observations: Record<string, Observation>;
  continuityReviews: Record<string, ContinuityReview>;
  productionRuns: Record<string, ProductionRun>;
  sceneDecisions: Record<string, SceneDecision>;
  bible: Record<MemoryCategory, BibleFact[]>;
  proposals: Record<string, CanonProposal>;
  assets: Record<string, Asset>;
  assetBuilds: Record<string, AssetBuild>;
  /** Canonical Locked Block Protocol registry, keyed by stable block id. */
  lockedBlocks: Record<string, LockedBlock>;
  /** Increments only for human-approved canonical mutations and rollbacks. */
  revision: number;
  lastEventSeq: number;
  lastEventHash: string | null;
  updatedAt: string;
};

export type ProductionEventType =
  | "production.created"
  | "production.updated"
  | "season.created"
  | "episode.created"
  | "scene.created"
  | "scene.updated"
  | "scene.removed"
  | "candidate.registered"
  | "binding.corrected"
  | "continuity.reviewed"
  | "production.run.created"
  | "production.run.updated"
  | "production.run.decided"
  | "observation.recorded"
  | "asset.indexed"
  | "asset.updated"
  | "asset.removed"
  | "asset.build.created"
  | "asset.build.completed"
  | "locked_block.recorded"
  | "locked_block.approved"
  | "locked_block.staled"
  | "locked_block.archived"
  | "canon.proposed"
  | "canon.approved"
  | "canon.rolled_back";

export type ProductionEvent = {
  schemaVersion: typeof PRODUCTION_SCHEMA_VERSION;
  id: string;
  seq: number;
  productionId: string;
  type: ProductionEventType;
  at: string;
  actor: Actor;
  commandKey?: string;
  payload: Record<string, unknown>;
  previousHash: string | null;
  hash: string;
};

export type ProductionSummary = {
  id: string;
  title: string;
  logline: string;
  description?: string;
  style?: string;
  status: ProductionMeta["status"];
  cover?: { kind: "asset" | "candidate"; id: string; outputIndex?: number; type?: "image" | "video" };
  seasons: number;
  episodes: number;
  scenes: number;
  candidates: number;
  assets: number;
  canonicalScenes: number;
  revision: number;
  updatedAt: string;
};

export type HumanApproval = {
  method: "interactive-cli";
  human: true;
  tty: true;
  approvedBy: string;
  approvedAt: string;
  /** Exact canonical fingerprint shown to the human. */
  fingerprint: string;
  /** The human typed this challenge; it is derived from the fingerprint. */
  challenge: string;
  /** Canonical revision the human saw before approving. */
  expectedRevision: number;
};

/** Stable JSON: key order never changes a hash. */
export function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().filter((k) => obj[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function hashValue(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function proposalFingerprint(proposal: Pick<CanonProposal, "productionId" | "expectedRevision" | "sceneDecision" | "changes">): string {
  return hashValue({
    productionId: proposal.productionId,
    expectedRevision: proposal.expectedRevision,
    sceneDecision: proposal.sceneDecision ?? null,
    changes: proposal.changes,
  });
}

export function rollbackFingerprint(productionId: string, targetRevision: number, expectedRevision: number): string {
  return hashValue({ productionId, targetRevision, expectedRevision, operation: "canon.rollback" });
}

export function approvalChallenge(fingerprint: string): string {
  return `APPROVE ${fingerprint.slice(0, 12)}`;
}

export type ApprovalCheck = {
  fingerprint: string;
  expectedRevision: number;
  action: "proposal" | "rollback";
};

/** Default gate: only the interactive CLI can produce this proof. */
export function verifyHumanApproval(approval: HumanApproval | undefined, check: ApprovalCheck): boolean {
  if (!approval || approval.method !== "interactive-cli" || approval.human !== true || approval.tty !== true) return false;
  if (!approval.approvedBy || !approval.approvedAt) return false;
  if (approval.fingerprint !== check.fingerprint) return false;
  if (approval.expectedRevision !== check.expectedRevision) return false;
  return approval.challenge === approvalChallenge(check.fingerprint);
}
