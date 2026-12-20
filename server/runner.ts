import { migrateH3Clip } from "../web/js/h3-text-encoder.js";
import { wireH3TextEncoder } from "./h3-text-encoder.ts";
import { wireHyperFlowAlternative } from "./h3-render-model.ts";
// The waiter: turns form values into a filled workflow using only what app.json says,
// asks the gateway to clear the GPU when the app's models change, and submits with the Comfy SDK.
import { Comfy } from "@comfyorg/sdk";
import type { App, Input } from "./registry.ts";
import { isFileInput, modelKey } from "./registry.ts";
// @ts-ignore Shared browser/server mode resolver.
import {directorConditioningMode,endpointInput,isH3Director} from "../web/js/director-mode.js";
import {validateH3} from "./h3-plan.ts";
import {validatePikaValues} from "./pika-prompt.ts";
import {applyRenderProfile} from "./render-profile.ts";
import {migratePiH3AdapterNames, migratePiH3AdapterNamesInPlace, piH3GraphAudit} from "../web/js/pi-h3.js";
import {InputError} from "./input-error.ts";
export {InputError} from "./input-error.ts";

export type FileValue = { bytes: Uint8Array; name: string; type?: string };
export type Values = Record<string, unknown>;

/** Anything with setInput, so tests can pass a fake instead of the SDK's Workflow. */
export type Settable = {
  setInput(node: string, field: string, value: unknown): unknown;
  /** the raw API graph, when the caller has one (the SDK workflow does) */
  json?: Record<string, unknown>;
};


export function isFileValue(v: unknown): v is FileValue {
  return typeof v === "object" && v !== null && (v as FileValue).bytes instanceof Uint8Array;
}

function coerce(input: Input, raw: unknown): unknown {
  switch (input.type) {
    case "number":
    case "slider":
    case "seed": {
      const n = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(n)) throw new InputError(`${input.id}: expected a number`);
      if (input.min !== undefined && n < input.min) throw new InputError(`${input.id}: must be ≥ ${input.min}`);
      if (input.max !== undefined && n > input.max) throw new InputError(`${input.id}: must be ≤ ${input.max}`);
      return input.type === "seed" ? Math.trunc(n) : n;
    }
    case "toggle":
      return raw === true || raw === "true" || raw === "1" || raw === "on";
    case "select": {
      if (input.multiple) return picks(input, raw);
      const opts = input.options ?? [];
      const hit = opts.find((o) => o.value === raw || String(o.value) === String(raw));
      if (!hit) throw new InputError(`${input.id}: "${String(raw)}" is not one of the options (${opts.map((o) => JSON.stringify(o.value)).join(", ")})`);
      return hit.value;
    }
    default:
      return raw;
  }
}

/** A multiple select's value: the picked option values in the order picked, no repeats. The form sends a JSON list. */
function picks(input: Input, raw: unknown): string[] {
  let list: unknown[];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try { list = JSON.parse(raw); } catch { throw new InputError(`${input.id}: expected a list`); }
    if (!Array.isArray(list)) throw new InputError(`${input.id}: expected a list`);
  } else list = raw === "" || raw === null || raw === undefined ? [] : [raw];
  const out: string[] = [];
  for (const r of list) {
    const hit = (input.options ?? []).find((o) => String(o.value) === String(r));
    if (!hit) throw new InputError(`${input.id}: "${String(r)}" is not one of the options`);
    const v = String(hit.value);
    if (v && !out.includes(v)) out.push(v);
  }
  const max = input.multiple?.max;
  if (max && out.length > max) throw new InputError(`${input.id}: at most ${max}`);
  return out;
}

/** The picks of a multiple select as the one string templates and binds get. */
export function joinPicks(input: Input, list: unknown): string {
  const items = Array.isArray(list) ? list.map(String).filter(Boolean) : [];
  if (!items.length) return "";
  const m = input.multiple ?? {};
  return `${m.prefix ?? ""}${items.join(m.join ?? ", ")}${m.suffix ?? ""}`;
}

