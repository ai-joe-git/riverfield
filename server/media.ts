// Generic, bounded CPU utilities. No scene/storyboard/project orchestration or raw shell/filters.
import {spawn} from "node:child_process";
import {mkdirSync,readFileSync,existsSync,writeFileSync,statSync} from "node:fs";
import {join,resolve,extname,relative} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {z} from "zod";
import {InputError} from "./input-error.ts";
import {within,atomic,identifier} from "./agent-store.ts";
export async function command(exe:string,args:string[],signal?:AbortSignal, captureStderr=false){return new Promise<string>((yes,no)=>{
  const child=spawn(exe,args,{stdio:["ignore","pipe","pipe"],signal:signal?AbortSignal.any([signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000)});let out="",error="";
  child.stdout.on("data",b=>out=(out+b).slice(-1000000));child.stderr.on("data",b=>error=(error+b).slice(-4000));child.on("error",no);child.on("close",code=>code===0?yes(captureStderr?error:out):no(new Error(`${exe} failed: ${error}`)));
});}
const FORMATS="mov,matroska,webm,mp3,wav,flac,ogg,png_pipe,jpeg_pipe,webp_pipe";
const input=(path:string)=>["-protocol_whitelist","file,pipe","-format_whitelist",FORMATS,"-i",path];
/** A cached poster frame of one video, so a grid shows a still instead of downloading the clip. */
export async function videoPoster(source:string,width:number,cacheDir:string):Promise<string>{
  let stamp=0;try{stamp=statSync(source).mtimeMs}catch{}
  const key=createHash("sha1").update(`poster:${source}:${width}:${stamp}`).digest("hex").slice(0,24);
  const target=join(cacheDir,`${key}.jpg`);
  if(existsSync(target))return target;
  mkdirSync(cacheDir,{recursive:true});
  await command("ffmpeg",["-y","-v","error","-ss","1.2","-i",source,"-frames:v","1","-vf",`scale=${width}:-2:flags=lanczos`,"-q:v","5",target]);
  if(!existsSync(target))await command("ffmpeg",["-y","-v","error","-i",source,"-frames:v","1","-vf",`scale=${width}:-2:flags=lanczos`,"-q:v","5",target]);
  if(!existsSync(target))throw new InputError("The poster could not be built");
  return target;
}

/** A cached JPEG thumbnail of one image, so a large grid never decodes the originals. */
export async function imageThumb(source:string,width:number,cacheDir:string):Promise<string>{
  let stamp=0;try{stamp=statSync(source).mtimeMs}catch{}
  const key=createHash("sha1").update(`${source}:${width}:${stamp}`).digest("hex").slice(0,24);
  const target=join(cacheDir,`${key}.jpg`);
  if(existsSync(target))return target;
  mkdirSync(cacheDir,{recursive:true});
  await command("ffmpeg",["-y","-v","error","-i",source,"-vf",`scale=${width}:-2:flags=lanczos`,"-frames:v","1","-q:v","5",target]);
  if(!existsSync(target))throw new InputError("The thumbnail could not be built");
  return target;
}

export async function probe(path:string){const d=JSON.parse(await command("ffprobe",["-v","error",...input(path),"-show_streams","-show_format","-of","json"]));const v=d.streams?.find((s:any)=>s.codec_type==="video");const rate=String(v?.r_frame_rate||"0/1").split("/").map(Number);const fps=rate[1]?rate[0]/rate[1]:rate[0]||0;return {width:v?.width||0,height:v?.height||0,fps:Number.isFinite(fps)?Math.round(fps*1000)/1000:0,duration:Number(d.format?.duration)||0,audio:!!d.streams?.some((s:any)=>s.codec_type==="audio"),format:d.format?.format_name};}
export const mediaSchema=z.object({operation:z.enum(["probe","frame","audio","concat","mix"]),path:z.string().optional(),paths:z.array(z.string()).max(8).optional(),seconds:z.number().min(0).max(36000).default(0),volumes:z.array(z.number().min(0).max(2)).max(4).optional()});
export class MediaTools {
  out:string;root:string;
  constructor(out:string,root:string){this.out=out;this.root=root;}
  permitted(path:string){
    if(!/\.(png|jpe?g|webp|mp4|webm|mov|mkv|wav|mp3|flac|ogg|m4a)$/i.test(path))throw new Error("Unsupported media format");
    for(const base of [join(this.out,"history"),join(this.out,"media"),join(this.root,"web/examples")])try{const actual=within(base,path);if(base.endsWith("examples"))return actual;
      const parts=relative(base,actual).split(/[\\/]/),m=JSON.parse(readFileSync(join(base,parts[0],"meta.json"),"utf8"));if(parts.length===2&&[...(m.inputs||[]),...(m.outputs||[])].some((v:any)=>v.file===parts[1]))return actual;
    }catch{}
    try{const actual=within(join(this.out,"agent/conversations"),path),parts=relative(join(this.out,"agent/conversations"),actual).split(/[\\/]/);if(parts.length===3&&parts[1]==="uploads")return actual;}catch{}
    throw new Error("Media path is outside permitted uploads, History, examples or generated media");
  }
  file(id:string,name:string){const dir=join(this.out,"media",identifier(id)),meta=JSON.parse(readFileSync(join(dir,"meta.json"),"utf8"));if(!meta.outputs.some((o:any)=>o.file===name))throw new Error("Unknown media output");return within(dir,name);}
  /** Fast, lossless concat for a chain whose segments share codec/size/fps. No 8-input or
   * 120-second CPU-editor limit: the concat demuxer copies the streams instead of re-encoding. */
  async concatMany(paths:string[], plannedFrames?:number[]){
    if(!paths.length) throw new Error("Provide at least one segment");
    let streamFormat: string | undefined;
    if (plannedFrames) for (const [i, path] of paths.entries()) {
      const streams = JSON.parse(await command("ffprobe", ["-v","error", ...input(path), "-show_streams", "-of","json"])).streams as Record<string, unknown>[];
      const video = streams.find(stream => stream.codec_type === "video");
      const audio = streams.find(stream => stream.codec_type === "audio");
      if (!video || !audio || streams.length !== 2 || video.r_frame_rate !== "24/1" || Number(video.nb_frames) !== plannedFrames[i])
        throw new InputError(`Batch ${i + 1} must have its planned 24 fps video frames and native audio.`);
      const shape = JSON.stringify([video.codec_name, video.width, video.height, video.pix_fmt, video.time_base,
        audio.codec_name, audio.sample_rate, audio.channels, audio.channel_layout, audio.time_base]);
      if (streamFormat !== undefined && shape !== streamFormat)
        throw new InputError(`Batch ${i + 1} does not share the episode's video and audio settings.`);
      streamFormat = shape;
    }
    const id=randomUUID(),dir=join(this.out,"media",id);mkdirSync(dir,{recursive:true});
    const file=join(dir,"export.mp4"),list=join(dir,"concat.txt");
    const quote=(p:string)=>`file '${p.replace(/'/g,"'\\''")}'`;
    writeFileSync(list,paths.map((path, i) => plannedFrames ? `${quote(path)}\nduration ${(plannedFrames[i] / 24).toFixed(9)}` : quote(path)).join("\n")+"\n");
    await command("ffmpeg",["-hide_banner","-loglevel","error","-y","-f","concat","-safe","0","-i",list,"-c","copy","-movflags","+faststart",file]);
    const metadata = await probe(file);
    if (plannedFrames) {
      const count = Number(await command("ffprobe", ["-v","error", ...input(file), "-select_streams","v:0", "-show_entries","stream=nb_frames", "-of","csv=p=0"]));
      if (count !== plannedFrames.reduce((sum, frames) => sum + frames, 0) || !metadata.audio)
        throw new InputError("Assembled video did not preserve the planned frames and native audio.");
    }
    const output={file:"export.mp4",path:resolve(file),type:"video",metadata,url:`/api/media/${id}/files/export.mp4`};
    atomic(join(dir,"meta.json"),{id,operation:"concat",inputs:[],outputs:[output]});
    return {id,outputs:[output]};
  }

  async masterStudioAudio(source: string) {
    const id = randomUUID(), dir = join(this.out, "media", id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "export.mp4");
    await command("ffmpeg", ["-nostdin", "-v", "error", ...input(source), "-map", "0:v:0", "-map", "0:a:0",
      "-c:v", "copy", "-af", "loudnorm=I=-15:TP=-2:LRA=7", "-ar", "48000", "-c:a", "aac", "-b:a", "192k",
      "-movflags", "+faststart", file]);
    const measured = await command("ffmpeg", ["-nostdin", "-hide_banner", ...input(file),
      "-vn", "-af", "loudnorm=print_format=json", "-f", "null", "-"], undefined, true);
    const result = JSON.parse(measured.match(/\{[^{}]*"input_i"[^{}]*\}/s)?.[0] ?? "{}");
    const integratedLufs = Number(result.input_i), truePeakDbtp = Number(result.input_tp);
    if (!(integratedLufs >= -16 && integratedLufs <= -14 && Number.isFinite(truePeakDbtp) && truePeakDbtp <= -1))
      throw new Error(`Audio mastering failed measurement (${integratedLufs} LUFS, ${truePeakDbtp} dBTP).`);
    const metadata = { ...await probe(file), integratedLufs, truePeakDbtp };
    const output = { file: "export.mp4", path: resolve(file), type: "video", metadata, url: `/api/media/${id}/files/export.mp4` };
    atomic(join(dir, "meta.json"), { id, operation: "studio-master", inputs: [], outputs: [output] });
    return { id, outputs: [output] };
  }

  async run(raw:unknown){const v=mediaSchema.parse(raw),paths=(v.paths||[v.path]).filter((x):x is string=>!!x).map(p=>this.permitted(p));if(!paths.length)throw new Error("Provide path or paths");
    const measured=await Promise.all(paths.map(probe));if(v.operation==="probe")return {path:paths[0],metadata:measured[0]};
    if(measured.some(m=>(v.operation!=="frame"&&m.duration>120)||v.operation!=="audio"&&m.width*m.height>4200000))throw new InputError("Generic CPU editing is limited to 120-second inputs and 4.2 MP. Single-frame inspection supports longer videos at or below 4.2 MP.");
    const id=randomUUID(),dir=join(this.out,"media",id);mkdirSync(dir,{recursive:true});const name=v.operation==="frame"?"frame.png":v.operation==="audio"?"soundtrack.wav":v.operation==="mix"?"mix.wav":"export.mp4",file=join(dir,name);
    if(v.operation==="audio"){
      if(paths.length!==1||!measured[0].audio)throw new Error("Choose one video or audio file containing an audio stream");
      await command("ffmpeg",["-y",...input(paths[0]),"-map","0:a:0","-vn","-ac","1","-ar","24000","-c:a","pcm_s16le","-threads","1",file]);
    }else if(v.operation==="frame"){
      if(!measured[0].width||v.seconds>=measured[0].duration)throw new Error("Frame timestamp is outside the video");
      await command("ffmpeg",["-y","-ss",String(v.seconds),...input(paths[0]),"-frames:v","1","-threads","1",file]);
    }else if(v.operation==="concat"){
      if(measured.some(m=>!m.width)||measured.reduce((n,m)=>n+m.duration,0)>120)throw new Error("Concat needs video inputs totaling at most 120 seconds");
      const {width,height}=measured[0],filters=measured.flatMap((m,i)=>[`[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,setpts=PTS-STARTPTS[v${i}]`,m.audio?`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${m.duration},asetpts=PTS-STARTPTS[a${i}]`:`anullsrc=r=48000:cl=stereo,atrim=duration=${m.duration}[a${i}]`]);
      filters.push(`${paths.map((_,i)=>`[v${i}][a${i}]`).join("")}concat=n=${paths.length}:v=1:a=1[v][a]`);
      await command("ffmpeg",["-y",...paths.flatMap(input),"-filter_complex_threads","1","-filter_complex",filters.join(";"),"-map","[v]","-map","[a]","-c:v","libx264","-threads","2","-preset","fast","-crf","20","-c:a","aac","-movflags","+faststart",file]);
    }else{
      if(paths.length>4||measured.some(m=>!m.audio))throw new Error("Mix needs 1–4 inputs with audio");const filters=paths.map((_,i)=>`[${i}:a]volume=${v.volumes?.[i]??1},aresample=48000[a${i}]`);filters.push(`${paths.map((_,i)=>`[a${i}]`).join("")}amix=inputs=${paths.length}:duration=longest:normalize=0,alimiter=limit=0.95[a]`);
      await command("ffmpeg",["-y",...paths.flatMap(input),"-filter_complex_threads","1","-filter_complex",filters.join(";"),"-map","[a]","-t","120",file]);
    }
    const output={file:name,path:resolve(file),type:v.operation==="frame"?"image":["mix","audio"].includes(v.operation)?"audio":"video",metadata:await probe(file),url:`/api/media/${id}/files/${name}`};atomic(join(dir,"meta.json"),{id,operation:v.operation,inputs:[],outputs:[output]});return {id,outputs:[output]};
  }
}
