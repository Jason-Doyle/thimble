import assert from"node:assert/strict";
import{createHash}from"node:crypto";
import{readFile}from"node:fs/promises";
import{execFileSync}from"node:child_process";
import{createRequire}from"node:module";
import path from"node:path";
import{fileURLToPath}from"node:url";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..",".."),MAX=2147483647,LONG=4294968294,EPOCH=Date.UTC(2026,11,4);
const scenes=["close-before-expiry","dispose-before-expiry","logout-before-expiry","layout-change-before-expiry","short-expiry","long-expiry","no-expiry","already-expired"];
const sha=b=>createHash("sha256").update(b).digest("hex"),norm=b=>b.toString().replace(/\r\n/g,"\n");
const text=v=>v===null||typeof v!=="object"?JSON.stringify(v):Array.isArray(v)?`[${v.map(text)}]`:`{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${text(v[k])}`)}}`;
const equal=(a,b,m="JSON equality")=>assert.equal(sha(text(a)),sha(text(b)),m);
export const specifications=()=>[...scenes.flatMap(scenario=>["trie","snapshot"].flatMap(layout=>["zero-number","positive-number","object"].map(handle=>({scenario,layout,handle})))),...["host-close","host-dispose"].flatMap(scenario=>["trie","snapshot"].map(layout=>({scenario,layout,handle:"native"})))];
export const control=s=>["short-expiry","no-expiry","already-expired"].includes(s.scenario);
export const id=s=>[s.scenario,s.layout,s.handle].join("/");
export function expectedCheckpoints(s,arm){
 const candidate=arm==="candidate",host=s.handle==="native",scene=s.scenario;
 const c={cache:0,cacheHook:0,authority:0,logout:0,layout:0,reader:0};let active=true,pending=scene==="no-expiry"?0:1;const list=[];
 const snapshot=label=>list.push({label,active,pending,counts:{...c}});
 const expire=()=>{active=false;pending=0;if(!c.cacheHook){c.cache++;c.cacheHook++}if(!c.authority)c.authority++;c.logout++;};
 if(scene==="already-expired")expire();
 snapshot("initial");
 if(["close-before-expiry","dispose-before-expiry","logout-before-expiry","layout-change-before-expiry","host-close","host-dispose"].includes(scene)){
  active=false;pending=candidate?0:1;
  if(scene.includes("dispose")){c.cache=1;c.cacheHook=1}
  if(scene==="logout-before-expiry"){c.cache=1;c.cacheHook=1;c.authority=1;c.logout=1}
  if(scene==="layout-change-before-expiry"){c.cache=1;c.layout=1}
  snapshot("after-action");
 }
 if(scene==="long-expiry"){
  if(!candidate)expire();
  snapshot("chunk-one");if(candidate)c.reader++;
  snapshot("after-probe");snapshot("chunk-two");if(candidate)expire();
 }else if(!host&&scene==="short-expiry")expire();
 else if(!host&&["close-before-expiry","dispose-before-expiry","layout-change-before-expiry"].includes(scene)&&!candidate)expire();
 else if(!host&&scene==="logout-before-expiry")pending=0;
 snapshot(host?"host-settled":"after-deadline");
 if(!c.cacheHook){c.cache++;c.cacheHook++}
 active=false;
 snapshot("source-cleanup");
 return list;
}
export function normalised(row){
 const{arm,...value}=row;const result={...value,events:row.events.map(({sequence,...e})=>text(e)).sort()};
 if(row.spec.handle==="native")delete result.binding;
 return result;
}
export function desired(row){return text(row.checkpoints)===text(expectedCheckpoints(row.spec,"candidate"))&&row.sourcePendingBeforeDriver===0;}
export function verifyObservation(row,arm){
 const s=row.spec,host=s.handle==="native";assert.ok(["baseline","candidate"].includes(arm));assert.ok(specifications().some(x=>text(x)===text(s)));assert.equal(row.id,id(s));
 assert.equal(row.fatal,null,JSON.stringify(row.fatal));equal(row.cleanup,{empty:true,restored:true});assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);equal(row.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
 equal(row.checkpoints,expectedCheckpoints(s,arm),`${row.id}: lifecycle/deadline state`);equal(row.counts,row.checkpoints.at(-1).counts);
 assert.ok(row.peak<=1);assert.equal(row.peak,["no-expiry","already-expired"].includes(s.scenario)?0:1);
 const left=host&&arm==="baseline"?1:0;assert.equal(row.sourcePendingBeforeDriver,left);assert.equal(row.driverCancelled,left);
 const action=s.scenario.includes("close")?"close":s.scenario.includes("dispose")?"dispose":s.scenario==="logout-before-expiry"?"logout":s.scenario==="layout-change-before-expiry"?"layout":null;
 equal(row.actions,action?[{action,error:action==="layout"?{name:"Error",message:"Collection layout changed; reload required"}:null}]:[]);
 equal(row.publicProbes,s.scenario==="long-expiry"?[{label:"before-deadline",value:null,error:arm==="baseline"?{name:"Error",message:"ThimbleDB client is logged out"}:null}]:[]);
 const duration=host?3600000:s.scenario==="long-expiry"?LONG:s.scenario==="already-expired"?-1:1000;assert.equal(row.duration,duration);
 assert.equal(row.binding.mode,host?"host":"virtual");
 const sets=row.events.filter(e=>e.op==="set");
 assert.equal(row.binding.kinds.length,sets.length);assert.equal(row.binding.requestedDelays.length,sets.length);
 if(host){assert.ok(Number.isFinite(Date.parse(row.binding.expiresAt)));assert.equal(row.binding.requestedDelays.length,1);assert.ok(row.binding.requestedDelays[0]>3590000&&row.binding.requestedDelays[0]<=3600000);assert.ok(["number","object"].includes(row.binding.kinds[0]));}
 else{assert.equal(row.binding.expiresAt,s.scenario==="no-expiry"?null:new Date(EPOCH+duration).toISOString());assert.ok(row.binding.kinds.every(k=>k===(s.handle==="object"?"object":"number")));equal(row.binding.requestedDelays,sets.map(e=>e.requested));}
 const tasks=new Map(),eventCounts={cache:0,cacheHook:0,authority:0,logout:0,layout:0,reader:0};let phase=0,wall=EPOCH,elapsed=0,nextToken=0;
 const allowed=new Set(["set","clear","fire","advance","action","cache-destroy","cache-hook","authority-hook","logout-hook","layout-hook","reader","driver-clear"]);
 for(const[n,e]of row.events.entries()){
  assert.equal(e.sequence,n);assert.ok(allowed.has(e.op),e.op);const p=["setup","exercise","cleanup"].indexOf(e.phase);assert.ok(p>=phase);phase=p;
  if(e.op==="advance"){assert.equal(host,false);wall+=e.delta;elapsed+=e.delta;}
  equal(e.clock,host?null:{wall,elapsed});
  if(e.op==="set"){
   assert.equal(e.token,nextToken++);assert.equal(tasks.size,0);
   if(!host){const expiry=EPOCH+duration,remaining=expiry-wall;assert.ok(remaining>0);const delay=Math.min(remaining,MAX);assert.equal(e.requested,delay);assert.equal(e.delay,delay);assert.equal(e.due,elapsed+delay);}
   tasks.set(e.token,host?Infinity:e.due);
  }else if(e.op==="clear"||e.op==="fire"||e.op==="driver-clear"){
   assert.ok(tasks.has(e.token),`Known opaque token for ${e.op}`);if(e.op==="fire")assert.ok(tasks.get(e.token)<=elapsed);tasks.delete(e.token);
  }
  const key={"cache-destroy":"cache","cache-hook":"cacheHook","authority-hook":"authority","logout-hook":"logout","layout-hook":"layout","reader":"reader"}[e.op];if(key)eventCounts[key]++;
  if(e.op==="logout-hook")assert.equal(e.error,null);
  if(e.op==="reader")assert.equal(e.key,`content-${s.layout}/notes/HEAD.json`);
 }
 assert.equal(tasks.size,0);equal(eventCounts,row.counts);
 for(const scope of["all","setup","exercise","cleanup"]){const es=row.events.filter(e=>scope==="all"||e.phase===scope);equal(row.work[scope],{sets:es.filter(e=>e.op==="set").length,clears:es.filter(e=>e.op==="clear").length,fires:es.filter(e=>e.op==="fire").length,cache:es.filter(e=>e.op==="cache-destroy").length,authority:es.filter(e=>e.op==="authority-hook").length,notifications:es.filter(e=>e.op==="logout-hook").length,reader:es.filter(e=>e.op==="reader").length,events:es.length});}
 if(arm==="candidate")assert.equal(desired(row),true);else assert.equal(desired(row),control(s));
 return true;
}
export async function buildApi(commit){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map();
 const result=await esbuild.build({absWorkingDir:root,stdin:{contents:'export * from "./src/index.ts";',resolveDir:root,sourcefile:"p24-api.ts",loader:"ts"},bundle:true,platform:"browser",format:"esm",target:"es2022",write:false,
 plugins:[{name:"exact-api",setup(b){b.onLoad({filter:/\.ts$/},async({path:f})=>{const relative=path.relative(root,f).replaceAll("\\","/");assert.ok(relative.startsWith("src/"));const body=norm(commit?execFileSync("git",["show",`${commit}:${relative}`],{cwd:root}):await readFile(f));loaded.set(relative,sha(body));return{contents:body,loader:"ts"}})}}]});
 const code=result.outputFiles[0].text;return{api:await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),executable:{code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256}))}};
}
function verifyDerivatives(raw,file){
 const expectedNames=["trials.csv","success.svg","pending.svg"].map(s=>`${path.basename(file,".json")}-${s}`);
 equal(raw.derivatives.map(d=>d.path),expectedNames);
 const metrics=["sets","clears","fires","cache","authority","notifications","reader","events"];
 const header=["arm","scenario","layout","handle","contract","peak","sourcePendingBeforeDriver","driverCancelled",...["all","setup","exercise","cleanup"].flatMap(p=>metrics.map(k=>`${p}.${k}`))];
 return Promise.all(raw.derivatives.map(async(d,index)=>{
  const bytes=await readFile(path.join(path.dirname(file),d.path));assert.equal(sha(bytes),d.sha256);
  if(index===0){
   const records=bytes.toString().trimEnd().split("\n").map(line=>line.split(","));equal(records.shift(),header);assert.equal(records.length,104);
   for(const[n,r]of raw.rows.entries())equal(records[n],[r.arm,r.spec.scenario,r.spec.layout,r.spec.handle,Number(desired(r)),r.peak,r.sourcePendingBeforeDriver,r.driverCancelled,...["all","setup","exercise","cleanup"].flatMap(p=>metrics.map(k=>r.work[p][k]))].map(String),`CSV row ${n}`);
  }else{
   const svg=bytes.toString(),groups=[...scenes,"host-close","host-dispose"],success=index===1;
   assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="640" viewBox="0 0 1000 640" role="img">'));
   assert.ok(svg.includes(`<title>${success?"Desired timer-lifecycle contracts":"Pending source timers at first decision"}</title>`));
   assert.ok(svg.includes("Six virtual trials per scenario and arm; two actual host-binding trials per host scenario and arm."));
   assert.ok(svg.includes("Virtual advance does not measure long-duration wall-clock delivery"));
   const values=groups.flatMap(group=>["baseline","candidate"].map(arm=>{
    const rows=raw.rows.filter(r=>r.arm===arm&&r.spec.scenario===group);
    return rows.reduce((sum,r)=>sum+(success?Number(desired(r)):r.checkpoints.find(c=>c.label===(r.actions.length?"after-action":group==="long-expiry"?"chunk-one":"initial")).pending),0);
   })),maximum=Math.max(1,...values),bars=[...svg.matchAll(/<rect data-group="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];
   assert.equal(bars.length,20);
   for(const[n,b]of bars.entries()){
    const group=groups[Math.floor(n/2)],arm=n%2?"candidate":"baseline",count=values[n];
    equal(b.slice(1),[group,arm,String(count),"350",String(80+Math.floor(n/2)*50+n%2*14),(count/maximum*600).toFixed(2),"11",n%2?"#24834b":"#4267a4"],`SVG bar ${n}`);
    assert.ok(svg.includes(`<text x="10" y="${92+Math.floor(n/2)*50+n%2*14}" font-size="12">${group}: ${arm} ${count}</text>`));
   }
  }
 }));
}
async function main(){
 const[file,nativeFile]=process.argv.slice(2),rawBytes=await readFile(file),raw=JSON.parse(rawBytes);
 const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.rows.length,104);assert.match(raw.sourceCommit,/^[0-9a-f]{40}$/);
 const protocolBytes=norm(git("show",`${raw.sourceCommit}:benchmarks/key-expiry-timer-lifecycle/protocol.json`)),protocol=JSON.parse(protocolBytes);
 assert.equal(sha(protocolBytes),raw.protocolSha256);assert.equal(sha(norm(git("show","c4b3286236b02b171683326dbf9cd6cef0f377ab:benchmarks/key-expiry-timer-lifecycle/protocol.json"))),raw.protocolSha256);
 assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.experiment,protocol.experiment);assert.ok(rawBytes.length<=protocol.limits.maximumRawBytes);assert.equal(raw.fatal,null);
 assert.ok(Date.parse(raw.finishedAt)>=Date.parse(raw.startedAt));assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);
 equal(raw.production,["src/browser/client.ts"]);equal(norm(git("diff","--name-only",raw.baseline,raw.sourceCommit,"--","src")).trim().split("\n"),raw.production);
 const expectedInputs=[...new Set([
  ...git("ls-tree","-r","--name-only",raw.sourceCommit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","tsconfig.json"].map(f=>`benchmarks/key-expiry-timer-lifecycle/${f}`),
  ".gitattributes","tests/browser-key-expiry.test.ts","tests/e2e/key-expiry.spec.ts","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();equal(raw.source.map(a=>a.path),expectedInputs);
 for(const a of raw.source){assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${a.path}`))),a.sha256);assert.equal(sha(norm(await readFile(path.join(root,...a.path.split("/"))))),a.sha256);}
 for(const arm of["baseline","candidate"]){
  const rows=raw.rows.filter(r=>r.arm===arm);assert.equal(rows.length,52);equal(rows.map(r=>r.id).sort(),specifications().map(id).sort());
  const built=await buildApi(arm==="baseline"?raw.baseline:raw.sourceCommit);equal(built.executable,raw.executables[arm]);assert.equal(built.executable.loaded.length,19);const{runCase}=await import("./fixtures.ts");
  for(const row of rows){verifyObservation(row,arm);const replay=await runCase(built.api,row.spec);verifyObservation(replay,arm);equal(normalised(replay),normalised(row),"Complete logical replay");}
 }
 const pairs=specifications().map(s=>{const b=raw.rows.find(r=>r.arm==="baseline"&&r.id===id(s)),c=raw.rows.find(r=>r.arm==="candidate"&&r.id===id(s));if(control(s))equal(normalised(b),normalised(c));return{id:id(s),control:control(s),equal:control(s)?true:null}});
 equal(raw.pairs,pairs);assert.equal(pairs.filter(p=>p.control).length,18);
 assert.equal(raw.rows.filter(r=>r.arm==="candidate"&&desired(r)).length,52);assert.equal(raw.rows.filter(r=>r.arm==="baseline"&&desired(r)).length,18);
 equal(raw.gates,{rows:true,controls:true,source:true,candidateContracts:true,baselineContracts:true});
 await verifyDerivatives(raw,file);
 if(nativeFile){
  const nativeBytes=await readFile(nativeFile);assert.ok(nativeBytes.length<=protocol.limits.maximumNativeBytes);const native=JSON.parse(nativeBytes),observations=[],attachments=[];
  assert.equal(native.stats.expected,156);assert.equal(native.stats.unexpected,0);assert.equal(native.stats.flaky,0);assert.equal(native.stats.skipped,0);assert.equal(native.errors.length,0);assert.ok(native.stats.duration<900000);
  assert.equal(native.config.workers,3);equal(native.config.projects.map(p=>p.name).sort(),["chromium","firefox","webkit"]);assert.ok(native.config.projects.every(p=>p.retries===0));let tests=0;
  function walk(suites){for(const suite of suites){
   for(const spec of suite.specs??[])for(const test of spec.tests){
    tests++;assert.equal(spec.ok,true);assert.equal(test.expectedStatus,"passed");assert.equal(test.status,"expected");assert.equal(test.results.length,1);
    const result=test.results[0];assert.equal(result.status,"passed");assert.equal(result.retry,0);
    const selected=result.attachments.filter(a=>a.name.startsWith("key-expiry-"));equal(selected.map(a=>a.name).sort(),["key-expiry-baseline","key-expiry-candidate"]);
    for(const a of selected){
     const bytes=Buffer.from(a.body,"base64"),e=JSON.parse(bytes);assert.equal(a.name,`key-expiry-${e.arm}`);assert.equal(spec.title,e.observation.id);assert.ok(typeof e.browserVersion==="string"&&e.browserVersion.length>0);
     assert.equal(e.sourceCommit,e.arm==="baseline"?raw.baseline:raw.sourceCommit);assert.equal(e.executableSha256,raw.executables[e.arm].sha256);assert.equal(e.transport,"json-text");verifyObservation(e.observation,e.arm);
     const node=raw.rows.find(r=>r.id===e.observation.id&&r.arm===e.arm);equal(normalised(e.observation),normalised(node),"Native logical/timer correspondence");
     observations.push({engine:test.projectName,...e});attachments.push({engine:test.projectName,case:spec.title,arm:e.arm,bytes:bytes.length,sha256:sha(bytes)});
    }
   }walk(suite.suites??[]);
  }}
  walk(native.suites);assert.equal(tests,156);assert.equal(observations.length,312);
  for(const engine of["chromium","firefox","webkit"]){
   assert.equal(observations.filter(r=>r.engine===engine).length,104);assert.equal(new Set(observations.filter(r=>r.engine===engine).map(r=>r.browserVersion)).size,1);
   for(const s of specifications()){const b=observations.find(r=>r.engine===engine&&r.arm==="baseline"&&r.observation.id===id(s)),c=observations.find(r=>r.engine===engine&&r.arm==="candidate"&&r.observation.id===id(s));assert.ok(b&&c);if(control(s))equal(normalised(b.observation),normalised(c.observation));}
  }
  console.log(JSON.stringify({nativeVerified:true,tests:156,observations:312,controls:54,versions:Object.fromEntries(["chromium","firefox","webkit"].map(e=>[e,observations.find(r=>r.engine===e).browserVersion])),attachments}));
 }
 console.log(JSON.stringify({verified:true,rows:104,virtualReplays:96,hostLogicalReplays:8,controls:18,inputs:raw.source.length}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
