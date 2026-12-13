// Focused image A/B validation: the original ComfyUI autoregressive prompt path against the
// native Halogen prompt path, with identical diffusion settings. It saves both candidates, the
// effective prompts, graph hashes, blinded independent reviews and resource samples.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { applyInputs, isFileValue, resolveValues, Runner, type FileValue, type Values } from "../server/runner.ts";
import { HalogenRuntime } from "../server/halogen-runtime.ts";
import { localText, resolveLocalWriter } from "../server/local-writer.ts";
import { acquireTextPhase } from "../server/text-phase.ts";
import { qwen4Profile, qwen4RequestParameters } from "../server/qwen4-quality.ts";
import { writeWorkspaceCompletion } from "../server/workspace-writer.ts";
import { imageTextBranch, imageTextOutput, imageTextPrompt, rewireImageTextBranch } from "../server/image-text-branches.ts";
import { pressureLevel, sampleResources } from "../server/dwd-batch.ts";

type Family = "h3-image" | "h3-image-edit" | "moss-turbo" | "create-image" | "qwen-image-2-1" | "style-reference";
const root = repoRoot();
const runner = new Runner();
const halogen = new HalogenRuntime();
const apps = loadRegistry(root).apps;
const family = (process.argv[2] ?? "h3-image") as Family;
const app = apps.find((row) => row.id === family)!;
if (!app?.workflowPath) throw new Error(`Unknown image family ${family}`);
const branch = imageTextBranch(family);
if (!branch) throw new Error(`No native image branch for ${family}`);
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const image = (path: string): FileValue => ({ bytes: new Uint8Array(readFileSync(path)), name: path.split("/").pop()!, type: "image/png" });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const directory = join(root, "docs", "validation", "halogen-image-ab", `${family}-${stamp}`);
mkdirSync(directory, { recursive: true });

