#!/usr/bin/env node
import { productionAssetInput, productionImageValues, type ProductionAssetScope } from "../server/production-assets.ts";
import {directorRequestDefaults, plainBatchValues} from "../server/director-request.ts";
// @ts-ignore Shared mode-aware endpoint inputs.
import {endpointInput} from "../web/js/director-mode.js";
// RiverField MCP server: lets an agent drive the studio the way the web UI does.
//
//   node --experimental-strip-types mcp/server.ts            # HTTP, http://127.0.0.1:3010/mcp
//   node --experimental-strip-types mcp/server.ts --stdio    # stdio, for clients that spawn it
//
// It is a thin client of RiverField's own API (server/server.ts), so it needs the web app running:
// every tool is one HTTP call, no ComfyUI knowledge here. start.sh launches this next to the app.
//
// Tools: list_apps, get_app, run_app, job, wait_job, cancel_job, history, gpu, examples.
// Files: pass absolute paths of this machine in `files` (the MCP runs beside the app).
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { promptGuidance } from "./prompt-guidance.ts";
import {H3DirectorForMode,directorBatchInput,planSegmentRequest,planDirectorSegments,directorRequest,directorValues,directorDurations,DIRECTOR_DEFAULTS,DIRECTOR_MANAGED_INPUTS,DIRECTOR_DELIVERY} from "../server/h3-plan.ts";
import {windowBudget} from "../server/pacing.ts";
import {staleOverlay} from "../server/locked-blocks.ts";
import {planSegmentWindows, valuesFromPlan, type DirectorPlan} from "../server/plan-store.ts";
import { reviewPlan } from "../server/review-plan.ts";
import {resolveApp} from "../server/app-reference.ts";
import {InputError,inputErrorBody} from "../server/input-error.ts";
import {normalizeRunInputs} from "../server/run-inputs.ts";
import {assertTrustedReferences} from "../server/asset-audit.ts";
import {mediaKind,productionMediaRoots,resolveMediaPath} from "../server/production-media.ts";

const BASE = (process.env.RIVERFIELD_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const PORT = Number(process.env.RIVERFIELD_MCP_PORT || 3010);
const HOST = process.env.RIVERFIELD_MCP_HOST || "127.0.0.1";
const ROOT = resolve(import.meta.dirname, "..");
const OUT = process.env.RIVERFIELD_OUT || join(ROOT, "out");
const localWriter = z.object({baseUrl:z.string(),model:z.string(),vision:z.boolean().optional(),reasoningNone:z.boolean().optional(),
  backend:z.enum(["halogen","llama.cpp"]).optional(), sampling:z.array(z.string()).max(12).optional(),
  enableThinking:z.boolean().optional(),noStore:z.boolean().optional(),tokenCap:z.number().int().positive().optional(),runtimeVersion:z.string().max(120).optional()});
const batchHandle = z.object({planId:z.string().uuid(),index:z.number().int().min(1).max(64)});
const DONE = new Set(["succeeded", "failed", "canceled", "expired", "lost"]);

type Any = Record<string, any>;
class StudioHttpError extends Error{status:number;body:any;constructor(status:number,body:any,message:string){super(message);this.status=status;this.body=body;}}

async function api(path: string, init?: RequestInit, base=BASE): Promise<any> {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const why = body && typeof body === "object" && (body.error || body.message);
    throw new StudioHttpError(res.status,body,`${res.status} ${why || String(text).slice(0, 300)}`);
  }
  return body;
}

async function apps(base=BASE): Promise<Any[]> {
  const d = await api("/api/apps",undefined,base);
  return (d?.apps ?? []) as Any[];
}

async function manifest(id: string,base=BASE): Promise<Any> {
  const app=resolveApp(await apps(base) as Array<Any&{id:string;name:string}>,id);
  // Request recipes are distinct from historical gallery previews, which predate current validation.
  if(app.requestExample){const recipe=app.requestExample;return {...app,example:{values:directorValues(recipe.values),inputs:Object.entries(recipe.files||{}).map(([id,full])=>({id,full})),note:"Validated native-default request example; not a claim of generated output"}};}
  return app;
}

/** The same multipart the web UI posts: one field per input, files by path. */
async function form(id: string, values: Any, files: Any, preset?: string,base=BASE): Promise<FormData> {
  const app = await manifest(id,base);
  const actualInputs=[...app.inputs];
  for (const slot of Object.keys(files)) if (!actualInputs.some((i:Any)=>i.id===slot)) {
    const input=endpointInput(app,slot,{...Object.fromEntries(app.inputs.map((i:Any)=>[i.id,i.default])),...values});
    if(input)actualInputs.push(input);
  }
  const inputs=new Map<string,Any>(actualInputs.map((input:Any)=>[input.id,input]));
   for(const key of [...Object.keys(values),...Object.keys(files)])if(!inputs.has(key))throw new InputError(`Unknown input ${key} for ${id}; read get_app instead of guessing parameter names`);
  for(const key of Object.keys(files))if(!["image","video","audio"].includes(inputs.get(key)?.type))throw new InputError(`${key} is not a file input`);
  for(const key of Object.keys(values))if(["image","video","audio"].includes(inputs.get(key)?.type))throw new InputError(`Pass ${key} in files, not values`);
  const fd = new FormData();
  for (const inp of actualInputs as Any[]) {
    const path = files[inp.id];
    if (path) {
      const abs = resolve(String(path));
      if (!existsSync(abs)) throw new InputError(`files.${inp.id}: no file at ${abs}`,[{code:"MISSING_FILE",field:`files.${inp.id}`,message:`No file at ${abs}`}]);
      fd.append(inp.id, new Blob([readFileSync(abs)]), basename(abs));
      continue;
    }
    const v = values[inp.id];
    if (v === undefined || v === null) continue;
    if (inp.type === "toggle") fd.append(inp.id, v ? "true" : "false");
    else if (inp.multiple) fd.append(inp.id, JSON.stringify(Array.isArray(v) ? v : []));
    else fd.append(inp.id, String(v));
  }
  if (preset) fd.append("preset", preset);
  return fd;
}

/** A history entry with absolute paths, so an agent can open the files directly. */
function local(entry: Any): Any {
  if (!entry) return entry;
  const dir = join(OUT, "history", String(entry.id));
  return {
    ...entry,
    inputs: (entry.inputs ?? []).map((i: Any) => ({ ...i, path: join(dir, i.file) })),
    outputs: (entry.outputs ?? []).map((o: Any) => ({ ...o, path: join(dir, o.file) })),
  };
}

const text = (v: unknown, compact = false) => ({
  content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, compact ? undefined : 2) }],
});
const fail = (e: unknown) => {
 const data=e instanceof InputError?inputErrorBody(e):e instanceof StudioHttpError?{...((e.body&&typeof e.body==="object")?e.body:{}),error:e.body?.error||e.message,status:e.status,code:e.body?.code||"HTTP_ERROR",retryable:e.status>=500}:undefined;
 return {content:[{type:"text" as const,text:data?JSON.stringify(data):`Error: ${e instanceof Error?e.message:String(e)}`}],...(data?{structuredContent:data}:{}),isError:true};
};

/** The only tools an external agent gets by default. The rest are engineering tools. */
const STUDIO_TOOLS = new Set(["studio_produce", "studio_status", "studio_control", "studio_revise", "studio_delivery", "studio_text",
  "studio_readiness", "studio_reference_repair", "studio_recompile", "studio_recover", "studio_recovery_status",
  "gpu", "comfyui", "run_app", "job", "wait_job", "review_run",
  // A new production bootstraps its own reference set: the harness must inspect and transcribe
  // the locked blocks it is pausing for, not just render.
  "locked_blocks", "production_scope",
  // Multi-window DWD renders and the actual visual evidence behind a QA verdict.
  "dwd_batches", "media_inspect"]);

