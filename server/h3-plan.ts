// @ts-ignore Shared browser/server mode resolver.
import {directorConditioningMode} from "../web/js/director-mode.js";
import {z} from "zod";
import { InputError } from "./input-error.ts";
import { allocateWindows, auditWindows, snapLength, visualText, windowBudget } from "./pacing.ts";

const nativeFrames = (seconds: number) => Math.min(3592, 5 + 17 * Math.max(0, Math.round((seconds * 24 - 5) / 17)));
const legal=(length:number)=>Number.isInteger(length)&&length>=5&&length<=3592&&(length-5)%17===0;

/** Prompt text used only to learn a plan's shape, never a prompt that was actually written. */
const PLACEHOLDER_PROMPTS = new Set(["", "draft", "pending prompt", "timing only", "placeholder"]);
const isPlaceholderPrompt = (prompt: string) => PLACEHOLDER_PROMPTS.has(String(prompt ?? "").trim().toLowerCase());

export type PromptValidationIssue = { index: number; code: "empty" | "placeholder" | "too_long" | "pacing"; message: string };
export type PromptValidation = {
  performed: boolean;
  status: "passed" | "warn" | "failed" | "not_performed";
  checked: number;
  issues: PromptValidationIssue[];
  /** Why no real audit happened; present only when performed is false. */
  reason?: string;
};

/**
 * A plan may only report `promptValidation` after it has actually inspected real prompts.
 * A timeline of placeholders is structurally valid but is not a written plan.
 */
export function validatePromptPlan(prompts: string[], windows: Array<{ start?: number; end?: number; prompt?: string }>, { language }: { language?: string } = {}): PromptValidation {
  const checked = Math.max(0, Math.min(prompts.length, windows.length));
  if (!checked) return { performed: false, status: "not_performed", checked: 0, issues: [], reason: "the plan has no prompts" };
  const placeholder = prompts.findIndex((prompt) => isPlaceholderPrompt(prompt));
  if (placeholder >= 0)
    return { performed: false, status: "not_performed", checked, issues: [], reason: `window ${placeholder + 1} is a placeholder, not a written prompt` };
  const issues: PromptValidationIssue[] = [];
  prompts.forEach((prompt, index) => {
    if (!String(prompt ?? "").trim()) issues.push({ index, code: "empty", message: `Window ${index + 1} has no prompt.` });
    else if (String(prompt).length > 12000) issues.push({ index, code: "too_long", message: `Window ${index + 1} is ${String(prompt).length} characters, over the native 12,000-character limit.` });
  });
  const pacing = auditWindows(windows.map((window) => ({ start: window.start, end: window.end, prompt: String(window.prompt ?? "") })), { language });
  for (const issue of pacing.issues) issues.push({ index: issue.index, code: "pacing", message: issue.message });
  const status = issues.some((issue) => issue.code === "empty" || issue.code === "too_long") || pacing.level === "fail"
    ? "failed" : issues.length ? "warn" : "passed";
  return { performed: true, status, checked, issues };
}
const imageSlots=z.array(z.number().int().min(0).max(8)).max(9),audioSlots=z.array(z.number().int().min(0).max(2)).max(3);
export const segmentRequest=z.object({seconds:z.number().min(5/24).max(12.5).describe("Requested duration of EACH generated segment, not total story duration"),total_seconds:z.number().positive().optional().describe("Optional total timeline duration to validate, including overlap"),overlap_frames:z.number().int().min(0).max(3591).optional().describe("Defaults to 0 (hard cuts). Set a legal overlap explicitly only to extend the same continuous camera take, for example beyond 15 seconds."),prompts:z.array(z.string().trim().min(1).max(12000)).min(1).max(64),images:imageSlots.default([]),audios:audioSlots.default([]),segment_first_frames:z.array(z.number().int().min(0).max(127).nullable()).max(64).optional().describe("Optional first-frame Picture bin slot per segment (zero based); null leaves it empty. Use with FL2VA."),segment_last_frames:z.array(z.number().int().min(0).max(127).nullable()).max(64).optional().describe("Optional last-frame Picture bin slot per segment (zero based); null leaves it empty. Use with FL2VA."),segment_images:z.array(imageSlots).max(64).optional(),segment_audios:z.array(audioSlots).max(64).optional()});
/** Same frame geometry as the Material Planner. Arithmetic belongs in code, not in an LLM. */
export function planH3(raw:unknown){const {seconds,total_seconds,overlap_frames,prompts,images,audios,segment_images,segment_audios,segment_first_frames,segment_last_frames}=segmentRequest.parse(raw);const length=nativeFrames(seconds);const seam=overlap_frames??0;
 if(seam>=length||(seam!==0&&seam!==1&&!legal(seam)))throw new Error("Overlap must be 0, 1 or 5 + 17*n frames and shorter than the segment.");
 const stride=length-seam;
 for(const [name,slots] of [["segment_images",segment_images],["segment_audios",segment_audios],["segment_first_frames",segment_first_frames],["segment_last_frames",segment_last_frames]] as const)if(slots&&slots.length!==prompts.length)throw new Error(`${name} must have one entry per prompt`);
 const windows=prompts.map((prompt,i)=>({start:i*stride,end:i*stride+length,prompt,...(segment_first_frames?.[i]!=null?{first_frame:segment_first_frames[i]}:{}),...(segment_last_frames?.[i]!=null?{last_frame:segment_last_frames[i]}:{}),images:[...(segment_images?.[i]??images)],audios:[...(segment_audios?.[i]??audios)]})),total=windows.at(-1)!.end/24;
 if(total_seconds!==undefined&&Math.abs(total-total_seconds)>.5)throw new Error(`${prompts.length} segments of ${seconds}s overlap to ${total.toFixed(2)}s, not total_seconds=${total_seconds}. Change segment duration or prompt count; seconds is per segment.`);
 const pacing=auditWindows(windows);
 const promptValidation=validatePromptPlan(prompts,windows);
 return {segment_windows:JSON.stringify({windows,videos:[],audios:[]}),frames:windows.at(-1)!.end,seconds:total,segmentSeconds:length/24,segmentFrames:length,overlapFrames:seam,promptValidation,pacing};}

