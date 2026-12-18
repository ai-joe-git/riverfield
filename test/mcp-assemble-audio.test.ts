import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const actor = { kind: "agent" as const, id: "test" };
const PRODUCTION = "audio-film";

function run(exe: string, args: string[]) {
  const result = spawnSync(exe, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${exe} ${args.join(" ")}: ${result.stderr}`);
}

/** A short compatible clip. `audio:false` produces a video with no audio stream. */
function makeClip(path: string, seconds: number, options: { audio?: boolean; freq?: number; color?: string } = {}) {
  const args = ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${options.color ?? "black"}:s=320x180:r=24`];
  if (options.audio !== false) args.push("-f", "lavfi", "-i", `sine=frequency=${options.freq ?? 220}:sample_rate=48000:duration=${seconds}`);
  args.push("-t", String(seconds), "-c:v", "libx264", "-pix_fmt", "yuv420p");
  if (options.audio !== false) args.push("-c:a", "aac", "-ar", "48000", "-ac", "2");
  args.push(path);
  run("ffmpeg", args);
}

function makeTone(path: string, seconds: number, freq: number) {
  run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`, "-ac", "2", path]);
}

/** Two frequencies spliced in one source, to prove source_start_seconds. */
function makeSplitTone(path: string, first: number, second: number) {
  run("ffmpeg", ["-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${first}:sample_rate=48000:duration=1`,
    "-f", "lavfi", "-i", `sine=frequency=${second}:sample_rate=48000:duration=1`,
    "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1[out]", "-map", "[out]", "-ac", "2", path]);
}

function energy(path: string, freq: number): number {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-i", path, "-af", `bandpass=f=${freq}:width_type=h:w=40,volumedetect`,
    "-f", "null", "-"], { encoding: "utf8" });
  const match = /mean_volume:\s*(-?[\d.]+) dB/.exec(result.stderr || "");
  return match ? Number(match[1]) : Number.NaN;
}

function windowEnergy(path: string, start: number, seconds: number, freq: number): number {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-ss", String(start), "-i", path, "-t", String(seconds),
    "-af", `bandpass=f=${freq}:width_type=h:w=60,volumedetect`, "-f", "null", "-"], { encoding: "utf8" });
  const match = /mean_volume:\s*(-?[\d.]+) dB/.exec(result.stderr || "");
  return match ? Number(match[1]) : Number.NaN;
}

function videoPacketMd5(path: string): string {
  const result = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "md5", "-"], { encoding: "utf8" });
  return (result.stdout || "").trim();
}

function streams(path: string): any {
  const result = spawnSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", path], { encoding: "utf8" });
  return JSON.parse(result.stdout || "{}");
}

function silences(path: string): string {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-i", path, "-af", "silencedetect=noise=-40dB:d=0.1", "-f", "null", "-"],
    { encoding: "utf8" });
  return result.stderr || "";
}

function silenceEnds(path: string): number[] {
  return [...silences(path).matchAll(/silence_end:\s*([\d.]+)/g)].map((match) => Number(match[1]));
}

function silenceStarts(path: string): number[] {
  return [...silences(path).matchAll(/silence_start:\s*([\d.]+)/g)].map((match) => Number(match[1]));
}

function near(value: number, expected: number, tolerance = 0.06) {
  return Math.abs(value - expected) <= tolerance;
}

type Ctx = { base: string; out: string; store: ProductionStore; client: StudioMcp };

