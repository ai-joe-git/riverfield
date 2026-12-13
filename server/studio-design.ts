// Canonical production design: the one structured pass that reads the original commission and
// fixes the style, the recurring entities (with their kind), the environments and their zones, the
// props and the hard constraints BEFORE any screenplay, reference image or H3 prompt exists.
//
// The design is authored by Riverfield's own writer engine (or the harness model when the caller
// opted into text tasks), and it is persisted on the studio state. Every downstream stage consumes
// it instead of inventing generic identity boilerplate.

export type StudioEntityKind = "human" | "robot" | "plant" | "animal" | "creature" | "object" | "vehicle" | "other";

export type StudioDesignEntity = {
  key: string;
  label: string;
  kind: StudioEntityKind;
  description: string;
  /** Off-screen voice only; empty when the entity does not speak. */
  voice?: string;
  /** A deliberate visual variant of another canonical entity ("winter outfit", "damaged"). */
  variantOf?: string;
  variation?: string;
  optional?: boolean;
};

export type StudioDesignSetting = {
  key: string;
  label: string;
  description: string;
  /** Named areas of the same physical environment (Main Bay, Bench, Window...). */
  zones: string[];
  /** Fixed environmental fixtures that live inside the environment (control panel, beacon, bench). */
  fixtures?: string[];
  /** A deliberate visual variant derived from another canonical setting. */
  variantOf?: string;
  /** What the variant changes ("reverse angle", "lights off", "day to night"). */
  variation?: string;
  /** An optional view may fall back to the canonical environment; a mandatory one must resolve. */
  optional?: boolean;
};

export type StudioDesignProp = { key: string; label: string; description: string;
  /** Story-critical props must resolve before Ref2VA rendering; contextual props may be optional. */
  critical?: boolean;
  /** A deliberate variant of another canonical prop ("opened fuse", "broken key"). */
  variantOf?: string;
  variation?: string;
  optional?: boolean;
};

export type StudioDesign = {
  style: string;
  entities: StudioDesignEntity[];
  settings: StudioDesignSetting[];
  props: StudioDesignProp[];
  constraints: string[];
  /** The commission explicitly asks for no spoken dialogue. */
  dialogueFree: boolean;
};

export const ENTITY_KINDS: StudioEntityKind[] = ["human", "robot", "plant", "animal", "creature", "object", "vehicle", "other"];

export const PRODUCTION_DESIGN_SYSTEM = `You are Riverfield's production designer. You read one commission and return its canonical design as ONE JSON object. No markdown, no commentary.

Return exactly this shape:
{
  "style": "70-120 words of concrete visible style: medium and rendering technique, edge and line treatment, surface texture, palette, saturation, lighting model, camera and lens language",
  "entities": [
    { "key": "ROBO_1", "label": "ROBO-1", "kind": "robot", "description": "complete physical description: shape, proportions, materials, colors, moving parts, face/eyes, hands, distinguishing marks, wear", "voice": "" }
  ],
  "settings": [
    { "key": "ORBITAL_GREENHOUSE", "label": "Orbital Greenhouse", "description": "complete geography, architecture, materials, light sources, layout", "zones": ["Main Bay", "Main Bench", "Observation Window"], "fixtures": ["irrigation console", "seed rack"] }
  ],
  "props": [
    { "key": "PLANTER", "label": "Transparent cylindrical planter", "description": "materials, size, condition, distinguishing features", "critical": true }
  ],
  "constraints": ["no spoken dialogue", "no text overlays"]
}

Rules:
- Preserve EVERY explicit detail of the commission: names, entity types, materials, colors, proportions, wardrobe, props, location geography, lighting, palette, camera language, dialogue policy and prohibitions. Do not contradict or water them down.
- Extract entities from the commission even when it does not label them: a robot is kind "robot", a plant or seedling is "plant", a person is "human", an animal is "animal", a creature is "creature", a prop is "object".
- Never turn a robot, a plant, a machine or an animal into a human. Never add clothing, human anatomy or a human face to a non-human entity.
- One environment is one SETTING with its areas as "zones" and its fixed installations as "fixtures". Do not split one physical place into separate locations just because the screenplay names different areas, camera positions or fixtures.
- Only create a second SETTING for a genuinely different physical place. A different camera angle, a window, a bench, a door or a control panel is a zone or fixture, not a new environment.
- A deliberate visual variant (alternate angle, opened/broken prop, different outfit, damaged vehicle) is a separate entity with "variantOf" set to its canonical key and "variation" describing only what changes. Never use a variant as the canonical identity.
- A prop that is not a character goes in "props", not "entities".
- Put explicit prohibitions and dialogue policy in "constraints" (for example "no spoken dialogue", "no narration", "no text overlays").
- Invent only details the commission leaves open. Keep the JSON compact.`;

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
/** Merge every structured detail field a designer may use, not only "description". A canonical
 *  attribute in `features`, `attributes`, `anatomy`, `materials`, `colors`, `geometry` or `layout`
 *  must survive parsing and reach the reference prompt. */