/**
 * Build a native plan from one legal length per prompt. Used when a caller already sized the
 * windows from their content: the geometry is still contiguous and validated, but it is not
 * forced back to one global segment duration.
 */
export function planH3Windows(raw: {
  lengths: number[]; prompts: string[]; overlap_frames?: number;
  segment_identities?: Array<Record<string, unknown> | undefined>;
  images?: number[]; audios?: number[];
  segment_images?: number[][]; segment_audios?: number[][];
  segment_first_frames?: (number | null)[]; segment_last_frames?: (number | null)[];
  total_seconds?: number;
}) {
  const prompts = raw.prompts.map((prompt) => String(prompt ?? "").trim());
  if (!prompts.length || prompts.length > 64) throw new Error("A plan needs 1..64 prompts.");
  if (!Array.isArray(raw.lengths) || raw.lengths.length !== prompts.length)
    throw new Error("lengths must have one entry per prompt.");
  const lengths = raw.lengths.map((length) => snapLength(Number(length)));
  const seam = raw.overlap_frames ?? 0;
  if (seam !== 0 && seam !== 1 && !legal(seam))
    throw new Error("Overlap must be 0, 1 or 5 + 17*n frames.");
  for (const [index, length] of lengths.entries()) {
    if (!legal(length)) throw new Error(`Segment ${index + 1}: length must be 5 + 17*n (5..3592 frames).`);
    if (length <= seam) throw new Error(`Segment ${index + 1}: the seam must be shorter than the window.`);
  }
  for (const [name, slots] of [["segment_images", raw.segment_images], ["segment_audios", raw.segment_audios],
    ["segment_first_frames", raw.segment_first_frames], ["segment_last_frames", raw.segment_last_frames],
    ["segment_identities", raw.segment_identities]] as const)
    if (slots && slots.length !== prompts.length) throw new Error(`${name} must have one entry per prompt`);
  let position = 0;
  const windows = prompts.map((prompt, i) => {
    const start = i === 0 ? 0 : position - seam;
    position = start + lengths[i];
    const identities = raw.segment_identities?.[i];
    return {
      start, end: position, prompt,
      ...(identities && typeof identities === "object" && !Array.isArray(identities) ? { identities } : {}),
      ...(raw.segment_first_frames?.[i] != null ? { first_frame: raw.segment_first_frames[i] } : {}),
      ...(raw.segment_last_frames?.[i] != null ? { last_frame: raw.segment_last_frames[i] } : {}),
      images: [...(raw.segment_images?.[i] ?? raw.images ?? [])],
      audios: [...(raw.segment_audios?.[i] ?? raw.audios ?? [])],
    };
  });
  const total = windows.at(-1)!.end / 24;
  if (raw.total_seconds !== undefined && Math.abs(total - raw.total_seconds) > 0.5)
    throw new Error(`${prompts.length} content-sized segments add up to ${total.toFixed(2)}s, not total_seconds=${raw.total_seconds}.`);
  const pacing = auditWindows(windows);
  const promptValidation = validatePromptPlan(prompts, windows);
  return {
    segment_windows: JSON.stringify({ windows, videos: [], audios: [] }),
    frames: windows.at(-1)!.end, seconds: total, segmentSeconds: lengths[0] / 24, segmentFrames: lengths[0],
    segmentLengths: lengths, overlapFrames: seam, promptValidation, pacing,
  };
}