/** `studio` (default) exposes the five high-level tools; `full` exposes the whole engineering surface. */
export type McpSurface = "studio" | "full";
export function build(base=BASE, surface: McpSurface = process.env.RIVERFIELD_MCP_SURFACE === "full" ? "full" : "studio"): McpServer {
  const call=(path:string,init?:RequestInit)=>api(path,init,base);
  // A small tool list is part of the contract: an external agent must not have to choose between
  // sixty low-level calls when one commission handles the whole production.
  const registerTool = ((name: string, ...rest: any[]) =>
    surface === "full" || STUDIO_TOOLS.has(name) ? (server.registerTool as any)(name, ...rest) : undefined
  ) as typeof server.registerTool;
  async function registeredFiles(app: Any, values: Any, files: Record<string, string>, ids?: Record<string, string>) {
    if (!ids || Object.keys(ids).length === 0) return files;
    const productionId = String(values.production_id || "").trim();
    if (!productionId) throw new InputError("asset_ids requires values.production_id from production_scope");
    const snapshot = await call(`/api/productions/${encodeURIComponent(productionId)}`);
    const resolved = {...files};
    for (const [slot, id] of Object.entries(ids)) {
      if (Object.hasOwn(files, slot)) throw new InputError(`files.${slot}: choose a path or a production asset ID for this slot`);
      const asset = Object.hasOwn(snapshot.assets ?? {}, id) ? snapshot.assets[id] : null;
      const kind = app.inputs.find((field: Any) => field.id === slot)?.type || endpointInput(app,slot,{...Object.fromEntries(app.inputs.map((i:Any)=>[i.id,i.default])),...values})?.type;
      if (!asset || asset.kind !== kind || !["image","video","audio"].includes(kind))
        throw new InputError(`asset_ids.${slot}: select an existing ${kind || "media"} asset ID in production_scope for ${productionId}`);
      try {
        assertTrustedReferences(snapshot, [id]);
        const path = resolveMediaPath(asset.path, productionMediaRoots(resolve(OUT)));
        if (mediaKind(path) !== kind) throw new Error("Registered file type does not match the input");
        Object.defineProperty(resolved, slot, { value:path, enumerable:true, configurable:true, writable:true });
      } catch (error) {
        throw new InputError(`asset_ids.${slot} (${id}): ${(error as Error).message}`);
      }
    }
    return resolved;
  }
  async function getPlan(planId: string): Promise<DirectorPlan> {
    const plan = await call(`/api/plans/${encodeURIComponent(planId)}`);
    if (!plan || typeof plan.id !== "string") throw new InputError(`Unknown plan ${planId}. Call plan_segments first.`);
    return plan as DirectorPlan;
  }
  async function savePlan(plan: Any): Promise<Any> {
    return call("/api/plans", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(plan) });
  }

  async function renderForm(input: { app: string; values?: Any; files?: Record<string, string>; asset_ids?: Record<string, string>;
    preset?: string; director_batch?: z.infer<typeof batchHandle>; production_asset?: ProductionAssetScope; plan_id?: string }, managed = false) {
    const canonical = await manifest(input.app, base);
    let values = input.values ?? {};
    let ids = input.asset_ids;
    let key: string | undefined;
    if (input.plan_id && input.director_batch) throw new InputError("Use either plan_id or director_batch, not both.");
    if (input.plan_id) {
      const plan = await getPlan(input.plan_id);
      if (plan.app !== canonical.id) throw new InputError(`Plan ${plan.id} belongs to ${plan.app}, not ${canonical.id}.`);
      if (!plan.windows?.every((window) => typeof window.prompt === "string" && window.prompt.trim()))
        throw new InputError("This plan has no prompts yet. Call plan_segments with the completed prompts first.");
      try { values = valuesFromPlan(plan, values); }
      catch (error) { throw new InputError((error as Error).message); }
      // The plan owns the window geometry and prompts, not the bytes: a Ref2VA or endpoint plan
      // still receives its files/asset_ids by the same slots its windows reference.
    }
    if (input.production_asset) {
      if (input.director_batch) throw new InputError("A saved Director batch already carries its production scope.");
      if (values.production_id && values.production_id !== input.production_asset.productionId)
        throw new InputError("Production scope must agree with values.production_id.");
      values = { ...values, production_id: input.production_asset.productionId };
    }
    if (values.production_id) values = productionImageValues(canonical.id, values);
    if (input.director_batch) {
      const { planId, index } = input.director_batch;
      const saved = await call(`/api/director-batch-plans/${planId}/${index}`);
      if (saved.app !== canonical.id) throw new InputError("This batch belongs to another Director app.");
      // A saved batch owns the creative payload: timeline, prompts, media and conditioning.
      const technicalSettings = ["render_profile", "build_megapixels", "steps", "build_steps", "production_steps", "production_megapixels",
        "production_upscale", "production_upscale_detail", "seed", "aspect", "megapixels", "upscale",
        "unet_name", "checkpoint_family", "clip_name", "vae_name",
        "continue_audio_latent", "ref_image_size", "audio_mode", "video_audio", "filename_prefix", "format", "codec", "sampler_name"];
      const ownedFlags = ["prompt_enhancer", "production_id", "flex_mode"];
      const supplied = Object.entries(values);
      if (managed) {
        // The audited Workspace path keeps its guarantee: the preparation owns prompts, mode and
        // render settings, and a caller may only restate them exactly.
        if (Object.keys(input.files ?? {}).length || Object.keys(ids ?? {}).length ||
            supplied.some(([name, value]) => !technicalSettings.includes(name) &&
              !(ownedFlags.includes(name) && value === saved.values[name])))
          throw new InputError("Submit the saved director_batch with only the requested render settings. Riverfield supplies the timeline, media, mode and enhancer automatically.");
        values = { ...values, ...saved.values };
      } else {
        // A plain agent run may still choose how the batch renders; those settings win over the
        // plan. Only the creative payload, the mode and the media stay owned by the batch.
        if (Object.keys(input.files ?? {}).length || Object.keys(ids ?? {}).length ||
            supplied.some(([name, value]) => !technicalSettings.includes(name) &&
              !(ownedFlags.includes(name) && (value === saved.values[name] || (name === "prompt_enhancer" && value === false)))))
          throw new InputError("Submit the saved director_batch with only the requested render settings (resolution, steps, seed, aspect, checkpoints). It supplies the timeline, prompts, media and conditioning mode.");
        const overrides = Object.fromEntries(supplied.filter(([name]) => technicalSettings.includes(name)));
        if (values.prompt_enhancer !== undefined) overrides.prompt_enhancer = values.prompt_enhancer;
        values = plainBatchValues(saved.values, overrides, values);
      }
      ids = saved.asset_ids;
      key = `director-batch:${planId}:${index}`;
    }
    if (managed && canonical.id.startsWith("h3-") && canonical.inputs.some((field: Any) => field.id === "segment_windows"))
      values = { ...values, prompt_enhancer: true };
    values = directorRequestDefaults(canonical as Parameters<typeof directorRequestDefaults>[0], values);
    if (canonical.id === "pika-studio-director" && values.advanced_timeline_json)
      throw new InputError("Automated Pika uses native Director segments; raw advanced_timeline_json is reserved for manual editing");
    const normalized = normalizeRunInputs(canonical as any, values, await registeredFiles(canonical, values, input.files ?? {}, ids));
    if (input.production_asset && !canonical.inputs.some((field: Any) => field.id === "production_id"))
      delete normalized.values.production_id;
    const fd = await form(canonical.id, canonical.id === "pika-studio-director" ? directorValues(normalized.values, normalized.files) : normalized.values,
      normalized.files, input.preset, base);
    if (ids) fd.append("workspace_asset_ids", JSON.stringify(ids));
    if (input.production_asset) fd.append("production_asset", JSON.stringify(input.production_asset));
    if (input.director_batch) fd.append("workspace_batch", `${input.director_batch.planId}:${input.director_batch.index}`);
    if (input.plan_id) fd.append("plan_id", input.plan_id);
    return { canonical, fd, key };
  }
  /** Resolve the run a caller submitted with an idempotency key, without resubmitting it. */
  async function runForRequest(request_id: string) {
    const raw = await call(`/api/history?request_id=${encodeURIComponent(request_id)}`);
    const list = (Array.isArray(raw) ? raw : (raw?.entries ?? [])) as Any[];
    const first = list[0];
    if (!first?.id) throw new InputError(`No run matches request_id ${request_id}. Call history to list recent runs.`);
    return String(first.id);
  }
  /** A missing run is almost always a guessed id: say how to get the real one. */
  const unknownRun = (e: unknown, runId: string) =>
    (e as Any)?.status === 404
      ? fail(new InputError(`Unknown run ${runId}. Use the id run_app returned, pass the request_id you submitted with, or call history to list recent runs.`))
      : fail(e);

  const server = new McpServer({ name: "riverfield", version: "1.1.0" });

  registerTool("plan_segments", {
    title: "Plan Director windows with the selected app",
    description: "Validate a Director timeline and return a durable plan_id. The plan owns its exact adaptive windows, prompts, speech budgets and pacing; execute it with run_app({plan_id, values:{...render settings}}) without copying or retransmitting the timeline. Always call preflight_plan before a long or expensive run and repair every blocking item. The compact reply is intentional: a large timeline stays server-side and cannot be truncated in transport. Use include_timeline:true only when you really need the raw segment_windows. Scenes use hard cuts by default; overlap_frames:0 is the default and never disables content sizing. Use mode t2v (or fl2va with no endpoints) for pure text-to-video and never attach references to it. Pass segment_identities (one per prompt) to bind on-screen characters, off-screen speakers, mentions, real props and novel recurring identities explicitly instead of relying on prompt-name inference. With no app, the FL2VA/T2V/Ref2VA modes use the DWD UltraFrame Director. An explicit Pika app uses fixed native windows. If you omit prompts, the returned plan is not ready: call plan_segments again with one prompt per required window. No generation.",
    inputSchema:{ ...directorRequest.shape, app:z.enum(["pika-studio-director","h3-studio-director-flash","h3-dwd-director","studio-director"]).optional(),
      mode:z.enum(["fl2va","i2v","t2v","ref2va"]).optional(),
      segment_seconds:z.number().min(.5).max(60).optional(), overlap_frames:z.number().int().min(0).max(3591).optional().describe("Native H3 Directors except Pika. Defaults to 0 (hard cuts). Explicit overlap is reserved for extending the same continuous camera take, for example beyond 15 seconds."),
      segment_identities:z.array(z.record(z.string(),z.any())).max(64).optional().describe("Optional typed identity bindings, one entry per prompt: {characters, speakers, mentioned, props, setting, style, camera, voices, variants, novel}. When present, Riverfield never infers the cast from prompt text. characters are on-screen, speakers are off-screen voices, mentioned are named but not shown, props are real props that must be tracked. novel declares a recurring new identity {kind,key,label,text,recurring} so it gets its own block instead of mapping to an existing one."),
      production_id:z.string().max(160).optional().describe("Scope the plan to a production; execution inherits it."),
      production_scene_id:z.string().max(160).optional().describe("Scope the plan to a production scene; execution inherits it."),
      include_timeline:z.boolean().optional().describe("Also return the raw segment_windows string. Off by default so the result stays small.") },
    annotations:{readOnlyHint:true},
  },async ({app: selectedApp,mode,segment_seconds,overlap_frames,production_id,production_scene_id,include_timeline,segment_identities,...args})=>{
    try {
      if (segment_identities && segment_identities.length !== args.prompts.length)
        throw new InputError("segment_identities must have one entry per prompt.");
      const referencePictures = args.images.length || args.segment_images?.some(images => images.length);
      const app = selectedApp ?? H3DirectorForMode[mode === "ref2va" || (!mode && referencePictures) ? "ref2va" : "fl2va"];
      const planMode = app === "pika-studio-director" ? "pika" : (mode ?? (referencePictures ? "ref2va" : "t2v"));
      const scope = { ...(production_id ? { productionId: production_id } : {}), ...(production_scene_id ? { sceneId: production_scene_id } : {}) };
      const finish = async (plan: Any, windows: Any[], extra: Record<string, unknown> = {}) => {
        const saved = await savePlan({
          app, mode: planMode, ...scope, windows,
          frames: plan.frames, seconds: plan.seconds,
          segmentLengths: plan.segmentLengths ?? windows.map((window: Any) => window.end - window.start),
          overlapFrames: plan.overlapFrames ?? 0,
          requiredPrompts: plan.requiredPrompts ?? windows.length,
          requiredWords: plan.requiredWords ?? windows.map((window: Any) => windowBudget(window.end - window.start)),
          pacing: plan.pacing,
          ...(plan.promptValidation !== undefined ? { promptValidation: plan.promptValidation } : {}),
          ...(args.total_seconds !== undefined ? { requestedSeconds: args.total_seconds } : {}),
          ...extra,
        });
        return text({ ...saved,
          ...(include_timeline ? { segment_windows: JSON.stringify({ windows, videos: [], audios: [] }) } : {}),
          ...(!saved.ready ? { windows: windows.map((window: Any) => ({ start: window.start, end: window.end })) } : {}) });
      };
      if(app==="pika-studio-director"){
        if(segment_seconds!==undefined||overlap_frames!==undefined)throw new InputError("Pika uses fixed native windows. Select a native H3 Director for custom segment lengths and overlap.");
        const built = planDirectorSegments(args);
        if (!built.segment_windows) throw new InputError("Pika needs completed prompts before a plan can be executed.");
        return await finish(built, JSON.parse(built.segment_windows).windows);
      }
      const built = planSegmentRequest({ ...args, segment_seconds, overlap_frames, segment_identities });
      const { plan, windows, count, allocation } = built;
      const extra = allocation ? { shortfallSeconds: allocation.shortfallSeconds, overrunSeconds: allocation.overrunSeconds, ...(allocation.note ? { note: allocation.note } : {}) } : {};
      return await finish({ ...plan, requiredPrompts: count }, windows, extra);
    } catch(e) {return fail(e);}
  });

  registerTool("preflight_plan", {
    title: "Preflight a Director plan without rendering",
    description: "LEGACY DIRECTOR PLAN SURFACE — not used by a native Studio commission. Native studio_produce uses natural clips and the native Ref2VA prompt generator; it does not use plan_segments pacing, prompt rewriting or locked-block identity injection. Compose and audit the exact final prompts a legacy plan would submit, with no GPU. Returns compact per-segment evidence: composed prompt sha256/length, injected block ids and hashes, resolved identities (on-screen, off-screen speaker, mentioned), pacing, style resolution, prompt validation and every blocking issue. Set include_prompts:true only when you need the full composed text for inspection. A plan is not ready while any item in blocking is present.",
    inputSchema: { plan_id: z.string().max(80).describe("plan_id returned by plan_segments"),
      include_prompts: z.boolean().optional().describe("include each full composed prompt; off by default so the reply stays small") },
    annotations: { readOnlyHint: true },
  }, async ({ plan_id, include_prompts }) => {
    try {
      return text(await call(`/api/plans/${encodeURIComponent(plan_id)}/preflight${include_prompts ? "?include_prompts=1" : ""}`));
    } catch (e) { return fail(e); }
  });

  registerTool("list_apps", {
    title: "Find Riverfield apps",
    description: "Find one page of apps by name or capability. Filter by query, section or status. Use nextOffset to page or get_app for one exact manifest.",
    inputSchema: {
      section: z.enum(["image", "video", "audio", "3d", "utility"]).optional().describe("only this studio"),
      status: z.enum(["ready", "draft"]).optional().describe("only this status"),
      query: z.string().max(160).optional().describe("app name or keywords, for example director flash"),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(40).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ section, status, query, offset = 0, limit = 16 }) => {
    try {
      const words = (query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      const list = (await apps(base)).filter(app => {
        if ((section && app.section !== section) || (status && app.status !== status)) return false;
        const label = [app.id, app.name, app.summary, app.pack].join(" ").toLowerCase();
        return words.every(word => label.includes(word));
      });
      const page = list.slice(offset, offset + limit).map(app => ({
        id: app.id, name: app.name, section: app.section, status: app.status, summary: app.summary, pack: app.pack,
      }));
      return text({ count: list.length, apps: page, ...(offset + limit < list.length ? { nextOffset: offset + limit } : {}) }, true);
    } catch (e) { return fail(e); }
  });

  registerTool("get_app", {
    title: "Describe an app",
    description: "The full manifest of one app: every input with its type, defaults and options, the outputs, the models and the notes. Read this before run_app.",
    inputSchema: { app: z.string().describe("app id, e.g. create-image") },
  }, async ({ app }) => {
    try {
      const a = await manifest(app,base);
      return text({
        id: a.id, name: a.name, section: a.section, status: a.status, summary: a.summary, pack: a.pack, 
        inputs: a.inputs.map((i: Any) => ({
          id: i.id, type: i.type, label: i.label, required: Boolean(i.required),
          default: i.default, min: i.min, max: i.max, step: i.step,
          options: (i.options ?? []).map((o: Any) => o.value), multiple: i.multiple ?? null, help: i.help ?? null,
          // type image/video/audio: pass an absolute path in run_app.files, not in values
          file: ["image", "video", "audio"].includes(i.type),
          // managed by a custom panel in the web UI; still settable from here (e.g. segment_windows)
          panel: Boolean(i.hidden),
          // consumed by the shared render-profile resolver, not bound to a ComfyUI node
          derived: Boolean(i.derived),
          ...(a.id==="pika-studio-director"&&(DIRECTOR_MANAGED_INPUTS as readonly string[]).includes(i.id)?{agentManaged:true}:{}),
        })),
        presets: (a.presets ?? []).map((p: Any) => ({ id: p.id, label: p.label })),
        outputs: a.outputs, models: (a.models ?? []).map((m: Any) => m.name),
        renderProfile: a.renderProfile ?? null,
        notes: a.notes ?? a.source?.notes ?? null, source: a.source ?? null,
        prompting: promptGuidance(a as any),
        ...(a.id==="pika-studio-director"?{agentDefaults:DIRECTOR_DEFAULTS,actualDurations:directorDurations(),delivery:DIRECTOR_DELIVERY,effectiveTechnicalDefaults:Object.fromEntries(a.inputs.filter((i:Any)=>(DIRECTOR_MANAGED_INPUTS as readonly string[]).includes(i.id)).map((i:Any)=>[i.id,i.default])),agentWritableInputs:a.inputs.filter((i:Any)=>!(DIRECTOR_MANAGED_INPUTS as readonly string[]).includes(i.id)&&!["advanced_timeline_json","segment_prompts"].includes(i.id)).map((i:Any)=>i.id)}:{}),
        example: a.example ? { values: a.example.values, inputs: a.example.inputs } : null,
      }, true);
    } catch (e) { return fail(e); }
  });

  registerTool("prompt_writer", {
    title: "Native prompt-writer instructions",
    description: "The complete native writer system prompt for a mode (t2va, i2va, fl2va, l2va, ref2va), returned in exact bounded chunks so no bridge can truncate it. pi-H3 1.5 runs with the inline enhancer off, so fetch this before writing prompts. Start at offset 0; while next_offset is not null, call again with offset=next_offset and concatenate text in order. The reply carries total, sha256, complete and maxChunk; a chunk is never larger than 2000 characters. Before writing, pass assembled_length and assembled_sha256 (of your concatenation) to verify completeness. Never read Riverfield's local source files: these chunks are the authoritative prompt. Call with no mode to list the installed modes.",
    inputSchema: { mode: z.enum(["t2va","i2va","fl2va","l2va","ref2va"]).optional().describe("the authoring mode; fl2va for text or first/last frames, ref2va for ordered references"),
      offset: z.number().int().min(0).optional().describe("exact character offset; use next_offset from the previous chunk"),
      limit: z.number().int().min(1).max(2000).optional().describe("chunk size; defaults to 1500 characters. The maximum is 2000 so no bridge can truncate it"),
      assembled_length: z.number().int().min(0).optional().describe("length of the guide you reassembled; verification fails unless it matches total"),
      assembled_sha256: z.string().min(64).max(64).optional().describe("sha256 of the guide you reassembled; verification fails unless it matches the authoritative sha256") },
  }, async ({ mode, offset = 0, limit = 1500, assembled_length, assembled_sha256 }) => {
    try {
      if (!mode) return text(await call("/api/prompt-writer"));
      const query = new URLSearchParams({ mode, offset: String(offset), limit: String(limit) });
      if (assembled_length !== undefined) query.set("assembled_length", String(assembled_length));
      if (assembled_sha256 !== undefined) query.set("assembled_sha256", assembled_sha256);
      return text(await call(`/api/prompt-writer?${query}`));
    } catch (e) { return fail(e); }
  });

  registerTool("south_park_assets", {
    title: "South Park show assets",
    description: "The installed South Park reference library: character models and location models imported from southpark.wiki.gg (reference use only, never training). Use it to pick an exact character or location name for a prompt, then describe that asset precisely. Returns compact rows; the pictures live behind /api/south-park.",
    inputSchema: {
      query: z.string().max(120).optional().describe("match a character or location name"),
      category: z.enum(["character-models","location-models","all"]).optional().describe("default all"),
      limit: z.number().int().min(1).max(100).optional().describe("rows to return (default 25)"),
    },
  }, async ({ query, category, limit }) => {
    try {
      const index = await call("/api/south-park") as Any;
      const needle = (query ?? "").trim().toLowerCase();
      const rows = (index.assets ?? []).filter((a: Any) =>
        ((category ?? "all") === "all" || a.folder === category) &&
        (!needle || String(a.name).toLowerCase().includes(needle)));
      return text({ total: rows.length, returned: Math.min(rows.length, limit ?? 25),
        counts: (index.assets ?? []).reduce((acc: Record<string, number>, a: Any) => ({ ...acc, [a.folder]: (acc[a.folder] ?? 0) + 1 }), {}),
        assets: rows.slice(0, limit ?? 25).map((a: Any) => ({ name: a.name, category: a.folder, width: a.width, height: a.height })) });
    } catch (e) { return fail(e); }
  });

  registerTool("known_characters", {
    title: "MiniMax-H3 known characters",
    description: "The installed MiniMax-H3 character corpus: which named characters and real actors H3 actually renders recognizably, with their actor, franchise and a prompt scaffold. Use it before promising a likeness in a prompt: status good means the name renders, onthefence is borderline, bad is a known failure. Returns compact rows; the clips and face posters live behind /api/known-characters.",
    inputSchema: {
      query: z.string().max(120).optional().describe("match a character, actor or franchise"),
      status: z.enum(["good","onthefence","bad","all"]).optional().describe("default all"),
      limit: z.number().int().min(1).max(100).optional().describe("rows to return (default 25)"),
    },
  }, async ({ query, status, limit }) => {
    try {
      const index = await call("/api/known-characters") as Any;
      const needle = (query ?? "").trim().toLowerCase();
      const rows = (index.characters ?? []).filter((c: Any) =>
        (status ?? "all") === "all" || c.status === status)
        .filter((c: Any) => !needle || `${c.name} ${c.actor} ${c.franchise}`.toLowerCase().includes(needle));
      const take = rows.slice(0, limit ?? 25);
      return text({ total: rows.length, returned: take.length,
        counts: (index.characters ?? []).reduce((acc: Record<string, number>, c: Any) => ({ ...acc, [c.status]: (acc[c.status] ?? 0) + 1 }), {}),
        characters: take.map((c: Any) => ({ name: c.name, actor: c.actor, franchise: c.franchise, status: c.status,
          clips: (c.media ?? []).length, prompt: c.prompt })) });
    } catch (e) { return fail(e); }
  });

  registerTool("plan_director_batches", {
    title: "Plan a hard-cut H3 Director sequence",
    description: "Save hard-cut batches from seconds and a brief with exact dialogue. Use imageAssetIds for ordered Ref2VA references, or firstFrameAssetId and optional lastFrameAssetId for FL2VA opening and closing images already saved in the production. Both FL2VA (including I2V and T2V) and Ref2VA use the DWD UltraFrame Director. Use episodeId and sceneId when known. Returns batch handles with their exact app IDs, without rendering.",
    inputSchema: { ...directorBatchInput.shape,
      segments: z.union([directorBatchInput.shape.segments, z.string().max(600000)])
        .describe("Ordered segments with seconds and brief. Pass firstFrameAssetId/lastFrameAssetId for FL2VA or imageAssetIds for Ref2VA.") },
  }, async input => {
    try {
      let segments: unknown = input.segments;
      if (typeof segments === "string") {
        try { segments = JSON.parse(segments); }
        catch { throw new InputError("Supply segments as a JSON array of segment objects."); }
      }
      const parsed = directorBatchInput.safeParse({ ...input, segments });
      if (!parsed.success) throw new InputError(parsed.error.issues
        .slice(0, 3).map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "));
      return text(await call("/api/director-batch-plans", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(parsed.data)}), true);
    } catch (e) { return fail(e); }
  });

  registerTool("dwd_batches", {
    title: "Render a DWD UltraFrame sequence",
    description: "Start a multi-window DWD UltraFrame run: each window is one prompt of up to 15 seconds with up to nine reference image paths, rendered in order and assembled losslessly with its native audio. The studio uses the same engine per scene. Returns immediately with a History run id; follow it with wait_job to get the assembled video path.",
    inputSchema: {
      windows: z.array(z.object({
        prompt: z.string().min(1).max(12000),
        seconds: z.number().positive().max(15).optional().describe("Window length, 1-15 s at 24 fps (default 5.17)"),
        seed: z.number().int().min(0).max(281474976710655).optional(),
        images: z.array(z.string().min(1)).max(9).optional().describe("Absolute reference image paths, in Picture order"),
      })).min(1).max(24),
      mode: z.string().max(80).optional().describe("2+1 Fast (3 steps), 3+1 Cinema (4 steps) or 1+1 Draft (2 steps)"),
      seed: z.number().int().min(0).max(281474976710655).optional(),
      request_id: z.string().max(200).optional(),
    },
  }, async ({ windows, mode, seed, request_id }) => {
    try {
      const result = await call("/api/dwd/batch", { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" },
        body: JSON.stringify({ windows, ...(mode ? { mode } : {}), ...(seed === undefined ? {} : { seed }), ...(request_id ? { requestKey: request_id } : {}) }) });
      return text(result, true);
    } catch (e) { return fail(e); }
  });

  registerTool("assemble_director_batches", {
    title: "Assemble completed Director batches in episode order",
    description: "Losslessly assemble one successful History video per saved batch. Validates job provenance, audio, video format and planned frame counts. Returns one complete video in order.",
    inputSchema: {planId:z.string().uuid(),segments:z.array(z.object({id:z.string(),file:z.string()})).min(1).max(64)},
  }, async input => {
    try { return text({ ...await call("/api/sequences/assemble", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(input)}), status:"succeeded" }, true); }
    catch(e) { return fail(e); }
  });

  const studioOptionsShape = z.object({
    profile: z.enum(["build", "production"]).optional().describe("build = draft: 2+1 Fast (2 steps + the LMS upscale) at 720p, output 1280x704. production = 3+1 Cinema (3 steps + the LMS upscale) at 1080p, output 1920x1088; used only when production_confirmed is also true. Both are 16:9 (Widescreen). Default build."),
    production_confirmed: z.boolean().optional().describe("Set true only when the user explicitly asked for a production-quality master. Without it, production is ignored and the draft runs (2+1 Fast at 720p)."),
    text_tasks: z.boolean().optional().describe("Default false: Riverfield writes, observes and transcribes with its own installed engines (Qwen3.8 27B observer/vision, Whisper Turbo), so any MCP harness can commission without supplying a model. Set true only when your harness wants to answer the writing and QA tasks with its own LLM; it then receives pending_text_task entries and, if it runs a local model, an optional render_permit for the GPU handoff."),
    app: z.string().max(80).optional().describe("Video app id. Default h3-dwd-director (DWD UltraFrame Director)."),
    resolution: z.enum(["720p", "1080p", "2k"]).optional().describe("Output resolution. Omit for the tier default: 720p draft, 1080p production. 2k is the explicit 16:9 2560x1440 preset; the tier decides the step schedule."),
    language: z.string().max(60).optional(),
    style: z.string().max(400).optional().describe("Explicit visual style override. Omit it: the studio's art-director task writes the canonical STYLE block from the brief before the outline."),
    tone: z.string().max(300).optional(),
    audience: z.string().max(120).optional(),
    pure_t2v: z.boolean().optional().describe("Default false: Ref2VA is the mode for every commission, because the studio resolves or asks for character, place, prop and voice references. Set true only when the user explicitly asks for pure text-to-video."),
    seed: z.number().int().min(0).max(281474976710655).optional(),
    max_renders_per_scene: z.number().int().min(1).max(8).optional().describe("Targeted regeneration budget per scene. Default 3."),
    max_total_renders: z.number().int().min(1).max(2000).optional(),
    wall_clock_minutes: z.number().int().min(5).max(43200).optional(),
    review_checkpoints: z.boolean().optional().describe("Stop at each accepted scene for human review. Default false: autonomous draft."),
    references: z.array(z.string().max(160)).max(12).optional().describe("Explicit production asset IDs used as references when pure_t2v is false."),
    creative_architecture: z.enum(["native", "legacy"]).optional().describe("native (default) = creative clips + the native multimodal Ref2VA prompt generator. legacy = the old screenplay/design/pacing pipeline, only for preserved productions or comparisons."),
    max_visible_characters: z.number().int().min(1).max(12).optional().describe("Explicit user staging constraint: maximum visible characters in one shot/clip. Omit unless the user requested a hard limit."),
    max_speaking_characters: z.number().int().min(1).max(12).optional().describe("Explicit user staging constraint: maximum distinct speaking characters per independently rendered clip, including off-screen speakers. Omit unless the user requested a hard limit."),
  });
  const studioIdShape = z.object({ studio_id: z.string().min(1).max(200).describe("The studioId returned by studio_produce.") });

  registerTool("studio_produce", {
    title: "Commission a complete autonomous production",
    description: "THE high-level entry point. Give a natural-language creative brief and the target duration; Riverfield's creative director (Halogen) plans natural multishot clips of 3-15 seconds with the production's canonical cast, places and props. Each clip then goes to the installed native multimodal Ref2VA prompt generator (Qwen3.8-27B, the supplied working system prompt) with the actual ordered reference images. The generated six-section prompt is passed directly to the DWD UltraFrame pipeline with the same pictures, with no screenplay, shot contract, pacing allocator, prompt rewriting or artistic QA/repair layer. Clips are assembled with native audio. It returns immediately; poll studio_status. Do NOT orchestrate run_app/plan_segments for an ordinary production. Existing franchises are resolved automatically. A new original production's creative response establishes its own canonical characters, environments, visually required props and style in the same structured response; those definitions are persisted before reference validation. The first reference pass then generates the missing sheets/plates, and studio_control(action:'references') resumes the same production. Identity authority is per identity: a new original character starts as a design proposal, its first structurally valid reference establishes the canonical appearance, and afterwards the accepted image and content hash are authoritative; existing franchise/user-constrained/derivative identities keep strict continuity. Cosmetic differences invented by the director (hairstyle, makeup, mole placement, clothing shade) do not reject a new original identity; a wrong species, inconsistent turnaround, extra subject or missing explicit user requirement still does. Narrative importance is separate from visual identity: an object can be central to the story and still be ordinary scene content. Only props whose specific appearance must remain recognizable or consistent need a reference; ordinary phones, keys, cups, bottles, takeout containers and fixed furniture do not. A simple prop uses one clean isolated product image, not a universal four-view sheet. No manual locked-block creation or client-side identity orchestration is required. Ref2VA is the default; pure T2V or FL2VA only when explicitly requested. Production is ignored unless options.production_confirmed is true; otherwise the draft runs (2+1 Fast, 720p). Pass options.resolution: '2k' for the explicit 2560x1440 preset. options.creative_architecture='legacy' is only for preserved productions and controlled comparisons; native is the default.",
    inputSchema: {
      brief: z.string().min(8).max(64000).describe("The commission. Example: 'Create a hilarious new 3-minute episode of The Big Bang Theory.' A long source script is accepted up to 64k characters; the writer still works from bounded scene contexts."),
      duration_seconds: z.number().min(3).max(36000).optional().describe("Target runtime. Default 180. Native commissions support standalone clips from 3 seconds; each natural clip is 3-15 seconds and longer requests are divided by the creative director, never into equal legacy scenes. The final cut is reported against this and is never padded."),
      title: z.string().max(160).optional().describe("Optional production title override for a new production. When production_id is supplied, this is the new episode's title (or pass episode_title)."),
      episode_title: z.string().max(160).optional().describe("Optional title of the new episode inside an existing production. Never renames the production or an existing episode."),
      production_id: z.string().max(160).optional().describe("Continue an existing Production Engine universe instead of resolving one."),
      request_id: z.string().max(200).optional().describe("Idempotency key; retry returns the same studio."),
      options: studioOptionsShape.optional(),
    },
  }, async ({ brief, duration_seconds, title, episode_title, production_id, request_id, options }) => {
    try {
      // Self-contained by default: no harness model, no mandatory text tasks. Any MCP client can
      // commission; a harness may opt into its own LLM with text_tasks:true.
      const mergedOptions = { creative_architecture: "native", ...(options ?? {}) };
      return text(await call("/api/studio", { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" },
        body: JSON.stringify({ brief, ...(duration_seconds !== undefined ? { duration_seconds } : {}), ...(title ? { title } : {}),
          ...(episode_title ? { episode_title } : {}), ...(production_id ? { production_id } : {}),
          ...(request_id ? { command_key: request_id } : {}), options: mergedOptions }) }), true);
    } catch (e) { return fail(e); }
  });

  registerTool("studio_status", {
    title: "Read an autonomous production",
    description: "Durable progress for a studio_produce commission: stage, completed scenes, the native clip/identity plan, technical validation, limitations, the delivery receipt and a live GPU/VRAM block. Native commissions carry technical media validation only; the per-scene artistic QA fields are legacy. A new original production with no images pauses after establishing its identity blocks; studio_control(action:'references') generates only the required references and resumes it. Identity records expose their authority (original-unestablished, original-established, user-constrained, franchise, derivative), reference role (required, optional, fixture) and representation (turnaround, product, multi-view, plate). Compact; never the screenplay or the full prompt text. Poll this instead of History. Only when the commission opted into options.text_tasks=true: when waiting_on is set, the Studio is waiting for your model; answer pending_text_task with your own LLM, call studio_text with the same task ID, and continue with studio_status. Self-contained runs never pause for text tasks. text_task_progress reports the current index and any known total. GPU inference_active reflects the actual ComfyUI render queue, or null when unavailable. scheduler_busy includes preparation and waiting. When render_permit is present (text_tasks mode), unload the local chat model before acknowledging it with studio_control render_ready. Wait for models_released and an inactive render queue before loading your local model again.",
    inputSchema: { ...studioIdShape.shape },
    annotations: { readOnlyHint: true },
  }, async ({ studio_id }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}`), true); } catch (e) { return fail(e); }
  });

  registerTool("studio_text", {
    title: "Answer a pending studio text task",
    description: "When studio_status returns pending_text_task, perform it with YOUR OWN LLM: use task.system verbatim as the system prompt and task.prompt as the user prompt. Read task.images/task.audio/task.videos when present (the model must support those inputs). Return exactly the requested text or JSON; then call this tool with the task_id and the produced text. Never call a ComfyUI image analyser or prompt generator for this task.",
    inputSchema: {
      studio_id: z.string().min(1).max(200).describe("The studioId returned by studio_produce."),
      task_id: z.string().min(1).max(200).describe("pending_text_task.id from studio_status."),
      text: z.string().min(1).max(500000).describe("The exact text/JSON produced by your LLM."),
    },
  }, async ({ studio_id, task_id, text: answer }) => {
    try {
      return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/text`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify({ task_id, text: answer }) }), true);
    } catch (e) { return fail(e); }
  });

  registerTool("studio_readiness", {
    title: "Audit native render readiness without inference",
    description: "Read-only deterministic audit of every remaining native clip through the same production render preparation and Ref2VA reference preflight used by the HTTP execution endpoint. Verifies the effective prompt against its ordered Picture manifest, canonical asset IDs and hashes, environment/character associations, conditioning mode, app availability, frame targets, existing render reservations and candidate recovery. Never creates History entries, reserves GPU attempts or submits inference. Run it before resuming a native production.",
    inputSchema: { ...studioIdShape.shape },
    annotations: { readOnlyHint: true },
  }, async ({ studio_id }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/readiness`), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_reference_repair", {
    title: "Inspect, adopt or replace one canonical reference",
    description: "Targeted native reference recovery for one locked block. Dry-run first (default true): returns the current asset, compatible existing candidates, every dependent scene, accepted scenes and the proposed adoption/generation action. Execution adopts an existing compatible asset after the native reference QA, or starts exactly one targeted generation job for the selected block. The previous asset bytes remain inspectable and are marked superseded. Only unaccepted dependent prompts are invalidated. Never regenerates the whole reference catalog and never resumes automatically unless resume:true and readiness passes.",
    inputSchema: { ...studioIdShape.shape,
      block_id: z.string().max(160).optional().describe("Canonical locked block id. Use block_id or identity_key."),
      identity_key: z.string().max(160).optional().describe("Canonical identity key, e.g. SOUTH_PARK_ELEMENTARY_PLAYGROUND_AT_THE_KIOSK."),
      reason: z.string().min(3).max(2000).describe("Why this reference is being repaired; stored in the reference activation history."),
      existing_asset_id: z.string().max(160).optional().describe("Adopt this existing production asset instead of generating. Requires native QA acceptance."),
      dry_run: z.boolean().optional().describe("Default true. Set false to execute the proposed repair."),
      max_attempts: z.number().int().min(1).max(3).optional().describe("Bounded generation attempts for the targeted reference. Default 2."),
      resume: z.boolean().optional().describe("Default false. Resume only if the complete readiness audit passes."),
      command_key: z.string().max(200).optional().describe("Idempotency key for a retried repair request."),
    },
  }, async ({ studio_id, ...body }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/reference-repair`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) }), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_recompile", {
    title: "Recompile selected native prompts without rendering video",
    description: "Recompiles one or more persisted native Ref2VA clip prompts with the installed multimodal prompt generator. It preserves the creative clip, dialogue, character pair, location, scene order and duration; resolves the current ordered canonical manifest; includes the previous contract failure and repair notes; validates immediately with the shared native execution contract; records raw/effective prompt revisions; and leaves the production paused unless resume:true. Dry-run is the default. Never calls legacy studio_revise, never changes unaffected prompts and never enters GPU video rendering.",
    inputSchema: { ...studioIdShape.shape,
      scene_ids: z.array(z.string().max(160)).max(32).optional().describe("Exact native scene ids to recompile. Omit for all non-accepted failed/stale prompts."),
      failed_only: z.boolean().optional().describe("Default true. Select only prompts that failed or were invalidated."),
      repair_notes: z.string().max(2000).optional().describe("Focused repair direction. The prior contract issues are included automatically."),
      dry_run: z.boolean().optional().describe("Default true. Set false to execute generation."),
      max_attempts: z.number().int().min(1).max(3).optional().describe("Bounded generator attempts per selected clip. Default 2."),
      resume: z.boolean().optional().describe("Default false. Resume only if the complete readiness audit passes."),
      command_key: z.string().max(200).optional(),
    },
  }, async ({ studio_id, ...body }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/recompile`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) }), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_recover", {
    title: "Plan or execute targeted native recovery",
    description: "Read-only by default. Builds a deduplicated recovery plan from render readiness: one repair per invalid canonical reference, then one recompilation per dependent or independently invalid prompt, preserving accepted clips. Execute with dry_run:false to adopt/generate the targeted references and recompile only the selected native prompts. Reference repair happens before dependent prompt recompilation. It never regenerates correct references, never changes the creative plan, never enters GPU video rendering, and leaves the production paused unless resume:true and the final readiness audit passes. Poll studio_status.recovery_job or studio_recovery_status.",
    inputSchema: { ...studioIdShape.shape,
      dry_run: z.boolean().optional().describe("Default true. Set false to execute the planned targeted recovery."),
      selected_actions: z.array(z.enum(["replace_references", "recompile_prompts"])).max(2).optional().describe("Defaults to both. Reference repair always happens before prompt recompilation."),
      max_prompt_attempts: z.number().int().min(1).max(3).optional().describe("Bounded prompt-generator attempts per clip. Default 2."),
      max_reference_attempts: z.number().int().min(1).max(3).optional().describe("Bounded targeted reference-generation attempts. Default 2."),
      resume: z.boolean().optional().describe("Default false. Resume only after the complete readiness audit passes."),
      command_key: z.string().max(200).optional(),
    },
  }, async ({ studio_id, ...body }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/recover`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) }), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_recovery_status", {
    title: "Read the latest native recovery job",
    description: "Returns the latest in-memory targeted reference/prompt recovery job for this Studio: phase, done/total, current action, bounded-attempt error, result and next step. Poll this or studio_status.recovery_job. It never mutates the production.",
    inputSchema: { ...studioIdShape.shape },
    annotations: { readOnlyHint: true },
  }, async ({ studio_id }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/recovery`), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_control", {
    title: "Pause, resume or cancel an autonomous production",
    description: "Durable controls for a studio production. Resume continues from the persisted checkpoint and reconciles an in-flight render instead of duplicating it. A run that paused before its first render for missing references has one call that builds them all: action references first reinspects any previously rejected candidates of a new original identity under the current visual-first contract (adopting a structurally valid one with its audit trail), then generates only the missing required character sheets, environment plates and visually distinctive/continuity-bearing props from the studio's own locked blocks (including an original production's newly established identities), attaches each image to its block and resumes the run. Narrative importance never creates a reference dependency; ordinary props and fixed furniture are not mandatory references. Simple props use one clean isolated product image rather than a four-view sheet. If no mandatory jobs remain, the same action resumes the run safely instead of stranding it. The external client never creates images or locked blocks by hand. The STYLE block is textual; a visual STYLE image is generated only when explicitly requested. It returns immediately and reports progress in studio_status.references; do not create those images by hand and do not end the turn to wait. Cancel keeps every completed scene.",
    inputSchema: { ...studioIdShape.shape, action: z.enum(["pause", "resume", "cancel", "render_ready", "references"]),
      render_permit: z.string().uuid().optional().describe("Exact pending permit. Set render_ready only after unloading the local model."),
      force: z.boolean().optional().describe("With action references: regenerate a reference that already exists, for example after the user rejects a plate.") },
  }, async ({ studio_id, action, render_permit, force }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/control`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify({ action, render_permit, ...(force === undefined ? {} : { force }) }) }), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_revise", {
    title: "Revise a scene or request a re-cut",
    description: "Recompile one rejected or unsatisfactory scene from explicit notes, then continue the same durable production. Use after studio_status reports an unresolved defect or when the user asks for a specific creative change. Does not restart completed scenes.",
    inputSchema: { ...studioIdShape.shape, scene_id: z.string().max(160).optional(), instructions: z.string().min(3).max(2000) },
  }, async ({ studio_id, scene_id, instructions }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/revise`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify({ ...(scene_id ? { scene_id } : {}), instructions }) }), true); }
    catch (e) { return fail(e); }
  });

  registerTool("studio_delivery", {
    title: "Get the delivered episode",
    description: "The authoritative delivery object: final video path and accessible media reference, requested and actual duration, render profile, QA summary, limitations and artifact IDs. No History search is needed. Fails explicitly until the studio has assembled a video.",
    inputSchema: { ...studioIdShape.shape },
    annotations: { readOnlyHint: true },
  }, async ({ studio_id }) => {
    try { return text(await call(`/api/studio/${encodeURIComponent(studio_id)}/delivery`), true); } catch (e) { return fail(e); }
  });

  const imageEvidence = async (path: string) => {
    const res = await fetch(base + path);
    if (!res.ok) throw new StudioHttpError(res.status, await res.text().catch(() => null), `${res.status} media evidence is unavailable`);
    const type = res.headers.get("content-type") || "image/jpeg";
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > 6 * 1024 * 1024) throw new InputError("The visual evidence exceeds 6 MB; request a smaller frame or a contact sheet instead.");
    return { content: [{ type: "image" as const, data: bytes.toString("base64"), mimeType: type }] };
  };

  registerTool("media_inspect", {
    title: "Inspect production media",
    description: "Read the actual visual evidence instead of trusting a text report: a reference image, one sampled video frame at an exact timestamp, a contact sheet of evenly sampled frames, media metadata, or the delivered episode's poster frame. Everything is resolved inside one production, studio or History run and returned as MCP image content (bounded: <=6 MB). No filesystem paths are accepted. Use kind=episode with studio_id to inspect the assembled final cut, kind=frame with candidate_id (or asset_id) for a scene render, and history_id for a partial DWD window/part that a failed parent never assembled.",
    inputSchema: {
      studio_id: z.string().max(160).optional().describe("Studio id; resolves its delivered episode."),
      production_id: z.string().max(160).optional().describe("Production id that owns the asset or candidate."),
      history_id: z.string().max(160).optional().describe("A History run id, including a DWD window/part child of a failed batch. Supports kind=frame, contact_sheet and metadata."),
      asset_id: z.string().max(160).optional().describe("A production asset id (reference sheet, setting plate, prop, scene render or episode)."),
      candidate_id: z.string().max(160).optional().describe("A registered scene-render candidate id."),
      index: z.number().int().min(0).max(16).optional().describe("Candidate output index; defaults to 0."),
      kind: z.enum(["reference", "frame", "contact_sheet", "episode", "metadata"]).default("metadata"),
      timestamp: z.number().min(0).max(36000).optional().describe("Frame timestamp in seconds (kind=frame or episode)."),
      frames: z.number().int().min(2).max(12).optional().describe("Samples in a contact sheet; default 6."),
    },
    annotations: { readOnlyHint: true },
  }, async ({ studio_id, production_id, history_id, asset_id, candidate_id, index, kind, timestamp, frames }) => {
    try {
      // A DWD batch is one parent History entry plus child window/part entries. A failed parent
      // keeps the valid children; inspect them directly instead of treating the scene as absent.
      if (history_id) {
        const route = `/api/history/${encodeURIComponent(history_id)}`;
        if (kind === "metadata") {
          const meta = await call(`${route}/media-metadata`);
          return text({ historyId: history_id, ...meta }, true);
        }
        if (kind === "reference" || kind === "episode")
          throw new InputError("history_id supports kind=frame, contact_sheet or metadata.");
        const query = kind === "frame" ? `?t=${encodeURIComponent(String(timestamp ?? 0))}` : `?frames=${encodeURIComponent(String(frames ?? 6))}`;
        const evidence = await imageEvidence(`${route}/${kind === "frame" ? "frame" : "contact-sheet"}${query}`);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({
          historyId: history_id, kind, ...(kind === "frame" ? { timestampSeconds: timestamp ?? 0 } : { samples: frames ?? 6 }) }) }] };
      }
      let production = production_id;
      let asset = asset_id;
      let delivery: Any | undefined;
      if (studio_id) {
        const fetched: Any = await call(`/api/studio/${encodeURIComponent(studio_id)}/delivery`);
        delivery = fetched;
        production = production ?? String(fetched.productionId ?? "");
        if (!asset && fetched.video?.assetId) asset = String(fetched.video.assetId);
      }
      if (!production) throw new InputError("Pass production_id, or studio_id for a delivered episode.");
      const selector = `candidateId=${encodeURIComponent(candidate_id ?? "")}&index=${encodeURIComponent(String(index ?? 0))}`;
      const assetQuery = asset ? `&assetId=${encodeURIComponent(asset)}` : "";
      if (kind === "metadata") {
        if (!asset && !candidate_id) throw new InputError("Pass asset_id or candidate_id for metadata.");
        const meta = await call(`/api/productions/${encodeURIComponent(production)}/media-metadata?${selector}${assetQuery}`);
        return text({ productionId: production, studioId: studio_id ?? null, assetId: asset ?? null,
          candidateId: candidate_id ?? null, ...(delivery ? { delivery: { duration: delivery.actualDurationSeconds, verdict: delivery.verdict ?? null,
            verification: delivery.verification ?? null, qa: delivery.qa?.status ?? null } } : {}), media: meta }, true);
      }
      if (kind === "episode") {
        if (!delivery?.video?.url) throw new InputError("This studio has no delivered episode yet.");
        const poster = `/api/productions/${encodeURIComponent(production)}/frame?assetId=${encodeURIComponent(String(delivery.video.assetId))}&t=${encodeURIComponent(String(timestamp ?? 1))}`;
        const evidence = await imageEvidence(poster);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({
          productionId: production, studioId: studio_id, episodeId: delivery.episodeId, title: delivery.title ?? null,
          url: delivery.video.url, download: delivery.video.url, duration: delivery.actualDurationSeconds,
          requestedDurationSeconds: delivery.requestedDurationSeconds, profile: delivery.profile,
          verification: delivery.verification ?? "unverified", verdict: delivery.verdict ?? null, qa: delivery.qa?.status ?? null }, null, 2) }] };
      }
      if (!asset && !candidate_id) throw new InputError("Pass asset_id or candidate_id.");
      if (kind === "reference") {
        if (!asset) throw new InputError("reference needs asset_id.");
        const evidence = await imageEvidence(`/api/productions/${encodeURIComponent(production)}/media?assetId=${encodeURIComponent(asset)}&w=1024`);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ productionId: production, assetId: asset, kind: "reference" }) }] };
      }
      if (kind === "frame") {
        const evidence = await imageEvidence(`/api/productions/${encodeURIComponent(production)}/frame?${selector}${assetQuery}&t=${encodeURIComponent(String(timestamp ?? 0))}`);
        return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ productionId: production, assetId: asset ?? null,
          candidateId: candidate_id ?? null, timestampSeconds: timestamp ?? 0 }) }] };
      }
      const evidence = await imageEvidence(`/api/productions/${encodeURIComponent(production)}/contact-sheet?${selector}${assetQuery}&frames=${encodeURIComponent(String(frames ?? 6))}`);
      return { content: [...evidence.content, { type: "text" as const, text: JSON.stringify({ productionId: production, assetId: asset ?? null,
        candidateId: candidate_id ?? null, samples: frames ?? 6 }) }] };
    } catch (e) { return fail(e); }
  });

  registerTool("run_app", {
    title: "Run a studio app",
    description: "LEGACY ENGINEERING SURFACE — not part of a native Studio commission. Native studio_produce uses natural clips, the native Ref2VA prompt generator and technical validation; it does not use plan_segments pacing, automatic locked-block identity text injection, prompt rewriting or systematic artistic QA, and an external agent must not orchestrate those for a native commission. The rest of this description applies only to explicit single-app/Director engineering work. Start a generation and return its History job. Use get_app for exact inputs or director_batch for a saved long Director plan. For Directors, supply scene descriptions with dialogue and ordered references. Riverfield’s native ComfyUI enhancer writes final prompts. Pure T2V: pass t2v:true with no files, asset_ids or endpoints; Riverfield rejects every conditioning slot and keeps fl2va. With values.production_id, Riverfield injects the production's canonical locked identity blocks after the enhancer and before submission, and automatically initializes missing blocks from the named assets (cached analysis, drafts under the default auto policy; locked_blocks_policy=require_approved refuses drafts, off is the explicit opt-out). Call locked_blocks to inspect, approve or force analysis, and write only the variable action, dialogue and sound. Execute a validated plan_segments handle with plan_id and render settings only: the plan owns its windows, prompts and scope, so never retransmit the timeline. Use the app returned by the Director plan. For a single shot use h3-dwd-flf2v, h3-dwd-i2v or h3-dwd-t2v for first/last-frame, image-to-video or text-to-video respectively. For MiniMax H3 video use the DWD UltraFrame apps: h3-dwd-ultraframe (Ref2VA, 1-9 references), h3-dwd-t2v, h3-dwd-i2v and h3-dwd-flf2v (first and last frame). They run the Ref2VA int8 checkpoint with the DWD UltraFrame adapter, the PLATO vision key on Qwen3.8 27B, ROCm SLA 0.8, the LMS latent upscaler and the lynn VAE. The h3-piflow-* director apps are parked. Ref2VA is the default conditioning mode: the studio resolves the cast sheets, setting plates and props and asks for missing assets, so do not pass pure_t2v or FL2VA unless the user explicitly asks. It runs at 0.4 MP with 2 steps and no upscale in Build & Test, or 0.97 MP with 2+1 (2 steps + 1 upscale) in Production; the 3+1 four-step schedule is never implicit and only runs when explicitly requested. The inline prompt enhancer is off unless prompt_enhancer is set true. If the user explicitly says to disable the ComfyUI prompt enhancer, pass prompt_enhancer:false and write the prompts yourself; Riverfield honors it and still applies the canonical identity composer and pacing. A saved director_batch accepts only render settings (resolution, steps, seed, aspect, checkpoints); it already carries the timeline, prompts, media and conditioning mode. Flash H3 Director uses its mode-specific HyperFlow Flash checkpoint and defaults to 0.1 MP and 8 steps in Build & Test. Select render_profile production for Production. For a needed production asset, use h3-image for original characters, props or empty environments. Use h3-image-edit with existing asset_ids under image, image_2, and subsequent native slots to make an opening or closing scene image. Production images default to 2 MP. Supply production_asset with scope, category and label. A successful job returns saved production_assets IDs for reuse. The inline enhancer is off by default for DWD UltraFrame: fetch prompt_writer and write the prompts yourself. After a run succeeds, call review_run (quick) systematically, with depth=deep only when the user asks for it. run_app returns while the job is still starting: call wait_job with that id and do not end your turn while a reference image you need is pending. A reference set contains the character sheets, empty environment plates and required props; the STYLE block is textual and does not require an image unless explicitly requested. Finish each generation before you answer.",
    inputSchema: {
      app: z.string().describe("app id"),
      values: z.record(z.string(), z.any()).optional().describe("App input values or technical overrides for a saved Director batch."),
      files: z.record(z.string(), z.string()).optional().describe("file inputs, by input id: absolute path"),
      asset_ids: z.record(z.string(), z.string()).optional().describe("Exact production asset IDs from production_scope by input slot, e.g. image1. Requires values.production_id. Omit those slots from files."),
      director_batch: batchHandle.optional(),
      plan_id: z.string().max(80).optional().describe("Execute a validated plan_segments handle without retransmitting its timeline or prompts. Pass only render settings."),
      production_asset: productionAssetInput.optional().describe("Archive this output in the Production Asset Manager. Use characters for a consistent full-body turnaround sheet, environments for an empty location, props for a clean reusable object, or scene-frames plus frameRole first/last for an h3-image-edit endpoint."),
      t2v: z.boolean().optional().describe("Pure text-to-video. Riverfield rejects every image, endpoint, video and reference-audio slot and keeps flex_mode fl2va. Use this whenever the user says pure T2V; never substitute Ref2VA."),
      preset: z.string().optional().describe("preset id, when the app has presets"),
      request_id: z.string().max(200).optional().describe("Durable idempotency key. Retry returns the original job."),
      workspace_preparation_id: z.string().uuid().optional(), workspace_managed: z.boolean().optional(),
    },
  }, async ({ workspace_preparation_id, workspace_managed, request_id, t2v, plan_id, ...input }) => {
    try {
      if (t2v) {
        if (Object.keys(input.files ?? {}).length || Object.keys(input.asset_ids ?? {}).length)
          throw new InputError("Pure T2V forbids files and asset_ids. Assets are read for their description, never attached as conditioning.");
        if (input.production_asset) throw new InputError("Pure T2V forbids production_asset conditioning. Render the video, then archive it separately if needed.");
        if ((input.values as Any)?.flex_mode === "ref2va") throw new InputError("Pure T2V forbids Ref2VA.");
        input.values = { ...(input.values as Any ?? {}), pure_t2v: true };
      }
      const {canonical,fd,key}=await renderForm({ ...input, ...(plan_id ? { plan_id } : {}) }, workspace_managed === true);
      if(key || request_id) fd.append("request_id",key || request_id!);
      if(workspace_preparation_id) fd.append("workspace_preparation_id",workspace_preparation_id);
      if(workspace_managed) fd.append("workspace_managed","1");
      const entry = await call(`/api/apps/${encodeURIComponent(canonical.id)}/run`, { method: "POST", body: fd });
      return text(local(entry));
    } catch (e) { return fail(e); }
  });

  registerTool("prepare_app_run", {
    title: "Prepare render prompts on the active local writer",
    description: "Internal BlackRiver integration. Prepare and persist an audited render without starting ComfyUI. Do not call this when the user asked to disable the native prompt enhancer: use run_app with prompt_enhancer:false and write the prompts yourself.",
    inputSchema: { app:z.string(), values:z.record(z.string(),z.any()).optional(), files:z.record(z.string(),z.string()).optional(),
      asset_ids:z.record(z.string(),z.string()).optional(), director_batch:batchHandle.optional(),
      plan_id:z.string().max(80).optional().describe("Prepare the prompts of a validated plan handle without retransmitting its timeline."),
      preset:z.string().optional(), request_id:z.string().max(200).optional(), writer:localWriter.optional() },
  }, async ({ writer, request_id, plan_id, ...input }, context) => {
    try {
      const {canonical,fd,key}=await renderForm({ ...input, ...(plan_id ? { plan_id } : {}) }, true);
      if (!canonical.inputs.some((field: Any) => field.id === "prompt_enhancer")) return text({applied:false});
      if (key || request_id) fd.append("request_id",key || request_id!);
      if (writer) fd.append("workspace_writer",JSON.stringify(writer));
      return text(await call(`/api/apps/${encodeURIComponent(canonical.id)}/prepare-prompts`,{method:"POST",body:fd,signal:context.signal}));
    } catch (e) { return fail(e); }
  });

  registerTool("production_scope", {
    title: "Find a production's seasons, episodes, scenes and reference assets",
    description: "Start here for an existing production. Use episodeId to narrow scenes. Use assetCategory or assetQuery and assetsOnly:true for compact, paged reference IDs and paths.",
    inputSchema: {
      productionId: z.string(), episodeId: z.string().optional(),
      assetCategory: z.string().max(80).optional().describe("for example characters or environments"),
      assetQuery: z.string().max(160).optional(), assetsOnly: z.union([z.boolean(), z.enum(["true", "false"])]).optional(), offset: z.number().int().min(0).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, episodeId, assetCategory, assetQuery, assetsOnly, offset = 0 }) => {
    try {
      const snap = await call(`/api/productions/${encodeURIComponent(productionId)}`);
      const compact = (rows: Any[], parent: string) => rows.slice(0, 60).map(row => ({
        id: row.id, title: row.title, number: row.number, [parent]: row[parent],
      }));
      const terms = (assetQuery ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const category = assetCategory?.trim().toLowerCase();
      const assets = Object.values((snap.assets ?? {}) as Record<string, Any>).filter(row =>
        (!category || row.category?.toLowerCase() === category) &&
        terms.every(term => [row.id, row.label, row.category, ...(row.tags ?? [])].join(" ").toLowerCase().includes(term)));
      const production = snap.production && { id: snap.production.id, title: snap.production.title };
      if (assetsOnly === true || assetsOnly === "true") return text({
        production,
        assets: assets.slice(offset, offset + 12).map(row => ({
          id: row.id, label: row.label, kind: row.kind, category: row.category, tags: row.tags, path: row.path,
        })),
        assetCount: assets.length, ...(assets.length > offset + 12 ? { nextOffset: offset + 12 } : {}),
      }, true);
      const scenes = (snap.scenes ?? []).filter((row: Any) => !episodeId || row.episodeId === episodeId);
      const blocks = staleOverlay(Object.values(snap.lockedBlocks ?? {}), snap.assets ?? {});
      return text({
        production,
        seasons: compact(snap.seasons ?? [], "productionId"), episodes: compact(snap.episodes ?? [], "seasonId"),
        scenes: compact(scenes, "episodeId"), sceneCount: scenes.length,
        lockedBlocks: { total: blocks.length, approved: blocks.filter((b: Any) => b.status === "approved").length,
          draft: blocks.filter((b: Any) => b.status === "draft").length, stale: blocks.filter((b: Any) => b.status === "stale").length,
          kinds: Object.fromEntries(["STYLE","CHARACTER","SETTING","PROP","VOICE","CAMERA"].map((kind) => [kind, blocks.filter((b: Any) => b.kind === kind).length])) },
        assets: assets.slice(offset, offset + 24).map(row => ({
          id: row.id, label: row.label, kind: row.kind, category: row.category, ...(terms.length || category ? {tags: row.tags} : {}), ...(terms.length || category ? { path: row.path } : {}),
        })),
        assetCount: assets.length, ...(assets.length > offset + 24 ? { nextOffset: offset + 24 } : {}),
      }, true);
    } catch (e) { return fail(e); }
  });

  registerTool("locked_blocks", {
    title: "Canonical production identity blocks",
    description: "LEGACY / ENGINEERING identity registry. Do not manually create or orchestrate blocks for a native studio_produce commission: the native creative response establishes its identities and studio_control(action:'references') generates their images. This registry is for explicit engineering work and legacy productions. A native identity block also records its visual authority, reference role and representation; narrative `critical` does not imply a reference dependency. The first accepted original reference moves it from original-unestablished to original-established while preserving the original design intent for audit. Riverfield's Locked Block Protocol registry: STYLE, CHARACTER, SETTING, PROP, VOICE and CAMERA identity text, transcribed from the actual production assets. Call list before writing a production episode so you know which identities exist and which are stale or unapproved. analyze starts an asynchronous identity-transcription job and returns immediately with a job_id: the native observer takes tens of seconds per image, so poll action:'job' with that jobId until status is succeeded/partial/failed. Never retry the analyze call while a job is running; use its id or request_id. A pure-T2V run_app on an existing production initializes missing blocks automatically in the background (the job progress says 'Preparing locked identity blocks'), so you normally do not need to analyze manually. The result is a draft until a human approves it. Use draft for an original production with no usable image, edit to correct a description, approve/unlock/archive to manage the canonical state, and preview to see exactly what Riverfield will inject. Riverfield always re-injects the registry's bytes after your rewrite when values.production_id is set: write only the scene action, dialogue and sound, never copy or paraphrase a block.",
    inputSchema: {
      productionId: z.string(),
      action: z.enum(["list", "analyze", "job", "cancel", "draft", "edit", "approve", "unlock", "archive", "preview"]),
      blockId: z.string().max(160).optional(),
      jobId: z.string().max(160).optional().describe("analysis job id returned by action:'analyze' or action:'job'"),
      job_id: z.string().max(160).optional().describe("alias for jobId, as returned by action:'analyze'"),
      assetIds: z.array(z.string().max(160)).max(24).optional(),
      assetQuery: z.string().max(160).optional().describe("case-insensitive words matched against asset labels, ids and tags"),
      kind: z.enum(["STYLE", "CHARACTER", "SETTING", "PROP", "VOICE", "CAMERA"]).optional(),
      label: z.string().max(160).optional(),
      key: z.string().max(64).optional(),
      text: z.string().max(2400).optional().describe("canonical description; do not paste an LLM invention when assets exist"),
      aliases: z.array(z.string().max(80)).max(40).optional(),
      variantOf: z.string().max(160).optional().describe("base block id for an intentional variant; the base is never modified"),
      isDefault: z.boolean().optional(),
      prompt: z.string().max(12000).optional().describe("preview only: the variable draft to compose"),
      seconds: z.number().positive().max(150).optional(),
      identities: z.record(z.string(), z.any()).optional().describe("preview only: {characters, setting, props, voices, camera, style, variants}"),
      model: z.string().max(160).optional().describe("installed observer model id for analysis"),
      force: z.boolean().optional().describe("re-analyse even when the asset hash and analysis version are unchanged"),
      request_id: z.string().max(200).optional(),
    },
  }, async ({ productionId, action, blockId, jobId: jobIdValue, job_id, assetIds, assetQuery, kind, label, key, text: blockText, aliases, variantOf, isDefault, prompt, seconds, identities, model, force, request_id }) => {
    const jobId = jobIdValue ?? job_id;
    try {
      const base = `/api/productions/${encodeURIComponent(productionId)}/locked-blocks`;
      const json = { "content-type": "application/json", "x-riverfield-actor": "agent" } as Record<string, string>;
      if (action === "list") return text(await call(base));
      if (action === "analyze") {
        const job = await call(`${base}/analysis-jobs`, { method: "POST", headers: json,
          body: JSON.stringify({ ...(assetIds ? { assetIds } : {}), ...(assetQuery ? { assetQuery } : {}), ...(kind ? { kind } : {}),
            ...(blockId ? { blockId } : {}),
            ...(model ? { model } : {}), ...(force ? { force } : {}), ...(request_id ? { requestKey: request_id } : {}) }) });
        return text({ job_id: job.id, jobId: job.id, status: job.status, progress: job.progress, total: job.progress?.total,
          poll: { tool: "locked_blocks", action: "job", jobId: job.id } });
      }
      if (action === "job" || action === "cancel") {
        if (!jobId) throw new InputError(`${action} needs jobId`);
        const job = await call(`${base}/analysis-jobs/${encodeURIComponent(jobId)}${action === "cancel" ? "/cancel" : ""}`,
          action === "cancel" ? { method: "POST", headers: json, body: "{}" } : undefined);
        return text(job);
      }
      if (action === "preview") return text(await call(`${base}/preview`, { method: "POST", headers: json,
        body: JSON.stringify({ prompt, ...(seconds ? { seconds } : {}), ...(identities ? { identities } : {}) }) }));
      if (action === "draft") {
        if (!kind || !label || !blockText) throw new InputError("draft needs kind, label and text");
        return text(await call(base, { method: "POST", headers: json, body: JSON.stringify({ kind, label, text: blockText,
          ...(key ? { key } : {}), ...(aliases ? { aliases } : {}), ...(variantOf ? { variantOf } : {}), ...(isDefault ? { isDefault } : {}) }) }));
      }
      if (!blockId) throw new InputError(`${action} needs blockId`);
      if (action === "edit") return text(await call(`${base}/${encodeURIComponent(blockId)}`, { method: "PATCH", headers: json,
        body: JSON.stringify({ ...(label ? { label } : {}), ...(blockText ? { text: blockText } : {}), ...(aliases ? { aliases } : {}), ...(isDefault === undefined ? {} : { isDefault }) }) }));
      return text(await call(`${base}/${encodeURIComponent(blockId)}/${action}`, { method: "POST", headers: json, body: "{}" }));
    } catch (e) { return fail(e); }
  });

  registerTool("list_productions", {
    title: "List productions",
    description: "List persistent Production Engine universes. Read-only; canonical approvals are not exposed through MCP.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    try { return text(await call("/api/productions")); } catch (e) { return fail(e); }
  });

  registerTool("create_production", {
    title: "Create a production",
    description: "Create a draft production universe (series or film). This is organizational, not a canonical approval. Use create_season, create_episode and create_scene next.",
    inputSchema: {
      id: z.string().optional().describe("stable lowercase slug; derived from the title when omitted"),
      title: z.string().min(1),
      logline: z.string().optional(),
      description: z.string().optional(),
      style: z.string().optional(),
    },
  }, async (args) => {
    try {
      return text(await call("/api/productions", { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(args) }));
    } catch (e) { return fail(e); }
  });

  registerTool("get_production", {
    title: "Read a production summary",
    description: "Read production identity, revision and record counts. Use production_scope for hierarchy and references, get_scene_context for continuity, or includeSnapshot only for an explicit full export.",
    inputSchema: { productionId: z.string(), includeSnapshot: z.boolean().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, includeSnapshot }) => {
    try {
      const snapshot = await call(`/api/productions/${encodeURIComponent(productionId)}`);
      if (includeSnapshot === true) return text(snapshot, true);
      const { id, title, status, logline } = snapshot.production;
      const fields = ["seasons", "episodes", "scenes", "assets", "candidates", "observations", "continuityReviews", "productionRuns"];
      const counts = Object.fromEntries(fields.map(field => [field, Object.keys(snapshot[field] ?? {}).length]));
      return text({
        production: { id, title, status, logline: typeof logline === "string" ? logline.slice(0, 500) : logline },
        revision: snapshot.revision, counts,
        guidance: "Use production_scope for IDs and reference paths, and get_scene_context for canonical continuity.",
      }, true);
    } catch (e) { return fail(e); }
  });

  registerTool("create_season", {
    title: "Create a season",
    description: "Create a season inside a production. No canonical content is approved.",
    inputSchema: { productionId: z.string(), number: z.number().int().positive(), title: z.string().min(1), id: z.string().optional() },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/seasons`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("create_episode", {
    title: "Create an episode",
    description: "Create a draft episode inside a season. No canonical content is approved.",
    inputSchema: { productionId: z.string(), seasonId: z.string(), number: z.number().int().positive(), title: z.string().min(1), status: z.enum(["draft", "active", "archived"]).optional(), id: z.string().optional() },
  }, async ({ productionId, ...body }) => {
    try {
      const snapshot = await call(`/api/productions/${encodeURIComponent(productionId)}/episodes`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) });
      const entries = Object.values((snapshot.episodes || {}) as Record<string, Any>);
      const entity = entries.find(row => body.id ? row.id === body.id : row.number === body.number && row.title === body.title && row.seasonId === body.seasonId);
      return text({ productionId, episode: entity || null });
    } catch (e) { return fail(e); }
  });

  registerTool("create_scene", {
    title: "Create a scene",
    description: "Create a draft scene inside an episode. Candidates and decisions are separate.",
    inputSchema: {
      productionId: z.string(), episodeId: z.string(), number: z.number().int().positive(), title: z.string().min(1),
      characterIds: z.array(z.string()).optional(), locationIds: z.array(z.string()).optional(), summary: z.string().optional(), id: z.string().optional(),
    },
  }, async ({ productionId, ...body }) => {
    try {
      const snapshot = await call(`/api/productions/${encodeURIComponent(productionId)}/scenes`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) });
      const entries = Object.values((snapshot.scenes || {}) as Record<string, Any>);
      const entity = entries.find(row => body.id ? row.id === body.id : row.number === body.number && row.title === body.title && row.episodeId === body.episodeId);
      return text({ productionId, scene: entity || null });
    } catch (e) { return fail(e); }
  });

  registerTool("get_scene_context", {
    title: "Get canonical scene context",
    description: "Return typed, bounded Identity/State/Episodic/Narrative memory and recent canonical scenes. This is independent of the chosen writer or video engine.",
    inputSchema: {
      productionId: z.string(), sceneId: z.string().optional(), characterIds: z.array(z.string()).optional(),
      locationIds: z.array(z.string()).optional(), threadIds: z.array(z.string()).optional(),
      recentScenes: z.number().int().min(0).max(20).optional(), maxChars: z.number().int().min(500).max(64000).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, ...query }) => {
    try {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, Array.isArray(value) ? value.join(",") : String(value));
      return text(await call(`/api/productions/${encodeURIComponent(productionId)}/context?${params}`));
    } catch (e) { return fail(e); }
  });

  registerTool("register_candidate", {
    title: "Register an immutable candidate",
    description: "Index a succeeded history run as an immutable render candidate. Outputs stay in history; nothing is copied. Bindings use final-output frame ranges and can cover several scenes. Returns the exact candidate_id and binding IDs to use with analyze_scene. No scene obtains canonical status automatically.",
    inputSchema: {
      productionId: z.string(), runId: z.string().describe("succeeded history run id"),
      label: z.string().optional(), prompt: z.string().optional(), id: z.string().optional(),
      bindings: z.array(z.object({
        sceneId: z.string(), segmentIndex: z.number().int().min(0),
        timelineStartFrame: z.number().int().min(0), timelineEndFrame: z.number().int().min(1),
        sourceStartFrame: z.number().int().min(0).optional(), sourceEndFrame: z.number().int().min(0).optional(),
        fps: z.number().positive().optional(), outputHash: z.string().optional(), id: z.string().optional(),
      })).min(1),
    },
  }, async ({ productionId, ...body }) => {
    try {
      const id = body.id ?? randomUUID();
      const snapshot = await call(`/api/productions/${encodeURIComponent(productionId)}/candidates`, {
        method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" },
        body: JSON.stringify({ ...body, id }),
      });
      const candidate = snapshot.candidates?.[id];
      if (!candidate) throw Error("Riverfield returned no exact candidate receipt. Read the saved production before retrying.");
      return text({
        productionId, revision: snapshot.revision, candidate_id: candidate.id, run_id: candidate.sourceRunId,
        label: candidate.label, bindings: candidate.bindings,
      }, true);
    } catch (e) { return fail(e); }
  });

  registerTool("record_scene_observation", {
    title: "Record an observation",
    description: "Record observed evidence or a human note against a scene/candidate. An observation is never canonical by itself; it can be referenced by a later proposal.",
    inputSchema: {
      productionId: z.string(), sceneId: z.string(), candidateId: z.string().optional(), runId: z.string().optional(),
      text: z.string().min(1), evidence: z.array(z.object({ type: z.string(), path: z.string(), startFrame: z.number().int().optional(), endFrame: z.number().int().optional() })).optional(),
      id: z.string().optional(),
    },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/observations`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("propose_canonical_changes", {
    title: "Propose canonical changes",
    description: "Create a proposed scene decision and/or Identity/State/Episodic/Narrative facts. This is only a proposal: it cannot approve itself. A human must run the interactive approval CLI. Expected revision, exact candidate, scene and changes are fingerprinted.",
    inputSchema: {
      productionId: z.string(),
      title: z.string().optional(), note: z.string().optional(), expectedRevision: z.number().int().min(0).optional(), id: z.string().optional(),
      sceneDecision: z.object({ sceneId: z.string(), candidateId: z.string(), decision: z.enum(["canon", "alternate", "reject"]), bindingIds: z.array(z.string()).optional() }).optional(),
      changes: z.array(z.object({
        op: z.enum(["add", "update"]), category: z.enum(["identity", "state", "episodic", "narrative"]),
        factId: z.string().optional(), text: z.string().min(1), subjectIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(), data: z.any().optional(), sceneId: z.string().optional(),
        phase: z.enum(["opening", "closing", "global"]).optional(),
        provenance: z.record(z.string(), z.any()).optional(),
      })).optional(),
    },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/proposals`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("render_production", {
    title: "Render Production from a preview",
    description: "Promote a succeeded H3 Director Build & Test preview to a new Production generation. The preview's exact creative payload (timeline, prompts, references, seed, checkpoint, sampler, steps, aspect) is preserved; only rendering parameters change (default 0.3 MP and RelayVSR x2, with off/x4 optional). Both outputs stay in history and are linked. This is a new generation, NOT a pixel-identical reconstruction of the preview.",
    inputSchema: {
      id: z.string().describe("history entry id of the succeeded preview"),
      steps: z.number().int().min(1).optional().describe("Optional sampling steps supported by the selected app"),
      production_megapixels: z.number().min(0.1).max(16).optional().describe("Generation resolution in MP. Defaults to the app’s Production preset."),
      production_upscale: z.enum(["off", "x2", "x4"]).optional().describe("RelayVSR factor; 'off' disables upscaling"),
      production_upscale_detail: z.number().min(0).max(1).optional().describe("RelayVSR decoder detail, when upscaling"),
      request_id: z.string().max(200).optional().describe("optional durable idempotency key"),
    },
  }, async ({ id, steps, production_megapixels, production_upscale, production_upscale_detail, request_id }) => {
    try {
      const body: Any = {};
      if (steps !== undefined) body.steps = steps;
      if (production_megapixels !== undefined) body.production_megapixels = production_megapixels;
      if (production_upscale !== undefined) body.production_upscale = production_upscale === "off" ? "" : production_upscale;
      if (production_upscale_detail !== undefined) body.production_upscale_detail = production_upscale_detail;
      if (request_id) body.request_id = request_id;
      const entry = await call(`/api/history/${encodeURIComponent(id)}/production`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) });
      return text({ id: entry.id, app: entry.app, status: entry.status, created: entry.created,
        preview: entry.preview ?? id, render: entry.render ?? null, lineage: entry.lineage ?? null });
    } catch (e) { return fail(e); }
  });

  registerTool("job", {
    title: "Job status",
    description: "One run: status, progress, queue position, and the outputs already written (with absolute paths). Accepts the history id run_app returned, the request_id the run was submitted with, or a production asset / assembly / studio id (resolved through the Library).",
    inputSchema: { id: z.string().optional().describe("history entry id returned by run_app, or a production asset/assembly/studio id"),
      request_id: z.string().max(200).optional().describe("the idempotency key it was submitted with, when the id was not kept") },
  }, async ({ id, request_id }) => {
    let runId = id;
    try {
      runId = id ?? (request_id ? await runForRequest(request_id) : undefined);
      if (!runId) throw new InputError("Pass the run id run_app returned, or its request_id.");
      const e = await call(`/api/history/${encodeURIComponent(runId)}`);
      const v = local(e);
      let referenceAsset: Any | undefined;
      const assetId = Array.isArray(v.production_assets) ? v.production_assets[0]?.id : undefined;
      if (assetId) {
        try { const ref: Any = await call(`/api/library/media/${encodeURIComponent(assetId)}`); referenceAsset = ref?.asset; } catch { /* lineage unavailable */ }
      }
      return text({ id: v.id, app: v.app, status: v.status, error: v.error ?? null,
        progress: v.progress ?? null, queue: v.queue ?? null,
        render: v.render ?? null, lineage: v.lineage ?? null,
        ...(v.timings ? { timings: v.timings } : {}),
        ...(v.production_assets ? { production_assets: v.production_assets } : {}),
        ...(v.asset_registration_error ? { asset_registration_error: v.asset_registration_error } : {}),
        ...(String(v.app ?? "").startsWith("h3-image") ? {
          reference_prompt: v.values?.prompt ?? v.render?.referencePrompt ?? null,
          reference_parameters: v.values ?? null,
          ...(referenceAsset ? { reference_asset: referenceAsset } : {}),
        } : {}),
        outputs: v.outputs.map((o: Any) => ({ type: o.type, path: o.path, url: o.url, file: o.file })) });
    } catch (e) {
      // An assembly or asset id is not a History id. Resolve it through the Library instead of
      // pretending the delivered media does not exist.
      if ((e as Any)?.status === 404 && runId) {
        try {
          const ref: Any = await call(`/api/library/media/${encodeURIComponent(runId)}`);
          if (ref?.found) {
            const delivery = ref.delivery ?? ref.studio?.delivery ?? null;
            const asset = ref.asset ?? null;
            return text({ id: runId, resolved_as: ref.kind, productionId: ref.productionId, productionTitle: ref.productionTitle ?? null,
              status: ref.kind === "candidate" ? "succeeded" : delivery ? "succeeded" : (ref.studio?.status ?? "unknown"),
              delivery, asset,
              outputs: asset ? [{ type: asset.kind, path: asset.path, url: delivery?.video?.url ?? null, file: String(asset.path ?? "").split("/").at(-1) }] : [] }, true);
          }
        } catch { /* fall through to the unknown-run message */ }
      }
      return unknownRun(e, runId ?? "(none)");
    }
  });

  registerTool("wait_job", {
    title: "Wait for a job",
    description: "Poll a run until it finishes and return its outputs with absolute paths. By default it waits until the job actually finishes, however long that takes (an inference may run for hours); pass timeout_s only to bound a deliberately short poll. The first pure-T2V run on an existing production can spend several minutes initializing canonical identity blocks before the render starts. The job progress node says which stage is running.",
    inputSchema: {
      id: z.string().optional().describe("history entry id returned by run_app"),
      request_id: z.string().max(200).optional().describe("the idempotency key it was submitted with, when the id was not kept"),
      timeout_s: z.number().int().min(5).max(604800).optional().describe("optional bound in seconds; omitted means no deadline, wait for the real end"),
      poll_s: z.number().min(1).max(30).optional().describe("seconds between checks (default 3)"),
    },
  }, async ({ id, request_id, timeout_s, poll_s },extra) => {
    const deadline = timeout_s === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeout_s * 1000;
    const every = (poll_s ?? 3) * 1000;
    let runId = id;
    try {
      runId = id ?? (request_id ? await runForRequest(request_id) : undefined);
      if (!runId) throw new InputError("Pass the run id run_app returned, or its request_id.");
      for (;;) {
        extra.signal.throwIfAborted();
        const e = await call(`/api/history/${encodeURIComponent(runId)}`,{signal:extra.signal});
        if (DONE.has(e.status)) {
          const v = local(e);
          return text({ id: v.id, app: v.app, status: v.status, error: v.error ?? null,
            seconds: v.seconds ?? null,
            render: v.render ?? null, lineage: v.lineage ?? null,
            ...(v.production_assets ? { production_assets: v.production_assets } : {}),
            ...(v.asset_registration_error ? { asset_registration_error: v.asset_registration_error } : {}),
            outputs: v.outputs.map((o: Any) => ({ type: o.type, path: o.path, file: o.file })) });
        }
        if (Date.now() > deadline) {
          return text({ id, status: e.status, timed_out: true,
            note: "still running; call wait_job again or job to poll" });
        }
        await new Promise((r) => setTimeout(r, every));
      }
    } catch (e) { return unknownRun(e, runId ?? "(none)"); }
  });

  registerTool("review_run", {
    title: "Review a finished render",
    description: "LEGACY REVIEW TOOL — native Studio commissions use technical candidate registration and validation only, with no artistic review/repair loop. Do not run this to orchestrate a native commission. For explicit engineering runs: the review contract for one finished run. Quick by default and systematic: playback, identity drift, wardrobe/set, audio and lip sync, checked on three sampled frames. It also returns the exact locked-block versions used and the checks that were not performed. When the run is production-scoped it starts the native observer (with ASR and comparison; auto falls back to Riverfield's observer) and returns QA evidence, or an explicit list of checks that are still missing. Pass qa:'off' only when the user explicitly does not want post-generation QA. Extract every returned timestamp with media (operation frame) and inspect it before reporting; never claim a check you did not perform.",
    inputSchema: { id: z.string().describe("history entry id returned by run_app"),
      request_id: z.string().max(200).optional().describe("the idempotency key, when the id was not kept"),
      depth: z.enum(["quick","deep"]).optional().describe("quick (default) or deep when the user asks for it"),
      qa: z.enum(["auto","off"]).optional().describe("auto starts native post-generation QA when the run is production-scoped") },
  }, async ({ id, request_id, depth, qa = "auto" }) => {
    let runId = id;
    try {
      runId = id ?? (request_id ? await runForRequest(request_id) : undefined);
      if (!runId) throw new InputError("Pass the run id run_app returned, or its request_id.");
      const v = local(await call(`/api/history/${encodeURIComponent(runId)}`));
      const outputs = v.outputs.map((o: Any) => ({ type: o.type, path: o.path }));
      const probes: Any[] = [];
      let seconds: number | undefined;
      for (const output of outputs.filter((o: Any) => o.type === "video").slice(0, 2)) {
        try {
          const probe = await call("/api/media", { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ operation: "probe", path: output.path }) });
          probes.push({ path: output.path, ...probe });
          if (seconds === undefined && Number((probe as Any)?.duration) > 0) seconds = Number((probe as Any).duration);
        } catch { /* probe is best effort; the plan still names the files */ }
      }
      const locked = (v.render as Any)?.lockedBlocks;
      const initialization = (v.render as Any)?.lockedBlocksInitialization;
      let qualityAssurance: Any = { status: "off", checksNotPerformed: ["Post-generation QA was explicitly disabled for this review."] };
      if (qa !== "off") {
        qualityAssurance = await call(`/api/history/${encodeURIComponent(runId)}/quality-assurance`);
        if (qualityAssurance?.status === "not_started") {
          qualityAssurance = await call(`/api/history/${encodeURIComponent(runId)}/quality-assurance`, { method: "POST" });
        }
      }
      return text({ id: v.id, app: v.app, status: v.status, render: v.render ?? null, outputs, probes,
        lockedBlocksInitialization: initialization ? { policy: initialization.policy, analyzed: initialization.analyzed, cached: initialization.cached, created: initialization.created, warnings: initialization.warnings, incomplete: initialization.incomplete } : null,
        lockedBlocks: locked ? { protocol: locked.protocol, applied: locked.applied,
          segments: (locked.segments ?? []).map((segment: Any) => ({ index: segment.index, used: segment.used, warnings: segment.warnings, issues: segment.issues,
            promptSha256: segment.promptSha256, promptChars: segment.promptChars, identities: segment.identities, pacing: segment.pacing })),
          style: locked.style ?? null, warnings: locked.warnings, missing: locked.missing, unapproved: locked.unapproved } : null,
        qualityAssurance,
        checksNotPerformed: [
          ...(!locked ? ["Locked block composition was not recorded for this run."] : []),
          ...(qualityAssurance?.checksNotPerformed ?? []),
          "Pixel-level identity, wardrobe, prop and voice checks require the observation evidence returned here or a human frame inspection.",
        ],
        ...reviewPlan({ seconds, depth }) });
    } catch (e) { return unknownRun(e, runId ?? "(none)"); }
  });

  registerTool("get_run_qa", {
    title: "Read post-generation QA for a finished run",
    description: "Poll the run's native observer QA. It returns pass/warn/fail/incomplete only from real evidence: visual identity, prop and style checks, the ASR transcript and dialogue alignment, timing and comparison findings. missingChecks lists every check that was not performed; an incomplete run is never a pass. Call again after get_observation_job reports the job finished. Never claim a check this tool did not perform.",
    inputSchema: { id: z.string().describe("history entry id returned by run_app"),
      request_id: z.string().max(200).optional().describe("the idempotency key, when the id was not kept") },
  }, async ({ id, request_id }) => {
    let runId = id;
    try {
      runId = id ?? (request_id ? await runForRequest(request_id) : undefined);
      if (!runId) throw new InputError("Pass the run id run_app returned, or its request_id.");
      return text(await call(`/api/history/${encodeURIComponent(runId)}/quality-assurance`));
    } catch (e) { return unknownRun(e, runId ?? "(none)"); }
  });

  registerTool("cancel_job", {
    title: "Cancel a job",
    description: "Ask the backend to stop a run.",
    inputSchema: { id: z.string().describe("history entry id") },
  }, async ({ id }) => {
    try {
      const r = await call(`/api/history/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      return text({ id, canceled: true, entry: r?.status ?? null });
    } catch (e) { return fail(e); }
  });

  registerTool("history", {
    title: "Recent runs",
    description: "The studio's history, newest first: what was run, with what values, and where the files are.",
    inputSchema: {
      app: z.string().optional().describe("only this app"),
      limit: z.number().int().min(1).max(100).optional().describe("how many (default 20)"),
      request_id:z.string().max(200).optional().describe("recover a specific idempotent submission without resubmitting it"),
      include_windows: z.boolean().optional().describe("include each DWD batch's child window/part records (default false)"),
    },
  }, async ({ app, limit,request_id,include_windows }) => {
    try {
      const q = new URLSearchParams();
      if (app) q.set("app", app);
      if(request_id)q.set("request_id",request_id);
      if(include_windows)q.set("windows","1");
      const raw = await call(`/api/history${q.size ? `?${q}` : ""}`);
      const list = (Array.isArray(raw) ? raw : (raw?.entries ?? [])) as Any[];
      const out = list.slice(0, limit ?? 20).map((e) => {
        const v = local(e);
        return { id: v.id, app: v.app, status: v.status, created: v.created, seconds: v.seconds ?? null,
          values: v.values, render: v.render ?? null, lineage: v.lineage ?? null, outputs: v.outputs.map((o: Any) => o.path) };
      });
      return text({ count: out.length, runs: out });
    } catch (e) { return fail(e); }
  });

  registerTool("gpu", {
    title: "GPU and backend status",
    description: "Read-only monitoring: backend warmth, the loaded app, active inference, VRAM, sustained memory pressure (RAM/GTT, with the reasons and whether it lasted), and GPU worker health (ok, warning, danger, quarantined, unconfigured). It probes an already-running worker, never starts a parked one, and never interrupts a running kernel.",
    inputSchema: { device: z.boolean().optional().describe("include VRAM figures (default true; false skips the device probe)") },
  }, async ({ device }) => {
    try {
      return text(await call(`/api/gpu?device=${device === false ? "0" : "1"}`), true);
    } catch (e) { return fail(e); }
  });

  registerTool("comfyui", {
    title: "Inspect, start or restart the ComfyUI worker",
    description: "Control-plane for the local ComfyUI worker on :8189. status reports whether it is running and its port; start wakes a parked worker (the gateway spawns ComfyUI and waits); restart stops and relaunches it, for a render that failed with 'Could not reach ComfyUI' or a page that no longer answers. A worker started by ./start.sh stays resident until ./stop.sh; only an explicit restart parks it. Never runs a generation.",
    inputSchema: { action: z.enum(["status", "start", "restart"]).describe("status (default), start, or restart") },
    annotations: { readOnlyHint: false },
  }, async ({ action }) => {
    try {
      if (action === "status") return text(await call("/api/gpu/workspace"), true);
      return text(await call(action === "restart" ? "/api/gpu/restart" : "/api/gpu/wake", {
        method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: "{}",
      }), true);
    } catch (e) { return fail(e); }
  });

  registerTool("examples", {
    title: "Lab examples",
    description: "The example each app ships with: the values and input files that made it. Use it as a working starting point for run_app.",
    inputSchema: { app: z.string().describe("app id") },
  }, async ({ app }) => {
    try {
      const a = await manifest(app,base);
      if (!a.example) return text({ app, example: null, note: "this app has no example" });
      return text({
        app, values: a.example.values,
        inputs: (a.example.inputs ?? []).map((i: Any) => ({ id: i.id, file: i.full || i.src })),
        note: "paths are relative to web/; pass them to run_app.files as absolute: " + join(ROOT, "web"),
      });
    } catch (e) { return fail(e); }
  });

  registerTool("list_observer_models", {
    title: "List installed observer models",
    description: "Discover the observer checkpoints installed under ComfyUI text_encoders, their exact filenames, CLIPLoader recipe, quantization and proven input modalities. Read-only; it does not load weights or start inference.",
    annotations: { readOnlyHint: true },
  }, async () => {
    try { return text(await call("/api/observer-models")); } catch (e) { return fail(e); }
  });

  registerTool("list_observer_profiles", {
    title: "List observer profiles",
    description: "List the Fast, Detailed, Senior and Experimental Audiovisual observer profiles. Profiles supply defaults; custom model selection and inference controls remain available. This tool is read-only.",
    annotations: { readOnlyHint: true },
  }, async () => {
    try { return text(await call("/api/observer-profiles")); } catch (e) { return fail(e); }
  });

  registerTool("list_production_runs", {
    title: "List production runs",
    description: "List durable production runs with their plan, stage, budget, jobs, candidates, provisional facts and human decisions. Read-only; no inference.",
    inputSchema: { productionId: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs`)); } catch (e) { return fail(e); }
  });

  registerTool("plan_production_run", {
    title: "Plan a production run",
    description: "Create an editable scene plan from a natural-language brief using existing production context and trusted assets. Planning creates no scenes, candidates or inference.",
    inputSchema: { productionId: z.string(), brief: z.string().min(1), sceneCount: z.number().int().min(1).max(8).optional(), profile: z.enum(["build", "production"]).optional(), seasonId: z.string().optional(), episodeId: z.string().optional(), selectedApp: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs/plan`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("create_production_run", {
    title: "Create a prepared production run",
    description: "Persist a prepared run from a plan or brief. It does not start rendering or inference. A human must later authorize the run and every human approval boundary.",
    inputSchema: { productionId: z.string(), title: z.string().min(1), brief: z.string().optional(), runId: z.string().optional(), budget: z.record(z.string(), z.any()).optional(), plan: z.record(z.string(), z.any()).optional(), commandKey: z.string().optional() },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("get_production_run", {
    title: "Read a production run",
    description: "Read one durable run: scope, plan, budget ledger, stage, persisted job ids, candidates, observation revisions, reviews, provisional state, decisions and errors.",
    inputSchema: { productionId: z.string(), runId: z.string(), request_id:z.string().max(200).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, runId, request_id }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs/${encodeURIComponent(runId)}${request_id?"?requestKey="+encodeURIComponent(request_id):""}`)); } catch (e) { return fail(e); }
  });

  registerTool("prepare_production_render", {
    title:"Prepare the current production scene with the BlackRiver local writer",
    description:"Prepare and return the final prompts for the current scene revision, including its references and approved continuity. Pass preparationId to the background render after review. This tool only writes prompts.",
    inputSchema:{productionId:z.string(),runId:z.string(),writer:localWriter.optional()},
  },async ({productionId,runId,writer})=>{
    try{return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs/${encodeURIComponent(runId)}/prepare-workspace`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({writer})}));}
    catch(e){return fail(e);}
  });

  registerTool("control_production_run", {
    title: "Start, pause, resume or cancel a production run",
    description: "Durable run controls. A fresh scene uses the native ComfyUI enhancer by default. A supplied preparation_id reuses its saved prompts. Resuming an existing job keeps its original prompts.",
    inputSchema: { productionId: z.string(), runId: z.string(), action: z.enum(["start", "pause", "resume", "cancel"]), background:z.boolean().optional(), request_id:z.string().max(200).optional(), preparation_id:z.string().uuid().optional(), use_riverfield_enhancer:z.boolean().optional(), workspace_observation_mode:z.enum(["defer", "local"]).optional(), workspace_observer:z.unknown().optional() },
  }, async ({ productionId, runId, action, ...params }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs/${encodeURIComponent(runId)}/${action}`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify({ ...params, use_riverfield_enhancer: params.use_riverfield_enhancer ?? true }) })); } catch (e) { return fail(e); }
  });

  registerTool("decide_production_run_scene", {
    title: "Record a production run decision",
    description: "Record explicit human review for a run scene. Approval advances the run plan; it does not canonize a candidate. Rejection/replacement invalidates downstream provisional assumptions without deleting media.",
    inputSchema: { productionId: z.string(), runId: z.string(), sceneId: z.string(), decision: z.enum(["approved", "rejected", "replace", "reuse"]), note: z.string().optional() },
  }, async ({ productionId, runId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/runs/${encodeURIComponent(runId)}/decide`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("list_continuity_reviews", {
    title: "List continuity reviews",
    description: "Immutable, non-canonical continuity reviews for a production, linked to exact observations, scene bindings and candidates. Read-only.",
    inputSchema: { productionId: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/continuity-reviews`)); } catch (e) { return fail(e); }
  });

  registerTool("get_continuity_review", {
    title: "Read a continuity review",
    description: "One immutable continuity review with reviewer configuration, evidence references, states, findings and limitations. Read-only.",
    inputSchema: { productionId: z.string(), reviewId: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, reviewId }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/continuity-reviews/${encodeURIComponent(reviewId)}`)); } catch (e) { return fail(e); }
  });

  registerTool("prepare_continuity_review", {
    title: "Prepare a continuity review",
    description: "Record an immutable prepared (or completed) continuity review from existing observations. This never launches inference, changes candidates, canonizes, or regenerates media. Pass the exact observation revision and source hash; sceneIds and observations are required.",
    inputSchema: {
      productionId: z.string(),
      id: z.string().optional(),
      seasonId: z.string().optional(),
      episodeId: z.string().optional(),
      sceneIds: z.array(z.string()).min(1),
      bindingIds: z.array(z.string()).optional(),
      candidateIds: z.array(z.string()).optional(),
      observations: z.array(z.object({ observationId: z.string(), sceneId: z.string(), revision: z.number().int().positive(), sourceHash: z.string() })).min(1),
      reviewer: z.object({ model: z.string(), kind: z.enum(["qwen", "deterministic", "human"]), configuration: z.record(z.string(), z.any()).optional() }),
      evidenceReferences: z.array(z.string()).optional(),
      status: z.enum(["prepared", "completed", "superseded", "rejected"]).optional(),
      findings: z.array(z.any()).optional(),
      stateRecords: z.array(z.any()).optional(),
      correctionPlans: z.array(z.any()).optional(),
      limitations: z.array(z.string()).optional(),
    },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/continuity-reviews`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("run_senior_continuity_review", {
    title: "Run one senior continuity review",
    description: "Execute the production-independent senior review using an explicit deterministic baseline. Requires confirm=true. It never retries automatically, never regenerates media, and never approves or canonizes.",
    inputSchema: {
      productionId: z.string(), preparedReviewId: z.string(), baselineReviewId: z.string(),
      maxImages: z.number().int().min(4).max(9).optional(),
      confirm: z.literal(true),
    },
  }, async ({ productionId, ...body }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/continuity-reviews/run-senior`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: JSON.stringify(body) })); } catch (e) { return fail(e); }
  });

  registerTool("get_asset_correction_decisions", {
    title: "Read asset correction decisions",
    description: "Read human decisions on the prepared asset correction batch. A decision never applies metadata automatically. Read-only.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    try { return text(await call("/api/asset-corrections/decisions")); } catch (e) { return fail(e); }
  });

  registerTool("get_asset_audit", {
    title: "Read asset catalogue audit",
    description: "Semantic asset catalogue audit: trusted assets, proposed corrections, review-required assets and the historical P6 reference warning. Proposals do not alter original media or reports. Read-only.",
    inputSchema: { productionId: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId }) => {
    try { return text(await call(`/api/asset-audit`)); } catch (e) { return fail(e); }
  });

  const observationInputSchema = {
    productionId: z.string(), sceneId: z.string(), candidateId: z.string(),
    bindingIds: z.array(z.string()).optional().describe("only these scene bindings; default all bindings for the scene"),
    maxFrames: z.number().int().min(1).max(48).optional().describe("Omit to fit the detected shots, up to 48 extracted frames. An explicit cap is strict."),
    visualFrames: z.number().int().min(1).max(9).optional().describe("Images per visual pass. Long sampled reviews process several passes automatically."),
    sampleIntervalSeconds: z.number().min(0.25).max(30).optional(),
    sceneThreshold: z.number().gt(0).lt(1).optional(),
    includeAudio: z.boolean().optional(), visual: z.boolean().optional(), asr: z.boolean().optional(), comparison: z.boolean().optional(),
    asrModel: z.enum(["qwen3-asr-0.6b", "qwen3-asr-1.7b"]).optional().describe("BlackRiver only. Omit to use its enabled NPU ASR checkpoint."),
    profile: z.enum(["custom", "fast", "detailed", "senior", "experimental-av"]).optional().describe("observer profile; Senior Review reuses an existing observation and evidence"),
    sourceObservationId: z.string().optional().describe("existing observation to review in Senior Review; defaults to the latest structured observation for the scene/candidate"),
    visualModel: z.string().optional().describe("installed observer model id for the independent visual pass; list_observer_models returns ids"),
    comparisonModel: z.string().optional().describe("independent installed observer model id for the comparison pass"),
    nativeVideo: z.boolean().optional().describe("supply an actual scene video through TextGenerateV2 videos; rejected if the visual model lacks video support"),
    nativeAudio: z.boolean().optional().describe("supply actual scene audio through TextGenerateV2 audios; rejected if the visual model lacks audio support"),
    temperature: z.number().min(0.01).max(2).optional(),
    maxOutputTokens: z.number().int().min(1).max(32768).optional(),
    topK: z.number().int().min(0).max(1000).optional(),
    topP: z.number().min(0).max(1).optional(),
    referenceAssetIds: z.array(z.string()).optional().describe("production image assets to compare against identity; not proof of appearance"),
    request_id: z.string().max(200).optional(),
  } as const;

  const observationPayload = (body: Any, observer: "auto" | "native" | "workspace", requestId?: string) => {
    const payload: Any = { ...body, observer };
    delete payload.productionId; delete payload.asrModel;
    const optionKeys = ["maxFrames", "visualFrames", "sampleIntervalSeconds", "sceneThreshold", "includeAudio", "visual", "asr", "comparison", "visualModel", "comparisonModel", "nativeVideo", "nativeAudio", "temperature", "maxOutputTokens", "topK", "topP"] as const;
    if (optionKeys.some((key) => body[key] !== undefined)) {
      payload.options = Object.fromEntries(optionKeys.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
      for (const key of optionKeys) delete payload[key];
    }
    if (requestId) payload.requestKey = requestId;
    delete payload.profile; delete payload.sourceObservationId;
    if (body.profile) payload.profile = body.profile;
    if (body.sourceObservationId) payload.sourceObservationId = body.sourceObservationId;
    if (observer === "native") delete payload.workspace_observer;
    return payload;
  };

  registerTool("analyze_scene", {
    title: "Analyze a scene candidate",
    description: "Start an explicit, evidence-only observation of one immutable candidate and one scene binding set. observer:'auto' uses the BlackRiver workspace when it can do the requested visual/ASR work, otherwise it falls back to Riverfield's installed observer and Whisper Turbo; observer:'native' always uses the native path. If the desktop reports no ready BlackRiver model, call analyze_scene_native instead of skipping quality assurance. It does not approve or canonize anything.",
    inputSchema: { ...observationInputSchema, observer: z.enum(["auto", "native", "workspace"]).optional().describe("auto (fallback when the workspace observer is incomplete), native (force Riverfield's observer), workspace (require the desktop model)"),
      workspace_observer: z.unknown().optional().describe("Local BlackRiver runtime routing supplied by the desktop integration.") },
  }, async ({ productionId, request_id, ...body }) => {
    try {
      return text(await call(`/api/productions/${encodeURIComponent(productionId)}/observation-jobs`, { method: "POST",
        headers: { "content-type": "application/json", "x-riverfield-actor": "agent" },
        body: JSON.stringify(observationPayload(body, body.observer ?? "auto", request_id)) }));
    } catch (e) { return fail(e); }
  });

  registerTool("analyze_scene_native", {
    title: "Analyze a scene with Riverfield's native observer",
    description: "The explicit fallback when BlackRiver's local observer model is not ready. Runs Riverfield's installed multimodal observer and Whisper Turbo on the local ComfyUI backend against the same immutable candidate and cached FFmpeg evidence. Use this instead of abandoning QA: it needs no BlackRiver model selection. It does not approve or canonize anything.",
    inputSchema: observationInputSchema,
  }, async ({ productionId, request_id, ...body }) => {
    try {
      delete (body as Any).workspace_observer;
      return text(await call(`/api/productions/${encodeURIComponent(productionId)}/observation-jobs`, { method: "POST",
        headers: { "content-type": "application/json", "x-riverfield-actor": "agent" },
        body: JSON.stringify(observationPayload(body, "native", request_id)) }));
    } catch (e) { return fail(e); }
  });

  registerTool("find_observation_job", {
    title: "Recover a previously submitted observation",
    description: "Read the observation receipt for one exact request key without submitting a job.",
    inputSchema: {productionId:z.string(), request_id:z.string().min(1).max(200)},
    annotations:{readOnlyHint:true},
  }, async ({productionId,request_id}) => {
    try {
      const result=await call(`/api/productions/${encodeURIComponent(productionId)}/observation-jobs?requestKey=${encodeURIComponent(request_id)}`);
      return text({runs:result.jobs||[]});
    } catch(e) { return fail(e); }
  });

  registerTool("get_observation_job", {
    title: "Observation job status",
    description: "Read a durable observation job: stage, percent, failures, evidence directory and the observation id once recorded.",
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ id }) => {
    try { return text(await call(`/api/observation-jobs/${encodeURIComponent(id)}`)); } catch (e) { return fail(e); }
  });

  registerTool("cancel_observation_job", {
    title: "Cancel an observation",
    description: "Cancel a running observation. Already extracted evidence is retained and the candidate is untouched.",
    inputSchema: { id: z.string() },
  }, async ({ id }) => {
    try { return text(await call(`/api/observation-jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" })); } catch (e) { return fail(e); }
  });

  registerTool("get_scene_observations", {
    title: "Read scene observations",
    description: "All immutable manual and automated observations for one scene, ordered by revision. Structured reports are never canonical facts.",
    inputSchema: { productionId: z.string(), sceneId: z.string() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, sceneId }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}/observations`)); } catch (e) { return fail(e); }
  });

  registerTool("get_observation_evidence", {
    title: "Read observation evidence",
    description: "Read the exact saved observation job. view=report returns a bounded page of transcript, visual claims or comparison findings plus stages; view=evidence lists frame and audio evidence. Inspect the returned stage statuses before claiming QA.",
    inputSchema: { jobId: z.string(), view: z.enum(["report","evidence"]).default("evidence"), section: z.enum(["dialogue","visual","comparison"]).default("dialogue"), offset: z.number().int().min(0).default(0) },
    annotations: { readOnlyHint: true },
  }, async ({ jobId, view, section, offset }) => {
    try {
      const job = await call(`/api/observation-jobs/${encodeURIComponent(jobId)}`);
      if (!job?.observationId) return text({ job, evidence: [], note: "No structured observation was recorded; inspect the job stages." });
      const observations = await call(`/api/productions/${encodeURIComponent(job.productionId)}/scenes/${encodeURIComponent(job.sceneId)}/observations`);
      const observation = (observations.observations || []).find((item: Any) => item.id === job.observationId);
      const report = observation?.report;
      if (view === "report") {
        const transcript = String(report?.dialogue?.text || "");
        const visual = report?.visual?.claims ?? [];
        const findings = report?.comparison?.findings ?? [];
        const rows = section === "comparison" ? findings : visual;
        const size = section === "dialogue" ? 2400 : 6;
        const total = section === "dialogue" ? transcript.length : rows.length;
        const page = section === "dialogue"
          ? { transcript:transcript.slice(offset,offset+size), source:report?.dialogue?.provider, limitations:report?.dialogue?.limitations }
          : section === "comparison" ? { findings:rows.slice(offset,offset+size), limitations:report?.comparison?.limitations }
            : { claims:rows.slice(offset,offset+size), shots:report?.shots?.length, reviewedShots:report?.evidenceBudget?.reviewedShots };
        return text({ jobId, observationId:job.observationId, section, ...page,
          stages:job.stages?.map((row:Any)=>({ name:row.name,status:row.status,error:row.error })),
          ...(offset+size<total ? { nextOffset:offset+size } : {}),
        }, true);
      }
      return text({ jobId, observationId: job.observationId, evidenceDir: job.evidenceDir,
        evidence: report?.evidence ?? [], shots: report?.shots ?? [], limitations: report?.limitations ?? [] });
    } catch (e) { return fail(e); }
  });

  registerTool("compare_scene", {
    title: "Read the observation comparison",
    description: "Read the comparison already produced by an observation: intended scene, observed evidence, canonical opening context, findings and proposed changes. This does not canonize or approve.",
    inputSchema: { productionId: z.string(), sceneId: z.string(), observationId: z.string().optional() },
    annotations: { readOnlyHint: true },
  }, async ({ productionId, sceneId, observationId }) => {
    try {
      const result = await call(`/api/productions/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}/observations`);
      const list = (result.observations || []).filter((item: Any) => item.report?.comparison);
      const observation = observationId ? list.find((item: Any) => item.id === observationId) : list.at(-1);
      if (!observation) return text({ comparison: null, note: "No comparison has been recorded for this scene yet." });
      return text({ observationId: observation.id, comparison: observation.report.comparison, limitations: observation.report.limitations });
    } catch (e) { return fail(e); }
  });

  registerTool("propose_observed_state_changes", {
    title: "Prepare observed changes",
    description: "Turn the proposed State/Episodic/Narrative changes of a structured observation into a normal canonical proposal. A human must still approve it through the interactive CLI; this tool cannot canonize.",
    inputSchema: { productionId: z.string(), observationId: z.string() },
  }, async ({ productionId, observationId }) => {
    try { return text(await call(`/api/productions/${encodeURIComponent(productionId)}/observations/${encodeURIComponent(observationId)}/propose`, { method: "POST", headers: { "content-type": "application/json", "x-riverfield-actor": "agent" }, body: "{}" })); } catch (e) { return fail(e); }
  });

  registerTool("media",{
    title:"Scoped local media utilities",
    description:"Generic CPU probe/frame/concat/mix. Paths must be existing History media, user Agent uploads, web examples or outputs of this tool. No arbitrary shell/filters. probe returns dimensions/duration/audio; frame extracts one timestamp; concat normalizes and exports H264/AAC MP4; mix combines up to four audio streams. Single-frame inspection is available past 120 seconds (up to 4.2 MP). Concat and mix are bounded to 120 seconds. Outputs are real files reusable by run_app.",
    inputSchema:{operation:z.enum(["probe","frame","concat","mix"]),path:z.string().optional(),paths:z.array(z.string()).max(8).optional(),seconds:z.number().min(0).max(36000).optional(),volumes:z.array(z.number().min(0).max(2)).max(4).optional()},
  },async input=>{try{return text(await call("/api/media",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(input)}));}catch(e){return fail(e);}});

  return server;
}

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
        const response = await fetch(new URL(url, studio), {
          method: req.method, redirect: "error",
          headers: { "x-riverfield-workspace": "1" },
        });
        const body = await response.text();
        res.writeHead(response.status, { "content-type": "application/json" });
        return res.end(body);
      } catch {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "Riverfield could not verify the Workspace worker" }));
      }
    }
    if (!url.startsWith("/mcp")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the MCP endpoint is /mcp" }));
      return;
    }
    const server = build();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });

  http.listen(PORT, HOST, () => {
    console.error(`riverfield mcp: http://${HOST}:${PORT}/mcp  (app: ${BASE})`);
  });
}

if(resolve(process.argv[1]||"")===fileURLToPath(import.meta.url))void main();