/** Values as the workflow gets them: multiple selects joined. */
export function textValues(app: App, values: Values): Values {
  const out: Values = { ...values };
  for (const input of app.inputs) if (input.multiple && values[input.id] !== undefined) out[input.id] = joinPicks(input, values[input.id]);
  return out;
}

/** Fill defaults, coerce types, check required fields. File inputs pass through as FileValue. */
export function resolveValues(app: App, values: Values, { draftPrompt = false } = {}): Values {
  // Resolve manifest defaults first, then apply the declared render profile. Build & Test
  // still forces 0.1 MP/no upscale, and an explicit Production default is honoured for
  // web, MCP and Agent calls. Apps with a null/default-less render_profile stay legacy.
  // Validate an explicitly requested profile against the raw values first, so choices
  // for inputs this app does not expose (for example RelayVSR on a legacy app) are not
  // silently dropped by the defaults pass.
  if(values.render_profile === "build" || values.render_profile === "production") applyRenderProfile(app, values);
  if(app.id==="relayvsr-upscale"){
    values={...values};
    for(const [source,target] of [["unet_name","vae_name"],["vae_name","unet_name"]])if(values[source]!==undefined&&values[target]===undefined){
      const option=app.inputs.find(i=>i.id===source)?.options?.find(o=>o.value===values[source]);
      if(option?.sync?.[target]!==undefined)values[target]=option.sync[target];
    }
  }
  // A legacy payload may still name a pi-H3 1.0 adapter. Migrate only the filenames; this never
  // rewrites History or immutable Production records, which keep their original bytes.
  values = migratePiH3AdapterNames({ ...values }) as Values;
  let out: Values = {};
  for (const input of app.inputs) {
    let v = migrateH3Clip(input, values[input.id]);
    // "" is a choice when a select offers it ("Any" in a builder writes nothing); elsewhere it means "use the default"
    const emptyIsOption = input.type === "select" && (Boolean(input.multiple) || (input.options ?? []).some((o) => o.value === ""));
    const emptyIsValue = input.allow_empty === true;
    if (v === undefined || (v === "" && !emptyIsOption && !emptyIsValue)) v = input.default;
    if (input.type === "seed" && (v === undefined || v === -1 || v === "-1")) {
      v = Math.floor(Math.random() * 2 ** 48);
    }
    if (v === undefined) {
      // a file input is required unless the manifest says otherwise ("required": false):
      // reference slots are optional, a photo to animate is not
      if (input.required || (isFileInput(input) && input.required !== false)) {
        throw new InputError(`${input.id}: required`);
      }
      continue;
    }
    if (isFileInput(input)) {
      if (!isFileValue(v)) throw new InputError(`${input.id}: expected a file`);
      const maxMb = input.limits?.max_mb;
      if (maxMb && v.bytes.byteLength > maxMb * 1e6) throw new InputError(`${input.id}: file is over ${maxMb} MB`);
      out[input.id] = v;
    } else {
      out[input.id] = coerce(input, v);
    }
  }
  for (const [slot,file] of Object.entries(values)) {
    if (app.inputs.some(i=>i.id===slot)) continue;
    const input=endpointInput(app,slot,{...out,...values});
    if (!input) continue;
    if (!isFileValue(file)) throw new InputError(`${slot}: expected an endpoint image file`);
    out[slot]=file;
  }
  out = applyRenderProfile(app, out);
  if (out.render_profile === "build" || out.render_profile === "production") {
    const profileKey = `${out.render_profile}_steps`;
    const profileSteps = out[profileKey];
    // A profile app owns its step count. The profile's own select wins as soon as the
    // caller sent it, because a Director project also persists a generic `steps` value
    // (the graph's original 2) and that used to pin Production at 2 whatever the
    // selector said. An explicit `steps` from an API caller still wins when the
    // profile field itself was not part of the request.
    if (profileSteps !== undefined && (values[profileKey] !== undefined || out.steps === undefined))
      out.steps = profileSteps;
  }
  // The video app exposes a hidden "Use last frame" switch. Derive it from the optional
  // file so the UI only has to show a last-frame dropzone: upload it and it is used,
  // leave it empty and the original first-frame-only graph stays untouched.
  if (app.inputs.some((i) => i.id === "last_frame_enabled")) {
    out.last_frame_enabled = out.last_frame !== undefined;
  }
  // A select option can recommend other form values (a LoRA's trained steps, sampler and
  // sampling mode). Fill only what the caller left unset, so an explicit choice wins.
  for (const input of app.inputs) {
    if (input.type !== "select" || !input.options) continue;
    const chosen = input.options.find((o) => String(o.value) === String(out[input.id]));
    for (const [id, v] of Object.entries(chosen?.sync ?? {})) {
      if (values[id] === undefined) out[id] = v;
    }
  }
  // Pika's auto adapter follows the material bin after the optional file slots are resolved.
  // The UI can keep its empty default and still pick the correct FL2VA/Ref2VA checkpoint pair.
  if((app.id==="pika-studio-director"||app.id==="h3-studio-director-flash")&&out.flex_mode==="auto"){
    out.flex_mode=directorConditioningMode(out);
  }
  if(Object.values(app.graph||{}).some(n=>n.class_type==="RiverFieldH3Planner")&&!out.advanced_timeline_json){
    try {
      if (out.segment_windows) {
        const spec = typeof out.segment_windows === "string" ? JSON.parse(out.segment_windows) : out.segment_windows;
        if (spec && typeof spec === "object") {
          const mode = directorConditioningMode(out);
          if ((mode === "fl2va" || spec.conditioning_mode !== undefined) && spec.conditioning_mode !== mode)
            out.segment_windows = JSON.stringify({...spec, conditioning_mode:mode});
        }
      }
      validateH3(out);
    } catch(e){throw new InputError((e as Error).message);}
  }
  if(app.id==="pika-studio-director"&&!out.advanced_timeline_json&&!draftPrompt)validatePikaValues(out);
  if(app.id==="relayvsr-upscale"){
    const paired=app.inputs.find(i=>i.id==="unet_name")?.options?.find(o=>o.value===out.unet_name)?.sync?.vae_name;
    if(paired!==out.vae_name)throw new InputError("RelayVSR DIT and Flash VAE must use the same upscale factor",[{code:"RELAY_MODEL_PAIR",field:"vae_name",message:`Use ${String(paired)} with ${String(out.unet_name)}`}]);
  }
  return out;
}