export type SegmentPlanRequest = {
  prompts: string[];
  segment_seconds?: number;
  overlap_frames?: number;
  total_seconds?: number;
  images?: number[];
  audios?: number[];
  segment_images?: number[][];
  segment_audios?: number[][];
  segment_first_frames?: (number | null)[];
  segment_last_frames?: (number | null)[];
  segment_identities?: Array<Record<string, unknown> | undefined>;
};

/**
 * One native Director request, planned once. A completed prompt list is sized from its content
 * unless the caller explicitly fixed the global segment length. `overlap_frames: 0` is the hard-cut
 * default, not an override: the E22 failure came from treating it as one and returning 25×175.
 */
export function planSegmentRequest(raw: SegmentPlanRequest) {
  if (raw.segment_identities && raw.segment_identities.length !== raw.prompts.length)
    throw new Error("segment_identities must have one entry per prompt.");
  const seconds = raw.segment_seconds ?? 7.3;
  const one = planH3({ seconds, overlap_frames: raw.overlap_frames, prompts: ["Draft"] });
  const estimate = raw.total_seconds ? Math.round((raw.total_seconds * 24 - one.overlapFrames) / (one.segmentFrames - one.overlapFrames)) : 1;
  const count = raw.prompts.length || Math.max(1, Math.min(64, estimate));
  const adaptive = raw.prompts.length > 0 && raw.segment_seconds === undefined && (raw.overlap_frames === undefined || raw.overlap_frames === 0);
  const allocation = adaptive ? allocateWindows(raw.prompts, { totalSeconds: raw.total_seconds }) : undefined;
  const plan: any = allocation
    ? planH3Windows({ ...raw, lengths: allocation.windows.map((window) => window.length), overlap_frames: 0, total_seconds: undefined })
    : planH3({ ...raw, seconds, overlap_frames: raw.overlap_frames, total_seconds: undefined,
        prompts: raw.prompts.length ? raw.prompts : Array(count).fill("Draft") });
  const spec = JSON.parse(plan.segment_windows).windows as Array<Record<string, unknown>>;
  const windows = spec.map((window, index) => ({
    ...window, prompt: raw.prompts.length ? String(window.prompt ?? "") : "",
    ...(raw.segment_identities?.[index] && typeof raw.segment_identities[index] === "object"
      ? { identities: raw.segment_identities[index] } : {}),
  }));
  return { plan, windows, count, adaptive, allocation };
}

