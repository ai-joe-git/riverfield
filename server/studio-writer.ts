// The studio's creative writer. A local open-weights model does story and dialogue; this module
// owns the contract: bounded context per act, a strict JSON shape, deterministic repair and a
// never-blocking fallback. It never writes the final H3 prompt: the native H3 writer does that.
import type { ActScaffold, ScaffoldScene } from "./studio-plan.ts";
import { normalizeDialogue, normalizeShots, validateScreenplay, type ScriptValidation } from "./studio-plan.ts";
import type { StudioIdentityCast } from "./studio-types.ts";
import type { StudioDialogue, StudioScenePlan, StudioShot } from "./studio-types.ts";
import { PRODUCTION_DESIGN_SYSTEM, designBrief, normalizeEntityKey, isPlaceholderIdentity, type StudioDesign } from "./studio-design.ts";
import { DESIGN_QA_RUBRIC } from "./studio-design-qa.ts";

export type StudioWriteMode = "outline" | "outline_silent" | "repair" | "revise" | "design" | "design_qa" | "design_adjudicate" | "design_patch";

/** Injected in production by Runner.generateText; a fake in tests. */
export type StudioComplete = (request: { mode: StudioWriteMode; prompt: string; maxTokens?: number; model?: string }) => Promise<string>;

export const STUDIO_WRITER_MODES: StudioWriteMode[] = ["outline", "outline_silent", "repair", "revise", "design", "design_qa", "design_adjudicate", "design_patch"];

export const STUDIO_WRITER_SYSTEM: Record<StudioWriteMode, string> = {
  outline: `You are the showrunner and head writer of a professional film and television studio.
You write a complete, shootable episode for a generative audiovisual pipeline. You are not a chatbot.

Rules:
- Return ONE JSON object and nothing else. No markdown, no commentary, no code fences.
- Write real drama and real comedy: setup, escalation, turn, payoff. Every scene changes something. No filler, no recaps, no trailers, no "in this scene".
- Dialogue is spoken aloud and must sound like these specific people. Keep each line short enough to be said naturally in the time available (about 2.5 words per second, never more than 3.2).
- Use cinematic coverage: reaction close-ups, inserts, shot/reverse-shot, purposeful camera moves — but every beat carries exactly one spoken line. Never write a silent beat: the H3 model invents speech in a wordless window. Put a reaction or an insert inside a speaking beat.
- Describe only what a camera can see or a microphone can hear. No internal thoughts.
- Respect the supplied cast keys exactly. Never invent a different character with a similar name. An original recurring character must be declared in "characters" with its own key.
- Every scene has a concrete location, a physical action, and a consequence.
- The number of scenes, the acts and the approximate seconds per scene are fixed inputs. Meet them.
- Language of all dialogue: the requested language.`,
  outline_silent: `You are the showrunner and head writer of a professional film and television studio.
You write a complete, shootable episode for a generative audiovisual pipeline. You are not a chatbot.

This production has NO SPOKEN DIALOGUE. It is told through visible physical acting, reactions, framing and native sound design.

Rules:
- Return ONE JSON object and nothing else. No markdown, no commentary, no code fences.
- No character speaks. Every beat has "speaker": null and no dialogue. Never write "N/A", "SILENCE", "SFX" or any placeholder as a character or speaker. Never put a sound name in "characters".
- Describe only what a camera can see and a microphone can hear. Sound (servos, ventilation, electrical clicks, ambience, music) belongs in "soundscape" and "music", never in a speaker field.
- Give the story real progression: setup, escalation, turn, payoff. Every scene changes something.
- Use cinematic coverage: wide, medium, close, inserts and match cuts. Every beat carries one visible action; a beat may be long enough to read the action. Do not write dialogue lines.
- Respect the supplied cast keys exactly for on-screen entities. Never invent a person or a speaker.
- Every scene names its canonical "environment" key from the production design and, when the action is staged in a named area or by a fixture, the exact "zone". A camera move, a window, a bench, a door or a control panel stays in the same environment.
- Every scene lists in "props" the exact canonical PROP keys that are visible or used in that scene. Do not list a prop that is irrelevant, and never invent a prop key.
- The number of scenes, the acts and the approximate seconds per scene are fixed inputs.
- Write no narration and no text overlays.`,
  design: PRODUCTION_DESIGN_SYSTEM,
  design_patch: `You patch a structured production design. Return ONLY {"patches":[{"path":"settings[KEY].fixtures","value":[...]}]}. Change only the fields required by the confirmed findings; preserve every unrelated field exactly. No markdown, no commentary.`,
  design_adjudicate: `You are Riverfield's finding adjudicator. Decide ONE design finding. Return ONLY {"status":"confirmed"|"unsupported"|"unverified","reason":"one short sentence"}. Confirmed means the actual design value genuinely omits or contradicts the exact commission evidence. Unsupported means the required attribute is present, the finding is speculative, or it confuses schema representation with a defect. Unverified means the supplied evidence cannot decide. Never include reasoning, deliberation, self-correction, markdown or extra fields.`,
  design_qa: `You are Riverfield's production-design auditor. You compare one proposed structured Production Design against the COMPLETE original commission and report every explicit requirement it omits, contradicts, invents or gets wrong. You are strict about physical geography, fixtures, positions, spatial relationships, counts, materials, story-critical flags, variant parents/optionality, dialogue/audio policy, prohibitions and style. You never invent a requirement that is not in the commission. The design is not the screenplay or the render pipeline: scene definitions, shot lists, duration targets, cast bindings and pipeline stages are downstream and must not be reported as design omissions.\n\n${DESIGN_QA_RUBRIC}`,
  repair: `You repair a broken episodic screenplay for a studio. Return ONLY the corrected JSON object, same shape, no markdown.
Fix exactly the reported problems. Keep every line that is not implicated. Never add placeholders such as "TBD" or "Scene continues". Do not summarise. Preserve the cast keys.`,
  revise: `You revise one scene of a studio screenplay from explicit notes. Return ONLY the corrected scene JSON object, no markdown, same keys. Keep the scene's dramatic function and its cast unless the notes say otherwise.`,
};

