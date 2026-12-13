// Studio writer validation: outline, repair, revision, design QA, patch and adjudication with
// the official Qwen4 profile. One resident model; each mode keeps its exact system prompt.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { Runner } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile } from "../server/qwen4-quality.ts";
import { writeWorkspacePrompt } from "../server/workspace-writer.ts";
import { buildOutlinePrompt, parseOutline, type OutlineContext } from "../server/studio-writer.ts";
import { planActs } from "../server/studio-plan.ts";
import { validateScreenplay } from "../server/studio-plan.ts";
import type { StudioScenePlan } from "../server/studio-types.ts";
import { designPatchPrompt, designQaPrompt, deterministicDesignFindings, parseDesignPatches, parseDesignQa, type DesignFinding } from "../server/studio-design-qa.ts";
import { designRepairPrompt } from "../server/studio-design-qa.ts";
import { parseProductionDesign, type StudioDesign } from "../server/studio-design.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "studio-writer")!;
const fixture = JSON.parse(readFileSync(join(root, "test", "fixtures", "it006-design-qa.json"), "utf8")) as { brief: string; designQa: { finalDesign: StudioDesign } };
const design = fixture.designQa.finalDesign;
const brief = fixture.brief;
const scaffold = planActs(60);
const cast = [
  { key: "VELA_6", name: "VELA-6", description: "a palm-sized non-humanoid maintenance robot, brushed copper shell, one circular cyan optical eye, three small rubber wheels", recurring: true, source: "design" as const },
  { key: "MOSS", name: "MOSS", description: "a real small bright green tree frog with golden eyes and cream throat", recurring: true, source: "design" as const },
];
const context: OutlineContext = {
  brief, title: "The Last Drop", cast, scaffold,
  chunk: scaffold.writerChunks[0] ?? { act: 1, from: 1, to: scaffold.sceneCount },
  actTitle: scaffold.acts[0]?.title ?? "Act I", actPurpose: scaffold.acts[0]?.purpose ?? "Establish the problem",
  language: "English", tone: "warm, tense, tactile", audience: "general", style: design.style,
  previous: "", secondsPerScene: scaffold.secondsPerScene, shotContract: true, design,
  dialogueFree: /no spoken dialogue|no dialogue|silent/i.test(brief),
  locations: design.settings.map((setting) => setting.label),
};

type Row = Record<string, unknown>;
const rows: Row[] = [];
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "docs", "validation", "qwen4-quality", `studio-${stamp}`);
mkdirSync(directory, { recursive: true });
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

