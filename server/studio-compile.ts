
function stampFor(seconds: number) { const value = Math.max(0, seconds); const minutes = Math.floor(value / 60); const rest = value - minutes * 60; return `0${minutes}:${rest.toFixed(3).padStart(6, "0")}`; }// Compile one written scene into the exact native H3 request Riverfield will render.
//
// The creative intent stays the writer's. The native H3 writer turns it into an H3 prompt; the
// Locked Block composer injects the registry's bytes afterwards; the plan owns the frame geometry.
// Every step has a deterministic fallback so a wording failure never silently changes the model,
// the conditioning mode or the render settings.
import { createHash } from "node:crypto";
import { applyLockedBlocks } from "./locked-blocks.ts";
import { planH3Windows, validatePromptPlan } from "./h3-plan.ts";
import { allocateWindows } from "./pacing.ts";
import { groupShotsIntoWindows } from "./studio-plan.ts";
import { ref2vaShotPrompt } from "./studio-ref2va-prompt.ts";
import { referenceSelection, type SceneReferences } from "./studio-references.ts";
import { segmentIdentities } from "./studio-identity.ts";
import { resolveNativeWriter } from "./workspace-writer.ts";
import type { App } from "./registry.ts";
import type { ProductionSnapshot } from "./production-types.ts";
import type { StudioIdentityState, StudioScenePlan } from "./studio-types.ts";

export type PromptRunner = { generateText(app: App, values: Record<string, unknown>, signal?: AbortSignal): Promise<string> };

const clean = (value: string) => String(value ?? "")
  .replace(/^[\s\S]*?<\/(?:think|analysis)>/i, "")
  .replace(/```[a-z]*\n?/gi, "")
  .replace(/```/g, "")
  .replace(/\s+/g, " ").trim();

/** Bump only when the prompt construction itself changes, never for pacing/allocation changes:
 *  cached native prompts stay valid while their exact request is unchanged. */
export const STUDIO_COMPILE_CACHE_VERSION = 1;

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export type WindowCheckpoint = { index: number; key: string; prompt: string };

/** The scene-level dependency hash. A compiled scene may be reused only while this value is
 *  identical: the written scene, the canonical identity/style, every referenced asset's content,
 *  the native writer system prompts and the production design all participate. */
export function studioSceneCompileKey(input: {
  scene: StudioScenePlan; identity: StudioIdentityState; snapshot: ProductionSnapshot;
  enhancer?: App; style: string; tone: string; language: string; pureT2V: boolean;
  shotContract?: boolean; dialogueFree?: boolean; design?: unknown; refs?: SceneReferences;
}): string {
  const scene = input.scene;
  const systems = input.enhancer ? {
    t2va: resolveNativeWriter(input.enhancer, "t2va").system,
    ref2va: resolveNativeWriter(input.enhancer, "ref2va").system,
  } : null;
  return hashOf({
    version: STUDIO_COMPILE_CACHE_VERSION,
    scene: {
      title: scene.title, location: scene.location, synopsis: scene.synopsis, action: scene.action,
      characters: scene.characters, propIds: scene.propIds ?? [], environmentKey: scene.environmentKey,
      environmentZone: scene.environmentZone, targetSeconds: scene.targetSeconds, transition: scene.transition,
      soundscape: scene.soundscape, music: scene.music, shots: scene.shots, dialogue: scene.dialogue,
    },
    identity: {
      style: input.identity.style, franchise: input.identity.franchise,
      cast: input.identity.cast.map((row) => ({ key: row.key, name: row.name, blockId: row.blockId, description: row.description })),
      settings: input.identity.settings,
    },
    style: input.style, tone: input.tone, language: input.language, pureT2V: input.pureT2V,
    shotContract: !!input.shotContract, dialogueFree: !!input.dialogueFree,
    refs: input.refs ? {
      assets: input.refs.assets.map((id) => ({ id, hash: input.snapshot.assets?.[id]?.hash ?? null })),
      pictures: input.refs.pictures, byBlock: [...input.refs.byBlock],
    } : null,
    systems,
    design: input.design ?? null,
  });
}

const languageTag = (language: string) => {
  const value = language.trim();
  if (!value) return "English";
  return value.charAt(0).toUpperCase() + value.slice(1);
};

