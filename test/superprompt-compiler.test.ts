import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  COMPILER_GUIDE_VERSION, COMPILER_MODEL, COMPILER_REQUEST_PARAMETERS, COMPILER_VERSION,
  PromptCompilationError, buildCreativeBrief, compileH3Prompt, compilerReadiness,
  extractQuotedBriefDialogue, parseProductionEnvelope, prepareSuperPromptRequest,
  stitchProductionPrompt, superpromptCompilerApp, validateCompiledH3Prompt, validateCreativeBrief,
} from "../server/superprompt-compiler.ts";
import {
  H3_GUIDE_FL2VA, H3_GUIDE_FL2VA_SHA256, H3_GUIDE_I2VA, H3_GUIDE_I2VA_SHA256,
  H3_GUIDE_L2VA, H3_GUIDE_L2VA_SHA256, H3_GUIDE_REF2VA, H3_GUIDE_REF2VA_SHA256,
  H3_GUIDE_T2VA, H3_GUIDE_T2VA_SHA256, H3_OUTPUT_FORMAT, H3_OUTPUT_FORMAT_SHA256,
  H3_PRODUCTION_RULES, H3_PRODUCTION_RULES_SHA256, SUPERPROMPT_CONTRACT_SHA256, SUPERPROMPT_SOURCE,
} from "../server/superprompt-guides.ts";
import {
  promptCompilerContractForApp, promptCompilerDiscovery, h3CompilerFrames, h3CompilerMode,
} from "../server/prompt-compilers.ts";
import { loadRegistry } from "../server/registry.ts";
import { InputError } from "../server/input-error.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const REF_BRIEF = "Elias, a tired man in a green coat, waits on a rainy mountain platform and quietly says in English, \"I thought I would never come back.\" Camera pushes in slowly.";
const REF_ENVELOPE = [
  "<<<PREPEND>>>",
  "subject_definitions: <Subject 1> is Elias in <Picture 1>. <Subject 2> is the rainy mountain station in <Picture 2>. summary: [reference generation] Elias returns to the station and speaks. retention_analysis: <Subject 1>: fully_preserved. <Subject 2>: fully_preserved. detailed_description: A hand-painted animated scene in cool rainy blue and warm amber.",
  "<<<PROMPTS>>>",
  "<<<CLIP>>>",
  "[Shot 1] Rain falls on the wet platform as <Subject 1> (S1) quietly says: <d>[English] I thought I would never come back.</d>",
  "<<<APPEND>>>",
  "overall_soundscape: Steady gentle rain on the canopy and a faint train idle.",
  "non_diegetic_music: N/A",
  "<<<END>>>",
].join("\n");
const REFS = [
  { slot: "image1", label: "Elias", kind: "image", sha256: "a".repeat(64), bytes: 11 },
  { slot: "image2", label: "Station", kind: "image", sha256: "b".repeat(64), bytes: 22 },
];
const IMAGES = [
  { bytes: new Uint8Array([1, 2, 3]), name: "elias.png", type: "image/png" },
  { bytes: new Uint8Array([4, 5]), name: "station.png", type: "image/png" },
] as any[];

test("installed SuperPrompt guides and production contract are the exact V7 source bytes", () => {
  assert.equal(H3_GUIDE_REF2VA.length, 23788);
  assert.equal(H3_GUIDE_T2VA.length, 15964);
  assert.equal(sha(H3_GUIDE_REF2VA), H3_GUIDE_REF2VA_SHA256);
  assert.equal(sha(H3_GUIDE_T2VA), H3_GUIDE_T2VA_SHA256);
  assert.equal(sha(H3_GUIDE_I2VA), H3_GUIDE_I2VA_SHA256);
  assert.equal(sha(H3_GUIDE_FL2VA), H3_GUIDE_FL2VA_SHA256);
  assert.equal(sha(H3_GUIDE_L2VA), H3_GUIDE_L2VA_SHA256);
  assert.equal(sha(H3_PRODUCTION_RULES), H3_PRODUCTION_RULES_SHA256);
  assert.equal(sha(H3_OUTPUT_FORMAT), H3_OUTPUT_FORMAT_SHA256);
  assert.equal(SUPERPROMPT_SOURCE.version, "0.4.0");
  assert.equal(SUPERPROMPT_SOURCE.commit, "9c8b33a03d62db9f28bcc6e4dc4107d60715a4e4");
  assert.equal(COMPILER_GUIDE_VERSION, "ComfyUI-Riverfield-SuperPrompt v0.4.0 / V7 Production / pi-H3 1.5 DWD Control Center V7");
  assert.equal(SUPERPROMPT_CONTRACT_SHA256.length, 64);
  assert.equal(COMPILER_MODEL, "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors");
  assert.equal(COMPILER_REQUEST_PARAMETERS.max_length, 8192);
  assert.equal(COMPILER_REQUEST_PARAMETERS.temperature, 0.7);
  assert.equal(COMPILER_REQUEST_PARAMETERS.top_k, 64);
  assert.equal(COMPILER_REQUEST_PARAMETERS.top_p, 0.95);
  assert.equal(COMPILER_REQUEST_PARAMETERS.thinking, false);
  const app = superpromptCompilerApp();
  assert.equal(app.hidden, true);
  assert.equal(app.inputs.filter((input) => input.type === "image").length, 9);
  assert.ok(compilerReadiness().ready);
});

