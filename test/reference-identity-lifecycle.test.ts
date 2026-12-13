import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLockedBlock } from "../server/locked-blocks.ts";
import { canonicalAppearanceText, referenceEligibility, referencePlan, referenceStyleText, styleProfile, type ReferenceJob } from "../server/studio-reference-plan.ts";
import { referenceQaAcceptance } from "../server/reference-qa.ts";
import { nativeIdentityAuthority, nativeReferenceRole, parseNativePlan } from "../server/studio-native.ts";
import { sceneReferences } from "../server/studio-references.ts";
import { loadRegistry } from "../server/registry.ts";

const baseVerdict = {
  accept: true,
  observed_subject: "one woman in four consistent views",
  observed_appearance: "A woman with dark hair, a bare face and a cream sweater.",
  observed_type: "human",
  matches_description: false,
  matches_style: true,
  background_isolated: true,
  turnaround_consistent: true,
  extra_subjects: [] as string[],
  unauthorized_additions: [] as string[],
  defects: [] as Array<Record<string, unknown>>,
  evidence: "visible in all four views",
  reasons: ["four consistent turnaround views"],
};

const establishingJob: Pick<ReferenceJob, "kind" | "entityKind" | "mode" | "authority" | "prompt" | "requiredAttributes"> = {
  kind: "CHARACTER", entityKind: "human", mode: "t2i", authority: "original-unestablished",
  prompt: "Character reference sheet: Mia, a woman with long chestnut hair, a bare face and a cream knit sweater.",
};

test("a new original character accepts cosmetic differences from the AI design proposal", () => {
  const check = referenceQaAcceptance({ job: establishingJob, derived: false, verdict: {
    ...baseVerdict,
    defects: [
      { region: "hair", expected: "centre-parted hair", observed: "blunt bangs", severity: "blocking", essential: true },
      { region: "face", expected: "bare face", observed: "light eye makeup", severity: "blocking", essential: true },
      { region: "mouth", expected: "mole at the right corner", observed: "mole at the left corner", severity: "blocking", essential: true },
      { region: "lighting", expected: "cool dusk and warm amber", observed: "neutral studio lighting", severity: "blocking", essential: true },
    ],
  } });
  assert.equal(check.accept, true);
  assert.equal(check.observedAppearance, baseVerdict.observed_appearance);
  assert.equal(check.defects.length, 4);
  assert.ok(check.defects.every((defect) => defect.essential === false), "cosmetic differences are downgraded deterministically");
});

test("a new original character that violates an explicit user requirement is rejected", () => {
  const job = { ...establishingJob, authority: "user-constrained" as const,
    requiredAttributes: ["a visible scar across the left eyebrow"] };
  const check = referenceQaAcceptance({ job, derived: false, verdict: {
    ...baseVerdict,
    defects: [{ region: "left eyebrow", expected: "visible scar across the left eyebrow", observed: "unmarked brow", severity: "blocking", essential: true }],
  } });
  assert.equal(check.accept, false);
  assert.equal(check.incomplete, false);
});

test("wrong species, inconsistent turnaround and a non-isolated sheet are still rejected", () => {
  const species = referenceQaAcceptance({ job: establishingJob, derived: false, verdict: { ...baseVerdict, observed_type: "animal" } });
  assert.equal(species.accept, false);
  assert.match(species.reasons.join(" "), /expected a human, observed animal/);
  const inconsistent = referenceQaAcceptance({ job: establishingJob, derived: false, verdict: { ...baseVerdict, turnaround_consistent: false } });
  assert.equal(inconsistent.accept, false);
  const background = referenceQaAcceptance({ job: establishingJob, derived: false, verdict: { ...baseVerdict, background_isolated: false } });
  assert.equal(background.accept, false);
  const extra = referenceQaAcceptance({ job: establishingJob, derived: false, verdict: { ...baseVerdict, extra_subjects: ["a second woman"] } });
  assert.equal(extra.accept, false);
  const downgradedStructural = referenceQaAcceptance({ job: establishingJob, derived: false, verdict: {
    ...baseVerdict,
    defects: [{ region: "turnaround", expected: "consistent identity across views", observed: "a different face in the profile view",
      severity: "blocking", essential: false }],
  } });
  assert.equal(downgradedStructural.accept, false, "a structural violation cannot be downgraded by the inspector");
  assert.equal(downgradedStructural.defects[0].essential, true);
});