export function renderTemplate(template: string, values: Values): string {
  return template
    .replace(/\{([a-z][a-z0-9_]*)\}/g, (_, k: string) => (values[k] === undefined ? "" : String(values[k])))
    .replace(/\s+,/g, ",")
    .replace(/,\s*,+/g, ",")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/,$/, "");
}

/** A value in an option's or preset's `sets`: a string with {placeholders} is filled like a bind template. */
export function setValue(value: unknown, values: Values): unknown {
  return typeof value === "string" && /\{[a-z][a-z0-9_]*\}/.test(value) ? renderTemplate(value, values) : value;
}

/**
 * Apply resolved values and an optional preset to a workflow.
 * `asset` turns a FileValue into whatever the workflow expects (an SDK asset handle).
 */
export function applyInputs(
  app: App,
  values: Values,
  wf: Settable,
  asset: (f: FileValue) => unknown,
  presetId?: string,
  missingClasses?: ReadonlySet<string>,
): void {
  values = textValues(app, values);
  const dropped = new Set<string>();
  const graph = wf.json as Record<string, any> | undefined;

  // Optional pass-through nodes (the ROCm SLA attention node, for instance) are removed when the
  // backend does not ship their class — a CUDA or XPU machine — or when their toggle is off. The
  // consumers of the node are rewired to the input it was forwarding, then the node is deleted.
  for (const input of app.inputs) {
    if (!input.bypass?.length) continue;
    const v = values[input.id];
    const off = v === false || v === "false" || v === 0 || v === "0" || v === "" || v === undefined || v === null;
    for (const b of input.bypass) {
      const node = graph?.[b.node];
      if (!node) continue;
      const missing = missingClasses?.has(String(node.class_type)) ?? false;
      if (!missing && !off) continue;
      const src = node.inputs?.[b.field];
      if (!Array.isArray(src)) continue;
      for (const other of Object.values(graph ?? {}) as any[]) {
        const ins = other?.inputs;
        if (!ins) continue;
        for (const [k, val] of Object.entries(ins)) {
          if (Array.isArray(val) && val[0] === b.node) ins[k] = src;
        }
      }
      delete graph![b.node];
      dropped.add(b.node);
    }
  }

  for (const input of app.inputs) {
    const v = values[input.id];
    if (v === undefined) {
      // an optional reference slot left empty: cut its edge so its loader never runs
      for (const u of input.unlink ?? []) {
        if (dropped.has(u.node)) continue;
        const node = wf.json?.[u.node] as { inputs?: Record<string, unknown> } | undefined;
        if (node?.inputs) delete node.inputs[u.field];
      }
      continue;
    }
    for (const b of input.bind ?? []) {
      if (dropped.has(b.node)) continue;
      if (b.template) wf.setInput(b.node, b.field, renderTemplate(b.template, values));
      else wf.setInput(b.node, b.field, isFileValue(v) ? asset(v) : v);
    }
    // a select option can carry extra fields (the LoRA that goes with a style, an effect's prompt)
    const chosen = input.type === "select" ? input.options?.find((o) => o.value === v) : undefined;
    for (const s of chosen?.sets ?? []) { if (!dropped.has(s.node)) wf.setInput(s.node, s.field, setValue(s.value, values)); }
  }
  for (const [slot,file] of Object.entries(values)) {
    if (!app.inputs.some(i=>i.id===slot) && endpointInput(app,slot,values) && isFileValue(file)) wf.setInput("rfplan",slot,asset(file));
  }
  if (isH3Director(app)) wf.setInput("rfplan","conditioning_mode",directorConditioningMode(values));
  if (presetId) {
    const preset = (app.presets ?? []).find((p) => p.id === presetId);
    if (!preset) throw new InputError(`preset "${presetId}" does not exist in ${app.id}`);
    for (const s of preset.sets) wf.setInput(s.node, s.field, setValue(s.value, values));
  }
  if (values.prompt_enhancer === false && graph) {
    const controls = new Set(app.inputs.find(input => input.id === "prompt_enhancer")?.bind?.map(binding => binding.node));
    for (const [id, node] of Object.entries(graph)) {
      const selector = node.inputs?.switch;
      if (node.class_type !== "ComfySwitchNode" || !Array.isArray(selector) || selector[1] !== 0 ||
          !controls.has(selector[0]) || graph[selector[0]]?.inputs?.value !== false) continue;
      const source = node.inputs.on_false;
      if (!Array.isArray(source)) continue;
      // Prune the inline writer entirely when native preparation already owns the prompt.
      for (const dependent of Object.values(graph)) for (const [field, value] of Object.entries(dependent.inputs ?? {}))
        if (Array.isArray(value) && value[0] === id && value[1] === 0) dependent.inputs[field] = source;
    }
  }
  if (graph) {
    wireH3TextEncoder(graph);
    wireHyperFlowAlternative(graph);
  }
  pruneGraph(wf, app.outputs.map((o) => o.node));
}

