#!/usr/bin/env node
// Riverfield MCP — execution only.
//
// The external agent writes the story/creative brief, selects the references, chooses workflow
// parameters and decides whether the result is good. For H3 video workflows Riverfield runs the
// mandatory validated SuperPrompt compiler before inference; other families receive their declared
// direct inputs. Riverfield validates and executes the selected workflow, returns the job and real
// media, and assembles the clips the caller explicitly selected. There is no hidden creative
// planner, reference planner, QA judge or autonomous Studio loop in this surface.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { InputError, inputErrorBody } from "../server/input-error.ts";
import { mediaKind, productionMediaRoots, resolveMediaPath } from "../server/production-media.ts";
import { validateCreativeBrief } from "../server/superprompt-compiler.ts";

const BASE = (process.env.RIVERFIELD_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const PORT = Number(process.env.RIVERFIELD_MCP_PORT || 3010);
const HOST = process.env.RIVERFIELD_MCP_HOST || "127.0.0.1";
const ROOT = resolve(import.meta.dirname, "..");
const OUT = process.env.RIVERFIELD_OUT || resolve(ROOT, "out");
const PUBLIC_BASE = (process.env.RIVERFIELD_PUBLIC_URL || "").replace(/\/$/, "") || undefined;
const INTERNAL_SECRET = process.env.RIVERFIELD_INTERNAL_SECRET || process.env.RIVERFIELD_TOKEN || "riverfield-local-internal";
const INTERNAL_WORKFLOW_IDS = new Set(["prompt-enhancer", "ltx-prompt-generator", "studio-writer"]);
const DONE = new Set(["succeeded", "failed", "canceled", "expired", "lost"]);

type Any = Record<string, any>;
class StudioHttpError extends Error {
  status: number;
  body: any;
  constructor(status: number, body: any, message: string) { super(message); this.status = status; this.body = body; }
}

async function api(path: string, init?: RequestInit, base = BASE): Promise<any> {
  const headers: Record<string, string> = { ...((init?.headers as Record<string, string> | undefined) ?? {}),
    "x-riverfield-internal": INTERNAL_SECRET, "x-riverfield-mcp": "1" };
  const res = await fetch(base + path, { ...init, headers });
  const raw = await res.text();
  let body: any = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
  if (!res.ok) throw new StudioHttpError(res.status, body, `${res.status} ${body?.error || body?.message || String(raw).slice(0, 300)}`);
  return body;
}

const text = (value: unknown, compact = false) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, compact ? undefined : 2) }],
});
const fail = (error: unknown) => {
  const data = error instanceof InputError ? inputErrorBody(error)
    : error instanceof StudioHttpError
      ? { ...((error.body && typeof error.body === "object") ? error.body : {}), error: error.body?.error || error.message,
          status: error.status, code: error.body?.code || "HTTP_ERROR", retryable: error.status >= 500 }
      : undefined;
  return {
    content: [{ type: "text" as const, text: data ? JSON.stringify(data) : `Error: ${error instanceof Error ? error.message : String(error)}` }],
    ...(data ? { structuredContent: data } : {}), isError: true,
  };
};

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