function windowBrief(scene: StudioScenePlan, windowShots: ReturnType<typeof groupShotsIntoWindows>[number], input: {
  identity: StudioIdentityState; style: string; tone: string; language: string; seconds: number; index: number; count: number;
  ref2va?: boolean;
}) {
  const cast = new Map(input.identity.cast.map((row) => [row.key, row]));
  const shotLines = windowShots.shots.map((shot, i) => {
    const speaker = shot.speaker ? cast.get(shot.speaker)?.name ?? shot.speaker : shot.line ? cast.get(scene.characters[0] ?? "")?.name ?? "" : "";
    return `Shot ${i + 1} — ${shot.description}${shot.camera ? ` Camera: ${shot.camera}.` : ""}${shot.line ? ` ${speaker || "A character"} says verbatim: "${shot.line}"` : ""}`;
  });
  return [
    `Write ONE MiniMax-H3 audiovisual prompt for one continuous window of ${input.seconds.toFixed(1)} seconds (window ${input.index + 1} of ${input.count}).`,
    `Programme: ${input.identity.productionTitle}. Location: ${scene.location}. Visual style: ${input.style}. Tone: ${input.tone}.`,
    `Scene: ${scene.title} — ${scene.synopsis || scene.action}`,
    `Spoken language inside <d> tags: ${languageTag(input.language)}.`,
    "",
    ...shotLines,
    "",
    `Sound design: ${scene.soundscape || "natural ambience and physical action."}`,
    `Non-diegetic music: ${scene.music || "N/A"}.`,
    "",
    "Requirements:",
    `- The window lasts ${input.seconds.toFixed(1)} seconds. Keep the dialogue word-for-word and preserve every speaker identity.`,
    input.ref2va
      ? "- Use the six-section Ref2VA structure: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music. Cite each attached reference as <Subject N>/<Picture N> and anchor the speaker as (S1) next to its <d> line."
      : "- Use the native H3 structure: integrated_multimodal_description, overall_soundscape, non_diegetic_music.",
    "- Number shots [Shot 1], [Shot 2] with a cut time inside the window. Match the camera moves above; add a reaction or insert shot when it serves the beat.",
    "- Do not add characters, props, subtitles, captions, logos or on-screen text that the scene does not contain.",
    "- Do not describe a different location or a different visual medium.",
    "- Output only the prompt, no commentary.",
  ].join("\n");
}

/** The harness brief for one Ref2VA window: global picture inventory, exact shots and lines. */
function ref2vaWindowBrief(input: {
  scene: StudioScenePlan; windowShots: ReturnType<typeof groupShotsIntoWindows>[number];
  identity: StudioIdentityState; refs: SceneReferences; snapshot: ProductionSnapshot;
  style: string; language: string; seconds: number; index: number; count: number;
}) {
  const castName = (id: string) => input.identity.cast.find(row => row.blockId === id)?.name ?? id;
  const inventory = input.refs.assets.map((id, index) => {
    const asset = input.snapshot.assets?.[id];
    const row = input.identity.cast.find(member => member.blockId &&
      input.snapshot.lockedBlocks?.[member.blockId]?.source?.assetIds?.includes(id));
    const setting = Object.values(input.snapshot.lockedBlocks ?? {}).find(block =>
      block.kind === "SETTING" && block.source?.assetIds?.includes(id));
    const label = row?.name ?? setting?.label ?? asset?.label ?? id;
    const kind = row ? "character" : setting ? "place — empty backdrop, no characters or objects"
      : asset?.category === "props" ? "object" : "reference";
    return `<Picture ${index + 1}> = ${label} (${kind})`;
  });
  const base = input.windowShots.shots[0]?.startSeconds ?? 0;
  const shots = input.windowShots.shots.map((shot, index) => {
    const names = (shot.cast ?? []).map(member => castName(member.id));
    const speaker = shot.speaker ? castName(shot.speaker) : null;
    const lines = (shot.dialogue ?? []).map(line =>
      `${speaker ?? "the speaker"} says verbatim at ${(line.startSeconds - base).toFixed(2)}s: "${line.line}"`).join("; ");
    return `[Shot ${index + 1}] ${shot.size ?? "medium"}, ${shot.camera || "fixed"}. ${shot.description}. Cast: ${names.join(", ") || "none"}. ${lines}`;
  }).join("\n");
  return [
    `Write ONE MiniMax-H3 Ref2VA prompt for window ${input.index + 1}/${input.count} of scene "${input.scene.title}".`,
    `Duration ${input.seconds.toFixed(2)} s. Style: ${input.style}. Location: ${input.scene.location}. Spoken language: ${languageTag(input.language)}.`,
    `Global reference pictures — cite these exact numbers and never renumber them:`,
    ...inventory,
    `Shots in this window:`,
    shots,
    `Write the six sections subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music. Each subject_definitions entry must start \`<Subject N> is ... in <Picture N>\` with the same N as its picture. Every spoken line is verbatim and inside <d>[${languageTag(input.language)}] ...</d>; immediately before it write the speaking subject as \`<Subject N> (S1) says:\`. Use only the pictures above; do not invent characters or props. The place reference is an EMPTY backdrop: it contains no characters, machines, terminals, counters, props or objects. All characters and objects come only from their own pictures. Do not copy or invent any object from the place reference, and never duplicate a character or the machine. The first line starts at the beginning of the window. When the self-checkout machine speaks, its screen is on and shows the pixelated green face with red eyes, black brows and a speaker-grille mouth; when it is silent, the screen is dark and motionless. Return only the prompt.`,
  ].join("\n");
}

