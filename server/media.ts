// Generic, bounded CPU utilities. No scene/storyboard/project orchestration or raw shell/filters.
import {spawn} from "node:child_process";
import {mkdirSync,readFileSync,existsSync,writeFileSync,statSync,rmSync} from "node:fs";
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
/** One explicitly placed audio track. Every value is the caller's, never inferred. */
export type AssemblyAudioTrack={path:string;assetId?:string;productionId?:string;sourceStart?:number;
  timelineStart?:number;duration?:number;volume?:number;fadeIn?:number;fadeOut?:number;loop?:boolean};
/** The caller's complete audio mix for one explicit video assembly. */
export type AssemblyAudio={originalVolume?:number;tracks:AssemblyAudioTrack[]};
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
    try {
      await command("ffmpeg",["-hide_banner","-loglevel","error","-y","-f","concat","-safe","0","-i",list,"-c","copy","-movflags","+faststart",file]);
    } catch (error) {
      rmSync(dir,{recursive:true,force:true});
      if (error instanceof InputError) throw error;
      const message = `ASSEMBLY_VIDEO_INCOMPATIBLE: the selected clips do not share a lossless video timeline (${(error as Error).message}). Use clips with the same codec, size and frame rate.`;
      throw new InputError(message, [{ code: "ASSEMBLY_VIDEO_INCOMPATIBLE", field: "paths", message }]);
    }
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

  /** Detailed ffprobe view (streams + container) used only by the explicit audio assembly. */
  private async detail(path:string){
    return JSON.parse(await command("ffprobe",["-v","error",...input(path),"-show_streams","-show_format","-of","json"])) as {
      streams?:Record<string,any>[];format?:Record<string,any>;
    };
  }

  /** One ordered video timeline, video packets copied without re-encoding. */
  private async concatVideoCopy(paths:string[]){
    const dir=join(this.out,"media",".assembly",randomUUID());
    mkdirSync(dir,{recursive:true});
    const file=join(dir,"base.mp4"),list=join(dir,"concat.txt");
    const quote=(p:string)=>`file '${p.replace(/'/g,"'\\''")}'`;
    writeFileSync(list,paths.map(quote).join("\n")+"\n");
    try{
      await command("ffmpeg",["-hide_banner","-loglevel","error","-y","-f","concat","-safe","0","-i",list,
        "-c","copy","-an","-movflags","+faststart",file]);
      const info=await this.detail(file);
      if(!info.streams?.some(stream=>stream.codec_type==="video")||!(Number(info.format?.duration)>0))
        throw new Error("the copied timeline has no measurable video stream");
      return {file,dir};
    }catch(error){
      rmSync(dir,{recursive:true,force:true});
      const message = `ASSEMBLY_VIDEO_INCOMPATIBLE: the selected clips do not share a lossless video timeline (${(error as Error).message}). Use clips with the same codec, size and frame rate.`;
      throw new InputError(message, [{ code: "ASSEMBLY_VIDEO_INCOMPATIBLE", field: "paths", message }]);
    }
  }

  /**
   * Explicit audio assembly: the caller fixes the ordered video timeline and the exact audio
   * placement. Video packets stay copied; only the requested audio mix is encoded. No creative
   * choice, beat sync, normalization or track selection happens here.
   */
  async assembleWithAudio(paths:string[],audio:AssemblyAudio){
    if(!paths.length)throw new InputError("Provide at least one video segment to assemble.");
    const tracks=Array.isArray(audio.tracks)?audio.tracks:[];
    const originalVolume=audio.originalVolume===undefined?1:Number(audio.originalVolume);
    if(!Number.isFinite(originalVolume)||originalVolume<0||originalVolume>2)
      throw new InputError("AUDIO_ORIGINAL_VOLUME_INVALID: original_audio_volume must be a finite number between 0 and 2.");
    const segments:Array<{path:string;duration:number;hasAudio:boolean}>=[];
    for(const [index,path] of paths.entries()){
      const info=await this.detail(path);
      const video=info.streams?.find(stream=>stream.codec_type==="video");
      if(!video)throw new InputError(`ASSEMBLY_SEGMENT_INVALID: segment ${index+1} has no video stream.`);
      const rate=String(video.r_frame_rate||video.avg_frame_rate||"").split("/").map(Number);
      const fps=rate[1]?rate[0]/rate[1]:rate[0];
      const duration=Number(info.format?.duration)||Number(video.duration)||(Number(video.nb_frames)&&fps?Number(video.nb_frames)/fps:0);
      if(!(duration>0))throw new InputError(`ASSEMBLY_SEGMENT_INVALID: segment ${index+1} has no measurable duration.`);
      segments.push({path,duration,hasAudio:Boolean(info.streams?.find(stream=>stream.codec_type==="audio"))});
    }
    // The final ordered video timeline is established first. Audio is then placed against it.
    const base=await this.concatVideoCopy(paths);
    try{
      const baseInfo=await this.detail(base.file);
      const video=baseInfo.streams?.find(stream=>stream.codec_type==="video");
      const finalDuration=Number(baseInfo.format?.duration)||0;
      if(!video||!(finalDuration>0))throw new InputError("ASSEMBLY_VIDEO_INVALID: the assembled video timeline could not be measured.");
      const prepared:Array<{path:string;assetId?:string;productionId?:string;sourceStart:number;timelineStart:number;
        playDuration:number;volume:number;fadeIn:number;fadeOut:number;loop:boolean;sourceDuration:number;sourceSha256:string}>=[];
      for(const [index,track] of tracks.entries()){
        const label=track.assetId||track.path||`track ${index+1}`;
        const sourceStart=track.sourceStart===undefined?0:Number(track.sourceStart);
        const timelineStart=track.timelineStart===undefined?0:Number(track.timelineStart);
        const volume=track.volume===undefined?1:Number(track.volume);
        const fadeIn=track.fadeIn===undefined?0:Number(track.fadeIn);
        const fadeOut=track.fadeOut===undefined?0:Number(track.fadeOut);
        const requested=track.duration===undefined?undefined:Number(track.duration);
        const loop=track.loop===true;
        if(!Number.isFinite(sourceStart)||sourceStart<0)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: source_start_seconds must be a finite number >= 0.`);
        if(!Number.isFinite(timelineStart)||timelineStart<0)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: timeline_start_seconds must be a finite number >= 0.`);
        if(!Number.isFinite(volume)||volume<0||volume>2)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: volume must be a finite number between 0 and 2.`);
        if(!Number.isFinite(fadeIn)||fadeIn<0)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: fade_in_seconds must be a finite number >= 0.`);
        if(!Number.isFinite(fadeOut)||fadeOut<0)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: fade_out_seconds must be a finite number >= 0.`);
        if(requested!==undefined&&(!Number.isFinite(requested)||requested<=0))throw new InputError(`AUDIO_TRACK_INVALID: ${label}: duration_seconds must be a finite number > 0 when provided.`);
        if(timelineStart>=finalDuration)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: timeline_start_seconds ${timelineStart.toFixed(3)} is at or after the ${finalDuration.toFixed(3)} s video end.`);
        const info=await this.detail(track.path);
        const source=info.streams?.find(stream=>stream.codec_type==="audio");
        if(!source)throw new InputError(`AUDIO_TRACK_INVALID: ${label} has no audio stream.`);
        const sourceDuration=Number(info.format?.duration)||Number(source.duration)||0;
        if(!(sourceDuration>0))throw new InputError(`AUDIO_TRACK_INVALID: ${label} has no measurable duration.`);
        if(sourceStart>=sourceDuration)throw new InputError(`AUDIO_TRACK_INVALID: ${label}: source_start_seconds ${sourceStart.toFixed(3)} is at or after the ${sourceDuration.toFixed(3)} s source end.`);
        const available=sourceDuration-sourceStart;
        const remaining=finalDuration-timelineStart;
        const playDuration=Math.min(remaining,loop?Infinity:available,requested??Infinity);
        if(!(playDuration>0.0005))throw new InputError(`AUDIO_TRACK_INVALID: ${label}: the requested track has no audible duration on the final timeline.`);
        prepared.push({path:track.path,assetId:track.assetId,productionId:track.productionId,sourceStart,timelineStart,
          playDuration,volume,fadeIn:Math.min(fadeIn,playDuration),fadeOut:Math.min(fadeOut,playDuration),loop,sourceDuration,
          sourceSha256:createHash("sha256").update(readFileSync(track.path)).digest("hex")});
      }
      const args=["-hide_banner","-loglevel","error","-y","-i",base.file];
      const filter:string[]=[];
      let nextInput=1;
      const originalLabels:string[]=[];
      if(originalVolume>0){
        for(const [index,segment] of segments.entries()){
          if(segment.hasAudio){
            args.push("-i",segment.path);
            filter.push(`[${nextInput++}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${segment.duration.toFixed(9)},asetpts=PTS-STARTPTS[aorig${index}]`);
          }else{
            filter.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${segment.duration.toFixed(9)},asetpts=PTS-STARTPTS[aorig${index}]`);
          }
          originalLabels.push(`[aorig${index}]`);
        }
        filter.push(originalLabels.length===1
          ? `${originalLabels[0]}volume=${originalVolume}[aorigv]`
          : `${originalLabels.join("")}concat=n=${originalLabels.length}:v=0:a=1,volume=${originalVolume}[aorigv]`);
      }
      const trackLabels:string[]=[];
      for(const [index,track] of prepared.entries()){
        args.push("-i",track.path);
        const loopSamples=Math.max(1,Math.round((track.sourceDuration-track.sourceStart)*48000));
        const chain:string[]=track.loop
          ? [`atrim=start=${track.sourceStart.toFixed(9)}`,`asetpts=PTS-STARTPTS`,"aresample=48000","aformat=sample_fmts=fltp:channel_layouts=stereo",
             `aloop=loop=-1:size=${loopSamples}`,`atrim=duration=${track.playDuration.toFixed(9)}`,`asetpts=PTS-STARTPTS`]
          : [`atrim=start=${track.sourceStart.toFixed(9)}:duration=${track.playDuration.toFixed(9)}`,`asetpts=PTS-STARTPTS`,
             "aresample=48000","aformat=sample_fmts=fltp:channel_layouts=stereo"];
        if(track.fadeIn>0)chain.push(`afade=t=in:st=0:d=${track.fadeIn.toFixed(9)}`);
        if(track.fadeOut>0)chain.push(`afade=t=out:st=${Math.max(0,track.playDuration-track.fadeOut).toFixed(9)}:d=${track.fadeOut.toFixed(9)}`);
        if(track.volume!==1)chain.push(`volume=${track.volume}`);
        if(track.timelineStart>0)chain.push(`adelay=${Math.round(track.timelineStart*1000)}|${Math.round(track.timelineStart*1000)}`);
        filter.push(`[${nextInput++}:a]${chain.join(",")}[atrk${index}]`);
        trackLabels.push(`[atrk${index}]`);
      }
      const mixLabels=[...(originalVolume>0?["[aorigv]"]:[]),...trackLabels];
      const limiter="alimiter=limit=0.95:level=0:latency=1";
      if(mixLabels.length===1)filter.push(`${mixLabels[0]}${limiter},apad,atrim=duration=${finalDuration.toFixed(9)}[aout]`);
      else if(mixLabels.length>1)filter.push(`${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0:normalize=0,${limiter},apad,atrim=duration=${finalDuration.toFixed(9)}[aout]`);
      const id=randomUUID(),dir=join(this.out,"media",id);mkdirSync(dir,{recursive:true});
      const file=join(dir,"export.mp4");
      if(mixLabels.length)args.push("-filter_complex_threads","1","-filter_complex",filter.join(";"),"-map","0:v:0","-map","[aout]",
        "-c:v","copy","-c:a","aac","-ar","48000","-ac","2","-b:a","320k","-movflags","+faststart",file);
      else args.push("-map","0:v:0","-c:v","copy","-an","-movflags","+faststart",file);
      await command("ffmpeg",args);
      const measured=await this.detail(file);
      const outputVideo=measured.streams?.find(stream=>stream.codec_type==="video");
      const outputAudio=measured.streams?.find(stream=>stream.codec_type==="audio");
      const outputDuration=Number(measured.format?.duration)||0;
      if(!outputVideo)throw new Error("ASSEMBLY_OUTPUT_INVALID: the assembled video has no video stream.");
      if(mixLabels.length&&!outputAudio)throw new Error("ASSEMBLY_OUTPUT_INVALID: the assembled video has no audio stream.");
      if(!(Math.abs(outputDuration-finalDuration)<=0.1))
        throw new Error(`ASSEMBLY_SYNC_INVALID: the assembled duration ${outputDuration.toFixed(3)} s differs from the ${finalDuration.toFixed(3)} s video timeline.`);
      const metadata=await probe(file);
      const output={file:"export.mp4",path:resolve(file),type:"video",metadata,url:`/api/media/${id}/files/export.mp4`};
      const assembly={
        originalAudioVolume:originalVolume,
        duration:outputDuration||metadata.duration,
        video:{codec:String(outputVideo.codec_name||""),width:Number(outputVideo.width)||metadata.width,
          height:Number(outputVideo.height)||metadata.height,fps:metadata.fps},
        audio:outputAudio?{codec:String(outputAudio.codec_name||""),sampleRate:Number(outputAudio.sample_rate)||null,
          channels:Number(outputAudio.channels)||null}:null,
        outputSha256:createHash("sha256").update(readFileSync(file)).digest("hex"),
        tracks:prepared.map(track=>({assetId:track.assetId??null,productionId:track.productionId??null,
          sha256:track.sourceSha256,sourceStartSeconds:track.sourceStart,timelineStartSeconds:track.timelineStart,
          durationSeconds:track.playDuration,volume:track.volume,fadeInSeconds:track.fadeIn,
          fadeOutSeconds:track.fadeOut,loop:track.loop})),
      };
      atomic(join(dir,"meta.json"),{id,operation:"assemble-audio",
        inputs:prepared.map(track=>({assetId:track.assetId,productionId:track.productionId,path:track.path,sha256:track.sourceSha256})),
        outputs:[output],assembly});
      return {id,outputs:[output],assembly};
    }finally{
      rmSync(base.dir,{recursive:true,force:true});
    }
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
