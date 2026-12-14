// The authoritative dependency graph of a native episode.
//
// The production catalog is a persistent universe (characters, places, props, historical
// variants). It is not a generation queue. A native episode needs exactly the identities its
// persisted clip plan names, plus the genuine parent of a derivative reference. Everything else
// in the catalog is reusable memory and must never become a mandatory reference job.
//
// One resolver owns that decision. The reference planner, studio_status, the reference bootstrap,
// the compiler preflight and the per-clip Picture manifest all read this graph; none of them
// reinterprets "which references are mandatory" locally.
import type { LockedBlock, ProductionSnapshot, ReferenceRole } from "./production-types.ts";
import { normalizeEntityKey } from "./studio-design.ts";
import { nativeReferenceRole, type NativeClip, type NativeIdentityDefinition, type NativePlan } from "./studio-native.ts";
import { referenceEligibility, type ReferenceEligibility } from "./studio-reference-plan.ts";

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const words = (value: string) => clean(value).toLowerCase().normalize("NFKD")
  .replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);

/** Scene staging, camera position, weather and temporary condition vocabulary. These words may
 *  distinguish two shots of one physical place, but they do not create a second canonical
 *  environment. A different place always contributes a new anchor noun. */
const STAGING_WORDS = new Set([
  "a", "an", "the", "at", "in", "on", "near", "beside", "by", "outside", "inside", "then", "and",
  "of", "to", "from", "with", "without", "view", "angle", "shot", "scene", "staging", "area", "zone",
  "side", "edge", "corner", "close", "wide", "medium", "foreground", "background", "day", "night",
  "morning", "evening", "afternoon", "dawn", "dusk", "sunset", "sunrise", "snowy", "snow", "snowed",
  "frozen", "icy", "rainy", "rain", "stormy", "windy", "foggy", "sunny", "cloudy", "overcast",
  "winter", "spring", "summer", "autumn", "fall", "holiday", "christmas", "halloween", "kiosk",
  "booth", "gate", "entrance", "exit", "line", "queue", "crowded", "empty", "quiet", "busy",
  "aftermath", "tableau", "moment", "time", "later", "earlier", "before", "after", "interior",
  "exterior", "front", "back",
]);

export type NativeDependencyKind = "character" | "setting" | "prop";

export type NativeDependency = {
  key: string;
  label: string;
  kind: NativeDependencyKind;
  role: ReferenceRole;
  /** Mandatory in the current episode (required role), even when it is satisfied by reuse. */
  required: boolean;
  /** 1-based clip numbers that actually use this identity. */
  clips: number[];
  /** The canonical block that owns this identity, when one exists. */
  blockId?: string;
  blockKey?: string;
  /** The accepted block that will actually be submitted for this dependency (own or aliased). */
  resolvedBlockId?: string;
  resolvedBlockKey?: string;
  acceptedAssetId?: string;
  /** An accepted asset for the same physical environment satisfied this dependency. */
  reusedFromKey?: string;
  /** Another missing identity in the same physical environment owns the one generation job. */
  sharedJobKey?: string;
  missingReason?: string;
  /** Required parent keys for a derivative reference job. */
  dependencies: string[];
  identity?: NativeIdentityDefinition;
};

export type NativeClipDependency = {
  index: number;
  title: string;
  characters: string[];
  setting?: string;
  settingBlockKey?: string;
  settingBlockId?: string;
  props: string[];
  /** Props that belong in this clip's ordered Picture manifest. */
  manifestProps: string[];
  /** Ordered dependency keys: characters, then setting, then required props. */
  dependencies: string[];
};

export type NativeDependencyGraph = {
  state: "pending" | "ready";
  /** Every plan identity that the current episode actually uses. */
  identities: NativeDependency[];
  /** Required dependencies with no accepted or reusable asset. */
  missing: NativeDependency[];
  /** Required and optional dependencies already satisfied by an accepted canonical asset. */
  reused: NativeDependency[];
  /** Plan identities that no clip uses (a franchise roster is context, not a cast). */
  unused: string[];
  clips: NativeClipDependency[];
  /** Block ids that need a reference job, parents before derivatives. */
  jobBlockIds: string[];
};