function compactInput(input: Any) {
  return {
    id: input.id,
    type: input.type,
    label: input.label,
    ...(input.default !== undefined ? { default: input.default } : {}),
    ...(input.required ? { required: true } : {}),
    ...(input.hidden ? { hidden: true } : {}),
    ...(input.derived ? { derived: true } : {}),
    ...(input.min !== undefined ? { min: input.min } : {}),
    ...(input.max !== undefined ? { max: input.max } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
    ...(input.multiple ? { multiple: true } : {}),
    ...(input.limits ? { limits: input.limits } : {}),
    ...(input.help ? { help: input.help } : {}),
    ...(Array.isArray(input.options) ? { options: input.options.map((option: Any) =>
      typeof option === "string" ? option : { value: option.value, ...(option.label ? { label: option.label } : {}) }) } : {}),
    ...(input.show_if ? { show_if: input.show_if } : {}),
  };
}

function promptingGuide(app: Any): string {
  const id = String(app.id);
  const inputs: Any[] = Array.isArray(app.inputs) ? app.inputs : [];
  const hasInput = (inputId: string) => inputs.some((input) => input.id === inputId);
  const contract = app.prompt_contract;
  if (contract?.required && contract.compiler_id === "superprompt-h3") {
    const toggle = hasInput("superprompt");
    const toggleNote = toggle
      ? " This workflow exposes the SuperPrompt toggle. superprompt=true: prompt is ONE complete creative brief for the WHOLE production and Riverfield runs the SuperDirector pipeline: ONE SuperDirector generation produces a shared creative context (artistic direction, permanent characters, recurring environments, common sound direction) plus one ordinary creative brief per segment; the SimplePromptBatcher combines the identical shared context with each brief; the original Prompt Generator then processes each combined brief independently with its authoritative, completely unchanged system prompt and emits the native H3 prompt itself (characters, environments, props, lighting, narrative, dialogue/ambience/music and transitions keep global continuity); each segment renders independently through native RiverFlash HIP on the exact frame grid and the final film is assembled losslessly in order. Episode planning and native prompt writing are never a single generation. Configure production through workflow_parameters: duration = TOTAL production duration, segment_duration = requested segment length; segment_count is derived by Riverfield (a supplied value must agree with the derivation). superprompt=false: prompt is the direct native H3 prompt, submitted byte-for-byte as one clip without the compiler. "
      : "";
    return "MCP creative brief -> V8 SuperPrompt: submit a plain creative brief (non-empty text) in prompt or creative_brief.brief (story beat, characters, references, action, camera intent and any exact dialogue you want in the brief text). "
      + "Riverfield runs the mandatory V8 SuperPrompt compiler flow with the raw Qwen3.8-27B TextGenerateV2 generator and V8 model settings, selecting V8 guide node 47 (Ref2VA) when reference images are supplied (or the Ref2VA app with references) and passing those reference images to the generator, otherwise guide node 226 (FL2VA/I2VA/T2VA) with no generator images. "
      + "It builds the exact V8 RiverfieldEpisodeInstructions system/user prompt, parses the V8 production envelope, applies SimplePromptBatcher semantics (shared prepend/append around every ordered clip) adapted to independent native segment executions, and passes the generated prompts through unchanged with no semantic validation, normalization, guard, repair or retry. The receipt records brief, raw output/hashes, compiled segment prompts, guide/envelope hashes, exact model settings and timings. "
      + toggleNote
      + "The app prompt field for manual GUI / /api/apps/:id/run without the toggle is the direct generated H3 prompt and is submitted byte-for-byte without the compiler or prompt rewriting. "
      + "Do not pass prompt_enhancer, prompt_mode, writer_backend, system_prompt or other bypass fields. "
      + (contract.compiler_ready === false ? `Compiler unavailable: ${contract.compiler_error ?? "unknown reason"}.` : "Compiler ready.");
  }
  if (contract?.kind === "parameter_validation") return contract.guidance;
  const hasPromptEnhancer = hasInput("prompt_enhancer");
  const enhancerNote = hasPromptEnhancer
    ? " The workflow submits the prompt as provided; enable prompt_enhancer only if you explicitly want its native enhancement."
    : " The workflow submits the prompt as provided and has no prompt_enhancer input.";
  if (app.riverflash?.profile === "h3-fl2va-dwd2step-v8" || id === "h3-fl2va-riverflash") {
    return "MCP: this native RiverFlash app exposes the SuperPrompt toggle. superprompt=true: submit ONE complete creative brief for the whole production in prompt or creative_brief.brief; Riverfield runs the SuperDirector pipeline — ONE SuperDirector generation produces a shared creative context plus one ordinary creative brief per segment (guide node 226, FL2VA/I2VA/T2VA, no reference images passed to the generators), the SimplePromptBatcher combines the identical shared context with each brief, and the original Prompt Generator processes each combined brief independently with its authoritative unchanged system prompt, emitting the native H3 prompt itself; each segment renders independently through native RiverFlash HIP and the final film is assembled losslessly. Set duration = TOTAL production duration and segment_duration = requested segment length; segment_count is derived by Riverfield. superprompt=false (or the manual GUI form): the prompt is the direct generated H3 prompt, submitted byte-for-byte as one clip without the compiler. "
      + "Inputs: prompt plus optional first_frame/last_frame (neither=T2VA, first-only=I2VA, last-only=L2VA, both=FL2VA; this app accepts no Ref2VA reference images). Pure T2VA stays pure T2VA: no reference images or conditioning frames are ever generated automatically. "
      + "Explicit SimplePromptBatcher production: workflow_parameters batch_prepend (shared prepend), batch_briefs (ordered scene briefs, exactly one per line — the line count selects the mode and must agree with the segment count derived from duration/segment_duration) and the optional batch_append. The SuperDirector is bypassed completely: the original SimplePromptBatcher semantics combine the identical shared prepend/append with each ordered brief and the original Prompt Generator compiles each combined brief independently with its authoritative, completely unchanged system prompt (guide node 226, FL2VA/I2VA/T2VA, no reference images). compile_only=true records the generated native prompts in the compilation receipt and text outputs without launching any video render; it is also valid with superprompt=true production. "
      + "backend=riverflash is the default native V8 profile; backend=comfyui is an explicit alternative. steps=2/4 selects the matching DWD adapter; upscale=off/x2/x4 optionally chains native RelayVSR.";
  }
  if (app.riverflash?.profile === "h3-ref2va-dwd2step-spark" || id === "h3-ref2va-riverflash") {
    return "MCP: this native RiverFlash app exposes the SuperPrompt toggle. superprompt=true: submit ONE complete creative brief for the whole production in prompt or creative_brief.brief; Riverfield runs the SuperDirector pipeline — ONE SuperDirector generation produces a shared creative context plus one ordinary creative brief per segment (guide node 47, Ref2VA; the ordered independent reference images are passed to the generators), the SimplePromptBatcher combines the identical shared context with each brief, and the original Prompt Generator processes each combined brief independently with its authoritative unchanged system prompt, emitting the native H3 prompt itself; each segment renders independently through native RiverFlash HIP and the final film is assembled losslessly. Set duration = TOTAL production duration and segment_duration = requested segment length; segment_count is derived by Riverfield. superprompt=false (or the manual GUI form): the prompt is the direct generated H3 prompt, submitted byte-for-byte as one clip without the compiler. "
      + "Pass ordered independent reference images through reference_assets (up to 4, image1..image4, each passed separately as its own --ref; never composite or reorder them). "
      + "Explicit SimplePromptBatcher production: workflow_parameters batch_prepend (shared prepend), batch_briefs (ordered scene briefs, exactly one per line — the line count selects the mode and must agree with the segment count derived from duration/segment_duration) and the optional batch_append. The SuperDirector is bypassed completely: the original SimplePromptBatcher semantics combine the identical shared prepend/append with each ordered brief and the original Prompt Generator compiles each combined brief independently with its authoritative, completely unchanged system prompt (guide node 47, Ref2VA; your ordered reference images are passed to the generators). compile_only=true records the generated native prompts in the compilation receipt and text outputs without launching any video render; it is also valid with superprompt=true production. "
      + "backend=riverflash is the default native V8 profile; backend=comfyui is an explicit alternative. steps=2/4 selects the matching DWD adapter; upscale=off/x2/x4 optionally chains native RelayVSR.";
  }
  if (app.riverflash?.profile === "relayvsr-upscale" || id === "relayvsr-upscale") {
    return "This workflow has no prompt input: it upscales the supplied video only and does not rewrite prompts. Pass the video through reference_assets (slot video); choose matching unet_name and vae_name x2 or x4, detail 0..1 and seed via workflow_parameters. backend=riverflash is the default native backend; backend=comfyui is an explicit alternative.";
  }
  if (/^h3-|dwd|ultraframe/i.test(id) && !/image/i.test(id)) {
    return "Write the complete H3 prompt yourself. Ref2VA uses six sections in order: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music. "
      + "Define each ordered reference as its own <Subject N> citing the matching <Picture N>; an environment is a Subject, not a speaking character. "
      + "Keep dialogue, actions, timing and camera direction explicit." + enhancerNote;
  }
  if (/image/i.test(id)) {
    const controlNote = hasPromptEnhancer
      ? " The workflow submits the prompt as provided; enable prompt_enhancer only if you explicitly want its native enhancement."
      : hasInput("expand")
        ? " The workflow submits the prompt as provided; expand defaults to false unless explicitly supplied in workflow_parameters."
        : " The workflow submits the prompt as provided and has no prompt_expander input.";
    return "Write the complete image prompt yourself. Submit the exact ordered image inputs for image-to-image or editing." + controlNote;
  }
  if (/music|audio|ace|stable-audio/i.test(`${id} ${app.section} ${app.name}`)) {
    const textFields = inputs.filter((input) => input.type === "text" || input.type === "textarea").map((input) => input.id);
    const mapping = hasInput("prompt") || hasInput("global_prompt")
      ? "The workflow submits the prompt as provided."
      : `This workflow has no generic prompt input; supply its text fields through workflow_parameters: ${textFields.length ? textFields.join(", ") : "(see inputs)"}.`;
    return `Write the complete music or audio description yourself: genre, instrumentation, tempo, mood, structure and duration. ${mapping} It does not rewrite the text or invoke a hidden creative model.`;
  }
  if (!hasInput("prompt") && !hasInput("global_prompt") && !hasInput("window_prompt")) {
    const textFields = inputs.filter((input) => input.type === "text" || input.type === "textarea").map((input) => input.id);
    return `This workflow has no generic prompt input; supply its text fields through workflow_parameters: ${textFields.length ? textFields.join(", ") : "(see inputs)"}. Write the complete prompt yourself; the workflow submits values as provided and does not invoke a hidden creative model.`;
  }
  return "Write the complete prompt yourself. The workflow submits it as provided and does not silently invoke a second creative model." + (hasPromptEnhancer ? " Enable prompt_enhancer only if you explicitly want its native enhancement." : "");
}

function compactWorkflow(app: Any) {
  const inputs = Array.isArray(app.inputs) ? app.inputs : [];
  const modalities = [...new Set([
    ...inputs.map((input: Any) => input.type === "image" ? "image" : input.type === "video" ? "video" : input.type === "audio" ? "audio" : ""),
    ...(Array.isArray(app.outputs) ? app.outputs.map((output: Any) => output.type === "image" ? "image" : output.type === "video" ? "video" : output.type === "audio" ? "audio" : "") : []),
  ].filter(Boolean))];
  const compilerReady = app.prompt_contract?.required ? app.prompt_contract.compiler_ready !== false : true;
  const ready = !compilerReady ? false
    : app.riverflash ? app.riverflash.availability?.ready === true
    : app.prompt_contract?.required ? app.runnable !== false && app.status !== "draft"
    : app.ready !== undefined ? app.ready === true : app.runnable !== false && app.status !== "draft";
  return {
    workflow_id: app.id,
    name: app.name,
    section: app.section,
    summary: app.summary || app.description || null,
    status: app.status ?? null,
    runnable: app.runnable !== false,
    ready,
    modalities: modalities.length ? modalities : ["text"],
    modes: app.modes ?? null,
    mode_label: app.mode_label ?? null,
    models: Array.isArray(app.models) ? app.models.map((model: Any) => ({ name: model.name, repo: model.repo ?? null, gb: model.gb,
      ...(model.license ? { license: model.license } : {}),
      ...(model.phase ? { phase: model.phase } : {}),
      ...(model.optional !== undefined ? { optional: Boolean(model.optional) } : {}),
      ...(model.local !== undefined ? { local: model.local } : {}),
      ...(model.available !== undefined ? { available: model.available } : {}),
      ...(model.required !== undefined ? { required: model.required } : {}),
      ...(model.file ? { file: model.file } : {}) })) : [],
    vram: app.vram ? { whole_gb: app.vram.whole_gb, largest_phase_gb: app.vram.largest_phase_gb, verdict: app.vram.verdict } : null,
    presets: app.presets ?? [],
    outputs: Array.isArray(app.outputs) ? app.outputs.map((output: Any) => ({ type: output.type,
      ...(output.label ? { label: output.label } : {}), ...(output.node ? { node: output.node } : {}) })) : [],
    prompt_input: inputs.some((input: Any) => input.id === "prompt") ? "prompt" : inputs.some((input: Any) => input.id === "global_prompt") ? "global_prompt" : inputs.some((input: Any) => input.id === "window_prompt") ? "window_prompt" : null,
    prompt_input_role: app.prompt_contract?.required ? "creative_brief" : app.prompt_contract?.kind === "direct_input" ? "direct_prompt" : app.prompt_contract?.kind === "parameter_validation" ? "none" : null,
    manual_prompt_input_role: app.prompt_contract?.manual_input_role ?? (app.prompt_contract?.required ? "direct_prompt" : null),
    prompt_contract: app.prompt_contract ?? null,
    ...(app.prompt_contract?.required ? { compiler_readiness: app.prompt_contract.compiler_ready !== false ? "ready" : "unavailable",
      compiler_id: app.prompt_contract.compiler_id, compiler_version: app.prompt_contract.compiler_version ?? null,
      compiler_model: app.prompt_contract.compiler_model ?? null } : {}),
    prompting: promptingGuide(app),
    inputs: inputs.map(compactInput),
    ...(app.notes && String(app.notes).length <= 1200 ? { notes: app.notes } : {}),
    ...(app.riverflash ? { backend: {
      adapter: "riverflash",
      default: "riverflash",
      profile: app.riverflash.profile,
      explicit_alternative: app.riverflash.comfyui_app ?? null,
      pinned_revision: app.riverflash.pinned_revision ?? null,
      capabilities: app.riverflash.capabilities ?? null,
      availability: app.riverflash.availability ?? null,
    } } : {}),
  };
}

async function allApps(base = BASE): Promise<Any[]> {
  const body = await api("/api/apps", undefined, base);
  const rows = Array.isArray(body?.apps) ? body.apps : [];
  return rows.filter((row: Any) => !INTERNAL_WORKFLOW_IDS.has(String(row.id)));
}

async function findWorkflow(workflowId: string, base = BASE): Promise<Any> {
  const id = clean(workflowId);
  const catalog = await allApps(base);
  const app = catalog.find((row) => row.id === id)
    ?? catalog.find((row) => String(row.name ?? "").toLowerCase() === id.toLowerCase());
  if (!app) throw new InputError(`Unknown workflow or ambiguous name: ${workflowId}. Call workflows to discover IDs.`);
  return app;
}

type MediaRef = string | { asset_id: string; production_id?: string; slot?: string };

async function resolveReference(reference: MediaRef, base = BASE): Promise<{
  assetId?: string; productionId?: string; slot?: string; label: string; kind: "image" | "video" | "audio";
  path: string; bytes: Uint8Array; sha256: string;
}> {
  const assetId = typeof reference === "string" ? reference : reference.asset_id;
  const requestedProduction = typeof reference === "object" ? reference.production_id : undefined;
  const slot = typeof reference === "object" ? reference.slot : undefined;
  if (!assetId) throw new InputError("Every reference_assets entry needs an asset_id.");
  if (assetId.startsWith("/")) {
    const path = resolve(assetId);
    if (!existsSync(path)) throw new InputError(`MISSING_MEDIA: ${assetId}`);
    const kind = mediaKind(path);
    if (kind !== "image" && kind !== "video" && kind !== "audio") throw new InputError(`UNSUPPORTED_MEDIA: ${assetId}`);
    const bytes = new Uint8Array(readFileSync(path));
    return { slot, label: basename(path), kind, path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  const productions = (await api("/api/productions", undefined, base)).productions ?? [];
  for (const production of productions) {
    if (requestedProduction && production.id !== requestedProduction) continue;
    const snapshot = await api(`/api/productions/${encodeURIComponent(production.id)}`, undefined, base);
    const asset = snapshot.assets?.[assetId];
    if (!asset) continue;
    if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio")
      throw new InputError(`UNSUPPORTED_MEDIA: ${assetId} is ${asset.kind}, not an image, video or audio reference.`);
    if (!asset.path || !existsSync(asset.path)) throw new InputError(`MISSING_MEDIA: ${assetId}`);
    let path: string;
    try { path = resolveMediaPath(asset.path, productionMediaRoots(OUT)); }
    catch (error) { throw new InputError(`UNSAFE_MEDIA: ${assetId}: ${(error as Error).message}`); }
    const bytes = new Uint8Array(readFileSync(path));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (asset.hash && asset.hash !== sha256) throw new InputError(`MEDIA_HASH_MISMATCH: ${assetId}`);
    return { assetId: asset.id, productionId: production.id, slot, label: asset.label, kind: asset.kind, path, bytes, sha256 };
  }
  throw new InputError(`UNKNOWN_ASSET: ${assetId}${requestedProduction ? ` in production ${requestedProduction}` : ""}`);
}

function appendValue(form: FormData, input: Any, value: unknown) {
  if (value === undefined || value === null) return;
  if (input.type === "toggle") form.append(input.id, value === true || value === "true" ? "true" : "false");
  else if (input.multiple) form.append(input.id, JSON.stringify(Array.isArray(value) ? value : []));
  else form.append(input.id, String(value));
}

function referenceForm(app: Any, references: MediaRef[], resolved: Array<Awaited<ReturnType<typeof resolveReference>>>) {
  const fileInputs = (app.inputs as Any[]).filter((input) => ["image", "video", "audio"].includes(input.type));
  const assigned = new Map<string, (typeof resolved)[number]>();
  const used = new Set<string>();
  for (const [index, reference] of resolved.entries()) {
    const requestedSlot = reference.slot ?? (typeof references[index] === "object" ? references[index].slot : undefined);
    let input = requestedSlot ? fileInputs.find((row) => row.id === requestedSlot) : undefined;
    if (requestedSlot && !input) throw new InputError(`Unknown file slot ${requestedSlot} for ${app.id}.`);
    if (input && input.type !== reference.kind) throw new InputError(`Slot ${input.id} expects ${input.type}, got ${reference.kind}.`);
    if (!input) input = fileInputs.find((row) => row.type === reference.kind && !used.has(row.id));
    if (!input) throw new InputError(`No free ${reference.kind} input remains in ${app.id}; reduce reference_assets or pass explicit slots.`);
    if (used.has(input.id)) throw new InputError(`Slot ${input.id} was assigned more than once.`);
    used.add(input.id);
    assigned.set(input.id, reference);
  }
  return { fileInputs, assigned };
}

function publicMediaUrls(value: unknown, publicBase?: string): unknown {
  if (!publicBase) return value;
  if (typeof value === "string") return value.startsWith("/api/") ? `${publicBase}${value}` : value;
  if (Array.isArray(value)) return value.map((item) => publicMediaUrls(item, publicBase));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = publicMediaUrls(item, publicBase);
    return out;
  }
  return value;
}

export function requestPublicBase(req: { headers: Record<string, string | string[] | undefined> }): string | undefined {
  if (PUBLIC_BASE) return PUBLIC_BASE;
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const host = String(header("x-forwarded-host") || header("host") || "").split(",")[0].trim();
  if (!host) return undefined;
  let proto = String(header("x-forwarded-proto") || "").split(",")[0].trim();
  if (!proto) {
    try { proto = String(JSON.parse(String(header("cf-visitor") || "{}")).scheme || ""); } catch { /* not cloudflared */ }
  }
  if (proto !== "http" && proto !== "https") {
    const hostname = host.replace(/:\d+$/, "");
    proto = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1" ? "http" : "https";
  }
  return `${proto}://${host}`;
}

function publicProductionScope(scope: Any): Any {
  const asset = scope.asset ?? {};
  return {
    production_id: scope.productionId,
    ...(scope.episodeId ? { episode_id: scope.episodeId } : {}),
    ...(scope.sceneId ? { scene_id: scope.sceneId } : {}),
    ...(asset.productionTitle ? { production_title: asset.productionTitle } : {}),
    ...(asset.episodeTitle ? { episode_title: asset.episodeTitle } : {}),
    ...(asset.sceneTitle ? { scene_title: asset.sceneTitle } : {}),
    ...(asset.sceneNumber !== undefined ? { scene_number: asset.sceneNumber } : {}),
  };
}

function isPublicMediaPath(pathname: string): boolean {
  return /^\/api\/productions\/[a-z0-9][a-z0-9-]{0,127}\/(media|frame|contact-sheet)$/.test(pathname)
    || /^\/api\/history\/[0-9]{8}-[0-9]{9}-[a-f0-9]{4}\/(files\/[^/]+|frame|contact-sheet)$/.test(pathname)
    || /^\/api\/media\/[0-9a-f-]{36}\/files\/[^/]+$/.test(pathname)
    || /^\/api\/library\/media\/[^/]+$/.test(pathname);
}

export function build(base = BASE, _surface: "studio" | "full" = "studio", publicBase = PUBLIC_BASE): McpServer {
  void _surface;
  const server = new McpServer({ name: "riverfield", version: "2.0.0" });
  const call = (path: string, init?: RequestInit) => api(path, init, base);
  const imageEvidence = async (path: string) => {
    const response = await fetch(base + path);
    if (!response.ok) throw new StudioHttpError(response.status, await response.text().catch(() => null), `${response.status} media evidence is unavailable`);
    const mimeType = response.headers.get("content-type") || "image/jpeg";
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 6 * 1024 * 1024) throw new InputError("The visual evidence exceeds 6 MB; request a smaller frame or a contact sheet.");
    return { content: [{ type: "image" as const, data: bytes.toString("base64"), mimeType }] };
  };

  server.registerTool("workflows", {
    title: "Discover Riverfield workflows",
    description: "Return the installed Riverfield execution workflows with their IDs, modalities, actual input parameters, ranges/presets and prompt contracts. H3 video workflows advertise prompt_input_role=creative_brief for MCP/execution-only calls, the mandatory V8 SuperPrompt compiler id/version/model and live compiler_ready status; MCP callers submit a creative brief, while the app prompt field for manual GUI / /api/apps/:id/run is the direct generated H3 prompt submitted byte-for-byte without the compiler. No ComfyUI graph is returned.",
    inputSchema: {
      workflow_id: z.string().max(160).optional().describe("One workflow ID or exact name."),
      query: z.string().max(200).optional().describe("Text search over workflow ID, name, summary and section."),
      section: z.string().max(80).optional().describe("Filter by Riverfield section, e.g. video, image, audio."),
      modality: z.enum(["image", "video", "audio", "text"]).optional().describe("Only workflows that use or produce this modality."),
    },
    annotations: { readOnlyHint: true },
  }, async ({ workflow_id, query, section, modality }) => {
    try {
      let rows = await allApps(base);
      if (workflow_id) {
        const app = await findWorkflow(workflow_id, base);
        rows = [app];
      }
      const textQuery = clean(query).toLowerCase();
      const result = rows
        .filter((app) => !section || String(app.section ?? "").toLowerCase() === section.toLowerCase())
        .filter((app) => !textQuery || `${app.id} ${app.name} ${app.summary ?? ""} ${app.section ?? ""}`.toLowerCase().includes(textQuery))
        .map(compactWorkflow)
        .filter((app) => !modality || app.modalities.includes(modality));
      return text({ count: result.length, workflows: result }, true);
    } catch (error) { return fail(error); }
  });

  server.registerTool("media_search", {
    title: "Search the Riverfield media catalog",
    description: "Search existing character sheets, environment plates, reference images, generated images/videos/audio and completed films. Returns compact metadata, stable asset IDs, production IDs and media URLs. It never auto-selects, approves or generates an asset and performs no identity or franchise resolution.",
    inputSchema: {
      query: z.string().max(300).optional().describe("Free-text search over label, category, tags, identity keys and production title."),
      character: z.string().max(160).optional().describe("Match a character label or canonical identity key."),
      franchise: z.string().max(160).optional().describe("Match a production or franchise title or an asset tag."),
      location: z.string().max(160).optional().describe("Match an environment plate label or canonical setting key."),
      type: z.enum(["image", "video", "audio", "file", "film"]).optional().describe("Media type. film returns completed delivered films."),
      production: z.string().max(160).optional().describe("Production ID or exact production title."),
      category: z.string().max(120).optional().describe("Asset category substring, e.g. characters, environments, renders, references, deliveries."),
      tag: z.string().max(120).optional(),
      asset_id: z.string().max(200).optional().describe("Return one exact asset."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 24."),
      offset: z.number().int().min(0).optional().describe("Default 0."),
    },
    annotations: { readOnlyHint: true },
  }, async (args) => {
    try {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
      return text(publicMediaUrls(await call(`/api/media/search?${params}`), publicBase), true);
    } catch (error) { return fail(error); }
  });

  server.registerTool("media_inspect", {
    title: "Inspect actual media",
    description: "Return actual image content for a reference image, generated image or sampled video frame/contact sheet, or return technical media metadata. Use production_id + asset_id from media_search, or history_id for a generated job. This tool does not invoke a vision model, write a description, score the media or decide whether it is acceptable; the external agent performs its own visual analysis. Native video/audio is exposed through media_search URLs and metadata when the client cannot consume it inline.",
    inputSchema: {
      production_id: z.string().max(160).optional().describe("Production that owns the asset or candidate."),
      history_id: z.string().max(160).optional().describe("Generation History job ID."),
      asset_id: z.string().max(200).optional().describe("Production asset ID from media_search."),
      candidate_id: z.string().max(200).optional(),
      index: z.number().int().min(0).max(16).optional().describe("Candidate output index; default 0."),
      kind: z.enum(["image", "frame", "contact_sheet", "metadata"]).default("metadata"),
      timestamp: z.number().min(0).max(36000).optional().describe("Frame timestamp in seconds."),
      frames: z.number().int().min(2).max(12).optional().describe("Contact-sheet sample count; default 6."),
    },
    annotations: { readOnlyHint: true },
  }, async ({ production_id, history_id, asset_id, candidate_id, index, kind, timestamp, frames }) => {
    try {
      if (history_id) {
        const route = `/api/history/${encodeURIComponent(history_id)}`;
        if (kind === "metadata") return text(publicMediaUrls({ historyId: history_id, ...await call(`${route}/media-metadata`) }, publicBase), true);
        if (kind === "image") {
          const entry = await call(route);
          const output = (entry.outputs ?? []).find((item: Any) => item.type === "image");
          if (!output) throw new InputError("This job has no generated image output.");
          const evidence = await imageEvidence(output.url || `${route}/files/${encodeURIComponent(output.file)}`);
          return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ historyId: history_id,
            assetId: output.assetId ?? null, file: output.file, kind: "image" }) }] };
        }
        const query = kind === "frame" ? `?t=${encodeURIComponent(String(timestamp ?? 0))}` : `?frames=${encodeURIComponent(String(frames ?? 6))}`;
        const evidence = await imageEvidence(`${route}/${kind === "frame" ? "frame" : "contact-sheet"}${query}`);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ historyId: history_id, kind,
          ...(kind === "frame" ? { timestampSeconds: timestamp ?? 0 } : { samples: frames ?? 6 }) }) }] };
      }
      if (!production_id) throw new InputError("Pass production_id with asset_id/candidate_id, or history_id.");
      const selector = `candidateId=${encodeURIComponent(candidate_id ?? "")}&index=${encodeURIComponent(String(index ?? 0))}`;
      const assetQuery = asset_id ? `&assetId=${encodeURIComponent(asset_id)}` : "";
      if (kind === "metadata") {
        if (!asset_id && !candidate_id) throw new InputError("Pass asset_id or candidate_id for metadata.");
        return text(publicMediaUrls({ productionId: production_id, ...await call(`/api/productions/${encodeURIComponent(production_id)}/media-metadata?${selector}${assetQuery}`) }, publicBase), true);
      }
      if (kind === "image") {
        if (!asset_id) throw new InputError("kind=image needs asset_id.");
        const evidence = await imageEvidence(`/api/productions/${encodeURIComponent(production_id)}/media?assetId=${encodeURIComponent(asset_id)}&w=1024`);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ productionId: production_id, assetId: asset_id, kind }) }] };
      }
      if (kind === "frame") {
        if (!asset_id && !candidate_id) throw new InputError("kind=frame needs asset_id or candidate_id.");
        const evidence = await imageEvidence(`/api/productions/${encodeURIComponent(production_id)}/frame?${selector}${assetQuery}&t=${encodeURIComponent(String(timestamp ?? 0))}`);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ productionId: production_id, assetId: asset_id ?? null,
          candidateId: candidate_id ?? null, timestampSeconds: timestamp ?? 0 }) }] };
      }
      if (!asset_id && !candidate_id) throw new InputError("kind=contact_sheet needs asset_id or candidate_id.");
      const evidence = await imageEvidence(`/api/productions/${encodeURIComponent(production_id)}/contact-sheet?${selector}${assetQuery}&frames=${encodeURIComponent(String(frames ?? 6))}`);
      return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ productionId: production_id, assetId: asset_id ?? null,
        candidateId: candidate_id ?? null, samples: frames ?? 6 }) }] };
    } catch (error) { return fail(error); }
  });

  server.registerTool("run_workflow", {
    title: "Run an existing Riverfield workflow",
    description: "Submit a workflow request. For H3 video workflows (MCP/execution-only), prompt or creative_brief.brief is a plain creative brief: Riverfield's mandatory V8 SuperPrompt flow uses the raw Qwen3.8-27B TextGenerateV2 generator with V8 model settings, V8 guide node 47 (Ref2VA with reference images) or node 226 (FL2VA/I2VA/T2VA, no generator images), exact RiverfieldEpisodeInstructions user prompt and production envelope, SimplePromptBatcher semantics adapted to independent native segment executions, and passes the generated prompts through unchanged with no semantic validation/normalization/repair. The native RiverFlash H3 apps (h3-fl2va-riverflash, h3-ref2va-riverflash) expose the SuperPrompt toggle: workflow_parameters superprompt=true turns ONE brief into a complete multi-segment production through the SuperDirector pipeline — pass duration as the TOTAL production duration and segment_duration as the requested segment length; Riverfield derives segment_count itself (a supplied segment_count must agree), ONE SuperDirector generation produces a shared creative context plus one ordinary creative brief per segment, the SimplePromptBatcher combines the identical shared context with each brief, and the original Prompt Generator processes each combined brief independently with its authoritative, completely unchanged system prompt, emitting the native H3 prompt that RiverFlash executes verbatim. superprompt=false with a prompt submits that direct native H3 prompt byte-for-byte as one clip; omitting the field for a creative brief keeps the legacy single-clip behavior. Receipts record brief, raw outputs, compiled segment prompts, guide/envelope hashes, settings and timings. Explicit SimplePromptBatcher production (native RiverFlash H3 apps only): workflow_parameters batch_prepend + batch_briefs (ordered scene briefs, exactly one per line) + optional batch_append bypass the SuperDirector completely — the original batcher semantics combine the identical shared prepend/append with each ordered brief and the original Prompt Generator compiles each combined brief independently; the brief count must agree with the segment count derived from duration/segment_duration, and compile_only=true records the generated native prompts in the compilation receipt and text outputs without launching any video render. prompt_enhancer/prompt_mode bypasses and internal execution flags are rejected. For other workflows the declared prompt/parameters are passed directly. Reference order is preserved exactly. Returns the parent job immediately; poll job for compilation status, segment progress, segment outputs and the final assembled video.",
    inputSchema: {
      workflow_id: z.string().min(1).max(160).describe("Workflow ID from workflows."),
      prompt: z.string().max(200000).optional().describe("Creative brief for H3 workflows with SuperPrompt on (plain story/character/reference/action/camera/dialogue intent for the WHOLE production, no H3 syntax), the direct native H3 prompt when superprompt=false, or the declared prompt for non-compiled workflows."),
      creative_brief: z.strictObject({
        brief: z.string().max(20000).optional().describe("Plain creative brief for the exact V8 H3 SuperPrompt flow (non-empty; no H3 preprocessing is applied)."),
      }).optional().describe("Creative brief object for H3 video workflows. Mandatory V8 SuperPrompt compilation applies; unknown fields and bypasses are rejected."),
      duration_policy: z.enum(["max", "strict"]).optional().describe("Requested-vs-actual duration policy. max (default for max_duration fields) records short/over results as explicit warnings; strict fails the job on a duration mismatch. Riverfield never loops, stretches or replaces media."),
      reference_assets: z.array(z.union([
        z.string().max(500),
        z.object({ asset_id: z.string().max(200), production_id: z.string().max(160).optional(),
          slot: z.string().max(120).optional().describe("Explicit workflow file input ID, e.g. image1 or image.") }),
      ])).max(32).optional().describe("Ordered references. A production asset ID or an absolute local media path; object form can pin the input slot."),
      workflow_parameters: z.record(z.string(), z.any()).optional().describe("Exact workflow input values from workflows. Unknown or file inputs are rejected."),
      production: z.object({
        production_id: z.string().max(128).regex(/^[a-z0-9][a-z0-9-]*$/, "production_id must be a lowercase slug (a-z, 0-9, hyphen)"),
        episode_id: z.string().max(128).regex(/^[a-z0-9][a-z0-9-]*$/, "episode_id must be a lowercase slug (a-z, 0-9, hyphen)").optional(),
        scene_id: z.string().max(128).regex(/^[a-z0-9][a-z0-9-]*$/, "scene_id must be a lowercase slug (a-z, 0-9, hyphen)").optional(),
        production_title: z.string().trim().min(1).max(200).optional().describe("Optional production title used only when creating a new production; conflicting existing titles are rejected."),
        episode_title: z.string().trim().min(1).max(200).optional().describe("Optional episode title used only when creating a new episode; conflicting existing titles are rejected."),
        scene_title: z.string().trim().min(1).max(200).optional().describe("Optional scene title used only when creating a new scene; conflicting existing titles are rejected."),
        scene_number: z.number().int().min(1).max(100000).optional().describe("Optional explicit positive scene number; conflicting existing numbers are rejected."),
        label: z.string().max(160).optional(),
        category: z.enum(["characters", "environments", "props", "scene-frames", "renders", "episodes", "references"]).optional(),
        frame_role: z.enum(["first", "last"]).optional().describe("Required for category=scene-frames."),
      }).optional().describe("Archive the generated output as a production asset. New production, episode and explicit scene IDs are initialized automatically and idempotently; existing metadata is never overwritten. Required when the external agent wants to reuse the result by asset ID or assemble it later."),
      request_id: z.string().min(1).max(200).optional().describe("Durable idempotency key. A retry returns the original job."),
      preset: z.string().max(160).optional(),
    },
  }, async ({ workflow_id, prompt, creative_brief, duration_policy, reference_assets = [], workflow_parameters = {}, production, request_id, preset }) => {
    try {
      const app = await findWorkflow(workflow_id, base);
      const compilerContract = app.prompt_contract;
      const values: Any = { ...(workflow_parameters ?? {}) };
      const promptInput = app.inputs.find((input: Any) => ["prompt", "global_prompt", "window_prompt"].includes(input.id));
      // The native RiverFlash H3 apps expose a functional SuperPrompt toggle. An explicit false
      // selects the direct native single-clip prompt; an explicit true requests the full
      // SuperDirector multi-segment production (ONE brief -> ONE SuperDirector planning
      // generation -> SimplePromptBatcher combination -> N independent original Prompt Generator
      // generations -> N ordered native segment renders -> one lossless assembly). Omitted keeps
      // the legacy mandatory behavior.
      const superpromptToggle = (app.inputs as Any[]).some((input: Any) => input.id === "superprompt");
      const superpromptSupplied = superpromptToggle && values.superprompt !== undefined;
      const superpromptOff = superpromptSupplied && (values.superprompt === false || values.superprompt === "false");
      const superpromptProduction = superpromptSupplied && !superpromptOff;
      const compilerRequired = compilerContract?.required === true && compilerContract.compiler_id === "superprompt-h3" && !superpromptOff;
      // Explicit SimplePromptBatcher production (native RiverFlash H3 apps only): the caller supplies
      // batch_prepend, the ordered scene briefs (one per line) and the optional batch_append through
      // workflow_parameters. The SuperDirector is bypassed completely; the original batcher semantics
      // combine each brief and the original Prompt Generator compiles it independently.
      const batcherAvailable = (app.inputs as Any[]).some((input: Any) => input.id === "batch_briefs");
      const batcherSupplied = batcherAvailable && typeof values.batch_briefs === "string" && String(values.batch_briefs).trim() !== "";
      if (batcherSupplied) {
        if (prompt !== undefined || creative_brief !== undefined)
          throw new InputError("EXPLICIT_BATCHER_CONFLICT: prompt/creative_brief are not used with explicit SimplePromptBatcher inputs; pass batch_prepend/batch_briefs and the optional batch_append in workflow_parameters.",
            [{ code: "EXPLICIT_BATCHER_CONFLICT", field: "prompt", message: "explicit batcher production carries its own ordered briefs" }]);
        if (superpromptProduction)
          throw new InputError("EXPLICIT_BATCHER_CONFLICT: explicit SimplePromptBatcher inputs cannot be combined with superprompt=true; choose one production mode.",
            [{ code: "EXPLICIT_BATCHER_CONFLICT", field: "superprompt", message: "choose one production mode" }]);
      }
      if (compilerRequired && compilerContract?.compiler_ready === false)
        throw new InputError(`PROMPT_COMPILER_UNAVAILABLE: ${compilerContract.compiler_error ?? "the mandatory SuperPrompt compiler is unavailable"}`,
          [{ code: "PROMPT_COMPILER_UNAVAILABLE", field: "workflow_id", message: "mandatory H3 compiler is unavailable" }]);
      if (!compilerRequired && creative_brief !== undefined)
        throw new InputError("creative_brief is only valid for H3 video workflows with the mandatory SuperPrompt compiler; use prompt for this workflow.");
      if (superpromptOff && !batcherSupplied && prompt === undefined && (promptInput === undefined || values[promptInput.id] === undefined))
        throw new InputError("prompt is required when superprompt is disabled: it is the direct native H3 prompt submitted byte-for-byte as one clip.");
      if (superpromptProduction && !promptInput)
        throw new InputError(`Workflow ${app.id} has no prompt input for the SuperPrompt creative brief.`);
      if (compilerRequired) {
        if (preset) throw new InputError("MANDATORY_COMPILER_BYPASS: presets are not accepted for H3 video workflows through MCP.",
          [{ code: "MANDATORY_COMPILER_BYPASS", field: "preset", message: "presets are forbidden on MCP H3 execution" }]);
        const forbidden = new Set(["prompt_enhancer", "prompt_mode", "writer_backend", "system_prompt", "system", "enhancer_model",
          "compiled_prompt", "native_prompt", "h3_prompt", "prompt_b64", "prompt_base64", "prompt_json", "brief_b64", "encoded_prompt",
          "payload", "enhance", "enable_prompt_enhancer", "expand_prompt", "template", "templates", "segment_prompts",
          "segment_windows", "advanced_timeline_json", "prompt_contract", "compiler"]);
        for (const key of Object.keys(values)) {
          if (key.startsWith("__") || forbidden.has(key) || /^(?:compiled|native|h3|raw|system)_?prompt$/i.test(key) || (promptInput && key === promptInput.id))
            throw new InputError(`MANDATORY_COMPILER_BYPASS: ${key} is not accepted for H3 video workflows through MCP. Submit a plain creative brief in prompt or creative_brief; Riverfield compiles it mandatorily.`,
              [{ code: "MANDATORY_COMPILER_BYPASS", field: key, message: `${key} bypasses the mandatory H3 SuperPrompt compiler` }]);
        }
      }
      let effectivePrompt: string | undefined = prompt;
      // A direct prompt supplied through workflow_parameters still travels with the exact-byte
      // transport when SuperPrompt is explicitly disabled.
      if (superpromptOff && prompt === undefined && promptInput && typeof values[promptInput.id] === "string")
        effectivePrompt = String(values[promptInput.id]);
      const structuredBrief: Any | undefined = compilerRequired && creative_brief
        ? { ...creative_brief, ...(creative_brief.brief === undefined && prompt !== undefined ? { brief: prompt } : {}) }
        : undefined;
      if (compilerRequired && !batcherSupplied) {
        if (creative_brief?.brief && prompt !== undefined && creative_brief.brief.trim() !== prompt.trim())
          throw new InputError("Pass the creative brief in prompt or creative_brief.brief, not two different briefs.");
        effectivePrompt = creative_brief?.brief ?? prompt;
        if (effectivePrompt === undefined || !String(effectivePrompt).trim())
          throw new InputError("CREATIVE_BRIEF_REQUIRED: provide a plain creative brief in prompt or creative_brief.brief.",
            [{ code: "CREATIVE_BRIEF_REQUIRED", field: "prompt", message: "creative brief is required for H3 video workflows" }]);
        effectivePrompt = validateCreativeBrief(String(effectivePrompt));
      }
      if (effectivePrompt !== undefined) {
        if (!promptInput) throw new InputError(`Workflow ${app.id} has no prompt input.`);
        delete values[promptInput.id];
      }
      if (!compilerRequired) {
        // No hidden creative rewrite for other families: the caller's declared prompt is submitted
        // as-is unless the caller explicitly opts into the workflow's optional native enhancer.
        if (app.inputs.some((input: Any) => input.id === "prompt_enhancer") && values.prompt_enhancer === undefined)
          values.prompt_enhancer = false;
        if (app.inputs.some((input: Any) => input.id === "expand") && values.expand === undefined)
          values.expand = false;
      }
      const fileInputs = app.inputs.filter((input: Any) => ["image", "video", "audio"].includes(input.type));
      const inlineFileKeys = Object.keys(values).filter((key) => fileInputs.some((input: Any) => input.id === key));
      if (inlineFileKeys.length) throw new InputError(`File input(s) must be supplied through reference_assets, not workflow_parameters: ${inlineFileKeys.join(", ")}.`);
      for (const input of fileInputs) delete values[input.id];
      const resolved = [];
      for (const reference of reference_assets) resolved.push(await resolveReference(reference, base));
      const { assigned } = referenceForm(app, reference_assets, resolved);
      const assignedSlot = new Map([...assigned.entries()].map(([slot, reference]) => [reference, slot]));
      const known = new Set(app.inputs.map((input: Any) => input.id));
      const unknown = Object.keys(values).filter((key) => !known.has(key));
      if (unknown.length) throw new InputError(`Unknown workflow input(s): ${unknown.join(", ")}. Read workflows for the exact schema.`);
      if (production && app.inputs.some((input: Any) => input.id === "production_id")) values.production_id = production.production_id;
      const fd = new FormData();
      for (const input of app.inputs as Any[]) {
        const reference = assigned.get(input.id);
        if (reference) {
          fd.append(input.id, new Blob([Buffer.from(reference.bytes)], { type: reference.kind === "image" ? "image/png" : reference.kind === "video" ? "video/mp4" : "audio/wav" }),
            basename(reference.path));
          continue;
        }
        appendValue(fd, input, values[input.id]);
      }
      fd.append("__riverfield_execution_only", "1");
      if (effectivePrompt !== undefined) fd.append("__riverfield_prompt_b64", Buffer.from(effectivePrompt, "utf8").toString("base64"));
      if (structuredBrief) fd.append("__riverfield_creative_brief", JSON.stringify(structuredBrief));
      if (duration_policy) fd.append("__riverfield_audio_duration_policy", duration_policy);
      if (compilerRequired || batcherSupplied) fd.append("__riverfield_reference_manifest", JSON.stringify(resolved.map((reference) => ({
        slot: assignedSlot.get(reference) ?? reference.slot ?? null,
        asset_id: reference.assetId ?? null, production_id: reference.productionId ?? null,
        label: reference.label, kind: reference.kind, sha256: reference.sha256,
      }))));
      if (preset && !compilerRequired) fd.append("preset", preset);
      if (request_id) fd.append("request_id", request_id);
      if (production) {
        if (!production.label) throw new InputError("production.label is required when archiving the workflow output.");
        fd.append("production_asset", JSON.stringify({
          productionId: production.production_id,
          ...(production.episode_id ? { episodeId: production.episode_id } : {}),
          ...(production.scene_id ? { sceneId: production.scene_id } : {}),
          ...(production.production_title ? { productionTitle: production.production_title } : {}),
          ...(production.episode_title ? { episodeTitle: production.episode_title } : {}),
          ...(production.scene_title ? { sceneTitle: production.scene_title } : {}),
          ...(production.scene_number !== undefined ? { sceneNumber: production.scene_number } : {}),
          label: production.label,
          category: production.category ?? (app.section === "video" ? "renders" : "references"),
          ...(production.frame_role ? { frameRole: production.frame_role } : {}),
        }));
      }
      const entry = await call(`/api/apps/${encodeURIComponent(app.id)}/run`, { method: "POST", body: fd });
      return text(publicMediaUrls({
        job_id: entry.id, workflow_id: app.id, ...(entry.app && entry.app !== app.id ? { executed_workflow_id: entry.app } : {}), status: entry.status ?? "starting",
        queue: entry.queue ?? null, queue_position: entry.queue ?? null,
        request_id: request_id ?? null,
        ...(entry.production ? { production: publicProductionScope(entry.production) } : {}),
        ...((compilerRequired || batcherSupplied) ? { compilation_required: true, compiler: { id: compilerContract?.compiler_id ?? "superprompt-h3", version: compilerContract?.compiler_version ?? null, model: compilerContract?.compiler_model ?? null } } : {}),
        ...(entry.compilation ? { compilation: entry.compilation } : {}),
        outputs: (entry.outputs ?? []).map((output: Any) => ({ type: output.type, file: output.file, name: output.name,
          ...(output.url ? { url: output.url } : {}), ...(output.duration ? { duration: output.duration } : {}),
          ...(output.width ? { width: output.width } : {}), ...(output.height ? { height: output.height } : {}),
          ...(output.fps ? { fps: output.fps } : {}), ...(output.audio !== undefined ? { audio: output.audio } : {}),
          ...(output.hash ? { sha256: output.hash } : {}) })),
        ...(entry.production_assets ? { production_assets: entry.production_assets } : {}),
        references: resolved.map((reference) => ({ slot: assignedSlot.get(reference) ?? reference.slot ?? null,
          asset_id: reference.assetId ?? null, production_id: reference.productionId ?? null,
          label: reference.label, kind: reference.kind, sha256: reference.sha256 })),
      }, publicBase), true);
    } catch (error) { return fail(error); }
  });

  server.registerTool("job", {
    title: "Inspect or cancel an execution job",
    description: "Return the real state, progress, errors, output files and production asset IDs of a run_workflow job. For a SuperPrompt multi-segment production the parent job additionally exposes riverflash_production (the derived segment plan, completed segment count, per-segment requested/actual durations, frames and History references, and the final assembly measurements) alongside the compilation record, the segments and final assembled output in the receipt, and the parent progress while segments render. Set cancel:true to ask the backend to stop it when possible (the running segment is stopped and the production ends). Riverfield never repairs, rewrites or retries a failed prompt automatically.",
    inputSchema: {
      job_id: z.string().min(1).max(200).describe("History job ID returned by run_workflow."),
      cancel: z.boolean().optional().describe("Request cancellation; default false."),
    },
    annotations: { readOnlyHint: false },
  }, async ({ job_id, cancel }) => {
    try {
      if (cancel) {
        const canceled = await call(`/api/history/${encodeURIComponent(job_id)}/cancel`, { method: "POST" });
        return text({ job_id, cancel_requested: true, ...canceled }, true);
      }
      const entry = await call(`/api/history/${encodeURIComponent(job_id)}`);
      const render = (entry.render ?? null) as Any | null;
      return text(publicMediaUrls({
        job_id: entry.id, workflow_id: entry.app, status: entry.status, created: entry.created, started: entry.started, finished: entry.finished,
        queue: entry.queue ?? null, queue_position: entry.queue ?? null,
        ...(entry.progress ? { progress: entry.progress } : {}), ...(entry.error ? { error: entry.error } : {}),
        ...(render && render.riverFlashProduction ? { riverflash_production: render.riverFlashProduction } : {}),
        outputs: (entry.outputs ?? []).map((output: Any) => ({ type: output.type, file: output.file, name: output.name,
          ...(output.url ? { url: output.url } : {}), ...(output.duration ? { duration: output.duration } : {}),
          ...(output.width ? { width: output.width } : {}), ...(output.height ? { height: output.height } : {}),
          ...(output.fps ? { fps: output.fps } : {}), ...(output.audio !== undefined ? { audio: output.audio } : {}),
          ...(output.hash ? { sha256: output.hash } : {}) })),
        ...(entry.production ? { production: publicProductionScope(entry.production) } : {}),
        ...(entry.compilation ? { compilation: entry.compilation } : {}),
        ...(entry.duration_contract ? { duration_contract: entry.duration_contract } : {}),
        ...(entry.production_assets ? { production_assets: entry.production_assets } : {}),
        ...(entry.receipt ? { receipt: entry.receipt } : {}),
      }, publicBase), true);
    } catch (error) { return fail(error); }
  });

  server.registerTool("assemble", {
    title: "Assemble explicitly selected media",
    description: "Losslessly concatenate the ordered video assets selected by the external agent and optionally mix explicitly placed audio tracks against the final timeline. No automatic reordering, transitions, soundtrack selection, beat sync, dialogue changes or padding. Provide ordered asset_ids (production videos) or History segments. When production_id and title are supplied, the final video is archived as a production asset tagged library-deliverable and appears in the production-first Library. Without audio arguments the assembly is the same lossless video-only concatenation as before.",
    inputSchema: {
      asset_ids: z.array(z.string().max(200)).max(512).optional().describe("Ordered production video asset IDs."),
      segments: z.array(z.object({ history_id: z.string().max(200), file: z.string().max(240) })).max(512).optional().describe("Ordered History video outputs; use when the clips were not archived as production assets."),
      production_id: z.string().max(128).regex(/^[a-z0-9][a-z0-9-]*$/, "production_id must be a lowercase slug (a-z, 0-9, hyphen)").optional().describe("Production that will own and display the final deliverable; a new production is initialized automatically."),
      episode_id: z.string().max(128).regex(/^[a-z0-9][a-z0-9-]*$/, "episode_id must be a lowercase slug (a-z, 0-9, hyphen)").optional().describe("Episode within the production; a new episode is initialized automatically when production_id is supplied."),
      production_title: z.string().trim().min(1).max(200).optional().describe("Optional production title used only when initializing a new production; conflicts with existing metadata are rejected."),
      episode_title: z.string().trim().min(1).max(200).optional().describe("Optional episode title used only when initializing a new episode; conflicts with existing metadata are rejected."),
      title: z.string().max(200).optional().describe("Final film title shown in the Library."),
      category: z.enum(["episodes", "renders"]).optional().describe("Default episodes when a title is supplied."),
      original_audio_volume: z.number().min(0).max(2).optional().describe("Volume of the clips' native audio in the final mix. 0 removes it (replace with a soundtrack); 1 preserves dialogue and ambience. Default 1 when any audio argument is present."),
      audio_tracks: z.array(z.object({
        asset_id: z.string().min(1).max(200).describe("Production audio asset ID."),
        production_id: z.string().max(160).optional().describe("Production that owns the audio asset; omit to search all productions."),
        source_start_seconds: z.number().min(0).optional().describe("Start offset inside the source audio. Default 0."),
        timeline_start_seconds: z.number().min(0).optional().describe("Placement on the final video timeline. Default 0."),
        duration_seconds: z.number().positive().optional().describe("Playback duration; default runs to the source end or the video end."),
        volume: z.number().min(0).max(2).optional().describe("Track gain. Default 1."),
        fade_in_seconds: z.number().min(0).optional().describe("Fade-in duration. Default 0."),
        fade_out_seconds: z.number().min(0).optional().describe("Fade-out duration at the end of the audible interval. Default 0."),
        loop: z.boolean().optional().describe("Loop the source to fill its playback interval. Default false."),
      })).max(64).optional().describe("Explicitly placed audio tracks mixed against the final video timeline. Tracks may overlap. Nothing is selected or reordered for you."),
      audio_coverage: z.enum(["any", "full"]).optional().describe("Audio timeline coverage intent. any (default) records gaps explicitly; full rejects any audible gap with AUDIO_COVERAGE_INCOMPLETE. Riverfield never loops, stretches or replaces tracks unless loop:true is explicit."),
      duration_policy: z.enum(["max", "strict"]).optional().describe("Track requested-vs-available duration mismatch policy. max records shortfalls as warnings; strict rejects with AUDIO_DURATION_MISMATCH. Riverfield never silently stretches or loops."),
      request_id: z.string().max(200).optional().describe("Durable idempotency key. The same key with identical inputs returns the original assembly; different inputs are rejected."),
    },
  }, async ({ asset_ids, segments, production_id, episode_id, production_title, episode_title, title, category, original_audio_volume, audio_tracks, audio_coverage, duration_policy, request_id }) => {
    try {
      if (!asset_ids?.length && !segments?.length) throw new InputError("Pass ordered asset_ids or segments.");
      if (asset_ids?.length && segments?.length) throw new InputError("Pass asset_ids or segments, not both.");
      const body = {
        ...(asset_ids?.length ? { assetIds: asset_ids } : { segments: segments!.map((row) => ({ id: row.history_id, file: row.file })) }),
        ...(production_id ? { productionId: production_id } : {}), ...(episode_id ? { episodeId: episode_id } : {}),
        ...(production_title ? { productionTitle: production_title } : {}), ...(episode_title ? { episodeTitle: episode_title } : {}),
        ...(title ? { title } : {}), ...(category ? { category } : {}), ...(request_id ? { requestId: request_id } : {}),
        ...(original_audio_volume !== undefined ? { originalAudioVolume: original_audio_volume } : {}),
        ...(audio_coverage ? { audioCoverage: audio_coverage } : {}),
        ...(duration_policy ? { durationPolicy: duration_policy } : {}),
        ...(audio_tracks?.length ? { audioTracks: audio_tracks.map((track) => ({
          assetId: track.asset_id, ...(track.production_id ? { productionId: track.production_id } : {}),
          ...(track.source_start_seconds !== undefined ? { sourceStartSeconds: track.source_start_seconds } : {}),
          ...(track.timeline_start_seconds !== undefined ? { timelineStartSeconds: track.timeline_start_seconds } : {}),
          ...(track.duration_seconds !== undefined ? { durationSeconds: track.duration_seconds } : {}),
          ...(track.volume !== undefined ? { volume: track.volume } : {}),
          ...(track.fade_in_seconds !== undefined ? { fadeInSeconds: track.fade_in_seconds } : {}),
          ...(track.fade_out_seconds !== undefined ? { fadeOutSeconds: track.fade_out_seconds } : {}),
          ...(track.loop !== undefined ? { loop: track.loop } : {}),
        })) } : {}),
      };
      const output = await call("/api/sequences/assemble", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body) });
      return text(publicMediaUrls({
        job_id: output.id, status: "succeeded",
        ...(output.production ? { production: output.production } : {}),
        outputs: (output.outputs ?? []).map((item: Any) => ({ type: item.type, file: item.file, name: item.name,
          ...(item.url ? { url: item.url } : {}), ...(item.hash ? { sha256: item.hash } : {}), ...(item.metadata ? { metadata: item.metadata } : {}) })),
        ...(output.production_assets ? { production_assets: output.production_assets } : {}),
        ...(output.receipt ? { receipt: output.receipt } : {}),
        ...(output.receipt?.timeline_audit ? { timeline_audit: output.receipt.timeline_audit } : {}),
        ...(output.receipt?.duration_contract ? { duration_contract: output.receipt.duration_contract } : {}),
      }, publicBase), true);
    } catch (error) { return fail(error); }
  });

  return server;
}