/** Stable Agent/MCP profile. Manual Director timelines and other H3 apps remain editable. */export const DIRECTOR_DEFAULTS={segmentSeconds:7.3,segmentFrames:175,overlapFrames:0,fps:24} as const;
export const DIRECTOR_MANAGED_INPUTS=["duration","start_seconds","clip_name","detail","multiple","sla","format","codec","filename_prefix"] as const;
export const DIRECTOR_DELIVERY={app:"relayvsr-upscale",defaultScale:"x2",options:["off","x2","x4"],separateRun:true,requiresSucceededVideo:true,pixelAreaMultipliers:{x2:4,x4:16}} as const;
export function directorDurations(){return [1,2,3,5].map(segments=>{
 const plan=planH3({seconds:DIRECTOR_DEFAULTS.segmentSeconds,prompts:Array(segments).fill("Timing only")});
 return {segments,frames:plan.frames,seconds:plan.seconds,label:`${plan.seconds.toFixed(2)} s (${segments} ${segments===1?"segment":"segments"})`,description:"Native Director duration with hard cuts. Other story targets can be entered as free text."};
});}
export const directorRequest=segmentRequest.omit({seconds:true,overlap_frames:true}).extend({total_seconds:z.number().positive().optional().describe("Approximate desired story duration; selects a native segment count, never an exact-duration rejection"),prompts:z.array(z.string().trim().min(1).max(12000)).max(64).default([]).describe("One complete prompt per native window; omit initially to obtain the required count")});
export function planDirectorSegments(raw:unknown){
 const args=directorRequest.parse(raw),{fps,segmentFrames,overlapFrames}=DIRECTOR_DEFAULTS;
 const count=args.total_seconds===undefined?Math.max(1,args.prompts.length):Math.max(1,Math.min(64,1+Math.round((args.total_seconds*fps-segmentFrames)/(segmentFrames-overlapFrames))));
 const geometry=planH3({seconds:DIRECTOR_DEFAULTS.segmentSeconds,prompts:Array(count).fill("Pending prompt")});
 const base={...geometry,requestedSeconds:args.total_seconds??null,requiredPrompts:count,defaults:DIRECTOR_DEFAULTS,
   // every window states how much speech it needs, so the writer can fill it before a render exists
   requiredWords:Array.from({length:count},()=>windowBudget(DIRECTOR_DEFAULTS.segmentFrames))};
 if(args.prompts.length!==count){const {segment_windows,...metadata}=base;return {...metadata,segment_windows:undefined,ready:false,windows:JSON.parse(segment_windows).windows.map((w:any)=>({...w,prompt:""})),receivedPrompts:args.prompts.length,note:`Write exactly ${count} segment prompts. Each window states how much spoken content it needs; write to that budget. The planner sizes each window from its content.`} as const;}
 // Window lengths follow the content: a three-line scene is short, a long exchange is long, and
 // the requested total is met by distributing real content, never by padding a window.
 const allocation=allocateWindows(args.prompts,{totalSeconds:args.total_seconds,overlapFrames:DIRECTOR_DEFAULTS.overlapFrames});
 const windows=args.prompts.map((prompt,i)=>({start:allocation.windows[i].start,end:allocation.windows[i].end,prompt,images:[...(args.segment_images?.[i]??args.images)],audios:[...(args.segment_audios?.[i]??args.audios)]}));
 const total=windows.at(-1)!.end/24;
 const pacing=auditWindows(windows);
 const promptValidation=validatePromptPlan(args.prompts,windows);
 const plan={segment_windows:JSON.stringify({windows,videos:[],audios:[]}),frames:windows.at(-1)!.end,seconds:total,
   segmentSeconds:Math.round((windows[0].end-windows[0].start)/24*1000)/1000,segmentFrames:windows[0].end-windows[0].start,
   overlapFrames:DIRECTOR_DEFAULTS.overlapFrames,promptValidation,pacing,
   // the budget of each window as it will actually be generated, not the generic default
   requiredWords:windows.map(w=>windowBudget(w.end-w.start)),
   shortfallSeconds:allocation.shortfallSeconds,overrunSeconds:allocation.overrunSeconds,note:allocation.note};
 return {...base,...plan,ready:true as const};
}

