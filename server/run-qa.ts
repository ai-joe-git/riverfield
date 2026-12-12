// Post-generation quality assurance.
//
// A succeeded render is not evidence of quality. This module turns the run's recorded intent
// (the exact locked identities and the composed segment prompts) plus an evidence-backed
// ObservationReport into explicit checks. It never invents a result: a pass needs a visual pass,
// an ASR transcript, a comparison pass and dialogue alignment. Missing evidence is reported as a
// missing check, and the caller must not describe the run as verified.
import type { ObservationReport } from "./production-types.ts";
import { propFamily } from "./observed-state.ts";

export type RunQaExpectations = {
  characters: string[];
  speakers: string[];
  props: string[];
  style?: { medium: string[]; text?: string };
  dialogue: Array<{ index: number; lines: string[]; startSeconds: number; endSeconds: number }>;
  segments: Array<{ index: number; startSeconds: number; endSeconds: number; characters: string[]; props: string[] }>;
  missing: string[];
  dialogueFree?: boolean;
};

const asArray = (value: unknown) => Array.isArray(value) ? value : [];

const NAME_STOPWORDS = new Set(["character", "sheet", "the", "and", "with", "from", "portrayed", "actor", "woman", "man", "person", "young", "older"]);
const GENERIC_PROPER = new Set(["A", "An", "The", "He", "She", "They", "His", "Her", "Their", "It", "This", "That", "There"]);

/** A block key such as KURODA_MANAGER_CHARACTER_SHEET is owned by its first token. */
export const identityName = (key: string) => String(key ?? "").split("_")[0].replace(/[-]+/g, " ").trim().toLowerCase();

/** All usable aliases for a character key/name: full name plus distinctive tokens. */
function aliasesFor(value: string): string[] {
  const words = String(value ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2 && !NAME_STOPWORDS.has(word));
  if (!words.length) return [];
  return [...new Set([words.join(" "), ...words])];
}

/** Names the observer actually wrote, not generic roles such as "a man". */
function explicitNames(text: string): string[] {
  const matches = String(text ?? "").match(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})*\b/g) ?? [];
  return [...new Set(matches.filter((name) => !GENERIC_PROPER.has(name)))];
}

function aliasesMentioned(text: string, values: Iterable<string>): string | null {
  const haystack = String(text ?? "").toLowerCase();
  for (const value of values) {
    const aliases = aliasesFor(value);
    if (aliases.some((alias) => alias && haystack.includes(alias))) return value;
  }
  return null;
}


/** The intent evidence recorded with the run, independent of the generated pixels. */
export function buildRunQaExpectations(values: Record<string, unknown>, render: Record<string, unknown> | undefined): RunQaExpectations {
  const locked = render?.lockedBlocks as { segments?: Array<Record<string, unknown>>; style?: { medium?: Record<string, string[]> }; dialogueFree?: boolean } | undefined;
  const segments = asArray(locked?.segments) as Array<Record<string, unknown>>;
  const dialogueFree = locked?.dialogueFree === true;
  let spec: { windows?: Array<{ start?: number; end?: number; prompt?: string }> } | undefined;
  const raw = values.segment_windows;
  try { spec = typeof raw === "string" ? JSON.parse(raw) : raw as typeof spec; } catch { spec = undefined; }
  const windows = asArray(spec?.windows) as Array<{ start?: number; end?: number; prompt?: string }>;
  const characters = [...new Set(segments.flatMap((segment) => asArray((segment.identities as Record<string, unknown> | undefined)?.characters).map(String)))];
  const speakers = [...new Set(segments.flatMap((segment) => asArray((segment.identities as Record<string, unknown> | undefined)?.speakers).map(String)))];
  const props = [...new Set(segments.flatMap((segment) => asArray((segment.identities as Record<string, unknown> | undefined)?.props).map(String)))];
  const dialogue = windows.map((window, index) => {
    const prompt = String(window.prompt ?? "");
    const lines = [...prompt.matchAll(/<d>\s*(?:\[[^\]]*\])?\s*([\s\S]*?)\s*<\/d>/gi)].map((match) => match[1].trim()).filter(Boolean);
    return { index, lines, startSeconds: Number(window.start ?? 0) / 24, endSeconds: Number(window.end ?? 0) / 24 };
  });
  const missing: string[] = [];
  if (!segments.length) missing.push("The run has no locked-block identity report; identity expectations are unavailable.");
  const styleMedium = [...new Set(Object.values(locked?.style?.medium ?? {}).flat())];
  if (!styleMedium.length) missing.push("The run has no resolved STYLE medium; style drift cannot be measured.");
  if (!dialogueFree && !dialogue.some((segment) => segment.lines.length)) missing.push("The run has no recorded dialogue lines; dialogue hallucination cannot be measured.");
  return {
    characters, speakers, props,
    ...(styleMedium.length ? { style: { medium: styleMedium } } : {}),
    dialogue,
    ...(dialogueFree ? { dialogueFree: true } : {}),
    segments: segments.map((segment, index) => ({
      index,
      startSeconds: Number((dialogue[index] as { startSeconds?: number } | undefined)?.startSeconds ?? 0),
      endSeconds: Number((dialogue[index] as { endSeconds?: number } | undefined)?.endSeconds ?? 0),
      characters: asArray((segment.identities as Record<string, unknown> | undefined)?.characters).map(String),
      props: asArray((segment.identities as Record<string, unknown> | undefined)?.props).map(String),
    })),
    missing,
  };
}