/** The art-director task that fixes a new production's medium before any scene exists. */
export const STUDIO_ART_DIRECTOR_SYSTEM = `You are Riverfield's art director. You write the production's canonical STYLE block.

Return one paragraph of 70 to 120 words, nothing else. Fix, in concrete visible properties: the medium and rendering technique; the edge and line treatment; the surface texture and grain; the palette, saturation and value range; the lighting model; the camera and lens language; and how characters are built and animated.

Translate any reference in the commission into the properties that produce that look. Never name a living artist, a studio, a franchise, a film or a copyrighted work. Never name a character, a place or a plot event. No list, no heading, no preamble.`;

export type OutlineContext = {
  brief: string;
  title: string;
  franchise?: string;
  cast: StudioIdentityCast[];
  scaffold: ActScaffold;
  chunk: { act: number; from: number; to: number };
  actTitle: string;
  actPurpose: string;
  language: string;
  tone: string;
  audience: string;
  style: string;
  previous: string;
  secondsPerScene: number;
  shotContract?: boolean;
  /** Places with an approved environment plate; reusing one keeps the shot on a real reference. */
  locations?: string[];
  /** The canonical production design: style, entities, environments, props and constraints. */
  design?: StudioDesign;
  /** The commission asks for no spoken dialogue. */
  dialogueFree?: boolean;
};

