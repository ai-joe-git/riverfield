// Production-level visual style resolution.
//
// A prompt is not allowed to decide the medium on its own. In pure T2V the STYLE block is the
// only visual contract the renderer receives, so a prompt that says "Live-action" inside an
// anime production is a contradiction, not a creative note. This module compares the requested
// medium, the canonical STYLE text, the production style, the source-asset catalogue and every
// segment prompt, and reports one explicit resolution.
//
// An intentional change is allowed only when the caller authorizes it AND the canonical STYLE
// block agrees with the requested medium. Riverfield never silently rewrites an approved style.

export type VisualMedium =
  | "anime" | "2d-animation" | "3d-cg" | "live-action" | "photoreal"
  | "stop-motion" | "puppet" | "illustration";

export type StyleAudit = {
  status: "ok" | "unspecified" | "conflict";
  authorized: boolean;
  action: "accepted" | "override_accepted" | "requires_override" | "requires_style_block" | "reject";
  medium: {
    requested: VisualMedium[];
    production: VisualMedium[];
    canonical: VisualMedium[];
    assets: VisualMedium[];
    prompts: VisualMedium[];
  };
  conflicts: Array<{ source: "production" | "canonical" | "assets" | "prompt" | "requested"; index?: number; mediums: VisualMedium[]; message: string }>;
  warnings: string[];
  /** Canonical STYLE text the audit used, if one exists. */
  canonicalText?: string;
  styleBlockId?: string;
};

const RULES: Array<{ medium: VisualMedium; re: RegExp }> = [
  { medium: "live-action", re: /\blive[\s-]?action\b/i },
  { medium: "photoreal", re: /\bphoto[\s-]?real(?:istic)?\b/i },
  { medium: "anime", re: /\banime\b|\bcel[\s-]?animation\b|\bhand[\s-]?drawn\b|\banimated\s+series\b/i },
  { medium: "2d-animation", re: /\b2[\s-]?d[\s-]?(?:animation|animated)\b|\bflat\s+2d\b|\bcutout\s+animation\b/i },
  { medium: "3d-cg", re: /\b3[\s-]?d\b|\bcgi\b|\bcg\s+(?:animation|render)\b|\bcomputed\s+3d\b/i },
  { medium: "stop-motion", re: /\bstop[\s-]?motion\b/i },
  { medium: "puppet", re: /\bpuppet(?:ry)?\b|\bmuppet\b/i },
  { medium: "illustration", re: /\billustrat(?:ion|ed)\b|\bpainted\s+backgrounds?\b/i },
];

/** Every medium explicitly declared by a piece of text, ignoring negated prohibitions. */
export function detectMediums(text: string): VisualMedium[] {
  // "never photoreal", "not live-action", "no 3D CG" are constraints, not declarations.
  const sample = String(text ?? "").replace(/\b(?:never|not|no|avoid|without)\b[^.;!?]*/gi, " ");
  return RULES.filter((rule) => rule.re.test(sample)).map((rule) => rule.medium);
}

/** Media that cannot coexist in one render. Photoreal live action is one family; drawn media another. */
const FAMILY: Record<VisualMedium, "drawn" | "live" | "object"> = {
  anime: "drawn", "2d-animation": "drawn", illustration: "drawn",
  "live-action": "live", photoreal: "live",
  "3d-cg": "object", "stop-motion": "object", puppet: "object",
};

export function styleConflict(a: VisualMedium[], b: VisualMedium[]): boolean {
  if (!a.length || !b.length) return false;
  const families = new Set(a.map((medium) => FAMILY[medium]));
  // 3D CG is its own family, but "anime" and "2D animation" reinforce each other.
  return b.some((medium) => !families.has(FAMILY[medium]));
}

const firstBeat = (prompt: string) => String(prompt ?? "").replace(/<d>[\s\S]*?<\/d>/gi, " ").slice(0, 260);

export type StyleAuditInput = {
  /** What the user asked for, when they said it explicitly (for example "anime"). */
  requested?: string;
  /** The production's own style field. */
  productionStyle?: string;
  /** The canonical STYLE block selected for this segment. */
  styleBlock?: { id: string; text: string };
  /** Labels and tags of style-category assets. */
  assetStyles?: string[];
  prompts: string[];
  /** The plan-wide index of this prompt, so a conflict names the real segment. */
  promptIndex?: number;
  /** The user explicitly authorized a style change in this request. */
  authorized?: boolean;
};

