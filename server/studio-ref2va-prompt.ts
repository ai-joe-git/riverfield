// MiniMax H3 reference-to-video prompt, six-section form.
//
// The T2VA `integrated_multimodal_description` is not the grammar a ref2va request expects: the
// model wants subject_definitions with <Subject N>/<Picture N>, a retention clause, then the
// detailed description where the speaker is anchored as (S1) next to its <d> line. Without that
// anchor the audio encoder guesses who speaks and the opening of the shot turns into babble.
import type { ProductionSnapshot } from "./production-types.ts";
import type { StudioScenePlan, StudioShot } from "./studio-types.ts";
import { matchingSettingBlock, type SceneReferences } from "./studio-references.ts";

const clean = (value: string) => String(value ?? "").replace(/\s+/g, " ").trim();
/** Strip a trailing period so the joined prose never doubles punctuation. */
const sentence = (value: string) => clean(value).replace(/[.\s]+$/, "");
const languageTag = (language: string) => {
  const value = clean(language).toLowerCase();
  if (value.startsWith("fr")) return "French";
  if (value.startsWith("es")) return "Spanish";
  if (value.startsWith("de")) return "German";
  if (value.startsWith("it")) return "Italian";
  if (value.startsWith("pt")) return "Portuguese";
  if (value.startsWith("ja")) return "Japanese";
  if (value.startsWith("zh")) return "Chinese";
  return "English";
};
const stamp = (seconds: number) => {
  const value = Math.max(0, seconds);
  const minutes = Math.floor(value / 60);
  const rest = value - minutes * 60;
  return `0${minutes}:${rest.toFixed(3).padStart(6, "0")}`;
};
const kindOf = (category: string | undefined) =>
  category === "environments" ? "place" : category === "props" ? "object" : "reference";
/** A concise visual description from the canonical locked block. The subject line must carry
 *  the features the reference picture cannot resolve at 0.4 MP, especially a machine's screen
 *  face; a bare label lets H3 invent the face. */
const describeBlock = (value: unknown, maxWords = 55, firstSentence = false) => {
  const text = clean(String(value ?? "")).replace(/^[A-Z0-9 _-]+\s+—\s+/, "");
  if (!text) return "";
  const source = firstSentence ? text.split(/(?<=[.!?])\s+/)[0] ?? text : text;
  return source.split(" ").slice(0, maxWords).join(" ").replace(/[.\s]+$/, "");
};

export type Ref2vaPromptInput = {
  scene: StudioScenePlan;
  shot: StudioShot;
  cast: Array<{ id: string; name: string; position: string; depth: string }>;
  speak?: { id: string; name: string };
  silent: string[];
  snapshot: ProductionSnapshot;
  refs: SceneReferences;
  explicitCount: number;
  language: string;
  style: string;
  framing: string;
};