const jsonShape = `{
  "title": "episode title",
  "logline": "one sentence",
  "actTitle": "a real act title, not 'Act I'",
  "scenes": [
    {
      "title": "scene title (a place or an event, never 'Scene 1')",
      "location": "human-readable specific place",
      "environment": "ENVIRONMENT_KEY from the production design",
      "zone": "one named area of that environment, or empty",
      "characters": ["CAST_KEY"],
      "props": ["PROP_KEY"],
      "synopsis": "one sentence, spoiler included",
      "action": "what physically happens in this scene, in two or three sentences",
      "seconds": 15,
      "soundscape": "ambient and action sound, one sentence",
      "music": "non-diegetic music, or N/A",
      "beats": [
        { "description": "what the camera sees and what happens", "camera": "shot size and movement", "speaker": "CAST_KEY", "line": "spoken line" },
        { "description": "...", "camera": "...", "speaker": "CAST_KEY", "line": "spoken line" }
      ]
    }
  ]
}`;

/** The cast description matters for a non-human identity: "a terminal with a pixel face"
 *  versus a person is what tells the writer where the voice physically comes from. A tested
 *  library character is already known by name, so its row stays compact. */
const castBrief = (row: OutlineContext["cast"][number]) =>
  row.source === "character-library" ? ""
    : String(row.description ?? "").replace(/\s+/g, " ").trim().split(" ").slice(0, 24).join(" ");

