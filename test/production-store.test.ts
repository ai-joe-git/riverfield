import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProductionError, ProductionStore } from "../server/production-store.ts";
import { buildProductionContext } from "../server/production-context.ts";
import { importSuite404 } from "../server/suite404-import.ts";
import { approvalChallenge, rollbackFingerprint, type CanonProposal, type HumanApproval } from "../server/production-types.ts";

const actor = { kind: "agent" as const, id: "test-agent" };
const human = (fingerprint: string, revision: number): HumanApproval => ({
  method: "interactive-cli", human: true, tty: true, approvedBy: "test-human",
  approvedAt: new Date().toISOString(), fingerprint, challenge: approvalChallenge(fingerprint), expectedRevision: revision,
});
const scene = (store: ProductionStore, productionId: string, id: string, episodeId: string, number: number) =>
  store.createScene(productionId, { id, episodeId, number, title: `Scene ${number}` }, actor, `scene:${id}`);

function fixture() {
  const out = mkdtempSync(join(tmpdir(), "riverfield-production-"));
  const store = new ProductionStore(out);
  store.createProduction({ id: "suite-404", title: "SUITE 404", logline: "test" }, actor, "production");
  store.createSeason("suite-404", { id: "suite-404-s01", number: 1, title: "Season 01" }, actor, "season");
  store.createEpisode("suite-404", { id: "suite-404-s01e01", seasonId: "suite-404-s01", number: 1, title: "Passion Max" }, actor, "episode");
  scene(store, "suite-404", "suite-404-s01e01-sc01", "suite-404-s01e01", 1);
  scene(store, "suite-404", "suite-404-s01e01-sc02", "suite-404-s01e01", 2);
  return { out, store };
}