/**
 * Resolve the visual contract before a GPU run. A conflict is fatal unless the caller both
 * authorized the change and supplied a canonical STYLE that already says the new medium.
 */
export function auditVisualStyle(input: StyleAuditInput): StyleAudit {
  const requested = detectMediums(input.requested ?? "");
  const production = detectMediums(input.productionStyle ?? "");
  const canonical = detectMediums(input.styleBlock?.text ?? "");
  const assets = [...new Set((input.assetStyles ?? []).flatMap((text) => detectMediums(text)))];
  const prompts = [...new Set(input.prompts.flatMap((prompt) => detectMediums(firstBeat(prompt))))];
  const conflicts: StyleAudit["conflicts"] = [];
  const warnings: string[] = [];
  const authorized = input.authorized === true;

  const canonicalText = input.styleBlock?.text;
  if (input.styleBlock && production.length && styleConflict(production, canonical))
    conflicts.push({ source: "production", mediums: production, message: `The production style declares ${production.join("/")}, but its canonical STYLE block says ${canonical.join("/") || "no medium"}.` });
  if (canonical.length && assets.length && styleConflict(canonical, assets))
    conflicts.push({ source: "assets", mediums: assets, message: `The canonical STYLE says ${canonical.join("/")}, but the style assets declare ${assets.join("/")}.` });
  if (requested.length && canonical.length && styleConflict(requested, canonical))
    conflicts.push({ source: "requested", mediums: requested, message: `The requested medium is ${requested.join("/")}, but the canonical STYLE is ${canonical.join("/")}.` });
  if (requested.length && !canonical.length && !production.length)
    warnings.push(`The requested medium is ${requested.join("/")} but this production has no canonical STYLE block yet.`);
  input.prompts.forEach((prompt, index) => {
    const mediums = detectMediums(firstBeat(prompt));
    const against = canonical.length ? canonical : production;
    const segmentIndex = input.promptIndex ?? index;
    if (mediums.length && against.length && styleConflict(mediums, against))
      conflicts.push({ source: "prompt", index: segmentIndex, mediums, message: `Segment ${segmentIndex + 1} declares ${mediums.join("/")}, but the canonical STYLE is ${against.join("/")}.` });
    if (mediums.length && !canonical.length && !production.length)
      warnings.push(`Segment ${segmentIndex + 1} declares ${mediums.join("/")} but no canonical STYLE exists to lock it.`);
  });

  const medium = { requested, production, canonical, assets, prompts };
  if (!canonical.length && !production.length && !requested.length)
    return { status: "unspecified", authorized, action: "requires_style_block", medium, conflicts, warnings,
      ...(canonicalText ? { canonicalText } : {}), ...(input.styleBlock ? { styleBlockId: input.styleBlock.id } : {}) };
  if (!conflicts.length)
    return { status: "ok", authorized, action: authorized ? "override_accepted" : "accepted", medium, conflicts, warnings,
      ...(canonicalText ? { canonicalText } : {}), ...(input.styleBlock ? { styleBlockId: input.styleBlock.id } : {}) };
  if (authorized && requested.length && canonical.length && !styleConflict(requested, canonical)) {
    // The requested change is already reflected in the canonical STYLE. Any prompt or asset that
    // still declares the old medium is a real repair, not an authorization.
    return { status: conflicts.length ? "conflict" : "ok", authorized, action: conflicts.length ? "reject" : "override_accepted",
      medium, conflicts, warnings: [...warnings, "The user authorized this style change; the canonical STYLE block already matches the requested medium."],
      ...(canonicalText ? { canonicalText } : {}), ...(input.styleBlock ? { styleBlockId: input.styleBlock.id } : {}) };
  }
  return { status: "conflict", authorized, action: authorized ? "requires_style_block" : "requires_override", medium, conflicts, warnings,
    ...(canonicalText ? { canonicalText } : {}), ...(input.styleBlock ? { styleBlockId: input.styleBlock.id } : {}) };
}

/** The message a refused render gets, naming the exact repair. */
export function styleConflictMessage(audit: StyleAudit): string {
  const detail = audit.conflicts.map((conflict) => conflict.message).join(" ");
  const requested = audit.medium.requested.length ? audit.medium.requested.join("/") : "the requested medium";
  return `STYLE_CONFLICT: ${detail} Rewrite the prompts to the canonical style, or, when the user explicitly asked for a change, draft a STYLE block for ${requested} and pass style_mode:"user_override".`;
}