export function buildOutlinePrompt(context: OutlineContext) {
  const count = context.chunk.to - context.chunk.from + 1;
  return [
    `EPISODE: ${context.title}${context.franchise ? ` (${context.franchise})` : ""}`,
    `COMMISSION: ${context.brief}`,
    `LANGUAGE: ${context.language}`,
    `TONE: ${context.tone || "the tone the commission implies"}`,
    `AUDIENCE: ${context.audience || "general"}`,
    `VISUAL STYLE: ${context.style || "derive it from the commission and the cast"}`,
    ...(context.design ? [`PRODUCTION DESIGN (canonical, never contradict it):\n${designBrief(context.design)}`] : []),
    `ACT: ${context.actTitle} — ${context.actPurpose}`,
    `WRITE SCENES ${context.chunk.from}–${context.chunk.to} of the episode (exactly ${count} scenes).`,
    `APPROXIMATE LENGTH PER SCENE: ${context.secondsPerScene} seconds. Total for this act: ${Math.round(context.secondsPerScene * count)} seconds.`,
    ...(context.locations?.length ? [`REUSABLE LOCATIONS (already drawn; when the action happens there, copy one label exactly into "location", otherwise name a new specific place): ${context.locations.join(" | ")}`] : []),
    `CAST (use these exact keys): ${context.cast.map((row) => {
      const brief = castBrief(row);
      return `${row.key} = ${row.name}${row.actor ? ` (${row.actor})` : ""}${brief ? ` — ${brief}` : ""}`;
    }).join("; ") || "invent a small original cast and declare each key"}`,
    context.previous ? `STORY SO FAR (do not repeat it):\n${context.previous}` : "This is the opening of the episode.",
    "",
    "OUTPUT JSON SHAPE:",
    "Be compact: synopsis <= 25 words, action <= 40 words, 2-3 beats per scene, no repeated descriptions.",
    context.dialogueFree ? jsonShape.replace(/"beats": \[[\s\S]*?\n      \]/, `"beats": [
        { "description": "visible action", "camera": "shot size and movement", "speaker": null, "line": "" }
      ]`) : context.shotContract ? jsonShape.replace(/"beats": \[[\s\S]*?\n      \]/, `"staging": {
        "size": "wide", "camera": "fixed eye-level wide lens", "maxHeadHeightPct": 22,
        "cast": [{ "id": "CAST_KEY", "position": "left", "depth": "midground" }]
      },
      "beats": [
        { "id": "shot1", "description": "visible action", "speaker": "CAST_KEY",
          "size": "medium", "camera": "fixed eye-level lens", "maxHeadHeightPct": 55,
          "cast": [{ "id": "CAST_KEY", "position": "left", "depth": "midground" },
                   { "id": "LISTENER_KEY", "position": "right", "depth": "midground" }],
          "startSeconds": 0, "endSeconds": 4,
          "dialogue": [{ "line": "spoken text", "startSeconds": 0.5, "endSeconds": 2.5 }] }
      ]`) : jsonShape,
    "",
    "HARD CONSTRAINTS:",
    `- Exactly ${count} scenes, in chronological order, each carrying its realistic duration in "seconds" (around ${context.secondsPerScene}).`,
    "- 3 to 6 beats per scene. A beat is one camera shot with one action. Put dialogue in the beat that speaks it.",
    context.dialogueFree
      ? "- This production has no spoken dialogue. speaker is null in every beat; dialogue is empty. Carry the story with visible action, reactions, framing and the sound design."
      : context.shotContract
        ? "- Change the visible action at least once per scene while maintaining the established composition."
        : "- At least one beat per scene must be a reaction, an insert or a new angle: no scene is one static shot.",
    context.dialogueFree ? "- Never write a speaker, a line, a voice label or a placeholder character. Sound goes only in soundscape/music." : "- Every spoken line must fit its scene: about 2.5 words per second of that scene, never more than 3.2.",
    "- Scene action must be physically playable with the declared cast and location; no crowd you did not cast.",
    "- The scene location is the one place where its beats physically happen. Never name an exterior or a parking lot while the beats play inside, and never move a scene between places.",
    "- No scene may be pure setup with no change. Cut it or give it a turn.",
    "",
    ...(context.shotContract ? [
      "The shots exhaustively cover scene time in order, with no gaps. Use scene-relative seconds for shots and lines. Leave at least 0.4 s after the last line.",
      "Declare staging per beat: size, camera, maxHeadHeightPct, cast, positions and depth. Every beat is a speaking beat: it shows the speaker and at most one listener (1–2 characters, medium or close). Never write a silent beat — H3 invents speech in a wordless window — so a reaction or insert belongs inside a speaking beat. Keep the scene location and visual style; a character may leave or enter only between beats. Put the single line at the start of its beat (startSeconds 0.5), beat 3–6 s (up to 12 s for a long line), and never place a line at 5–6 s. One line per beat, never four characters in a speaking beat. Use maxHeadHeightPct 22 for wide, 55 for medium and 70 for close. The final scene must explicitly play out every payoff from the brief.",
      "Only the single declared speaker can speak in one beat. Every line has exactly one speaker that physically produces it: put that speaker's key in `speaker`, show it in the beat's cast, and make its face, screen or mouth the visible source of the words. A machine, puppet, animal or screen that is in the cast speaks as itself in its own beat — frame its face or screen and set its key as the speaker; never hand its line to a person and never turn it into an off-screen voice. Reserve `speaker: null` and its `voice` label for a genuinely unseen voice that is not in the cast. Never mix two speakers in one beat; a listener stays silent. If silent, speaker is null and dialogue is []. Keep lines at two spoken words per second. Never put speech in description. Use maxHeadHeightPct 22 for wide, 55 for medium and 70 for close. Three or four visible characters require wide with heads separated and torsos visible. Never exceed four.",
      "Describe concrete actions that remain visible with the sound muted. Keep the visual sentences separate from dialogue and avoid describing mouths in beats with offscreen speakers.",
      "The written running time must fill the target with concrete action, reactions, turns and dialogue. Keep each native shot at least 3 seconds and no longer than 12 seconds. Use 2–3 beats.",
    ] : []),
    "Return the JSON object now.",
  ].join("\n");
}

/** Tolerant JSON extraction: the model may wrap it in prose or a code fence. */
export function extractJson(text: string): unknown {
  const body = String(text ?? "").replace(/^[\s\S]*?```(?:json)?\s*/i, (match) => match.includes("```") ? "" : match).replace(/```[\s\S]*$/i, "");
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  const candidate = (start >= 0 && end > start ? body.slice(start, end + 1) : body)
    .replace(/,\s*([}\]])/g, "$1")
    .replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'");
  return JSON.parse(candidate);
}

const asText = (value: unknown, fallback = "") => cleanText(typeof value === "string" ? value : value == null ? fallback : String(value));
const cleanText = (value: string) => value.replace(/\s+/g, " ").trim();

