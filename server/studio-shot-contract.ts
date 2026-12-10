import { alignDialogue, dialogueTokens, type IntendedUtterance } from "./dialogue-alignment.ts";
import type { ObservationReport } from "./production-types.ts";
import type { StudioIdentityState, StudioScenePlan, StudioShot } from "./studio-types.ts";

const headLimits = { wide: 22, medium: 55, close: 70 } as const;
const key = (value: string) => value.trim().toUpperCase();
/** A beat must fit one native window: short enough to start speaking at once. */
const MIN_BEAT = 3;
const MAX_BEAT = 12;
/** Keep a spoken beat short enough to start talking immediately. */
const MAX_SPEAKING_BEAT = 6;
/** H3 starts talking when its window starts; put the first word just after the cut. */
export const LINE_LEAD = 0.5;
const LINE_TAIL = 1.0;

const round = (value: number) => Math.round(value * 1000) / 1000;
const keyOf = (value: string) => String(value ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
const spokenSeconds = (line: string) => Math.max(0.6, dialogueTokens(line).length / 2.6);

function beatLength(shot: StudioShot): number {
  const line = shot.dialogue?.[0];
  if (!line) return MIN_BEAT;
  return round(Math.min(MAX_BEAT, Math.max(MIN_BEAT, LINE_LEAD + spokenSeconds(line.line) + LINE_TAIL)));
}

/** A speaking beat shows the speaker and at most one listener. A wide tableau may show four. */
export function trimSpeakingCast(shot: StudioShot): StudioShot {
  const cast = shot.cast ?? [];
  const hasSpeech = (shot.dialogue?.length ?? 0) > 0;
  const speaking = hasSpeech ? shot.speaker : null;
  let next: StudioShot = shot;
  // H3 frames bodies tightly: three or four kids in one window become a crammed 38–42% head
  // shot, which is exactly what the gate rejects. A native beat is a one- or two-shot; the
  // ensemble only exists across cuts. This applies to silent beats too.
  if (cast.length > 2) {
    if (speaking) {
      const speaker = cast.find(member => key(member.id) === key(speaking));
      const listener = cast.find(member => key(member.id) !== key(speaking));
      if (speaker) next = { ...next, cast: [speaker, ...(listener ? [listener] : [])] };
    } else {
      next = { ...next, cast: cast.slice(0, 2) };
    }
  }
  // A close-up frames the speaker alone. A listener in a close shot becomes a giant head in
  // the foreground and steals the frame from the subject (the machine screen in particular).
  if (speaking && (next.size ?? "medium") === "close") {
    const speaker = (next.cast ?? []).find(member => key(member.id) === key(speaking));
    if (speaker) next = { ...next, cast: [speaker] };
  }
  if (!hasSpeech && next.speaker) next = { ...next, speaker: null };
  const size = next.size ?? ((next.cast?.length ?? 0) >= 3 ? "wide" : "medium");
  // A one- or two-shot belongs in a medium frame; wide is reserved for an insert or a real
  // ensemble, which this model cannot frame tightly enough to satisfy the contract.
  const resized = (next.cast?.length ?? 0) <= 2 && size === "wide";
  const framed = resized ? "medium" : size;
  return {
    ...next, size: framed,
    maxHeadHeightPct: resized ? headLimits[framed]
      : Math.min(next.maxHeadHeightPct ?? headLimits[framed], headLimits[framed]),
    camera: next.camera || (framed === "wide" ? "Fixed eye-level wide lens" : "Fixed eye-level lens"),
  };
}

type Beat = { shot: StudioShot; seconds: number };

/**
 * Rebuild every scene as a sequence of native beats:
 *   one spoken line per beat, the line at the start of the beat, 3–6 s per beat,
 *   a speaking beat with at most two characters, four only in a silent wide tableau.
 *
 * H3 generates its own voice inside the window; asking it to wait for a mid-window timestamp
 * is what missed every timing gate. Placing the line at the window start makes the timing a
 * property of the cut, not a request to the model.
 */
export function normalizeBeatContract(scene: StudioScenePlan): StudioScenePlan {
  const beats: Beat[] = [];
  for (const [index, shot] of scene.shots.entries()) {
    const lines = shot.dialogue ?? [];
    if (lines.length <= 1) {
      const one = trimSpeakingCast(shot);
      if (one.dialogue?.length === 1) {
        const spoken = spokenSeconds(one.dialogue[0].line);
        one.dialogue = [{ ...one.dialogue[0], startSeconds: LINE_LEAD, endSeconds: round(LINE_LEAD + spoken) }];
      }
      const current = (shot.endSeconds ?? NaN) - (shot.startSeconds ?? NaN);
      // A spoken beat longer than six seconds asks H3 to wait; only a silent tableau may be long.
      const ceiling = one.dialogue?.length ? MAX_SPEAKING_BEAT : MAX_BEAT;
      const fits = Number.isFinite(current) && current >= MIN_BEAT && current <= ceiling &&
        (!one.dialogue?.length || spokenSeconds(one.dialogue[0].line) + LINE_LEAD + 0.3 <= current);
      beats.push({ shot: { ...one, id: one.id || `shot${index + 1}` }, seconds: fits ? round(current) : beatLength(one) });
      continue;
    }
    // Several lines in one window is the failure case: one beat per line, same staging.
    lines.forEach((line, lineIndex) => {
      const spoken = spokenSeconds(line.line);
      const split: StudioShot = trimSpeakingCast({
        ...shot,
        id: `${shot.id || `shot${index + 1}`}-l${lineIndex + 1}`,
        dialogue: [{ ...line, startSeconds: LINE_LEAD, endSeconds: round(LINE_LEAD + spoken) }],
      });
      beats.push({ shot: split, seconds: beatLength(split) });
    });
  }
  // H3 invents speech in every wordless window, whatever the prompt, step count, checkpoint or
  // reference says. The only reliable native window is one with a spoken line, so silent beats are
  // removed and the scene becomes the spoken beats only. The cut is content-sized, never padded.
  const spoken = beats.filter((beat) => (beat.shot.dialogue?.length ?? 0) > 0);
  if (spoken.length && spoken.length < beats.length) beats.splice(0, beats.length, ...spoken);
  const minimum = beats.length * MIN_BEAT;
  const target = Number.isFinite(scene.targetSeconds) && scene.targetSeconds >= minimum
    ? scene.targetSeconds : round(beats.reduce((sum, beat) => sum + beat.seconds, 0));
  rebalance(beats, target);
  let cursor = 0;
  const shots = beats.map(beat => {
    const start = round(cursor);
    const end = round(cursor + beat.seconds);
    cursor = end;
    const dialogue = (beat.shot.dialogue ?? []).map(line => {
      const length = Math.max(0.6, Math.min(spokenSeconds(line.line), Math.max(0.6, end - start - LINE_LEAD - 0.3)));
      return { ...line, startSeconds: round(start + LINE_LEAD), endSeconds: round(start + LINE_LEAD + length) };
    });
    return { ...beat.shot, startSeconds: start, endSeconds: end, dialogue };
  });
  // Mirror the shot dialogue into the scene-level list so validation and receipts stay coherent.
  const dialogue = shots.flatMap(shot => (shot.dialogue ?? []).map(line => ({
    line: line.line, speaker: shot.speaker ?? line.voice ?? "AMBIENT",
    ...(shot.speaker === null ? { offscreen: true as const } : {}),
  })));
  return { ...scene, shots, dialogue, targetSeconds: round(cursor) };
}

/** A silent window with visible faces is the one failure H3 will not obey: it fills the silence
 *  with babble, and that babble steals the next window's line. A silent beat therefore becomes an
 *  insert of the place with no people in frame; every speaking beat keeps its cast. */
export function silenceUnsafeBeats(scene: StudioScenePlan, identity: StudioIdentityState): StudioShot[] {
  const people = identity.cast
    .filter((row) => !/\b(?:machine|robot|terminal|scanner|screen|computer|android|puppet|object)\b/i.test(`${row.name} ${row.description}`))
    .flatMap((row) => String(row.name ?? row.key).split(/\s+/))
    .map((word) => word.replace(/[^A-Za-z0-9]/g, ""))
    .filter((word) => word.length >= 3);
  const speech = /\b(?:mouth|mouths|lip|lips|speaks?|says?|talks?|voice|dialogue|whispers?|shouts?)\b/i;
  return scene.shots.map((shot) => {
    if ((shot.dialogue?.length ?? 0) > 0 || !(shot.cast?.length)) return shot;
    const kept = shot.description.split(/(?<=[.!?])\s+/)
      .filter((sentence) => !speech.test(sentence) &&
        !people.some((word) => new RegExp(`\\b${word}\\b`, "i").test(sentence)));
    const body = kept.join(" ").replace(/\s+/g, " ").trim();
    return {
      ...shot, cast: [], speaker: null, size: "medium", maxHeadHeightPct: 55,
      description: `${body || `A static insert of ${scene.location}.`} No people are in frame.`,
    };
  });
}

/** Grow or shrink the beats so they cover the scene target exactly. */
/** A narrator is a voice, not a body: it never needs a reference image and is never an on-screen
 *  cast member. A writer that declares VOICE/NARRATOR as a character is demoted here, so the
 *  studio neither asks for a picture of a voice nor frames one. */
const VOICE_KEY = /^(VOICE|VOICE_?OVER|NARRATOR|NARRATION|V_?O|ANNOUNCER|NARRATOR_?VOICE)$/i;
const VOICE_TEXT = /\b(unseen narrator|off-?screen voice|voice[- ]?over|only a voice|narrator)\b/i;
/** A key that names a narrator is never a cast identity: no block, no sheet, no reference image. */
export const isVoiceKey = (key: string) => VOICE_KEY.test(String(key ?? "").trim());

export function demoteNarrators(scene: StudioScenePlan, identity: StudioIdentityState): StudioScenePlan {
  const voices = new Map<string, string>();
  for (const row of identity.cast) {
    if (!VOICE_KEY.test(row.key) && !VOICE_TEXT.test(row.description ?? "")) continue;
    if (row.blockId) voices.set(keyOf(row.blockId), row.key);
    voices.set(keyOf(row.key), row.key);
  }
  if (!voices.size) return scene;
  const voiceOf = (id?: string | null) => (id ? voices.get(keyOf(id)) : undefined);
  const shots = scene.shots.map(shot => {
    const speakerVoice = voiceOf(shot.speaker);
    const cast = (shot.cast ?? []).filter(member => !voiceOf(member.id));
    const castVoice = (shot.cast ?? []).map(member => voiceOf(member.id)).find(Boolean);
    if (cast.length === (shot.cast ?? []).length && !speakerVoice) return shot;
    const label = speakerVoice ?? castVoice ?? "voice";
    return {
      ...shot, cast, speaker: speakerVoice ? null : shot.speaker,
      dialogue: (shot.dialogue ?? []).map(line => (line.voice ? line : { ...line, voice: label })),
    };
  });
  return { ...scene, shots, characters: scene.characters.filter(key => !voices.has(keyOf(key))) };
}

/** A phone/screen/hands insert has no face in frame: the line is a voice-over, and the shot must
 *  not claim that a character is visible. Otherwise the QA rejects every frame for a missing cast
 *  member that the framing never promised. */
const INSERT_FRAME = /\b(insert|close(?:[- ]?up)? (?:on|of) (?:the )?(?:phone|screen|monitor|table|letter|note|page|object|hand|keyboard)|in [\w' ]{0,24}hands\b|over[- ]the[- ]shoulder (?:on|of) (?:the )?(?:screen|phone)|hands? (?:hold|holding|type|typing|thumb|scroll)|thumb (?:stops|hovers|presses|types|scrolls))\b/i;
const FACE_FRAME = /\b(face|eyes|mouth|profile|cheek|chin|expression|looks at (her|his|the camera))\b/i;

export function coerceInserts(scene: StudioScenePlan, identity: StudioIdentityState): StudioScenePlan {
  let changed = false;
  const shots = scene.shots.map(shot => {
    const text = String(shot.description ?? "");
    if (!INSERT_FRAME.test(text) || FACE_FRAME.test(text) || !(shot.cast ?? []).length) return shot;
    const row = identity.cast.find(member => member.blockId === shot.speaker) ?? identity.cast.find(member => member.key === shot.speaker);
    const first = identity.cast.find(member => (shot.cast ?? []).some(cast => cast.id === member.blockId));
    const voice = row?.key ?? first?.key ?? "voice";
    changed = true;
    return { ...shot, cast: [], speaker: null,
      dialogue: (shot.dialogue ?? []).map(line => (line.voice ? line : { ...line, voice })) };
  });
  return changed ? { ...scene, shots } : scene;
}

/** The shortest beat that still fits its spoken line: a long line can never be squeezed under
 *  its own speech time, or the shot contract rejects the beat for invalid timing. */
function speechFloor(beat: Beat) {
  const line = beat.shot.dialogue?.[0];
  if (!line) return MIN_BEAT;
  return round(Math.max(MIN_BEAT, Math.min(MAX_BEAT, LINE_LEAD + spokenSeconds(line.line) + LINE_TAIL)));
}

function rebalance(beats: Beat[], target: number) {
  const total = () => beats.reduce((sum, beat) => sum + beat.seconds, 0);
  let guard = 0;
  while (total() > target + 0.001 && guard++ < 500) {
    let index = -1;
    for (let i = beats.length - 1; i >= 0; i -= 1) {
      if (beats[i].seconds > speechFloor(beats[i]) + 0.001) { index = i; break; }
    }
    if (index < 0) break;
    beats[index].seconds = round(Math.max(speechFloor(beats[index]), beats[index].seconds - 0.1));
  }
  while (total() < target - 0.001 && guard++ < 1000) {
    // Spread the extra time across short beats first; only a long line may exceed six seconds.
    const candidate = beats.find(beat => beat.seconds < MAX_SPEAKING_BEAT - 0.001)
      ?? beats.find(beat => beat.seconds < MAX_BEAT - 0.001);
    if (!candidate) break;
    candidate.seconds = round(Math.min(candidate.seconds < MAX_SPEAKING_BEAT ? MAX_SPEAKING_BEAT : MAX_BEAT,
      candidate.seconds + 0.1));
  }
  const rest = round(target - total());
  const last = beats.at(-1);
  if (rest >= MIN_BEAT - 0.001 && last) {
    // A remainder too small to extend a beat becomes a silent coda with the last tableau.
    beats.push({ shot: { ...last.shot, id: `${last.shot.id}-coda`, dialogue: [], speaker: null }, seconds: round(Math.min(MAX_BEAT, rest)) });
  } else if (last && rest > 0) {
    last.seconds = round(last.seconds + rest);
  }
}

/** Kept for callers that only need the old widen pass. */
export function widenStudioEnsemble(scene: StudioScenePlan): StudioScenePlan {
  return { ...scene, shots: scene.shots.map(shot => trimSpeakingCast(shot)) };
}

export function retimeStudioShots(scene: StudioScenePlan): StudioScenePlan {
  const count = scene.shots.length;
  const span = scene.targetSeconds / count;
  if (!Number.isFinite(span) || span < 3 || span > 15) return scene;
  let expected = 0;
  const usable = scene.shots.every(shot => {
    const start = shot.startSeconds ?? NaN, stop = shot.endSeconds ?? NaN;
    const ok = Math.abs(start - expected) <= 0.025 && stop - start >= 3 && stop - start <= 15;
    expected = stop;
    return ok;
  });
  const retainGrid = usable && Math.abs(expected - scene.targetSeconds) <= 0.05;
  return { ...scene, shots: scene.shots.map((shot, index) => {
    const startSeconds = retainGrid ? shot.startSeconds! : index * span;
    const endSeconds = retainGrid ? shot.endSeconds! : (index + 1) * span;
    let previous = startSeconds;
    const timed = retainGrid && (shot.dialogue ?? []).every(line => {
      const length = line.endSeconds - line.startSeconds;
      const valid = line.startSeconds >= previous && line.endSeconds <= endSeconds - 0.35 &&
        length > 0 && dialogueTokens(line.line).length <= 3.4 * length;
      previous = line.endSeconds;
      return valid;
    });
    let cursor = startSeconds + LINE_LEAD;
    const dialogue = timed ? shot.dialogue : shot.dialogue?.map(line => {
      const length = Math.max(0.5, dialogueTokens(line.line).length / 2.6);
      const next = { ...line, startSeconds: cursor, endSeconds: cursor + length };
      cursor = next.endSeconds + 0.4;
      return next;
    });
    return { ...shot, startSeconds, endSeconds, dialogue };
  }) };
}

export function bindStudioShots(scene: StudioScenePlan, identity: StudioIdentityState): StudioShot[] {
  const aliases = new Map(identity.cast.flatMap(row => row.blockId ? [
    [key(row.key), row.blockId], [key(row.blockId), row.blockId],
  ] as [string, string][] : []));
  let end = 0;
  if (!scene.shots.length) throw new Error("Shot contract: no shots were written.");
  return scene.shots.map(shot => {
    const fail = (reason: string): never => { throw new Error(`Shot contract ${scene.title} / ${shot.id}: ${reason}`); };
    if (!shot.size || !shot.camera || !shot.cast || !shot.dialogue || shot.speaker === undefined)
      return fail("explicit size, camera, cast, speaker and dialogue are required.");
    const start = shot.startSeconds ?? NaN;
    const stop = shot.endSeconds ?? NaN;
    if (!Number.isFinite(start) || !Number.isFinite(stop) || Math.abs(end - start) > 0.025 || stop - start < 3 || stop - start > 12.01)
      return fail("shot timing must be consecutive, with 3–12 seconds per native window.");
    const cast = shot.cast.map(member => ({
      ...member, id: aliases.get(key(member.id)) ?? fail(`unknown locked character ${member.id}.`),
    }));
    if (cast.length > 4 || new Set(cast.map(member => member.id)).size !== cast.length ||
        cast.some(member => !member.position || !member.depth) ||
        new Set(cast.map(member => key(member.position))).size !== cast.length)
      return fail("at most four distinct characters with distinct positions and explicit depth are allowed.");
    if (cast.length >= 3 && shot.size !== "wide") return fail("three or four characters require a wide shot.");
    // The writer sometimes asks for a slightly larger head than the size allows (60 % in a medium
    // shot). Clamp it to the contract instead of rejecting the whole scene.
    const requested = Number(shot.maxHeadHeightPct ?? headLimits[shot.size]);
    const limit = Math.min(headLimits[shot.size], Number.isFinite(requested) && requested > 0 ? requested : headLimits[shot.size]);
    const speaker = shot.speaker === null ? null : aliases.get(key(shot.speaker));
    if (speaker === undefined || (speaker && !cast.some(member => member.id === speaker)))
      return fail("the speaking character must be visible in this shot.");
    if (speaker && !shot.dialogue.length) return fail("a silent shot requires speaker null.");
    if (speaker && shot.dialogue.length > 1) return fail("one line per native beat; split this exchange.");
    if (speaker && cast.length > 2) return fail("a speaking beat shows the speaker and at most one listener.");
    const dialogue: NonNullable<StudioShot["dialogue"]> = shot.dialogue.map(line => {
      const { voice, ...rest } = line;
      return speaker && voice && aliases.get(key(voice)) === speaker ? rest : line;
    });
    let speechEnd = start;
    for (const line of dialogue) {
      if (!line.line || /[<>]/.test(line.line) || !Number.isFinite(line.startSeconds) || !Number.isFinite(line.endSeconds) ||
          line.startSeconds < speechEnd || line.endSeconds <= line.startSeconds || line.endSeconds > stop - 0.35 ||
          dialogueTokens(line.line).length / (line.endSeconds - line.startSeconds) > 3.4 ||
          (speaker === null ? !line.voice : !!line.voice)) return fail(`invalid speaker or timing for "${line.line}".`);
      speechEnd = line.endSeconds;
    }
    const speech = /\b(?:says?|speaks?|talks?|shouts?|whispers?|utters?|mumbles?|replies|reply|yells?|mutters?)\b/i;
    const description = shot.description.split(/(?<=[.!?])\s+|\s+(?:while|as|and)\s+(?=[^.!?]*\b(?:says|speaks|talks|shouts|whispers|yells|utters|mumbles)\b)/i)
      .filter(clause => !speech.test(clause)).join(" ").trim();
    if (!description) return fail("a shot needs a visible action outside its audio description.");
    // Rule 51: naming a character who is not in the shot makes H3 spawn or blend them.
    const castIds = new Set(cast.map(member => member.id));
    const offCast = identity.cast
      .filter(row => row.blockId && !castIds.has(row.blockId))
      .flatMap(row => String(row.name ?? row.key).split(/\s+/).filter(word => word.length >= 3).map(word => word.replace(/[^A-Za-z0-9]/g, "")))
      .filter(Boolean);
    const offender = offCast.find(name => new RegExp(`\b${name}\b`, "i").test(description));
    if (offender) return fail(`describes ${offender}, who is not in this shot's cast; remove the name or add the character.`);
    end = stop;
    if (shot === scene.shots.at(-1) && Math.abs(end - scene.targetSeconds) > 0.05)
      return fail(`shots end at ${end}s, scene target is ${scene.targetSeconds}s.`);
    return { ...shot, description, dialogue, startSeconds: start, endSeconds: stop, cast, speaker, maxHeadHeightPct: limit };
  });
}

/** The line's words, in order, inside the observed transcript. */
function containsSequence(haystack: string[], needle: string[]) {
  if (!needle.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i += 1)
    if (needle.every((token, offset) => haystack[i + offset] === token)) return true;
  return false;
}

export function shotDialogueQa(shots: StudioShot[], report?: ObservationReport) {
  const lines: IntendedUtterance[] = shots.flatMap(shot => (shot.dialogue ?? []).map((line, i) => ({
    id: `${shot.id}-line-${i + 1}`, text: line.line, normalized: dialogueTokens(line.line).join(" "),
    startSeconds: line.startSeconds, speakerLabel: shot.speaker ?? line.voice, source: "candidate-prompt" as const,
  })));
  const blocking: string[] = [];
  if (!lines.length) return { blocking, matched: 0, intended: 0, warnings: [] as string[] };
  const utterances = report?.dialogue?.utterances ?? [];
  const transcriptText = String(report?.dialogue?.text ?? "").trim()
    || utterances.map((utterance) => utterance.text).join(" ").trim();
  const timedWords = (report?.dialogue?.words ?? []).flatMap(word =>
    dialogueTokens(word.text).map(token => ({ ...word, token })));
  const shotByLine = new Map(shots.flatMap(shot => (shot.dialogue ?? []).map((_, i) => [`${shot.id}-line-${i + 1}`, shot])));
  // A harness transcript without word timings still proves which words were spoken. With utterance
  // timings, each line is checked against the utterances that overlap its own window; with plain
  // text only, it is checked against the whole transcript.
  if (!timedWords.length && transcriptText) {
    const duration = report?.technical?.duration ?? 0;
    const whole = dialogueTokens(transcriptText);
    let matched = 0;
    for (const line of lines) {
      const target = shotByLine.get(line.id);
      const start = target?.startSeconds ?? line.startSeconds! - 1;
      const end = target?.endSeconds ?? line.startSeconds! + 3;
      const overlapping = utterances.filter((utterance) =>
        utterance.endSeconds > start - 0.1 && utterance.startSeconds < end + 0.1);
      const heard = dialogueTokens(overlapping.map((utterance) => utterance.text).join(" "));
      const observedEnd = overlapping.length ? Math.max(...overlapping.map((utterance) => utterance.endSeconds)) : 0;
      const textMatch = containsSequence(utterances.length ? heard : whole, dialogueTokens(line.text));
      const complete = !utterances.length || !duration || duration >= observedEnd + 0.12;
      if (textMatch && complete) matched += 1;
      else blocking.push(`Line "${line.text}" is missing from the harness transcript.`);
    }
    return { blocking, matched, intended: lines.length,
      warnings: matched ? ["The harness transcript has no word timings; dialogue is verified by text, not by beat timing."] : [] };
  }
  const words = lines.reduce((sum, line) => sum + dialogueTokens(line.text).length, 0);
  const heardWords = utterances.reduce((sum, line) => sum + dialogueTokens(line.text).length, 0);
  if (!utterances.length || heardWords < words * 0.6)
    blocking.push(`QA could not verify dialogue (${heardWords}/${words} words in timed ASR segments).`);
  let matched = 0;
  let cursor = 0;
  const alignment = alignDialogue(lines, report?.dialogue);
  for (const line of lines) {
    const match = alignment.matches.find(candidate => candidate.intendedIds.includes(line.id));
    const tokens = dialogueTokens(line.text);
    // H3 starts a line when it starts it: what matters is that the words are inside their own
    // window, not that they sit within a second of the intended start. A 1.12 s delay used to
    // reject a line the model had spoken correctly.
    const shotOfLine = shotByLine.get(line.id);
    const windowStart = shotOfLine?.startSeconds ?? line.startSeconds! - 1;
    const windowEnd = shotOfLine?.endSeconds ?? line.startSeconds! + 3;
    const wordStart = tokens.length ? timedWords.findIndex((word, i) => i >= cursor &&
      word.startSeconds >= windowStart - 0.9 && word.startSeconds <= windowEnd &&
      tokens.every((token, offset) => token === timedWords[i + offset]?.token)) : -1;
    const wordEnd = wordStart >= 0 ? timedWords[wordStart + tokens.length - 1].endSeconds : Infinity;
    const duration = report?.technical?.duration ?? 0;
    if (wordStart >= 0 && wordEnd <= windowEnd + 0.35 && duration >= wordEnd + 0.12) {
      cursor = wordStart + tokens.length;
      matched++;
    } else {
      // The line must be heard somewhere inside its own native beat, with the right words.
      // H3 places the spoken line on its own schedule; a second of jitter is not a defect, a
      // missing line or one spoken in another beat is.
      const shot = shotByLine.get(line.id);
      const observed = match?.timing.observedStartSeconds;
      if (match && match.intendedIds.length === 1 && ["exact", "partial"].includes(match.textMatch) &&
          Number.isFinite(observed) && observed! >= (shot?.startSeconds ?? line.startSeconds! - 1.0) - 0.1 &&
          observed! <= (shot?.endSeconds ?? line.startSeconds! + 2.0) &&
          duration >= (match.timing.observedEndSeconds ?? Infinity) + 0.12) matched++;
      else blocking.push(`Line "${line.text}" at ${line.startSeconds}s was not heard inside its beat (shot ${shot?.id ?? "?"}).`);
    }
  }
  return { blocking, matched, intended: lines.length, warnings: [] as string[] };
}
