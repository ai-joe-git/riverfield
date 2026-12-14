import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import {
  ensureIdentityBlocks, loadCharacterLibrary, resolveCast, resolveFranchise, resolveProduction, segmentIdentities,
} from "../server/studio-identity.ts";

const actor = { kind: "agent" as const, id: "test" };
const library = {
  imported: "2026-08-09",
  characters: [
    { id: "sheldon-cooper", name: "Sheldon Cooper", actor: "Jim Parsons", franchise: "The Big Bang Theory", status: "good" },
    { id: "leonard-hofstadter", name: "Leonard Hofstadter", actor: "Johnny Galecki", franchise: "The Big Bang Theory", status: "good" },
    { id: "penny", name: "Penny", actor: "Kaley Cuoco", franchise: "The Big Bang Theory", status: "good" },
    { id: "unusable", name: "Unusable Character", franchise: "The Big Bang Theory", status: "bad" },
    { id: "tony", name: "Tony Soprano", actor: "James Gandolfini", franchise: "The Sopranos", status: "good" },
  ],
};

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-studio-identity-"));
  mkdirSync(join(out, "known-characters"), { recursive: true });
  writeFileSync(join(out, "known-characters", "index.json"), JSON.stringify(library));
  const store = new ProductionStore(out);
  return { out, store };
}

test("a named franchise resolves from its tested characters, not a fuzzy title", () => {
  const { out } = fixture();
  const loaded = loadCharacterLibrary(out);
  assert.equal(loaded.characters.length, 5);
  assert.equal(resolveFranchise("Create a hilarious new 3-minute episode of The Big Bang Theory.", loaded).franchise, "The Big Bang Theory");
  assert.equal(resolveFranchise("Sheldon and Leonard argue about the thermostat.", loaded).franchise, "The Big Bang Theory");
  assert.equal(resolveFranchise("A quiet documentary about alpine lichen.", loaded).franchise, undefined);
  // A common word is never a franchise: "the mask" the noun, "short" the adjective, "Nobody".
  assert.equal(resolveFranchise("He rides through the mask of night.", loaded).franchise, undefined);
  assert.equal(resolveFranchise("Create a full short episode about a frozen sunset.", loaded).franchise, undefined);
  assert.equal(resolveFranchise("Nobody fixes a sunset, kid.", loaded).franchise, undefined);
  // An explicitly quoted title still selects the franchise.
  assert.equal(resolveFranchise('An episode of "The Big Bang Theory".', loaded).franchise, "The Big Bang Theory");
  // A title must be framed as a title: a scene called "The Office Window" is not The Office.
  assert.equal(resolveFranchise("Create an episode of The Big Bang Theory.", loaded).franchise, "The Big Bang Theory");
  assert.equal(resolveFranchise("Scene 1: The Office Window. She watches the frozen sun.", loaded).franchise, undefined);
});

test("a production is created once but every commission allocates the next episode", () => {
  const { store } = fixture();
  const brief = "Create a hilarious new 3-minute episode of The Big Bang Theory.";
  const first = resolveProduction(store, { brief, title: "The Big Bang Theory" });
  assert.equal(first.created, true);
  assert.equal(first.episodeNumber, 1);
  const second = resolveProduction(store, { brief, title: "The Big Bang Theory" });
  assert.equal(second.created, false);
  assert.equal(second.productionId, first.productionId);
  assert.equal(second.seasonId, first.seasonId);
  assert.equal(second.episodeNumber, 2);
  assert.notEqual(second.episodeId, first.episodeId);
  assert.equal(store.snapshot(first.productionId).episodes.length, 2);
});

test("an explicit existing production allocates the next episode and preserves its title", () => {
  const { store } = fixture();
  const first = resolveProduction(store, { brief: "First commission", title: "SUITE 404" });
  for (let n = 2; n <= 25; n += 1)
    store.createEpisode(first.productionId, { seasonId: first.seasonId, number: n, title: `Episode ${n}` }, actor);
  const next = resolveProduction(store, { brief: "The Silent Karaoke", title: "The Silent Karaoke", existingProductionId: first.productionId });
  assert.equal(next.created, false);
  assert.equal(next.seasonNumber, 1);
  assert.equal(next.episodeNumber, 26);
  assert.equal(next.episodeId, `${first.seasonId}-e26`);
  assert.equal(next.episodeTitle, "The Silent Karaoke");
  assert.equal(store.snapshot(first.productionId).episodes.filter((episode) => episode.number <= 25).length, 25);
});