/** Normalize only the automated Pika path, BEFORE approval, without changing creative text/materials. */
export function directorValues(values:Record<string,unknown>,files?:Record<string,unknown>):Record<string,unknown>{
 const out={...values,duration:DIRECTOR_DEFAULTS.segmentSeconds,start_seconds:0};
 if(values.flex_mode===undefined&&files!==undefined)(out as Record<string,unknown>).flex_mode=directorConditioningMode({...values,...files,flex_mode:"auto"});
 // Actual manifest defaults own technical settings, not the model.
 for(const key of DIRECTOR_MANAGED_INPUTS)if(key!=="duration"&&key!=="start_seconds")delete (out as Record<string,unknown>)[key];
 if(!values.segment_windows)return out;
 let spec:any;try{spec=typeof values.segment_windows==="string"?JSON.parse(values.segment_windows):values.segment_windows;}catch{return out;}
 if(!Array.isArray(spec?.windows)||!spec.windows.length||spec.windows.length>64)return out;
 // Preserve the planner's own window lengths. Only the contiguous start/end positions are
 // recomputed, so a content-sized plan is never reshaped back to the 175-frame default and a
 // short scene is never stretched to fill a long window.
 let position=0;
 const windows=spec.windows.map((w:any,i:number)=>{
   const raw=Number.isInteger(w?.start)&&Number.isInteger(w?.end)&&w.end>w.start?Number(w.end)-Number(w.start):DIRECTOR_DEFAULTS.segmentFrames;
   const length=(raw>=5&&raw<=3592&&(raw-5)%17===0)?raw:Math.min(3592,Math.max(5,5+17*Math.max(0,Math.round((raw-5)/17))));
   const rawOverlap=i===0?0:Number(spec.windows[i-1]?.end)-Number(w?.start);
   const overlap=i===0||!(rawOverlap===0||rawOverlap===1||(rawOverlap>=5&&(rawOverlap-5)%17===0))?0:rawOverlap;
   const start=i===0?0:position-overlap;
   position=start+length;
   return {...w,start,end:position};
 });
 return {...out,segment_count:windows.length,segment_windows:JSON.stringify({...spec,windows})};
}

/** Reject invalid plans before recording/queueing a GPU job. Do not silently rewrite user timelines. */
export function validateH3(values:Record<string,unknown>){
 let spec:any;const raw=values.segment_windows;
 if(raw){try{spec=typeof raw==="string"?JSON.parse(raw):raw;}catch{throw new Error("segment_windows must be valid JSON. Use plan_segments to construct aligned windows.");}
  if(!spec||!Array.isArray(spec.windows)||!spec.windows.length||spec.windows.length>64)throw new Error("segment_windows requires 1..64 windows");
 }
 const windows=spec?.windows;const prompts=windows?windows.map((w:any)=>w?.prompt):String(values.segment_prompts||"").split(/\r?\n/).map(p=>p.trim()).filter(Boolean);
 const count=windows?.length||Number(values.segment_count||1);
 const hasLocal=prompts.some((p:any)=>typeof p==="string"&&p.trim());
 if(hasLocal&&(prompts.length<count||prompts.some((p:any)=>typeof p!=="string"||!p.trim())))throw new Error("Segment prompt mode requires a non-empty prompt for every segment (even with global_prompt)");
 if(!hasLocal&&!String(values.global_prompt||"").trim())throw new Error("Enter global_prompt or a non-empty prompt for every segment before generation");
 if(!windows)return {pacing:{level:"ok" as const,issues:[]}};
 let previous:any;
 for(const [i,w] of windows.entries()){
  if(!w||!Number.isInteger(w.start)||!Number.isInteger(w.end)||w.start<0||!legal(w.end-w.start))throw new Error(`Segment ${i+1}: integer boundaries and length 5 + 17*n (5..3592 frames) required. Use plan_segments.`);
  const overlap=previous?previous.end-w.start:0;
  if((!previous&&w.start!==0)||(previous&&(w.start<=previous.start||w.end<=previous.end||overlap<0||overlap>=Math.min(previous.end-previous.start,w.end-w.start)||(overlap!==0&&overlap!==1&&!legal(overlap)))))throw new Error(`Segment ${i+1}: windows must advance without gaps, with overlap 0, 1 or 5 + 17*n frames. Use plan_segments.`);
  for (const key of directorConditioningMode(values)==="fl2va" ? ["first_frame", "last_frame"] as const : []) {
    const slot = w[key];
    if (slot !== undefined && slot !== null && (!Number.isInteger(slot) || slot < 0 || slot > 127 || !values[`image${slot+1}`]))
      throw new Error(`Segment ${i+1}: ${key} must refer to a supplied Picture bin slot (zero based).`);
  }
  for(const [key,type,max] of [["images","image",9],["audios","audio",3]] as const){if((key!=="images"||directorConditioningMode(values)!=="fl2va")&&w[key]!==undefined&&(!Array.isArray(w[key])||w[key].some((n:any)=>!Number.isInteger(n)||n<0||n>=max||!values[`${type}${n+1}`])))throw new Error(`Segment ${i+1}: ${key} must refer to supplied file slots (zero based)`);}
  previous=w;
 }
 // Pacing safeguard: a window that carries a couple of words of speech over several seconds is
 // exactly the shape that made the model invent pauses and gibberish. Visual-only and explicitly
 // wordless windows pass; a busy action beat with one short answer also passes.
 const pacing=auditWindows(windows.map((w:any)=>({start:w.start,end:w.end,prompt:String(w.prompt??"")})));
 for(const issue of pacing.issues){
   const prompt=String(windows[issue.index]?.prompt??"");
   const actionWords=(visualText(prompt).match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)??[]).length;
   if(issue.level==="stretched"&&issue.severe&&issue.count<=2&&issue.seconds>=4&&actionWords<20)
     throw new Error(`Segment ${issue.index+1}: ${issue.message}`);
   if(issue.level==="overfull"&&issue.severe)
     throw new Error(`Segment ${issue.index+1}: ${issue.message}`);
 }
 return {pacing};
}