function detailText(row: Record<string, unknown>): string {
  const flatten = (value: unknown): string[] => {
    if (value === null || value === undefined) return [];
    if (Array.isArray(value)) return value.flatMap(flatten);
    if (typeof value === "object") return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      const text = flatten(item).join(" ");
      return text ? [`${key}: ${text}`] : [];
    });
    const text = clean(value);
    return text ? [text] : [];
  };
  const parts = [
    flatten(row.description), flatten(row.text), flatten(row.appearance),
    flatten(row.features), flatten(row.attributes), flatten(row.anatomy), flatten(row.materials),
    flatten(row.colors), flatten(row.colours), flatten(row.geometry), flatten(row.layout), flatten(row.spatial), flatten(row.details),
  ].flat();
  return clip([...new Set(parts)].join(" "), 1800);
}
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

export function normalizeEntityKey(label: string): string {
  return clean(label).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
}

const PLACEHOLDERS = new Set(["N_A", "NA", "NONE", "NULL", "NIL", "TBD", "UNKNOWN", "UNSET", "EMPTY", "SILENCE", "SILENT",
  "AMBIENT", "AMBIENCE", "SOUND", "SOUNDS", "SFX", "MUSIC", "NOISE", "VOICE", "VO", "NARRATOR", "ANON", "ANONYMOUS"]);

export function isPlaceholderIdentity(label: string): boolean {
  const key = normalizeEntityKey(label);
  if (!key || PLACEHOLDERS.has(key)) return true;
  if (/^(?:NO|NOT)[_ ]?(?:ONE|BODY|DIALOGUE|SPEECH)$/.test(key)) return true;
  return /^(?:N[./ _-]?A|NONE|NULL|TBD|UNKNOWN)$/i.test(clean(label));
}

export function entityKindFrom(value: unknown, label = "", description = ""): StudioEntityKind {
  const raw = clean(value).toLowerCase();
  if (ENTITY_KINDS.includes(raw as StudioEntityKind)) return raw as StudioEntityKind;
  const text = `${label} ${description}`.toLowerCase();
  if (/\b(?:robot|android|droid|machine|automaton|mech|servo)\b/.test(text)) return "robot";
  if (/\b(?:seedling|plant|tree|flower|vine|fern|moss|botanical)\b/.test(text)) return "plant";
  if (/\b(?:cat|dog|bird|horse|animal|fox|wolf|deer|rabbit)\b/.test(text)) return "animal";
  if (/\b(?:creature|beast|alien|monster|spirit)\b/.test(text)) return "creature";
  if (/\b(?:ship|vehicle|car|truck|shuttle|pod)\b/.test(text)) return "vehicle";
  if (/\b(?:man|woman|boy|girl|human|person|people|child|actor|actress|pilot|captain|doctor|soldier|guard|worker|technician|engineer|suit|jacket|jeans|dress|uniform|shirt|coat)\b/.test(text)) return "human";
  if (/\b(?:object|device|tool|prop|planter|container|lamp)\b/.test(text)) return "object";
  return "other";
}

export function detectDialogueFree(brief: string): boolean {
  const text = clean(brief);
  return /\b(?:no spoken dialogue|no dialogue|without (?:any )?(?:spoken )?dialogue|dialogue[- ]free|wordless|no narration|silent film|nonverbal)\b/i.test(text);
}

export function constraintList(brief: string): string[] {
  const text = clean(brief);
  const out: string[] = [];
  const add = (re: RegExp, label: string) => { if (re.test(text)) out.push(label); };
  add(/\bno spoken dialogue\b/i, "no spoken dialogue");
  add(/\bno narration\b/i, "no narration");
  add(/\bno text (?:overlays?|captions?|letters?)\b|\bno (?:logos?|letters?)\b/i, "no text overlays or logos");
  add(/\bno (?:internal )?thoughts?\b/i, "no internal thoughts");
  add(/\bsilhouett/i, "end on the described silhouette if the commission names one");
  return [...new Set(out)];
}