/** The old MCP surface is gone. Only the execution tools above are exposed. */
export const MCP_TOOLS = ["workflows", "media_search", "media_inspect", "run_workflow", "job", "assemble"] as const;

async function main() {
  if (process.argv.includes("--stdio")) {
    const server = build();
    await server.connect(new StdioServerTransport());
    console.error(`riverfield mcp: stdio, app at ${BASE}`);
    return;
  }
  const http = createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (url === "/health" || url.startsWith("/health?")) {
      let appOk = false;
      try { await api("/api/gpu"); appOk = true; } catch { /* app down */ }
      res.writeHead(appOk ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: appOk, app: BASE, port: PORT }));
      return;
    }
    // Preserve the local GPU-parking proxy used by the web Workspace. It is not an MCP tool.
    if (url === "/api/gpu/workspace" && (req.method === "GET" || req.method === "POST")) {
      try {
        const localNames = ["127.0.0.1", "localhost", "[::1]"];
        const host = new URL("http://" + req.headers.host).hostname;
        const studio = new URL(BASE);
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || "") ||
            !localNames.includes(host) || !localNames.includes(studio.hostname) || studio.protocol !== "http:" ||
            req.headers.origin || (req.method === "POST" && req.headers["x-riverfield-workspace"] !== "1")) {
          res.writeHead(403, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: "Workspace worker controls require a local application request" }));
        }
        const response = await fetch(new URL(url, studio), { method: req.method, redirect: "error", headers: { "x-riverfield-workspace": "1" } });
        const body = await response.text();
        res.writeHead(response.status, { "content-type": "application/json" });
        return res.end(body);
      } catch {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "Riverfield could not verify the Workspace worker" }));
      }
    }
    const parsedUrl = new URL(url, "http://local");
    if ((req.method === "GET" || req.method === "HEAD") && isPublicMediaPath(parsedUrl.pathname)) {
      try {
        const headers: Record<string, string> = {};
        if (req.headers.range) headers.range = String(req.headers.range);
        const upstream = await fetch(BASE + parsedUrl.pathname + parsedUrl.search, { method: req.method, headers, redirect: "error" });
        for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "last-modified", "etag"]) {
          const value = upstream.headers.get(name);
          if (value) res.setHeader(name, value);
        }
        res.writeHead(upstream.status);
        if (req.method === "HEAD" || !upstream.body) { res.end(); return; }
        Readable.fromWeb(upstream.body as any).pipe(res);
      } catch (error) {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `media proxy failed: ${(error as Error).message}` }));
      }
      return;
    }
    if (!url.startsWith("/mcp")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the MCP endpoint is /mcp" }));
      return;
    }
    const server = build(BASE, "studio", requestPublicBase(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  http.listen(PORT, HOST, () => console.error(`riverfield mcp: http://${HOST}:${PORT}/mcp  (app: ${BASE})`));
}

if (resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) void main();
