import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PACING_MARKER_START } from "../server/pacing.ts";
import { LOCKED_BLOCK_MARKER_START } from "../server/locked-blocks.ts";
import { segmentRewriteBrief } from "../server/director-brief.ts";

// The native H3 writer prompts must stay the pure guide the reference workflow uses. The
// Riverfield pacing and locked-block appendices contradicted Ref2VA's subject_definitions and
// are now injected in the user brief / applied after the rewrite instead of the system prompt.
const APP = "apps/prompt-enhancer/app.json";
const GRAPHS = [
  "apps/h3-piflow-director/workflow.api.json",
  "apps/h3-studio-director-flash/workflow.api.json",
  "apps/pika-studio-director/workflow.api.json",
  "apps/studio-director/workflow.api.json",
];

function assertPure(file: string, where: string, text: unknown) {
  assert.equal(typeof text, "string", `${file} ${where}: missing prompt value`);
  assert.ok((text as string).length > 1000, `${file} ${where}: the native guide is missing`);
  assert.ok(!(text as string).includes(PACING_MARKER_START), `${file} ${where}: the pacing appendix must not be in the system prompt`);
  assert.ok(!(text as string).includes(LOCKED_BLOCK_MARKER_START), `${file} ${where}: the locked-block appendix must not be in the system prompt`);
}

test("every prompt-enhancer mode carries the pure native guide", () => {
  const app = JSON.parse(readFileSync(APP, "utf8"));
  const mode = app.inputs.find((input: any) => input.id === "prompt_mode");
  assert.ok(mode && mode.options.length >= 5, "prompt-enhancer exposes its writer modes");
  for (const option of mode.options) {
    const value = option.sets?.find((set: any) => set.node === "sys" && set.field === "value")?.value;
    assertPure(APP, option.value, value);
    if (option.value === "ref2va") assert.match(value, /Full-Reference Mode/);
    else assert.match(value, /Video Prompt Writing Guide/);
  }
});

test("every Director inline writer carries the pure native guide", () => {
  let prompts = 0;
  for (const file of GRAPHS) {
    const graph = JSON.parse(readFileSync(file, "utf8"));
    for (const [name, node] of Object.entries<any>(graph)) {
      if (!/^(sys|enh_sys[a-z_]*)$/i.test(name)) continue;
      const value = node?.inputs?.value;
      if (value === undefined) continue; // the mode selector (`enh_sys_switch`) has no prompt text
      assertPure(file, name, value);
      prompts += 1;
    }
  }
  assert.ok(prompts >= 6, `expected the H3 writer prompts, found ${prompts}`);
});

test("pacing is injected in the user brief, not the system prompt", () => {
  const brief = segmentRewriteBrief({
    appName: "h3-piflow-director", index: 1, total: 2, timing: "5.17 s", frames: 124,
    draft: "Cartman speaks.", context: "", references: "",
  });
  assert.match(brief, /PACING for this window/);
  assert.match(brief, /no slow motion/);
});