test("prepareSuperPromptRequest recreates the exact production.py system prompt and ordered reference metadata", () => {
  const prepared = prepareSuperPromptRequest({
    mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124,
    referenceLabels: REFS.map((row) => ({ slot: row.slot, label: row.label, kind: row.kind })),
  });
  const mode = "REF2VA: use the supplied image references and the guide's real subject labels. In prepend preserve the shared subject_definitions, summary and retention_analysis, then open detailed_description: for the segment timeline. Use the actual provided reference mappings; do not invent reference assets. Include recurring character voice identities.";
  const expectedSystem = "PRODUCTION MODE: use the plain-text output envelope at the end of this system prompt. "
    + "The native guide below determines shot content, not the outer response format.\n\n"
    + H3_GUIDE_REF2VA + "\n\n" + H3_PRODUCTION_RULES + "\n\n" + mode
    + "\nReturn the production envelope only: <<<PREPEND>>> through <<<END>>>.";
  assert.equal(prepared.system, expectedSystem);
  assert.equal(prepared.systemPromptSha256, sha(expectedSystem));
  assert.equal(prepared.nativeGuideSha256, H3_GUIDE_REF2VA_SHA256);
  assert.equal(prepared.expectedSegments, 1);
  assert.equal(prepared.frames, 124);
  assert.match(prepared.user, /Mode: Ref2VA\./);
  assert.match(prepared.user, /Every generated clip: 124 frames at 24 fps \(5\.167 seconds\)/);
  assert.match(prepared.user, /Picture 1 = Elias/);
  assert.match(prepared.user, /Picture 2 = Station/);
  assert.match(prepared.user, /AUTHORITATIVE DIALOGUE METADATA/);
  assert.match(prepared.user, /subject=<Subject 1>/);
  assert.match(prepared.user, /language=English/);
  assert.match(prepared.user, /Do not invent new dialogue, characters or events/);
  assert.equal(prepared.metadata.cues.length, 1);
  assert.deepEqual(
    { speaker: prepared.metadata.cues[0].speaker, speakerId: prepared.metadata.cues[0].speakerId,
      picture: prepared.metadata.cues[0].picture, subject: prepared.metadata.cues[0].subject,
      language: prepared.metadata.cues[0].language, text: prepared.metadata.cues[0].text },
    { speaker: "Elias", speakerId: "S1", picture: 1, subject: "<Subject 1>", language: "English",
      text: "I thought I would never come back." },
  );
  const t2 = prepareSuperPromptRequest({ mode: "t2va", brief: "A quiet empty station as rain falls at night. No people appear.", seconds: 5, frames: 124 });
  assert.match(t2.system, /T2VA \(FL2VA model, no new reference images\)/);
  assert.match(t2.user, /Mode: text-only T2VA\./);
  assert.equal(t2.metadata.cues.length, 0);
});

test("creative brief extraction and structured dialogue preserve exact lines without inventing speech", () => {
  assert.deepEqual(extractQuotedBriefDialogue(
    "Mara looks up from the letter and whispers in French, \"Je ne peux pas rester.\" The camera holds."
  ), [{ speaker: "Mara", language: "French", text: "Je ne peux pas rester." }]);
  const built = buildCreativeBrief({
    brief: "Mara waits by the window as the train arrives.",
    dialogue: [{ speaker: "Mara", text: "Enfin.", language: "French" }],
    style: "gouache", continuity: "same scarf",
    referenceLabels: REFS.map((row) => ({ slot: row.slot, label: row.label, kind: row.kind })),
  });
  assert.equal(built.brief, "Mara waits by the window as the train arrives.");
  assert.match(built.augmentedBrief, /Visual style: gouache/);
  assert.match(built.augmentedBrief, /Continuity: same scarf/);
  assert.match(built.augmentedBrief, /Mara: \[French\] "Enfin\."/);
  assert.equal(built.metadata.cues[0].text, "Enfin.");
});