function sentences(text: string): string[] {
  return clean(text).split(/(?<=[.!?])\s+/).map((line) => line.trim()).filter((line) => line.length > 12);
}

function sentencesMatching(brief: string, re: RegExp, limit = 2): string {
  return sentences(brief).filter((line) => re.test(line)).slice(0, limit).join(" ");
}

/** Deterministic design when the writer model is unavailable or returns invalid JSON. It never
 *  replaces the commission with boilerplate: descriptions are lifted from its own sentences. */
export function fallbackDesign(brief: string, title: string): StudioDesign {
  const text = clean(brief);
  const dialogueFree = detectDialogueFree(text);
  const visual = sentencesMatching(text, /\b(?:photo|cinemat|palette|lighting|light|grain|camera|lens|medium|aesthetic|miniature|animation|illustr|tactile|amber|blue|style)\b/i, 3);
  const style = clip([visual, title ? `A ${title} production.` : ""].filter(Boolean).join(" "), 1200) || "live-action cinematic, natural lighting, 16:9";
  const entities: StudioDesignEntity[] = [];
  const pushEntity = (label: string, kind: StudioEntityKind, re: RegExp) => {
    if (entities.some((row) => row.key === normalizeEntityKey(label))) return;
    const description = sentencesMatching(text, re, 2) || label;
    entities.push({ key: normalizeEntityKey(label), label, kind, description: clip(description, 900) });
  };
  const robot = /\b(?:ROBO[ -]?\d|robot|android|droid)\b/i.exec(text)?.[0];
  if (robot) pushEntity(robot.replace(/\s+/g, "-").toUpperCase(), "robot", /\b(?:robot|android|droid|ROBO[ -]?\d)\b/i);
  if (/\bseedling\b/i.test(text)) pushEntity("SEEDLING", "plant", /\bseedling\b/i);
  else if (/\bplant\b/i.test(text)) pushEntity("PLANT", "plant", /\bplant\b/i);
  const human = /\b(?:man|woman|boy|girl|person|child)\b/i.exec(text)?.[0];
  if (human) pushEntity(human.toUpperCase(), "human", new RegExp(`\\b${human}\\b`, "i"));
  const settings: StudioDesignSetting[] = [];
  if (/\bgreenhouse\b/i.test(text)) {
    const zones = [
      /\bmain bay\b/i.test(text) ? "Main Bay" : "",
      /\b(?:main )?bench\b/i.test(text) ? "Main Bench" : "",
      /\bobservation window\b/i.test(text) ? "Observation Window" : "",
    ].filter(Boolean);
    settings.push({ key: "ORBITAL_GREENHOUSE", label: "Orbital Greenhouse", description: clip(sentencesMatching(text, /\b(?:greenhouse|orbital|observation window|bench)\b/i, 3) || text, 900), zones });
  }
  const props: StudioDesignProp[] = [];
  const prop = /\b(?:planter|charging dock|container)\b/i.exec(text)?.[0];
  if (prop) props.push({ key: normalizeEntityKey(prop), label: prop, description: clip(sentencesMatching(text, new RegExp(`\\b${prop}\\b`, "i"), 1) || prop, 500) });
  return { style, entities, settings, props, constraints: constraintList(text), dialogueFree };
}