/**
 * Drop every node the app's outputs cannot reach. An optional reference slot that was left empty
 * keeps its loader in the graph otherwise, and ComfyUI validates that loader too (a LoadImage with
 * a placeholder filename fails the whole prompt). Only runs when the caller exposes the raw graph.
 */
export function pruneGraph(wf: Settable, outputs: string[]): void {
  if (!wf.json) return;
  const graph = wf.json as Record<string, { inputs?: Record<string, unknown> }>;
  const seen = new Set<string>();
  const walk = (id: string) => {
    if (seen.has(id) || !graph[id]) return;
    seen.add(id);
    for (const v of Object.values(graph[id].inputs ?? {})) {
      if (Array.isArray(v) && typeof v[0] === "string") walk(v[0] as string);
    }
  };
  for (const id of outputs) walk(id);
  for (const id of Object.keys(graph)) if (!seen.has(id)) delete graph[id];
  if (outputs.some((id) => !graph[id])) throw new InputError(`the workflow lost its output node ${outputs.join(", ")}`);
}

type NodeError = { type?: string; message?: string; details?: string; extra_info?: { input_name?: string; received_value?: unknown } };
type NodeErrors = Record<string, { class_type?: string; errors?: NodeError[] } | NodeError[]>;

/**
 * Turn ComfyUI's validation errors (relayed by the proxy as details.node_errors) into lines a
 * person can act on. When a loader asks for a model file the backend does not have, say which
 * pack to download. Returns null for errors that are not workflow validation errors.
 */