export type ParsedChunk = {
  title?: string;
  logline?: string;
  actTitle?: string;
  scenes: Array<{
    title: string; location: string; environmentKey?: string; environmentZone?: string; characters: string[]; propIds?: string[];
    synopsis: string; action: string;
    seconds: number; soundscape: string; music: string; shots: StudioShot[]; dialogue: StudioDialogue[];
  }>;
};

export function parseOutline(text: string, context: { castKeys: string[]; propKeys?: string[]; fallbackSeconds: number; dialogueFree?: boolean }): ParsedChunk {
  const raw = extractJson(text) as Record<string, unknown>;
  const rows = Array.isArray(raw?.scenes) ? raw.scenes : Array.isArray(raw) ? raw : [];
  const scenes = rows.slice(0, 12).map((item, index) => {
    const row = (item ?? {}) as Record<string, unknown>;
    const normalizeKey = normalizeEntityKey;
    const castKeys = context.castKeys.map((key) => key.toUpperCase());
    const byNormalized = new Map(castKeys.map((key) => [normalizeKey(key), key]));
    const resolveKey = (value: unknown): string => {
      const raw = String(value ?? "").trim();
      if (!raw || isPlaceholderIdentity(raw)) return "";
      const normalized = normalizeKey(raw);
      return byNormalized.get(normalized)
        ?? castKeys.find((known) => normalizeKey(known) === normalized)
        ?? castKeys.find((known) => normalized.startsWith(normalizeKey(known)) || normalizeKey(known).startsWith(normalized))
        ?? normalized;
    };
    const characters = (Array.isArray(row.characters) ? row.characters : [])
      .map(resolveKey).filter(Boolean)
      .filter((key, index, all) => all.indexOf(key) === index)
      .slice(0, 8);
    const knownProps = new Set((context.propKeys ?? []).map((key) => key.toUpperCase().replace(/[^A-Z0-9]+/g, "_")));
    const propIds = (Array.isArray(row.props) ? row.props : [])
      .map((value) => String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_"))
      .filter((key) => key && (!knownProps.size || knownProps.has(key)))
      .filter((key, index, all) => all.indexOf(key) === index)
      .slice(0, 8);
    const beats = Array.isArray(row.beats) ? row.beats : Array.isArray(row.shots) ? row.shots : [];
    const staging = typeof row.staging === "object" && row.staging !== null ? row.staging as Record<string, unknown> : null;
    const shots = normalizeShots(staging
      ? beats.map(beat => ({ ...staging, ...(beat && typeof beat === "object" ? beat as Record<string, unknown> : {}) }))
      : beats, index + 1);
    for (const shot of shots) {
      if (shot.speaker) shot.speaker = resolveKey(shot.speaker) || undefined;
      if (Array.isArray(shot.cast)) shot.cast = shot.cast.map((member) => ({ ...member, id: resolveKey(member.id) })).filter((member) => member.id);
    }
    const dialogueRows = (Array.isArray(row.dialogue) ? row.dialogue : beats.map((beat) => (beat && typeof beat === "object"
      ? { speaker: (beat as Record<string, unknown>).speaker, line: (beat as Record<string, unknown>).line } : null)))
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const speaker = resolveKey((item as Record<string, unknown>).speaker);
        const line = String((item as Record<string, unknown>).line ?? "").trim();
        return speaker && line ? { ...(item as Record<string, unknown>), speaker } : null;
      })
      .filter(Boolean) as Record<string, unknown>[];
    const dialogue = context.dialogueFree ? [] : normalizeDialogue(dialogueRows, context.castKeys);
    const structured = shots.some(shot => shot.dialogue !== undefined);
    const scriptedDialogue = context.dialogueFree ? [] : structured ? shots.flatMap(shot => (shot.dialogue ?? []).map(line => ({
      line: line.line, speaker: shot.speaker ?? line.voice ?? "AMBIENT", ...(shot.speaker === null ? { offscreen: true } : {}),
    }))) : dialogue;
    if (context.dialogueFree) for (const shot of shots) { delete shot.speaker; delete shot.dialogue; }
    const seconds = Number(row.seconds);
    return {
      title: asText(row.title, `Scene ${index + 1}`).slice(0, 120),
      location: asText(row.location, "the established location").slice(0, 160),
      ...(asText(row.environment, "") ? { environmentKey: normalizeEntityKey(asText(row.environment, "")) } : {}),
      ...(asText(row.zone, "") ? { environmentZone: asText(row.zone, "").slice(0, 120) } : {}),
      characters: context.dialogueFree ? characters : characters.length ? characters : [...new Set(dialogue.map((line) => line.speaker))].filter((key) => key && key !== "AMBIENT"),
      ...(propIds.length ? { propIds } : {}),
      synopsis: asText(row.synopsis, "").slice(0, 600),
      action: asText(row.action, "").slice(0, 1800),
      seconds: Number.isFinite(seconds) && seconds > 0 ? Math.min(150, Math.max(3, seconds)) : context.fallbackSeconds,
      soundscape: asText(row.soundscape, "").slice(0, 500),
      music: asText(row.music, "N/A").slice(0, 500),
      shots, dialogue: scriptedDialogue,
    };
  });
  if (!scenes.length) throw new Error("The writer returned no scenes.");
  return {
    ...(typeof raw?.title === "string" ? { title: asText(raw.title).slice(0, 160) } : {}),
    ...(typeof raw?.logline === "string" ? { logline: asText(raw.logline).slice(0, 600) } : {}),
    ...(typeof raw?.actTitle === "string" ? { actTitle: asText(raw.actTitle).slice(0, 80) } : {}),
    scenes,
  };
}

