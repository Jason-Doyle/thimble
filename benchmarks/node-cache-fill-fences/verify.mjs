import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";

const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
export const AUTHORITATIVE_PROTOCOL="552966ed2dc96e0469710a001f8d8e3cf317a2ee";
const sha=body=>createHash("sha256").update(body).digest("hex"),norm=body=>body.toString().replace(/\r\n/g,"\n");
const text=v=>v===null||typeof v!=="object"?JSON.stringify(v):Array.isArray(v)?`[${v.map(text)}]`:`{${Object.keys(v).sort().map(key=>`${JSON.stringify(key)}:${text(v[key])}`)}}`;
const equal=(a,b,message="JSON equality")=>assert.equal(text(a),text(b),message);
const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
const targets=["put","delete","clear","policy-roundtrip","precondition"],controls=["steady","other-put","no-op-policy"];
const phases=["setup","exercise","release","verification","cleanup"],labels=["initial","read-held","after-action","after-admitted","after-probe","cleanup"];
const modules=["src/core.ts","src/prefix-store.ts","src/providers/local.ts","src/shared-utils.ts","src/store-utils.ts","src/stores.ts","src/utils.ts"];
const epoch=Date.UTC(2026,11,6),expiry=epoch+60_000;
export const specifications=()=>["trie-head","snapshot-head"].flatMap(keyForm=>["content","locations"].flatMap(policy=>[...targets,...controls].map(scenario=>({keyForm,policy,scenario}))));
export const id=s=>[s.keyForm,s.policy,s.scenario].join("/");
export const control=s=>controls.includes(s.scenario);
const keyFor=(s,other=false)=>`${s.keyForm==="trie-head"?"content-trie":"content-snapshot"}/${other?"other":"notes"}/HEAD.json`;
function object(revision){
 const bytes=Buffer.from(`{"revision":${revision},"rootHash":"root-${revision}"}`);
 return{bytes:[...bytes],etag:sha(bytes)};
}
function model(s,arm){
 const key=keyFor(s),other=keyFor(s,true),v0=object(0),v1=object(1),v2=object(2),changed=!control(s),fenced=changed&&arm==="candidate";
 const events=[],checkpoints=[],backing=new Map([[key,v0]]),resident=new Map();
 let phase="setup",hits=0,misses=0,mutationError=null;
 const event=(op,detail={})=>events.push({sequence:events.length,phase,op,...detail});
 const metrics=()=>({policy:s.policy,hits,misses,expired:0,evictions:0,entries:resident.size,bytes:[...resident.values()].reduce((sum,value)=>sum+value.bytes.length,0)});
 const checkpoint=label=>checkpoints.push({label,state:{metrics:metrics(),resident:[...resident].map(([key,object])=>({key,object,expiresAt:expiry}))}});
 const set=(key,value)=>{resident.delete(key);resident.set(key,value)};
 event("seed",{key,object:v0});checkpoint("initial");
 phase="exercise";event("read-start",{key});misses++;event("get",{request:0,key,snapshot:v0});event("hold",{request:0});checkpoint("read-held");event("action",{scenario:s.scenario});
 if(s.scenario==="put"){
  event("put",{key,bytes:v1.bytes,conditions:null});backing.set(key,v1);event("put-result",{key,etag:v1.etag});set(key,v1);
 }
 if(s.scenario==="delete"){event("delete",{key});backing.delete(key);event("delete-result",{key});resident.delete(key)}
 if(["clear","policy-roundtrip","precondition"].includes(s.scenario)){backing.set(key,v1);event("external-set",{key,object:v1})}
 if(s.scenario==="clear")resident.clear();
 if(s.scenario==="policy-roundtrip"){resident.clear();event("policy",{value:"none"});event("policy",{value:s.policy})}
 if(s.scenario==="precondition"){
  event("put",{key,bytes:v2.bytes,conditions:{ifMatch:"wrong"}});mutationError={name:"PreconditionFailedError",message:"conflict"};event("put-error",{key,error:mutationError});resident.delete(key);
 }
 if(s.scenario==="other-put"){event("put",{key:other,bytes:v1.bytes,conditions:null});backing.set(other,v1);event("put-result",{key:other,etag:v1.etag});set(other,v1)}
 event("action-result",{error:mutationError});checkpoint("after-action");
 phase="release";event("release",{request:0});event("get-result",{request:0,key,result:v0});if(!fenced)set(key,v0);event("admitted",{object:v0});checkpoint("after-admitted");
 phase="verification";let probe;
 if(resident.has(key)){hits++;probe=resident.get(key);set(key,probe)}
 else{misses++;probe=backing.get(key)??null;event("get",{request:1,key,snapshot:probe});event("get-result",{request:1,key,result:probe});if(probe)set(key,probe)}
 event("probe",{object:probe});checkpoint("after-probe");
 phase="cleanup";resident.clear();event("driver-clear");checkpoint("cleanup");
 function cost(scope){
  const selected=events.filter(event=>!scope||event.phase===scope),count=op=>selected.filter(event=>event.op===op).length;
  return{gets:count("get"),getCompletions:count("get-result"),puts:count("put"),putCompletions:count("put-result"),putBytes:selected.filter(event=>event.op==="put").reduce((sum,event)=>sum+event.bytes.length,0),deletes:count("delete"),deleteCompletions:count("delete-result"),lists:count("list"),failures:count("put-error"),events:selected.length};
 }
 return{id:id(s),spec:s,fatal:null,mutationError,admitted:v0,probe,backing:[...backing].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,object])=>({key,object})),checkpoints,events,work:Object.fromEntries([...phases,"all"].map(phase=>[phase,cost(phase==="all"?undefined:phase)])),cleanup:{admittedSettled:true,cacheEmpty:true,trackingEmpty:true,clockRestored:true},transportSentinel:JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}')};
}
export function normalised(row){
 const{arm,coordination,...measured}=row;return measured;
}
export function desired(row){return row.fatal===null&&text(normalised(row))===text(model(row.spec,"candidate"))}
export function verifyObservation(row,arm){
 assert.ok(["baseline","candidate"].includes(arm));assert.ok(specifications().some(spec=>text(spec)===text(row.spec)));
 equal(normalised(row),model(row.spec,arm),`${id(row.spec)}: complete ordered state/backing/metric/I/O contract`);
 assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);
 equal(row.coordination,labels.map(label=>{
  const active=arm==="candidate"&&(label==="read-held"||label==="after-action"&&control(row.spec));
  return{label,supported:arm==="candidate",activeKeys:Number(active),activeReaders:Number(active),generations:active?[{key:keyFor(row.spec),pending:1,valid:true}]:[]};
 }),`${id(row.spec)}: active-only coordination lifecycle`);
 assert.equal(desired(row),arm==="candidate"||control(row.spec));return true;
}
export async function verifyProtocol(){
 const body=norm(await readFile(path.join(here,"protocol.json"))),published=norm(git("show",`${AUTHORITATIVE_PROTOCOL}:benchmarks/node-cache-fill-fences/protocol.json`));
 assert.equal(sha(body),sha(published),"Authoritative prospective protocol identity");
 const protocol=JSON.parse(body);
 equal(protocol.production,["src/stores.ts"]);equal(protocol.matrix.keyForms,{"trie-head":"content-trie/notes/HEAD.json","snapshot-head":"content-snapshot/notes/HEAD.json"});
 equal(protocol.matrix.policies,["content","locations"]);equal(protocol.matrix.targets,targets);equal(protocol.matrix.controls,controls);
 equal([protocol.matrix.trialsPerArm,protocol.matrix.rawRows,protocol.matrix.targetPairs,protocol.matrix.completeMeasuredControlPairs],[32,64,20,12]);
 equal(protocol.matrix.options,{mutableTtlMs:60000,maxBytes:65536,maxEntries:8});return protocol;
}
export function sourceInputs(commit){
 return[...new Set([
  ...git("ls-tree","-r","--name-only",commit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","tsconfig.json"].map(file=>`benchmarks/node-cache-fill-fences/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();
}
export function verifyProduction(baseline,commit){
 equal(norm(git("diff","--name-only",baseline,commit,"--","src")).trim().split("\n"),["src/stores.ts"]);
 const before=norm(git("show",`${baseline}:src/stores.ts`)),after=norm(git("show",`${commit}:src/stores.ts`));
 const outside=source=>[source.slice(0,source.indexOf("type CacheEntry =")),source.slice(source.indexOf("\nasync function replaceLocalObject("))];
 equal(outside(before),outside(after),"Only CachedObjectStore-related production code may change");return true;
}
export async function buildApi(commit){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map();
 const result=await esbuild.build({absWorkingDir:root,stdin:{contents:'export * from "./src/providers/local.ts";',resolveDir:root,sourcefile:"p28-api.ts",loader:"ts"},bundle:true,format:"esm",platform:"node",target:"es2022",write:false,plugins:[{name:"exact-p28",setup(builder){
  builder.onLoad({filter:/\.ts$/},async({path:file})=>{
   const relative=path.relative(root,file).replaceAll("\\","/");assert.ok(relative.startsWith("src/"));
   const contents=norm(commit?git("show",`${commit}:${relative}`):await readFile(file));loaded.set(relative,sha(contents));return{contents,loader:"ts"};
  });
 }}]});
 equal([...loaded.keys()].sort(),modules);
 const code=result.outputFiles[0].text,executable={code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256}))};
 return{api:await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),executable};
}
export function verifyFormats(rows,formats){
 const metrics=["gets","getCompletions","puts","putCompletions","putBytes","deletes","deleteCompletions","lists","failures","events"];
 const header=["arm","keyForm","policy","scenario","contract","admittedEtag","probeEtag","hits","misses","entries","bytes",...metrics,...phases.map(phase=>`${phase}Gets`)];
 const records=formats.csv.trimEnd().split("\n").map(line=>line.split(","));equal(records.shift(),header);assert.equal(records.length,rows.length);
 for(const[n,row]of rows.entries()){
  const last=row.checkpoints.find(checkpoint=>checkpoint.label==="after-probe").state.metrics;
  equal(records[n],[row.arm,row.spec.keyForm,row.spec.policy,row.spec.scenario,Number(desired(row)),row.admitted?.etag??"",row.probe?.etag??"",last.hits,last.misses,last.entries,last.bytes,...metrics.map(metric=>row.work.all[metric]),...phases.map(phase=>row.work[phase].gets)].map(String),`CSV row ${n}`);
 }
 for(const[kind,svg]of[["success",formats.success],["work",formats.work]]){
  const success=kind==="success",title=success?"Desired Node cache publication contracts":"Delegate get interface calls";
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">'));assert.ok(svg.includes(`<title>${title}</title>`));
  assert.ok(svg.includes("six complete measured controls per policy"));assert.ok(svg.includes("not CPU, heap, latency, throughput or physical storage measurements"));
  const values=["content","locations"].flatMap(policy=>["baseline","candidate"].map(arm=>rows.filter(row=>row.arm===arm&&row.spec.policy===policy).reduce((sum,row)=>sum+(success?Number(desired(row)):row.work.all.gets),0))),maximum=Math.max(1,...values);
  const bars=[...svg.matchAll(/<rect data-policy="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(bars.length,4);
  for(const[n,bar]of bars.entries()){
   const policy=["content","locations"][Math.floor(n/2)],arm=n%2?"candidate":"baseline",count=values[n];
   equal(bar.slice(1),[policy,arm,String(count),"280",String(90+Math.floor(n/2)*70+n%2*14),(count/maximum*600).toFixed(2),"11",n%2?"#24834b":"#4267a4"],`SVG bar ${n}`);
   assert.ok(svg.includes(`<text x="10" y="${102+Math.floor(n/2)*70+n%2*14}" font-size="12">${policy}: ${arm} ${count}</text>`));
  }
 }
 return true;
}
async function main(){
 const[file]=process.argv.slice(2),bytes=await readFile(file),raw=JSON.parse(bytes),protocol=await verifyProtocol();
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.rows.length,64);assert.match(raw.sourceCommit,/^[0-9a-f]{40}$/);assert.equal(raw.fatal,null);assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.experiment,protocol.experiment);assert.equal(raw.authoritativeProtocol,AUTHORITATIVE_PROTOCOL);
 const frozenProtocol=norm(git("show",`${raw.sourceCommit}:benchmarks/node-cache-fill-fences/protocol.json`));assert.equal(sha(frozenProtocol),raw.protocolSha256);equal(JSON.parse(frozenProtocol),protocol);
 assert.ok(bytes.length<=protocol.limits.maximumRawBytes);assert.ok(Date.parse(raw.finishedAt)>=Date.parse(raw.startedAt));assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);
 equal(raw.production,protocol.production);verifyProduction(raw.baseline,raw.sourceCommit);equal(raw.source.map(input=>input.path),sourceInputs(raw.sourceCommit));
 for(const input of raw.source){
  assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${input.path}`))),input.sha256);
  assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256);
 }
 const {runCase,allSpecs}=await import("./fixtures.ts");equal(allSpecs(),specifications());
 for(const arm of["baseline","candidate"]){
  const rows=raw.rows.filter(row=>row.arm===arm);assert.equal(rows.length,32);equal(rows.map(row=>row.id).sort(),specifications().map(id).sort());
  const built=await buildApi(arm==="baseline"?raw.baseline:raw.sourceCommit);equal(built.executable,raw.executables[arm]);
  for(const row of rows){verifyObservation(row,arm);const replay=await runCase(built.api,row.spec);verifyObservation(replay,arm);equal(replay,(({arm,...original})=>original)(row),"Complete exact controlled-Node replay")}
 }
 const pairs=specifications().map(spec=>{
  const b=raw.rows.find(row=>row.arm==="baseline"&&row.id===id(spec)),c=raw.rows.find(row=>row.arm==="candidate"&&row.id===id(spec));
  if(control(spec))equal(normalised(b),normalised(c),"Complete measured control");
  return{id:id(spec),control:control(spec),equal:control(spec)?true:null};
 });
 equal(raw.pairs,pairs);assert.equal(pairs.filter(pair=>pair.control).length,12);
 assert.equal(raw.rows.filter(row=>row.arm==="candidate"&&desired(row)).length,32);assert.equal(raw.rows.filter(row=>row.arm==="baseline"&&desired(row)).length,12);
 equal(raw.gates,{rows:true,controls:true,source:true,candidateContracts:true,baselineContracts:true});
 const rendered={};for(const[index,derivative]of raw.derivatives.entries()){
  const body=await readFile(path.join(path.dirname(file),derivative.path));assert.equal(sha(body),derivative.sha256);rendered[["csv","success","work"][index]]=body.toString();
 }
 equal(raw.derivatives.map(derivative=>derivative.path),["trials.csv","success.svg","work.svg"].map(suffix=>`${path.basename(file,".json")}-${suffix}`));verifyFormats(raw.rows,rendered);
 console.log(JSON.stringify({verified:true,rows:64,replays:64,controls:12,inputs:raw.source.length,apiModulesPerArm:7,hostPlatform:raw.environment.platform}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