/** Repair the LLM's most common Ref2VA label mistake: it writes `<Picture N> is ...` and then
 *  references `<Subject N>` without defining it. Convert the entries and bind the speaker. */
function normalizeRef2vaPrompt(prompt: string, speakerSubject?: number): string {
  let next = prompt;
  const match = /subject_definitions:\s*([\s\S]*?)(?=\n\s*(?:summary|retention_analysis|detailed_description):)/i.exec(next);
  if (match && !/<Subject\s+\d+>/i.test(match[1])) {
    const converted = match[1].replace(/<Picture\s+(\d+)>\s+is\s+([\s\S]*?)(?=(?:<Picture\s+\d+>\s+is)|$)/gi, (_whole, n: string, text: string) => {
      const value = text.trim().replace(/[.\s]+$/, "");
      return `<Subject ${n}> is ${value}, shown in <Picture ${n}>. `;
    }).trim();
    next = next.replace(match[0], `subject_definitions: ${converted}`);
  }
  if (speakerSubject !== undefined &&
      !new RegExp(`<Subject\\s+${speakerSubject}>\\s*\\(S1\\)[\\s\\S]{0,200}<d>`, "i").test(next))
    next = next.replace(/<d>/, `<Subject ${speakerSubject}> (S1) says: <d>`);
  return next;
}

/** A valid H3 prompt when no writer model is available. It keeps the scene's own words. */
export function deterministicH3Prompt(scene: StudioScenePlan, windowShots: ReturnType<typeof groupShotsIntoWindows>[number], input: { style: string; language: string; seconds: number }) {
  const tag = languageTag(input.language);
  let cursor = 0;
  const parts = windowShots.shots.map((shot, index) => {
    const when = index === 0 ? "[Shot 1]" : `[Shot ${index + 1}] At ${(cursor / 24).toFixed(3).padStart(6, "0")} seconds, the camera cuts to`;
    cursor += Math.max(1, Math.round((windowShots.targetSeconds * 24) / windowShots.shots.length));
    const line = shot.line ? ` ${shot.speaker ? shot.speaker.replace(/_/g, " ") : "The character"} says: <d>[${tag}] ${shot.line}</d>` : "";
    return `${when} ${shot.camera ? `${shot.camera}. ` : ""}${shot.description}${line}`;
  });
  return [
    `integrated_multimodal_description: ${parts.join(" ")}`,
    `overall_soundscape: ${scene.soundscape || "Ambient room tone and the physical sounds of the action."}`,
    `non_diegetic_music: ${scene.music || "N/A"}`,
  ].join("\n").replace(/\s+/g, " ").trim();
}

