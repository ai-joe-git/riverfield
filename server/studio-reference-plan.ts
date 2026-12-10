// The reference set a new production must own before its first render: one style plate, one
// sheet per cast character, one empty plate per place. The studio builds this plan from its own
// locked blocks so a harness never has to invent the images (or their prompts) in the chat.
import type { ProductionSnapshot } from "./production-types.ts";
import type { StudioIdentityState } from "./studio-types.ts";

export type ReferenceJob = {
  blockId: string;
  kind: "STYLE" | "CHARACTER" | "SETTING";
  key: string;
  label: string;
  /** h3-image for the first plate, h3-image-edit from it for the rest. */
  app: "h3-image" | "h3-image-edit";
  category: "references" | "characters" | "environments";
  prompt: string;
};

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
const clip = (value: string, max = 620) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

const STYLE_TAIL = "Painted illustration, hard-edged colour fields, airbrushed gradients, no outlines, no paper grain, no text, no letters, no logo.";

/** One still that fixes the medium, palette and light of the production. */
function stylePrompt(text: string) {
  return clip(`${clean(text)} ${STYLE_TAIL} An establishing empty frame of this world: no people, no characters, no objects that belong to one.`);
}

/** A turnaround sheet: the same character, four views, on a plain background. */
function characterPrompt(label: string, text: string, styleText: string) {
  const description = clean(text) || label;
  return clip(`Character reference sheet on a plain pale background: ${description}. Four views of the SAME character — front, three-quarter, profile and back — one identical outfit and one identical proportion in every view, evenly lit. ${clean(styleText)} No other characters, no scenery, no text, no letters, no logo.`);
}

/** An empty place: architecture and light only, because H3 duplicates any prop it also sees as a character. */
function settingPrompt(label: string, text: string, styleText: string) {
  const description = clean(text) || label;
  return clip(`Empty environment plate: ${description}. Only the architecture, the ground and the light sources. No people, no characters, no vehicles, no machines, no screens, no furniture that belongs to a character, no text, no logo. ${clean(styleText)}`);
}

/**
 * Ordered jobs for the production's missing references. The style plate comes first and becomes
 * the edit base for every sheet and plate, so the whole set shares one medium.
 */
export function referencePlan(snapshot: ProductionSnapshot, studio: Pick<StudioIdentityState, "cast">, options: { force?: boolean; style?: string } = {}): ReferenceJob[] {
  const blocks = Object.values(snapshot.lockedBlocks ?? {}).filter((block) => block.status !== "archived");
  const castBlocks = new Set(studio.cast.map((row) => row.blockId).filter((value): value is string => !!value));
  const style = blocks.find((block) => block.kind === "STYLE" && clean(block.text));
  // The authored medium wins over a transcription: an image analysis of one plate describes that
  // plate, it does not define the look of the production.
  const styleText = clean(options.style) || (style ? clean(style.text) : "");
  const jobs: ReferenceJob[] = [];
  const stylePlate = !options.force && style?.source?.assetIds?.[0] && snapshot.assets[style.source.assetIds[0]] ? style.source.assetIds[0] : undefined;
  if (style && !stylePlate) {
    jobs.push({ blockId: style.id, kind: "STYLE", key: style.key, label: style.label, app: "h3-image",
      category: "references", prompt: stylePrompt(styleText) });
  }
  const editBase = stylePlate ?? (jobs[0] ? "PENDING" : undefined);
  const app = editBase ? "h3-image-edit" : "h3-image";
  for (const block of blocks) {
    if (!options.force && block.source?.assetIds?.length) continue;
    if (block.kind === "CHARACTER") {
      if (!castBlocks.has(block.id)) continue;
      jobs.push({ blockId: block.id, kind: "CHARACTER", key: block.key, label: block.label, app,
        category: "characters", prompt: characterPrompt(block.label, block.text, styleText) });
    } else if (block.kind === "SETTING") {
      jobs.push({ blockId: block.id, kind: "SETTING", key: block.key, label: block.label, app,
        category: "environments", prompt: settingPrompt(block.label, block.text, styleText) });
    }
    if (jobs.length >= 8) break;
  }
  return jobs;
}