type Fixture = {
  values: Values;
  brief: string;
  editSource?: FileValue;
  styleReference?: FileValue;
  identity: string;
  requirements: string[];
  quality: "image-prompt";
};
const fixtures: Record<Family, Fixture> = {
  "h3-image": {
    values: {
      prompt: "A cinematic still from Suite 404: Akari, a young woman with long dark violet hair and amber eyes, stands at the rain-streaked window of an ornate burgundy Tokyo hotel bedroom at night. She wears a maroon satin slip dress with a matching robe slipping from one shoulder. Warm lamplight glows behind her, cold neon rain light crosses her face, a folded letter rests on the sill. Shallow depth of field, 35 mm film grain, restrained cinematic lighting, no text.",
      expand: true, aspect: "3:2 (Photo)", resolution: 4, steps: 6, sampler: "euler", scheduler: "simple", seed: 20261213,
      unet_name: "minimax_h3_image_pruned_int8_convrot.safetensors",
      clip_name: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
      vae_name: "minimax_h3_image_vae_fp16.safetensors",
      pe_model: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
    },
    brief: "Suite 404, night. Akari at the rain-streaked bedroom window, burgundy room, maroon satin dress and robe, folded letter on the sill.",
    identity: "Akari: young woman, long dark violet hair, amber eyes, maroon satin slip dress and matching robe. One person only.",
    requirements: ["Akari is the only visible person", "long dark violet hair", "amber eyes", "maroon satin slip dress and robe", "burgundy hotel bedroom", "rain-streaked window at night", "folded letter on the sill", "no text"],
    quality: "image-prompt",
  },
  "h3-image-edit": {
    values: {
      image: image(join(root, "out/media/suite404-official/Suite_404_Akari_Sheet_Qwen21_Base_2MP.png")),
      prompt: "Drape a burgundy satin robe over Akari's shoulders and add a small brass room key on a thin ribbon around her neck. Keep her face, hair, amber eyes, expression, pose, body, the maroon slip dress beneath, the four-view character-sheet layout, panel spacing and plain neutral background exactly unchanged. Change nothing else.",
      expand: true, resize: false, resolution: 4, steps: 8, sampler: "er_sde", scheduler: "simple", seed: 20261213,
      unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
      clip_name: "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors",
      vae_name: "p-h3-image_vae_int8_convrot.safetensors",
      pe_model: "p-h3-image_prompt_upsampler_w4a8.safetensors",
    },
    brief: "Edit the supplied Akari character sheet: drape a burgundy satin robe over her shoulders and add a small brass room key on a thin ribbon around her neck. Preserve her face, hair, eyes, expression, pose, body, the maroon slip dress, the four-view sheet layout, panel spacing and the plain background. Change nothing else.",
    editSource: image(join(root, "out/media/suite404-official/Suite_404_Akari_Sheet_Qwen21_Base_2MP.png")),
    identity: "Akari: young woman, long dark violet hair, amber eyes, maroon satin slip dress. The sheet has four views on a plain neutral background.",
    requirements: ["burgundy satin robe added over the shoulders", "small brass room key on a thin ribbon added", "face, hair, amber eyes and expression unchanged", "pose and body unchanged", "maroon slip dress unchanged", "four-view sheet layout and panel spacing unchanged", "plain neutral background unchanged", "no other changes"],
    quality: "image-prompt",
  },
  "moss-turbo": {
    values: {
      prompt: "Cinematic still from The Last Drop: VELA-6, a palm-sized brushed-copper triangular maintenance robot with one circular cyan optical eye and three small black rubber wheels, and MOSS, a bright green tree frog with golden eyes and cream throat, beside a wilting seedling in a small terracotta planter. They are inside a single abandoned desert greenhouse with weathered pale terracotta brick, a curved glass roof with dark metal ribs, a long oak workbench, dust motes in warm afternoon sunlight and a clear water capsule. Premium practical miniature macro cinematography, shallow depth of field, no text.",
      rewrite: true, aspect: "3:2 (Photo)", steps: 8, cfg: 1.5, seed: 20261213,
    },
    brief: "The Last Drop: VELA-6 (copper triangular robot with one cyan eye and three black rubber wheels) and MOSS (bright green tree frog, golden eyes, cream throat) beside a wilting seedling in a terracotta planter, abandoned desert greenhouse, curved glass roof, oak workbench, warm afternoon sun, water capsule, practical miniature macro look, no text.",
    identity: "VELA-6: palm-sized non-humanoid brushed-copper triangular robot, one circular cyan optical eye, three small black rubber wheels. MOSS: real small bright green tree frog, golden eyes, cream throat, natural limbs. One seedling in a terracotta planter.",
    requirements: ["VELA-6 is a copper triangular robot with one cyan eye and three wheels", "MOSS is a bright green tree frog with golden eyes and cream throat", "wilting seedling in a terracotta planter", "abandoned desert greenhouse with curved glass roof", "long oak workbench", "warm afternoon sunlight and dust", "practical miniature macro look", "no text"],
    quality: "image-prompt",
  },
  "create-image": {
    values: {
      prompt: "A cinematic still from Suite 404: Akari, a young woman with long dark violet hair and amber eyes, stands at the rain-streaked window of an ornate burgundy Tokyo hotel bedroom at night, maroon satin slip dress and matching robe, warm lamplight, cold neon rain light, folded letter on the sill, shallow depth of field, 35 mm film grain, no text.",
      expand: true, look: "", aspect: "3:2", resolution: 2, steps: 15, seed: 20261213,
    },
    brief: "Suite 404, night. Akari at the rain-streaked bedroom window, burgundy room, maroon satin dress and robe, folded letter on the sill, cinematic 35 mm film still, no text.",
    identity: "Akari: young woman, long dark violet hair, amber eyes, maroon satin slip dress and matching robe. One person only.",
    requirements: ["Akari is the only visible person", "long dark violet hair", "amber eyes", "maroon satin slip dress and robe", "burgundy hotel bedroom", "rain-streaked window at night", "folded letter on the sill", "no text"],
    quality: "image-prompt",
  },
  "qwen-image-2-1": {
    values: {
      prompt: "A cinematic still from Suite 404: Akari, a young woman with long dark violet hair and amber eyes, stands at the rain-streaked window of an ornate burgundy Tokyo hotel bedroom at night, maroon satin slip dress and matching robe, warm lamplight, cold neon rain light, folded letter on the sill, shallow depth of field, 35 mm film grain, no text.",
      model: "qwen_image_2.1_int8_convrot.safetensors", expand: true, aspect: "3:2 (Photo)", megapixels: 2, steps: 25, seed: 20261213,
    },
    brief: "Suite 404, night. Akari at the rain-streaked bedroom window, burgundy room, maroon satin dress and robe, folded letter on the sill, cinematic 35 mm film still, no text.",
    identity: "Akari: young woman, long dark violet hair, amber eyes, maroon satin slip dress and matching robe. One person only.",
    requirements: ["Akari is the only visible person", "long dark violet hair", "amber eyes", "maroon satin slip dress and robe", "burgundy hotel bedroom", "rain-streaked window at night", "folded letter on the sill", "no text"],
    quality: "image-prompt",
  },
  "style-reference": {
    values: {
      style: image(join(root, "out/media/suite404-official/Suite_404_Bathroom_Master.png")),
      prompt: "Akari, a young woman with long dark violet hair and amber eyes, standing in the ornate burgundy bathroom of Suite 404 at night, maroon satin slip dress, warm brass light and rain on the window, one person only, no text.",
      enhance: true, aspect: "3:2 (Photo)", megapixels: 1, seed: 20261213,
    },
    brief: "Apply the reference image's transferable painterly style to a new Suite 404 scene: Akari in the ornate burgundy bathroom at night, long dark violet hair, amber eyes, maroon satin slip dress, warm brass light, rain on the window, one person, no text.",
    identity: "Akari: young woman, long dark violet hair, amber eyes, maroon satin slip dress. The style reference supplies medium, palette, surface and light language only; its room and objects are not the subject.",
    styleReference: image(join(root, "out/media/suite404-official/Suite_404_Bathroom_Master.png")),
    requirements: ["Akari is the only visible person", "long dark violet hair", "amber eyes", "maroon satin slip dress", "ornate burgundy bathroom", "warm brass light and rain on the window", "the reference's painterly medium and palette are transferred", "no text"],
    quality: "image-prompt",
  },
};