test("an established or franchise identity keeps strict continuity", () => {
  const established = referenceQaAcceptance({ job: { ...establishingJob, authority: "original-established" }, derived: false,
    verdict: { ...baseVerdict, matches_description: false } });
  assert.equal(established.accept, false);
  const franchise = referenceQaAcceptance({ job: { ...establishingJob, authority: "franchise" }, derived: false,
    verdict: { ...baseVerdict, matches_description: false } });
  assert.equal(franchise.accept, false);
  const derivative = referenceQaAcceptance({ job: { kind: "CHARACTER", entityKind: "human", mode: "i2i", authority: "derivative" } as any,
    derived: true, verdict: { ...baseVerdict, parent_match: false } });
  assert.equal(derivative.accept, false);
});

test("reference sheets keep the transferable medium but not cinematic scene lighting", () => {
  const style = "Photoreal domestic realism with a muted oatmeal and charcoal palette. Cool blue dusk outside is balanced by warm amber practical lamps. Soft skin with subtle subsurface scattering.";
  const profile = styleProfile(style);
  assert.match(referenceStyleText(profile, "CHARACTER"), /photoreal|muted|oatmeal|subsurface/i);
  assert.doesNotMatch(referenceStyleText(profile, "CHARACTER"), /cool blue dusk|warm amber/i);
  assert.doesNotMatch(referenceStyleText(profile, "PROP"), /cool blue dusk|warm amber/i);
  assert.match(referenceStyleText(profile, "SETTING"), /cool blue dusk|warm amber/i);
});

function identitySnapshot(options: { withAccepted?: boolean; legacy?: boolean } = {}) {
  const blocks: Record<string, any> = {};
  const assets: Record<string, any> = {};
  const add = (kind: string, key: string, label: string, text: string, extra: Record<string, unknown> = {}) => {
    const id = `lb-${kind.toLowerCase()}-${key.toLowerCase()}`;
    const block = makeLockedBlock("p", { id, kind: kind as any, key, label, text,
      source: { method: "text", assetIds: [], assetHashes: {}, ...(extra.source as object ?? {}) } });
    blocks[id] = { ...block, ...extra, source: { ...block.source, ...(extra.source as object ?? {}) } };
    return blocks[id];
  };
  const jake = add("CHARACTER", "JAKE", "Jake", "JAKE — a man in a charcoal hoodie.", { source: {
    authority: "original-established", referenceRole: "required", designIntent: "JAKE — a man in a charcoal hoodie.",
    ...(options.withAccepted === false ? {} : { observedAppearance: "A man with short dark hair in a grey hoodie.", establishedAt: "2026-01-01" }) } });
  if (options.withAccepted !== false) {
    assets["asset-jake"] = { id: "asset-jake", productionId: "p", kind: "image", label: "Jake", path: "/tmp/jake.png",
      hash: "jake-hash", category: "characters", tags: [], lineage: { canonicalBlockId: jake.id, canonicalKey: "JAKE",
        parentAssetIds: [], parentHashes: {}, derivation: "t2i", prompt: "x", promptVersion: "v", qa: { status: "accepted" }, derivedAt: "2026-01-01" } };
    blocks[jake.id].source = { ...blocks[jake.id].source, assetIds: ["asset-jake"], assetHashes: { "asset-jake": "jake-hash" } };
  }
  add("CHARACTER", "MIA", "Mia", "MIA — a woman with long chestnut hair, a bare face and a cream knit sweater.",
    { source: { authority: "original-unestablished", referenceRole: "required", designIntent: "MIA — a woman with long chestnut hair, a bare face and a cream knit sweater." } });
  add("SETTING", "APARTMENT", "Apartment", "A small open-plan apartment with a kitchen island, a couch and a coffee table.",
    { source: { authority: "original-unestablished", referenceRole: "required", designIntent: "A small open-plan apartment." } });
  add("PROP", "SMARTPHONE", "Smartphone", "A matte black smartphone with a dark messaging screen.",
    { source: { authority: "original-unestablished", referenceRole: "required", designIntent: "A matte black smartphone." } });
  add("PROP", "TAKEOUT_BOXES", "Takeout boxes", "Two open kraft-paper takeout containers with clear lids.",
    { source: { authority: "original-unestablished", referenceRole: "optional", designIntent: "Two open kraft-paper takeout containers." } });
  add("PROP", "COUCH", "Couch", "A three-seat slate-grey sofa with worn cushions.",
    { source: { authority: "original-unestablished", referenceRole: "fixture", designIntent: "A three-seat slate-grey sofa." } });
  add("PROP", "RING", "Engagement ring", "A thin gold ring with a small diamond.", { critical: true,
    source: { authority: "original-unestablished", referenceRole: "required", designIntent: "A thin gold ring." } });
  add("STYLE", "NATIVE_STYLE", "Style", "Photoreal domestic realism, muted neutrals, cool dusk and warm amber light.");
  return { snapshot: { production: { id: "p" }, lockedBlocks: blocks, assets } as any, blocks, assets };
}

