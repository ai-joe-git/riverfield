import assert from "node:assert/strict";
import { test } from "node:test";
import { loadRegistry } from "../server/registry.ts";
import { MAX_WRITER_CHUNK, WRITER_MODES, verifyWriterAssembly, writerChunk, writerModes, writerSystemPrompt } from "../server/prompt-writer.ts";
import { createHash } from "node:crypto";
import { reviewPlan } from "../server/review-plan.ts";
import { H3DirectorForMode } from "../server/h3-plan.ts";
import { plainBatchValues } from "../server/director-request.ts";

const { apps } = loadRegistry(process.cwd());
const byId = (id: string) => apps.find((app) => app.id === id)!;

test("the writer contract is the enhancer's own system prompt, per mode", () => {
  const writer = byId("prompt-enhancer");
  assert.deepEqual(writerModes(writer), [...WRITER_MODES]);
  const ref2va = writerSystemPrompt(writer, "ref2va")!;
  assert.equal(ref2va.mode, "ref2va");
  assert.match(ref2va.system, /subject_definitions/);
  assert.match(ref2va.system, /retention_analysis/);
  assert.match(ref2va.system, /<Picture N>/);
  const fl2va = writerSystemPrompt(writer, "fl2va")!;
  assert.match(fl2va.system, /Video Prompt Writing Guide/);
  assert.notEqual(ref2va.system, fl2va.system);
  assert.equal(writerSystemPrompt(writer, "nope"), null);
  assert.equal(writerSystemPrompt(byId("h3-piflow-director"), "fl2va"), null, "only the writer app carries the presets");
});

test("review plans are systematic when quick and complete when deep", () => {
  const quick = reviewPlan({ seconds: 12.25 });
  assert.equal(quick.depth, "quick");
  assert.equal(quick.frames.length, 3);
  assert.ok(quick.frames.every((s) => s > 0 && s < 12.25));
  assert.ok(quick.checklist.some((line) => /soundtrack|audio/i.test(line)));
  const deep = reviewPlan({ seconds: 12.25, depth: "deep" });
  assert.equal(deep.depth, "deep");
  assert.equal(deep.frames.length, 9);
  assert.ok(deep.checklist.length > quick.checklist.length);
  assert.ok(deep.checklist.some((line) => /reference/i.test(line)));
  // An unknown duration still yields the contract, with no invented timestamps.
  const unknown = reviewPlan({ depth: "quick" });
  assert.deepEqual(unknown.frames, []);
  assert.equal(unknown.seconds, null);
});

test("automation routes both conditioning modes to the pi-H3 DWD Director", () => {
  assert.equal(H3DirectorForMode.fl2va, "h3-piflow-director");
  assert.equal(H3DirectorForMode.ref2va, "h3-piflow-director");
});

test("a plain batch run writes its own prompts unless the caller restates the enhancer", () => {
  const saved = { production_id: "suite-404", prompt_enhancer: true, flex_mode: "fl2va", segment_windows: "{}" };
  // Nothing supplied: the plan's audited value must not switch the inline writer back on.
  assert.equal("prompt_enhancer" in plainBatchValues(saved, {}, {}), false);
  // An explicit choice is kept in both directions.
  assert.equal(plainBatchValues(saved, { prompt_enhancer: false }, { prompt_enhancer: false }).prompt_enhancer, false);
  assert.equal(plainBatchValues(saved, { prompt_enhancer: true }, { prompt_enhancer: true }).prompt_enhancer, true);
  // Everything else the plan carries still wins.
  const merged = plainBatchValues(saved, { render_profile: "build" }, {});
  assert.equal(merged.production_id, "suite-404");
  assert.equal(merged.flex_mode, "fl2va");
  assert.equal(merged.render_profile, "build");
});

test("prompt_writer chunks are bounded and reassemble byte-for-byte with a verifiable hash", () => {
  const writer = byId("prompt-enhancer");
  const guide = writerSystemPrompt(writer, "t2va")!.system;
  assert.ok(guide.length > 8000, "the guide is large enough to need more than one chunk");
  let offset = 0;
  const pieces: string[] = [];
  const hashes = new Set<string>();
  for (let guard = 0; guard < 100; guard += 1) {
    const chunk = writerChunk("t2va", guide, offset, 1500);
    assert.ok(chunk.limit <= MAX_WRITER_CHUNK);
    assert.ok(chunk.text.length <= MAX_WRITER_CHUNK);
    assert.equal(chunk.sha256.length, 64);
    hashes.add(chunk.sha256);
    pieces.push(chunk.text);
    if (chunk.next_offset === null) break;
    assert.ok(chunk.next_offset > chunk.offset, "the cursor always advances");
    offset = chunk.next_offset;
  }
  assert.equal(pieces.join(""), guide);
  assert.equal(hashes.size, 1, "every chunk names the same complete guide");
  const assembled = pieces.join("");
  const verified = verifyWriterAssembly(guide, { length: assembled.length, sha256: createHash("sha256").update(assembled).digest("hex") });
  assert.equal(verified.verified, true);
  const short = verifyWriterAssembly(guide, { length: assembled.length - 1 });
  assert.equal(short.verified, false);
  assert.match(short.problems[0], /does not match/);
  // A caller asking for more than the safe bound still gets a bounded chunk.
  const capped = writerChunk("t2va", guide, 0, 8000);
  assert.equal(capped.limit, MAX_WRITER_CHUNK);
});
