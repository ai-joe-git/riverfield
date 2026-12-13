import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildOutlinePrompt, extractJson, parseOutline, STUDIO_WRITER_SYSTEM, StudioWriter } from "../server/studio-writer.ts";
import { planActs, scaffoldScenes } from "../server/studio-plan.ts";
import type { StudioIdentityCast } from "../server/studio-types.ts";

const cast: StudioIdentityCast[] = [
  { key: "SHELDON", name: "Sheldon Cooper", source: "character-library", description: "Sheldon", recurring: true },
  { key: "LEONARD", name: "Leonard Hofstadter", source: "character-library", description: "Leonard", recurring: true },
];

const context = {
  brief: "Create a hilarious 30-second episode of The Big Bang Theory.",
  title: "The Big Bang Theory", franchise: "The Big Bang Theory", cast,
  scaffold: planActs(30), chunk: { act: 1, from: 1, to: 2 }, actTitle: "Act I", actPurpose: "land the joke",
  language: "English", tone: "sharp comedy", audience: "general", style: "sitcom", previous: "", secondsPerScene: 15,
};

const JSON_SCENES = JSON.stringify({
  title: "The Roommate Agreement",
  logline: "Sheldon rewrites the roommate agreement over a burnt dinner.",
  actTitle: "The Clause",
  scenes: [
    {
      title: "The Burnt Dinner", location: "Sheldon and Leonard's apartment", characters: ["SHELDON", "LEONARD"],
      synopsis: "Sheldon discovers Leonard has eaten his dinner.", action: "Sheldon opens the fridge and finds his labelled container empty.",
      seconds: 15,
      soundscape: "Fridge hum and a fork scraping a plate.", music: "N/A",
      beats: [
        { description: "Sheldon opens the fridge; the shelf is empty.", camera: "wide, slow push in" },
        { description: "Leonard freezes with a fork halfway to his mouth.", camera: "reaction close-up", speaker: "LEONARD", line: "It was in the communal zone." },
        { description: "Sheldon holds up the empty container.", camera: "insert", speaker: "SHELDON", line: "There is no communal zone!" },
      ],
    },
    {
      title: "The New Clause", location: "Sheldon and Leonard's apartment", characters: ["SHELDON", "LEONARD"],
      synopsis: "Sheldon adds a clause and Leonard signs it with a smirk.", action: "Sheldon types while Leonard signs the agreement.",
      seconds: 15,
      soundscape: "Keyboard clicks and a pen on paper.", music: "N/A",
      beats: [
        { description: "Sheldon types a new clause into a laptop.", camera: "over-the-shoulder" },
        { description: "Leonard signs without reading.", camera: "close-up on the signature", speaker: "LEONARD", line: "Whatever you say." },
        { description: "Sheldon smiles, victorious.", camera: "slow zoom on Sheldon", speaker: "SHELDON", line: "Bazinga." },
      ],
    },
  ],
});

test("the writer contract returns strict JSON and keeps exact dialogue", () => {
  const prompt = buildOutlinePrompt(context as never);
  assert.match(prompt, /exactly 2 scenes/);
  assert.match(prompt, /SHELDON = Sheldon Cooper/);
  assert.match(prompt, /Return the JSON object now/);

  const parsed = parseOutline("```json\n" + JSON_SCENES + "\n```", { castKeys: ["SHELDON", "LEONARD"], fallbackSeconds: 15 });
  assert.equal(parsed.title, "The Roommate Agreement");
  assert.equal(parsed.scenes.length, 2);
  assert.deepEqual(parsed.scenes[0].dialogue.map((line) => line.speaker), ["LEONARD", "SHELDON"]);
  assert.equal(parsed.scenes[0].dialogue[0].line, "It was in the communal zone.");
  assert.equal(parsed.scenes[1].dialogue.at(-1)!.speaker, "SHELDON");
  assert.equal(parsed.scenes[0].shots.length, 3);
});

test("a machine in the cast is framed as itself, never as an off-screen voice", () => {
  const machine = {
    brief: "Cartman argues with the self-checkout scanner.",
    title: "Machine", cast: [
      { key: "ERIC_CARTMAN", name: "Eric Cartman", source: "character-library" as const, description: "Cartman", recurring: true },
      { key: "SELF_CHECKOUT_SCANNER", name: "Self-Checkout Scanner", source: "production-asset" as const,
        description: "A supermarket self-checkout terminal with a lit green screen and a pixel face.", blockId: "lb-character-self-checkout-scanner", recurring: true },
    ],
    scaffold: planActs(30), chunk: { act: 1, from: 1, to: 1 }, actTitle: "Act I", actPurpose: "land the joke",
    language: "English", tone: "sharp comedy", audience: "general", style: "paper cutout", previous: "",
    secondsPerScene: 15, shotContract: true, locations: ["King Soopers self-checkout lane, South Park"],
  };
  const prompt = buildOutlinePrompt(machine as never);
  assert.match(prompt, /SELF_CHECKOUT_SCANNER = Self-Checkout Scanner — A supermarket self-checkout terminal/);
  assert.match(prompt, /speaks as itself in its own beat/);
  assert.doesNotMatch(prompt, /voice: 'scanner'/);
  assert.match(prompt, /REUSABLE LOCATIONS .*King Soopers self-checkout lane, South Park/);
});

