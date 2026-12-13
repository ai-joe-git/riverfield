import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { applyInputs, resolveValues, type Values } from "../server/runner.ts";
import {
  IMAGE_TEXT_BRANCHES, imageTextBranch, imageTextEnabled, imageTextOutput, imageTextPrompt, sanitizeImageText,
  resolveGraphText, rewireImageTextBranch, toggleRequested,
} from "../server/image-text-branches.ts";

const apps = loadRegistry(repoRoot()).apps;

function prepared(appId: string) {
  const app = apps.find((row) => row.id === appId)!;
  assert.ok(app?.workflowPath, `${appId} has no workflow`);
  const graph = JSON.parse(readFileSync(app.workflowPath, "utf8")) as Record<string, any>;
  const values: Values = Object.fromEntries(app.inputs.filter((input) => input.default !== undefined).map((input) => [input.id, input.default]));
  for (const input of app.inputs) {
    if (values[input.id] !== undefined) continue;
    if (input.type === "image") values[input.id] = { bytes: new Uint8Array([1, 2, 3]), name: `${input.id}.png`, type: "image/png" };
    else if (input.type === "toggle") values[input.id] = false;
    else if (input.options?.length) values[input.id] = input.options[0].value;
    else if (input.type === "number") values[input.id] = 1;
    else values[input.id] = "A quiet test scene with a red chair.";
  }
  if (app.inputs.some((input) => input.id === "prompt")) values.prompt = "A quiet test scene with a red chair.";
  if (app.inputs.some((input) => input.id === "description")) values.description = "A short coffee shop ambience.";
  applyInputs(app, resolveValues(app, values), { json: graph, setInput: (node, field, value) => { graph[node].inputs[field] = value; } }, () => "asset");
  return { app, graph, values };
}

test("every migrated image/audio family exposes its exact prompt chain", () => {
  assert.deepEqual(Object.keys(IMAGE_TEXT_BRANCHES).sort(), [
    "create-image", "h3-image", "h3-image-edit", "h3-image-edit-minimax", "moss-image", "moss-turbo",
    "moss-turbo-jib-mix", "qwen-image-2-1", "sfx", "style-reference", "styles",
  ]);
  for (const id of Object.keys(IMAGE_TEXT_BRANCHES)) {
    const branch = imageTextBranch(id)!;
    const { graph, values } = prepared(id);
    const prompt = imageTextPrompt(graph, branch);
    assert.ok(prompt.user.trim(), `${id} has an empty user message`);
    if (branch.system) assert.ok(prompt.system.trim(), `${id} has an empty explicit system prompt`);
    assert.equal(graph[branch.ar].class_type.includes("TextGenerate"), true, `${id} AR node`);
    const authored = String(values.prompt ?? values.description ?? values.instruction ?? values.style ?? "");
    assert.equal(prompt.user.includes(authored), true, `${id} did not preserve the authored prompt`);
  }
});

test("every family rewires the diffusion consumer and removes its autoregressive branch", () => {
  for (const id of Object.keys(IMAGE_TEXT_BRANCHES)) {
    const branch = imageTextBranch(id)!;
    const { graph } = prepared(id);
    const before = Object.keys(graph).length;
    const { removed } = rewireImageTextBranch(graph, branch, "A FINAL EXPANDED PROMPT");
    assert.equal(graph[branch.ar], undefined, `${id} kept its AR node`);
    assert.equal(graph[branch.consumer.node].inputs[branch.consumer.field], "A FINAL EXPANDED PROMPT", `${id} consumer`);
    assert.equal(removed.length, branch.branchNodes.length, `${id} did not remove every branch node`);
    assert.equal(graph[branch.toggle.node], undefined, `${id} kept its toggle primitive`);
    // The diffusion model and sampler must stay untouched.
    const classes = Object.values(graph).map((node) => node.class_type);
    assert.ok(classes.some((cls) => /Sampler|Guider/.test(String(cls))), `${id} lost its sampler`);
    assert.ok(before > Object.keys(graph).length, `${id} did not shrink`);
  }
});

test("JSON branches extract only the caption and reject missing or invalid output", () => {
  const h3 = imageTextBranch("h3-image")!;
  assert.equal(imageTextOutput(h3, '{"expanded_caption":"A red chair.","aspect_ratio":"1:1"}'), "A red chair.");
  assert.match(String((() => { try { imageTextOutput(h3, '{"aspect_ratio":"1:1"}'); } catch (error) { return (error as Error).message; } })()), /no expanded_caption/);
  assert.match(String((() => { try { imageTextOutput(h3, "not json"); } catch (error) { return (error as Error).message; } })()), /JSON object/);
  const moss = imageTextBranch("moss-image")!;
  assert.equal(imageTextOutput(moss, " A finished image caption. "), "A finished image caption.");
  assert.throws(() => imageTextOutput(moss, "Here is the caption: a chair."), /preamble|conversational|code fence/);
  assert.throws(() => imageTextOutput(moss, "Done. The two additions have been applied to every view."), /conversational/);
});