export type QaFinding = {
  category: "character" | "prop" | "style" | "dialogue" | "timing" | "coverage" | "evidence";
  severity: "fail" | "warn";
  message: string;
  evidenceIds: string[];
  segmentIndex?: number;
};

export type RunQaResult = {
  status: "pass" | "warn" | "fail" | "incomplete";
  performed: { visual: boolean; dialogue: boolean; comparison: boolean; alignment: boolean };
  missingChecks: string[];
  findings: QaFinding[];
  summary: {
    expectedCharacters: string[];
    expectedProps: string[];
    observedCharacters: number;
    observedProps: number;
    dialogueLines: number;
    matchedDialogueLines: number;
    hallucinatedLines: number;
    missingDialogueLines: number;
    timingIssues: number;
  };
};

/**
 * Compare an actual observation report with the run's intent. Every finding cites evidence ids;
 * a check that has no evidence is listed in missingChecks instead of being guessed.
 */
export function evaluateObservationReport(report: ObservationReport | undefined, expectations: RunQaExpectations): RunQaResult {
  const findings: QaFinding[] = [];
  const missingChecks: string[] = [...expectations.missing];
  if (!report) {
    return { status: "incomplete", performed: { visual: false, dialogue: false, comparison: false, alignment: false },
      missingChecks: [...missingChecks, "No observation report exists for this run."], findings,
      summary: { expectedCharacters: expectations.characters, expectedProps: expectations.props, observedCharacters: 0, observedProps: 0,
        dialogueLines: expectations.dialogue.reduce((sum, segment) => sum + segment.lines.length, 0), matchedDialogueLines: 0, hallucinatedLines: 0, missingDialogueLines: 0, timingIssues: 0 } };
  }
  const visual = report.visual;
  const dialogue = report.dialogue;
  const comparison = report.comparison;
  const alignment = report.dialogueAlignment;
  if (report.failure) missingChecks.push(`Observation failed at ${report.failure.stage}: ${report.failure.message}`);
  if (!visual) missingChecks.push("Visual extraction did not run; identity, props and style are unverified.");
  const dialogueFree = expectations.dialogueFree === true;
  if (!dialogueFree && (!dialogue || dialogue.provider === "none" || !dialogue.text?.trim())) missingChecks.push("ASR produced no transcript; dialogue is unverified.");
  if (!comparison) missingChecks.push("Comparison pass did not run; expected-vs-observed findings are unavailable.");
  if (!dialogueFree && !alignment) missingChecks.push("Dialogue alignment did not run; hallucinations and timing are unverified.");
  for (const stage of report.stages ?? []) {
    // A dialogue-free production skips alignment by design, but ASR must actually run to verify
    // that no unintended speech exists. An ASR failure/skip leaves the silence unverified.
    if (dialogueFree && stage.name === "alignment") continue;
    if (["asr", "visual", "comparison", "alignment"].includes(stage.name) && ["failed", "skipped"].includes(stage.status))
      if (!missingChecks.some((check) => check.includes(stage.name))) missingChecks.push(`${stage.name} stage ${stage.status}${stage.error ? `: ${stage.error}` : ""}.`);
  }
  if (dialogueFree && !(report.stages ?? []).some((stage) => stage.name === "asr" && stage.status === "succeeded"))
    if (!missingChecks.some((check) => /dialogue-free|ASR/i.test(check))) missingChecks.push("Dialogue-free compliance was not audio-verified: ASR did not run.");

  const expectedNames = new Set([...expectations.characters, ...expectations.speakers].map(identityName).filter(Boolean));
  const observedCharacters = visual?.characters ?? [];
  const observedProps = visual?.props ?? [];
  for (const finding of comparison?.findings ?? []) {
    const evidenceIds = finding.evidenceIds ?? [];
    if (finding.category === "character") {
      const observed = String(finding.observed ?? "");
      const expected = String(finding.expected ?? "");
      // The observer often describes a subject generically ("a man with short dark hair").
      // That is not evidence of a substitution. A character finding blocks only when the
      // observed text names a different expected cast member, or names an unknown person
      // while the expected identity is absent. Otherwise it stays a warning to review.
      const mentionedExpected = aliasesMentioned(observed, [expected, ...expectedNames]);
      const mentionedOther = [...expectedNames].find((name) => name !== identityName(expected) && aliasesMentioned(observed, [name]));
      const named = explicitNames(observed);
      const confirmed = finding.classification === "confirmed";
      if (mentionedExpected) continue;
      const severity = confirmed && (mentionedOther || named.length) ? "fail" : "warn";
      findings.push({ category: "character", severity,
        message: mentionedOther
          ? `Character substitution: expected ${expected}; observed ${mentionedOther} (${observed}).`
          : named.length
            ? `Unrecognised named subject: expected ${expected}; observed ${observed}.`
            : `Character not confirmed from a generic description: ${observed}.`,
        evidenceIds });
    }
    if (finding.category === "prop") {
      // A prop only blocks a scene when it is a declared, tracked identity and the observed
      // object belongs to a different prop family. "plastic fork" vs "white fork" is the same
      // tracked fork with a colour difference, not a substitution.
      const expectedFamily = propFamily(finding.expected);
      const observedFamily = propFamily(finding.observed);
      const tracked = expectations.props.some((prop) => {
        const family = propFamily(prop);
        return family && (family === expectedFamily || family === observedFamily);
      });
      if (expectedFamily && observedFamily && expectedFamily === observedFamily) {
        findings.push({ category: "prop", severity: "warn",
          message: `Prop variation: ${finding.expected} observed as ${finding.observed} (same ${expectedFamily} family).`, evidenceIds });
      } else {
        findings.push({ category: "prop", severity: finding.classification === "confirmed" && tracked ? "fail" : "warn",
          message: `Prop mismatch: expected ${finding.expected}; observed ${finding.observed}.`, evidenceIds });
      }
    }
    if (finding.category === "creative_deviation")
      // Creative deviation is a subjective judgement. It is recorded for the reviewer, but it
      // never blocks an autonomous draft on its own; only explicit canonical-medium
      // contradictions are reported separately below.
      findings.push({ category: "style", severity: "warn",
        message: `Creative deviation: ${finding.observed}.`, evidenceIds });
    if (finding.category === "dialogue")
      findings.push({ category: "dialogue", severity: "warn", message: `Dialogue deviation: ${finding.observed}.`, evidenceIds });
    if (finding.category === "continuity" || finding.category === "coverage")
      findings.push({ category: "coverage", severity: finding.classification === "confirmed" ? "fail" : "warn",
        message: `${finding.category}: ${finding.observed}.`, evidenceIds });
  }

  // Expected characters that never appear in any observed character description are a warning,
  // not a failure: a short window may legitimately frame only one subject. A contradiction from
  // the comparison pass is the hard evidence.
  if (expectedNames.size && observedCharacters.length) {
    for (const name of expectedNames) {
      const seen = observedCharacters.some((character) => `${character.description} ${character.identitySubject ?? ""}`.toLowerCase().includes(name));
      if (!seen) findings.push({ category: "character", severity: "warn", message: `Expected character ${name} was not described in the observed frames.`, evidenceIds: [] });
    }
    for (const character of observedCharacters) {
      const text = `${character.description} ${character.identitySubject ?? ""}`.toLowerCase();
      if (character.identityMatch === "not_observable" || ![...expectedNames].some((name) => text.includes(name)))
        findings.push({ category: "character", severity: "warn", message: `Observed subject not matched to an expected identity: ${character.description}.`, evidenceIds: character.evidenceIds ?? [] });
    }
  }

  // Style drift from the visual evidence, when the model did not emit a creative_deviation finding.
  const styleMediums = new Set(expectations.style?.medium ?? []);
  if (styleMediums.size) {
    const styleText = (visual?.stylisticEffects ?? []).map((item) => item.description).join(" ");
    if (/\bphotoreal|live-action|3d cg\b/i.test(styleText) && [...styleMediums].some((medium) => /anime|2d|illustration/.test(medium)))
      findings.push({ category: "style", severity: "warn", message: `Visual style effects describe ${styleText.trim()} while the canonical medium is ${[...styleMediums].join("/")}.`, evidenceIds: (visual?.stylisticEffects ?? []).flatMap((item) => item.evidenceIds ?? []) });
  }

  // Dialogue hallucinations and timing come from the ASR alignment only.
  let hallucinatedLines = 0;
  let missingDialogueLines = 0;
  let timingIssues = 0;
  let matchedDialogueLines = 0;
  if (dialogueFree) {
    // The commission requested no spoken dialogue. Any usable transcript, or a confirmed
    // dialogue finding from the comparison pass, is unintended speech — not a timing metric.
    const spoken = String(dialogue?.text ?? "").trim();
    const finding = (comparison?.findings ?? []).find((row) => row.category === "dialogue");
    if (spoken) {
      hallucinatedLines = 1;
      findings.push({ category: "dialogue", severity: "fail",
        message: `A dialogue-free production contains speech: "${spoken.slice(0, 200)}".`, evidenceIds: dialogue?.evidenceIds ?? [] });
    } else if (finding && finding.classification === "confirmed") {
      hallucinatedLines = 1;
      findings.push({ category: "dialogue", severity: "fail",
        message: `Unintended spoken dialogue in a dialogue-free production: ${finding.observed}.`, evidenceIds: finding.evidenceIds ?? [] });
    } else if (finding) {
      findings.push({ category: "dialogue", severity: "warn",
        message: `Possible speech in a dialogue-free production: ${finding.observed}.`, evidenceIds: finding.evidenceIds ?? [] });
    }
  }
  if (alignment) {
    hallucinatedLines = alignment.unmatchedTranscript?.length ?? 0;
    missingDialogueLines = alignment.unmatchedIntended?.length ?? 0;
    if (hallucinatedLines)
      findings.push({ category: "dialogue", severity: "warn", message: `${hallucinatedLines} spoken line(s) were not in the written script.`, evidenceIds: [] });
    if (missingDialogueLines)
      findings.push({ category: "dialogue", severity: "warn", message: `${missingDialogueLines} written line(s) were not spoken.`, evidenceIds: [] });
    for (const match of alignment.matches ?? []) {
      if (match.textMatch === "mismatch")
        findings.push({ category: "dialogue", severity: "warn", message: `Line "${match.normalizedIntended}" was spoken as "${match.normalizedObserved}".`, evidenceIds: match.evidenceIds ?? [] });
      else if (match.textMatch === "partial") matchedDialogueLines += 1;
      else if (match.textMatch === "exact") matchedDialogueLines += 1;
      if (match.timing.status === "offset" && Math.abs(match.timing.startDeltaSeconds ?? 0) > 0.75) {
        timingIssues += 1;
        findings.push({ category: "timing", severity: "warn", message: `Line "${match.normalizedIntended}" starts ${(match.timing.startDeltaSeconds ?? 0).toFixed(2)} s from its planned window.`, evidenceIds: match.evidenceIds ?? [] });
      }
      if (match.timing.status === "not_available" && !missingChecks.some((check) => /timing/i.test(check))) missingChecks.push("Word-level timing is unavailable; only coarse ASR segments were compared.");
    }
  }

  if (missingChecks.length)
    findings.push({ category: "evidence", severity: "warn", message: `${missingChecks.length} QA check(s) could not be performed; this run is not verified.`, evidenceIds: [] });

  const status = findings.some((finding) => finding.severity === "fail") ? "fail"
    : missingChecks.length ? "incomplete"
      : findings.length ? "warn" : "pass";
  return {
    status,
    performed: { visual: Boolean(visual), dialogue: Boolean(dialogue && dialogue.provider !== "none" && dialogue.text?.trim()), comparison: Boolean(comparison), alignment: Boolean(alignment) },
    missingChecks: [...new Set(missingChecks)],
    findings,
    summary: {
      expectedCharacters: expectations.characters, expectedProps: expectations.props,
      observedCharacters: observedCharacters.length, observedProps: observedProps.length,
      dialogueLines: expectations.dialogue.reduce((sum, segment) => sum + segment.lines.length, 0),
      matchedDialogueLines, hallucinatedLines, missingDialogueLines, timingIssues,
    },
  };
}
