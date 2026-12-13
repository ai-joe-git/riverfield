// These tests exercise the engineering surface; external agents get the studio surface.
process.env.RIVERFIELD_MCP_SURFACE = "full";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { StudioMcp, resultData } from "../server/agent-mcp.ts";

const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aKX0AAAAASUVORK5CYII=","base64");
async function listen(server: Server) {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return (server.address() as {port: number}).port;
}

test("MCP 2 MP H3 assets archive their output and registered frames feed a saved FL2VA batch", {timeout:20_000}, async () => {
  const out=mkdtempSync("/tmp/riverfield-assets-api-");
  const graphs: Array<Record<string,any>>=[];
  let uploads=0;
  const jobs = new Map<string, any>();
  let backendPort: number;
  const backend=createServer(async(req,res)=>{
    const url=new URL(req.url!,"http://mock");
    const send=(status:number,body:unknown)=>{
      res.writeHead(status,{"content-type":"application/json"});
      res.end(JSON.stringify(body));
    };
    if (url.pathname==="/riverfield/admission") return send(200,{admitted:true});
    if (url.pathname==="/riverfield/prepare") return send(200,{freed:false});
    if (url.pathname.startsWith("/object_info/")) return send(200,{[url.pathname.split("/").at(-1)!]:{}});
    if (url.pathname==="/fixture.png" || /^\/api\/v2\/assets\/job-\d+-image\/content$/.test(url.pathname)) {
      res.writeHead(200,{"content-type":"image/png","content-length":png.length});
      return res.end(png);
    }
    const request=new Request(url,{method:req.method,headers:req.headers as any,
      ...(req.method==="POST"?{body:req as any,duplex:"half"}:{})} as any);
    if (url.pathname==="/api/v2/assets" && req.method==="POST") {
      const form=await request.formData();
      return send(201,{id:`input-${++uploads}`,size_bytes:png.length,content_type:"image/png",file_path:String(form.get("file_path")),
        created_at:new Date().toISOString(),url:`http://127.0.0.1:${backendPort}/fixture.png`});
    }
    if (url.pathname==="/api/v2/jobs" && req.method==="POST") {
      const {workflow}=await request.json() as any;
      graphs.push(workflow);
      const id=`job-${graphs.length}`,created_at=new Date().toISOString();
      const urls={self:`http://127.0.0.1:${backendPort}/api/v2/jobs/${id}`};
      jobs.set(id,{id,status:"succeeded",created_at,started_at:created_at,completed_at:created_at,urls,outputs:[
        {id:`${id}-image`,node_id:"21",name:"image.png",file_path:"output/image.png",type:"image",
          content_type:"image/png",url:`http://127.0.0.1:${backendPort}/fixture.png`},
      ]});
      return send(201,{id,status:"queued",created_at,urls,outputs:[]});
    }
    if (url.pathname.startsWith("/api/v2/jobs/") && jobs.has(url.pathname.split("/").at(-1)!))
      return send(200,jobs.get(url.pathname.split("/").at(-1)!));
    return send(404,{});
  });
  backendPort=await listen(backend);
  const reservation=createServer(),port=await listen(reservation);
  await new Promise<void>(done=>reservation.close(()=>done()));
  const base=`http://127.0.0.1:${port}`;
  const server=spawn(process.execPath,["--experimental-strip-types","--disable-warning=ExperimentalWarning","server/server.ts"],{
    env:{...process.env,PORT:String(port),RIVERFIELD_HOST:"127.0.0.1",RIVERFIELD_OUT:out,
      COMFY_BASE_URL:`http://127.0.0.1:${backendPort}`,RIVERFIELD_PASSCODE:"",RIVERFIELD_MAX_ACTIVE:"0",RIVERFIELD_MAX_RUNS_PER_DAY:"0",RIVERFIELD_HALOGEN:"0"},
    stdio:["ignore","pipe","pipe"],
  });
  let log="";
  server.stdout.on("data",data=>log+=data);
  server.stderr.on("data",data=>log+=data);
  let client: StudioMcp | undefined;
  const post=async(path:string,body:unknown)=>{
    const response=await fetch(base+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    assert.ok(response.ok,await response.clone().text());
    return response.json() as Promise<any>;
  };
  const call=async(tool:string,args:Record<string,unknown>)=>{
    const returned=await client!.call(tool,args);
    assert.ok(!returned.isError,JSON.stringify(returned));
    return resultData(returned);
  };
  try {
    for(let tries=0;!log.includes("riverfield on")&&tries<100;tries++) await new Promise(r=>setTimeout(r,25));
    assert.match(log,/riverfield on/);
    client=new StudioMcp(base+"/mcp");
    const productionId="film",episodeId="episode",sceneId="scene";
    await post("/api/productions",{id:productionId,title:"Boat"});
    const root="/api/productions/film";
    await post(root+"/seasons",{id:"season",number:1,title:"Season"});
    await post(root+"/episodes",{id:episodeId,seasonId:"season",number:1,title:"Episode"});
    await post(root+"/scenes",{id:sceneId,episodeId,number:1,title:"Scene"});
    const scope={productionId,episodeId,sceneId};
    const render=async(app:string,kind:string,label:string,values:Record<string,unknown>,extra:Record<string,unknown>={},frameRole?:string)=>{
      const created=await call("run_app",{app,values,...extra,production_asset:{...scope,category:kind,label,frameRole}});
      return await call("wait_job",{id:created.id,timeout_s:6,poll_s:1});
    };
    const sheet=await render("h3-image","characters","Boat maker",{prompt:"A boat maker in a blue coat.",expand:false});
    assert.equal(sheet.status,"succeeded",JSON.stringify(sheet));
    assert.equal(sheet.production_assets?.length,1,JSON.stringify(sheet));
    const sheetId=sheet.production_assets[0].id;
    assert.match(JSON.stringify(graphs[0]),/character reference sheet/);
    assert.equal(graphs[0]["14"].inputs.megapixels,2);
    const frame=await render("h3-image-edit","scene-frames","Opening frame",
      {prompt:"Use Picture 1 for the character. Wide shot by the pond.",expand:false},
      {asset_ids:{image:sheetId}},"first");
    assert.equal(frame.status,"succeeded",JSON.stringify(frame));
    const indexed=frame.production_assets[0];
    assert.ok(indexed.tags.includes("episode:episode") && indexed.tags.includes("scene:scene") && indexed.tags.includes("frame:first"));
    assert.match(JSON.stringify(graphs[1]),/one complete cinematic still/);
    assert.equal(graphs[1]["6"].inputs.megapixels,2);
    assert.equal(graphs[1]["40"].inputs.switch,true);
    const plan=await call("plan_director_batches",{...scope,segments:[{seconds:7.3,
      brief:"The boat maker watches the pond.",firstFrameAssetId:indexed.id}]});
    assert.equal(plan.batches[0].mode,"fl2va");
    const saved=await (await fetch(base+`/api/director-batch-plans/${plan.planId}/1`)).json() as any;
    assert.equal(saved.asset_ids.image1,indexed.id);
    assert.equal(saved.values.segment_windows.windows[0].first_frame,0);
    assert.deepEqual(saved.values.segment_windows.windows[0].images,[]);
    const receipt=await call("job",{id:frame.id});
    assert.equal(receipt.production_assets[0].id,indexed.id);
    assert.ok((await fetch(base+`/api/history/${frame.id}`,{method:"DELETE"})).ok);
    assert.ok(existsSync(indexed.path));
    assert.deepEqual(readFileSync(indexed.path),png);
    const assets=await call("production_scope",{productionId,assetsOnly:true,assetCategory:"scene-frames"});
    assert.equal(assets.assets.length,1);
    assert.equal(assets.assets[0].id,indexed.id);
  } finally {
    await client?.close();
    server.kill("SIGTERM");
    if (server.exitCode===null) await once(server,"exit");
    backend.closeAllConnections();
    await new Promise<void>(done=>backend.close(()=>done()));
    rmSync(out,{recursive:true,force:true});
  }
});