function reachable(graph: Record<string, any>): { outputs: string[]; nodes: string[]; textGenerate: string[] } {
  const outputs = Object.entries(graph).filter(([, node]) => /^Save|SaveImage|SaveAudio/.test(String(node.class_type))).map(([id]) => id);
  const seen = new Set<string>();
  const stack = [...outputs];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const inputs = graph[id]?.inputs ?? {};
    const walk = (value: unknown) => {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isInteger(value[1])) stack.push(value[0]);
      else if (value && typeof value === "object") Object.values(value as Record<string, unknown>).forEach(walk);
    };
    Object.values(inputs).forEach(walk);
  }
  return { outputs, nodes: [...seen], textGenerate: [...seen].filter((id) => /TextGenerate/.test(String(graph[id]?.class_type))) };
}

function graphFor(values: Values): Record<string, any> {
  const graph = JSON.parse(readFileSync(app.workflowPath!, "utf8")) as Record<string, any>;
  applyInputs(app, resolveValues(app, values), {
    json: graph,
    setInput(node, field, value) { graph[node].inputs = { ...(graph[node].inputs ?? {}), [field]: value }; },
  }, (file) => `asset:${sha(file.bytes).slice(0, 16)}`);
  return graph;
}

async function comfyHistory(jobId: string): Promise<{ text: string; raw: unknown }> {
  const base = (process.env.COMFYUI_URL ?? "http://127.0.0.1:8189").replace(/\/$/, "");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`${base}/history/${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) { await new Promise((resolve) => setTimeout(resolve, 1000)); continue; }
      const body = await response.json() as Record<string, { outputs?: Record<string, { text?: string[] }> }>;
      const entry = body[jobId] ?? body[Object.keys(body)[0]];
      const text = Object.values(entry?.outputs ?? {}).flatMap((output) => output.text ?? []).join("\n").trim();
      if (text) return { text, raw: body };
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } catch { await new Promise((resolve) => setTimeout(resolve, 1000)); }
  }
  return { text: "", raw: null };
}

async function comfyHistoryText(jobId: string): Promise<string> {
  return (await comfyHistory(jobId)).text;
}

async function render(label: string, values: Values, transform?: (graph: Record<string, any>) => void) {
  const started = performance.now();
  let submitted: Record<string, any> | null = null;
  const job = await runner.submit(app, values, undefined, (graph) => {
    submitted = graph as Record<string, any>;
    transform?.(submitted);
  });
  await job.wait();
  if (job.status !== "succeeded") throw new Error(`${family} ${label} ended ${job.status}: ${job.error?.message ?? "unknown"}`);
  const totalMs = performance.now() - started;
  const files: string[] = [];
  let text = "";
  for (const output of job.outputs) {
    if (output.type === "image" || output.contentType?.startsWith("image/")) {
      const name = `${label}-${output.name}`;
      await output.toFile(join(directory, name));
      files.push(name);
    } else {
      const bytes = await output.toBytes().catch(() => new Uint8Array());
      const decoded = new TextDecoder().decode(bytes).trim();
      if (decoded) text += `${output.nodeId}: ${decoded}\n`;
      writeFileSync(join(directory, `${label}-${output.nodeId}.${output.type || "txt"}`), bytes);
    }
  }
  const history = await comfyHistory(job.id);
  if (history.raw) writeFileSync(join(directory, `${label}.history.json`), JSON.stringify(history.raw, null, 1));
  writeFileSync(join(directory, `${label}.graph.json`), JSON.stringify(submitted, null, 1));
  const mediaSha256 = files.map((file) => ({ file, sha256: sha(readFileSync(join(directory, file))) }));
  return { label, totalMs, files, mediaSha256, text: (history.text || text).trim(), graph: submitted!, graphSha256: submitted ? sha(JSON.stringify(submitted)) : null };
}

const sample = sampleResources();
const pressure = pressureLevel(sample);
console.log(`preflight: RAM ${Math.round((sample.ramAvailableMb ?? 0) / 1024)} GiB, GTT ${Math.round(sample.gttUsedMb ?? 0)} MB, ${pressure.level}`);
if (pressure.level === "danger") throw new Error(`Unsafe pressure: ${pressure.reasons.join("; ")}`);

const fixture = fixtures[family];
const samples: unknown[] = [{ at: new Date().toISOString(), stage: "preflight", sample: sampleResources() }];
const rows: Record<string, unknown> = { family, app: app.id, directory, fixture: { brief: fixture.brief, identity: fixture.identity, requirements: fixture.requirements },
  diffusion: { seed: fixture.values.seed, steps: fixture.values.steps, sampler: fixture.values.sampler, scheduler: fixture.values.scheduler,
    aspect: fixture.values.aspect, resolution: fixture.values.resolution, cfg: fixture.values.cfg,
    unet: fixture.values.unet_name, clip: fixture.values.clip_name, vae: fixture.values.vae_name } };

let release: (() => Promise<void>) | null = null;
try {
  // 1. Native prompt on Halogen. ComfyUI models are released first.
  await runner.ping();
  release = await acquireTextPhase(runner, { staysResident: false, signal: AbortSignal.timeout(180_000) });
  await halogen.ensure();
  const writer = await resolveLocalWriter(halogen);
  if (!writer) throw new Error("Halogen did not expose the target writer.");
  const nativeGraph = graphFor(fixture.values);
  const prompt = imageTextPrompt(nativeGraph, branch);
  const media = (branch.media ?? []).map((slot) => fixture.values[slot]).filter(isFileValue);
  const quality = qwen4Profile(fixture.quality);
  const textStarted = performance.now();
  const generated = await writeWorkspaceCompletion(writer, {
    system: prompt.system, prompt: prompt.user, images: media, requestParameters: qwen4RequestParameters(quality),
    imagesFirst: media.length > 0, timeoutMs: 30 * 60_000,
  });
  const nativeText = imageTextOutput(branch, String(generated.choice?.message?.content ?? ""));
  const textMs = performance.now() - textStarted;
  writeFileSync(join(directory, "native.prompt.txt"), nativeText, "utf8");
  writeFileSync(join(directory, "native.system.txt"), prompt.system, "utf8");
  writeFileSync(join(directory, "native.user.txt"), prompt.user, "utf8");
  rows.native = { prompt: nativeText, promptSource: branch.promptSource, systemSha256: sha(prompt.system), userSha256: sha(prompt.user),
    textSha256: sha(nativeText), textMs, requestParameters: generated.rawResponse ? qwen4RequestParameters(quality) : null,
    reasoningTokens: generated.rawResponse?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    answerTokens: generated.rawResponse?.usage?.completion_tokens !== undefined && generated.rawResponse?.usage?.completion_tokens_details?.reasoning_tokens !== undefined
      ? generated.rawResponse.usage.completion_tokens - generated.rawResponse.usage.completion_tokens_details.reasoning_tokens : null,
    references: (branch.media ?? []).flatMap((slot) => { const value = fixture.values[slot]; return isFileValue(value) ? [{ slot, name: value.name, sha256: sha(value.bytes) }] : []; }) };
  // 2. Free Halogen before ComfyUI renders.
  await release();
  release = null;
  await halogen.stopOwned().catch(() => undefined);
  samples.push({ at: new Date().toISOString(), stage: "after-native-prompt", sample: sampleResources() });

  // 3. Original ComfyUI render with its own autoregressive branch. A prior probe with the
  // identical fixture, seed, settings and graph may be reused instead of repeating it.
  let original: { label: string; totalMs: number | null; files: string[]; text: string; graph: Record<string, any>; graphSha256: string | null };
  if (process.env.REUSE_ORIGINAL_IMAGE) {
    const name = `original-${process.env.REUSE_ORIGINAL_IMAGE.split("/").pop()}`;
    copyFileSync(process.env.REUSE_ORIGINAL_IMAGE, join(directory, name));
    const graph = graphFor(fixture.values);
    original = { label: "original", totalMs: process.env.REUSE_ORIGINAL_MS ? Number(process.env.REUSE_ORIGINAL_MS) : null,
      files: [name], text: process.env.REUSE_ORIGINAL_JOB ? await comfyHistoryText(process.env.REUSE_ORIGINAL_JOB) : "",
      graph, graphSha256: sha(JSON.stringify(graph)) };
  } else {
    original = await render("original", fixture.values);
  }
  writeFileSync(join(directory, "original.prompt.txt"), original.text || "", "utf8");
  const originalGraph = original.graph;
  rows.original = { prompt: original.text || null, graphSha256: original.graphSha256, totalMs: original.totalMs, files: original.files,
    mediaSha256: original.files.map((file) => ({ file, sha256: sha(readFileSync(join(directory, file))) })), reused: Boolean(process.env.REUSE_ORIGINAL_IMAGE),
    reachable: reachable(originalGraph), autoregressiveNodes: Object.entries(originalGraph).filter(([, node]) => /TextGenerate/.test(String(node.class_type))).map(([id]) => id) };
  samples.push({ at: new Date().toISOString(), stage: "after-original-render", sample: sampleResources() });

  // 4. Native render: same values, same seed and diffusion settings; the AR branch is removed.
  const native = await render("native", fixture.values, (graph) => rewireImageTextBranch(graph, branch, nativeText));
  rows.nativeRender = { graphSha256: native.graphSha256, totalMs: native.totalMs, files: native.files, mediaSha256: native.mediaSha256,
    reachable: reachable(native.graph), autoregressiveNodes: Object.entries(native.graph).filter(([, node]) => /TextGenerate/.test(String(node.class_type))).map(([id]) => id) };
  samples.push({ at: new Date().toISOString(), stage: "after-native-render", sample: sampleResources() });
  rows.endToEnd = { originalMs: original.totalMs, nativeMs: textMs + native.totalMs, textMs, renderMs: native.totalMs,
    ...(original.totalMs ? { speedup: Math.round((original.totalMs / (textMs + native.totalMs)) * 100) / 100 } : {}) };

  // 5. Fresh Halogen context for reviewers. The candidates are already generated.
  release = await acquireTextPhase(runner, { staysResident: false, signal: AbortSignal.timeout(180_000) });
  await halogen.ensure();
  const reviewerWriter = await resolveLocalWriter(halogen);
  if (!reviewerWriter) throw new Error("Halogen did not expose the reviewer writer.");

  // 6. Blinded independent reviews. The reviewer never learns the backend.
  const candidates = [
    { id: "A", file: original.files[0], backend: "comfyui" },
    { id: "B", file: native.files[0], backend: "halogen" },
  ].sort(() => Math.random() - 0.5);
  const reviewSystem = `You are an independent image-production reviewer. You do not know which system generated the candidate. Judge the candidate against the production requirement and identity. Return ONE JSON object only:
{"semantic_fidelity":1-5,"visual_quality":1-5,"character_identity":1-5,"edit_precision":1-5,"preservation":1-5,"defects":[{"severity":"blocking|warning","description":"..."}],"blocking":true|false,"reasons":["..."]}
Use 1 for a clear failure and 5 for full compliance. Be strict about identity, requested edits and unrelated-content preservation. Do not invent a defect.`;
  const reviews: Record<string, unknown>[] = [];
  for (const candidate of candidates) {
    const images = [image(join(directory, candidate.file))];
    let prompt = `PRODUCTION REQUIREMENT:\n${fixture.brief}\n\nIDENTITY / CANONICAL FACTS:\n${fixture.identity}\n\nREQUIRED OUTCOMES:\n${fixture.requirements.map((row) => `- ${row}`).join("\n")}\n\nCANDIDATE ${candidate.id}. Review it against every required outcome and return the JSON.`;
    if (fixture.editSource) {
      images.unshift({ ...fixture.editSource, name: "source.png" });
      prompt = `The first image is the SOURCE. The second image is CANDIDATE ${candidate.id}, an edit of the source.\n\n${prompt}\n\nFor preservation, compare it directly with the SOURCE.`;
    } else if (fixture.styleReference) {
      images.unshift({ ...fixture.styleReference, name: "style-reference.png" });
      prompt = `The first image is the STYLE REFERENCE. The second image is CANDIDATE ${candidate.id}. Judge whether the candidate transfers the reference's medium, palette, surface and light language without copying its room or objects, and whether it satisfies the production requirement.\n\n${prompt}`;
    }
    const started = performance.now();
    const result = await localText(reviewerWriter, { system: reviewSystem, prompt, images, quality: qwen4Profile("comparison"), imagesFirst: true });
    let parsed: any = null;
    try { parsed = JSON.parse(result.text.slice(result.text.indexOf("{"), result.text.lastIndexOf("}") + 1)); } catch { parsed = null; }
    reviews.push({ blindedId: candidate.id, backend: candidate.backend, reviewMs: performance.now() - started, parsed,
      reasoningTokens: result.receipt?.reasoningTokens ?? null, answerTokens: result.receipt?.answerTokens ?? null, raw: result.text });
    writeFileSync(join(directory, `review-${candidate.id}-${candidate.backend}.json`), result.text, "utf8");
  }
  rows.reviews = reviews;
  const byBackend = Object.fromEntries(reviews.map((review: any) => [review.backend, review.parsed]));
  const score = (value: any) => Number(value?.semantic_fidelity ?? 0) + Number(value?.visual_quality ?? 0) + Number(value?.character_identity ?? 0) + Number(value?.edit_precision ?? 0) + Number(value?.preservation ?? 0);
  rows.verdict = {
    originalScore: byBackend.comfyui ? score(byBackend.comfyui) : null,
    nativeScore: byBackend.halogen ? score(byBackend.halogen) : null,
    nativeBlocking: Boolean(byBackend.halogen?.blocking),
    delta: byBackend.comfyui && byBackend.halogen ? score(byBackend.halogen) - score(byBackend.comfyui) : null,
  };
} finally {
  if (release) await release().catch(() => undefined);
  await halogen.stopOwned().catch(() => undefined);
  samples.push({ at: new Date().toISOString(), stage: "finished", sample: sampleResources() });
}

rows.samples = samples;
writeFileSync(join(directory, "results.json"), JSON.stringify(rows, null, 2));
console.log(JSON.stringify({ family, directory, verdict: rows.verdict, native: (rows.native as any)?.textMs, original: (rows.original as any)?.totalMs, nativeRender: (rows.nativeRender as any)?.totalMs,
  originalReachableTextGenerate: (rows.original as any)?.reachable?.textGenerate, nativeReachableTextGenerate: (rows.nativeRender as any)?.reachable?.textGenerate }, null, 2));