const kindOf = (identity: Pick<NativeIdentityDefinition, "kind">): NativeDependencyKind =>
  identity.kind === "character" ? "character" : identity.kind === "setting" ? "setting" : "prop";
const blockKindOf = (kind: NativeDependencyKind) => kind === "character" ? "CHARACTER" : kind === "setting" ? "SETTING" : "PROP";

const normalizedForms = (value: { key?: string; label?: string; aliases?: string[] }) => new Set([
  normalizeEntityKey(value.key ?? ""),
  normalizeEntityKey(value.label ?? ""),
  ...(value.aliases ?? []).map((alias) => normalizeEntityKey(alias)),
].filter(Boolean));

/** Find the production block that canonically owns a plan identity. Exact key, label or explicit
 *  alias only: a surname or a fuzzy phrase never resolves identity. */
export function identityBlock(snapshot: ProductionSnapshot, identity: NativeIdentityDefinition): LockedBlock | undefined {
  const wanted = normalizedForms(identity);
  const candidates = Object.values(snapshot.lockedBlocks ?? {})
    .filter((block) => block.kind === blockKindOf(kindOf(identity)) && block.status !== "archived")
    .filter((block) => wanted.has(normalizeEntityKey(block.key)) || wanted.has(normalizeEntityKey(block.label))
      || (block.aliases ?? []).some((alias) => wanted.has(normalizeEntityKey(alias))))
    .sort((a, b) => Number(Boolean(b.source?.assetIds?.length)) - Number(Boolean(a.source?.assetIds?.length))
      || Number(b.status === "approved") - Number(a.status === "approved"));
  return candidates[0];
}

function blockForValue(snapshot: ProductionSnapshot, kind: NativeDependencyKind, value: string): LockedBlock | undefined {
  const wanted = normalizeEntityKey(value);
  if (!wanted) return undefined;
  const candidates = Object.values(snapshot.lockedBlocks ?? {})
    .filter((block) => block.kind === blockKindOf(kind) && block.status !== "archived")
    .filter((block) => normalizeEntityKey(block.key) === wanted || normalizeEntityKey(block.label) === wanted
      || (block.aliases ?? []).some((alias) => normalizeEntityKey(alias) === wanted))
    .sort((a, b) => Number(Boolean(b.source?.assetIds?.length)) - Number(Boolean(a.source?.assetIds?.length)));
  return candidates[0];
}

function planIdentity(plan: NativePlan, kind: NativeDependencyKind, value: string): NativeIdentityDefinition | undefined {
  const wanted = normalizeEntityKey(value);
  return plan.identities?.find((identity) => kindOf(identity) === kind
    && (normalizeEntityKey(identity.key) === wanted || normalizeEntityKey(identity.label) === wanted
      || (identity.aliases ?? []).some((alias) => normalizeEntityKey(alias) === wanted)));
}

const anchorsOf = (value: { label: string; key: string }): Set<string> =>
  new Set(words(`${value.label} ${value.key.replace(/_/g, " ")}`).filter((word) => !STAGING_WORDS.has(word)));

const fixtureTokens = (identity: NativeIdentityDefinition | undefined, block: LockedBlock | undefined): Set<string> => {
  const out = new Set<string>();
  for (const phrase of [...(identity?.fixtures ?? []), ...(identity?.zones ?? []), ...(block?.fixtures ?? []), ...(block?.zones ?? [])])
    for (const word of words(phrase)) if (!STAGING_WORDS.has(word) && word.length > 2) out.add(word);
  return out;
};