export function explainSubmitError(app: App, e: unknown): string | null {
  const err = e as { code?: string; details?: { node_errors?: NodeErrors } | null; message?: string };
  if (err?.code !== "invalid_workflow") return null;
  const modelFiles = new Set(app.models.map((m) => m.file.split("/").pop()));
  const lines: string[] = [];
  let missingModel = false;
  for (const [node, entry] of Object.entries(err.details?.node_errors ?? {})) {
    const errors = Array.isArray(entry) ? entry : entry.errors ?? [];
    const cls = Array.isArray(entry) ? "" : entry.class_type ?? "";
    for (const x of errors) {
      const received = x.extra_info?.received_value ?? /'([^']+)' not in/.exec(x.details ?? "")?.[1];
      if (x.type === "value_not_in_list" && typeof received === "string" && modelFiles.has(received)) {
        missingModel = true;
        lines.push(`${cls || "node"} (node ${node}): model file ${received} is not on the backend`);
      } else {
        const detail = (x.details ?? "").replace(/ not in \[.*$/s, " is not one of the allowed values");
        lines.push(`${cls || "node"} (node ${node}): ${x.message ?? x.type ?? "invalid"}${detail ? ` (${detail.slice(0, 200)})` : ""}`);
      }
    }
  }
  if (!lines.length) lines.push(err.message ?? "workflow rejected");
  if (missingModel) {
    lines.push(`Download the "${app.pack}" pack first:  modal run infra/modal_app.py::download --pack ${app.pack}`);
  }
  return `ComfyUI rejected the workflow:\n${lines.map((l) => `  ${l}`).join("\n")}`;
}

export type RunnerOptions = {
  /** Gateway in front of comfy-api-proxy, e.g. https://you--riverfield-serve.modal.run */
  baseUrl?: string;
  /** Token the gateway expects; sent by the SDK as a bearer token. */
  token?: string;
  /** Let draft apps run too (default: RIVERFIELD_DRAFTS=1). Drafts have a workflow nobody has run on a GPU yet. */
  allowDrafts?: boolean;
  fetch?: typeof fetch;
};

export class Runner {
  readonly baseUrl: string;
  readonly token?: string;
  readonly allowDrafts: boolean;
  private comfy: Comfy;
  private doFetch: typeof fetch;
  private classCache = new Map<string, boolean>();