export function parseProductionDesign(text: string, brief: string, title: string, options: { fallback?: boolean } = {}): StudioDesign {
  const candidate = String(text ?? "");
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate) as Record<string, unknown>; }
  catch (error) {
    // Interactive endpoints may still fall back to a brief-derived design; an autonomous Studio
    // must not fabricate a design from unparseable intelligence output.
    if (options.fallback === false)
      throw new Error(`STUDIO_DESIGN_INVALID: the production designer did not return JSON: ${(error as Error).message}`);
    return fallbackDesign(brief, title);
  }
  const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
  const entities: StudioDesignEntity[] = [];
  for (const row of rows(raw.entities)) {
    const label = clean(row.label || row.key || row.name);
    if (!label || isPlaceholderIdentity(label)) continue;
    const description = detailText(row);
    if (!description) continue;
    const key = normalizeEntityKey(clean(row.key) || label);
    if (entities.some((entity) => entity.key === key)) continue;
    entities.push({ key, label, kind: entityKindFrom(row.kind, label, description), description: clip(description, 1200),
      ...(clean(row.voice) ? { voice: clip(clean(row.voice), 400) } : {}),
      ...(clean(row.variantOf) ? { variantOf: normalizeEntityKey(clean(row.variantOf)) } : {}),
      ...(clean(row.variation) ? { variation: clip(clean(row.variation), 300) } : {}),
      ...(row.optional === true || row.optional === "true" ? { optional: true } : {}) });
  }
  const settings: StudioDesignSetting[] = [];
  for (const row of rows(raw.settings)) {
    const label = clean(row.label || row.key || row.name);
    if (!label || isPlaceholderIdentity(label)) continue;
    const description = detailText(row) || label;
    settings.push({ key: normalizeEntityKey(clean(row.key) || label), label, description: clip(description, 1800),
      zones: (Array.isArray(row.zones) ? row.zones : []).map((zone) => clean(zone)).filter(Boolean).slice(0, 12),
      fixtures: (Array.isArray(row.fixtures) ? row.fixtures : []).map((fixture) => clean(fixture)).filter(Boolean).slice(0, 12),
      ...(clean(row.variantOf) ? { variantOf: normalizeEntityKey(clean(row.variantOf)) } : {}),
      ...(clean(row.variation) ? { variation: clip(clean(row.variation), 300) } : {}),
      ...(row.optional === true || row.optional === "true" ? { optional: true } : {}) });
  }
  const props: StudioDesignProp[] = [];
  for (const row of rows(raw.props)) {
    const label = clean(row.label || row.key || row.name);
    const description = detailText(row);
    if (!label || !description || isPlaceholderIdentity(label)) continue;
    props.push({ key: normalizeEntityKey(clean(row.key) || label), label, description: clip(description, 900),
      ...(row.critical === true || row.critical === "true" ? { critical: true } : {}),
      ...(clean(row.variantOf) ? { variantOf: normalizeEntityKey(clean(row.variantOf)) } : {}),
      ...(clean(row.variation) ? { variation: clip(clean(row.variation), 300) } : {}),
      ...(row.optional === true || row.optional === "true" ? { optional: true } : {}) });
  }
  const constraints = (Array.isArray(raw.constraints) ? raw.constraints : []).map((item) => clean(item)).filter(Boolean).slice(0, 24);
  const fallback = fallbackDesign(brief, title);
  const style = clean(raw.style);
  // "No spoken dialogue other than concise natural dialogue" is a writing instruction, not a
  // dialogue-free commission. Only an unqualified no-dialogue constraint can set the mode, and a
  // brief that requires dialogue or singing always wins.
  const constraintText = constraints.join(" ");
  const deniesDialogue = /\bno (?:spoken )?dialogue\b/i.test(constraintText)
    && !/\b(?:other than|except|aside from|besides)\b/i.test(constraintText);
  const requiresDialogue = /\b(?:dialogue|sing(?:ing|s)?|lyrics?)\b/i.test(brief) && !detectDialogueFree(brief);
  const dialogueFree = detectDialogueFree(brief) || (deniesDialogue && !requiresDialogue);
  return {
    style: style.length >= 40 ? clip(style, 1600) : fallback.style,
    entities: entities.length ? entities : fallback.entities,
    settings: settings.length ? settings : fallback.settings,
    props: props.length ? props : fallback.props,
    constraints: [...new Set([...fallback.constraints, ...constraints])],
    dialogueFree,
  };
}

const BINDING_STOP = new Set(["the", "and", "with", "from", "that", "this", "for", "into", "over", "under", "area", "zone", "view", "shot",
  "reverse", "angle", "camera", "close", "wide", "medium", "perspective", "frame", "cut"]);
const GENERIC_PLACE_WORDS = new Set(["room", "area", "place", "interior", "exterior", "building", "floor", "wall", "walls", "space", "location"]);
const bindingTokens = (value: string) => clean(value).toLowerCase().normalize("NFKD").replace(/[^\w\s]/g, " ").split(/\s+/)
  .filter((word) => word.length > 2 && !BINDING_STOP.has(word));

export type SettingBinding = {
  setting: StudioDesignSetting;
  zone?: string;
  fixture?: string;
  score: number;
  /** Two or more environments bind equally well; an explicit environmentKey is required. */
  ambiguous?: boolean;
  candidates?: Array<{ key: string; label: string; score: number }>;
};

/** Resolve a free-text location to one canonical environment and, when applicable, its zone or
 *  fixture. The production design is the authority: a different camera position, a window, a
 *  bench or a control panel never creates a second physical environment. */