/** Render checkpoint names and editor intent are independent. A text-only run can use the FL2VA checkpoint. */
export function directorPromptMode(input: { flexMode?: string; hasVisual: boolean; ltx?: boolean; first?: boolean; last?: boolean }) {
  if (input.ltx) {
    if (input.first && input.last) return "first_last";
    if (input.first) return "first_frame";
    if (input.last) return "last_frame";
    return "t2v";
  }
  if (input.first && input.last) return "fl2va";
  if (input.first) return "i2va";
  if (input.last) return "l2va";
  return input.hasVisual && input.flexMode !== "fl2va" ? "ref2va" : "t2va";
}

/**
 * Both conditioning modes run on the pi-H3 1.5 DWD Director: it exposes REF2VA next to FL2VA and
 * lets either DiT family run in either mode. Flash H3 Director is still reachable by naming it
 * explicitly; automation never picks it on its own any more.
 */
export const H3DirectorForMode = {
  fl2va: "h3-piflow-director",
  ref2va: "h3-piflow-director",
} as const;

const stableIds = (max: number) => z.array(z.string().min(1).max(160)).max(max).default([]);
export const directorBatchInput = z.object({
  productionId: z.string().min(1).max(160),
  episodeId: z.string().min(1).max(160).optional(),
  sceneId: z.string().min(1).max(160).optional(),
  seed: z.number().int().min(0).max(281474976710655).optional().describe("Fixed seed for every batch; generated once when omitted so a split episode keeps one seed"),
  segments: z.array(z.object({
    seconds: z.number().min(5 / 24).max(150).optional().describe("Approximate segment duration in seconds. Riverfield aligns it."),
    frames: z.number().int().min(5).max(3592).optional().describe("Use only to preserve an existing native frame count."),
    brief: z.string().trim().min(1).max(10000).describe('One or two plain sentences, for example Daichi opens the window and says "It is cold."'),
    dialogue: z.array(z.string().min(1).max(700)).max(24).default([]).describe("Optional plain dialogue lines. You can put them in the brief instead."),
    imageAssetIds: stableIds(9), audioAssetIds: stableIds(3),
    firstFrameAssetId: z.string().min(1).max(160).optional().describe("Registered opening image for FL2VA. Use h3-image-edit with production references to create it."),
    lastFrameAssetId: z.string().min(1).max(160).optional().describe("Optional registered closing image for FL2VA."),
  })).min(1).max(64),
});

