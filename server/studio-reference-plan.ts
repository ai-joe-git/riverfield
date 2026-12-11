// The reference set a new production must own before its first render: one style plate, one
// sheet per cast entity, one empty plate per environment and one sheet per prop. The studio builds
// this plan from its own locked blocks so a harness never has to invent the images (or their
// prompts) in the chat.
//
// Every job is a text-to-image render from the canonical description plus the canonical style.
// A previous version chained every sheet through the style plate with h3-image-edit: a wrong style
// plate then contaminated every character and environment, and a human turnaround template turned a
// robot into a man in jeans. The chain is now the shared canonical text, not pixels.
import type { ProductionSnapshot } from "./production-types.ts";
import type { StudioIdentityState } from "./studio-types.ts";
import type { StudioDesign, StudioEntityKind } from "./studio-design.ts";
import { entityKindFrom } from "./studio-design.ts";

export type ReferenceJob = {
  blockId: string;
  kind: "STYLE" | "CHARACTER" | "SETTING" | "PROP";
  key: string;
  label: string;
  app: "h3-image";
  category: "references" | "characters" | "environments" | "props";
  prompt: string;
  /** Entity type drives the sheet template and the semantic QA. */
  entityKind?: StudioEntityKind;
};

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const clip = (value: string, max = 720) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);
const NO_TEXT = "No text, no letters, no logo, no watermark.";
const NO_CHARACTERS = "No characters, no people, no robots, no machines, no creatures, no story props.";

/** The image prompts keep the visible craft only: acting, dialogue, sound and story direction
 *  belong in the video prompts, not in a style plate where the model turns them into subjects. */
const ENTITY_CUES = /\b(?:robot|android|droid|machine|seedling|plant|creature|character|battery|ceramic|brushed[- ]metal|three[- ]finger|optical eye|actor|actress)\b/i;
const STORY_CUES = /\b(?:initially|then|afterwards|revives?|wakes?|moves?|responds?|reacts?|appears?|becomes?|story|scene|narrative|light and energy|energy transfer|in response)\b/i;

/** Sentences that describe the world, not an entity standing in it. */
function worldText(value: string): string {
  const text = clean(value).replace(/^[A-Z0-9_ ]+ — /, "");
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) => !ENTITY_CUES.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** Physical appearance only: a reference sheet is not a story beat. */
function appearanceText(value: string): string {
  const text = clean(value);
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) => !STORY_CUES.test(sentence));
  return clean(kept.join(" ")) || text;
}

function visualStyle(value: string): string {
  const text = clean(value);
  const kept = text.split(/(?<=[.!?])\s+/).filter((sentence) =>
    !/\b(?:acting|narrative|dialogue|wordless|sound|music|servo|story|character|emotion|performance|voice|audience|scene)\b/i.test(sentence));
  return clean(kept.join(" ")) || text;
}

/** One still that fixes the medium, palette and light of the production, anchored to its world. */
function stylePrompt(text: string, world?: string) {
  const craft = visualStyle(text).split(/(?<=[.!?])\s+/).filter((sentence) => !ENTITY_CUES.test(sentence)).join(" ");
  const place = worldText(world ?? "");
  return clip(`${clean(craft)} An empty establishing frame of the production's world${place ? `: ${place}` : ""}. Architecture, landscape and light only. ${NO_CHARACTERS} ${NO_TEXT}`);
}