test("reference planning skips optional and fixture props but keeps explicitly required props", () => {
  const { snapshot } = identitySnapshot();
  const cast = [blocksCast(snapshot, "JAKE"), blocksCast(snapshot, "MIA")];
  const plan = referencePlan(snapshot, { cast } as any, { verifyFiles: false });
  const keys = plan.map((job) => job.key).sort();
  assert.deepEqual(keys, ["APARTMENT", "MIA", "RING", "SMARTPHONE"]);
  assert.equal(plan.find((job) => job.key === "RING")?.optional, undefined, "the critical prop is mandatory");
  assert.ok(!plan.some((job) => job.key === "TAKEOUT_BOXES"));
  assert.ok(!plan.some((job) => job.key === "COUCH"));
  assert.ok(!plan.some((job) => job.key === "JAKE"), "the accepted established identity is not regenerated");
  assert.deepEqual(referencePlan(snapshot, { cast } as any, { verifyFiles: false }).map((job) => job.key), plan.map((job) => job.key),
    "reference planning is idempotent");
});

function blocksCast(snapshot: any, key: string) {
  const block = Object.values(snapshot.lockedBlocks as Record<string, any>).find((row) => row.key === key)!;
  return { key, name: block.label, description: block.text, recurring: true, source: "design", blockId: block.id };
}

test("the accepted visual identity becomes authoritative over the original design proposal", () => {
  const { snapshot, blocks } = identitySnapshot();
  const jake = Object.values(blocks as Record<string, any>).find((block) => block.key === "JAKE")!;
  assert.match(canonicalAppearanceText(jake), /short dark hair in a grey hoodie/);
  assert.match(jake.source.designIntent, /charcoal hoodie/, "the original design intent remains auditable");
  const plan = referencePlan(snapshot, { cast: [blocksCast(snapshot, "JAKE")] } as any, { verifyFiles: false, force: true });
  const forced = plan.find((job) => job.key === "JAKE")!;
  assert.match(forced.prompt, /short dark hair in a grey hoodie/);
  assert.doesNotMatch(forced.prompt, /charcoal hoodie/, "the initial proposal no longer competes with the accepted image");
  assert.equal(forced.authority, "original-established");
});

test("new identities in a franchise are established visually; existing franchise identities stay strict", () => {
  assert.equal(nativeIdentityAuthority({ provenance: "franchise", existingBlock: false, hasAcceptedAsset: false }), "original-unestablished");
  assert.equal(nativeIdentityAuthority({ provenance: "franchise", existingBlock: true, hasAcceptedAsset: true }), "franchise");
  assert.equal(nativeIdentityAuthority({ provenance: "existing", existingBlock: true, hasAcceptedAsset: true }), "original-established");
  assert.equal(nativeIdentityAuthority({ provenance: "original", existingBlock: true, hasAcceptedAsset: true }), "original-established");
  assert.equal(nativeIdentityAuthority({ provenance: "original", existing: "original-unestablished", hasAcceptedAsset: true }), "original-established");
  assert.equal(nativeIdentityAuthority({ provenance: "original", existingBlock: false, hasAcceptedAsset: false,
    requiredAttributes: ["a red scarf"] }), "user-constrained");
  assert.equal(nativeIdentityAuthority({ provenance: "original", variant: true }), "derivative");
});