async function withServer(fn: (ctx: Ctx) => Promise<void>) {
  const out = mkdtempSync("/tmp/riverfield-assemble-audio-");
  const store = new ProductionStore(out, { mediaRoots: [out] });
  store.createProduction({ id: PRODUCTION, title: "Audio Film" }, actor, "p");
  const media = join(out, "media");
  mkdirSync(media, { recursive: true });
  const port = 35000 + Math.floor(Math.random() * 2000);
  const base = `http://127.0.0.1:${port}`;
  let server: ReturnType<typeof spawn> | undefined;
  let client: StudioMcp | undefined;
  let log = "";
  try {
    server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts"], {
      env: { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
        RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0", RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout!.on("data", (data) => log += data);
    server.stderr!.on("data", (data) => log += data);
    for (let attempt = 0; !log.includes("riverfield on") && attempt < 800; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(log, /riverfield on/);
    client = new StudioMcp(base + "/mcp");
    await fn({ base, out, store, client });
  } finally {
    await client?.close();
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    rmSync(out, { recursive: true, force: true });
  }
}

function index(store: ProductionStore, id: string, kind: "video" | "audio", label: string, path: string) {
  store.indexAsset(PRODUCTION, { id, kind, label, path, category: kind === "video" ? "renders" : "references",
    tags: [kind === "video" ? "clip" : "music"] }, actor, `asset-${id}`);
}

async function assemble(client: StudioMcp, args: Record<string, unknown>) {
  return resultData(await client.call("assemble", args));
}

test("video-only assembly is unchanged and keeps native audio", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 });
    index(store, "clip-one", "video", "Clip one", one);
    index(store, "clip-two", "video", "Clip two", two);
    const output = await assemble(client, { asset_ids: ["clip-one", "clip-two"], title: "Plain Assembly" });
    const file = join(out, "media", output.job_id, output.outputs[0].file);
    assert.ok(readFileSync(file).length > 0);
    const measured = streams(file);
    assert.equal(measured.streams.filter((s: any) => s.codec_type === "video").length, 1);
    assert.equal(measured.streams.filter((s: any) => s.codec_type === "audio").length, 1);
    assert.ok(Math.abs(Number(measured.format.duration) - 4) < 0.15);
    assert.ok(energy(file, 220) > -40, "the native audio remains audible");
    assert.equal(output.receipt, undefined, "no audio arguments means the existing payload shape");
  });
});

test("original audio can be replaced by the explicit soundtrack", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), song = join(media, "song.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(song, 6, 880);
    index(store, "clip-one", "video", "Clip one", one);
    index(store, "clip-two", "video", "Clip two", two);
    index(store, "song", "audio", "Room theme", song);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", source_start_seconds: 0, timeline_start_seconds: 0, volume: 1, fade_out_seconds: 1.5 }],
      request_id: "replace-1",
    });
    const file = join(out, "media", output.job_id, output.outputs[0].file);
    assert.ok(energy(file, 880) > -35, "the soundtrack is present");
    assert.ok(energy(file, 220) < energy(file, 880) - 15, "the original 220 Hz audio is gone");
    assert.equal(output.receipt.original_audio_volume, 0);
    assert.equal(output.receipt.audio.codec, "aac");
    assert.equal(output.receipt.audio.sample_rate, 48000);
    assert.equal(output.receipt.audio.channels, 2);
    assert.equal(output.receipt.output_sha256.length, 64);
    assert.equal(output.receipt.audio_assets[0].asset_id, "song");
    assert.equal(output.receipt.audio_mix[0].fade_out_seconds, 1.5);
  });
});

test("background music is mixed with the original dialogue", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), music = join(media, "music.flac");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(music, 6, 880);
    index(store, "clip-one", "video", "Clip one", one);
    index(store, "clip-two", "video", "Clip two", two);
    index(store, "music", "audio", "Background music", music);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 1,
      audio_tracks: [{ asset_id: "music", volume: 0.15, fade_out_seconds: 1 }],
    });
    const file = join(out, "media", output.job_id, output.outputs[0].file);
    assert.ok(energy(file, 220) > -40, "dialogue stays audible");
    assert.ok(energy(file, 880) > -45, "music stays audible");
    assert.ok(energy(file, 220) > energy(file, 880), "the quieter music sits under the dialogue");
    assert.equal(output.receipt.original_audio_volume, 1);
  });
});

test("multiple overlapping tracks and explicit placement are mixed", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4");
    const left = join(media, "left.wav"), right = join(media, "right.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 });
    makeTone(left, 0.6, 660); makeTone(right, 0.6, 990);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two],
      ["effect-left", "audio", left], ["effect-right", "audio", right]] as const) index(store, id, kind, id, path);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [
        { asset_id: "effect-left", timeline_start_seconds: 0.5, duration_seconds: 0.5, volume: 1 },
        { asset_id: "effect-right", timeline_start_seconds: 1.0, duration_seconds: 0.5, volume: 1 },
      ],
    });
    const file = join(out, "media", output.job_id, output.outputs[0].file);
    assert.ok(energy(file, 660) > -45, "the first placed track is present");
    assert.ok(energy(file, 990) > -45, "the overlapping second track is present");
    assert.match(silences(file), /silence_start: 0/, "the timeline starts with silence before the first track");
    assert.ok(silenceEnds(file).some((end) => near(end, 0.5)), "the first track begins at 0.5 s");
  });
});

