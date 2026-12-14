// Deterministic, inference-free render readiness for a native Studio run.
//
// This module deliberately calls the same `buildProductionRenderRequest` helper the live HTTP
// adapter uses, then the same `verifyReferenceExecution` preflight `startDwdBatch` calls. It never
// creates a History parent, never reserves a render attempt and never touches the GPU.
import type { App } from "./registry.ts";
import type { ProductionRun, ProductionSnapshot } from "./production-types.ts";
import { buildProductionRenderRequest } from "./production-run-live.ts";
import { verifyReferenceExecution } from "./studio-references.ts";
import { analyzeNativePrompt, referencePlaceForms, referencePlaceHead, type NativeManifestReference } from "./native-prompt-contract.ts";

export type ReadinessIssue = { code: string; message: string; picture?: number; subject?: number; window?: number };
export type ReadinessClip = {
  sceneId: string;
  index: number;
  title: string;
  status: string;
  accepted: boolean;
  ok: boolean;
  prompt?: { ok: boolean; rawPromptHash?: string; effectivePromptHash?: string; normalized: boolean; issues: ReadinessIssue[] };
  references?: { ok: boolean; count: number; issues: ReadinessIssue[]; manifest: NativeManifestReference[] };
  execution?: { ok: boolean; app?: string; mode?: string; windows: number; targetFrames?: number; issues: ReadinessIssue[] };
  reservation?: { ok: boolean; pending: number; issues: ReadinessIssue[] };
  candidate?: { ok: boolean; issues: ReadinessIssue[] };
  issues: ReadinessIssue[];
};
export type ReadinessReport = {
  ok: boolean;
  generatedAt: string;
  productionId: string;
  runId: string;
  clips: ReadinessClip[];
  summary: { clips: number; ready: number; failed: number; accepted: number; pendingReservations: number };
  issues: ReadinessIssue[];
};

const clean = (value: unknown) => String(value ?? "").trim();
const asManifest = (value: unknown): NativeManifestReference[] => Array.isArray(value)
  ? value.map((row) => row as NativeManifestReference).filter((row) => Number.isInteger(Number(row.picture)))
  : [];