test("creative brief input rejects H3 syntax, alternate prompt payloads and encoded prompts", () => {
  const rejects = [
    "subject_definitions: <Subject 1> is Elias in <Picture 1>. summary: x. detailed_description: [Shot 1] Elias says <d>[English] Hi.</d>",
    "A perfectly normal story but with XML <detailed_description> and <Subject 1>.",
    "A perfectly normal story then [Shot 1] and <d>[English] Hi.</d>",
    "<<<PREPEND>>>\nsubject_definitions: x\n<<<PROMPTS>>>\n<<<CLIP>>>\n[Shot 1] x\n<<<APPEND>>>\noverall_soundscape: rain\n<<<END>>>",
    `Decode this: ${Buffer.from("subject_definitions: x summary: y <d>[English] Hello.</d>", "utf8").toString("base64")}`,
  ];
  for (const brief of rejects) {
    assert.throws(() => validateCreativeBrief(brief), (error: unknown) =>
      error instanceof InputError && /CREATIVE_BRIEF_REQUIRED/.test(error.message), brief);
  }
  assert.throws(() => validateCreativeBrief("Too short"), /at least 12/);
});

test("production envelope parser matches V7 parser for text, JSON, fences, thoughts and [Shot 1] fallback", () => {
  const parsed = parseProductionEnvelope(REF_ENVELOPE, 1);
  assert.match(parsed.prepend, /^subject_definitions:/);
  assert.match(parsed.prompts[0], /^\[Shot 1\]/);
  assert.match(parsed.append, /^overall_soundscape:/);
  assert.equal(stitchProductionPrompt(parsed),
    `${parsed.prepend}, ${parsed.prompts[0]}, ${parsed.append}`);

  const json = JSON.stringify({ prepend: "subject_definitions: <Subject 1> is A. summary: s. retention_analysis: r. detailed_description: d.", prompts: ["[Shot 1] A waits."], append: "overall_soundscape: Rain.\nnon_diegetic_music: N/A" });
  assert.equal(parseProductionEnvelope("```json\n" + json + "\n```", 1).prompts[0], "[Shot 1] A waits.");
  assert.equal(parseProductionEnvelope("<think>reasoning</think>\n" + REF_ENVELOPE, 1).prompts[0], parsed.prompts[0]);

  const noClip = "<<<PREPEND>>>\nsubject_definitions: x summary: y retention_analysis: z detailed_description: w\n<<<PROMPTS>>>\n[Shot 1] A waits.\n<<<APPEND>>>\noverall_soundscape: Rain.\nnon_diegetic_music: N/A\n<<<END>>>";
  assert.equal(parseProductionEnvelope(noClip, 1).prompts[0], "[Shot 1] A waits.");

  assert.throws(() => parseProductionEnvelope(REF_ENVELOPE.replace("<<<END>>>", ""), 1), /invalid envelope|unexpected text/i);
  assert.throws(() => parseProductionEnvelope(REF_ENVELOPE, 2), /expected 2 clips/);
  assert.throws(() => parseProductionEnvelope(REF_ENVELOPE.replace("[Shot 1]", "Shot one"), 1), /must start with \[Shot 1\]/);
});

function validCompiled() {
  return stitchProductionPrompt(parseProductionEnvelope(REF_ENVELOPE, 1));
}

