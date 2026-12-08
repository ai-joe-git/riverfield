// These tests exercise the engineering surface; external agents get the studio surface.
process.env.RIVERFIELD_MCP_SURFACE = "full";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {validatePikaPrompt,validatePikaValues} from "../server/pika-prompt.ts";
import {planH3} from "../server/h3-plan.ts";
import {loadRegistry} from "../server/registry.ts";
import {resolveValues} from "../server/runner.ts";
import {promptGuidance} from "../mcp/prompt-guidance.ts";

export const pilot=`subject_definitions:
<Subject 1> is the same nervous contestant from <Picture 1>, a four-view identity sheet. (S1) is this one visible contestant. (S2) is an offscreen director, never visible.
<Subject 2> is the empty game-show studio from <Picture 2>, an environment reference, not a person.
summary:
[reference generation] A French mockumentary retry in the empty studio with one contestant.
retention_analysis:
<Subject 1> (fully_preserved): retain face, hair, clothing and proportions from Picture 1, not panels or duplicate people.
<Subject 2> (partially_preserved): preserve architecture and lighting from Picture 2 while adding only the contestant.
detailed_description:
[Shot 1] One continuous portrait medium shot. Exactly one contestant stands in the studio; no sheet panels, labels or duplicate bodies. The offscreen director (S2) says firmly, <d>[French] On la refait.</d> Then the candidate (S1) replies nervously, <d>[French] Oui, je suis prêt.</d> He forces a small smile. The director remains offscreen.
overall_soundscape:
Quiet studio room tone, short synchronized French dialogue, no narrator.
non_diegetic_music:
N/A`;
const ctx={mode:"ref2va" as const,pictures:2,videos:0,audios:0,seconds:124/24};
test("six-section Ref2VA pilot binds one character sheet and one empty environment",()=>{assert.deepEqual(validatePikaPrompt(pilot,ctx),[]);});
test("missing sections, bad dialogue, unknown speakers and unbound labels are rejected",()=>{
 for(const [bad,pattern] of [[pilot.replace("summary:","overview:"),/sections/],[pilot.replace("[French] On", "On"),/language/],[pilot.replace("director (S2) says","director (S3) says"),/Unknown speaker/],[pilot.replace("<Picture 2>","<Picture 3>"),/unbound/],[pilot.replace("<Subject 2> is","<Subject 4> is"),/Subject 2 is not defined/]] as const)assert.match(validatePikaPrompt(bad,ctx).join(";"),pattern);
});
test("missing native dialogue tags are rejected, but advisory word budgets are not hard engine limits",()=>{
 assert.match(validatePikaPrompt(pilot.replace(/<d>|<\/d>/g,""),ctx).join(";"),/native.*tags/);
 assert.deepEqual(validatePikaPrompt(pilot.replace("Oui, je suis prêt.",Array(30).fill("oui").join(" ")),ctx),[]);
});
test("name-colon dialogue and leaked section headings are rejected before dispatch",()=>{
 const leaked=pilot.replace("<d>[French] Oui, je suis prêt.</d>","\nClara: That was my favorite mug.");
 assert.match(validatePikaPrompt(leaked,ctx).join(";"),/name-colon|native <d>/);
 const labelled=pilot.replace("detailed_description:\n","detailed_description:\n[Visual Directions] ");
 assert.match(validatePikaPrompt(labelled,ctx).join(";"),/headings/);
});
test("official upstream Ref2VA prompts accept nested Picture roles, optional task/shot markers and audio relationships",()=>{
 // Source: Pika-Labs/Pika-H3-Flex examples/prompts and docs/prompt-guidance.md, examples 5–7.
 for(const [file,pictures,videos,audios] of [["ref2va",1,0,0],["ref2va-mixed",1,1,2],["character-sheet",2,0,0],["audio-excerpt",1,0,2],["voice-reference",2,0,1]] as const){
  const prompt=readFileSync(`test/fixtures/pika-official-${file}.txt`,"utf8");assert.deepEqual(validatePikaPrompt(prompt,{...ctx,pictures,videos,audios}),[],file);
 }
});
test("Alex binds two real image slots and introduces S1 inline using the official English dialogue syntax",()=>{
 const payload=JSON.parse(readFileSync("apps/pika-studio-director/request-example.json","utf8")),w=JSON.parse(payload.values.segment_windows).windows[0];
 assert.deepEqual(validatePikaPrompt(w.prompt,ctx),[]);assert.equal((w.end-w.start-5)%17,0);assert.deepEqual(w.images,[0,1]);
 assert.equal(payload.values.aspect,"9:16 (Portrait Widescreen)");assert.equal(payload.values.megapixels,.3);
 assert.match(w.prompt,/<Subject 1> \(appears in \[Shot 1\]\): fully_preserved/);assert.match(w.prompt,/<Subject 2> \(appears in \[Shot 1\]\): fully_preserved/);
 assert.match(w.prompt,/<Subject 1> \(S1\).*<d>\[English\] Done\.<\/d>/);
 const file={bytes:new Uint8Array([1]),name:"ref.png"};assert.doesNotThrow(()=>validatePikaValues({...payload.values,image1:file,image2:file}));
 assert.throws(()=>validatePikaValues({...payload.values,image1:file}),/supplied files/);
 const unbound=JSON.parse(payload.values.segment_windows);unbound.windows[0].images=[0,2];assert.throws(()=>validatePikaValues({...payload.values,image1:file,image2:file,segment_windows:JSON.stringify(unbound)}),/supplied files/);
});
test("FL2VA uses three sections and optional endpoint images",()=>{
 const prompt="integrated_multimodal_description:\n[Shot 1] An empty studio.\noverall_soundscape:\nRoom tone.\nnon_diegetic_music:\nN/A";
 assert.deepEqual(validatePikaPrompt(prompt,{...ctx,mode:"fl2va",pictures:0}),[]);
 assert.doesNotThrow(()=>validatePikaValues({flex_mode:"fl2va",global_prompt:prompt,duration:5}));
 assert.doesNotThrow(()=>validatePikaValues({flex_mode:"fl2va",global_prompt:prompt,image1:{}}),"unassigned bin pictures are dormant");
});
test("per-segment material order and total duration stay separate from generation duration",()=>{
 const p=planH3({seconds:5,total_seconds:5,prompts:[pilot],segment_images:[[1,0]]});assert.equal(p.segmentFrames,124);assert.deepEqual(JSON.parse(p.segment_windows).windows[0].images,[1,0]);
 assert.throws(()=>planH3({seconds:30,total_seconds:30,prompts:Array(6).fill(pilot)}),/seconds is per segment/);
 assert.throws(()=>planH3({seconds:5,prompts:[pilot,pilot],segment_images:[[0]]}),/one entry per prompt/);
});
test("runner preserves exact 9:16 and the Production 0.3 MP budget, rejects invalid geometry and prompts before GPU",()=>{
 const app=loadRegistry(process.cwd()).apps.find(a=>a.id==="pika-studio-director")!,file={bytes:new Uint8Array([1]),name:"ref.png"};
 const values={flex_mode:"ref2va",aspect:"9:16 (Portrait Widescreen)",megapixels:0.4,image1:file,image2:file,segment_windows:planH3({seconds:5,prompts:[pilot],images:[0,1]}).segment_windows};
 const out=resolveValues(app,values);assert.equal(out.aspect,values.aspect);assert.equal(out.megapixels,0.3);
 assert.throws(()=>resolveValues(app,{...values,aspect:"3:4"}),/not one of the options/);
 assert.throws(()=>resolveValues(app,{...values,segment_windows:JSON.stringify({windows:[{start:0,end:120,prompt:pilot,images:[0,1]}]})}),/5 \+ 17/);
 assert.throws(()=>resolveValues(app,{...values,segment_windows:planH3({seconds:5,prompts:["plain prose"],images:[0,1]}).segment_windows}),/sections/);
});
test("Qwen generic edit uses genuine Turbo and official eight-step recipe, no acceleration LoRA",()=>{
 const graph=JSON.parse(readFileSync("apps/qwen-image-edit-turbo/workflow.api.json","utf8"));
 assert.equal(graph[451].inputs.unet_name,"qwen_image_2.1_turbo_int8_convrot.safetensors");assert.equal(graph[507].inputs.cfg,1);assert.equal(graph[503].inputs.sampler_name,"euler");
 assert.deepEqual(graph[502].inputs.sigmas.split(",").map(Number),[1,.978453,.95418,.926626,.89508,.845148,.704534,.414568,0]);
 assert.ok(!Object.values(graph).some((n:any)=>/Lora|TurboPrediction/i.test(n.class_type)));
 const moss=loadRegistry(process.cwd()).apps.find(a=>a.id==="moss-turbo")!;assert.equal(moss.inputs.find(i=>i.id==="steps")!.default,8);assert.match(promptGuidance(moss).rules.join(" "),/SEPARATE empty environment/);
});
test("proposed MOSS calls are two separate valid references at eight steps",()=>{
 const calls=JSON.parse(readFileSync("docs/cinematic-pilot-reference-calls.json","utf8")),moss=loadRegistry(process.cwd()).apps.find(a=>a.id==="moss-turbo")!;
 assert.equal(calls.length,2);
 for(const call of calls){assert.equal(call.arguments.app,"moss-turbo");assert.equal(resolveValues(moss,call.arguments.values).steps,8);}
 assert.equal(calls[0].arguments.values.aspect,"16:9 (Widescreen)");
 assert.match(calls[0].arguments.values.prompt,/LEFT THIRD.*portrait.*RIGHT TWO THIRDS.*FRONT VIEW.*SIDE PROFILE.*BACK VIEW/);
 assert.match(calls[1].arguments.values.prompt,/EMPTY.*studio/);assert.match(calls[1].arguments.values.prompt,/Absolutely no people/);
});