export function auditNativeProductionReadiness(input: {
  snapshot: ProductionSnapshot;
  run: ProductionRun;
  apps?: ReadonlyMap<string, App>;
}): ReadinessReport {
  const { snapshot, run } = input;
  const studio = run.studio;
  const report: ReadinessClip[] = [];
  for (const [index, scene] of run.scenePlan.entries()) {
    const issues: ReadinessIssue[] = [];
    const accepted = scene.status === "approved" || scene.status === "skipped";
    const pending = run.jobs.filter((job) => job.sceneId === scene.sceneId && job.kind === "render"
      && (job.status === "reserved" || job.status === "submitted"));
    if (pending.length)
      issues.push({ code: "RENDER_RESERVATION_PENDING", message: `Scene ${scene.title} still has ${pending.length} pending render reservation(s); audit did not create or reuse one.` });
    const studioScene = studio?.scenes.find((row) => row.id === scene.sceneId);
    if (!studioScene && !accepted)
      issues.push({ code: "STUDIO_SCENE_MISSING", message: `No compiled Studio scene exists for ${scene.sceneId}.` });
    if (studioScene?.promptState === "failed")
      issues.push({ code: "NATIVE_PROMPT_FAILED", message: `The compiled Studio scene is marked failed: ${(studioScene.errors ?? []).join(" | ")}` });

    let prepared: ReturnType<typeof buildProductionRenderRequest> | undefined;
    try {
      const compiledPrompt = studioScene?.prompts?.[0] ?? "";
      prepared = buildProductionRenderRequest(snapshot, scene, run.productionId, input.apps, compiledPrompt);
    } catch (error) {
      issues.push({ code: "RENDER_PREPARATION_FAILED", message: (error as Error).message });
    }

    const manifest = asManifest(prepared?.values.reference_manifest ?? scene.renderConfig.reference_manifest);
    const contract = (prepared?.values.native_prompt_contract ?? scene.renderConfig.native_prompt_contract) as
      | { promptHash?: string; manifest?: NativeManifestReference[]; validation?: { ok?: boolean } }
      | undefined;
    const referenceIssues: ReadinessIssue[] = [];
    for (const row of manifest) {
      const asset = snapshot.assets[row.assetId];
      if (!asset) referenceIssues.push({ code: "CANONICAL_ASSET_MISSING", message: `Picture ${row.picture} points at missing asset ${row.assetId}.`, picture: row.picture });
      else if (!asset.path) referenceIssues.push({ code: "CANONICAL_FILE_MISSING", message: `Picture ${row.picture} asset ${row.assetId} has no path.`, picture: row.picture });
      if (contract?.manifest) {
        const expected = contract.manifest.find((item) => item.picture === row.picture);
        if (!expected || expected.assetId !== row.assetId || (expected.hash && asset?.hash && expected.hash !== asset.hash))
          referenceIssues.push({ code: "REFERENCE_MANIFEST_CHANGED", message: `Picture ${row.picture} no longer matches the compiled manifest.`, picture: row.picture });
      }
      const head = referencePlaceHead(row);
      const observed = asset?.lineage?.qa?.observedAppearance;
      if (head && observed) {
        const text = String(observed).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();
        const forms = referencePlaceForms(head);
        const matchesHead = forms.some((form) => new RegExp(`(?:^| )${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: |$)`).test(text));
        if (!matchesHead)
          referenceIssues.push({ code: "CANONICAL_REFERENCE_IDENTITY_MISMATCH",
            message: `Picture ${row.picture} is declared as "${row.label ?? row.assetId}", but its accepted reference QA observed no "${head}" in the image; inspect or regenerate this canonical reference before rendering.`,
            picture: row.picture });
      }
    }
    if (manifest.length > 9)
      referenceIssues.push({ code: "REFERENCE_CAPACITY", message: `${manifest.length} references exceed the nine native Picture slots.` });

    let windows: Array<{ prompt?: string; images?: Array<number | string>; first_frame?: number | null; last_frame?: number | null }> = [];
    try {
      const raw = prepared?.values.segment_windows;
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (parsed && Array.isArray((parsed as { windows?: unknown }).windows)) windows = (parsed as { windows: typeof windows }).windows;
    } catch {
      referenceIssues.push({ code: "SEGMENT_WINDOWS_INVALID", message: "segment_windows is not valid JSON." });
    }

    const promptIssues: ReadinessIssue[] = [];
    let prompt: ReadinessClip["prompt"];
    if (prepared && windows.length) {
      const rawPrompt = clean(windows[0].prompt ?? prepared.values.global_prompt ?? "");
      const analysis = analyzeNativePrompt(rawPrompt, manifest, {
        allowStandalonePictures: false,
        window: windows[0],
        fileSlots: Object.keys(prepared.files),
        ...(contract?.manifest ? { expectedManifest: contract.manifest } : {}),
      });
      promptIssues.push(...analysis.issues.map((issue) => ({ code: issue.code, message: issue.message,
        ...(issue.picture ? { picture: issue.picture } : {}), ...(issue.subject ? { subject: issue.subject } : {}) })));
      prompt = { ok: analysis.ok, rawPromptHash: analysis.rawPromptHash,
        effectivePromptHash: analysis.effectivePromptHash, normalized: analysis.normalization.changed, issues: promptIssues };
      if (contract?.promptHash && contract.promptHash !== analysis.effectivePromptHash)
        promptIssues.push({ code: "PROMPT_HASH_CHANGED", message: "The effective prompt no longer matches the compiled prompt hash." });
      if (studioScene?.rawPromptHash && studioScene.rawPromptHash !== analysis.rawPromptHash)
        promptIssues.push({ code: "RAW_PROMPT_CHANGED", message: "The submitted raw prompt does not match the persisted raw prompt hash." });
      if (studioScene?.effectivePromptHash && studioScene.effectivePromptHash !== analysis.effectivePromptHash)
        promptIssues.push({ code: "EFFECTIVE_PROMPT_CHANGED", message: "The submitted effective prompt does not match the persisted effective prompt hash." });
    } else if (!accepted) {
      promptIssues.push({ code: "PROMPT_MISSING", message: "No effective prompt is available for this clip." });
    }

    const executionIssues: ReadinessIssue[] = [];
    if (prepared) {
      const pure = prepared.values.pure_t2v === true || prepared.values.pure_t2v === "true";
      if (pure) executionIssues.push({ code: "CONDITIONING_MODE", message: "A native Studio render must use Ref2VA, not pure T2V." });
      if (prepared.values.flex_mode !== "ref2va" && !pure)
        executionIssues.push({ code: "CONDITIONING_MODE", message: `The execution input is ${String(prepared.values.flex_mode ?? "unset")}, not ref2va.` });
      if (!input.apps?.has(prepared.app)) executionIssues.push({ code: "APP_MISSING", message: `The selected app ${prepared.app} is not installed.` });
      if (!windows.length) executionIssues.push({ code: "SEGMENT_WINDOWS_MISSING", message: "The execution input has no segment windows." });
      for (const [windowIndex, window] of windows.entries()) {
        const preflight = contract
          ? verifyReferenceExecution(manifest, window, Object.keys(prepared.files), { nativeContract: contract })
          : verifyReferenceExecution(manifest, window, Object.keys(prepared.files));
        for (const message of preflight)
          executionIssues.push({ code: "REFERENCE_PREFLIGHT", message: `window ${windowIndex + 1}: ${message}`, window: windowIndex + 1 });
      }
      const targetFrames = Number(prepared.values.target_frames ?? scene.renderConfig.target_frames);
      if (!Number.isInteger(targetFrames) || targetFrames <= 0)
        executionIssues.push({ code: "TARGET_FRAMES_INVALID", message: "target_frames is missing or not a positive integer." });
    }

    const candidateIssues: ReadinessIssue[] = [];
    if (scene.candidateId && !snapshot.candidates?.[scene.candidateId])
      candidateIssues.push({ code: "CANDIDATE_MISSING", message: `Candidate ${scene.candidateId} is missing.` });

    const all = [...issues, ...referenceIssues, ...promptIssues, ...executionIssues, ...candidateIssues];
    const clip: ReadinessClip = {
      sceneId: scene.sceneId, index, title: scene.title, status: scene.status, accepted,
      ok: accepted || all.length === 0,
      ...(prompt ? { prompt } : {}),
      references: { ok: referenceIssues.length === 0, count: manifest.length, issues: referenceIssues, manifest },
      execution: { ok: executionIssues.length === 0, app: prepared?.app,
        mode: String(prepared?.values.flex_mode ?? prepared?.values.conditioning ?? ""),
        windows: windows.length, targetFrames: Number(prepared?.values.target_frames ?? scene.renderConfig.target_frames) || undefined,
        issues: executionIssues },
      reservation: { ok: pending.length === 0, pending: pending.length,
        issues: pending.length ? [{ code: "RENDER_RESERVATION_PENDING", message: `${pending.length} pending render reservation(s).` }] : [] },
      candidate: { ok: candidateIssues.length === 0, issues: candidateIssues },
      issues: all,
    };
    report.push(clip);
  }
  const failed = report.filter((clip) => !clip.ok).length;
  return {
    ok: failed === 0,
    generatedAt: new Date().toISOString(),
    productionId: run.productionId, runId: run.id,
    clips: report,
    summary: { clips: report.length, ready: report.length - failed, failed,
      accepted: report.filter((clip) => clip.accepted).length,
      pendingReservations: report.reduce((sum, clip) => sum + (clip.reservation?.pending ?? 0), 0) },
    issues: report.flatMap((clip) => clip.issues.map((issue) => ({ ...issue, message: `${clip.sceneId}: ${issue.message}` }))),
  };
}