/** Partition an ordered, hard-cut H3 timeline only where the manifest caps or render mode require it. */
export function planDirectorBatches(raw: z.infer<typeof directorBatchInput>, capacity: { image: number; audio: number; endpoint?: number }) {
  type Window = { start: number; end: number; prompt: string; images: number[]; audios: number[]; dialogue?: string[]; first_frame?: number; last_frame?: number };
  type Batch = { mode: "ref2va" | "fl2va"; images: string[]; audios: string[]; windows: Window[]; sourceStart: number };
  const groups: Batch[] = [];
  // One seed for the whole episode, including every capacity split. A batch is a technical
  // boundary, not a new visual identity: the canonical blocks and the seed stay identical.
  const seed = raw.seed ?? Math.floor(Math.random() * 2 ** 48);
  const episodeFrames: { segment: number; start: number; end: number }[] = [];
  let position = 0;
  for (const [index, segment] of raw.segments.entries()) {
    if ((segment.seconds === undefined) === (segment.frames === undefined))
      throw new InputError(`Segment ${index + 1}: supply seconds, or frames for an existing native duration.`);
    const frames = segment.frames ?? nativeFrames(segment.seconds!);
    if (!legal(frames)) throw new InputError(`Segment ${index + 1}: frames must be 5 + 17*n. Supply seconds for automatic timing.`);
    const { imageAssetIds, audioAssetIds, firstFrameAssetId, lastFrameAssetId } = segment;
    const endpoints = [...new Set([firstFrameAssetId, lastFrameAssetId].filter((id): id is string => Boolean(id)))];
    if (endpoints.length && imageAssetIds.length)
      throw new InputError(`Segment ${index + 1}: use first/last frames for FL2VA or ordered pictures for Ref2VA.`);
    const imageIds = endpoints.length ? endpoints : imageAssetIds;
    if (imageAssetIds.length > capacity.image || audioAssetIds.length > capacity.audio ||
        new Set(imageAssetIds).size !== imageAssetIds.length || new Set(audioAssetIds).size !== audioAssetIds.length)
      throw new InputError(`Segment ${index + 1} has duplicate references or exceeds the native media slots.`);
    if (segment.dialogue.some(line => /<\/?d>/i.test(line))) throw new InputError("Supply dialogue lines without wrapper tags.");
    const mode = imageAssetIds.length ? "ref2va" : "fl2va";
    const imageCapacity = mode === "fl2va" ? capacity.endpoint ?? capacity.image : capacity.image;
    const missing = (from: string[], used: string[]) => from.filter(id => !used.includes(id));
    let batch = groups.at(-1);
    if (!batch || batch.mode !== mode || batch.images.length + missing(imageIds, batch.images).length > imageCapacity ||
        batch.audios.length + missing(audioAssetIds, batch.audios).length > capacity.audio) {
      batch = { mode, images: [], audios: [], windows: [], sourceStart: position };
      groups.push(batch);
    }
    batch.images.push(...missing(imageIds, batch.images));
    batch.audios.push(...missing(audioAssetIds, batch.audios));
    const start = position - batch.sourceStart;
    const prompt = segment.dialogue.length ? `${segment.brief}\nDialogue:\n${segment.dialogue.join("\n")}` : segment.brief;
    if (prompt.length > 12000) throw new InputError(`Segment ${index + 1} exceeds the 12,000-character brief and dialogue limit.`);
    batch.windows.push({ start, end: start + frames, prompt, ...(segment.dialogue.length ? { dialogue:segment.dialogue } : {}),
      ...(firstFrameAssetId ? { first_frame: batch.images.indexOf(firstFrameAssetId) } : {}),
      ...(lastFrameAssetId ? { last_frame: batch.images.indexOf(lastFrameAssetId) } : {}),
      images: imageAssetIds.map(id => batch.images.indexOf(id)), audios: audioAssetIds.map(id => batch.audios.indexOf(id)) });
    episodeFrames.push({ segment: index + 1, start: position, end: position + frames });
    position += frames;
  }
  return { ...(raw.episodeId ? { episodeId: raw.episodeId } : {}), ...(raw.sceneId ? { sceneId: raw.sceneId } : {}),
    fps: 24, frames: position, seconds: position / 24, seed, episodeFrames,
    batches: groups.map((batch, index) => ({ index: index + 1, sourceStart: batch.sourceStart,
      frames: batch.windows.at(-1)!.end, app: H3DirectorForMode[batch.mode],
      values: { production_id: raw.productionId, prompt_enhancer: true, flex_mode: batch.mode, seed,
        segment_windows: { windows: batch.windows, videos: [], audios: [] } },
      asset_ids: Object.fromEntries([...batch.images.map((id, i) => [`image${i + 1}`, id]),
        ...batch.audios.map((id, i) => [`audio${i + 1}`, id])]),
    })),
  };
}
