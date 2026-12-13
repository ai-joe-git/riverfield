// Independent reviewer validation: visual observation, intent comparison and senior continuity
// with the official Qwen4 profile. The comparison user message does not name the expected
// defect; the reviewer must discover it from the independent observation of the candidate.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner, type FileValue } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { localText, resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import { COMPARISON_SYSTEM_PROMPT, VISUAL_OBSERVER_SYSTEM_PROMPT, comparisonPrompt, visualObserverPrompt } from "../server/observer-prompts.ts";
import { SENIOR_CONTINUITY_SYSTEM } from "../server/continuity-scope.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const akari = readFileSync(join(root, "out/media/suite404-official/Akari_Character_Sheet.png"));
const daichi = readFileSync(join(root, "out/media/suite404-official/Daichi_Character_Sheet.png"));
const file = (bytes: Buffer, name: string): FileValue => ({ bytes: new Uint8Array(bytes), name, type: "image/png" });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const directory = join(root, "docs", "validation", "qwen4-quality", "reviewers");
mkdirSync(directory, { recursive: true });

const technical = { sourcePath: "candidate.png", sourceHash: sha(new Uint8Array(daichi)), sourceVerified: true,
  width: 1024, height: 1024, fps: 24, frameCount: 1, duration: 0, audioStreams: [], sceneStartFrame: 0, sceneEndFrame: 0,
  sceneStartSeconds: 0, sceneEndSeconds: 0 };
const frames = [{ id: "frame-0001", kind: "sample_frame" as const, file: "candidate.png", frame: 0, timestampSeconds: 0 }];
const intended = "Anime-style character reference sheet of Akari, a young woman with long dark purple hair and amber eyes, wearing a maroon satin lace-trim slip dress with a matching robe, on a plain neutral background. Three full-body views and head studies. One character only.";
const continuityInput = `Transition batch B01. Production scope: the-last-drop.
Scenes and compact states:
[{"scene":"S01","title":"The greenhouse","candidate":"candidate-A","opening":{"wardrobe":[{"description":"VELA-6 is a brushed-copper triangular robot with a cyan eye and three black rubber wheels","confidence":"confirmed","temporalScope":"persistent"}]},"closing":{},"persistent":{},"events":[]},
 {"scene":"S02","title":"The last drop","candidate":"candidate-B","opening":{"wardrobe":[{"description":"VELA-6 is a white porcelain humanoid with two legs and a red scarf","confidence":"confirmed","temporalScope":"persistent"}]},"closing":{},"persistent":{},"events":[]}]
Baseline findings in this batch:
[{"id":"baseline-001","summary":"VELA-6 changes from a copper triangular robot to a white porcelain humanoid between S01 and S02 without an on-screen transformation.","classification":"confirmed_contradiction","scenes":["S01","S02"],"evidence":["B01-S01-01","B01-S02-01"]}]
Reference/asset warnings:
[]
Evidence aliases (actual supplied images):
[{"alias":"B01-S01-01","scene":"S01","label":"opening frame of S01","frame":0,"seconds":0,"sha256":"${sha(new Uint8Array(akari)).slice(0, 16)}"},
 {"alias":"B01-S02-01","scene":"S02","label":"opening frame of S02","frame":0,"seconds":0,"sha256":"${sha(new Uint8Array(daichi)).slice(0, 16)}"}]
Schema:
{"schemaVersion":1,"textBasedOnly":false,"findings":[{"id":"finding-001","category":"continuity|wardrobe|prop|dialogue|event|location|state_correction|reference_integrity|coverage|other","classification":"compatible|confirmed_contradiction|probable_contradiction|accepted_deviation_candidate|plausible_offscreen_transition|insufficient_evidence","scenes":["S01"],"summary":"...","rationale":"...","evidenceAliases":["B01-S01-01"],"confidence":"confirmed|probable|uncertain|not_observable"}],"baselineDispositions":[{"baselineFindingId":"baseline-001","disposition":"confirms|challenges|insufficient_evidence|not_reviewed","reason":"..."}],"correctionPlans":[{"id":"plan-001","action":"keep_existing_candidate|accept_creative_deviation|request_targeted_evidence|request_human_audio_review|request_human_visual_review|correct_asset_association|refine_next_scene_opening|prepare_director_correction|recommend_regeneration","scenes":["S01"],"summary":"...","rationale":"...","evidenceAliases":["B01-S01-01"],"estimatedScope":"targeted","requiresHumanApproval":true}],"uncertainties":[],"limitations":[],"recommendedDisposition":"keep_existing_candidate"}`;