/** Deterministic, never-failing filler used only after a real writer failure; reported as such. */
export function fallbackScenes(brief: string, scaffold: ScaffoldScene[], cast: StudioIdentityCast[], actOf: (sceneNumber: number) => { title: string; purpose: string }): StudioScenePlan[] {
  const sentences = brief.split(/(?<=[.!?])\s+|\n+/).map(cleanText).filter(Boolean);
  const castKeys = cast.map((row) => row.key);
  return scaffold.map((scene, index) => {
    const sentence = sentences[index % Math.max(1, sentences.length)] || brief;
    const lead = castKeys[index % Math.max(1, castKeys.length)] ?? "AMBIENT";
    const second = castKeys[(index + 1) % Math.max(1, castKeys.length)] ?? lead;
    const shots: StudioShot[] = [
      { id: `s${String(scene.number).padStart(3, "0")}-shot1`, description: `${actOf(scene.number).title}: ${sentence}`, camera: "wide establishing shot, slow push in" },
      { id: `s${String(scene.number).padStart(3, "0")}-shot2`, description: `${second} reacts while ${lead} holds the moment.`, camera: "close-up, static" },
    ];
    return {
      id: scene.id, number: scene.number, act: scene.act, title: scene.title,
      location: "the established setting", characters: [lead], synopsis: sentence,
      action: `${sentence} ${second === lead ? "" : `${second} reacts.`}`.trim(),
      dialogue: [{ speaker: lead, line: sentence.slice(0, 140) }],
      shots, targetSeconds: scene.targetSeconds, transition: "cut",
      soundscape: "Room ambience and the physical sounds of the action.", music: "N/A",
      status: "written", errors: ["written by the deterministic fallback, not by the language model"],
    };
  });
}

export type WriterResult = {
  scenes: StudioScenePlan[];
  title?: string;
  logline?: string;
  actTitles: Record<number, string>;
  writerNotes: string[];
  usedFallback: boolean;
  validation: ScriptValidation;
};

export class StudioWriter {
  private readonly complete: StudioComplete;
  private readonly log: (message: string) => void;
  constructor(complete: StudioComplete, options: { log?: (message: string) => void } = {}) {
    this.complete = complete;
    this.log = options.log ?? (() => undefined);
  }