test("narrative importance does not imply a visual reference dependency", () => {
  const clips = parseNativePlan(JSON.stringify({
    title: "T", logline: "L", clips: [
      { title: "A", seconds: 8, brief: "Jake holds his phone and reads the message that resolves the argument.", location: "APARTMENT", characters: ["JAKE"], props: ["SMARTPHONE"] },
      { title: "B", seconds: 8, brief: "Jake puts the phone face down; the story turns on what it says.", location: "APARTMENT", characters: ["JAKE"], props: ["SMARTPHONE"] },
    ],
  }), 16);
  const role = (key: string, label: string, kind: "character" | "setting" | "prop", extra: Record<string, unknown> = {}) =>
    nativeReferenceRole({ key, kind, label, description: "A complete visual description of the subject.", ...extra }, clips.clips);
  assert.equal(role("JAKE", "Jake", "character"), "required");
  assert.equal(role("APARTMENT", "Apartment", "setting"), "required");
  assert.equal(role("SMARTPHONE", "Smartphone", "prop"), "optional",
    "an ordinary phone used crucially by the plot is still ordinary scene content");
  assert.equal(role("SMARTPHONE", "Smartphone", "prop", { critical: true }), "optional",
    "narrative importance alone never creates a reference dependency");
  assert.equal(role("BEER_BOTTLE", "Beer bottle", "prop"), "optional");
  assert.equal(role("TAKEOUT_BOXES", "Takeout boxes", "prop"), "optional");
  assert.equal(role("COUCH", "Couch", "prop"), "optional", "a persisted plan without an explicit fixture role is ordinary content");
  assert.equal(role("RING", "Engagement ring", "prop", { referenceRole: "required" }), "required");
  assert.equal(role("RING", "Engagement ring", "prop", { referenceRole: "required", critical: true }), "required");
  assert.equal(role("COUCH", "Couch", "prop", { referenceRole: "fixture" }), "fixture");
  assert.equal(role("MAGIC_KEY", "Magic key", "prop", { requiredAttributes: ["a glowing rune on the bow"] }), "required");
});

test("reference eligibility keeps accepted hashes and rejects a tampered or stale asset", () => {
  const { snapshot, blocks } = identitySnapshot();
  const jake = Object.values(blocks as Record<string, any>).find((block) => block.key === "JAKE")!;
  assert.equal(referenceEligibility(snapshot, jake, { verifyFile: false }).accepted, true);
  const rejected = { ...snapshot, assets: { ...snapshot.assets, "asset-jake": { ...snapshot.assets["asset-jake"],
    lineage: { ...snapshot.assets["asset-jake"].lineage, qa: { status: "rejected" } } } } };
  assert.equal(referenceEligibility(rejected, jake, { verifyFile: false }).accepted, false);
  const changed = { ...snapshot, assets: { ...snapshot.assets, "asset-jake": { ...snapshot.assets["asset-jake"], hash: "new-hash" } } };
  assert.equal(referenceEligibility(changed, jake, { verifyFile: false }).accepted, false);
});