function parseJson(text: string): Record<string, any> | null {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

const rows: Record<string, unknown>[] = [];
const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

let release: (() => Promise<void>) | null = null;
try {
  await runner.ping();
  release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  await halogen.ensure();
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  const run = async (label: string, system: string, prompt: string, images: FileValue[], task: "visual" | "comparison" | "continuity") => {
    const quality = qwen4Profile(task);
    const started = performance.now();
    const result = await localText(writer, { system, prompt, images, quality, imagesFirst: images.length > 0 });
    const parsed = parseJson(result.text);
    rows.push({ label, task, totalMs: performance.now() - started, text: result.text, parsed,
      reasoningTokens: result.receipt.reasoningTokens ?? null, answerTokens: result.receipt.answerTokens ?? null,
      promptTokens: result.receipt.promptTokens ?? null, finishReason: result.receipt.finishReason ?? null,
      imageSha256: images.map((image) => sha(image.bytes)) });
    writeFileSync(join(directory, `${label}.json`), result.text, "utf8");
    return parsed;
  };

  const observation = await run("visual-observation", VISUAL_OBSERVER_SYSTEM_PROMPT,
    visualObserverPrompt({ technical, shots: [], frames, referenceLabels: [] }), [file(daichi, "candidate.png")], "visual");

  const comparison = await run("comparison", COMPARISON_SYSTEM_PROMPT,
    comparisonPrompt({ intended, canonicalOpening: "", observationJson: observation ?? { limitations: ["the observation pass returned no JSON"] }, coverage: "one supplied character sheet; one character visible" }),
    [file(daichi, "candidate.png")], "comparison");

  const continuity = await run("continuity", SENIOR_CONTINUITY_SYSTEM, continuityInput, [], "continuity");

  const text = (value: unknown) => JSON.stringify(value ?? "").toLowerCase();
  const findings = Array.isArray(comparison?.findings) ? comparison.findings : [];
  const comparisonCheck = {
    json: !!comparison,
    findings: findings.length,
    identityOrWardrobe: findings.some((row: any) => /hair|wardrobe|dress|shirt|identity|male|female|trousers/i.test(text(row))),
    classifications: [...new Set(findings.map((row: any) => row.classification))],
  };
  const continuityFindings = Array.isArray(continuity?.findings) ? continuity.findings : [];
  const continuityCheck = {
    json: !!continuity,
    schemaVersion: continuity?.schemaVersion ?? null,
    findings: continuityFindings.length,
    contradictions: continuityFindings.filter((row: any) => /contradiction/.test(String(row.classification))).length,
    dispositions: Array.isArray(continuity?.baselineDispositions) ? continuity.baselineDispositions.length : 0,
    correctionPlans: Array.isArray(continuity?.correctionPlans) ? continuity.correctionPlans.length : 0,
  };
  const report = { schema: 1, createdAt: new Date().toISOString(),
    intendedSha256: sha(intended), candidateSha256: sha(new Uint8Array(daichi)), referenceSha256: sha(new Uint8Array(akari)),
    comparisonCheck, continuityCheck, results: rows };
  writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
  console.log(`observation JSON: ${!!observation}`);
  console.log(`comparison: ${JSON.stringify(comparisonCheck)}`);
  console.log(`continuity: ${JSON.stringify(continuityCheck)}`);
  console.log(`Wrote ${directory}`);
  await halogen.stopOwned().catch(() => undefined);
} finally {
  if (release) await release().catch(() => undefined);
}