/** Two identities describe the same physical environment only when their non-staging anchor
 *  nouns are identical AND they share an explicit structured fixture/zone. A different room,
 *  a different building or an unrelated town square always keeps a different anchor set. */
export function samePhysicalEnvironment(
  a: { label: string; key: string; identity?: NativeIdentityDefinition; block?: LockedBlock },
  b: { label: string; key: string; identity?: NativeIdentityDefinition; block?: LockedBlock },
): boolean {
  const aa = anchorsOf(a); const bb = anchorsOf(b);
  if (!aa.size || aa.size !== bb.size || [...aa].some((word) => !bb.has(word))) return false;
  const af = fixtureTokens(a.identity, a.block); const bf = fixtureTokens(b.identity, b.block);
  return [...af].some((word) => bf.has(word));
}

const groupKeyOf = (dep: NativeDependency) => [...anchorsOf(dep)].sort().join("|");

/**
 * Compute the exact visual dependency graph of one native episode from its persisted plan.
 * Pending means the creative plan does not exist yet: the mandatory dependency set is unknown,
 * so no catalog asset is a blocker.
 */
export function nativeDependencyGraph(snapshot: ProductionSnapshot, plan: NativePlan | undefined,
  options: { verifyFile?: boolean } = {}): NativeDependencyGraph {
  if (!plan?.clips?.length)
    return { state: "pending", identities: [], missing: [], reused: [], unused: [], clips: [], jobBlockIds: [] };
  const verifyFile = options.verifyFile !== false;
  const dependencies: NativeDependency[] = [];
  const byIdentity = new Map<string, NativeDependency>();
  const clipRows: NativeClipDependency[] = [];
  const jobBlockIds: string[] = [];
  const addJob = (block: LockedBlock | undefined) => {
    if (block && !jobBlockIds.includes(block.id)) jobBlockIds.push(block.id);
  };

  const dependencyFor = (kind: NativeDependencyKind, value: string): NativeDependency => {
    const identity = planIdentity(plan, kind, value);
    const key = normalizeEntityKey(identity?.key ?? value);
    const mapKey = `${kind}:${key}`;
    const existing = byIdentity.get(mapKey);
    if (existing) return existing;
    const block = identity ? identityBlock(snapshot, identity) : blockForValue(snapshot, kind, value);
    const role = identity ? nativeReferenceRole(identity, plan.clips) : kind === "prop" ? "optional" : "required";
    // A character or environment named by a clip is mandatory even if a stray role says
    // otherwise: the compiler cannot render a visible subject without its accepted image.
    const required = kind === "character" || kind === "setting" ? true : role === "required";
    const eligibility: ReferenceEligibility = block ? referenceEligibility(snapshot, block, { verifyFile })
      : { accepted: false, reason: `${identity?.label ?? clean(value)} has no persisted identity block` };
    const row: NativeDependency = {
      key: identity?.key ?? block?.key ?? normalizeEntityKey(value),
      label: identity?.label ?? block?.label ?? clean(value),
      kind, role, required, clips: [], dependencies: [],
      ...(identity ? { identity } : {}),
      ...(block ? { blockId: block.id, blockKey: block.key } : {}),
      ...(eligibility.accepted && eligibility.asset
        ? { resolvedBlockId: block!.id, resolvedBlockKey: block!.key, acceptedAssetId: eligibility.asset.id }
        : block ? { resolvedBlockId: block.id, resolvedBlockKey: block.key,
          missingReason: eligibility.reason ?? `${block.label} has no accepted canonical asset` }
          : { missingReason: `${identity?.label ?? clean(value)} has no persisted identity block` }),
    };
    dependencies.push(row);
    byIdentity.set(mapKey, row);
    return row;
  };

  // 1. The episode's actual graph: only clip-declared characters, locations and props.
  for (const [index, clip] of plan.clips.entries()) {
    const characters = [...new Set(clip.characters.map((value) => dependencyFor("character", value).key))];
    const setting = dependencyFor("setting", clip.location);
    const props = [...new Set(clip.props.map((value) => dependencyFor("prop", value).key))];
    for (const key of characters) dependencyFor("character", key).clips.push(index + 1);
    if (!setting.clips.includes(index + 1)) setting.clips.push(index + 1);
    for (const key of props) dependencyFor("prop", key).clips.push(index + 1);
    clipRows.push({ index, title: clip.title, characters,
      setting: setting.key,
      ...(setting.resolvedBlockKey ? { settingBlockKey: setting.resolvedBlockKey } : {}),
      ...(setting.resolvedBlockId ? { settingBlockId: setting.resolvedBlockId } : {}),
      props, manifestProps: [],
      dependencies: [...characters, setting.key, ...props] });
  }

  // 2. Environment aliasing: one accepted plate satisfies every shot of the same physical place.
  //    No arbitrary fuzzy match; anchors must be identical and a structured fixture shared.
  const settingDeps = dependencies.filter((row) => row.kind === "setting");
  for (const dep of settingDeps) {
    if (dep.acceptedAssetId) continue;
    const identity = dep.identity;
    const block = dep.blockId ? snapshot.lockedBlocks[dep.blockId] : undefined;
    // An optional variant may fall back to an accepted canonical ancestor, exactly as the
    // compiler's sceneSettingBlock does. A mandatory variant keeps its own identity.
    if (block?.variantOf && block.optional) {
      let current: LockedBlock | undefined = block;
      const seen = new Set<string>();
      while (current?.variantOf && !seen.has(current.id)) {
        seen.add(current.id);
        const parent: LockedBlock | undefined = snapshot.lockedBlocks[current.variantOf];
        if (!parent) break;
        const parentEligibility = referenceEligibility(snapshot, parent, { verifyFile });
        if (parentEligibility.accepted && parentEligibility.asset) {
          dep.resolvedBlockId = parent.id;
          dep.resolvedBlockKey = parent.key;
          dep.acceptedAssetId = parentEligibility.asset.id;
          dep.reusedFromKey = parent.key;
          dep.missingReason = undefined;
          break;
        }
        current = parent;
      }
      if (dep.acceptedAssetId) continue;
    }
    const accepted = Object.values(snapshot.lockedBlocks ?? {})
      .filter((candidate) => candidate.kind === "SETTING" && candidate.status !== "archived" && candidate.id !== dep.blockId)
      .filter((candidate) => referenceEligibility(snapshot, candidate, { verifyFile }).accepted)
      .find((candidate) => samePhysicalEnvironment(
        { label: dep.label, key: dep.key, ...(identity ? { identity } : {}), ...(block ? { block } : {}) },
        { label: candidate.label, key: candidate.key, block: candidate,
          ...(planIdentity(plan, "setting", candidate.key) ? { identity: planIdentity(plan, "setting", candidate.key) } : {}) }));
    if (!accepted) continue;
    const eligibility = referenceEligibility(snapshot, accepted, { verifyFile });
    if (!eligibility.accepted || !eligibility.asset) continue;
    dep.resolvedBlockId = accepted.id;
    dep.resolvedBlockKey = accepted.key;
    dep.acceptedAssetId = eligibility.asset.id;
    dep.reusedFromKey = accepted.key;
    dep.missingReason = undefined;
  }

  // 3. Missing environments of one physical place share a single canonical generation job. The
  //    quietest plate (fewest staging fixtures) is the canonical one; the others reuse it.
  const groups = new Map<string, NativeDependency[]>();
  for (const dep of settingDeps) {
    if (dep.acceptedAssetId || !dep.required) continue;
    const key = groupKeyOf(dep);
    groups.set(key, [...(groups.get(key) ?? []), dep]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const canonical = [...group].sort((a, b) => {
      // The most-used staging of one physical place owns the canonical plate; the other views
      // reuse it. This avoids a minority weather/camera variant dictating the whole environment.
      const af = fixtureTokens(a.identity, a.blockId ? snapshot.lockedBlocks[a.blockId] : undefined).size;
      const bf = fixtureTokens(b.identity, b.blockId ? snapshot.lockedBlocks[b.blockId] : undefined).size;
      return b.clips.length - a.clips.length || af - bf || Math.min(...a.clips) - Math.min(...b.clips) || a.key.localeCompare(b.key);
    })[0];
    for (const dep of group) {
      if (dep === canonical) continue;
      dep.sharedJobKey = canonical.key;
      dep.resolvedBlockId = canonical.blockId;
      dep.resolvedBlockKey = canonical.blockKey;
      dep.missingReason = `${dep.label} is staged at the same physical environment as ${canonical.label}; its accepted plate is reused.`;
    }
  }

  // 4. Genuine derivative jobs depend on their parent plate/sheet. Resolve the chain in order.
  const parentOf = (block: LockedBlock): LockedBlock | undefined =>
    block.variantOf ? snapshot.lockedBlocks[block.variantOf] : undefined;
  const addWithParents = (block: LockedBlock | undefined) => {
    if (!block) return;
    const parent = parentOf(block);
    if (parent && !referenceEligibility(snapshot, parent, { verifyFile }).accepted) addWithParents(parent);
    addJob(block);
  };

  for (const dep of dependencies) {
    if (!dep.required || dep.acceptedAssetId || dep.sharedJobKey) continue;
    const block = dep.blockId ? snapshot.lockedBlocks[dep.blockId] : undefined;
    if (!block) continue;
    addWithParents(block);
    let current = block;
    const seen = new Set<string>();
    while (current.variantOf && !seen.has(current.id)) {
      seen.add(current.id);
      const parent = parentOf(current);
      if (!parent) break;
      if (!dep.dependencies.includes(parent.key)) dep.dependencies.push(parent.key);
      current = parent;
    }
  }

  // 5. Per-clip manifests. Only the declared participants, the resolved environment and the
  //    required/available props of that clip.
  const dependencyByKey = new Map(dependencies.map((row) => [`${row.kind}:${normalizeEntityKey(row.key)}`, row]));
  for (const [index, clip] of plan.clips.entries()) {
    const row = clipRows[index];
    const settingDep = dependencyByKey.get(`setting:${normalizeEntityKey(row.setting ?? "")}`);
    row.settingBlockKey = settingDep?.resolvedBlockKey ?? settingDep?.blockKey ?? row.settingBlockKey;
    row.settingBlockId = settingDep?.resolvedBlockId ?? settingDep?.blockId ?? row.settingBlockId;
    row.manifestProps = row.props.filter((key) => {
      const dep = dependencyByKey.get(`prop:${normalizeEntityKey(key)}`);
      return Boolean(dep && (dep.required || dep.acceptedAssetId));
    });
    row.dependencies = [...row.characters, ...(row.settingBlockKey ? [row.settingBlockKey] : []), ...row.manifestProps];
    void clip;
  }

  const used = new Set<string>();
  for (const row of dependencies) {
    used.add(`${row.kind}:${normalizeEntityKey(row.key)}`);
    if (row.sharedJobKey) used.add(`${row.kind}:${normalizeEntityKey(row.sharedJobKey)}`);
    for (const parent of row.dependencies) used.add(`${row.kind}:${normalizeEntityKey(parent)}`);
  }
  const unused = (plan.identities ?? [])
    .filter((identity) => !used.has(`${kindOf(identity)}:${normalizeEntityKey(identity.key)}`))
    .map((identity) => identity.key);

  const missing = dependencies.filter((row) => row.required && !row.acceptedAssetId && !row.sharedJobKey);
  const reused = dependencies.filter((row) => Boolean(row.acceptedAssetId));
  return { state: "ready", identities: dependencies, missing, reused, unused, clips: clipRows, jobBlockIds };
}