/** Build the six-section Ref2VA prompt for one native window (one shot). */
export function ref2vaShotPrompt(input: Ref2vaPromptInput): string {
  const { scene, shot, cast, speak, snapshot, refs, explicitCount } = input;
  // Ref2VA pictures are global to the scene: the verified workflow attaches the full ordered
  // reference list and cites <Picture N> by that order, not a per-shot renumbering.
  const pictureOf = (slot: number | undefined) => (slot === undefined ? -1 : slot + 1);
  type Subject = { n: number; picture: number; line: string; member?: string; asset?: string };
  const subjects: Subject[] = [];
  const add = (n: number, picture: number, line: string, extra: Partial<Subject> = {}) => {
    subjects.push({ n, picture, line, ...extra });
  };
  let n = 0;
  // The explicit assets come first in refs.assets; the environment and props are subjects too.
  for (let slot = 0; slot < explicitCount && slot < refs.assets.length; slot += 1) {
    const id = refs.assets[slot];
    const asset = snapshot.assets?.[id];
    if (!asset) continue;
    const picture = pictureOf(slot);
    if (picture <= 0) continue;
    n += 1;
    const owner = Object.values(snapshot.lockedBlocks ?? {}).find((block) => block.source?.assetIds?.includes(id));
    const detail = describeBlock(owner?.text);
    add(n, picture, `<Subject ${n}>: ${detail || clean(asset.label)}, the ${kindOf(asset.category)} in <Picture ${picture}>.`, { asset: id });
  }
  for (const member of cast) {
    const slot = refs.byBlock.get(member.id);
    const picture = pictureOf(slot);
    if (picture <= 0) continue;
    n += 1;
    const block = snapshot.lockedBlocks?.[member.id];
    const traits = block?.characterTraits;
    const machine = /\b(?:machine|robot|terminal|scanner|screen|computer|android)\b/i.test(String(block?.text ?? ""));
    const silentMachine = machine && input.silent.includes(member.name);
    const detail = silentMachine
      ? "a grey kiosk whose screen is switched off, dark and motionless; no pixel face, eyes or mouth is visible"
      : describeBlock(block?.text, machine ? 55 : 28);
    const palette = detail ? "" : traits ? ` (${Object.entries(traits).map(([name, value]) => `${name}: ${value}`).join(", ")})` : "";
    add(n, picture, `<Subject ${n}>: ${member.name}, the ${machine ? "machine" : "character"} in <Picture ${picture}>${detail ? ` — ${detail}` : ""}${palette}.`, { member: member.id });
  }
  if (refs.settingIndex !== undefined) {
    const picture = pictureOf(refs.settingIndex);
    if (picture > 0) {
      n += 1;
      const setting = matchingSettingBlock(snapshot, scene.location);
      const detail = describeBlock(setting?.text, 55, true);
      add(n, picture, `<Subject ${n}>: ${detail || clean(scene.location || "the place")}, the place in <Picture ${picture}>.`);
    }
  }
  const speaker = speak ? subjects.find((subject) => subject.member === speak.id) : undefined;
  const nameOf = (id: string) => cast.find((member) => member.id === id)?.name ?? id;
  const silentSubjects = input.silent
    .map((name) => subjects.find((subject) => subject.member && nameOf(subject.member) === name))
    .filter((subject): subject is Subject => !!subject);
  // A character block may declare its own voice ("Voice: a flat, monotone synthetic adult
  // voice..."). That declaration is the only way a machine, puppet or non-human speaker keeps
  // its intended delivery instead of falling back to the generic human reading.
  const declared = speak
    ? /Voice:\s*([^\n]+)/i.exec(String(snapshot.lockedBlocks?.[speak.id]?.text ?? ""))?.[1]?.trim().replace(/[.\s]+$/, "")
    : undefined;
  const voice = declared ? `with this voice: ${declared}`
    : speak ? "in a clear, natural voice, conversational pace, at normal volume"
    : "in a flat synthetic adult voice, monotone, measured pace, at normal volume";
  // The speaker's line comes immediately after the staging, before any listener-silence
  // sentence. A long silence mandate placed just before <d> makes the listener the nearest
  // antecedent and H3 speaks the line through the wrong face.
  const speakerMachine = speaker && /\b(?:machine|robot|terminal|scanner|screen|computer|android)\b/i.test(String(snapshot.lockedBlocks?.[speak?.id ?? ""]?.text ?? ""));
  const screenOn = speakerMachine
    ? "Its screen is switched on and displays the pixelated green face with red eyes, black brows and an open speaker-grille mouth. "
    : "";
  const lines = (shot.dialogue ?? []).map((line) => {
    const who = speaker ? `<Subject ${speaker.n}>` : "the off-screen voice";
    return `${screenOn}${who} (S1) speaks ${voice}: <d>[${languageTag(input.language)}] ${clean(line.line)}</d>`;
  });
  // A "two-shot" with one human and one machine makes H3 clone the human to fill the second
  // slot. The composition sentence must name exactly one of each. A single medium subject is
  // equally explicit: one subject, no duplicate.
  const machineCast = cast.filter((member) =>
    /\b(?:machine|robot|terminal|scanner|screen|computer|android)\b/i.test(String(snapshot.lockedBlocks?.[member.id]?.text ?? "")));
  let framing = input.framing;
  if (shot.size === "medium") {
    if (cast.length === 1) framing = "Chest-up medium shot of the single subject alone in frame, no duplicate character";
    else if (machineCast.length) framing = "Medium shot of the human character and the machine, each visible exactly once, no duplicate person, both fully in frame";
  }
  const environment = subjects.find((subject) => subject.asset && snapshot.assets?.[subject.asset]?.category === "environments");
  const props = subjects.filter((subject) => subject.asset && snapshot.assets?.[subject.asset]?.category === "props");
  // A wordless window must say so in H3's own vocabulary. The silence mandates alone are not
  // enough: the model fills the gap with babble, and that babble steals the next window's line.
  const noDialogue = lines.length ? "" : " [no dialogue] No character speaks, sings or vocalises in this shot; the only sound is ambience and physical foley.";
  const silence = silentSubjects.map((subject) => {
    const machine = /\b(?:machine|robot|terminal|scanner|screen|computer|android)\b/i.test(String(snapshot.lockedBlocks?.[subject.member ?? ""]?.text ?? ""));
    if (machine) return `<Subject ${subject.n}> is switched off: its screen stays dark and motionless, with no pixel face, eyes, mouth or sound.`;
    return lines.length
      ? `<Subject ${subject.n}> listens silently with his mouth closed and says nothing.`
      : `<Subject ${subject.n}> remains completely silent with his mouth closed, speaking no dialogue. ` +
        "The slightly open mouth is strictly a resting facial posture and not the beginning of speech. " +
        "The lips do not form words or move. The jaw makes no speaking movements. " +
        "The character does not mouth dialogue or utter any sound, remaining completely silent throughout.";
  }).join(" ");
  const positions = subjects
    .filter((subject) => subject.member)
    .map((subject) => {
      const member = cast.find((row) => row.id === subject.member);
      return member ? `<Subject ${subject.n}> at ${member.position}, ${member.depth}` : "";
    })
    .filter(Boolean);
  const description = clean(shot.description).replace(/[<>]/g, "");
  const soundscape = (() => {
    const value = String(scene.soundscape || "")
      .split(/(?<=[.,])\s+/)
      .filter((clause) => !/\b(?:voice|voices|says|speaks|speaking|dialogue|whispers|shouts)\b/i.test(clause))
      .join(" ")
      .replace(/[,\s]+$/, "")
      .trim() || "natural ambience";
    return `${/[.!?]$/.test(value) ? value : `${value}.`} The ambience continues steadily through the whole shot.`;
  })();
  const retention = [
    "Keep the exact identity, palette, proportions, clothing and object details shown in the reference pictures.",
    environment ? `The place is ${`<Subject ${environment.n}>`} and stays the same space.` : "",
    props.length ? `The object${props.length > 1 ? "s are" : " is"} ${props.map((prop) => `<Subject ${prop.n}>`).join(", ")} and stay the same object${props.length > 1 ? "s" : ""}.` : "",
    "Do not add people, extra objects, extra rooms or duplicate a subject.",
  ].filter(Boolean).join(" ");
  return [
    "subject_definitions:",
    ...subjects.map((subject) => subject.line),
    `summary: [reference generation] One ${shot.size ?? "medium"} 2D paper-cutout shot in ${clean(scene.location || "the established place")}.`,
    `retention_analysis: ${retention}`,
    "detailed_description:",
    `[Shot 1] ${shot.size ?? "medium"} shot, ${shot.camera || "fixed eye-level lens"}. ${sentence(framing)}. ${sentence(input.style)}. ${sentence(scene.location)}. ${sentence(description)}.` +
      (lines.length ? ` ${lines.join(" ")}` : "") +
      (positions.length ? ` ${positions.join("; ")}.` : "") +
      (environment ? ` The place is <Subject ${environment.n}>.` : "") +
      (props.length ? ` ${props.map((prop) => `<Subject ${prop.n}>`).join(", ")} ${props.length > 1 ? "are" : "is"} in frame.` : "") +
      (silence ? ` ${silence}` : "") +
      (lines.length ? "" : noDialogue),
    `overall_soundscape: ${soundscape}`,
    `non_diegetic_music: ${clean(scene.music) || "N/A"}`,
  ].join("\n");
}