test("trailing commas and smart quotes are repaired before parsing", () => {
  const value = extractJson('Here you go: {"title": “X”, "scenes": [{"a": 1},],} thanks') as Record<string, unknown>;
  assert.equal(value.title, "X");
  assert.ok(Array.isArray(value.scenes));
});

test("a failed writer propagates the runtime failure and never fabricates a screenplay", async () => {
  let calls = 0;
  const writer = new StudioWriter(async () => { calls += 1; throw new Error("model unavailable"); });
  const scaffold = planActs(30);
  await assert.rejects(() => writer.writeEpisode({
    brief: context.brief, title: context.title, franchise: context.franchise, cast,
    scaffold, scaffoldScenes: scaffoldScenes(scaffold, { productionSlug: "the-big-bang-theory" }),
    actInfo: (act) => scaffold.acts[act - 1] ?? { title: "Act", purpose: "advance" },
    language: "English", tone: "comedy", audience: "general", style: "sitcom",
  }), /STUDIO_WRITER_FAILED: no validated screenplay/);
  assert.equal(calls, 2, "two bounded retries for the single 30-second act");
});

test("a paused or missing backend aborts the writer immediately instead of retrying or inventing scenes", async () => {
  let calls = 0;
  const writer = new StudioWriter(async () => {
    calls += 1;
    throw new Error("STUDIO_PAUSED: the Studio was paused; no further intelligence task or checkpoint transition is allowed.");
  });
  const scaffold = planActs(30);
  await assert.rejects(() => writer.writeEpisode({
    brief: context.brief, title: context.title, cast, scaffold,
    scaffoldScenes: scaffoldScenes(scaffold, { productionSlug: "the-big-bang-theory" }),
    actInfo: (act) => scaffold.acts[act - 1] ?? { title: "Act", purpose: "advance" },
    language: "English", tone: "comedy", audience: "general", style: "sitcom",
  }), /STUDIO_PAUSED/);
  assert.equal(calls, 1, "a control-plane failure is not retried");
});

test("the writer retries once with the parse error and then succeeds", async () => {
  let calls = 0;
  const writer = new StudioWriter(async () => {
    calls += 1;
    return calls === 1 ? "not json" : JSON_SCENES;
  });
  const scaffold = planActs(30);
  const result = await writer.writeEpisode({
    brief: context.brief, title: context.title, cast, scaffold,
    scaffoldScenes: scaffoldScenes(scaffold, { productionSlug: "the-big-bang-theory" }),
    actInfo: (act) => scaffold.acts[act - 1] ?? { title: "Act", purpose: "advance" },
    language: "English", tone: "comedy", audience: "general", style: "sitcom",
  });
  assert.equal(calls, 2);
  assert.equal(result.scenes[0].title, "The Burnt Dinner");
});

test("the installed studio-writer manifest carries the exact system prompts", () => {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), "apps", "studio-writer", "app.json"), "utf8"));
  const mode = manifest.inputs.find((input: { id: string }) => input.id === "mode");
  const systems = Object.fromEntries(mode.options.map((option: { value: string; sets: Array<{ value: string }> }) => [option.value, option.sets[0].value]));
  assert.deepEqual(systems, STUDIO_WRITER_SYSTEM);
});

test("the writer emits structured canonical prop bindings and drops unknown keys", () => {
  const text = JSON.stringify({ title: "T", scenes: [{ title: "S", location: "Room", environment: "LANTERN_ROOM",
    characters: ["SHELDON"], props: ["FUSE_CARTRIDGE", "NOT_A_PROP"], synopsis: "x", action: "y", seconds: 10,
    beats: [{ description: "The fuse is inserted.", camera: "insert" }] }] });
  const parsed = parseOutline(text, { castKeys: ["SHELDON"], propKeys: ["FUSE_CARTRIDGE"], fallbackSeconds: 10 });
  assert.deepEqual(parsed.scenes[0].propIds, ["FUSE_CARTRIDGE"]);
  assert.equal(parsed.scenes[0].environmentKey, "LANTERN_ROOM");
});

test("an incomplete screenplay is a blocking failure, never padded with placeholder scenes", async () => {
  const one = JSON.parse(JSON_SCENES);
  one.scenes = one.scenes.slice(0, 1);
  const writer = new StudioWriter(async () => JSON.stringify(one));
  const scaffold = planActs(30);
  await assert.rejects(() => writer.writeEpisode({
    brief: context.brief, title: context.title, cast, scaffold,
    scaffoldScenes: scaffoldScenes(scaffold, { productionSlug: "the-big-bang-theory" }),
    actInfo: (act) => scaffold.acts[act - 1] ?? { title: "Act", purpose: "advance" },
    language: "English", tone: "comedy", audience: "general", style: "sitcom",
  }), /STUDIO_WRITER_FAILED|STUDIO_WRITER_INCOMPLETE/);
});