test("source offset and explicit looping are honoured", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4");
    const split = join(media, "split.wav"), loop = join(media, "loop.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 });
    makeSplitTone(split, 220, 880); makeTone(loop, 0.5, 440);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two],
      ["split", "audio", split], ["loop", "audio", loop]] as const) index(store, id, kind, id, path);
    const offset = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "split", source_start_seconds: 1, duration_seconds: 1 }],
    });
    const offsetFile = join(out, "media", offset.job_id, offset.outputs[0].file);
    assert.ok(energy(offsetFile, 880) > energy(offsetFile, 220) + 10, "the source offset skips the first frequency");

    const looped = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "loop", duration_seconds: 4, loop: true }],
    });
    const loopedFile = join(out, "media", looped.job_id, looped.outputs[0].file);
    assert.ok(energy(loopedFile, 440) > -40, "the looped track reaches the end of the timeline");
    const tail = spawnSync("ffmpeg", ["-hide_banner", "-ss", "3.4", "-i", loopedFile, "-t", "0.4", "-af", "volume=1,volumedetect",
      "-f", "null", "-"], { encoding: "utf8" });
    const tailVolume = /mean_volume:\s*(-?[\d.]+) dB/.exec(tail.stderr || "");
    assert.ok(tailVolume && Number(tailVolume[1]) > -45, "audio is still present in the last half-second");

    const unlooped = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "loop", duration_seconds: 4, loop: false }],
    });
    const unloopedFile = join(out, "media", unlooped.job_id, unlooped.outputs[0].file);
    const quiet = spawnSync("ffmpeg", ["-hide_banner", "-ss", "3.4", "-i", unloopedFile, "-t", "0.4", "-af", "volumedetect",
      "-f", "null", "-"], { encoding: "utf8" });
    const quietVolume = /mean_volume:\s*(-?[\d.]+) dB/.exec(quiet.stderr || "");
    assert.ok(!quietVolume || Number(quietVolume[1]) < -60, "without looping the short track leaves silence");
  });
});

test("audio longer than the video is trimmed and shorter audio is padded with silence", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4");
    const long = join(media, "long.wav"), short = join(media, "short.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(long, 8, 880); makeTone(short, 0.5, 660);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two],
      ["long", "audio", long], ["short", "audio", short]] as const) index(store, id, kind, id, path);
    const trimmed = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "long" }],
    });
    const trimmedFile = join(out, "media", trimmed.job_id, trimmed.outputs[0].file);
    const trimmedStreams = streams(trimmedFile);
    assert.ok(Math.abs(Number(trimmedStreams.format.duration) - 4) < 0.15, "audio never extends the video");
    const trimmedAudio = trimmedStreams.streams.find((s: any) => s.codec_type === "audio");
    assert.ok(Math.abs(Number(trimmedAudio.duration) - 4) < 0.2, "the audio stream is trimmed to the video duration");
    assert.equal(Number(trimmedAudio.start_time), 0, "the mixed audio starts with the video");

    const padded = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "short" }],
    });
    const paddedFile = join(out, "media", padded.job_id, padded.outputs[0].file);
    const paddedStreams = streams(paddedFile);
    assert.ok(Math.abs(Number(paddedStreams.format.duration) - 4) < 0.15);
    assert.ok(Math.abs(Number(paddedStreams.streams.find((s: any) => s.codec_type === "audio").duration) - 4) < 0.2,
      "shorter audio is followed by silence");
    assert.ok(silenceStarts(paddedFile).some((start) => near(start, 0.5)), "the short track ends at 0.5 s");
    assert.ok(silenceEnds(paddedFile).some((end) => near(end, 4, 0.1)), "the rest of the timeline is silence");
  });
});

test("videos without native audio still accept an explicit soundtrack", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), song = join(media, "song.wav");
    makeClip(one, 2, { audio: false }); makeClip(two, 2, { audio: false }); makeTone(song, 4, 880);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two], ["song", "audio", song]] as const)
      index(store, id, kind, id, path);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", timeline_start_seconds: 0, volume: 1 }],
    });
    const file = join(out, "media", output.job_id, output.outputs[0].file);
    assert.ok(energy(file, 880) > -40);
    const measured = streams(file);
    assert.equal(measured.streams.filter((s: any) => s.codec_type === "audio").length, 1);
    assert.ok(Math.abs(Number(measured.format.duration) - 4) < 0.15);
  });
});