export function bindSetting(settings: StudioDesignSetting[], location: string): SettingBinding | undefined {
  const here = bindingTokens(location);
  if (!here.length) return undefined;
  const hereSet = new Set(here);
  const coverage = (phrase: string) => {
    const words = bindingTokens(phrase);
    if (!words.length) return { matched: 0, ratio: 0, words };
    const matched = words.filter((word) => hereSet.has(word)).length;
    return { matched, ratio: matched / words.length, words };
  };
  let best: SettingBinding | undefined;
  const matches: Array<{ setting: StudioDesignSetting; zone?: string; fixture?: string; score: number }> = [];
  for (const setting of settings) {
    let score = 0;
    let zone: string | undefined;
    let fixture: string | undefined;
    const label = coverage(setting.label);
    const key = coverage(setting.key);
    if (label.matched >= 2 && label.ratio >= 0.4) score = Math.max(score, 0.7 + 0.25 * label.ratio);
    if (key.matched >= 2 && key.ratio >= 0.4) score = Math.max(score, 0.7 + 0.25 * key.ratio);
    for (const candidate of setting.zones ?? []) {
      const row = coverage(candidate);
      if ((row.matched >= 2 && row.ratio >= 0.3)
          || (row.matched >= 1 && here.length <= 2 && row.words.some((word) => hereSet.has(word) && !GENERIC_PLACE_WORDS.has(word)))) {
        const value = 0.8 + 0.15 * row.ratio;
        if (value > score) { score = value; zone = candidate; fixture = undefined; }
      }
    }
    for (const candidate of setting.fixtures ?? []) {
      const row = coverage(candidate);
      if ((row.matched >= 2 && row.ratio >= 0.3)
          || (row.matched >= 1 && here.length <= 2 && row.words.some((word) => hereSet.has(word) && !GENERIC_PLACE_WORDS.has(word)))) {
        const value = 0.78 + 0.15 * row.ratio;
        if (value > score) { score = value; fixture = candidate; zone = zone ?? undefined; }
      }
    }
    if (score >= 0.6) matches.push({ setting, ...(zone ? { zone } : {}), ...(fixture ? { fixture } : {}), score });
  }
  if (!matches.length) return undefined;
  const top = Math.max(...matches.map((row) => row.score));
  const winners = matches.filter((row) => top - row.score <= 0.02);
  best = { ...winners[0], score: top };
  if (winners.length > 1) {
    // Equal evidence is not a decision. The caller must use an explicit environmentKey or repair
    // the design; silently choosing the first room is how zones became parallel sets.
    best.ambiguous = true;
    best.candidates = winners.map((row) => ({ key: row.setting.key, label: row.setting.label, score: row.score }));
  }
  return best;
}

/** One environment owns its named zones: a scene in a zone must not spawn a second set. */
export function settingMatchesLocation(setting: Pick<StudioDesignSetting, "label" | "zones"> & { key?: string; fixtures?: string[] }, location: string): boolean {
  return Boolean(bindSetting([{ key: setting.key ?? "", label: setting.label, description: "", zones: setting.zones ?? [],
    fixtures: setting.fixtures ?? [] }], location));
}

export function designPrompt(brief: string, title: string, durationSeconds: number) {
  return `COMMISSION:\n${brief}\n\nTITLE: ${title}\nDURATION: ${durationSeconds} seconds\n\nReturn the production design JSON now.`;
}

/** A compact text form for the screenplay writer. */
export function designBrief(design: StudioDesign): string {
  const lines = [
    `STYLE: ${design.style}`,
    design.entities.length ? `ENTITIES:\n${design.entities.map((entity) => `- ${entity.key} = ${entity.label} [${entity.kind}] — ${entity.description}${entity.voice ? ` Voice: ${entity.voice}` : ""}`).join("\n")}` : "",
    design.settings.length ? `ENVIRONMENTS:\n${design.settings.map((setting) => `- ${setting.key} = ${setting.label}${setting.zones.length ? ` (areas: ${setting.zones.join(", ")})` : ""}${setting.fixtures?.length ? ` (fixtures: ${setting.fixtures.join(", ")})` : ""} — ${setting.description}`).join("\n")}` : "",
    design.props.length ? `PROPS:\n${design.props.map((prop) => `- ${prop.label} — ${prop.description}`).join("\n")}` : "",
    design.constraints.length ? `HARD CONSTRAINTS:\n${design.constraints.map((constraint) => `- ${constraint}`).join("\n")}` : "",
    design.dialogueFree ? "DIALOGUE: none. This production has no spoken dialogue. Tell the story through visible physical acting, reactions and native sound design." : "",
  ];
  return lines.filter(Boolean).join("\n\n");
}