  private async attempt(context: OutlineContext, scenes: number, previousError?: string): Promise<{ parsed: ParsedChunk; text: string }> {
    const prompt = buildOutlinePrompt(context) + (previousError
      ? `\n\nYour previous answer was rejected: ${previousError}\nReturn a corrected JSON object with exactly ${scenes} scenes.` : "");
    const text = await this.complete({ mode: context.dialogueFree ? "outline_silent" : "outline", prompt, maxTokens: 4096 });
    return { parsed: parseOutline(text, { castKeys: context.cast.map((row) => row.key), propKeys: context.design?.props.map((prop) => prop.key), fallbackSeconds: context.secondsPerScene, dialogueFree: context.dialogueFree }), text };
  }

  async writeEpisode(input: {
    brief: string; title: string; franchise?: string; cast: StudioIdentityCast[]; scaffold: ActScaffold;
    scaffoldScenes: ScaffoldScene[]; actInfo: (act: number) => { title: string; purpose: string };
    language: string; tone: string; audience: string; style: string; shotContract?: boolean;
    locations?: string[]; design?: StudioDesign; dialogueFree?: boolean;
    onProgress?: (done: number, total: number, act: number) => void;
  }): Promise<WriterResult> {
    const all: StudioScenePlan[] = [];
    const actTitles: Record<number, string> = {};
    const writerNotes: string[] = [];
    let usedFallback = false;
    let title = input.title;
    let logline = "";
    let storySoFar = "";
    const chunks = input.scaffold.writerChunks;
    for (const [chunkIndex, chunk] of chunks.entries()) {
      const act = input.scaffold.acts[chunk.act - 1];
      const slots = input.scaffoldScenes.slice(chunk.from - 1, chunk.to);
      const context: OutlineContext = {
        brief: input.brief, title, ...(input.franchise ? { franchise: input.franchise } : {}),
        cast: input.cast, scaffold: input.scaffold, chunk, actTitle: actTitles[chunk.act] ?? act.title,
        actPurpose: act.purpose, language: input.language, tone: input.tone, audience: input.audience,
        style: input.style, previous: storySoFar.slice(-3000), secondsPerScene: input.scaffold.secondsPerScene, shotContract: input.shotContract,
        ...(input.design ? { design: input.design } : {}), ...(input.dialogueFree ? { dialogueFree: true } : {}),
      };
      let parsed: ParsedChunk | undefined;
      let failure = "";
      for (let attempt = 0; attempt < 2 && !parsed; attempt += 1) {
        try {
          parsed = (await this.attempt(context, slots.length, failure || undefined)).parsed;
          if (parsed.scenes.length < slots.length) {
            failure = `Only ${parsed.scenes.length} scenes were returned; ${slots.length} are required.`;
            parsed = undefined;
          }
        } catch (error) {
          failure = (error as Error).message;
          this.log(`studio writer: chunk ${chunkIndex + 1} attempt ${attempt + 1} failed: ${failure}`);
        }
      }
      if (!parsed) {
        usedFallback = true;
        writerNotes.push(`Writer fallback used for scenes ${chunk.from}–${chunk.to}: ${failure}`);
        parsed = { scenes: fallbackScenes(input.brief, slots, input.cast, input.actInfo).map((scene) => ({
          title: scene.title, location: scene.location, characters: scene.characters, props: scene.propIds ?? [], synopsis: scene.synopsis,
          action: scene.action, seconds: scene.targetSeconds, soundscape: scene.soundscape, music: scene.music,
          shots: scene.shots, dialogue: scene.dialogue,
        })) };
      }
      if (parsed.title) title = parsed.title;
      if (parsed.logline) logline = parsed.logline;
      if (parsed.actTitle) actTitles[chunk.act] = parsed.actTitle;
      for (const [offset, slot] of slots.entries()) {
        const written = parsed.scenes[offset];
        if (!written) continue;
        const scene: StudioScenePlan = {
          id: slot.id, number: slot.number, act: slot.act, title: written.title || slot.title,
          location: written.location, characters: written.characters,
          synopsis: written.synopsis || written.action, action: written.action,
          dialogue: written.dialogue, shots: written.shots,
          targetSeconds: input.shotContract ? written.seconds : slot.targetSeconds, transition: offset === slots.length - 1 && chunkIndex === chunks.length - 1 ? "end" : "cut",
          soundscape: written.soundscape, music: written.music, status: "written", attempts: 0,
        };
        all.push(scene);
      }
      storySoFar += `\nScenes ${chunk.from}–${chunk.to}: ` + parsed.scenes.map((scene) => `${scene.title} — ${scene.synopsis || scene.action}`).join(" | ");
      input.onProgress?.(chunkIndex + 1, chunks.length, chunk.act);
    }
    // A missing scene slot is a blocking defect; fill it from the fallback and say so.
    for (const slot of input.scaffoldScenes) {
      if (all.some((scene) => scene.id === slot.id)) continue;
      usedFallback = true;
      writerNotes.push(`Scene ${slot.number} was missing after writing; filled by the fallback.`);
      const filled = fallbackScenes(input.brief, [slot], input.cast, input.actInfo)[0];
      all.push(filled);
    }
    all.sort((a, b) => a.number - b.number);
    const validation = validateScreenplay(all, { requestedSeconds: input.scaffold.acts.reduce((sum, act) => sum + act.seconds, 0), castKeys: input.cast.map((row) => row.key), language: input.language });
    return { scenes: all, ...(title !== input.title ? { title } : {}), ...(logline ? { logline } : {}), actTitles, writerNotes, usedFallback, validation };
  }