test("compiled prompt validation enforces sections, references and dialogue attribution/invention", () => {
  const metadata = prepareSuperPromptRequest({
    mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124,
    referenceLabels: REFS.map((row) => ({ slot: row.slot, label: row.label, kind: row.kind })),
  }).metadata;
  const valid = validateCompiledH3Prompt({ prompt: validCompiled(), mode: "ref2va", metadata, referenceCount: 2 });
  assert.deepEqual(valid, { valid: true, dialogue_required: 1, dialogue_found: 1, picture_count: 2 });

  assert.throws(() => validateCompiledH3Prompt({
    prompt: validCompiled().replace("overall_soundscape:", "sound:"), mode: "ref2va", metadata, referenceCount: 2,
  }), (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID");

  assert.throws(() => validateCompiledH3Prompt({
    prompt: validCompiled().replaceAll("<Picture 2>", "<Picture 7>"), mode: "ref2va", metadata, referenceCount: 2,
  }), (error: unknown) => error instanceof PromptCompilationError && /outside the 2 supplied/.test(error.message));

  assert.throws(() => validateCompiledH3Prompt({
    prompt: validCompiled().replace("I thought I would never come back.", "I never returned."),
    mode: "ref2va", metadata, referenceCount: 2,
  }), (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID");

  const wordlessMetadata = { cues: [], characters: [] };
  const invented = validCompiled().replace("overall_soundscape:", "overall_soundscape:");
  assert.throws(() => validateCompiledH3Prompt({
    prompt: invented, mode: "ref2va", metadata: wordlessMetadata, referenceCount: 2,
  }), (error: unknown) => error instanceof PromptCompilationError && error.code === "COMPILER_INVENTED_DIALOGUE");
});

test("compileH3Prompt records full provenance, hashes, reference order and exact stitched prompt", async () => {
  let captured: any;
  const runner = { generateText: async (app: any, values: any) => {
    captured = { app, values };
    return REF_ENVELOPE;
  } } as any;
  const result = await compileH3Prompt({
    mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124,
    references: REFS, images: IMAGES, runner,
  });
  assert.equal(captured.app.id, "superprompt-compiler");
  assert.equal(captured.values.system_prompt, prepareSuperPromptRequest({
    mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124,
    referenceLabels: REFS.map((row) => ({ slot: row.slot, label: row.label, kind: row.kind })),
  }).system);
  assert.equal(captured.values.model, COMPILER_MODEL);
  assert.equal(captured.values.image1, IMAGES[0]);
  assert.equal(captured.values.image2, IMAGES[1]);
  assert.equal(captured.values.image3, undefined);
  const record = result.record;
  assert.equal(record.schema, "riverfield-prompt-compilation-v1");
  assert.equal(record.compiler.id, "superprompt-h3");
  assert.equal(record.compiler.version, COMPILER_VERSION);
  assert.equal(record.compiler.implementation, "riverfield-superprompt-compiler");
  assert.equal(record.compiler.source.commit, SUPERPROMPT_SOURCE.commit);
  assert.equal(record.compiler.native_guide_sha256, H3_GUIDE_REF2VA_SHA256);
  assert.equal(record.model.id, COMPILER_MODEL);
  assert.equal(record.model.backend, "comfyui-prompt-enhancer-graph");
  assert.deepEqual(record.model.request_parameters, COMPILER_REQUEST_PARAMETERS);
  assert.equal(record.brief, REF_BRIEF);
  assert.equal(record.brief_sha256, sha(REF_BRIEF));
  assert.match(record.brief_augmented, /Picture 1 = Elias/);
  assert.equal(record.brief_augmented_sha256, sha(record.brief_augmented));
  assert.equal(record.compiled_prompt, result.prompt);
  assert.equal(record.compiled_prompt_sha256, sha(result.prompt));
  assert.equal(record.raw_output, REF_ENVELOPE);
  assert.equal(record.raw_output_sha256, sha(REF_ENVELOPE));
  assert.equal(record.raw_output_chars, REF_ENVELOPE.length);
  assert.deepEqual(record.references.map((ref) => ({ slot: ref.slot, order: ref.order, sha256: ref.sha256 })),
    [{ slot: "image1", order: 1, sha256: "a".repeat(64) }, { slot: "image2", order: 2, sha256: "b".repeat(64) }]);
  assert.equal(record.timeline.requested_seconds, 5);
  assert.equal(record.timeline.frame_count, 124);
  assert.equal(record.timeline.clip_count, 1);
  assert.equal(record.validation.valid, true);
  assert.equal(record.validation.dialogue_found, 1);
  assert.equal(record.validation.picture_count, 2);
  assert.equal(record.compiler_version, COMPILER_VERSION);
  assert.equal(record.compiler_model, COMPILER_MODEL);
  assert.equal(record.compile_ms >= 0, true);
  assert.equal(result.prompt.includes("overall_soundscape"), true);
  assert.equal((result.prompt.match(/overall_soundscape:/g) ?? []).length, 1, "stitched prompt must not get a duplicate soundscape");
});

test("compileH3Prompt fails closed on compiler errors, invalid envelopes, invented dialogue and reference mismatch", async () => {
  const base = { mode: "ref2va" as const, brief: REF_BRIEF, seconds: 5, frames: 124, references: REFS, images: IMAGES };
  await assert.rejects(() => compileH3Prompt({ ...base, runner: { generateText: async () => { throw new Error("backend down"); } } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_FAILED" && /No video inference was started/.test(error.message));
  await assert.rejects(() => compileH3Prompt({ ...base, runner: { generateText: async () => "<<<PREPEND>>> broken" } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID");
  const invented = REF_ENVELOPE.replace(
    "subject_definitions: <Subject 1> is Elias in <Picture 1>. <Subject 2> is the rainy mountain station in <Picture 2>. summary: [reference generation] Elias returns to the station and speaks. retention_analysis: <Subject 1>: fully_preserved. <Subject 2>: fully_preserved. detailed_description: A hand-painted animated scene in cool rainy blue and warm amber.",
    "subject_definitions: <Subject 1> is Elias in <Picture 1>. <Subject 2> is the rainy mountain station in <Picture 2>. summary: [reference generation] Elias waits silently. retention_analysis: <Subject 1>: fully_preserved. <Subject 2>: fully_preserved. detailed_description: A hand-painted animated scene in cool rainy blue and warm amber.",
  ).replace("quietly says: <d>[English] I thought I would never come back.</d>", "quietly says: <d>[English] A different invented line.</d>");
  await assert.rejects(() => compileH3Prompt({
    ...base, brief: "Elias, a tired man in a green coat, waits silently on a rainy mountain platform. Camera pushes in slowly. No one speaks in this shot.",
    runner: { generateText: async () => invented.replace("Elias returns to the station and speaks.", "Elias waits.") } as any,
  }), (error: unknown) => error instanceof PromptCompilationError && (error.code === "COMPILER_INVENTED_DIALOGUE" || error.code === "PROMPT_COMPILER_INVALID"));
  await assert.rejects(() => compileH3Prompt({ ...base, images: IMAGES.slice(0, 1), runner: { generateText: async () => REF_ENVELOPE } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_FAILED" && /out of sync/.test(error.message));
  const aborted = new AbortController(); aborted.abort(new Error("canceled"));
  await assert.rejects(() => compileH3Prompt({ ...base, signal: aborted.signal,
    runner: { generateText: async (_a: any, _v: any, signal: AbortSignal) => { signal.throwIfAborted(); return REF_ENVELOPE; } } as any }),
    /canceled/);
});

test("compiler registry applies H3 SuperPrompt only to H3 video apps and reports RelayVSR parameter validation", () => {
  const { apps } = loadRegistry(process.cwd());
  const byId = new Map(apps.map((app) => [app.id, app]));
  for (const id of ["h3-ref2va-riverflash", "h3-dwd-ultraframe", "h3-dwd-t2v", "h3-dwd-i2v", "h3-dwd-flf2v", "h3-dwd-director"]) {
    const contract = promptCompilerContractForApp(byId.get(id)!);
    assert.equal(contract.required, true, id);
    assert.equal(contract.kind, "creative_brief", id);
    assert.equal(contract.compiler_id, "superprompt-h3", id);
    assert.equal(contract.compiler_ready, true, id);
    assert.equal(contract.input_field, id === "h3-dwd-director" ? "global_prompt" : "prompt", id);
  }
  const relay = promptCompilerContractForApp(byId.get("relayvsr-upscale")!);
  assert.equal(relay.required, false);
  assert.equal(relay.kind, "parameter_validation");
  assert.equal(relay.compiler_id, "relayvsr-parameter-validation");
  assert.equal(relay.input_field, null);
  const image = promptCompilerContractForApp(byId.get("z-image")!);
  assert.equal(image.required, false);
  assert.equal(image.kind, "direct_input");
  assert.equal(image.compiler_id, null);
  assert.equal(h3CompilerMode("h3-ref2va-riverflash", { image1: "x" }), "ref2va");
  assert.equal(h3CompilerMode("h3-ref2va-riverflash", {}), "t2va");
  assert.equal(h3CompilerMode("h3-dwd-t2v", {}), "t2va");
  assert.equal(h3CompilerMode("h3-dwd-i2v", {}), "i2va");
  assert.equal(h3CompilerMode("h3-dwd-flf2v", {}), "fl2va");
  const frames = h3CompilerFrames(byId.get("h3-ref2va-riverflash")!, { duration: 5 });
  assert.deepEqual(frames, { seconds: 5, frames: 124 });
  assert.equal(promptCompilerDiscovery().h3_superprompt.compiler_id, "superprompt-h3");
});