test("video packets stay lossless and FLAC soundtracks are accepted", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), song = join(media, "song.flac");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(song, 6, 880);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two], ["song", "audio", song]] as const)
      index(store, id, kind, id, path);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", source_start_seconds: 0.5, fade_in_seconds: 0.5, fade_out_seconds: 1 }],
    });
    const file = join(out, "media", output.job_id, output.outputs[0].file);
    // The explicit audio path concats video with -c copy and remuxes it unchanged.
    const base = join(out, "base-check.mp4");
    const list = join(out, "list-check.txt");
    writeFileSync(list, `file '${one}'\nfile '${two}'\n`);
    run("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-an", base]);
    assert.equal(videoPacketMd5(file), videoPacketMd5(base), "the video packet stream is byte-identical");
    const measured = streams(file);
    const video = measured.streams.find((s: any) => s.codec_type === "video");
    assert.equal(video.codec_name, "h264");
    assert.equal(video.width, 320);
    assert.equal(video.height, 180);
    assert.equal(output.receipt.video.codec, "h264");
    assert.equal(output.receipt.video.width, 320);
    const full = windowEnergy(file, 2, 0.1, 880);
    assert.ok(windowEnergy(file, 0.05, 0.1, 880) < full - 8, "the requested fade-in attenuates the start");
    assert.ok(windowEnergy(file, 3.9, 0.08, 880) < full - 10, "the requested fade-out attenuates the end");
  });
});

test("assembly request ids are idempotent and reject conflicting inputs", { timeout: 120_000 }, async () => {
  await withServer(async ({ base, out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), song = join(media, "song.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(song, 4, 880);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two], ["song", "audio", song]] as const)
      index(store, id, kind, id, path);
    const first = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", timeline_start_seconds: 0 }], request_id: "same-request",
    });
    const again = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", timeline_start_seconds: 0 }], request_id: "same-request",
    });
    assert.equal(again.job_id, first.job_id);
    assert.equal(again.receipt.output_sha256, first.receipt.output_sha256);
    const conflict = await fetch(base + "/api/sequences/assemble", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIds: ["clip-one", "clip-two"], originalAudioVolume: 0,
        audioTracks: [{ assetId: "song", timelineStartSeconds: 1 }], requestId: "same-request" }) });
    assert.equal(conflict.status, 409);
    const problem = await conflict.json() as any;
    assert.equal(problem.code, "ASSEMBLY_REQUEST_CONFLICT");
    assert.match(problem.error, /different assembly inputs/);
  });
});

test("History segments with a production are also archived in the Library", { timeout: 120_000 }, async () => {
  await withServer(async ({ base, out, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4");
    makeClip(one, 2, { freq: 220 });
    const historyId = "20261214-120000000-abcd";
    const directory = join(out, "history", historyId);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "out-01.mp4"), readFileSync(one));
    writeFileSync(join(directory, "meta.json"), JSON.stringify({
      id: historyId, app: "h3-dwd-ultraframe", status: "succeeded",
      created: "2026-12-14T12:00:00.000Z", started: "2026-12-14T12:00:00.000Z", finished: "2026-12-14T12:00:02.000Z",
      seconds: 2, total: 2, values: {}, preset: null, inputs: [],
      outputs: [{ type: "video", file: "out-01.mp4", name: "out-01.mp4" }], error: null,
    }));
    const output = await assemble(client, {
      segments: [{ history_id: historyId, file: "out-01.mp4" }],
      production_id: PRODUCTION, title: "Segments Film", category: "episodes", request_id: "segments-library-1",
    });
    assert.ok(output.production_assets?.length, JSON.stringify(output));
    const library = await (await fetch(base + "/api/library/episodes")).json() as any;
    assert.ok(library.episodes.some((row: any) => row.assetId === output.production_assets[0].id && row.title === "Segments Film"));
  });
});