  constructor(opts: RunnerOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.COMFY_BASE_URL ?? "").replace(/\/$/, "");
    if (!this.baseUrl) throw new Error("Set COMFY_BASE_URL to the gateway URL");
    this.token = opts.token ?? process.env.RIVERFIELD_TOKEN ?? undefined;
    this.allowDrafts = opts.allowDrafts ?? process.env.RIVERFIELD_DRAFTS === "1";
    process.env.COMFY_BASE_URL = this.baseUrl; // the SDK reads its base URL from the environment
    this.doFetch = opts.fetch ?? fetch;
    this.comfy = new Comfy({ apiKey: this.token, clientInfo: "riverfield", fetch: opts.fetch });
  }

  /** Lightweight reachability check before creating a history entry. */
  async ping(): Promise<void> {
    try {
      await this.doFetch(this.baseUrl, { signal: AbortSignal.timeout(5000) });
    } catch (error) {
      const code = typeof (error as { cause?: { code?: string } })?.cause?.code === "string" ? ` (${(error as { cause: { code: string } }).cause.code})` : "";
      throw new Error(`The media backend at ${new URL(this.baseUrl).origin} is not reachable${code}. Start the local ComfyUI/gateway backend and retry. No run was created.`);
    }
  }

  /**
   * Ask the gateway to make room for this app. It compares the model set with the one
   * loaded last and unloads everything from VRAM when they differ. A backend without the
   * RiverField gateway (a bare comfy-api-proxy, a hosted Comfy API) answers 404 and manages
   * its own memory, so that is not an error.
   */
  async prepare(app: App): Promise<{ freed: boolean; skipped?: boolean }> {
    const res = await this.doFetch(`${this.baseUrl}/riverfield/prepare`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify({ app: app.id, models: modelKey(app) }),
    });
    if (res.status === 404 || res.status === 405) return { freed: false, skipped: true };
    if (!res.ok) throw new Error(`gateway /riverfield/prepare answered ${res.status}`);
    return (await res.json()) as { freed: boolean };
  }

  async workspaceComfy(park: boolean): Promise<Response> {
    const gateway = new URL(this.baseUrl);
    if (gateway.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(gateway.hostname))
      return Response.json({ managed: false });
    return this.doFetch(new URL("/riverfield/workspace-comfy", gateway), {
      method: park ? "POST" : "GET", redirect: "error",
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      signal: AbortSignal.timeout(park ? 30_000 : 6_000),
    });
  }

  /**
   * Start the managed Workspace worker through the gateway and wait for it to answer.
   * The gateway spawns ComfyUI, waits for its port and returns its state; a 404/405 means
   * this backend is not a local gateway, so there is nothing to start.
   */
  async wakeWorkspace(signal?: AbortSignal): Promise<{ managed?: boolean; state?: string; port?: number }> {
    const gateway = new URL(this.baseUrl);
    if (gateway.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(gateway.hostname))
      return { managed: false };
    const res = await this.doFetch(new URL("/riverfield/workspace-comfy/wake", gateway), {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body: "{}",
      signal: AbortSignal.any([AbortSignal.timeout(15 * 60_000), ...(signal ? [signal] : [])]),
    });
    if (res.status === 404 || res.status === 405) return { managed: false };
    if (!res.ok) throw new Error(`gateway wake answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { managed?: boolean; state?: string; port?: number };
  }

  async admitRender(app: string, profile?: string,
    native?: { required_mb: number; components: Record<string, unknown> }): Promise<void> {
    const route = new URL("/riverfield/admission", this.baseUrl);
    route.searchParams.set("app", app);
    if (profile) route.searchParams.set("profile", profile);
    if (native) {
      // Native RiverFlash admission: the independent HIP engine is admitted against its own
      // config-derived estimate (riverFlashNativeMemoryEstimate) — never the legacy ComfyUI H3
      // memory floor. The gateway logs the estimate and its components with the decision.
      route.searchParams.set("native", "1");
      route.searchParams.set("native_required_mb", String(native.required_mb));
      route.searchParams.set("native_components", JSON.stringify(native.components));
    }
    const response = await this.doFetch(route, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      signal: AbortSignal.timeout(200_000),
    });
    if (response.ok) return;
    const body = await response.json().catch(() => ({})) as { code?: string; error?: string };
    throw Object.assign(new Error(body.error || `Render admission unavailable (HTTP ${response.status}).`),
      { code: body.code || "RENDER_ADMISSION_UNAVAILABLE" });
  }

  /** A managed LLM must not be loaded on top of cached media models. No silent 404 fallback. */
  async releaseTextPhase(lease: string): Promise<void> {
    const response = await this.doFetch(`${this.baseUrl}/riverfield/text-complete`, {
      method: "POST", headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      body: JSON.stringify({ text_lease: lease }), signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`ComfyUI did not acknowledge the end of the text phase (HTTP ${response.status}).`);
  }

  async release(signal?:AbortSignal, textLease?: string):Promise<void>{
    const response=await this.doFetch(`${this.baseUrl}/riverfield/release`,{method:"POST",headers:{"content-type":"application/json",...(this.token?{authorization:`Bearer ${this.token}`}:{})},body:JSON.stringify(textLease ? { text_lease: textLease, owner_pid: process.pid } : {}),signal:AbortSignal.any([AbortSignal.timeout(60000),...(signal?[signal]:[])])}).catch(error=>{
      if(signal?.aborted)throw error;
      const code=typeof error?.cause?.code==="string"?` (${error.cause.code})`:"";
      throw new Error(`Cannot contact the media backend at ${new URL(this.baseUrl).origin}${code}. Start or reconnect the Riverfield backend, then retry writing. Memory release was not confirmed; the managed writer was not loaded.`);
    });
    if(!response.ok){let detail=await response.text();try{const body=JSON.parse(detail);detail=String(body.error||body.message||"");}catch{/* Gateway conflicts may be plain text. */}detail=detail.split(this.token||"\0").join("[redacted]").slice(0,500);throw new Error(`Cannot safely release ComfyUI models (${response.status}): ${detail||"update/restart the Riverfield gateway and memory bridge before loading the managed agent"}`);}
    const result=await response.json() as any;if(result.released!==true)throw new Error("ComfyUI did not confirm model release; native model was not loaded");
  }

  /** Public class probe for runtime preflight (optimized profiles, node packs). */
  async supportsNodeClass(cls: string): Promise<boolean> {
    try {
      const res = await this.doFetch(`${this.baseUrl}/object_info/${encodeURIComponent(cls)}`, {
        headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return false;
      const body = await res.json() as Record<string, unknown>;
      return Boolean(body && typeof body === "object" && body[cls]);
    } catch { return false; }
  }

  /** Does the backend ship this node class? Asked once per class, cached for the process. */
  private async hasClass(cls: string): Promise<boolean> {
    const known = this.classCache.get(cls);
    if (known !== undefined) return known;
    try {
      const res = await this.doFetch(`${this.baseUrl}/object_info/${encodeURIComponent(cls)}`, {
        headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      });
      if (!res.ok) return true; // cannot tell: keep the node, submit will explain
      const body = (await res.json()) as Record<string, unknown>;
      const has = Boolean(body && typeof body === "object" && body[cls]);
      this.classCache.set(cls, has);
      return has;
    } catch {
      return true;
    }
  }

  async submit(app: App, rawValues: Values, presetId?: string, verifyGraph?: (graph: App["graph"]) => void,
    verifyRuntime?: () => Promise<void>) {
    if (!app.workflowPath) throw new InputError(`${app.id} has no workflow yet`);
    if (app.status !== "ready" && !this.allowDrafts) {
      throw new InputError(`${app.id} is a draft; set RIVERFIELD_DRAFTS=1 (or pass --draft) to run it anyway`);
    }
    const values = resolveValues(app, rawValues);
    await this.prepare(app);
    await verifyRuntime?.();
    const wf = await this.comfy.workflows.fromFile(app.workflowPath);
    const missing = new Set<string>();
    for (const input of app.inputs) {
      for (const b of input.bypass ?? []) {
        const node = (wf.json as Record<string, any> | undefined)?.[b.node];
        const cls = node ? String(node.class_type) : "";
        if (cls && !missing.has(cls) && !(await this.hasClass(cls))) missing.add(cls);
      }
    }
    // A file input can feed more than one node (for example a director reference
    // plus its optional prompt enhancer). Reuse one lazy asset handle so the same
    // bytes are not uploaded once per binding.
    const assets = new Map<FileValue, ReturnType<typeof this.comfy.assets.fromBytes>>();
    applyInputs(
      app,
      values,
      wf,
      (f) => {
        let asset = assets.get(f);
        if (!asset) {
          asset = this.comfy.assets.fromBytes(f.bytes, { filename: f.name, contentType: f.type || undefined });
          assets.set(f, asset);
        }
        return asset;
      },
      presetId,
      missing,
    );
    // A custom/legacy graph or preset may still point at a pi-H3 1.0 adapter; migrate the final
    // graph (after preset sets) so the run always executes the 1.5 release.
    if (app.id.startsWith("h3-piflow-")) {
      migratePiH3AdapterNamesInPlace(wf.json);
      const audit = piH3GraphAudit(wf.json);
      if (audit.issues.length)
        throw new InputError(`pi-H3 1.5 workflow check failed: ${audit.issues.join("; ")}`,
          audit.issues.map((message: string) => ({ code: "PI_H3_ADAPTER", field: "steps", message })));
    }
    verifyGraph?.(wf.json as App["graph"]);
    return this.comfy.submit(wf);
  }

  /**
   * Submit a text-writing app and return its generated text. Used by the
   * Director prompt preflight; the caller owns the GPU queue and cancellation.
   */
  async generateText(app: App, rawValues: Values, signal?: AbortSignal): Promise<string> {
    const { outputs } = await this.runTexts(app, rawValues, signal);
    if (!outputs[0]?.text) throw new Error(`${app.id} returned no text output`);
    return outputs[0].text;
  }

  /**
   * Submit a text-producing workflow and return every text output with its node id.
   * Used by the Observer: cancellation is forwarded to the backend job, not just the
   * local poll, and the caller can keep a durable stage status around it.
   */
  async runTexts(app: App, rawValues: Values, signal?: AbortSignal): Promise<{ job: Awaited<ReturnType<Runner["submit"]>>; outputs: { nodeId: string; name: string; text: string }[] }> {
    signal?.throwIfAborted();
    const job = await this.submit(app, rawValues);
    const cancel = () => { void job.cancel().catch(() => undefined); };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      await job.wait(undefined, signal);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    if (job.status !== "succeeded") throw new Error(`${app.id} ended ${job.status}${job.error?.message ? `: ${job.error.message}` : ""}`);
    const outputs: { nodeId: string; name: string; text: string }[] = [];
    for (const output of job.outputs) {
      if (output.type !== "text" && !/\.txt$/i.test(output.name)) continue;
      outputs.push({ nodeId: output.nodeId, name: output.name, text: new TextDecoder().decode(await output.toBytes()).trim() });
    }
    return { job, outputs };
  }

  jobs() {
    return this.comfy.jobs;
  }

  /**
   * The job's event stream (GET /api/v2/jobs/{id}/events) read as it comes, frame by frame, without the SDK's
   * job.events(): that one drops any progress frame lower than the last, and comfy-api-proxy's first frames
   * can say 1.0 (history.ts, Meter). Reconnects while the signal is alive; a stream that answers anything
   * but 200 (the job is gone) ends quietly: the poll decides.
   */
  async *frames(jobId: string, signal: AbortSignal): AsyncIterable<Frame> {
    const url = `${this.baseUrl}/api/v2/jobs/${encodeURIComponent(jobId)}/events`;
    const headers = { accept: "text/event-stream", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) };
    let failures = 0;
    while (!signal.aborted) {
      let res: Response;
      try {
        res = await this.doFetch(url, { headers, signal });
      } catch {
        if (signal.aborted || ++failures > 20) return;
        await new Promise((r) => setTimeout(r, Math.min(10_000, 1000 * failures)));
        continue;
      }
      if (res.status !== 200 || !res.body) return;
      failures = 0;
      try {
        yield* parseSse(res.body);
      } catch {
        if (signal.aborted) return;
      }
      if (!signal.aborted) await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export type Frame = { event: string; data: Record<string, unknown> };

/** Server-sent events, as the spec reads them: `event:` and `data:` lines, a blank line ends a frame. */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncIterable<Frame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "", event = "message", data: string[] = [];
  const flush = (): Frame | null => {
    const out = data.length ? { event, data: safeJson(data.join("\n")) } : null;
    event = "message"; data = [];
    return out;
  };
  for (;;) {
    const { value, done } = await reader.read();
    buf += done ? "\n\n" : decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") { const f = flush(); if (f) yield f; }
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (done) return;
  }
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { text };
  }
}