test("episode allocation is idempotent for a command key and never reuses a number", () => {
  const { store } = fixture();
  const first = resolveProduction(store, { brief: "Retry commission", title: "SUITE 404", commandKey: "mcp-request-1" });
  const retry = resolveProduction(store, { brief: "Retry commission", title: "SUITE 404", commandKey: "mcp-request-1" });
  assert.equal(retry.episodeId, first.episodeId);
  assert.equal(retry.episodeNumber, 1);
  assert.equal(store.snapshot(first.productionId).episodes.length, 1);
  const different = resolveProduction(store, { brief: "Another commission", title: "SUITE 404", commandKey: "mcp-request-2" });
  assert.equal(different.episodeNumber, 2);
  assert.notEqual(different.episodeId, first.episodeId);
});

test("the cast is the named library characters plus tested good cast, never the unusable ones", () => {
  const { out, store } = fixture();
  const libraryRows = loadCharacterLibrary(out);
  const resolved = resolveProduction(store, { brief: "The Big Bang Theory episode", title: "The Big Bang Theory" });
  const snapshot = store.snapshot(resolved.productionId);
  const cast = resolveCast({ brief: "Sheldon and Leonard argue with Penny about the thermostat.", franchise: "The Big Bang Theory", library: libraryRows, snapshot });
  assert.deepEqual(cast.cast.map((row) => row.key), ["SHELDON_COOPER", "LEONARD_HOFSTADTER", "PENNY"]);
  assert.deepEqual(cast.namedInBrief, ["Sheldon Cooper", "Leonard Hofstadter", "Penny"]);
  assert.ok(cast.cast.every((row) => row.source === "character-library"));
});

test("identity blocks are created as drafts, reused, and an approved block is never rewritten", () => {
  const { out, store } = fixture();
  const resolved = resolveProduction(store, { brief: "The Big Bang Theory", title: "The Big Bang Theory" });
  const snapshot = store.snapshot(resolved.productionId);
  const cast = resolveCast({ brief: "Sheldon and Leonard", franchise: "The Big Bang Theory", library: loadCharacterLibrary(out), snapshot });
  const identity = ensureIdentityBlocks(store, {
    productionId: resolved.productionId, episodeId: resolved.episodeId, cast: cast.cast,
    style: "live-action sitcom", settings: [{ key: "LOBBY", name: "Lobby", description: "A hotel lobby." }],
  });
  assert.equal(identity.approval, "draft");
  // The franchise roster is context, not a mandatory cast: only Sheldon and Leonard are named.
  assert.equal(identity.cast.length, 2);
  assert.ok(identity.cast.every((row) => row.blockId));
  assert.equal(identity.settings[0].blockId !== undefined, true);

  const block = store.snapshot(resolved.productionId).lockedBlocks[identity.cast[0].blockId!];
  store.approveLockedBlock(resolved.productionId, block.id, actor, "approve");
  const again = ensureIdentityBlocks(store, {
    productionId: resolved.productionId, episodeId: resolved.episodeId, cast: cast.cast,
    style: "a different style", settings: [{ key: "LOBBY", name: "Lobby", description: "Ignored." }],
  });
  const after = store.snapshot(resolved.productionId).lockedBlocks;
  assert.equal(after[block.id].text, block.text);
  assert.equal(after[block.id].status, "approved");
  assert.equal(after[block.id].version, block.version);
  assert.equal(again.cast.find((row) => row.key === "SHELDON_COOPER")!.blockId, block.id);
});

test("a production character with its own image joins when the brief names it, ahead of unnamed extras", () => {
  const { out, store } = fixture();
  const resolved = resolveProduction(store, { brief: "Cartman argues with the self-checkout scanner.", title: "Machine" });
  mkdirSync(join(out, "media", "studio"), { recursive: true });
  const file = join(out, "media", "studio", "scanner.png");
  writeFileSync(file, "sheet");
  store.indexAsset(resolved.productionId, { id: "scanner-sheet", kind: "image", label: "Scanner sheet", path: file, category: "characters" }, actor);
  store.recordLockedBlock(resolved.productionId, {
    kind: "CHARACTER", key: "SELF_CHECKOUT_SCANNER", label: "Self-Checkout Scanner",
    text: "A supermarket self-checkout terminal with a lit screen and a pixel face.",
    source: { method: "asset-analysis", assetIds: ["scanner-sheet"], analysisVersion: "test-v1" },
  }, actor);
  // A costume variant of an already-cast character must not be pulled in by a shared first name.
  store.recordLockedBlock(resolved.productionId, {
    kind: "CHARACTER", key: "MALL_COP_CARTMAN", label: "Mall Cop Cartman",
    text: "Cartman in a mall cop uniform.", source: { method: "asset-analysis", assetIds: ["scanner-sheet"], analysisVersion: "test-v1" },
  }, actor);
  const snapshot = store.snapshot(resolved.productionId);
  const cast = resolveCast({ brief: "Cartman argues with the self-checkout scanner.", franchise: "South Park", library: loadCharacterLibrary(out), snapshot });
  const machine = cast.cast.find((row) => row.key === "SELF_CHECKOUT_SCANNER");
  assert.ok(machine, "the established machine joins the cast");
  assert.equal(machine.blockId, "lb-character-self-checkout-scanner");
  assert.match(machine.description, /self-checkout terminal/);
  assert.ok(!cast.cast.some((row) => row.key === "MALL_COP_CARTMAN"), "a variant is not named by a shared surname");
  assert.ok(cast.cast.length <= 6);
});