test("the MCP assemble tool registers an audio-mixed film in the Library", { timeout: 120_000 }, async () => {
  await withServer(async ({ base, out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), song = join(media, "song.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(song, 6, 880);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two], ["song", "audio", song]] as const)
      index(store, id, kind, id, path);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], production_id: PRODUCTION, title: "Room 404 — Opening",
      category: "episodes", original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", production_id: PRODUCTION, source_start_seconds: 0,
        timeline_start_seconds: 0, volume: 1, fade_out_seconds: 1.5, loop: false }],
      request_id: "library-audio-1",
    });
    assert.ok(output.production_assets?.length, JSON.stringify(output));
    assert.ok(output.receipt, "the MCP response carries the assembly receipt");
    const delivered = output.production_assets[0];
    assert.equal(delivered.category, "episodes");
    const library = await (await fetch(base + "/api/library/episodes")).json() as any;
    const film = library.episodes.find((row: any) => row.assetId === delivered.id);
    assert.ok(film, JSON.stringify(library.episodes.map((row: any) => [row.assetId, row.title])));
    assert.equal(film.title, "Room 404 — Opening");
    assert.equal(film.audio, true);
    assert.equal(film.technicalValidation, "passed");
  });
});

test("assembly exposes a timeline audit and duration contract", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), song = join(media, "song.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(song, 6, 880);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two], ["song", "audio", song]] as const)
      index(store, id, kind, id, path);
    const output = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "song", timeline_start_seconds: 0, fade_out_seconds: 0.5 }],
      audio_coverage: "full", duration_policy: "strict",
    });
    const audit = output.receipt.timeline_audit;
    assert.equal(audit.schema, "riverfield-assembly-timeline-audit-v1");
    assert.equal(audit.policies.audio_coverage, "full");
    assert.equal(audit.policies.duration_policy, "strict");
    assert.equal(audit.video.segments.length, 2);
    assert.ok(audit.video.frames > 0);
    assert.equal(audit.video.within_tolerance, true);
    assert.equal(audit.audio.mixed, true);
    assert.equal(audit.audio.sample_rate, 48000);
    assert.equal(audit.audio.channels, 2);
    assert.equal(audit.audio.coverage_ratio, 1);
    assert.equal(audit.audio.full_coverage, true);
    assert.deepEqual(audit.audio.gaps, []);
    assert.equal(audit.audio.tracks[0].resampled, false);
    assert.equal(audit.audio.tracks[0].fadeOutSeconds, 0.5);
    assert.equal(audit.validations.coverage_requirement_met, true);
    assert.equal(audit.validations.audio_duration_within_tolerance, true);
    assert.equal(audit.status, "ok");
    assert.equal(output.timeline_audit.schema, audit.schema);
    assert.equal(output.duration_contract.scope, "assembly_timeline");
    assert.equal(output.duration_contract.within_tolerance, true);
    assert.equal(output.receipt.duration_contract.policy, "strict");
  });
});

test("full audio coverage rejects silent gaps and strict duration rejects short tracks", { timeout: 120_000 }, async () => {
  await withServer(async ({ out, store, client }) => {
    const media = join(out, "media");
    const one = join(media, "one.mp4"), two = join(media, "two.mp4"), short = join(media, "short.wav");
    makeClip(one, 2, { freq: 220 }); makeClip(two, 2, { freq: 220 }); makeTone(short, 0.5, 660);
    for (const [id, kind, path] of [["clip-one", "video", one], ["clip-two", "video", two], ["short", "audio", short]] as const)
      index(store, id, kind, id, path);
    const gap = await client.call("assemble", {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "short" }], audio_coverage: "full",
    });
    assert.equal(gap.isError, true);
    assert.match((gap.content as any[])[0].text, /AUDIO_COVERAGE_INCOMPLETE/);

    const shortStrict = await client.call("assemble", {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "short", duration_seconds: 4 }], duration_policy: "strict",
    });
    assert.equal(shortStrict.isError, true);
    assert.match((shortStrict.content as any[])[0].text, /AUDIO_DURATION_MISMATCH/);

    const partial = await assemble(client, {
      asset_ids: ["clip-one", "clip-two"], original_audio_volume: 0,
      audio_tracks: [{ asset_id: "short", duration_seconds: 4 }], duration_policy: "max",
    });
    const audit = partial.receipt.timeline_audit;
    assert.equal(audit.policies.duration_policy, "max");
    assert.equal(audit.audio.tracks[0].sourceShortfallSeconds, 3.5);
    assert.equal(audit.audio.tracks[0].actualPlaybackDurationSeconds, 0.5);
    assert.equal(audit.audio.full_coverage, false);
    assert.ok(audit.audio.gaps.length >= 1);
    assert.ok(audit.warnings.some((line: string) => /Duration policy 'max'/.test(line)));
    assert.equal(partial.receipt.duration_contract.status, "partial");
  });
});