test("family gates need both the master image flag and the family flag", () => {
  assert.equal(imageTextEnabled("h3-image", { RIVERFIELD_HALOGEN_IMAGE: "1", RIVERFIELD_HALOGEN_IMAGE_H3: "0" }), false);
  assert.equal(imageTextEnabled("h3-image", { RIVERFIELD_HALOGEN_IMAGE: "0", RIVERFIELD_HALOGEN_IMAGE_H3: "1" }), false);
  assert.equal(imageTextEnabled("h3-image", { RIVERFIELD_HALOGEN_IMAGE: "1", RIVERFIELD_HALOGEN_IMAGE_H3: "1" }), true);
  assert.equal(imageTextEnabled("unknown", { RIVERFIELD_HALOGEN_IMAGE: "1" }), false);
  assert.equal(imageTextEnabled("h3-image", { RIVERFIELD_HALOGEN: "0", RIVERFIELD_HALOGEN_IMAGE: "1", RIVERFIELD_HALOGEN_IMAGE_H3: "1" }), false);
  assert.equal(imageTextEnabled("h3-image", {}), true);
  assert.equal(imageTextEnabled("h3-image-edit", {}), false);
  assert.equal(imageTextEnabled("moss-turbo", {}), true);
  assert.equal(imageTextEnabled("moss-image", {}), false);
  assert.equal(imageTextEnabled("create-image", {}), true);
});

test("headings, labels and Markdown wrappers are removed before diffusion conditioning", () => {
  assert.equal(sanitizeImageText("# Caption\nA quiet room with a red chair."), "A quiet room with a red chair.");
  assert.equal(sanitizeImageText("**Prompt:** A quiet room with a red chair."), "A quiet room with a red chair.");
  assert.equal(sanitizeImageText("```text\nA quiet room with a red chair.\n```"), "A quiet room with a red chair.");
  assert.equal(sanitizeImageText("**A quiet room with a red chair.**"), "A quiet room with a red chair.");
  assert.equal(sanitizeImageText("# Caption\n## Another heading\nA room."), "A room.");
  assert.throws(() => sanitizeImageText("A room.\n## Heading inside the prompt\nMore."), /Markdown heading/);
  assert.throws(() => sanitizeImageText("A room.\n```js\ncode\n```"), /code fence|heading/);
});

test("the app toggle is read from booleans, strings and numbers", () => {
  const branch = imageTextBranch("h3-image")!;
  assert.equal(toggleRequested({ expand: true }, branch), true);
  assert.equal(toggleRequested({ expand: "true" }, branch), true);
  assert.equal(toggleRequested({ expand: 1 }, branch), true);
  assert.equal(toggleRequested({ expand: false }, branch), false);
  assert.equal(toggleRequested({}, branch), false);
});

test("a prompt chain with a cycle or a missing node is rejected", () => {
  assert.throws(() => resolveGraphText({ a: { class_type: "PreviewAny", inputs: { source: ["b", 0] } }, b: { class_type: "PreviewAny", inputs: { source: ["a", 0] } } }, ["a", 0]), /cycle/);
  assert.throws(() => resolveGraphText({}, ["missing", 0]), /missing node/);
});

test("ordered reference inputs and the diffusion conditioning media links are preserved", () => {
  const edit = imageTextBranch("h3-image-edit")!;
  assert.deepEqual(edit.media, ["image", "image_2", "image_3", "image_4", "image_5", "image_6", "image_7", "image_8", "image_9"]);
  const minimax = imageTextBranch("h3-image-edit-minimax")!;
  assert.deepEqual(minimax.media?.slice(0, 3), ["image", "image_2", "image_3"]);
  const { graph } = prepared("h3-image-edit");
  const mediaBefore = { ...(graph["9"].inputs as Record<string, unknown>) };
  rewireImageTextBranch(graph, edit, "FINAL EDIT PROMPT");
  assert.equal(graph["9"].inputs.prompt, "FINAL EDIT PROMPT");
  for (const key of Object.keys(mediaBefore)) if (key.startsWith("images.")) assert.deepEqual(graph["9"].inputs[key], mediaBefore[key]);
});