test("a production with several places has no implicit default and an unknown location is not guessed", () => {
  const { out, store } = fixture();
  const resolved = resolveProduction(store, { brief: "Suite 404", title: "Suite 404" });
  const snapshot = store.snapshot(resolved.productionId);
  const cast = resolveCast({ brief: "Nobody", library: loadCharacterLibrary(out), snapshot });
  const identity = ensureIdentityBlocks(store, {
    productionId: resolved.productionId, episodeId: resolved.episodeId, cast: cast.cast, style: "anime",
    settings: [
      { key: "ELEVATOR", name: "Elevator Interior", description: "A paneled elevator car." },
      { key: "HALLWAY", name: "Hallway", description: "A narrow hotel corridor." },
      { key: "PARLOR", name: "Pachinko Parlor", description: "A neon pachinko parlor." },
    ],
  });
  const settings = Object.values(store.snapshot(resolved.productionId).lockedBlocks).filter((block) => block.kind === "SETTING");
  assert.equal(settings.filter((block) => block.isDefault).length, 0, "no room is a production-wide default");
  assert.equal(segmentIdentities({ characters: [], location: "Hallway" }, identity).setting, "HALLWAY");
  assert.equal(segmentIdentities({ characters: [], location: "Tokyo Alley" }, identity).setting, undefined,
    "a place with no block keeps its written description instead of inheriting an unrelated room");
});

test("typed segment identities resolve to registry keys", () => {
  const { out, store } = fixture();
  const resolved = resolveProduction(store, { brief: "The Big Bang Theory", title: "The Big Bang Theory" });
  const snapshot = store.snapshot(resolved.productionId);
  const cast = resolveCast({ brief: "Sheldon and Leonard", franchise: "The Big Bang Theory", library: loadCharacterLibrary(out), snapshot });
  const identity = ensureIdentityBlocks(store, {
    productionId: resolved.productionId, episodeId: resolved.episodeId, cast: cast.cast,
    style: "sitcom", settings: [{ key: "APARTMENT", name: "Apartment", description: "The apartment." }],
  });
  assert.deepEqual(segmentIdentities({ characters: ["SHELDON_COOPER", "UNKNOWN"] }, identity), {
    characters: ["SHELDON_COOPER"], setting: "APARTMENT", style: "STUDIO_STYLE",
  });
});

test("existing canonical reference blocks win over a same-named text stub or library alias", () => {
  const { store } = fixture();
  const production = resolveProduction(store, { brief: "SUITE 404", title: "SUITE 404" });
  const canonical = store.recordLockedBlock(production.productionId, {
    kind: "CHARACTER", key: "AKARI_CHARACTER_SHEET", label: "Akari Character Sheet",
    text: "AKARI CHARACTER SHEET — canonical long purple hair and amber eyes.",
    source: { method: "asset-analysis", assetIds: ["akari-official"], assetHashes: { "akari-official": "hash" } },
  }, actor, "canonical-akari").lockedBlocks;
  store.recordLockedBlock(production.productionId, {
    kind: "CHARACTER", key: "YUMI_AKARI_FRIEND_CHARACTER_SHEET", label: "Yumi Akari Friend Character Sheet",
    text: "YUMI AKARI FRIEND CHARACTER SHEET — a different friend with short brown hair.",
    aliases: ["Akari", "Yumi"],
  }, actor, "yumi");
  const snapshot = store.snapshot(production.productionId);
  const cast = resolveCast({ brief: "Akari waits in the karaoke lounge.", library: { characters: [] }, snapshot });
  assert.equal(cast.cast.find((row) => /akari/i.test(row.name))?.blockId, "lb-character-akari-character-sheet");

  const identity = ensureIdentityBlocks(store, {
    productionId: production.productionId, episodeId: production.episodeId,
    cast: [{ key: "AKARI", name: "Akari", description: "A generated appearance that must not win.", source: "design", recurring: true }],
    style: "", settings: [],
  });
  const block = store.snapshot(production.productionId).lockedBlocks[canonical["lb-character-akari-character-sheet"].id];
  assert.equal(identity.cast[0].blockId, block.id);
  assert.match(block.text, /canonical long purple hair/);
  assert.doesNotMatch(block.text, /generated appearance/);
});
