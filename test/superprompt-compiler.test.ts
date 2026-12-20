import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  COMPILER_GUIDE_VERSION, COMPILER_MODEL, COMPILER_REQUEST_PARAMETERS, COMPILER_VERSION,
  PromptCompilationError, compileExplicitBatcher, compileH3Prompt, compilerReadiness,
  parseProductionEnvelope, prepareSuperPromptProductionRequest, prepareSuperPromptRequest,
  stitchExplicitBatcherPrompts, stitchProductionPrompt, stitchSegmentPrompts, stitchBriefsBatched,
  parseSuperDirectorOutput, SUPER_DIRECTOR_SYSTEM_PROMPT, superPromptEpisodePlan,
  superpromptCompilerApp, validateCreativeBrief,
} from "../server/superprompt-compiler.ts";
import {
  H3_ORIGINAL_SYSTEM_PROMPT_REF2VA, H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SHA256,
  H3_ORIGINAL_SYSTEM_PROMPT_SHARED, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256,
} from "../server/superprompt-guides.ts";
import {
  H3_GUIDE_FL2VA, H3_GUIDE_FL2VA_SHA256, H3_GUIDE_I2VA, H3_GUIDE_I2VA_SHA256,
  H3_GUIDE_L2VA, H3_GUIDE_L2VA_SHA256, H3_GUIDE_REF2VA, H3_GUIDE_REF2VA_SHA256,
  H3_GUIDE_T2VA, H3_GUIDE_T2VA_SHA256, H3_OUTPUT_FORMAT, H3_OUTPUT_FORMAT_SHA256,
  H3_PRODUCTION_RULES, H3_PRODUCTION_RULES_SHA256, SUPERPROMPT_CONTRACT_SHA256, SUPERPROMPT_SOURCE,
} from "../server/superprompt-guides.ts";
import {
  promptCompilerContractForApp, promptCompilerDiscovery, h3CompilerFrames, h3CompilerMode,
  h3CompilerReferences, h3ExplicitBatcherAvailable, h3ProductionPlan, parseBatchBriefs,
} from "../server/prompt-compilers.ts";
import { loadRegistry } from "../server/registry.ts";
import { InputError } from "../server/input-error.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const REF_BRIEF = "Elias, a tired man in a green coat, waits on a rainy mountain platform and quietly says in English, \"I thought I would never come back.\" Camera pushes in slowly.";
const REF_ENVELOPE = [
  "<<<PREPEND>>>",
  "subject_definitions: <Subject 1> is Elias in <Picture 1>. summary: [reference generation] Elias returns to the station and speaks. retention_analysis: <Subject 1>: fully_preserved. detailed_description: A hand-painted animated scene in cool rainy blue and warm amber.",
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

/** One SuperDirector generation: the shared creative context plus four ordinary segment briefs —
 *  creative planning text only, never native H3 content. */
const SUPER_DIRECTOR_OUTPUT = [
  "<<<SHARED CONTEXT>>>",
  "Hand-painted animated short in cool rainy blue and warm amber. Elias, a tired man in a green coat, is the only permanent character; the rainy mountain platform and the slow regional train are the recurring environments; steady rain and a sparse restrained piano motive are the common sound direction.",
  "<<<SEGMENT 1>>>",
  "Segment one: Elias waits on the rainy platform as the last train approaches; he quietly says the line given in the brief.",
  "<<<SEGMENT 2>>>",
  "Segment two: Elias boards the slow train; the rain eases against the windows as he travels.",
  "<<<SEGMENT 3>>>",
  "Segment three: mountains pass the window in quiet silence; Elias reflects on the journey.",
  "<<<SEGMENT 4>>>",
  "Segment four: Elias steps onto the platform at last and the story resolves with the closing line given in the brief.",
].join("\n");

/** What the original Prompt Generator returns per segment: the native H3 prompt itself. */
const NATIVE_PROMPTS = [1, 2, 3, 4].map((index) =>
  `integrated_multimodal_description: [Shot 1] Native H3 prompt for segment ${index}, written from the combined brief. overall_soundscape: Steady rain on the platform fading to a train rumble. non_diegetic_music: A sparse restrained piano motive.`);

test("installed SuperPrompt guides, production rules and output format are the exact V8 source bytes", () => {
  assert.equal(H3_GUIDE_REF2VA.length, 23788);
  assert.equal(H3_GUIDE_T2VA.length, 15964);
  assert.equal(sha(H3_GUIDE_REF2VA), H3_GUIDE_REF2VA_SHA256);
  assert.equal(H3_GUIDE_REF2VA_SHA256, "1c4948910385e7f03ce0bc108ea6fd047423af466fbb8acfdc974a03127717e0");
  assert.equal(sha(H3_GUIDE_T2VA), H3_GUIDE_T2VA_SHA256);
  assert.equal(H3_GUIDE_T2VA_SHA256, "3e6873729798e75d500c26e4bb17475749a58a91664a80d33d4cef5fde287b54");
  assert.equal(sha(H3_GUIDE_I2VA), H3_GUIDE_I2VA_SHA256);
  assert.equal(sha(H3_GUIDE_FL2VA), H3_GUIDE_FL2VA_SHA256);
  assert.equal(sha(H3_GUIDE_L2VA), H3_GUIDE_L2VA_SHA256);
  assert.equal(sha(H3_PRODUCTION_RULES), H3_PRODUCTION_RULES_SHA256);
  assert.equal(sha(H3_OUTPUT_FORMAT), H3_OUTPUT_FORMAT_SHA256);
  assert.equal(SUPERPROMPT_SOURCE.version, "0.4.0");
  assert.equal(SUPERPROMPT_SOURCE.commit, "9c8b33a03d62db9f28bcc6e4dc4107d60715a4e4");
  assert.match(SUPERPROMPT_SOURCE.workflow, /V8/);
  assert.equal(SUPERPROMPT_SOURCE.guide_nodes.ref2va, 47);
  assert.equal(SUPERPROMPT_SOURCE.guide_nodes.fl2va_i2v, 226);
  assert.equal(COMPILER_GUIDE_VERSION, "ComfyUI-Riverfield-SuperPrompt v0.4.0 / pi-H3 1.5 DWD Control Center V8 — Sequential Relay");
  assert.equal(SUPERPROMPT_CONTRACT_SHA256.length, 64);
  assert.equal(COMPILER_MODEL, "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors");
  assert.deepEqual(COMPILER_REQUEST_PARAMETERS, {
    sampling_mode: "on", temperature: 0.7, top_k: 64, top_p: 0.95, min_p: 0.05,
    repetition_penalty: 1.05, presence_penalty: 0, seed: 0, thinking: false,
    use_default_template: true, mtp: "auto", max_length: 8192,
  });
  const app = superpromptCompilerApp();
  assert.equal(app.hidden, true);
  assert.equal(app.inputs.filter((input) => input.type === "image").length, 9);
  assert.ok(compilerReadiness().ready);
  assert.equal(compilerReadiness().system_prompt_sha256.ref2va, H3_GUIDE_REF2VA_SHA256);
  assert.equal(compilerReadiness().system_prompt_sha256.fl2va_i2v, H3_GUIDE_T2VA_SHA256);
});

test("prepareSuperPromptRequest recreates the exact V8 RiverfieldEpisodeInstructions system and user prompts", () => {
  const prepared = prepareSuperPromptRequest({ mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124 });
  const refMode = "REF2VA: use the supplied image references and the guide's real subject labels. In prepend preserve the shared subject_definitions, summary and retention_analysis, then open detailed_description: for the segment timeline. Use the actual provided reference mappings; do not invent reference assets. Include recurring character voice identities.";
  const sharedMode = "T2VA (FL2VA model, no new reference images): begin prepend with integrated_multimodal_description: then the art direction, world and character descriptions. Do not invent image alignment instructions or reference placeholders.";
  const expectedSystem = "PRODUCTION MODE: use the plain-text output envelope at the end of this system prompt. "
    + "The native guide below determines shot content, not the outer response format.\n\n"
    + H3_GUIDE_REF2VA + "\n\n" + H3_PRODUCTION_RULES + "\n\n" + refMode
    + "\nReturn the production envelope only: <<<PREPEND>>> through <<<END>>>.";
  const expectedUser = [
    "Write the complete ordered production plan for the following brief.",
    "Mode: Ref2VA.",
    "Requested episode: 5 seconds. Exactly 1 clips. Every generated clip: 124 frames at 24 fps (5.167 seconds). Final story beat at approximately 5.000 seconds within the final clip; hold an intentional ending until that clip ends.",
    "",
    `EPISODE BRIEF:\n${REF_BRIEF}`,
    "",
    "OUTPUT: exactly 1 <<<CLIP>>> blocks between <<<PROMPTS>>> and <<<APPEND>>>. Begin <<<PREPEND>>> and finish <<<END>>>.",
  ].join("\n");
  assert.equal(prepared.system, expectedSystem);
  assert.equal(prepared.user, expectedUser);
  assert.equal(prepared.systemPromptSha256, sha(expectedSystem));
  assert.equal(prepared.nativeGuideSha256, H3_GUIDE_REF2VA_SHA256);
  assert.equal(prepared.guideNode, 47);
  assert.equal(prepared.expectedSegments, 1);
  assert.equal(prepared.frames, 124);
  assert.equal(prepared.durationSeconds, 124 / 24);

  for (const mode of ["t2va", "i2va", "fl2va", "l2va"] as const) {
    const shared = prepareSuperPromptRequest({ mode, brief: "A quiet empty station as rain falls at night. No people appear.", seconds: 10, frames: 243 });
    const expectedSharedSystem = "PRODUCTION MODE: use the plain-text output envelope at the end of this system prompt. "
      + "The native guide below determines shot content, not the outer response format.\n\n"
      + H3_GUIDE_T2VA + "\n\n" + H3_PRODUCTION_RULES + "\n\n" + sharedMode
      + "\nReturn the production envelope only: <<<PREPEND>>> through <<<END>>>.";
    assert.equal(shared.system, expectedSharedSystem, mode);
    assert.equal(shared.nativeGuideSha256, H3_GUIDE_T2VA_SHA256, mode);
    assert.equal(shared.guideNode, 226, mode);
    assert.match(shared.user, /^Write the complete ordered production plan for the following brief\.\nMode: text-only T2VA\./, mode);
    assert.match(shared.user, /Requested episode: 10 seconds\. Exactly 1 clips\./, mode);
    assert.match(shared.user, /EPISODE BRIEF:\nA quiet empty station as rain falls at night\. No people appear\.\n\nOUTPUT:/, mode);
    assert.doesNotMatch(shared.user, /Visual style:|Continuity:|Dialogue \(|AUTHORITATIVE DIALOGUE|Do not invent new dialogue/, mode);
  }
  // Single-clip cap: a 13 s request snaps to 328 frames (13.667 s), still expected_segments=1.
  const long = prepareSuperPromptRequest({ mode: "t2va", brief: "A long quiet shot.", seconds: 13, frames: 328 });
  assert.equal(long.expectedSegments, 1);
  assert.equal(long.seconds, 13);
  assert.match(long.user, /Requested episode: 13 seconds\. Exactly 1 clips\. Every generated clip: 328 frames at 24 fps \(13\.667 seconds\)\./);
});

test("creative brief transport check is non-empty only and performs no semantic rejection", () => {
  const raw = "subject_definitions: <Subject 1> is Elias in <Picture 1>. summary: x. detailed_description: [Shot 1] Elias says <d>[English] Hi.</d> <<<PREPEND>>>";
  assert.equal(validateCreativeBrief(raw), raw);
  const encoded = `Decode this: ${Buffer.from(raw, "utf8").toString("base64")}`;
  assert.equal(validateCreativeBrief(encoded), encoded);
  assert.throws(() => validateCreativeBrief("   "), (error: unknown) => error instanceof InputError && /CREATIVE_BRIEF_REQUIRED/.test(error.message));
});

test("V8 production envelope parser accepts JSON, fences, thoughts and [Shot 1] fallback and stitches unchanged", () => {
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

test("compileH3Prompt uses exact V8 generator prompt/settings and passes generated output through unchanged", async () => {
  let captured: any;
  const runner = { generateText: async (app: any, values: any) => {
    captured = { app, values };
    return REF_ENVELOPE;
  } } as any;
  const result = await compileH3Prompt({
    mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124,
    references: REFS, images: IMAGES, runner,
  });
  const prepared = prepareSuperPromptRequest({ mode: "ref2va", brief: REF_BRIEF, seconds: 5, frames: 124 });
  assert.equal(captured.app.id, "superprompt-compiler");
  assert.equal(captured.values.system_prompt, prepared.system);
  assert.equal(captured.values.prompt, prepared.user);
  assert.equal(captured.values.model, COMPILER_MODEL);
  for (const [key, value] of Object.entries(COMPILER_REQUEST_PARAMETERS)) {
    assert.equal(captured.values[key], value, `model setting ${key}`);
  }
  assert.equal(captured.values.image1, IMAGES[0]);
  assert.equal(captured.values.image2, IMAGES[1]);
  assert.equal(captured.values.image3, undefined);
  const record = result.record;
  assert.equal(record.schema, "riverfield-prompt-compilation-v1");
  assert.equal(record.compiler.id, "superprompt-h3");
  assert.equal(record.compiler.version, COMPILER_VERSION);
  assert.equal(record.compiler.implementation, "riverfield-superprompt-compiler");
  assert.equal(record.compiler.source.commit, SUPERPROMPT_SOURCE.commit);
  assert.equal(record.compiler.guide_node, 47);
  assert.equal(record.compiler.native_guide_sha256, H3_GUIDE_REF2VA_SHA256);
  assert.equal(record.compiler.system_prompt_sha256, prepared.systemPromptSha256);
  assert.equal(record.compiler.production_rules_sha256, H3_PRODUCTION_RULES_SHA256);
  assert.equal(record.compiler.output_format_sha256, H3_OUTPUT_FORMAT_SHA256);
  assert.equal(record.model.id, COMPILER_MODEL);
  assert.equal(record.model.backend, "comfyui-prompt-enhancer-graph");
  assert.deepEqual(record.model.request_parameters, COMPILER_REQUEST_PARAMETERS);
  assert.equal(record.brief, REF_BRIEF);
  assert.equal(record.brief_sha256, sha(REF_BRIEF));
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
  assert.equal(record.timeline.expected_segments, 1);
  assert.equal(record.compiler_version, COMPILER_VERSION);
  assert.equal(record.compiler_model, COMPILER_MODEL);
  assert.equal(record.compile_ms >= 0, true);
  assert.equal("normalization" in record, false, "no normalization field is produced");
  assert.equal("validation" in record, false, "no semantic validation field is produced");
  assert.equal(result.prompt, stitchProductionPrompt(parseProductionEnvelope(REF_ENVELOPE, 1)));

  // Non-ref modes select guide node 226 and never pass reference images to the generator, even if
  // images metadata were supplied by a caller.
  let shared: any;
  const sharedResult = await compileH3Prompt({
    mode: "fl2va", brief: "A quiet empty station at night.", seconds: 10, frames: 243,
    references: [], images: [], runner: { generateText: async (app: any, values: any) => { shared = values; return REF_ENVELOPE; } } as any,
  });
  assert.equal(shared.system_prompt, prepareSuperPromptRequest({ mode: "fl2va", brief: "A quiet empty station at night.", seconds: 10, frames: 243 }).system);
  assert.equal(shared.image1, undefined);
  assert.equal(sharedResult.record.compiler.guide_node, 226);
  assert.equal(sharedResult.record.compiler.native_guide_sha256, H3_GUIDE_T2VA_SHA256);
});

test("compileH3Prompt performs no semantic validation, normalization, guard or repair on generated output", async () => {
  // Deliberately "bad" conditioning by old semantic rules: missing required sections, unpunctured
  // <d> line, no overall_soundscape, no non_diegetic_music, no speaker anchor, invented dialogue.
  const raw = [
    "<<<PREPEND>>>",
    "prepend text only",
    "<<<PROMPTS>>>",
    "<<<CLIP>>>",
    "[Shot 1] Someone whispers <d>[English] Unpunctuated invented line</d>",
    "<<<APPEND>>>",
    "append text only",
    "<<<END>>>",
  ].join("\n");
  const runner = { generateText: async () => raw } as any;
  const result = await compileH3Prompt({
    mode: "t2va", brief: "A quiet empty room. No people appear and nobody speaks.", seconds: 2, frames: 56,
    references: [], images: [], runner,
  });
  const expected = "prepend text only, [Shot 1] Someone whispers <d>[English] Unpunctuated invented line</d>, append text only";
  assert.equal(result.prompt, expected, "the generated envelope is stitched and passed through byte-for-byte");
  assert.equal(result.record.compiled_prompt, expected);
  assert.equal(result.record.raw_output, raw);
  assert.equal(result.record.brief, "A quiet empty room. No people appear and nobody speaks.");
});

test("compileH3Prompt fails only on technical protocol, transport, empty output or model errors", async () => {
  const base = { mode: "ref2va" as const, brief: REF_BRIEF, seconds: 5, frames: 124, references: REFS, images: IMAGES };
  await assert.rejects(() => compileH3Prompt({ ...base, runner: { generateText: async () => { throw new Error("backend down"); } } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_FAILED" && /No video inference was started/.test(error.message));
  await assert.rejects(() => compileH3Prompt({ ...base, runner: { generateText: async () => "   " } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID" && /empty response/.test(error.message));
  await assert.rejects(() => compileH3Prompt({ ...base, runner: { generateText: async () => "<<<PREPEND>>> broken" } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID");
  await assert.rejects(() => compileH3Prompt({ ...base, images: IMAGES.slice(0, 1), runner: { generateText: async () => REF_ENVELOPE } as any }),
    (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_FAILED" && /out of sync/.test(error.message));
  const aborted = new AbortController(); aborted.abort(new Error("canceled"));
  await assert.rejects(() => compileH3Prompt({ ...base, signal: aborted.signal,
    runner: { generateText: async (_a: any, _v: any, signal: AbortSignal) => { signal.throwIfAborted(); return REF_ENVELOPE; } } as any }),
    /canceled/);
});

test("compiler registry applies V8 SuperPrompt only to H3 video apps and describes manual GUI direct prompts", () => {
  const { apps } = loadRegistry(process.cwd());
  const byId = new Map(apps.map((app) => [app.id, app]));
  for (const id of ["h3-ref2va-riverflash", "h3-fl2va-riverflash", "h3-dwd-ultraframe", "h3-dwd-t2v", "h3-dwd-i2v", "h3-dwd-flf2v", "h3-dwd-director"]) {
    const contract = promptCompilerContractForApp(byId.get(id)!);
    assert.equal(contract.required, true, id);
    assert.equal(contract.kind, "creative_brief", id);
    assert.equal(contract.compiler_id, "superprompt-h3", id);
    assert.equal(contract.compiler_ready, true, id);
    assert.equal(contract.manual_input_role, "direct_prompt", id);
    assert.match(contract.guidance, /V8 SuperPrompt/, id);
    assert.match(contract.guidance, /passed through unchanged/, id);
    assert.match(contract.guidance, /No semantic validation/, id);
    assert.match(contract.guidance, /direct generated H3 prompt/, id);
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
  assert.equal(h3CompilerMode("h3-ref2va-riverflash", {}), "ref2va");
  assert.equal(h3CompilerMode("h3-dwd-ultraframe", { image1: "x" }), "ref2va");
  assert.equal(h3CompilerMode("h3-dwd-ultraframe", {}), "t2va");
  assert.equal(h3CompilerMode("h3-fl2va-riverflash", {}), "t2va");
  assert.equal(h3CompilerMode("h3-fl2va-riverflash", { first_frame: "x" }), "i2va");
  assert.equal(h3CompilerMode("h3-fl2va-riverflash", { last_frame: "x" }), "l2va");
  assert.equal(h3CompilerMode("h3-fl2va-riverflash", { first_frame: "x", last_frame: "y" }), "fl2va");
  assert.equal(h3CompilerMode("h3-dwd-t2v", {}), "t2va");
  assert.equal(h3CompilerMode("h3-dwd-i2v", {}), "i2va");
  assert.equal(h3CompilerMode("h3-dwd-flf2v", {}), "fl2va");
  assert.deepEqual(h3CompilerFrames(byId.get("h3-ref2va-riverflash")!, { duration: 5 }), { seconds: 5, frames: 124 });
  assert.deepEqual(h3CompilerFrames(byId.get("h3-fl2va-riverflash")!, {}), { seconds: 10, frames: 243 });
  // First/last frames are endpoint conditioning, not compiler reference images.
  const fl2 = byId.get("h3-fl2va-riverflash")!;
  assert.deepEqual(h3CompilerReferences(fl2, { first_frame: { bytes: new Uint8Array([1]) }, last_frame: { bytes: new Uint8Array([2]) } }), []);
  assert.equal(promptCompilerDiscovery().h3_superprompt.compiler_id, "superprompt-h3");
  assert.match(promptCompilerDiscovery().contracts["h3-video"], /V8 SuperPrompt/);
});

// ---------------------------------------------------------------------------
// Multi-segment SuperPrompt production (V8 episode arithmetic)
// ---------------------------------------------------------------------------

const PRODUCTION_BRIEF = "Elias returns across a rainy mountain region over four segments and quietly says in English, \"I thought I would never come back.\"";
const FOUR_CLIP_ENVELOPE = [
  "<<<PREPEND>>>",
  "subject_definitions: <Subject 1> is Elias. summary: a four-segment return. retention_analysis: <Subject 1>: fully_preserved. detailed_description: hand-painted animation in cool rainy blue and warm amber.",
  "<<<PROMPTS>>>",
  "<<<CLIP>>>",
  "[Shot 1] Segment one: rain falls on the wet platform as <Subject 1> waits.",
  "<<<CLIP>>>",
  "[Shot 1] Segment two: Elias boards the slow train as the rain eases.",
  "<<<CLIP>>>",
  "[Shot 1] Segment three: mountains pass the window in quiet silence.",
  "<<<CLIP>>>",
  "[Shot 1] Segment four: Elias steps onto the platform at last.",
  "<<<APPEND>>>",
  "overall_soundscape: Steady gentle rain on the canopy fading to a warm interior hush.",
  "non_diegetic_music: A single restrained piano motive across the four segments.",
  "<<<END>>>",
].join("\n");

test("h3ProductionPlan derives the authoritative segment count with exact V8 arithmetic", () => {
  const app = { id: "h3-fl2va-riverflash" } as any;
  // 60 s total at 15 s segments: 362-frame clips, 4 segments, final beat 14.750 s into the last clip.
  const plan = h3ProductionPlan(app, { duration: 60, segment_duration: 15 });
  assert.equal(plan.requestedTotalSeconds, 60);
  assert.equal(plan.segmentCount, 4);
  assert.equal(plan.segmentFrames, 362);
  assert.equal(plan.segmentDurationSeconds, 362 / 24);
  assert.equal(plan.finalClipRemainingSeconds, 60 - 3 * (362 / 24));
  assert.equal(plan.assembledFrames, 1448);
  assert.equal(plan.assembledSeconds, 1448 / 24);
  // A client-supplied segment_count must agree with the derivation; the server stays authoritative.
  assert.throws(() => h3ProductionPlan(app, { duration: 60, segment_duration: 15, segment_count: 3 }), /derived by Riverfield/);
  assert.equal(h3ProductionPlan(app, { duration: 60, segment_duration: 15, segment_count: 4 }).segmentCount, 4);
  // A total that fits inside one segment stays one segment (V8 caps a single clip).
  const single = h3ProductionPlan(app, { duration: 10, segment_duration: 15 });
  assert.equal(single.segmentCount, 1);
  assert.equal(single.segmentFrames, 362);
  assert.equal(single.episodeSeconds, 10);
  // The V8 formula itself: n = (episode_seconds * 24 + frame_count - 1) // frame_count.
  assert.equal(superPromptEpisodePlan(60, 362).segmentCount, 4);
  assert.equal(superPromptEpisodePlan(10, 243).segmentCount, 1);
  assert.throws(() => superPromptEpisodePlan(60.5, 362), /integer episode duration/);
});

test("prepareSuperPromptProductionRequest builds the exact V8 episode prompt for the whole production", () => {
  const prepared = prepareSuperPromptProductionRequest({ mode: "t2va", brief: PRODUCTION_BRIEF, episodeSeconds: 60, segmentFrames: 362 });
  assert.equal(prepared.expectedSegments, 4);
  assert.equal(prepared.guideNode, 226);
  assert.equal(prepared.episodeSeconds, 60);
  assert.equal(prepared.frames, 362);
  assert.match(prepared.system, /^PRODUCTION MODE: use the plain-text output envelope/);
  assert.ok(prepared.user.startsWith("Write the complete ordered production plan for the following brief.\nMode: text-only T2VA.\n"));
  assert.match(prepared.user, /Requested episode: 60 seconds\. Exactly 4 clips\. Every generated clip: 362 frames at 24 fps \(15\.083 seconds\)\. Final story beat at approximately 14\.750 seconds within the final clip; hold an intentional ending until that clip ends\./);
  assert.ok(prepared.user.includes(`EPISODE BRIEF:\n${PRODUCTION_BRIEF}`));
  assert.match(prepared.user, /OUTPUT: exactly 4 <<<CLIP>>> blocks between <<<PROMPTS>>> and <<<APPEND>>>\. Begin <<<PREPEND>>> and finish <<<END>>>\./);
  const ref = prepareSuperPromptProductionRequest({ mode: "ref2va", brief: PRODUCTION_BRIEF, episodeSeconds: 60, segmentFrames: 362 });
  assert.equal(ref.guideNode, 47);
  assert.ok(ref.user.includes("Mode: Ref2VA."));
  // One segment keeps the exact legacy single-clip episode wording.
  const one = prepareSuperPromptProductionRequest({ mode: "t2va", brief: "A short clip.", episodeSeconds: 5, segmentFrames: 124 });
  assert.equal(one.expectedSegments, 1);
  assert.match(one.user, /Requested episode: 5 seconds\. Exactly 1 clips\./);
});

test("SimplePromptBatcher semantics wrap every ordered clip with the same prepend/append", () => {
  const envelope = parseProductionEnvelope(FOUR_CLIP_ENVELOPE, 4);
  const stitched = stitchSegmentPrompts(envelope);
  assert.equal(stitched.length, 4);
  for (const [index, prompt] of stitched.entries()) {
    assert.ok(prompt.startsWith(`${envelope.prepend}, `), `segment ${index + 1} keeps the shared prepend`);
    assert.ok(prompt.endsWith(`, ${envelope.append}`), `segment ${index + 1} keeps the shared append`);
    assert.ok(prompt.includes(envelope.prompts[index]), `segment ${index + 1} carries its own clip in order`);
  }
  // The legacy single-clip stitch is unchanged and identical to the first segment stitch.
  const single = parseProductionEnvelope(REF_ENVELOPE, 1);
  assert.equal(stitchProductionPrompt(single), stitchSegmentPrompts(single)[0]);
});

test("the SuperDirector pipeline separates episode planning from native prompt writing", async () => {
  const directorCalls: string[] = [];
  const generatorCalls: Array<{ system: string; user: string }> = [];
  let generatorIndex = 0;
  const runner = { generateText: async (_app: any, values: any) => {
    if (values.system_prompt === SUPER_DIRECTOR_SYSTEM_PROMPT) {
      directorCalls.push(String(values.prompt));
      return SUPER_DIRECTOR_OUTPUT;
    }
    generatorCalls.push({ system: String(values.system_prompt), user: String(values.prompt) });
    return NATIVE_PROMPTS[generatorIndex++];
  } } as any;
  const result = await compileH3Prompt({
    mode: "t2va", brief: PRODUCTION_BRIEF, seconds: 60, frames: 362,
    references: [], images: [], runner,
    production: { episodeSeconds: 60, segmentFrames: 362, segmentCount: 4, segmentRequestedSeconds: 15 },
  });
  // Stage 1 — the SuperDirector receives the complete brief and the production configuration, once.
  assert.equal(directorCalls.length, 1, "exactly one SuperDirector generation");
  assert.ok(directorCalls[0].includes(PRODUCTION_BRIEF), "the full creative brief reached the SuperDirector");
  assert.match(directorCalls[0], /Total production duration: 60 seconds\./);
  assert.match(directorCalls[0], /Segment duration: 15 seconds\. Segment count: 4/);
  // Stages 2+3 — each combined brief goes to one independent Prompt Generator generation with the
  // authoritative, completely unchanged original system prompt, preceded by the segment's own
  // effective clip duration as simple factual information (never the episode total).
  assert.equal(generatorCalls.length, 4, "one independent Prompt Generator generation per segment");
  const plan = parseSuperDirectorOutput(SUPER_DIRECTOR_OUTPUT, 4);
  const effectiveSeconds = (362 / 24).toFixed(6);
  assert.equal(effectiveSeconds, "15.083333");
  for (const [index, call] of generatorCalls.entries()) {
    assert.equal(call.system, H3_ORIGINAL_SYSTEM_PROMPT_SHARED, "the authoritative system prompt, byte-for-byte");
    const combined = stitchBriefsBatched(plan.sharedContext, [plan.segmentBriefs[index]])[0];
    assert.ok(call.user.startsWith(`Target video duration: ${effectiveSeconds} seconds.\n\n`),
      `segment ${index + 1}: the user input carries the segment's own effective clip duration`);
    assert.ok(!call.user.includes("Target video duration: 60"),
      `segment ${index + 1}: the full episode duration is never the target duration`);
    assert.equal(call.user, `Target video duration: ${effectiveSeconds} seconds.\n\n${combined}`,
      `SimplePromptBatcher combines the identical shared context with segment ${index + 1}`);
    assert.ok(call.user.includes(plan.segmentBriefs[index]));
  }
  // The native prompts are passed through verbatim — no envelope, no stitching, no rewriting.
  assert.deepEqual(result.prompts, NATIVE_PROMPTS);
  assert.equal(result.prompt, NATIVE_PROMPTS[0], "the first native prompt stays the compatibility prompt");
  const record = result.record;
  assert.equal(record.pipeline, "superdirector-batcher-prompt-generator");
  assert.equal(record.super_director!.shared_context, plan.sharedContext);
  assert.deepEqual(record.super_director!.segment_briefs, plan.segmentBriefs);
  assert.equal(record.super_director!.raw_output, SUPER_DIRECTOR_OUTPUT);
  assert.equal(record.prompt_generator!.calls, 4);
  assert.equal(record.prompt_generator!.system_prompt_sha256, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256);
  for (const [index, segment] of record.prompt_generator!.segments.entries()) {
    assert.equal(segment.compiled_prompt, NATIVE_PROMPTS[index]);
    assert.equal(segment.compiled_prompt_sha256, sha(NATIVE_PROMPTS[index]));
    // The combined-brief hash stays the exact SimplePromptBatcher output (shared context +
    // ", " + segment brief); the generator-input hash covers the factual duration line too.
    const combined = stitchBriefsBatched(plan.sharedContext, [plan.segmentBriefs[index]])[0];
    assert.equal(segment.combined_brief_sha256, sha(combined));
    assert.equal(segment.generator_input_sha256, sha(generatorCalls[index].user));
  }
  assert.equal(record.compiled_prompts!.length, 4);
  assert.equal(record.raw_output, NATIVE_PROMPTS[0], "the raw output recorded is the one that produced the compatibility prompt");
  assert.equal(record.envelope, undefined, "the production pipeline has no episode envelope");
  assert.equal(record.segments!.length, 4);
  assert.equal(record.segments![0].requested_segment_seconds, 15);
  assert.equal(record.segments![0].planned_frames, 362);
  assert.equal(record.segments![0].prompt_sha256, sha(NATIVE_PROMPTS[0]));
  assert.equal(record.timeline.expected_segments, 4);
  assert.equal(record.timeline.clip_count, 4);
  assert.equal(record.timeline.requested_seconds, 60);
  assert.equal(record.timeline.frame_count, 362);
  assert.equal(record.timeline.assembled_frame_count, 1448);
  assert.equal(record.compiled_prompt_sha256, sha(NATIVE_PROMPTS[0]));
  assert.equal("validation" in record, false, "no semantic validation field is produced");
  assert.equal("normalization" in record, false, "no normalization field is produced");

  // A structurally invalid SuperDirector output is a technical failure before any generator call.
  let generatorCalls2 = 0;
  await assert.rejects(() => compileH3Prompt({
    mode: "t2va", brief: PRODUCTION_BRIEF, seconds: 60, frames: 362, references: [], images: [],
    runner: { generateText: async (_app: any, values: any) => {
      if (values.system_prompt === SUPER_DIRECTOR_SYSTEM_PROMPT) return SUPER_DIRECTOR_OUTPUT.split("<<<SEGMENT 4>>>")[0];
      generatorCalls2 += 1;
      return NATIVE_PROMPTS[0];
    } } as any,
    production: { episodeSeconds: 60, segmentFrames: 362, segmentCount: 4 },
  }), (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID");
  assert.equal(generatorCalls2, 0, "no generator call happens for a structurally invalid SuperDirector output");

  // An empty Prompt Generator response is technical; a generator failure is PROMPT_COMPILER_FAILED.
  await assert.rejects(() => compileH3Prompt({
    mode: "t2va", brief: PRODUCTION_BRIEF, seconds: 60, frames: 362, references: [], images: [],
    runner: { generateText: async (_app: any, values: any) => {
      if (values.system_prompt === SUPER_DIRECTOR_SYSTEM_PROMPT) return SUPER_DIRECTOR_OUTPUT;
      return "   ";
    } } as any,
    production: { episodeSeconds: 60, segmentFrames: 362, segmentCount: 4 },
  }), (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_INVALID");
  await assert.rejects(() => compileH3Prompt({
    mode: "t2va", brief: PRODUCTION_BRIEF, seconds: 60, frames: 362, references: [], images: [],
    runner: { generateText: async (_app: any, values: any) => {
      if (values.system_prompt === SUPER_DIRECTOR_SYSTEM_PROMPT) return SUPER_DIRECTOR_OUTPUT;
      throw new Error("backend down");
    } } as any,
    production: { episodeSeconds: 60, segmentFrames: 362, segmentCount: 4 },
  }), (error: unknown) => error instanceof PromptCompilationError && error.code === "PROMPT_COMPILER_FAILED" && /No video inference was started/.test(error.message));

  // Large productions scale only the SuperDirector transport budget (V8 max 32768); the Prompt
  // Generator keeps the unchanged V8 configuration.
  let capturedDirector: any;
  const eight = Array.from({ length: 8 }, (_, i) => `<<<SEGMENT ${i + 1}>>>\nSegment ${i + 1} local events.`).join("\n");
  const scaled = await compileH3Prompt({
    mode: "t2va", brief: "A long production.", seconds: 120, frames: 362, references: [], images: [],
    runner: { generateText: async (_app: any, values: any) => {
      if (values.system_prompt === SUPER_DIRECTOR_SYSTEM_PROMPT) {
        capturedDirector = values;
        return `<<<SHARED CONTEXT>>>\nshared direction\n${eight}`;
      }
      return "integrated_multimodal_description: [Shot 1] Native prompt.";
    } } as any,
    production: { episodeSeconds: 120, segmentFrames: 362, segmentCount: 8 },
  });
  assert.equal(capturedDirector.max_length, 16384);
  assert.equal(scaled.record.super_director!.max_output_tokens, 16384);
  assert.equal(scaled.record.model.max_output_tokens, 8192);
  assert.equal(scaled.record.model.request_parameters.temperature, COMPILER_REQUEST_PARAMETERS.temperature);
  assert.equal(scaled.prompts.length, 8);
});

test("the SuperDirector system prompt enforces the storyteller production rules", () => {
  // The shared creative context is exclusively permanent, production-wide elements.
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("EXCLUSIVELY the permanent production-wide elements"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("recurring main characters"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("common ambient sound and musical style"));
  // Temporary characters, scene-specific props/locations, future revelations, emotional
  // progression, future-tied music cues and camera choreography stay out of the shared context.
  for (const forbidden of [
    "temporary or scene-specific characters",
    "belongs only in that segment's brief",
    "scene-specific props",
    "locations that are only relevant to particular scenes",
    "future narrative events and revelations",
    "character emotional progression across the episode",
    "musical cues tied to future events",
    "camera choreography or shot design",
  ]) assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes(forbidden), forbidden);
  // Local briefs: ordinary self-contained storytelling with explicit dialogue-or-silence.
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("ordinary, clear and self-contained description"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("silent with respect to human voices"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("write the actual plausible dialogue explicitly"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("never merely describe that a conversation occurs"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("nothing in the text may suggest or encourage conversation in it"));
  // Literal-interpretation hazards and camera choreography are forbidden in the briefs.
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("interpret literally"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("Avoid unnecessary camera choreography"));
  // Native H3 content stays the exclusive responsibility of the original Prompt Generator.
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("exclusively responsible for the native H3 prompt"));
  assert.ok(SUPER_DIRECTOR_SYSTEM_PROMPT.includes("You are a storyteller, not a native video prompt writer"));
});

test("the authoritative original system prompts are embedded byte-for-byte and immutable", () => {
  // The supplied files, verbatim: never rewrite, extend, summarize, merge or modify them.
  assert.equal(H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SHA256, "ef6663680b21a4cdb5e54b46c5ed334ce6b041b6b4851fe482dcd79cf9f82167");
  assert.equal(H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256, "f5958e565e2851db0ecb3ebab7249fe5eb51f6edb30799943b8da8a793a7c1ff");
  assert.equal(sha(H3_ORIGINAL_SYSTEM_PROMPT_REF2VA), H3_ORIGINAL_SYSTEM_PROMPT_REF2VA_SHA256);
  assert.equal(sha(H3_ORIGINAL_SYSTEM_PROMPT_SHARED), H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256);
  assert.ok(H3_ORIGINAL_SYSTEM_PROMPT_REF2VA.startsWith("ref2va minimax h3 sytem prompt:\n\n"));
  assert.ok(H3_ORIGINAL_SYSTEM_PROMPT_SHARED.startsWith("fl2va et t2v et i2v minimax h3 sytem prompt:\n\n"));
  // The native-prompt contract: respond only by the prompt nothing else.
  assert.ok(H3_ORIGINAL_SYSTEM_PROMPT_REF2VA.includes("respond only by the prompt nothing else"));
  assert.ok(H3_ORIGINAL_SYSTEM_PROMPT_SHARED.includes("respond only by the prompt nothing else"));
  assert.ok(H3_ORIGINAL_SYSTEM_PROMPT_REF2VA.includes("subject_definitions"));
  assert.ok(H3_ORIGINAL_SYSTEM_PROMPT_SHARED.includes("integrated_multimodal_description"));
});

test("the SuperDirector parser and the SimplePromptBatcher brief combination are exact and technical", () => {
  const plan = parseSuperDirectorOutput(SUPER_DIRECTOR_OUTPUT, 4);
  assert.ok(plan.sharedContext.startsWith("Hand-painted animated short"));
  assert.equal(plan.segmentBriefs.length, 4);
  assert.ok(plan.segmentBriefs[0].startsWith("Segment one:"));
  // Multi-line briefs flatten to one batcher item (the V8 node treats one prompt per line).
  const parsed = parseSuperDirectorOutput("<<<SHARED CONTEXT>>>\nshared\n<<<SEGMENT 1>>>\nline one\nline two\n<<<SEGMENT 2>>>\nbrief two", 2);
  assert.equal(parsed.segmentBriefs[0], "line one line two");
  // Structural failures are the only failures.
  assert.throws(() => parseSuperDirectorOutput("no markers at all", 4), /SuperDirector output/);
  assert.throws(() => parseSuperDirectorOutput(SUPER_DIRECTOR_OUTPUT, 3), /expected 3/);
  assert.throws(() => parseSuperDirectorOutput(`junk line
${SUPER_DIRECTOR_OUTPUT}`, 4), /content before/);
  assert.throws(() => parseSuperDirectorOutput("<<<SHARED CONTEXT>>>\nshared\n<<<SEGMENT 1>>>\n<<<SEGMENT 2>>>\nbrief two", 2), /segment 1 brief is empty/);
  // The batcher combines the identical shared context with each brief: prepend + ", " + prompt.
  assert.deepEqual(stitchBriefsBatched("shared context", ["brief one", "brief two"]),
    ["shared context, brief one", "shared context, brief two"]);
  assert.deepEqual(stitchBriefsBatched("", ["brief one"]), ["brief one"]);
});

// ---------------------------------------------------------------------------
// Explicit SimplePromptBatcher production (manual inputs, SuperDirector bypass)
// ---------------------------------------------------------------------------

test("only the native RiverFlash H3 apps expose the explicit SimplePromptBatcher inputs", () => {
  const { apps } = loadRegistry(process.cwd());
  const byId = new Map(apps.map((app) => [app.id, app]));
  for (const id of ["h3-ref2va-riverflash", "h3-fl2va-riverflash"])
    assert.equal(h3ExplicitBatcherAvailable(byId.get(id)!), true, id);
  for (const id of ["h3-dwd-t2v", "h3-dwd-i2v", "h3-dwd-flf2v", "h3-dwd-director", "h3-dwd-ultraframe", "h3-piflow-t2v"])
    assert.equal(h3ExplicitBatcherAvailable(byId.get(id)!), false, id);
});

test("the explicit batcher combination follows the original SimplePromptBatcher node semantics", () => {
  // The identical shared prepend and optional append wrap every ordered scene brief.
  assert.deepEqual(
    stitchExplicitBatcherPrompts("Shared prepend", ["Scene one", "Scene two", "Scene three"], "Shared append"),
    ["Shared prepend, Scene one, Shared append", "Shared prepend, Scene two, Shared append", "Shared prepend, Scene three, Shared append"]);
  // Absent parts drop cleanly — no stray separators.
  assert.deepEqual(stitchExplicitBatcherPrompts("Shared prepend", ["Scene one", "Scene two"]),
    ["Shared prepend, Scene one", "Shared prepend, Scene two"]);
  assert.deepEqual(stitchExplicitBatcherPrompts("", ["Scene one"], "Shared append"), ["Scene one, Shared append"]);
  // Parts are trimmed; the automatic SuperDirector pipeline combination stays untouched.
  assert.deepEqual(stitchExplicitBatcherPrompts(" P ", [" B "], " A "), ["P, B, A"]);
});

test("the explicit batcher briefs field parses one brief per line and drops empty lines", () => {
  assert.deepEqual(parseBatchBriefs(" first brief\r\nsecond brief\n\n   third brief  \n"), ["first brief", "second brief", "third brief"]);
  assert.deepEqual(parseBatchBriefs(""), []);
  assert.deepEqual(parseBatchBriefs("\n \n"), []);
});

test("the explicit batcher compilation bypasses the SuperDirector and compiles each brief independently", async () => {
  const generatorCalls: Array<{ system: string; user: string; model: unknown }> = [];
  let index = 0;
  const runner = { generateText: async (_app: any, values: any) => {
    generatorCalls.push({ system: String(values.system_prompt), user: String(values.prompt), model: values.model });
    return NATIVE_PROMPTS[index++];
  } } as any;
  const { prompts, record } = await compileExplicitBatcher({
    mode: "t2va", prepend: "The storm above the platform.",
    briefs: ["Brief one", "Brief two", "Brief three", "Brief four"],
    segmentFrames: 362, references: [], images: [],
  }, runner);
  // Exactly four independent Prompt Generator generations — no SuperDirector generation at all.
  assert.equal(generatorCalls.length, 4);
  assert.ok(generatorCalls.every((call) => call.system === H3_ORIGINAL_SYSTEM_PROMPT_SHARED),
    "the authoritative unchanged shared system prompt is used verbatim");
  assert.ok(generatorCalls.every((call) => call.model === COMPILER_MODEL));
  for (const call of generatorCalls) {
    // The deployed duration line and the original batcher combination lead each combined brief.
    assert.match(call.user, /^Target video duration: 15\.083333 seconds\.\n\nThe storm above the platform\., /);
  }
  assert.ok(generatorCalls[0].user.endsWith("The storm above the platform., Brief one"));
  assert.deepEqual(prompts, NATIVE_PROMPTS);
  // Technical evidence only: exact inputs, authoritative hashes and per-segment timings.
  assert.equal(record.schema, "riverfield-prompt-compilation-v1");
  assert.equal(record.pipeline, "explicit-batcher-prompt-generator");
  assert.equal(record.prompt_generator.calls, 4);
  assert.equal(record.prompt_generator.system_prompt_sha256, H3_ORIGINAL_SYSTEM_PROMPT_SHARED_SHA256);
  assert.equal(record.explicit_batcher.brief_count, 4);
  assert.equal(record.explicit_batcher.segment_frames, 362);
  assert.equal(record.explicit_batcher.duration_line, "Target video duration: 15.083333 seconds.");
  assert.equal(record.compiled_prompt_sha256s.length, 4);
  assert.ok(record.timing.model_call_ms >= 0);
});

test("the explicit batcher compilation keeps technical checks only", async () => {
  const base = { mode: "t2va" as const, prepend: "P", segmentFrames: 362, references: [], images: [] };
  const emptyRunner = { generateText: async () => "   " } as any;
  await assert.rejects(() => compileExplicitBatcher({ ...base, briefs: ["B1"] }, emptyRunner), PromptCompilationError);
  const noBriefsRunner = { generateText: async () => "x" } as any;
  await assert.rejects(() => compileExplicitBatcher({ ...base, briefs: [] }, noBriefsRunner),
    /at least one non-empty ordered scene brief/);
  const failingRunner = { generateText: async () => { throw new Error("backend down"); } } as any;
  await assert.rejects(() => compileExplicitBatcher({ ...base, briefs: ["B1"] }, failingRunner), PromptCompilationError);
});