test("a previously rejected original candidate can be reinspected and adopted without regeneration", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { acceptedReferenceSource, rejectedReferenceCandidates, reinspectedQa, isEstablishingJob } = await import("../server/reference-identity.ts");
  const out = mkdtempSync(join(tmpdir(), "riverfield-recovery-"));
  try {
    const files = join(out, "files"); mkdirSync(files);
    const bytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
    const path = join(files, "mia-rejected.png"); writeFileSync(path, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const mia = makeLockedBlock("p", { kind: "CHARACTER", key: "MIA", label: "Mia",
      text: "MIA — a woman with centre-parted chestnut hair, a bare face and a cream knit sweater.",
      source: { method: "text", assetIds: [], assetHashes: {}, authority: "original-unestablished",
        referenceRole: "required", designIntent: "MIA — a woman with centre-parted chestnut hair, a bare face and a cream knit sweater." } });
    const asset = { id: "asset-mia-rejected", productionId: "p", kind: "image" as const, label: "Mia", path, hash,
      category: "characters", tags: [], createdAt: "2026-12-13T21:21:15.675Z", createdBy: "test", lineage: { canonicalBlockId: mia.id, canonicalKey: "MIA", parentAssetIds: [], parentHashes: {},
        derivation: "t2i" as const, prompt: "old prompt", promptVersion: "old", derivedAt: "2026-12-13T21:21:15.675Z",
        qa: { status: "rejected" as const, reasons: ["blunt bangs", "eye makeup", "mole on the other corner", "neutral studio lighting"],
          checkedAt: "2026-12-13T21:22:00.000Z" } } };
    const other = { ...asset, id: "asset-other", lineage: { ...asset.lineage, canonicalBlockId: "lb-character-jake", canonicalKey: "JAKE" } };
    const snapshot = { production: { id: "p" }, lockedBlocks: { [mia.id]: mia }, assets: { [asset.id]: asset, [other.id]: other } } as any;
    const job = { blockId: mia.id, kind: "CHARACTER" as const, key: "MIA", label: "Mia", mode: "t2i" as const, app: "h3-image" as const,
      category: "characters" as const, prompt: "Character reference sheet: Mia.", promptVersion: "v", canonicalBlockId: mia.id,
      canonicalKey: "MIA", authority: "original-unestablished" as const };
    assert.equal(isEstablishingJob(job), true);
    const candidates = rejectedReferenceCandidates(snapshot, job);
    assert.deepEqual(candidates.map((row) => row.id), ["asset-mia-rejected"], "only the same canonical identity is considered");
    const verdict = referenceQaAcceptance({ job, derived: false, verdict: {
      ...baseVerdict,
      defects: [
        { region: "hair", expected: "centre-parted hair", observed: "blunt bangs", severity: "blocking", essential: false },
        { region: "face", expected: "bare face", observed: "eye makeup", severity: "blocking", essential: false },
      ],
    } });
    assert.equal(verdict.accept, true);
    const qa = reinspectedQa(asset, verdict, "2026-12-13T22:00:00.000Z");
    assert.equal(qa?.status, "accepted");
    assert.equal(qa?.previous?.status, "rejected");
    assert.deepEqual(qa?.previous?.reasons, asset.lineage.qa.reasons, "the historical rejection is preserved");
    snapshot.assets[asset.id] = { ...asset, lineage: { ...asset.lineage, qa } };
    assert.equal(referenceEligibility(snapshot, mia, { verifyFile: true }).accepted, false,
      "QA acceptance alone does not bind the asset to the identity");
    const source = acceptedReferenceSource(mia, { asset: snapshot.assets[asset.id], observedAppearance: verdict.observedAppearance,
      prompt: asset.lineage.prompt, appId: "h3-image", establishing: true, at: "2026-12-13T22:00:00.000Z" });
    const restored = { ...mia, source };
    snapshot.lockedBlocks[mia.id] = restored;
    assert.equal(referenceEligibility(snapshot, restored, { verifyFile: true }).accepted, true, "the adopted file and hash stay authoritative");
    assert.equal(restored.source.authority, "original-established");
    assert.equal(restored.source.observedAppearance, baseVerdict.observed_appearance);
    assert.match(String(restored.source.designIntent), /centre-parted chestnut hair/, "the design intent is auditable");
    const plan = referencePlan(snapshot, { cast: [blocksCast(snapshot, "MIA")] } as any, { verifyFiles: true });
    assert.ok(!plan.some((row) => row.key === "MIA"), "no unnecessary fresh generation after adoption");
    assert.equal(Object.keys(snapshot.lockedBlocks).length, 1, "no duplicate identity record");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("a tampered or accepted candidate is not reused during recovery", async () => {
  const { rejectedReferenceCandidates } = await import("../server/reference-identity.ts");
  const mia = makeLockedBlock("p", { kind: "CHARACTER", key: "MIA", label: "Mia", text: "A woman with long chestnut hair.",
    source: { method: "text", assetIds: [], assetHashes: {}, authority: "original-unestablished", referenceRole: "required" } });
  const job = { blockId: mia.id, kind: "CHARACTER" as const, key: "MIA", label: "Mia", mode: "t2i" as const, app: "h3-image" as const,
    category: "characters" as const, prompt: "sheet", promptVersion: "v", canonicalBlockId: mia.id, authority: "original-unestablished" as const };
  const snapshot = { production: { id: "p" }, lockedBlocks: { [mia.id]: mia }, assets: {
    a: { id: "a", kind: "image", path: "/does/not/exist.png", hash: "x", label: "Mia", productionId: "p", category: "characters", tags: [],
      lineage: { canonicalBlockId: mia.id, qa: { status: "rejected" } } },
    b: { id: "b", kind: "image", path: "/does/not/exist.png", hash: "x", label: "Mia", productionId: "p", category: "characters", tags: [],
      lineage: { canonicalBlockId: mia.id, qa: { status: "accepted" } } },
  } } as any;
  assert.deepEqual(rejectedReferenceCandidates(snapshot, job).map((row) => row.id), [], "missing files fail the integrity check");
});


test("a smartphone reference prompt retains its subject and excludes character style", () => {
  const style = "Photoreal, naturalistic 3D-rendered cinematic short. Contemporary American apartment realism. Cool blue dusk outside is balanced by warm amber practical lamps. Rendering language: soft skin with subtle subsurface scattering and visible pores, fine fabric weave, realistic hand and hair detail, gentle specular on glass.";
  const block = makeLockedBlock("p", { kind: "PROP", key: "SMARTPHONE", label: "Smartphone",
    text: "Modern 6.1-inch slab smartphone: matte black aluminium frame, dark reflective glass front with a slim top bezel and a small centered camera punch-hole, faint fingerprint smudges and one hairline scuff on the bottom corner. Screen shows a plain dark-mode messaging interface with no legible text.",
    source: { method: "text", assetIds: [], assetHashes: {}, authority: "original-unestablished",
      referenceRole: "required", referenceView: "product", designIntent: "Modern smartphone." } });
  const apartment = makeLockedBlock("p", { kind: "SETTING", key: "APARTMENT", label: "Apartment", text: "A small apartment.",
    source: { method: "text", assetIds: [], assetHashes: {}, authority: "original-unestablished", referenceRole: "required", referenceView: "plate" } });
  const snapshot = { production: { id: "p" }, lockedBlocks: { [block.id]: block, [apartment.id]: apartment }, assets: {} } as any;
  const job = referencePlan(snapshot, { cast: [] } as any, { verifyFiles: false, style }).find((row) => row.key === "SMARTPHONE")!;
  assert.equal(job.mode, "t2i");
  assert.deepEqual(job.parentAssetIds ?? [], [], "a T2I prop job has no image conditioning");
  assert.equal(job.representation, "product");
  assert.match(job.prompt, /Modern 6\.1-inch slab smartphone/);
  assert.match(job.prompt, /camera punch-hole/, "a physical camera part is not mistaken for camera staging");
  assert.match(job.prompt, /ONE clean three-quarter view/);
  assert.doesNotMatch(job.prompt, /four views/i, "a simple product does not get a universal four-panel contract");
  assert.doesNotMatch(job.prompt, /soft skin|hand and hair|cool blue dusk|warm amber lamps|apartment/i,
    "character cosmetics, setting words and scene lighting do not leak into the prop sheet");
  assert.doesNotMatch(job.prompt, /JAKE|MIA/);
  const imageApp = loadRegistry(process.cwd()).apps.find((app) => app.id === "h3-image")!;
  assert.equal(imageApp.inputs.filter((input) => input.type === "image").length, 0,
    "the T2I image app has no image input that could receive a previous reference");
  const multi = makeLockedBlock("p", { kind: "PROP", key: "MECHANISM", label: "Mechanism",
    text: "A complex brass mechanism with six exposed gears and a hinged arm.",
    source: { method: "text", assetIds: [], assetHashes: {}, authority: "original-unestablished",
      referenceRole: "required", referenceView: "multi-view", designIntent: "A complex mechanism." } });
  const multiJob = referencePlan({ production: { id: "p" }, lockedBlocks: { [multi.id]: multi }, assets: {} } as any,
    { cast: [] } as any, { verifyFiles: false, style })[0];
  assert.equal(multiJob.representation, "multi-view");
  assert.match(multiJob.prompt, /Four views of the SAME object/);
});

test("product and multi-view prop references validate their actual representation", () => {
  const productJob = { kind: "PROP" as const, mode: "t2i" as const, representation: "product" as const,
    authority: "original-unestablished" as const, prompt: "One isolated product view of a black smartphone on a plain background." };
  const product = referenceQaAcceptance({ job: productJob, derived: false, verdict: {
    ...baseVerdict, observed_type: "object", observed_subject: "one black smartphone", turnaround_consistent: null,
    observed_appearance: "A black slab smartphone with a dark screen.",
  } });
  assert.equal(product.accept, true, "a single clean product view is complete");
  const contaminated = referenceQaAcceptance({ job: productJob, derived: false, verdict: {
    ...baseVerdict, observed_type: "object", observed_subject: "a phone and a man", turnaround_consistent: null,
    observed_appearance: "A phone beside a man.", extra_subjects: ["a human man"],
  } });
  assert.equal(contaminated.accept, false, "unrelated human subjects are still rejected");
  const multiJob = { ...productJob, representation: "multi-view" as const, prompt: "Four views of the same black smartphone." };
  const missingViews = referenceQaAcceptance({ job: multiJob, derived: false, verdict: {
    ...baseVerdict, observed_type: "object", observed_subject: "a phone", turnaround_consistent: null,
    observed_appearance: "A phone.",
  } });
  assert.equal(missingViews.accept, false, "a multi-view prop needs a completed view-consistency verdict");
  assert.equal(missingViews.incomplete, true);
});

test("ordinary optional props do not consume Picture slots", () => {
  const character = makeLockedBlock("p", { kind: "CHARACTER", key: "JAKE", label: "Jake", text: "Jake in a grey hoodie.",
    source: { method: "text", assetIds: ["asset-jake"], assetHashes: { "asset-jake": "h" } } });
  const mia = makeLockedBlock("p", { kind: "CHARACTER", key: "MIA", label: "Mia", text: "Mia in a cream sweater.",
    source: { method: "text", assetIds: ["asset-mia"], assetHashes: { "asset-mia": "h" } } });
  const setting = makeLockedBlock("p", { kind: "SETTING", key: "APARTMENT", label: "Apartment", text: "A small apartment.",
    source: { method: "text", assetIds: ["asset-room"], assetHashes: { "asset-room": "h" } } });
  const phone = makeLockedBlock("p", { kind: "PROP", key: "SMARTPHONE", label: "Smartphone", text: "A black smartphone.",
    source: { method: "text", assetIds: ["asset-phone"], assetHashes: { "asset-phone": "h" },
      referenceRole: "optional", referenceView: "product", authority: "original-unestablished" } });
  const snapshot = { production: { id: "p" }, lockedBlocks: { [character.id]: character, [mia.id]: mia, [setting.id]: setting, [phone.id]: phone },
    assets: Object.fromEntries(["asset-jake", "asset-mia", "asset-room", "asset-phone"].map((id) => [id, { id, productionId: "p", kind: "image",
      label: id, path: `/tmp/${id}.png`, hash: "h", category: "references", tags: [], createdAt: "", createdBy: "test" }])) } as any;
  const scene = { id: "s1", number: 1, act: 1, title: "Message", location: "Apartment", characters: ["JAKE", "MIA"],
    synopsis: "Jake reads a message on his phone while Mia watches.", action: "He puts the phone down.", dialogue: [], shots: [],
    targetSeconds: 8, status: "written" } as any;
  const identity = { cast: [{ key: "JAKE", name: "Jake", description: "Jake", recurring: true, source: "design", blockId: character.id },
      { key: "MIA", name: "Mia", description: "Mia", recurring: true, source: "design", blockId: mia.id }],
    settings: [{ key: "APARTMENT", name: "Apartment", description: "Apartment", blockId: setting.id }] } as any;
  const refs = sceneReferences(snapshot, identity, scene, [], undefined);
  assert.deepEqual(refs.assets, ["asset-jake", "asset-mia", "asset-room"]);
  assert.deepEqual(refs.pictures?.map((picture) => picture.label), ["Jake", "Mia", "Apartment"],
    "the native prompt generator receives the declared Picture order");
  assert.ok(!refs.pictures?.some((picture) => picture.label === "Smartphone"));
  assert.deepEqual(refs.missing, [], "the optional phone never blocks the scene");
  assert.match(scene.synopsis, /phone/, "the narrative description still stages the phone");
  const plan = referencePlan(snapshot, identity, { verifyFiles: false });
  assert.deepEqual(plan.map((job) => job.key), [], "no mandatory reference jobs remain");
});

test("a user-constrained product keeps its authoritative reference", () => {
  const block = makeLockedBlock("p", { kind: "PROP", key: "BRANDED_CAN", label: "Branded can",
    text: "A specific fictional orange soda can with the client's logo and a matte finish.",
    source: { method: "text", assetIds: [], assetHashes: {}, authority: "user-constrained",
      referenceRole: "required", referenceView: "product", requiredAttributes: ["the exact supplied orange soda logo"] } });
  const snapshot = { production: { id: "p" }, lockedBlocks: { [block.id]: block }, assets: {} } as any;
  const job = referencePlan(snapshot, { cast: [] } as any, { verifyFiles: false })[0];
  assert.equal(job.authority, "user-constrained");
  assert.deepEqual(job.requiredAttributes, ["the exact supplied orange soda logo"]);
  assert.match(job.prompt, /one clean three-quarter view/i);
});
