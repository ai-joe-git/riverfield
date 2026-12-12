import { test } from "node:test";
import assert from "node:assert/strict";
import { declaresOriginalProduction, resolveCast, resolveFranchise, type CharacterLibrary } from "../server/studio-identity.ts";

// The exact brief persisted by Integration Test #003 (studio-the-midnight-signal-mxk34svo).
const IT003_BRIEF = `Commission a brand-new original 60-second standalone cinematic short film THE MIDNIGHT SIGNAL, not a sequel or adaptation of any existing production. This is a visual story about trust. Two miniature companions are stranded inside a remote mountain lighthouse during a snowstorm. A small maintenance robot named PIP-9 and a real red squirrel named RUST work together to restore the beacon. Scene 1 (20 seconds): PIP-9 and RUST are both visibly present in the lantern room when the rotating beacon goes dark; PIP-9 discovers a disconnected red ceramic fuse cartridge near the control panel while RUST anxiously watches the snow outside. Scene 2 (20 seconds): PIP-9 and RUST cooperate to carry the same red ceramic fuse cartridge to the control panel, RUST steadying it with its forepaws while PIP-9 pushes it into the socket. Scene 3 (20 seconds): with PIP-9 and RUST both visible beside the control panel and the inserted fuse cartridge, the beacon powers up, illuminating the snow; the two companions sit together beside the circular window watching the light sweep the mountains. Complete the story naturally in about 60 seconds through deliberate visual beats, reaction shots, physical action, camera movements and sound design, without padding. Production design: premium photorealistic practical miniature cinematography, cold slate-blue winter light contrasted with warm tungsten amber, tactile weathered surfaces, subtle film grain. PIP-9 is a palm-sized non-human robot with a smooth spherical matte ivory ceramic body, two distinct round electric-blue optical eyes, three short articulated dark metal legs, two delicate three-finger mechanical arms and a single vertical orange stripe on its front. No humanoid head or torso. RUST is a real small red squirrel, copper-red fur, cream belly, black eyes, pointed tufted ears and a very large bushy tail, quadrupedal, natural animal anatomy and behavior. The recurring prop is a short cylindrical vivid red ceramic fuse cartridge with silver metal endcaps and one narrow white band. All scenes take place inside the SAME dry mountain lighthouse lantern room: circular stone walls, curved panoramic glass window with a snowy mountain vista, central rotating brass beacon, dark slate-blue metal control panel with one cylindrical fuse socket, low wooden bench. No additional independent sets. Both PIP-9 and RUST are visible in each scene and should be explicitly listed by canonical name in scene.characters and in shot.cast for all shots where visible, including wide shots; the fuse is visibly relevant in every scene. Preserve the same entity types, bodies, materials, scale, colors, prop and environment throughout. No spoken dialogue, no narration, no visible text or logos. Mark dialogue absence explicitly in every scene and shot; use native sound design of wind outside the glass, soft servo sounds, squirrel claws on wood, fuse clicks and the rising hum of the beacon. No new speaking characters. Use the ordinary autonomous Studio production design, reference generation, native H3 Ref2VA multi-reference pipeline and semantic video QA, without hand-authored Locked Blocks or externally supplied assets. Every render window must be self-contained and receive the canonical reference images for the visible entities and setting, plus the relevant fuse prop. Use normal ordered native Picture conditioning and preserve actual execution manifests. Target a complete episode, not a trailer. Report actual duration, verification and any repairs honestly.`;

const snapshot = { assets: {}, lockedBlocks: {} } as any;

const library: CharacterLibrary = {
  characters: [
    // The unrelated identities the buggy resolver imported from The Midnight Signal.
    { id: "jack-black", name: "Jack Black", actor: "Jack Black", franchise: "Real Person / Celebrity", status: "good" },
    { id: "mark-wahlberg", name: "Mark Wahlberg", actor: "Mark Wahlberg", franchise: "Real Person / Celebrity", status: "good" },
    { id: "ariel-winter", name: "Ariel Winter", actor: "Ariel Winter", franchise: "Real Person / Celebrity", status: "good" },
    { id: "mark-strong", name: "Mark Strong", actor: "Mark Strong", franchise: "Real Person / Celebrity", status: "good" },
    { id: "martin-short", name: "Martin Short", actor: "Martin Short", franchise: "Real Person / Celebrity", status: "good" },
    { id: "wood-harris", name: "Wood Harris", actor: "Wood Harris", franchise: "Real Person / Celebrity", status: "good" },
    // A deliberately requestable franchise still works.
    { id: "sheldon-cooper", name: "Sheldon Cooper", actor: "Jim Parsons", franchise: "The Big Bang Theory", status: "good" },
    { id: "leonard-hofstadter", name: "Leonard Hofstadter", actor: "Johnny Galecki", franchise: "The Big Bang Theory", status: "good" },
    { id: "penny", name: "Penny", actor: "Kaley Cuoco", franchise: "The Big Bang Theory", status: "good" },
  ],
};

test("the exact Integration Test #003 brief is an original production with no library cast", () => {
  assert.equal(declaresOriginalProduction(IT003_BRIEF), true);
  const franchise = resolveFranchise(IT003_BRIEF, library);
  assert.equal(franchise.franchise, undefined);
  assert.equal(franchise.score, 0);
  const cast = resolveCast({ brief: IT003_BRIEF, franchise: franchise.franchise, library, snapshot });
  assert.deepEqual(cast.cast, [], "no celebrity or franchise block may be imported");
});

test("ordinary capitalised brief vocabulary is not a character request", () => {
  // "Mark dialogue absence" is an imperative verb; winter/short/wood/black/strong are prose.
  const brief = "An original film. Mark dialogue absence. Cold Winter light, a Short scene, claws on Wood, a Black sky and Strong wind.";
  assert.equal(resolveFranchise(brief, library).franchise, undefined);
  const cast = resolveCast({ brief, library, snapshot });
  assert.deepEqual(cast.cast, []);
});

test("a declared fictional robot and animal stay the cast, not library contamination", () => {
  const brief = "A brand-new original story about a fictional robot named PIP-9 and a real red squirrel named RUST in a lighthouse.";
  assert.equal(resolveFranchise(brief, library).franchise, undefined);
  assert.deepEqual(resolveCast({ brief, library, snapshot }).cast, []);
});

test("a deliberately requested celebrity still resolves", () => {
  const brief = "An original short film starring Jack Black as a lighthouse keeper.";
  const franchise = resolveFranchise(brief, library);
  assert.equal(franchise.franchise, "Real Person / Celebrity");
  const cast = resolveCast({ brief, franchise: franchise.franchise, library, snapshot });
  assert.ok(cast.cast.some((row) => row.name === "Jack Black"));
});

test("a deliberately requested franchise and full names still resolve", () => {
  const titled = resolveFranchise("An episode of The Big Bang Theory.", library);
  assert.equal(titled.franchise, "The Big Bang Theory");
  const named = resolveFranchise("A story with Sheldon Cooper and Leonard Hofstadter.", library);
  assert.equal(named.franchise, "The Big Bang Theory");
  const cast = resolveCast({ brief: "A story with Sheldon Cooper and Leonard Hofstadter.", franchise: named.franchise, library, snapshot });
  assert.ok(cast.cast.some((row) => row.name === "Sheldon Cooper"));
});
