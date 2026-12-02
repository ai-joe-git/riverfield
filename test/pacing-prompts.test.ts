import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PACING_MARKER_START, pacingBlock } from "../server/pacing.ts";
import { LOCKED_BLOCK_MARKER_START, lockedBlockPrompt } from "../server/locked-blocks.ts";

// The manifests carry literal system prompts, so server/pacing.ts cannot reach them at runtime.
// These checks are the guard rail: any writer prompt that lacks the current generated block, or
// carries a stale copy, fails the suite instead of silently shipping slow-motion prompts.
const block = pacingBlock();
const locked = lockedBlockPrompt();
const APP = "apps/prompt-enhancer/app.json";
const GRAPHS = [
  "apps/h3-piflow-director/workflow.api.json",
  "apps/h3-studio-director-flash/workflow.api.json",
  "apps/pika-studio-director/workflow.api.json",
  "apps/studio-director/workflow.api.json",
];

function assertCarries(file: string, where: string, text: string) {
  const marker = text.split(PACING_MARKER_START).length - 1;
  assert.equal(marker, 1, `${file} ${where}: expected exactly one generated pacing block, found ${marker}`);
  assert.ok(text.includes(block), `${file} ${where}: pacing block is stale. Run scripts/apply-pacing-prompts.ts`);
  const lockedMarker = text.split(LOCKED_BLOCK_MARKER_START).length - 1;
  assert.equal(lockedMarker, 1, `${file} ${where}: expected exactly one locked-block contract, found ${lockedMarker}`);
  assert.ok(text.includes(locked), `${file} ${where}: locked-block contract is stale. Run scripts/apply-pacing-prompts.ts`);
  assert.ok(text.indexOf("<!-- /RIVERFIELD PACING -->") < text.indexOf(LOCKED_BLOCK_MARKER_START), `${file} ${where}: the locked-block contract follows pacing`);
  assert.ok(text.trimEnd().endsWith("<!-- /RIVERFIELD LOCKED BLOCKS -->"), `${file} ${where}: the contract must close the system prompt`);
}

test("every prompt-enhancer mode carries the pacing directive", () => {
  const app = JSON.parse(readFileSync(APP, "utf8"));
  const mode = app.inputs.find((input: any) => input.id === "prompt_mode");
  assert.ok(mode && mode.options.length >= 5, "prompt-enhancer exposes its writer modes");
  for (const option of mode.options) {
    const value = option.sets?.find((set: any) => set.node === "sys" && set.field === "value")?.value;
    assert.equal(typeof value, "string", `${option.value}: missing sys prompt`);
    assertCarries(APP, option.value, value);
  }
});

test("every Director inline writer carries the pacing directive", () => {
  let prompts = 0;
  for (const file of GRAPHS) {
    const graph = JSON.parse(readFileSync(file, "utf8"));
    for (const [name, node] of Object.entries<any>(graph)) {
      if (!/^(sys|enh_sys[a-z_]*)$/i.test(name)) continue;
      const value = node?.inputs?.value;
      if (value === undefined) continue; // the mode selector (`enh_sys_switch`) has no prompt text
      assert.equal(typeof value, "string", `${file} ${name}: missing prompt value`);
      assertCarries(file, name, value);
      prompts += 1;
    }
  }
  assert.ok(prompts >= 6, `expected the H3 writer prompts, found ${prompts}`);
});

test("the directive is appended without losing the original writer instructions", () => {
  const app = JSON.parse(readFileSync(APP, "utf8"));
  const option = app.inputs.find((input: any) => input.id === "prompt_mode").options[0];
  const value: string = option.sets.find((set: any) => set.node === "sys").value;
  assert.match(value, /Video Prompt Writing Guide/, "the native H3 guide survives");
  assert.match(value, /integrated_multimodal_description/, "the required prompt sections survive");
});
