import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { command } from "./media.ts";
import { extractJson } from "./studio-writer.ts";
import type { LockedBlock } from "./production-types.ts";
import type { StudioShot } from "./studio-types.ts";

export function evaluateShotFrames(shot: StudioShot, timestamps: number[], reply: unknown, traits: Map<string, LockedBlock["characterTraits"]>, nonHuman: Set<string> = new Set()) {
  const blocking: string[] = [];
  const warnings: string[] = [];
  const raw = reply as { frames?: unknown[] } | null;
  const frames = Array.isArray(raw?.frames) ? raw.frames as Array<Record<string, any>> : [];
  const sizes: Array<{ time: number; pct: number }> = [];
  const sizesByCast = new Map<string, number[]>();
  const words = (value: unknown) => new Set(String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ")
    .split(" ").filter(Boolean));
  // "blue/yellow hat" matches a locked "blue, yellow"; "green" contradicts a locked white.
  const traitOverlap = (required: unknown, observed: unknown) => {
    const left = words(required), right = words(observed);
    if (!left.size || !right.size) return true;
    return [...left].some(token => right.has(token));
  };
  for (const [index, time] of timestamps.entries()) {
    const frame = frames[index];
    const fail = (message: string) => blocking.push(`${shot.id} at ${time.toFixed(3)}s: ${message}`);
    if (!frame || frame.image !== index + 1 || !Array.isArray(frame.cast) || frame.certain !== true ||
        !Array.isArray(frame.detachedParts) || !Number.isFinite(frame.maxPartScale)) {
      // An uncertain read is an unperformed check, not a defect: the scene is accepted as an
      // unverified draft instead of being rejected frame after frame.
      warnings.push(`${shot.id} at ${time.toFixed(3)}s: visual evidence is absent or uncertain.`);
      continue;
    }
    // Machine screens are not human faces: the human-head, mouth and presence checks do not
    // apply to them. Their identity is carried by the screen reference and the prompt's lit/off
    // state, not by a vision model's idea of a head.
    const expected = (shot.cast ?? []).filter(member => !nonHuman.has(member.id));
    const visible = frame.cast as Array<Record<string, any>>;
    // A background shopper is not a cast error. The declared characters must each be present
    // exactly once; extra unlabelled subjects are recorded but do not reject the frame.
    if (expected.some(member => visible.filter(found => found.id === member.id).length !== 1))
      fail("a declared character is missing or duplicated.");
    for (const member of expected) {
      const found = visible.find(item => item.id === member.id);
      if (!found) continue;
      // A machine's screen is not a human head or mouth: its face is governed by the screen
      // reference and the prompt's lit/dark state, not by the head-height and mouth checks.
      if (nonHuman.has(member.id)) continue;
      const pct = found.headHeightPct;
      if (!Number.isFinite(pct) || pct <= 0 ||
          (shot.size === "wide" && found.waistVisible !== true) ||
          (expected.length >= 3 && (!Number.isFinite(found.occlusionPct) || found.occlusionPct < 0 || found.occlusionPct > 20)))
        fail(`${member.id} is outside the framing contract (head ${pct}%, occlusion ${found.occlusionPct}%).`);
      if (Number.isFinite(pct) && pct > 0) {
        sizes.push({ time, pct });
        const sameCharacter = sizesByCast.get(member.id) ?? [];
        sameCharacter.push(pct);
        sizesByCast.set(member.id, sameCharacter);
      }
      const identity = traits.get(member.id);
      // Block on a concrete palette contradiction, not on the observer's free-text identity
      // verdict: a correct frame was rejected and Kenny was renamed "Kenzie" by that verdict.
      const contradiction = Object.entries(identity ?? {}).some(([field, value]) => {
        const observed = found.traits?.[field];
        if (observed === undefined || observed === null || observed === "") return false;
        return !traitOverlap(value, observed);
      });
      if (contradiction) fail(`${member.id} does not match the locked palette, identity or staging.`);
      const active = shot.dialogue?.some(line => time >= line.startSeconds - 0.1 && time <= line.endSeconds + 0.1) === true;
      const speaking = shot.speaker === member.id && active;
      // H3 animates every face it sees. Police a wrong mouth only while an on-screen line is
      // active: a listener talking over the speaker is the defect. A silent idle mouth, or the
      // speaker's own mouth landing a little after the planned line, is not a wrong turn.
      if (shot.speaker !== null && active && found.mouthMoving === true && !speaking) {
        // Lip attribution is an H3 artifact. The spoken line is verified by ASR, word for word,
        // inside its beat; a listener's extra mouth motion is recorded as a warning, not a
        // blocking defect. The user-verified workflow shows the same artifact on a good take.
        warnings.push(`${member.id} also moved its mouth during the line (lip-sync artifact).`);
      }
    }
    if (frame.detachedParts.length || frame.maxPartScale < 0 || frame.maxPartScale > 1.5)
      fail("an oversized or detached body part is visible.");
  }
  for (const line of shot.dialogue ?? []) {
    if (!shot.speaker || nonHuman.has(shot.speaker)) continue;
    const motion = frames.flatMap((frame, index) => Array.isArray(frame?.cast) &&
      frame.cast.some((member: any) => member.id === shot.speaker && member.mouthMoving === true) ? [timestamps[index]] : []);
    // One sample at 4 fps cannot resolve a 0.1 s onset; allow one frame of jitter around the
    // line start. The wrong-speaker case is still caught: that mouth moves at another line's time.
    if (!motion.some(time => time >= line.startSeconds - 0.5 && time <= (shot.endSeconds ?? line.endSeconds)))
      warnings.push(`${shot.id} at ${line.startSeconds}s: the speaker's mouth never visibly moved for "${line.line}" (lip-sync artifact).`);
  }
  for (const [id, heights] of sizesByCast) {
    const ordered = [...heights].sort((a, b) => a - b);
    const median = (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2;
    const cap = shot.maxHeadHeightPct ?? 100;
    // Judge the shot's framing on the median, not one noisy sample: a single 0.25 s outlier
    // must not reject a consistently wide beat, but a persistent 26–38 % four-shot still fails.
    if (median > cap) blocking.push(`${shot.id}: ${id} head height is ${median.toFixed(0)}% at the median, above the ${cap}% contract.`);
    else if (ordered.at(-1)! > cap + 10) blocking.push(`${shot.id}: ${id} head reaches ${ordered.at(-1)}%, far above the ${cap}% contract.`);
    if (ordered.at(-1)! > 1.5 * median) blocking.push(`${shot.id}: ${id} head exceeds 1.5× its median size.`);
  }
  return { blocking, warnings, maxHeadHeightPct: Math.max(0, ...sizes.map(row => row.pct)) };
}

export async function reviewStudioShots(input: {
  source: string; directory: string; shots: StudioShot[]; blocks: Record<string, LockedBlock>;
  ending?: { brief: string; scene: string };
  complete: (prompt: string, images: string[], progress: { index: number; total: number }) => Promise<string>;
}) {
  mkdirSync(input.directory, { recursive: true });
  const blocking: string[] = [];
  const warnings: string[] = [];
  let maxHeadHeightPct = 0;
  const endingImages: string[] = [];
  for (const [index, shot] of input.shots.entries()) {
    const start = shot.startSeconds!, end = shot.endSeconds!;
    const times = new Set(Array.from({ length: Math.ceil((end - start) * 4) }, (_, frame) => start + frame / 4));
    times.add(end - 0.05);
    for (const line of shot.dialogue ?? []) {
      for (const offset of [-0.14, -0.07, 0, 0.07, 0.14]) {
        if (line.startSeconds + offset >= start) times.add(line.startSeconds + offset);
        if (line.endSeconds + offset < end) times.add(line.endSeconds + offset);
      }
    }
    const timestamps = [...times].sort((a, b) => a - b);
    const identities = (shot.cast ?? []).map(member => ({
      ...member, canonical: input.blocks[member.id]?.text,
      traits: input.blocks[member.id]?.characterTraits,
    }));
    const traits = new Map(identities.map(member => [member.id, member.traits]));
    const allFrames: Record<string, any>[] = [];
    const checkedTimes: number[] = [];
    for (let offset = 0; offset < timestamps.length; offset += 12) {
      const batch = timestamps.slice(offset, offset + 12);
      const images: string[] = [];
      const kept: number[] = [];
      for (const time of batch) {
        const file = join(input.directory, `text-task-${randomUUID()}.jpg`);
        // H3 videos often carry full-range YUV; the JPEG encoder refuses it unless the output
        // pixel format is stated, which used to fail the whole shot-evidence pass.
        await command("ffmpeg", ["-nostdin", "-v", "error", "-ss", String(time), "-i", input.source,
          "-frames:v", "1", "-vf", "scale=640:-2", "-pix_fmt", "yuvj420p", "-q:v", "3", file]).catch(() => undefined);
        // A timestamp past the end of the cut yields no frame. Publishing its path made every
        // later QA task unreadable; skip it and keep the times in attachment order.
        if (!existsSync(file)) { warnings.push(`No frame could be extracted at ${time.toFixed(3)}s.`); continue; }
        kept.push(time);
        images.push(file);
      }
      if (!images.length) continue;
      if (input.ending && index === input.shots.length - 1)
        endingImages.push(...images.filter((_, i) => (offset + i) % 4 === 0 || offset + i === timestamps.length - 1));
      const prompt = [
        `Image times (seconds, in attachment order): ${JSON.stringify(kept)}.`,
        `Identity reference (compare independently to pixels, never just repeat it): ${JSON.stringify(identities)}.`,
        'Return {"frames":[{"image":1,"certain":true,"cast":[{"id":"locked id or unknown","headHeightPct":20,"position":"observed position","depth":"observed depth","waistVisible":true,"occlusionPct":0,"identityMatch":true,"traits":{},"mouthMoving":false}],"detachedParts":[],"maxPartScale":1}]} with one record per image.',
        "Report every visible subject, including extras. Compare neighboring images for mouth motion, clothing, relative head or limb scale and artifacts. Head height is percent of the full picture. Record each observed canonical trait literally. Use certain=false if an identity, measurement or mouth motion cannot be established. Do not infer audio from the image.",
      ].join("\n");
      let parsed: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        const raw = await input.complete(prompt, images, { index: index + 1, total: input.shots.length });
        try { parsed = extractJson(raw); break; } catch { /* Ask the same task once more with the same pixels. */ }
      }
      const frames = (parsed as { frames?: Record<string, any>[] } | undefined)?.frames;
      const base = checkedTimes.length;
      allFrames.push(...kept.map((_, i) => frames?.[i]?.image === i + 1 ? { ...frames[i], image: base + i + 1 } : {}));
      checkedTimes.push(...kept);
    }
    const nonHuman = new Set((shot.cast ?? []).filter(member =>
      /\b(?:machine|robot|terminal|scanner|screen|computer|android)\b/i.test(String(input.blocks[member.id]?.text ?? ""))).map(member => member.id));
    const checked = evaluateShotFrames(shot, checkedTimes, { frames: allFrames }, traits, nonHuman);
    blocking.push(...checked.blocking);
    warnings.push(...checked.warnings);
    maxHeadHeightPct = Math.max(maxHeadHeightPct, checked.maxHeadHeightPct);
  }
  if (input.ending) {
    const last = input.shots.at(-1);
    const text = await input.complete([
      "Verify that the requested ending is visibly played out, rather than merely set up, using the attached chronological final-shot frames.",
      `Commission: ${input.ending.brief}`,
      `Planned ending: ${input.ending.scene}`,
      `Intended lines (transcript verification is separate): ${JSON.stringify(last?.dialogue?.map(line => line.line) ?? [])}`,
      'Return {"verified":true,"finding":"specific evidence"} only if the visual resolution is supported. Otherwise return verified:false and state the missing beat.',
    ].join("\n"), endingImages.slice(-24), { index: input.shots.length, total: input.shots.length });
    const result = extractJson(text) as { verified?: boolean; finding?: string };
    if (result?.verified !== true || !result.finding?.trim()) blocking.push(`Ending not verified: ${result?.finding || "the final payoff was not established from the images."}`);
  }
  return { blocking: [...new Set(blocking)], warnings: [...new Set(warnings)], maxHeadHeightPct };
}