test("ensureProductionScope initializes productions and episodes idempotently without overwriting metadata", () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-ensure-production-"));
  try {
    const store = new ProductionStore(out);
    const missing = join(out, "productions", "never-created");
    assert.throws(() => store.snapshot("never-created"), (error: unknown) =>
      error instanceof ProductionError && error.code === "UNKNOWN_PRODUCTION");
    assert.equal(existsSync(missing), false, "read-only snapshot must not create a production directory");

    const first = store.ensureProductionScope({
      id: "the-last-train-home", title: "The Last Train Home",
      episodeId: "the-last-train-home-film", episodeTitle: "The Last Train Home — Film",
    }, actor);
    assert.equal(first.createdProduction, true);
    assert.equal(first.createdEpisode, true);
    assert.equal(first.createdSeason, true);
    assert.equal(first.production.title, "The Last Train Home");
    assert.equal(first.episode?.id, "the-last-train-home-film");
    assert.equal(first.episode?.title, "The Last Train Home — Film");
    assert.equal(first.snapshot.episodes.length, 1);
    assert.equal(first.snapshot.seasons.length, 1);
    const events = store.events("the-last-train-home").length;

    const again = store.ensureProductionScope({
      id: "the-last-train-home", title: "The Last Train Home",
      episodeId: "the-last-train-home-film", episodeTitle: "The Last Train Home — Film",
    }, actor);
    assert.equal(again.createdProduction, false);
    assert.equal(again.createdEpisode, false);
    assert.equal(again.createdSeason, false);
    assert.equal(store.events("the-last-train-home").length, events, "idempotent ensure appends no events");
    assert.equal(again.production.title, "The Last Train Home");

    assert.throws(() => store.ensureProductionScope({ id: "the-last-train-home", title: "Different Title" }, actor),
      (error: unknown) => error instanceof ProductionError && error.code === "PRODUCTION_TITLE_CONFLICT");
    assert.throws(() => store.ensureProductionScope({
      id: "the-last-train-home", episodeId: "the-last-train-home-film", episodeTitle: "Different Episode",
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "EPISODE_TITLE_CONFLICT");
    assert.throws(() => store.ensureProductionScope({ id: "the-last-train-home", episodeTitle: "No Episode" }, actor),
      (error: unknown) => error instanceof ProductionError && error.code === "INVALID_EPISODE");
    assert.throws(() => store.ensureProductionScope({ id: "../escape" }, actor),
      (error: unknown) => error instanceof ProductionError && error.code === "INVALID_ID");
    assert.throws(() => store.ensureProductionScope({ id: "the-last-train-home", episodeId: "../escape" }, actor),
      (error: unknown) => error instanceof ProductionError && error.code === "INVALID_ID");

    const next = store.ensureProductionScope({ id: "the-last-train-home", episodeId: "episode-two", episodeTitle: "Second" }, actor);
    assert.equal(next.createdProduction, false);
    assert.equal(next.createdEpisode, true);
    assert.equal(next.createdSeason, false, "adds to the existing season");
    assert.equal(next.production.title, "The Last Train Home", "existing metadata is unchanged");
    assert.deepEqual(next.snapshot.episodes.map((episode) => episode.id), ["the-last-train-home-film", "episode-two"]);
    assert.equal(store.events("the-last-train-home").at(-1)?.actor.kind, "agent");

    const longId = "a".repeat(128);
    const longScope = store.ensureProductionScope({ id: longId, title: "Long ID Film", episodeId: "long-id-episode" }, actor);
    assert.equal(longScope.createdProduction, true);
    assert.equal(longScope.season?.id.length, 128);
    assert.match(longScope.season?.id ?? "", /^[a-z0-9][a-z0-9-]*$/);
    assert.equal(longScope.episode?.id, "long-id-episode");

    // Two independent store instances racing on the same new production remain idempotent.
    const a = new ProductionStore(out);
    const b = new ProductionStore(out);
    const r1 = a.ensureProductionScope({ id: "concurrent-film", episodeId: "concurrent-episode" }, actor);
    const r2 = b.ensureProductionScope({ id: "concurrent-film", episodeId: "concurrent-episode" }, actor);
    assert.equal(r1.createdProduction, true);
    assert.equal(r2.createdProduction, false);
    assert.equal(r2.snapshot.episodes.filter((episode) => episode.id === "concurrent-episode").length, 1);
    assert.equal(new ProductionStore(out).snapshot("concurrent-film").episodes.length, 1);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("ProductionStore persists hierarchy and immutable multi-scene candidates", () => {
  const { out, store } = fixture();
  try {
    const mediaDir = join(out, "media");
    mkdirSync(mediaDir, { recursive: true });
    const mediaFile = join(mediaDir, "candidate.mp4");
    writeFileSync(mediaFile, Buffer.from("candidate media"));
    const candidate = store.registerCandidate("suite-404", {
      id: "candidate-a", label: "V7", source: "import", sourceRunId: "run-a", app: "h3-studio-director-flash",
      prompt: "the intended scene", outputs: [{ type: "video", file: "out.mp4", name: "out.mp4", path: mediaFile }],
      bindings: [
        { id: "candidate-a-b1", sceneId: "suite-404-s01e01-sc01", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 294 },
        { id: "candidate-a-b2", sceneId: "suite-404-s01e01-sc01", segmentIndex: 1, timelineStartFrame: 200, timelineEndFrame: 494 },
        { id: "candidate-a-b3", sceneId: "suite-404-s01e01-sc02", segmentIndex: 2, timelineStartFrame: 294, timelineEndFrame: 588 },
      ],
    }, actor, "candidate-a");
    assert.equal(candidate.candidates["candidate-a"]?.bindings.length, 3);
    assert.equal(candidate.candidates["candidate-a"]?.prompt, "the intended scene");
    assert.equal("status" in (candidate.candidates["candidate-a"] as object), false, "candidates have no global canonical status");
    assert.equal(store.snapshot("suite-404").candidates["candidate-a"]?.bindings[1]?.sceneId, "suite-404-s01e01-sc01");
    assert.equal(store.snapshot("suite-404").candidates["candidate-a"]?.bindings[2]?.sceneId, "suite-404-s01e01-sc02");

    const proposal = store.propose("suite-404", {
      sceneDecision: { sceneId: "suite-404-s01e01-sc01", candidateId: "candidate-a", decision: "canon" },
      changes: [{ op: "add", category: "identity", factId: "akari-identity", text: "Akari is the hotel guest.", subjectIds: ["akari"] }],
    }, actor, "proposal-a").proposal;
    assert.equal(proposal.status, "proposed");
    const approved = store.approveProposal("suite-404", proposal.id, human(proposal.fingerprint, 0), "approve-a");
    assert.equal(approved.revision, 1);
    assert.equal(approved.sceneDecisions["suite-404-s01e01-sc01"]?.canonicalCandidateId, "candidate-a");
    assert.equal(approved.sceneDecisions["suite-404-s01e01-sc01"]?.canonicalBindingIds.length, 2, "a scene may use several segments");
    assert.equal(approved.sceneDecisions["suite-404-s01e01-sc02"]?.status, "draft", "the other scene keeps its own decision");
    const observed = store.recordObservation("suite-404", { sceneId: "suite-404-s01e01-sc01", candidateId: "candidate-a", text: "Observed: the model added a reflection." }, actor, "obs-a");
    assert.equal(observed.observations ? Object.values(observed.observations)[0]?.text : "", "Observed: the model added a reflection.");
    const context = buildProductionContext(store.snapshot("suite-404"), { sceneId: "suite-404-s01e01-sc01" });
    assert.doesNotMatch(context.text, /model added a reflection/, "observations are not canonical facts");
    assert.equal(approved.bible.identity[0]?.approvedBy, "test-human");
    assert.equal(approved.bible.identity[0]?.revision, 1);
    const events = store.events("suite-404").length;
    store.createScene("suite-404", { id: "suite-404-s01e01-sc01", episodeId: "suite-404-s01e01", number: 1, title: "ignored" }, actor, "scene:suite-404-s01e01-sc01");
    assert.equal(store.events("suite-404").length, events, "a duplicate command key does not append");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("revision checks, rollback and snapshot rebuild preserve the journal", () => {
  const { out, store } = fixture();
  try {
    const first = store.propose("suite-404", { changes: [{ op: "add", category: "episodic", factId: "event-1", text: "The first event." }] }, actor, "p1").proposal;
    store.approveProposal("suite-404", first.id, human(first.fingerprint, 0), "a1");
    const second = store.propose("suite-404", { changes: [{ op: "add", category: "narrative", factId: "thread-1", text: "The open thread." }] }, actor, "p2").proposal;
    store.approveProposal("suite-404", second.id, human(second.fingerprint, 1), "a2");
    const before = store.events("suite-404").length;
    const fingerprint = rollbackFingerprint("suite-404", 1, 2);
    const restored = store.rollback("suite-404", 1, human(fingerprint, 2), "rollback-1");
    assert.equal(restored.revision, 3);
    assert.equal(restored.bible.episodic.length, 1);
    assert.equal(restored.bible.narrative.length, 0, "facts after the target revision are not canonical");
    assert.equal(store.events("suite-404").length, before + 1, "rollback appends, never truncates");
    rmSync(join(out, "productions", "suite-404", "snapshot.json"));
    const rebuilt = store.snapshot("suite-404");
    assert.equal(rebuilt.revision, 3);
    assert.equal(rebuilt.bible.episodic[0]?.id, "event-1");
    assert.equal(rebuilt.bible.narrative.length, 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("stale and forged proposals are rejected at the human boundary", () => {
  const { out, store } = fixture();
  try {
    const stale = store.propose("suite-404", { expectedRevision: 0, changes: [{ op: "add", category: "state", text: "stale" }] }, actor, "stale").proposal;
    const first = store.propose("suite-404", { expectedRevision: 0, changes: [{ op: "add", category: "state", text: "fresh" }] }, actor, "fresh").proposal;
    store.approveProposal("suite-404", first.id, human(first.fingerprint, 0), "fresh-approval");
    assert.throws(() => store.approveProposal("suite-404", stale.id, human(stale.fingerprint, 0)), (error: unknown) =>
      error instanceof ProductionError && error.code === "STALE_PROPOSAL");
    const next = store.propose("suite-404", { expectedRevision: 1, changes: [{ op: "add", category: "state", text: "next" }] }, actor, "next").proposal;
    assert.throws(() => store.approveProposal("suite-404", next.id, {
      ...human(next.fingerprint, 1), challenge: "APPROVE wrong",
    }), (error: unknown) => error instanceof ProductionError && error.code === "HUMAN_APPROVAL_REQUIRED");
    assert.throws(() => store.approveProposal("suite-404", next.id, human(next.fingerprint, 0)), (error: unknown) =>
      error instanceof ProductionError && error.code === "HUMAN_APPROVAL_REQUIRED");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("ProductionContext is typed, bounded and canonical-only", () => {
  const { out, store } = fixture();
  try {
    const proposal = store.propose("suite-404", {
      expectedRevision: 0,
      changes: [
        { op: "add", category: "identity", factId: "identity-1", text: "Akari, hotel guest, violet-black hair.", subjectIds: ["akari"] },
        { op: "add", category: "state", factId: "state-1", text: "Daichi has a wet shirt.", subjectIds: ["daichi"] },
        { op: "add", category: "episodic", factId: "episodic-1", text: "Momo falsified Daichi's evaluation." },
        { op: "add", category: "narrative", factId: "narrative-1", text: "Daichi and Momo's rivalry is becoming a running gag.", tags: ["open"] },
      ],
    }, actor, "facts").proposal;
    store.approveProposal("suite-404", proposal.id, human(proposal.fingerprint, 0), "facts-approved");
    const context = buildProductionContext(store.snapshot("suite-404"), { sceneId: "suite-404-s01e01-sc01", maxChars: 1200 });
    assert.equal(context.revision, 1);
    assert.equal(context.sections.identity.facts.length, 1);
    assert.equal(context.sections.narrative.facts.length, 1);
    assert.match(context.text, /Canonical|PRODUCTION BIBLE/);
    assert.ok(context.text.length <= 1200, "the complete final context stays within its budget");
    assert.equal(context.sections.identity.facts[0]?.approvedBy, "test-human");
    const narrow = buildProductionContext(store.snapshot("suite-404"), { maxChars: 1200, characterIds: ["daichi"] });
    assert.ok(narrow.sections.state.facts.length <= 1);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("ProductionContext enforces chronology, scene state and the complete text budget", () => {
  const { out, store } = fixture();
  try {
    // Deliberately lexicographically inverted episode IDs: episode 1 is z, episode 2 is a.
    store.createEpisode("suite-404", { id: "zzz-episode-one", seasonId: "suite-404-s01", number: 1, title: "Early" }, actor, "episode-z");
    store.createEpisode("suite-404", { id: "aaa-episode-two", seasonId: "suite-404-s01", number: 2, title: "Late" }, actor, "episode-a");
    store.createScene("suite-404", { id: "zzz-early-scene", episodeId: "zzz-episode-one", number: 1, title: "Early scene", summary: "Draft intention that must not become memory." }, actor, "scene-early");
    store.createScene("suite-404", { id: "aaa-late-scene", episodeId: "aaa-episode-two", number: 1, title: "Late scene" }, actor, "scene-late");
    const candidate = store.registerCandidate("suite-404", {
      id: "chronology-candidate", label: "chronology", bindings: [
        { id: "chronology-b1", sceneId: "zzz-early-scene", segmentIndex: 0, timelineStartFrame: 0, timelineEndFrame: 100 },
        { id: "chronology-b2", sceneId: "aaa-late-scene", segmentIndex: 1, timelineStartFrame: 100, timelineEndFrame: 200 },
      ],
    }, actor, "candidate-chronology");
    const early = store.propose("suite-404", {
      sceneDecision: { sceneId: "zzz-early-scene", candidateId: "chronology-candidate", decision: "canon" },
      changes: [
        { op: "add", category: "state", factId: "early-state", sceneId: "zzz-early-scene", text: "Akari is in the early room." },
        { op: "add", category: "episodic", factId: "early-summary", sceneId: "zzz-early-scene", text: "Approved early scene summary." },
        { op: "add", category: "identity", factId: "identity-heavy", tags: ["continuity"], text: "Identity ".repeat(200) },
      ],
    }, actor, "early-proposal").proposal;
    store.approveProposal("suite-404", early.id, human(early.fingerprint, 0), "early-approved");
    const late = store.propose("suite-404", {
      sceneDecision: { sceneId: "aaa-late-scene", candidateId: "chronology-candidate", decision: "canon" },
      changes: [
        { op: "add", category: "state", factId: "late-state", sceneId: "aaa-late-scene", text: "This future state must not leak." },
        { op: "add", category: "episodic", factId: "late-summary", sceneId: "aaa-late-scene", text: "This future summary must not leak." },
        { op: "add", category: "narrative", factId: "continuity-rule", tags: ["continuity"], text: "Keep the same hotel corridor geography." },
      ],
    }, actor, "late-proposal").proposal;
    store.approveProposal("suite-404", late.id, human(late.fingerprint, 1), "late-approved");

    const historical = buildProductionContext(store.snapshot("suite-404"), { sceneId: "zzz-early-scene", maxChars: 700, recentScenes: 5 });
    assert.ok(historical.text.length <= 700, `full context budget exceeded: ${historical.text.length}`);
    assert.match(historical.text, /Akari is in the early room/);
    assert.doesNotMatch(historical.text, /This future state must not leak/);
    assert.doesNotMatch(historical.text, /This future summary must not leak/);
    assert.doesNotMatch(historical.text, /Draft intention/);
    assert.doesNotMatch(historical.text, /Approved early scene summary/, "the scene's own closing outcome is not its opening");
    assert.equal(historical.recentScenes.length, 0);
    assert.equal(historical.budget.sufficient, false, "omitted essential identity must be reported");

    const latest = buildProductionContext(store.snapshot("suite-404"), { sceneId: "aaa-late-scene", maxChars: 700, recentScenes: 5 });
    assert.match(latest.text, /This future state must not leak/);
    assert.match(latest.text, /Keep the same hotel corridor geography/);
    assert.match(latest.text, /Approved early scene summary/);
    assert.equal(latest.recentScenes.length, 1);
    assert.equal(latest.recentScenes[0]?.id, "zzz-early-scene");
    assert.ok(latest.text.length <= 700);
    // Identity was huge; it must not consume the whole budget before State/Narrative.
    assert.ok(latest.sections.state.facts.length + latest.sections.narrative.facts.length > 0);
    assert.ok(latest.sections.identity.facts.length < 200, "identity is bounded by its category budget");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("fact updates preserve earlier historical values and scene closing outcomes", () => {
  const { out, store } = fixture();
  try {
    const first = store.propose("suite-404", {
      expectedRevision: 0,
      changes: [
        { op: "add", category: "state", factId: "wardrobe", sceneId: "suite-404-s01e01-sc01", phase: "opening", text: "Akari wears the blue coat." },
        { op: "add", category: "episodic", factId: "outcome", sceneId: "suite-404-s01e01-sc01", phase: "closing", text: "The blue coat is soaked." },
      ],
    }, actor, "first-fact").proposal;
    store.approveProposal("suite-404", first.id, human(first.fingerprint, 0), "first-approved");
    const update = store.propose("suite-404", {
      expectedRevision: 1,
      changes: [{ op: "update", category: "state", factId: "wardrobe", sceneId: "suite-404-s01e01-sc02", phase: "opening", text: "Akari changed into the red coat." }],
    }, actor, "update-fact").proposal;
    store.approveProposal("suite-404", update.id, human(update.fingerprint, 1), "update-approved");
    const before = buildProductionContext(store.snapshot("suite-404"), { sceneId: "suite-404-s01e01-sc01", maxChars: 3000 });
    assert.match(before.text, /Akari wears the blue coat/);
    assert.doesNotMatch(before.text, /red coat/);
    assert.doesNotMatch(before.text, /blue coat is soaked/, "closing outcome not used as its own opening");
    const after = buildProductionContext(store.snapshot("suite-404"), { sceneId: "suite-404-s01e01-sc02", maxChars: 3000 });
    assert.match(after.text, /Akari changed into the red coat/);
    assert.doesNotMatch(after.text, /Akari wears the blue coat/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("SUITE 404 importer is idempotent, non-destructive and never canonizes", () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-suite404-"));
  try {
    const history = join(out, "history");
    const writeRun = (id: string, prefix: string, windows: number, prompt = "shot") => {
      const dir = join(history, id);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "out-01.mp4");
      writeFileSync(file, Buffer.from(`video-${id}`));
      const segment_windows = JSON.stringify({ windows: Array.from({ length: windows }, (_, index) => ({
        start: index * 294, end: (index + 1) * 294, prompt, images: [], audios: [],
      })), videos: [], audios: [] });
      writeFileSync(join(dir, "meta.json"), JSON.stringify({
        id, app: "h3-studio-director-flash", status: "succeeded",
        values: { filename_prefix: prefix, segment_windows, seed: 404 },
        outputs: [{ file: "out-01.mp4", type: "video", name: `${id}.mp4`, node: "29" }],
      }));
      return file;
    };
    const v6 = writeRun("run-v6-seg01", "riverfield/suite404/S01E01/V6_SEG01_Preview_01", 1, "V6 segment one");
    const v7 = writeRun("run-v7-native", "riverfield/suite404/S01E01/V7_Native_Build_01", 15, "V7 segment");
    const velvet = writeRun("run-velvet", "riverfield/LOCKERS", 1, "Velvet Moon bar");
    const assetDir = join(history, "run-asset");
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(join(assetDir, "out-01.png"), Buffer.from("image"));
    writeFileSync(join(assetDir, "meta.json"), JSON.stringify({
      id: "run-asset", app: "h3-image", status: "succeeded",
      values: { filename_prefix: "riverfield/Suite404_Assets" },
      outputs: [{ file: "out-01.png", type: "image", name: "asset.png", node: "9" }],
    }));
    const before = createHash("sha256").update(readFileSync(v6)).digest("hex");
    const first = importSuite404(out);
    const second = importSuite404(out);
    assert.equal(first.candidates, 3);
    assert.equal(second.candidates, 3, "a second import does not duplicate candidates");
    assert.equal(first.canonicalDecisionsCreated, 0);
    const snapshot = new ProductionStore(out).snapshot("suite-404");
    assert.equal(snapshot.scenes.length, 16);
    assert.equal(snapshot.episodes[0]?.title, "Passion Max");
    assert.equal(snapshot.episodes[1]?.status, "draft");
    assert.equal(snapshot.candidates["suite404-run-v7-native"]?.bindings.length, 15);
    assert.equal(Object.values(snapshot.sceneDecisions).every((decision) => decision.status === "draft"), true);
    assert.equal(snapshot.revision, 0, "import creates no canonical approval");
    assert.equal(Object.keys(snapshot.assets).length, 1);
    assert.equal(createHash("sha256").update(readFileSync(v6)).digest("hex"), before, "original media is untouched");
    assert.ok(snapshot.assets["suite404-asset-run-asset-1"]?.path.endsWith("out-01.png"));
    assert.equal(velvet.endsWith("out-01.mp4"), true);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("ensureProductionScope initializes scenes atomically and rejects metadata conflicts without partial writes", () => {
  const out = mkdtempSync(join(tmpdir(), "riverfield-ensure-scene-"));
  try {
    const store = new ProductionStore(out);
    const first = store.ensureProductionScope({
      id: "train-film", title: "Train Film", episodeId: "ep-1", episodeTitle: "Episode One",
      sceneId: "scene-return", sceneTitle: "The Return", sceneNumber: 3,
    }, actor);
    assert.equal(first.createdProduction, true);
    assert.equal(first.createdEpisode, true);
    assert.equal(first.createdScene, true);
    assert.equal(first.scene?.id, "scene-return");
    assert.equal(first.scene?.episodeId, "ep-1");
    assert.equal(first.scene?.title, "The Return");
    assert.equal(first.scene?.number, 3);
    assert.equal(first.snapshot.scenes.length, 1);
    const events = store.events("train-film").length;

    const again = store.ensureProductionScope({
      id: "train-film", title: "Train Film", episodeId: "ep-1", episodeTitle: "Episode One",
      sceneId: "scene-return", sceneTitle: "The Return", sceneNumber: 3,
    }, actor);
    assert.equal(again.createdScene, false);
    assert.equal(again.scene?.title, "The Return");
    assert.equal(store.events("train-film").length, events, "idempotent scene ensure appends no events");

    assert.throws(() => store.ensureProductionScope({
      id: "train-film", episodeId: "ep-1", sceneId: "scene-return", sceneTitle: "Changed",
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "SCENE_TITLE_CONFLICT");
    assert.throws(() => store.ensureProductionScope({
      id: "train-film", episodeId: "ep-1", sceneId: "scene-return", sceneNumber: 9,
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "SCENE_NUMBER_CONFLICT");
    assert.throws(() => store.ensureProductionScope({
      id: "train-film", episodeId: "ep-1", sceneId: "another-scene", sceneNumber: 3,
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "SCENE_NUMBER_CONFLICT");
    assert.throws(() => store.ensureProductionScope({
      id: "train-film", episodeId: "ep-2", sceneId: "scene-return",
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "SCENE_EPISODE_CONFLICT");
    assert.throws(() => store.ensureProductionScope({
      id: "train-film", sceneId: "scene-no-episode",
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "INVALID_SCENE");
    assert.throws(() => store.ensureProductionScope({
      id: "train-film", episodeId: "ep-1", sceneTitle: "No Scene",
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "INVALID_SCENE");

    // A conflict against an existing scene must not leave a newly requested episode behind.
    const before = store.snapshot("train-film");
    assert.equal(before.episodes.some((episode) => episode.id === "ep-2"), false);
    assert.throws(() => store.ensureProductionScope({
      id: "train-film", episodeId: "ep-2", episodeTitle: "Episode Two", sceneId: "scene-return",
    }, actor), (error: unknown) => error instanceof ProductionError && error.code === "SCENE_EPISODE_CONFLICT");
    const after = store.snapshot("train-film");
    assert.deepEqual(after.episodes.map((episode) => episode.id), before.episodes.map((episode) => episode.id),
      "rejected scene ownership does not leave a partial episode");

    const second = store.ensureProductionScope({
      id: "train-film", episodeId: "ep-1", sceneId: "scene-platform", sceneTitle: "Platform",
    }, actor);
    assert.equal(second.createdScene, true);
    assert.equal(second.scene?.number, 4, "implicit scene numbers follow the highest existing number in the episode");
    assert.equal(second.snapshot.scenes.length, 2);
    assert.ok(second.snapshot.scenes.every((scene) => scene.episodeId === "ep-1"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
