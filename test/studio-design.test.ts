import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProductionDesign, fallbackDesign, detectDialogueFree, designBrief, entityKindFrom, isPlaceholderIdentity, settingMatchesLocation } from "../server/studio-design.ts";

const BRIEF = `Create an original standalone 60-second cinematic science-fiction short film titled THE LAST LIGHT. A miniature maintenance robot discovers a dying seedling inside an abandoned orbital greenhouse. One consistent hero robot: small rounded ivory ceramic and worn brushed-metal body, two expressive cyan optical eyes, articulated three-finger hands, one small amber battery indicator. One consistent tiny green seedling in a transparent cylindrical planter. One coherent orbital greenhouse location with a large observation window, dormant plant benches and an accessible solar-powered charging dock. No spoken dialogue, storytelling through expressive physical acting, native synchronized sound design. Premium photorealistic science-fiction cinematography, tactile practical miniature aesthetics, warm amber versus cold blue, subtle film grain.`;

test("dialogue-free commissions are detected", () => {
  assert.equal(detectDialogueFree(BRIEF), true);
  assert.equal(detectDialogueFree("A 30-second comedy episode with two friends arguing."), false);
});

test("the design parser keeps entity kinds, descriptions, zones and constraints", () => {
  const design = parseProductionDesign(JSON.stringify({
    style: "Photorealistic near-future orbital greenhouse, tactile miniature, amber against cold blue, subtle grain, 35mm lens language.",
    entities: [
      { key: "ROBO_1", label: "ROBO-1", kind: "robot", description: "Small rounded ivory ceramic robot with worn brushed-metal panels, two cyan optical eyes, three-finger hands, amber battery indicator." },
      { key: "SEEDLING", label: "SEEDLING", kind: "plant", description: "Tiny green seedling in a transparent cylindrical planter." },
      { key: "N_A", label: "N/A", kind: "human", description: "should disappear" },
    ],
    settings: [{ key: "ORBITAL_GREENHOUSE", label: "Orbital Greenhouse", description: "Abandoned orbital greenhouse with a large observation window, dormant benches and a charging dock.", zones: ["Main Bay", "Main Bench", "Observation Window"] }],
    props: [{ key: "PLANTER", label: "Transparent cylindrical planter", description: "Clear cylinder with a metal base." }],
    constraints: ["no spoken dialogue", "no narration"],
  }), BRIEF, "The Last Light");
  assert.match(design.style, /Photorealistic/);
  assert.equal(design.entities.length, 2);
  assert.equal(design.entities[0].kind, "robot");
  assert.equal(design.entities[1].kind, "plant");
  assert.ok(!design.entities.some((entity) => entity.key === "N_A"));
  assert.deepEqual(design.settings[0].zones, ["Main Bay", "Main Bench", "Observation Window"]);
  assert.equal(design.props[0].key, "PLANTER");
  assert.equal(design.dialogueFree, true);
});

test("the deterministic fallback lifts the commission's own details instead of boilerplate", () => {
  const design = fallbackDesign(BRIEF, "The Last Light");
  assert.match(design.style, /science-fiction|photorealistic|grain|amber/i);
  assert.ok(design.entities.some((entity) => entity.kind === "robot" && /ivory|ceramic|cyan/i.test(entity.description)));
  assert.ok(design.entities.some((entity) => entity.kind === "plant" && /seedling/i.test(entity.description)));
  assert.equal(design.settings[0].key, "ORBITAL_GREENHOUSE");
  assert.equal(design.dialogueFree, true);
  assert.ok(design.constraints.includes("no spoken dialogue"));
});

test("invalid JSON never becomes a generic identity", () => {
  const design = parseProductionDesign("not json at all", BRIEF, "The Last Light");
  assert.ok(design.entities.length >= 2);
  assert.ok(design.style.length > 40);
  assert.doesNotMatch(design.style, /^live-action cinematic, natural lighting, 16:9$/);
});

test("placeholders and non-human kinds are classified", () => {
  for (const value of ["N/A", "N A", "N_A", "none", "TBD", "UNKNOWN", "SILENCE", "SFX", "AMBIENT"]) assert.equal(isPlaceholderIdentity(value), true, value);
  assert.equal(isPlaceholderIdentity("ROBO-1"), false);
  assert.equal(entityKindFrom("", "A small maintenance robot", "ivory ceramic"), "robot");
  assert.equal(entityKindFrom("", "A tiny seedling", "green leaves"), "plant");
  assert.equal(entityKindFrom("", "A tired pilot", "grey flight suit"), "human");
});

test("the design brief handed to the writer carries style, entities and constraints", () => {
  const design = fallbackDesign(BRIEF, "The Last Light");
  const brief = designBrief(design);
  assert.match(brief, /STYLE:/);
  assert.match(brief, /ENTITIES:/);
  assert.match(brief, /DIALOGUE: none/i);
  assert.match(brief, /no spoken dialogue/i);
});


test("one environment owns its areas, camera positions stay inside it", () => {
  const greenhouse = { label: "Orbital Greenhouse", zones: ["Main Bay", "Main Bench", "Observation Window"] };
  assert.equal(settingMatchesLocation(greenhouse, "Orbital Greenhouse Main Bay"), true);
  assert.equal(settingMatchesLocation(greenhouse, "Orbital Greenhouse Main Bench"), true);
  assert.equal(settingMatchesLocation(greenhouse, "Orbital Greenhouse Observation Window"), true);
  assert.equal(settingMatchesLocation(greenhouse, "Maintenedock 1.45"), false);
});