export type CompiledScene = {
  prompts: string[];
  seconds: number;
  frames: number;
  segmentWindows: string;
  fallbackWindows: number;
  warnings: string[];
  issues: string[];
  promptValidation: ReturnType<typeof validatePromptPlan>;
  /** Per-window prompts with their exact request hash, for durable checkpointing. */
  windowCheckpoints: WindowCheckpoint[];
  /** Windows answered from a checkpoint instead of the native writer. */
  reusedWindows: number;
};

/**
 * Compile a scene with the native writer, then compose canonical identities. `global_prompt` is
 * never used here: the scene owns its exact windows.
 */
export async function compileScene(input: {
  scene: StudioScenePlan;
  identity: StudioIdentityState;
  snapshot: ProductionSnapshot;
  directorApp: App;
  enhancer?: App;
  runner?: PromptRunner;
  model?: string;
  /** Installed H3 writer checkpoints to try in order. */
  models?: string[];
  language: string;
  style: string;
  tone: string;
  pureT2V: boolean;
  shotContract?: boolean;
  /** The commission declares no spoken dialogue: silence is intentional, not sparse pacing. */
  dialogueFree?: boolean;
  refs?: SceneReferences;
  explicitCount?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** The harness LLM writes this window; when set, ComfyUI is never asked for text. */
  textTask?: (request: { system: string; prompt: string; maxTokens?: number; images?: string[] }) => Promise<string>;
  /** Durable prompts from an earlier interrupted compilation, keyed by their exact request. */
  cachedWindows?: Array<{ key: string; prompt: string }>;
  /** Prompts compiled before per-window checkpoints existed. Used only when the caller has
   *  verified the scene-level dependency key still matches. */
  legacyPrompts?: string[];
  sceneKey?: string;
  /** Persist each completed window immediately so a later retry reuses it. */
  onWindow?: (checkpoint: WindowCheckpoint) => void;
}): Promise<CompiledScene> {
  const windows = input.shotContract ? input.scene.shots.map(shot => ({
    shots: [shot], targetSeconds: shot.endSeconds! - shot.startSeconds!,
  })) : groupShotsIntoWindows(input.scene);
  const warnings: string[] = [];
  let fallbackWindows = 0;
  let reusedWindows = 0;
  const checkpoints: WindowCheckpoint[] = [];
  const cache = new Map((input.cachedWindows ?? []).map((row) => [row.key, row.prompt]));
  const legacy = input.legacyPrompts && input.legacyPrompts.length === windows.length ? input.legacyPrompts : undefined;
  const promptKey = (system: string, brief: string, index: number, images?: string[]) => hashOf({
    version: STUDIO_COMPILE_CACHE_VERSION,
    sceneKey: input.sceneKey ?? null, index, system, brief, shotContract: !!input.shotContract,
    pureT2V: input.pureT2V,
    images: (images ?? []).map((path) => ({
      path,
      hash: Object.values(input.snapshot.assets ?? {}).find((asset) => asset.path === path)?.hash ?? null,
    })),
  });
  const recordWindow = (index: number, key: string, prompt: string) => {
    checkpoints.push({ index, key, prompt });
    input.onWindow?.({ index, key, prompt });
  };
  const takeCached = (key: string, index: number): string | undefined => {
    const hit = cache.get(key);
    if (hit) { reusedWindows += 1; checkpoints.push({ index, key, prompt: hit }); return hit; }
    // A pre-checkpoint compilation has no per-window key. The caller only passes these prompts
    // after matching the scene dependency key, so their order is the same window order.
    const prior = legacy?.[index];
    if (prior) { reusedWindows += 1; recordWindow(index, key, prior); return prior; }
    return undefined;
  };
  const prompts: string[] = [];
  for (const [index, windowShots] of windows.entries()) {
    let prompt = "";
    if (!input.shotContract && input.enhancer && (input.textTask || input.runner)) {
      const candidates = [...new Set([...(input.models ?? []), ...(input.model ? [input.model] : []), ""])];
      const ref2va = !input.pureT2V && !!input.refs && input.refs.assets.length > 0;
      // The Ref2VA writer must receive the ordered Picture inventory: without it, the model
      // invents subject numbers and the native conditioning images are not associated.
      const brief = ref2va
        ? ref2vaWindowBrief({ scene: input.scene, windowShots, identity: input.identity, refs: input.refs!,
            snapshot: input.snapshot, style: input.style, language: input.language,
            seconds: windowShots.targetSeconds, index, count: windows.length })
        : windowBrief(input.scene, windowShots, {
            identity: input.identity, style: input.style, tone: input.tone, language: input.language,
            seconds: windowShots.targetSeconds, index, count: windows.length, ref2va: false,
          });
      if (input.textTask) {
        const system = resolveNativeWriter(input.enhancer, input.pureT2V ? "t2va" : "ref2va").system;
        const key = promptKey(system, brief, index);
        const cached = takeCached(key, index);
        if (cached) prompt = cached;
        else {
          try {
            prompt = clean(await input.textTask({ system, prompt: brief, maxTokens: 4096 }));
          } catch (error) {
            throw new Error(`NATIVE_WRITER_FAILED: ${input.scene.title}, window ${index + 1}: ${(error as Error).message}`);
          }
          if (prompt) recordWindow(index, key, prompt);
        }
      } else {
        if (!input.runner) throw new Error("HALOGEN_REQUIRED: no native prompt writer is available for this scene.");
        for (const model of candidates) {
          try {
            prompt = clean(await input.runner.generateText(input.enhancer, {
              prompt_mode: input.pureT2V ? "t2va" : "ref2va", ...(model ? { model } : {}), prompt: brief,
            }, input.signal));
            if (prompt) break;
          } catch (error) {
            const message = (error as Error).message ?? "";
            warnings.push(`Native H3 writer (${model || "default"}) failed for ${input.scene.title}, window ${index + 1}: ${message}`);
            if (!/not on the backend|model file|CLIPLoader|not found/i.test(message)) break;
          }
        }
      }
    }
    if (!prompt || prompt.length < 20 || /^(sorry|i cannot|as an ai)/i.test(prompt)) {
      // A configured native writer that returns nothing is a failure, not a licence to substitute
      // a deterministic prompt. Only a genuinely writerless legacy call may synthesise one.
      if (input.textTask || (input.enhancer && input.runner))
        throw new Error(`NATIVE_WRITER_FAILED: ${input.scene.title}, window ${index + 1} returned no usable prompt.`);
      prompt = deterministicH3Prompt(input.scene, windowShots, { style: input.style, language: input.language, seconds: windowShots.targetSeconds });
      fallbackWindows += 1;
    }
    // A Ref2VA writer often writes `<Picture N> is ...`; normalize it to a named Subject bound to
    // that exact Picture so the conditioning image and the prompt cannot drift apart.
    if (!input.pureT2V && input.refs && input.refs.assets.length > 0)
      prompt = normalizeRef2vaPrompt(prompt, undefined);
    if (input.shotContract) {
      const shot = windowShots.shots[0];
      const cast = shot.cast!.map(member => ({ ...member, name: input.identity.cast.find(row => row.blockId === member.id)?.name ?? member.id }));
      const speak = cast.find(member => member.id === shot.speaker);
      const silent = cast.filter(member => member.id !== speak?.id).map(member => member.name);
      const voice = speak
        ? "in a clear, natural voice, conversational pace, at normal volume"
        : "in a flat synthetic adult voice, monotone, measured pace, at normal volume";
      const timeline = shot.dialogue!.map(line =>
        `At ${stampFor(line.startSeconds - (shot.startSeconds ?? 0))}, ${speak?.name ?? line.voice} (S1) ${speak ? "alone speaks" : "speaks off screen"} ${voice}: <d>[${languageTag(input.language)}] ${line.line}</d>.`);
      const ref2va = !input.pureT2V && !!input.refs && input.refs.assets.length > 0;
      const blocking = cast.map(member => {
        const traits = input.snapshot.lockedBlocks[member.id]?.characterTraits;
        const palette = traits ? ` (${Object.entries(traits).map(([name, value]) => `${name}: ${value}`).join(", ")})` : "";
        return `${member.name} at ${member.position}, ${member.depth}${palette}`;
      }).join("; ");
      const framing = cast.length === 0
        ? "Static insert of the place: no people in frame, nothing cropped by the frame edge, all objects centred and fully visible"
        : shot.size === "wide"
        ? "Extreme wide establishing shot, camera 8–10 metres away, characters in the lower third, full bodies head to feet, shelves and ceiling visible above them, no character cropped by the frame edge"
        : shot.size === "medium"
          ? "Chest-up medium two-shot, characters spaced across the frame, no character cropped by the frame edge"
          : "Close shot of the speaking subject alone in frame, no other character visible, the speaking face or screen fully in frame";
      if (ref2va) {
        let generated = "";
        if (input.textTask && input.enhancer) {
          const system = resolveNativeWriter(input.enhancer, "ref2va").system;
          const images = input.refs!.assets.map(id => input.snapshot.assets?.[id]?.path).filter((path): path is string => !!path);
          const brief = ref2vaWindowBrief({ scene: input.scene, windowShots, identity: input.identity, refs: input.refs!,
            snapshot: input.snapshot, style: input.style, language: input.language,
            seconds: windowShots.targetSeconds, index, count: windows.length });
          const key = promptKey(system, brief, index, images);
          const cached = takeCached(key, index);
          if (cached) generated = cached;
          else {
            try {
              const text = clean(await input.textTask({ system, prompt: brief, maxTokens: 4096, images }));
              const speakerSlot = shot.speaker ? input.refs!.byBlock.get(shot.speaker) : undefined;
              generated = normalizeRef2vaPrompt(text, speakerSlot === undefined ? undefined : speakerSlot + 1);
            } catch (error) {
              throw new Error(`HALOGEN_REQUIRED: the native Ref2VA writer failed for ${input.scene.title}, window ${index + 1}: ${(error as Error).message}`);
            }
          }
          if (!(generated.length > 800 && generated.includes("subject_definitions") && generated.includes("detailed_description")))
            throw new Error(`HALOGEN_REQUIRED: the native Ref2VA writer returned an incomplete prompt for ${input.scene.title}, window ${index + 1}.`);
          if (!cached) recordWindow(index, key, generated);
        }
        prompt = generated || ref2vaShotPrompt({ scene: input.scene, shot, cast, speak, silent, snapshot: input.snapshot,
          refs: input.refs!, explicitCount: input.explicitCount ?? 0, language: input.language, style: input.style, framing });
      } else prompt = [
        `integrated_multimodal_description: [Shot 1] ${shot.size} shot, ${shot.camera}. ${framing}. ${input.style}. ${input.scene.location}. ${shot.description.replace(/<[^>]*>/g, "")}`,
        `Exactly ${cast.length} visible characters: ${blocking || "an empty frame"}. Heads at most ${shot.maxHeadHeightPct}% of frame height.`,
        ...(shot.size === "wide" ? ["Full bodies head to feet visible."] : []),
        ...(cast.length >= 3 ? ["Space characters across the frame with at most 20% occlusion."] : []),
        ...timeline, "The first spoken word starts at the start of the shot, never later.",
        ...silent.map(name => `${name} remains completely silent: the slightly open mouth is a resting posture, the lips do not form words, the jaw makes no speaking movements, and no sound is uttered.`),
        `overall_soundscape: ${String(input.scene.soundscape || "").replace(/[^.]*\b(?:voice|voices|says|speaks|speaking|dialogue|whispers|shouts)\b[^.]*\./gi, "").trim() || "natural ambience"}`,
        `non_diegetic_music: ${input.scene.music || "N/A"}`,
      ].join("\n");
    }
    prompts.push(prompt);
  }
  // The writer targets the scene duration; content that cannot fill it stays shorter and is
  // reported, never padded with silence or slow motion.
  const totalSeconds = windows.reduce((sum, window) => sum + window.targetSeconds, 0);
  // Prefer the written content's own length. Stretching a sparse scene to the scaffold
  // duration is exactly the slow-motion/padded-pause failure the pacing contract forbids.
  const contentAllocation = allocateWindows(prompts, { language: input.language });
  const targetAllocation = allocateWindows(prompts, { totalSeconds, language: input.language });
  const contentIsShorter = contentAllocation.plannedFrames + 36 < targetAllocation.plannedFrames;
  const allocation = contentIsShorter ? contentAllocation : targetAllocation;
  if (!input.shotContract && contentIsShorter)
    warnings.push(`${input.scene.title}: the written content fills ${(allocation.plannedFrames / 24).toFixed(2)}s of the ${totalSeconds.toFixed(2)}s scene; the cut is content-sized instead of padded or stretched.`);
  else if (!input.shotContract && allocation.shortfallSeconds > 1.2)
    warnings.push(`${input.scene.title}: ${allocation.shortfallSeconds.toFixed(1)}s of the planned ${totalSeconds.toFixed(1)}s cannot be filled by the written content; the cut will run shorter instead of padding it.`);
  // A canonical SETTING is injected only when it actually names the scene's location. Falling
  // back to the first registry entry pins an unrelated room (a hotel elevator) into every scene
  // and contradicts the written geography, so a location with no block keeps its own description.
  const textSelection = segmentIdentities(input.scene, input.identity);
  // The reference manifest is the authority for what the window actually conditions on. A scene
  // bound by environmentKey, or a plant added through its planter, must not warn about a missing
  // SETTING while its execution manifest already carries that place and subject.
  const selection = referenceSelection(input.refs, { characters: textSelection.characters, ...(textSelection.setting ? { setting: textSelection.setting } : {}) });
  if (!selection.setting && input.identity.settings.length)
    warnings.push(`${input.scene.title}: no canonical SETTING block matches "${input.scene.location}"; the scene keeps its written location and its geography is not pinned.`);
  const identities = windows.map(window => input.shotContract ? { ...selection,
    characters: window.shots[0].cast!.map(member => member.id) } : selection);
  const plan = planH3Windows({
    lengths: input.shotContract ? windows.map(window => Math.round(window.targetSeconds * 24)) : allocation.windows.map((window) => window.length),
    prompts,
    segment_identities: identities,
  });
  let segmentWindows = plan.segment_windows;
  let composed = prompts;
  let issueRows: string[] = [];
  try {
    const applied = applyLockedBlocks({
      app: input.directorApp,
      snapshot: input.snapshot,
      values: {
        production_id: input.snapshot.production.id,
        production_scene_id: input.scene.id,
        flex_mode: input.pureT2V ? "fl2va" : "ref2va",
        ...(input.pureT2V ? { conditioning: "t2v", t2v: true } : {}),
        segment_windows: segmentWindows,
      },
    });
    segmentWindows = String(applied.values.segment_windows ?? segmentWindows);
    const parsed = JSON.parse(segmentWindows) as { windows: Array<{ prompt: string }> };
    composed = parsed.windows.map((window) => window.prompt);
    warnings.push(...applied.report.warnings);
    issueRows = applied.report.segments.flatMap((segment) => segment.issues.map((issue) => `window ${segment.index + 1}: ${issue}`));
  } catch (error) {
    // The composer refusing an identity is a blocking defect, not a licence to render unguarded.
    throw new Error(`The identity composer rejected ${input.scene.title}: ${(error as Error).message}`);
  }
  const promptValidation = validatePromptPlan(composed, JSON.parse(segmentWindows).windows, { language: input.language });
  // An under-filled window is a pacing warning, not a renderable defect: the cut is already
  // content-sized and is never padded with silence. Only empty or over-long prompts block.
  const blockingIssues = promptValidation.issues.filter((issue) => issue.code !== "pacing");
  if (promptValidation.status === "not_performed" || (promptValidation.status === "failed" && blockingIssues.length)) {
    const detail = (blockingIssues.length ? blockingIssues : promptValidation.issues).map((issue) => issue.message).join(" ");
    throw new Error(`Prompt preflight rejected ${input.scene.title}: ${detail || promptValidation.reason || "the composed prompt is not renderable"}`);
  }
  const pacingWarnings = input.dialogueFree ? [] : promptValidation.issues.filter((issue) => issue.code === "pacing").map((issue) => issue.message);
  if (pacingWarnings.length) warnings.push(`${input.scene.title}: pacing remains sparse; the cut is content-sized and is not padded. ${pacingWarnings.join(" ")}`);
  return { prompts: composed, seconds: plan.seconds, frames: plan.frames, segmentWindows,
    fallbackWindows, windowCheckpoints: checkpoints, reusedWindows,
    warnings: [...new Set([...warnings, ...promptValidation.issues
      .filter((issue) => !(input.dialogueFree && issue.code === "pacing"))
      .map((issue) => issue.message)])],
    issues: issueRows, promptValidation };
}