  /** Repair only blocking defects once; never loop on subjective notes. */
  async repair(scenes: StudioScenePlan[], issues: ScriptValidation["issues"], ctx: { castKeys: string[]; language: string }): Promise<StudioScenePlan[]> {
    const blocking = issues.filter((issue) => issue.blocking);
    if (!blocking.length) return scenes;
    try {
      const payload = {
        scenes: scenes.map((scene) => ({
          id: scene.id, number: scene.number, title: scene.title, location: scene.location,
          characters: scene.characters, synopsis: scene.synopsis, action: scene.action, seconds: scene.targetSeconds,
          soundscape: scene.soundscape, music: scene.music,
          beats: scene.shots,
        })),
      };
      const text = await this.complete({ mode: "repair", maxTokens: 4096,
        prompt: `LANGUAGE: ${ctx.language}\nFor a shot with structured dialogue: preserve the fixed camera and visible cast. A cast member — including a machine, puppet or object — speaks as itself in its own beat with its key in speaker. Use speaker:null and an explicit voice only for a speaker who is not in the cast. Never put a speaker outside the shot cast. Use scene-relative time and leave at least half a second after the final line of each shot.\nCAST KEYS: ${ctx.castKeys.join(", ")}\nISSUES:\n${blocking.map((issue) => `- scene ${issue.scene}: ${issue.message}`).join("\n")}\n\nSCREENPLAY JSON:\n${JSON.stringify(payload)}` });
      const parsed = parseOutline(text, { castKeys: ctx.castKeys, fallbackSeconds: 10 });
      const byId = new Map(parsed.scenes.map((scene) => [scene.title, scene]));
      return scenes.map((scene) => {
        const fix = parsed.scenes.find((row) => cleanText(row.title) === cleanText(scene.title)) ?? byId.get(scene.title);
        if (!fix) return scene;
        return { ...scene, synopsis: fix.synopsis || scene.synopsis, action: fix.action || scene.action,
          targetSeconds: fix.seconds, dialogue: fix.shots.some(shot => shot.dialogue) ? fix.dialogue : fix.dialogue.length ? fix.dialogue : scene.dialogue,
          shots: fix.shots.length ? fix.shots : scene.shots, characters: fix.characters.length ? fix.characters : scene.characters };
      });
    } catch {
      return scenes;
    }
  }
}
