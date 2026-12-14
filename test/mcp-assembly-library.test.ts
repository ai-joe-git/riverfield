import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProductionStore } from "../server/production-store.ts";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const actor = { kind: "agent" as const, id: "test" };
function makeClip(path: string, seconds: number) {
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=1280x704:r=24",
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=32000", "-frames:v", String(Math.round(seconds * 24)),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path], { stdio: "ignore" });
}

test("explicit assemble registers a playable film in the production-first Library", { timeout: 30_000 }, async () => {
  const out = mkdtempSync("/tmp/riverfield-mcp-assembly-");
  const store = new ProductionStore(out, { mediaRoots: [out] });
  store.createProduction({ id: "assembly-film", title: "Assembly Film" }, actor, "p");
  const media = join(out, "media"); mkdirSync(media, { recursive: true });
  const clips: string[] = [];
  for (const [index, id] of ["clip-one", "clip-two"].entries()) {
    const path = join(media, `${id}.mp4`); makeClip(path, 1);
    store.indexAsset("assembly-film", { id, kind: "video", label: `Clip ${index + 1}`, path, category: "renders", tags: ["clip"] }, actor, `asset-${id}`);
    clips.push(id);
  }
  let server: ReturnType<typeof spawn> | undefined;
  let client: StudioMcp | undefined;
  let log = "";
  try {
    const port = 34000 + Math.floor(Math.random() * 1000);
    const base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts"], {
      env: { ...process.env, PORT: String(port), RIVERFIELD_HOST: "127.0.0.1", RIVERFIELD_OUT: out,
        RIVERFIELD_PASSCODE: "", RIVERFIELD_MAX_ACTIVE: "0", RIVERFIELD_MAX_RUNS_PER_DAY: "0", RIVERFIELD_HALOGEN: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout!.on("data", (data) => log += data);
    server.stderr!.on("data", (data) => log += data);
    for (let attempt = 0; !log.includes("riverfield on") && attempt < 200; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(log, /riverfield on/);
    client = new StudioMcp(base + "/mcp");
    const assembled = resultData(await client.call("assemble", {
      asset_ids: clips, production_id: "assembly-film", title: "The Explicit Assembly", category: "episodes",
      request_id: "assembly-library-1",
    }));
    assert.ok(assembled.production_assets?.length, JSON.stringify(assembled));
    const delivered = assembled.production_assets[0];
    assert.equal(delivered.category, "episodes");
    const again = resultData(await client.call("assemble", {
      asset_ids: clips, production_id: "assembly-film", title: "The Explicit Assembly", category: "episodes",
      request_id: "assembly-library-1",
    }));
    assert.equal(again.job_id, assembled.job_id, "the assembly request key returns the original deliverable");
    assert.equal(again.production_assets[0].id, delivered.id);
    const library = await (await fetch(base + "/api/library/episodes")).json() as any;
    const film = library.episodes.find((row: any) => row.assetId === delivered.id);
    assert.ok(film, JSON.stringify(library.episodes.map((row: any) => [row.assetId, row.title])));
    assert.equal(film.title, "The Explicit Assembly");
    assert.equal(film.productionId, "assembly-film");
    assert.equal(film.status, "completed");
    assert.equal(film.technicalValidation, "passed");
    assert.match(film.url, /\/api\/productions\/assembly-film\/media\?assetId=/);
  } finally {
    await client?.close();
    if (server) { server.kill("SIGTERM"); if (server.exitCode === null) await once(server, "exit"); }
    rmSync(out, { recursive: true, force: true });
  }
});