let release: (() => Promise<void>) | null = null;
let removedFixture: string | undefined;
try {
  const runner = new Runner();
  await runner.ping();
  release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  const halogen = new HalogenRuntime();
  await halogen.ensure();
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  const complete = async (label: string, mode: string, prompt: string, task: "studio" | "studio-review" | "studio-repair") => {
    const quality = qwen4Profile(task);
    const started = performance.now();
    let raw: any = null;
    try {
      const text = await writeWorkspacePrompt(writer, app, { mode, prompt, media: {}, quality,
        onResponse: (meta) => { raw = meta.rawResponse; } });
      rows.push({ label, mode, accepted: true, totalMs: performance.now() - started, text, systemPrompt: undefined,
        reasoningTokens: raw?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        answerTokens: raw?.usage?.completion_tokens !== undefined && raw?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
          ? raw.usage.completion_tokens - raw.usage.completion_tokens_details.reasoning_tokens : null,
        promptTokens: raw?.usage?.prompt_tokens ?? null, finishReason: raw?.choices?.[0]?.finish_reason ?? null });
      return text;
    } catch (error) {
      rows.push({ label, mode, accepted: false, totalMs: performance.now() - started, error: (error as Error).message });
      return null;
    }
  };

  // 1. Screenplay outline.
  const outlineText = await complete("outline", "outline", buildOutlinePrompt(context), "studio");
  let scenes: StudioScenePlan[] = [];
  if (outlineText) {
    const parsed = parseOutline(outlineText, { castKeys: cast.map((row) => row.key), fallbackSeconds: scaffold.secondsPerScene });
    scenes = parsed.scenes.map((scene, index) => ({
      id: `last-drop-e01-sc${String(index + 1).padStart(3, "0")}`, number: index + 1, act: 1, title: scene.title,
      location: scene.location, ...(scene.environmentKey ? { environmentKey: scene.environmentKey } : {}),
      ...(scene.environmentZone ? { environmentZone: scene.environmentZone } : {}), characters: scene.characters,
      ...(scene.propIds?.length ? { propIds: scene.propIds } : {}), synopsis: scene.synopsis, action: scene.action,
      dialogue: scene.dialogue, shots: scene.shots, targetSeconds: scene.seconds, transition: index === parsed.scenes.length - 1 ? "end" as const : "cut" as const,
      soundscape: scene.soundscape, music: scene.music, status: "written" as const,
    }));
    const validation = validateScreenplay(scenes, { requestedSeconds: 60, castKeys: cast.map((row) => row.key), language: "English" });
    rows[rows.length - 1].parsed = { scenes: scenes.length, shots: scenes.reduce((sum, scene) => sum + scene.shots.length, 0),
      dialogue: scenes.reduce((sum, scene) => sum + scene.dialogue.length, 0), validation };
    writeFileSync(join(directory, "outline.json"), outlineText, "utf8");
    writeFileSync(join(directory, "screenplay.json"), JSON.stringify(scenes, null, 2), "utf8");
  }

  // 2. Repair one blocking defect in the written screenplay.
  if (scenes.length) {
    const broken = JSON.parse(JSON.stringify(scenes)) as StudioScenePlan[];
    broken[0].action = "";
    const issues = [{ scene: 1, code: "no-action", message: "Scene 1 has no action.", blocking: true }];
    const payload = { scenes: broken.map((scene) => ({ id: scene.id, number: scene.number, title: scene.title, location: scene.location,
      characters: scene.characters, synopsis: scene.synopsis, action: scene.action, seconds: scene.targetSeconds,
      soundscape: scene.soundscape, music: scene.music, beats: scene.shots })) };
    const repairPrompt = `LANGUAGE: English\nCAST KEYS: ${cast.map((row) => row.key).join(", ")}\nISSUES:\n${issues.map((issue) => `- scene ${issue.scene}: ${issue.message}`).join("\n")}\n\nSCREENPLAY JSON:\n${JSON.stringify(payload)}`;
    const repairText = await complete("repair", "repair", repairPrompt, "studio-repair");
    if (repairText) {
      try {
        const parsed = parseOutline(repairText, { castKeys: cast.map((row) => row.key), fallbackSeconds: scaffold.secondsPerScene });
        rows[rows.length - 1].parsed = { scenes: parsed.scenes.length, firstAction: parsed.scenes[0]?.action?.slice(0, 160), repaired: Boolean(parsed.scenes[0]?.action?.trim()) };
      } catch (error) {
        rows[rows.length - 1].parsed = { parseError: (error as Error).message };
      }
      writeFileSync(join(directory, "repair.json"), repairText, "utf8");
    }

    // 3. Revise one scene.
    const scene = scenes[Math.min(1, scenes.length - 1)];
    const revisePrompt = `LANGUAGE: English\nCAST KEYS: ${cast.map((row) => row.key).join(", ")}\nNOTES: Make the exchange warmer and add one small physical beat; keep the cast and the exact beat schema.\nKeep the exact beat schema. Update seconds and all beat and dialogue time ranges together. A beat must be 3–6 seconds, one line per beat at its start; a speaking beat shows at most two characters. Only the resolved cast keys may speak on screen. A machine, puppet or object that is in the cast is a character: give it its own beat framed on its face or screen and set its key as the speaker, never a person. Use speaker:null with a voice label only for a genuinely unseen voice that is not in the cast. Do not put dialogue in action descriptions.\n\nSCENE JSON:\n${JSON.stringify({ title: scene.title, location: scene.location, characters: scene.characters, synopsis: scene.synopsis, action: scene.action, seconds: scene.targetSeconds, soundscape: scene.soundscape, music: scene.music, beats: scene.shots })}`;
    const reviseText = await complete("revise", "revise", revisePrompt, "studio-repair");
    if (reviseText) {
      try {
        const body = JSON.parse(reviseText);
        const parsed = parseOutline(Array.isArray(body) ? reviseText : JSON.stringify({ scenes: [body] }), { castKeys: cast.map((row) => row.key), fallbackSeconds: scaffold.secondsPerScene });
        rows[rows.length - 1].parsed = { scenes: parsed.scenes.length, shots: parsed.scenes[0]?.shots.length ?? 0 };
      } catch (error) {
        rows[rows.length - 1].parsed = { parseError: (error as Error).message };
      }
      writeFileSync(join(directory, "revise.json"), reviseText, "utf8");
    }
  }

  // 4. Design QA against a design with one deliberate omission.
  const brokenDesign = JSON.parse(JSON.stringify(design)) as StudioDesign;
  const greenhouse = brokenDesign.settings.find((setting) => setting.key === "GREENHOUSE");
  const removed = greenhouse?.fixtures?.find((fixture) => /brass|dispens|nozzle/i.test(fixture));
  removedFixture = removed;
  if (greenhouse?.fixtures) greenhouse.fixtures = greenhouse.fixtures.filter((fixture) => fixture !== removed);
  // A true omission must leave no trace in the description either, otherwise the auditor is
  // right to call it a representation asymmetry instead of a missing requirement.
  if (greenhouse) greenhouse.description = String(greenhouse.description ?? "").replace(/[^.]*brass[^.]*\.?/gi, "").trim();
  const deterministic = deterministicDesignFindings(brief, brokenDesign);
  const qaText = await complete("design_qa", "design_qa", designQaPrompt(brief, brokenDesign, deterministic), "studio-review");
  let findings: DesignFinding[] = deterministic;
  if (qaText) {
    const parsed = parseDesignQa(qaText);
    findings = parsed.findings.length ? parsed.findings : deterministic;
    rows[rows.length - 1].parsed = { verdict: parsed.verdict, findings: parsed.findings.length,
      missingFixtureFinding: parsed.findings.some((row) => /brass|dispens|nozzle|fixture/i.test(`${row.requirement} ${row.finding} ${row.field ?? ""}`)) };
    writeFileSync(join(directory, "design-qa.json"), qaText, "utf8");
  }

  // 5. One design patch and one adjudication from the confirmed findings.
  const blocking = findings.filter((row) => row.severity === "blocking").slice(0, 3);
  const use = blocking.length ? blocking : findings.slice(0, 2);
  if (use.length) {
    const patchText = await complete("design_patch", "design_patch", designPatchPrompt(brief, brokenDesign, use), "studio-review");
    if (patchText) {
      const patches = parseDesignPatches(patchText);
      rows[rows.length - 1].parsed = { patches: patches.length, paths: patches.map((patch) => patch.path) };
      writeFileSync(join(directory, "design-patch.json"), patchText, "utf8");
    }
    const finding = use[0];
    const adjudicatePrompt = `COMMISSION:\n${brief}\n\nEVIDENCE:\n${finding.evidence}\n\nREQUIREMENT:\n${finding.requirement}\n\nDESIGN FIELD: ${finding.field ?? "(none)"}\nACTUAL VALUE:\n${JSON.stringify(brokenDesign)}\n\nFINDING:\n${finding.finding}\n\nReturn ONLY the JSON status now.`;
    const adjudicateText = await complete("design_adjudicate", "design_adjudicate", adjudicatePrompt, "studio-review");
    if (adjudicateText) {
      const match = /\{[\s\S]*\}/.exec(adjudicateText);
      let status: string | null = null;
      try { status = match ? JSON.parse(match[0]).status ?? null : null; } catch { status = null; }
      rows[rows.length - 1].parsed = { status };
      writeFileSync(join(directory, "design-adjudicate.json"), adjudicateText, "utf8");
    }
  }

  // 6. Design repair (full JSON) only when the patch path is not used.
  if (use.length) {
    const repairDesignText = await complete("design_repair", "design", designRepairPrompt(brief, brokenDesign, use), "studio-repair");
    if (repairDesignText) {
      try {
        const repaired = parseProductionDesign(repairDesignText, brief, "The Last Drop");
        rows[rows.length - 1].parsed = { entities: repaired.entities.length, settings: repaired.settings.length, props: repaired.props.length };
      } catch (error) {
        rows[rows.length - 1].parsed = { parseError: (error as Error).message };
      }
      writeFileSync(join(directory, "design-repair.json"), repairDesignText, "utf8");
    }
  }
  await halogen.stopOwned().catch(() => undefined);
} finally {
  if (release) await release().catch(() => undefined);
}

const report = { schema: 1, createdAt: new Date().toISOString(), removedFixture, rows,
  briefSha256: sha(brief), designSha256: sha(JSON.stringify(design)) };
writeFileSync(join(directory, "results.json"), JSON.stringify(report, null, 2));
for (const row of rows)
  console.log(`${row.accepted ? "ACCEPT" : "REJECT"} ${row.label}: ${Math.round(Number(row.totalMs))} ms, reasoning ${row.reasoningTokens ?? "?"}, answer ${row.answerTokens ?? "?"}${row.accepted ? "" : `, ${row.error}`}`);
console.log(`Wrote ${directory}`);