/** Entity-aware turnaround: a robot keeps its mechanical anatomy, a plant keeps its botany. */
function characterPrompt(label: string, text: string, styleText: string, kind: StudioEntityKind) {
  const description = appearanceText(text) || label;
  const style = visualStyle(styleText);
  const template: Record<string, string> = {
    robot: `Reference sheet of the SAME robot from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its mechanical construction: the described body shape, materials, panel lines, joints, eyes or sensors, hands or manipulators, battery indicator and wear. No human skin, no human face, no clothing, no hair, no human anatomy. ${description}`,
    plant: `Botanical reference sheet of the SAME plant or seedling from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its species, stem, leaves, roots, pot or planter and scale. No human anatomy, no face, no clothing, no arms or legs. ${description}`,
    animal: `Reference sheet of the SAME animal from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its species anatomy, fur or feathers, markings, proportions and distinguishing features. No clothing, no human anatomy. ${description}`,
    creature: `Reference sheet of the SAME creature from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its anatomy, surface, proportions, limbs and distinguishing features exactly as described. ${description}`,
    human: `Character reference sheet on a plain pale background: ${description}. Four views of the SAME character — front, three-quarter, profile and back — one identical outfit and one identical proportion in every view, evenly lit.`,
    vehicle: `Reference sheet of the SAME vehicle from four consistent angles — front, three-quarter, profile and back — on a plain pale background. Preserve its shape, materials, markings and distinguishing features. ${description}`,
    object: `Object reference sheet on a plain pale background: ${description}. Four views of the SAME object — front, three-quarter, profile and back — one identical scale and material in every view.`,
    other: `Reference sheet on a plain pale background: ${description}. Four consistent views of the SAME subject — front, three-quarter, profile and back — one identical proportion in every view.`,
  };
  return clip(`${template[kind] ?? template.other} ${style} No other characters, no scenery. ${NO_TEXT}`);
}

/** An empty place: the designed architecture and light, never an accidental character. */
function settingPrompt(label: string, text: string, styleText: string) {
  const description = worldText(text) || label;
  return clip(`Empty environment plate: ${description}. Show the architecture, ground, furniture and light sources named in the description. No people, no characters, no creatures, no vehicles, no text, no logo. ${visualStyle(styleText)}`);
}

function propPrompt(label: string, text: string, styleText: string) {
  const description = clean(text) || label;
  return clip(`Prop reference sheet on a plain pale background: ${description}. Four views of the SAME object — front, three-quarter, profile and top — one identical scale, material and colour in every view. No characters, no scenery. ${visualStyle(styleText)} ${NO_TEXT}`);
}

/**
 * Ordered jobs for the production's missing references. The style plate comes first because it is
 * the visual anchor of the production; every job carries the canonical description and style.
 */
export function referencePlan(snapshot: ProductionSnapshot, studio: Pick<StudioIdentityState, "cast">,
  options: { force?: boolean; style?: string; design?: StudioDesign } = {}): ReferenceJob[] {
  const blocks = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.status !== "archived");
  const castBlocks = new Set(studio.cast.map((row) => row.blockId).filter((value): value is string => !!value));
  const style = blocks.find((block) => block.kind === "STYLE" && clean(block.text));
  // A transcribed plate describes one image, not the production: the authored medium wins.
  const styleText = clean(options.style) || (style ? clean(style.text) : "") || clean(options.design?.style);
  const stylePlate = !options.force && style?.source?.assetIds?.[0] && snapshot.assets[style.source.assetIds[0]] ? style.source.assetIds[0] : undefined;
  const jobs: ReferenceJob[] = [];
  const world = blocks.find((block) => block.kind === "SETTING" && clean(block.text));
  if (style && !stylePlate) {
    jobs.push({ blockId: style.id, kind: "STYLE", key: style.key, label: style.label, app: "h3-image",
      category: "references", prompt: stylePrompt(styleText, world?.text) });
  }
  for (const block of blocks) {
    if (!options.force && block.source?.assetIds?.length) continue;
    if (block.kind === "CHARACTER") {
      if (!castBlocks.has(block.id)) continue;
      const configured = options.design?.entities.find((entity) => entity.key === block.key)?.kind;
      const kind = (block.entityKind as StudioEntityKind | undefined) ?? configured ?? entityKindFrom("", block.label, block.text);
      jobs.push({ blockId: block.id, kind: "CHARACTER", key: block.key, label: block.label, app: "h3-image",
        category: "characters", entityKind: kind, prompt: characterPrompt(block.label, block.text, styleText, kind) });
    } else if (block.kind === "PROP") {
      jobs.push({ blockId: block.id, kind: "PROP", key: block.key, label: block.label, app: "h3-image",
        category: "props", entityKind: "object", prompt: propPrompt(block.label, block.text, styleText) });
    } else if (block.kind === "SETTING") {
      jobs.push({ blockId: block.id, kind: "SETTING", key: block.key, label: block.label, app: "h3-image",
        category: "environments", prompt: settingPrompt(block.label, block.text, styleText) });
    }
    if (jobs.length >= 12) break;
  }
  return jobs;
}
