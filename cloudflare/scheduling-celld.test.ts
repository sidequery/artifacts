import {afterAll,beforeAll,expect,test} from "bun:test";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {nativeRuntime,reservePort,startNativeRuntime,type RunningNative} from "../e2e/native-runtime";
import {prepareCelldConfig} from "../scripts/prepare-celld";
const enabled=nativeRuntime==="workerd" || process.env.CELLD_SCHEDULING_INTEGRATION==="1";
let directory="",url="";
let host:RunningNative|undefined;
async function start(){
  host=await startNativeRuntime({project:directory,port:Number(new URL(url).port),readyPath:"/logs"});
}
beforeAll(async()=>{
  if(!enabled)return;
  directory=await mkdtemp(join(tmpdir(),"artifact-schedule-native-"));
  url=`http://127.0.0.1:${reservePort()}`;
  const bundle=await Bun.build({entrypoints:[join(import.meta.dir,"scripts-test-worker.ts")],target:"browser",format:"esm",external:["cloudflare:workers","node:*","fs","fs/promises"]});
  if(!bundle.success)throw new Error(bundle.logs.join("\n"));
  await Bun.write(join(directory,"worker.js"),await bundle.outputs[0]!.text());
  await Bun.write(join(directory,"wrangler.jsonc"),JSON.stringify({name:"schedule-test",main:"worker.js",compatibility_date:"2026-09-06",compatibility_flags:["nodejs_compat"],worker_loaders:[{binding:"LOADER"}],durable_objects:{bindings:[{name:"SCRIPTS",class_name:"ScriptLibrary"},{name:"SCRIPT_BACKENDS",class_name:"ScriptBackend"},{name:"LINKS",class_name:"ArtifactLinks"}]},migrations:[{tag:"v1",new_sqlite_classes:["ScriptLibrary","ScriptBackend","ArtifactLinks"]}]}));
  await prepareCelldConfig(join(directory,"wrangler.jsonc"),join(directory,"wrangler.jsonc"),{main:"worker.js"});
  await start();
},180000);
afterAll(async()=>{await host?.stop();if(directory)await rm(directory,{recursive:true,force:true});});
async function call(path:string,input:unknown={}){const response=await fetch(`${url}/${path}?library=scheduled`,{method:"POST",body:JSON.stringify(input)});const value=await response.json() as any;if(!response.ok)throw new Error(JSON.stringify(value)+host?.logs());return value.result;}
(enabled?test:test.skip)(`${nativeRuntime} persists schedules and run history across process restart and delivers native alarms`,async()=>{
  const identity={workspace:"default",name:"handler"};
  const code=`export default {fetch(request,env){if(request.headers.get("x-artifact-internal-run")!=="caller-value")return new Response("header changed",{status:422});env.sql.exec("create table if not exists count(n integer)");env.sql.exec("insert into count values(1)");console.log("tick",env.sql.exec("select count(*) as n from count").one().n);return new Response("ok")}}`;
  const draft=await call("writeDraft",{...identity,source:code});
  const active=await call("activate",{...identity,source_hash:draft.source_hash,code});
  await call("link",{hash:active.hash});
  await call("backend/schedule",{action:"set",identity:{...identity,libraryKey:"scheduled",origin:url},cron:"0 0 1 1 *",timezone:"UTC",request:{path:"/tick",method:"POST",headers:[["x-artifact-internal-run","caller-value"]]}});
  await call("backend/schedule",{action:"pause"});
  await call("backend/schedule",{action:"run_now"});
  expect((await call("backend/runs"))[0],JSON.stringify(await call("backend/logs"))+host?.logs()).toMatchObject({status:"succeeded",trigger:"manual"});
  await host?.stop();await start();
  expect(await call("backend/schedule")).toMatchObject({paused:true,cron:"0 0 1 1 *",timezone:"UTC"});
  expect(await call("backend/runs")).toHaveLength(1);
  await call("backend/schedule",{action:"resume"});
  if (nativeRuntime === "workerd") {
    // Restart with a pending alarm. Readiness checks /logs for a different
    // object, so they cannot reschedule the job on this one.
    const due = await call("backend/due", { delayMs: 4000 });
    await host!.stop();
    expect(Date.now()).toBeLessThan(due);
    await start();
  } else {
    await call("backend/due");
  }
  const deadline=Date.now()+20000;let runs:any[]=[];
  while(Date.now()<deadline){runs=await call("backend/runs");if(runs.some(r=>r.trigger==="schedule"&&r.status!=="running"))break;await Bun.sleep(100);}
  expect(runs).toHaveLength(2);
  expect(runs[0]).toMatchObject({trigger:"schedule",status:"succeeded"});
  const runLogs=await call("backend/logs",{run_id:runs[0].id});
  expect(runLogs.some((log:any)=>log.message==="tick 2"&&log.run_id===runs[0].id)).toBe(true);
  await call("backend/repeatAlarm");
  expect(await call("backend/runs")).toHaveLength(2);
  await call("backend/schedule",{action:"pause"});
},90000);
