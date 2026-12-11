import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOutline, buildOutlinePrompt } from "../server/studio-writer.ts";
import { fallbackDesign } from "../server/studio-design.ts";

const scene = {
  title: "The Cold Awakening",
  location: "Orbital Greenhouse Main Bay",
  characters: ["ROBO-1", "N/A"],
  synopsis: "Robo-1 finds the seedling.",
  action: "Robo-1 shuffles to the planter.",
  seconds: 10,
  soundscape: "Servo chirps and ventilation.",
  music: "N/A",
  beats: [
    { description: "The robot looks at the planter.", speaker: "ROBO-1", line: "beep" },
    { description: "The room hums.", speaker: "N/A", line: "N/A" },
  ],
};

test("dialogue aliases map to the canonical cast and placeholders never become cast", () => {
  const parsed = parseOutline(JSON.stringify({ scenes: [scene] }), { castKeys: ["ROBO_1", "SEEDLING"], fallbackSeconds: 10 });
  assert.deepEqual(parsed.scenes[0].characters, ["ROBO_1"]);
  assert.ok(parsed.scenes[0].dialogue.every((line) => line.speaker === "ROBO_1"));
  assert.ok(!parsed.scenes[0].characters.some((key) => /^N[ _/]?A$/i.test(key)));
  assert.ok(parsed.scenes[0].dialogue.every((line) => line.speaker !== "N_A" && line.speaker !== "N/A"));
});

test("a dialogue-free outline drops every speaker and line", () => {
  const parsed = parseOutline(JSON.stringify({ scenes: [scene] }), { castKeys: ["ROBO_1", "SEEDLING"], fallbackSeconds: 10, dialogueFree: true });
  assert.deepEqual(parsed.scenes[0].dialogue, []);
  assert.ok((parsed.scenes[0].shots ?? []).every((shot) => !shot.speaker && !(shot.dialogue?.length)));
  assert.deepEqual(parsed.scenes[0].characters, ["ROBO_1"]);
});

test("the silent writer prompt forbids speakers and carries the design", () => {
  const design = fallbackDesign("A robot and a seedling in an orbital greenhouse. No spoken dialogue.", "The Last Light");
  const prompt = buildOutlinePrompt({
    brief: "A robot and a seedling in an orbital greenhouse. No spoken dialogue.",
    title: "The Last Light", cast: [{ key: "ROBO_1", name: "ROBO-1", description: "ivory robot", recurring: true, source: "design" }],
    scaffold: { writerChunks: [], acts: [], secondsPerScene: 10 } as never,
    chunk: { act: 1, from: 1, to: 2 }, actTitle: "Act I", actPurpose: "begin",
    language: "English", tone: "", audience: "", style: design.style, previous: "", secondsPerScene: 10,
    design, dialogueFree: true,
  });
  assert.match(prompt, /DIALOGUE: none/i);
  assert.match(prompt, /speaker is null/i);
  assert.match(prompt, /Never write a speaker/i);
  assert.match(prompt, /ivory robot|ROBO_1/i);
});
