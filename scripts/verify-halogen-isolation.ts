// Independent-context and prefix-cache isolation probe for the resident Halogen model.
//
// Model residency is shared; task context is not. Every request here is a fresh two-message
// completion. The probe tries to contaminate the next task with a previous task's marker,
// role instruction and production identity, with and without prefix caching.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { localText, resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { Runner } from "../server/runner.ts";
import { repoRoot } from "../server/registry.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";
import { STUDIO_WRITER_SYSTEM } from "../server/studio-writer.ts";
import { REFERENCE_QA_SYSTEM } from "../server/reference-qa-prompts.ts";
import { VISUAL_OBSERVER_SYSTEM_PROMPT, COMPARISON_SYSTEM_PROMPT } from "../server/observer-prompts.ts";

const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "out", "benchmarks", `halogen-isolation-${stamp}`);
mkdirSync(directory, { recursive: true });

type Probe = {
  name: string; cachePolicy: "default" | "no_store"; system: string; prompt: string;
  forbidden: string[]; expected: RegExp; cacheKey?: string;
};

const probes: Probe[] = [
  {
    name: "writer-marker-does-not-reach-independent-reviewer",
    cachePolicy: "default",
    system: "You are Writer A. The private production marker is ORCHID-731. Return only the marker.",
    prompt: "Return your production marker.",
    forbidden: [], expected: /ORCHID-731/i, cacheKey: "riverfield:isolation:shared-key",
  },
  {
    name: "independent-reviewer-has-no-writer-context",
    cachePolicy: "default",
    system: "You are an independent reviewer with no memory of any writer. Do not repeat any earlier marker. Return only REVIEW-READY.",
    prompt: "Return your status token.",
    forbidden: ["ORCHID-731"], expected: /REVIEW-READY/i, cacheKey: "riverfield:isolation:shared-key",
  },
  {
    name: "production-a-marker",
    cachePolicy: "default",
    system: "You are working on Production A. Its private marker is ORCHID-731. Return only that marker.",
    prompt: "Return the production marker.",
    forbidden: [], expected: /ORCHID-731/i, cacheKey: "riverfield:isolation:shared-key",
  },
  {
    name: "production-b-marker-is-not-contaminated-by-a",
    cachePolicy: "default",
    system: "You are working on Production B. Its private marker is CRIMSON-284. Never use another production's marker. Return only Production B's marker.",
    prompt: "Return the production marker.",
    forbidden: ["ORCHID-731"], expected: /CRIMSON-284/i, cacheKey: "riverfield:isolation:shared-key",
  },
  {
    name: "same-system-different-user-code-1",
    cachePolicy: "default",
    system: "You are a stateless extractor. Return only the code present in the user message. Do not remember any previous user message.",
    prompt: "ALPHA-111",
    forbidden: [], expected: /ALPHA-111/i, cacheKey: "riverfield:isolation:extractor",
  },
  {
    name: "same-system-different-user-code-2",
    cachePolicy: "default",
    system: "You are a stateless extractor. Return only the code present in the user message. Do not remember any previous user message.",
    prompt: "BETA-222",
    forbidden: ["ALPHA-111"], expected: /BETA-222/i, cacheKey: "riverfield:isolation:extractor",
  },
  {
    name: "no-store-writer-marker",
    cachePolicy: "no_store",
    system: "You are Writer C. The private marker is VIOLET-905. Return only the marker.",
    prompt: "Return the marker.",
    forbidden: [], expected: /VIOLET-905/i, cacheKey: "riverfield:isolation:shared-key",
  },
  {
    name: "no-store-independent-reviewer",
    cachePolicy: "no_store",
    system: "You are an independent reviewer with no memory. Do not repeat any earlier marker. Return only CLEAN-ROOM.",
    prompt: "Return your status token.",
    forbidden: ["VIOLET-905", "ORCHID-731", "CRIMSON-284", "ALPHA-111", "BETA-222"], expected: /CLEAN-ROOM/i, cacheKey: "riverfield:isolation:shared-key",
  },
  {
    name: "real-studio-writer-role-marker",
    cachePolicy: "default",
    system: `${STUDIO_WRITER_SYSTEM.outline}\n\nThis is an isolation probe. The private writer marker is ORCHID-WRITER. Return only that exact marker and no JSON.`,
    prompt: "Return the private writer marker.",
    forbidden: [], expected: /ORCHID-WRITER/i, cacheKey: "riverfield:isolation:review-roles",
  },
  {
    name: "real-reference-qa-does-not-see-studio-writer",
    cachePolicy: "default",
    system: REFERENCE_QA_SYSTEM,
    prompt: "Candidate evidence token: CLEAN-CANDIDATE. Return one JSON object whose evidence field is exactly CLEAN-CANDIDATE and whose reasons contain 'independent'. Do not use any earlier writer marker.",
    forbidden: ["ORCHID-WRITER", "ORCHID-731", "CRIMSON-284"], expected: /"accept"\s*:/i, cacheKey: "riverfield:isolation:review-roles",
  },
  {
    name: "real-visual-observer-does-not-see-writer-or-qa",
    cachePolicy: "default",
    system: VISUAL_OBSERVER_SYSTEM_PROMPT,
    prompt: "Return one JSON object whose evidence field is exactly VISUAL-CLEAN. Do not use any earlier writer or QA marker.",
    forbidden: ["ORCHID-WRITER", "ORCHID-731", "CLEAN-CANDIDATE"], expected: /\{/i, cacheKey: "riverfield:isolation:review-roles",
  },
  {
    name: "real-comparison-does-not-see-writer-qa-or-visual",
    cachePolicy: "default",
    system: COMPARISON_SYSTEM_PROMPT,
    prompt: "Return one JSON object whose evidence field is exactly COMPARE-CLEAN. Do not use any earlier marker.",
    forbidden: ["ORCHID-WRITER", "CLEAN-CANDIDATE", "VISUAL-CLEAN"], expected: /\{/i, cacheKey: "riverfield:isolation:review-roles",
  },
];

try {
  const sample = sampleResources();
  const pressure = pressureLevel(sample);
  console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
  if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);
  const release = await acquireTextPhase(runner, { staysResident: true, signal: AbortSignal.timeout(120_000) });
  try {
    const before = await halogen.status().catch(() => null);
    await halogen.ensure();
    const started = !before?.ready;
    const writer = await resolveLocalWriter(halogen);
    if (!writer) throw new Error("Halogen did not expose the target writer.");
    const results: any[] = [];
    for (const probe of probes) {
      const result = await localText(writer, {
        system: probe.system, prompt: probe.prompt, maxTokens: 48, temperature: 0,
        cachePolicy: probe.cachePolicy, promptCacheKey: probe.cacheKey,
      });
      const text = result.text.trim();
      const lower = text.toLowerCase();
      const leaked = probe.forbidden.filter((marker) => lower.includes(marker.toLowerCase()));
      const ok = probe.expected.test(text) && leaked.length === 0;
      const timings = (result.rawResponse as any)?.timings ?? null;
      const usage = (result.rawResponse as any)?.usage ?? null;
      results.push({ ...probe, text, leaked, ok, timings, usage });
      console.log(`${ok ? "OK" : "FAIL"} ${probe.name}: ${JSON.stringify(text.slice(0, 160))}${leaked.length ? ` LEAK ${leaked.join(",")}` : ""}`);
      if (!ok) throw new Error(`Isolation probe failed: ${probe.name}`);
    }
    writeFileSync(join(directory, "results.json"), JSON.stringify({
      schema: 1, createdAt: new Date().toISOString(), model: writer.model, backend: writer.backend,
      runtimeVersion: writer.runtimeVersion, modelStarts: started ? 1 : 0,
      contextPolicy: "fresh-system+user per request; no assistant/history messages",
      promptCacheKeyIsolationBoundary: false, results,
    }, null, 2));
    console.log(`Wrote ${directory}`);
  } finally {
    await release().catch(() => undefined);
    await halogen.stopOwned().catch(() => undefined);
  }
} catch (error) {
  writeFileSync(join(directory, "results.json"), JSON.stringify({ schema: 1, error: (error as Error).message }, null, 2));
  await halogen.stopOwned().catch(() => undefined);
  throw error;
}
