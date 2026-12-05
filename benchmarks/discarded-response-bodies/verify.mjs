import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
const sha=body=>createHash("sha256").update(body).digest("hex"),norm=body=>body.toString().replace(/\r\n/g,"\n");
const text=v=>v===null||typeof v!=="object"?JSON.stringify(v):Array.isArray(v)?`[${v.map(text)}]`:`{${Object.keys(v).sort().map(key=>`${JSON.stringify(key)}:${text(v[key])}`)}}`;
const equal=(a,b,message="JSON equality")=>assert.equal(sha(text(a)),sha(text(b)),message);
const paths=["bytes","json","bundle"],statuses=[404,409,413,503],bodies=["open","reject","pending","null"];
export const specifications=()=>paths.flatMap(reader=>[...statuses.flatMap(status=>bodies.map(body=>({reader,status,body}))),{reader,status:200,body:"closed"},{reader,status:304,body:"null"}]);
export const id=s=>[s.reader,s.status,s.body].join("/");
export const control=s=>s.status===200||s.status===304||s.body==="null";
const document=()=>({id:"record",label:"kept",nested:{ok:true}});
const bundle=()=>({collection:"notes",id:"record",revision:1,layout:"trie",document:document(),objects:[]});
const payload=s=>JSON.stringify(s.reader==="bundle"?bundle():document());
const objectKey="content-trie/notes/HEAD.json";
const httpFailure=(status,key)=>({name:"HttpObjectReadError",message:`Object read failed with ${status} for ${key}`,status,key});
const cancelFailure=()=>({name:"Error",message:"cancel-failed",status:null,key:null});
export function expectedOutcome(s){
 if(s.status===200){
  const length=Buffer.byteLength(payload(s));
  if(s.reader==="bundle")return{value:{status:"found",bundle:bundle(),bytes:length},error:null};
  return{value:{status:"found",key:objectKey,etag:'"etag-new"',...(s.reader==="json"?{value:document(),bytes:length}:{bytes:[...Buffer.from(payload(s))]})},error:null};
 }
 if(s.reader==="bundle"&&[404,409,413].includes(s.status))return{value:{status:"fallback"},error:null};
 if(s.reader!=="bundle"&&s.status===304)return{value:{status:"not-modified",key:objectKey,etag:'"etag-new"'},error:null};
 if(s.reader!=="bundle"&&s.status===404)return{value:{status:"missing",key:objectKey},error:null};
 return{value:null,error:httpFailure(s.status,s.reader==="bundle"?"bundle:notes/record":objectKey)};
}
function expectedState(s,arm){
 const cancel=arm==="candidate"&&!control(s);
 return{bodyUsed:s.status===200||cancel,locked:s.status===200,cancels:Number(cancel),underlying:Number(cancel),pendingCancellation:cancel&&s.body==="pending"};
}
function expectedEvents(s,arm){
 const list=[],add=(phase,op,detail={})=>list.push({phase,op,...detail});
 if(s.body==="null")add("setup","body-null");
 else{add("setup","stream-start",{bytes:Buffer.byteLength(payload(s))});if(s.body==="closed")add("setup","stream-close");}
 add("exercise","fetch",{url:s.reader==="bundle"?"https://objects.example.test/base/scope%3Auser/notes/record?sig=read":"https://objects.example.test/base/content-trie/notes/HEAD.json?sig=read",globalReceiver:true,headers:s.reader==="bundle"?[]:[["if-none-match",'"etag-old"']],credentials:s.reader==="bundle"?"same-origin":null,cache:s.reader==="bundle"?"no-store":null});
 if(s.status===200)add("exercise",s.reader==="bundle"?"text":"array-buffer");
 const cancellation=(phase,reason)=>{add(phase,"cancel",{reason});add(phase,"underlying-cancel",{reason,behaviour:s.body})};
 if(arm==="candidate"&&!control(s))cancellation("exercise","undefined");
 add("exercise","outcome",expectedOutcome(s));
 if(s.body==="pending")add("cleanup","release");
 if(arm==="baseline"&&!control(s)){
  cancellation("cleanup","driver-cleanup");
  if(s.body==="reject")add("cleanup","driver-cancel-error",{error:cancelFailure()});
 }
 return list;
}
export function normalised(row){
 const{arm,...value}=row;return{...value,events:row.events.map(({sequence,...event})=>text(event)).sort()};
}
export function desired(row){return row.fatal===null&&text(row.cleanup)===text({bodyDisturbedOrNull:true,listenerRemoved:true,cancellationReleased:true})&&text(row.sourceState)===text(expectedState(row.spec,"candidate"))&&text(row.outcome)===text(expectedOutcome(row.spec))&&row.unhandled.length===0;}
export function verifyObservation(row,arm){
 const s=row.spec;assert.ok(["baseline","candidate"].includes(arm));assert.ok(specifications().some(spec=>text(spec)===text(s)));assert.equal(row.id,id(s));
 assert.equal(row.fatal,null,JSON.stringify(row.fatal));assert.equal(row.payloadText,payload(s));equal(row.payload,[...Buffer.from(payload(s))]);
 assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);equal(row.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
 equal(row.outcome,expectedOutcome(s),`${row.id}: public outcome`);equal(row.sourceState,expectedState(s,arm),`${row.id}: source ownership`);equal(row.unhandled,[]);
 equal(row.finalState,{bodyUsed:s.body!=="null",locked:s.status===200});equal(row.cleanup,{bodyDisturbedOrNull:true,listenerRemoved:true,cancellationReleased:true});
 let phase=0;for(const[n,event]of row.events.entries()){assert.equal(event.sequence,n);const next=["setup","exercise","cleanup"].indexOf(event.phase);assert.ok(next>=phase);phase=next;}
 equal(row.events.map(({sequence,...event})=>text(event)).sort(),expectedEvents(s,arm).map(text).sort(),`${row.id}: complete phase ledger`);
 for(const scope of["setup","exercise","cleanup","all"]){
  const selected=row.events.filter(event=>scope==="all"||event.phase===scope),count=op=>selected.filter(event=>event.op===op).length;
  equal(row.work[scope],{fetches:count("fetch"),arrayBuffers:count("array-buffer"),texts:count("text"),cancels:count("cancel"),underlying:count("underlying-cancel"),releases:count("release"),events:selected.length});
 }
 assert.equal(desired(row),arm==="candidate"||control(s));
 return true;
}
async function build(commit,fixture){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map();
 const entry=fixture?"benchmarks/discarded-response-bodies/fixtures.ts":"src/index.ts";
 const result=await esbuild.build({absWorkingDir:root,stdin:{contents:`export * from "./${entry}";`,resolveDir:root,sourcefile:fixture?"p25-fixture.ts":"p25-api.ts",loader:"ts"},bundle:true,format:"esm",platform:"browser",target:"es2022",write:false,plugins:[{name:"exact-p25",setup(builder){
  builder.onLoad({filter:/\.ts$/},async({path:file})=>{
   const relative=path.relative(root,file).replaceAll("\\","/");assert.ok(fixture?relative==="benchmarks/discarded-response-bodies/fixtures.ts":relative.startsWith("src/"));
   const contents=norm(commit?execFileSync("git",["show",`${commit}:${relative}`],{cwd:root}):await readFile(file));loaded.set(relative,sha(contents));return{contents,loader:"ts"};
  });
 } }]});
 const code=result.outputFiles[0].text;return{code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256}))};
}
export async function buildApi(commit){const executable=await build(commit,false);return{api:await import(`data:text/javascript;base64,${Buffer.from(executable.code).toString("base64")}`),executable};}
export async function buildFixture(commit){return build(commit,true);}
async function verifyDerivatives(raw,file){
 const names=["trials.csv","success.svg","cancel.svg"].map(suffix=>`${path.basename(file,".json")}-${suffix}`);equal(raw.derivatives.map(d=>d.path),names);
 const metrics=["fetches","arrayBuffers","texts","cancels","underlying","releases","events"],states=["bodyUsed","locked","cancels","underlying","pendingCancellation"];
 const header=["arm","reader","status","body","contract",...states.map(state=>`source.${state}`),...["setup","exercise","cleanup","all"].flatMap(phase=>metrics.map(metric=>`${phase}.${metric}`))];
 await Promise.all(raw.derivatives.map(async(derivative,index)=>{
  const bytes=await readFile(path.join(path.dirname(file),derivative.path));assert.equal(sha(bytes),derivative.sha256);
  if(index===0){
   const records=bytes.toString().trimEnd().split("\n").map(line=>line.split(","));equal(records.shift(),header);assert.equal(records.length,108);
   for(const[n,row]of raw.rows.entries())equal(records[n],[row.arm,row.spec.reader,row.spec.status,row.spec.body,Number(desired(row)),...states.map(state=>Number(row.sourceState[state])),...["setup","exercise","cleanup","all"].flatMap(phase=>metrics.map(metric=>row.work[phase][metric]))].map(String),`CSV row ${n}`);
  }else{
   const svg=bytes.toString(),success=index===1,title=success?"Desired response-body ownership contracts":"Source cancellation requests for discarded bodies";
   assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">'));assert.ok(svg.includes(`<title>${title}</title>`));assert.ok(svg.includes("six controls and twelve discarded non-null bodies"));assert.ok(svg.includes("underlying cleanup may reject or stay pending"));assert.ok(svg.includes("not HTTP/TCP, memory, CPU or latency"));
   const values=paths.flatMap(reader=>["baseline","candidate"].map(arm=>raw.rows.filter(row=>row.arm===arm&&row.spec.reader===reader).reduce((sum,row)=>sum+(success?Number(desired(row)):row.sourceState.cancels),0))),maximum=Math.max(1,...values);
   const bars=[...svg.matchAll(/<rect data-reader="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(bars.length,6);
   for(const[n,bar]of bars.entries()){
    const reader=paths[Math.floor(n/2)],arm=n%2?"candidate":"baseline",count=values[n];
    equal(bar.slice(1),[reader,arm,String(count),"280",String(90+Math.floor(n/2)*60+n%2*14),(count/maximum*600).toFixed(2),"11",n%2?"#24834b":"#4267a4"],`SVG bar ${n}`);
    assert.ok(svg.includes(`<text x="10" y="${102+Math.floor(n/2)*60+n%2*14}" font-size="12">${reader}: ${arm} ${count}</text>`));
   }
  }
 }));
}
async function main(){
 const[file,nativeFile]=process.argv.slice(2),bytes=await readFile(file),raw=JSON.parse(bytes),git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.rows.length,108);assert.match(raw.sourceCommit,/^[0-9a-f]{40}$/);assert.equal(raw.fatal,null);
 const protocolBytes=norm(git("show",`${raw.sourceCommit}:benchmarks/discarded-response-bodies/protocol.json`)),protocol=JSON.parse(protocolBytes);
 assert.equal(sha(protocolBytes),raw.protocolSha256);assert.equal(sha(norm(git("show","295b76d968a4bf717049674ee37210651d9de57a:benchmarks/discarded-response-bodies/protocol.json"))),raw.protocolSha256);assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.experiment,protocol.experiment);
 assert.ok(bytes.length<=protocol.limits.maximumRawBytes);assert.ok(Date.parse(raw.finishedAt)>=Date.parse(raw.startedAt));assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);
 equal(raw.production,["src/browser/remote-reader.ts"]);equal(norm(git("diff","--name-only",raw.baseline,raw.sourceCommit,"--","src")).trim().split("\n"),raw.production);
 const inputs=[...new Set([
  ...git("ls-tree","-r","--name-only",raw.sourceCommit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","native.config.ts","tsconfig.json"].map(file=>`benchmarks/discarded-response-bodies/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();equal(raw.source.map(input=>input.path),inputs);
 for(const input of raw.source){assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${input.path}`))),input.sha256);assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256);}
 equal(await buildFixture(raw.sourceCommit),raw.fixture);assert.equal(raw.fixture.loaded.length,1);
 const {runCase}=await import("./fixtures.ts");
 for(const arm of["baseline","candidate"]){
  const rows=raw.rows.filter(row=>row.arm===arm);assert.equal(rows.length,54);equal(rows.map(row=>row.id).sort(),specifications().map(id).sort());
  const built=await buildApi(arm==="baseline"?raw.baseline:raw.sourceCommit);equal(built.executable,raw.executables[arm]);assert.equal(built.executable.loaded.length,19);
  for(const row of rows){verifyObservation(row,arm);const replay=await runCase(built.api,row.spec);verifyObservation(replay,arm);equal(normalised(replay),normalised(row),"Complete exact logical replay");}
 }
 const pairs=specifications().map(spec=>{const b=raw.rows.find(row=>row.arm==="baseline"&&row.id===id(spec)),c=raw.rows.find(row=>row.arm==="candidate"&&row.id===id(spec));if(control(spec))equal(normalised(b),normalised(c));return{id:id(spec),control:control(spec),equal:control(spec)?true:null}});
 equal(raw.pairs,pairs);assert.equal(pairs.filter(pair=>pair.control).length,18);assert.equal(raw.rows.filter(row=>row.arm==="candidate"&&desired(row)).length,54);assert.equal(raw.rows.filter(row=>row.arm==="baseline"&&desired(row)).length,18);
 equal(raw.gates,{rows:true,controls:true,source:true,candidateContracts:true,baselineContracts:true});await verifyDerivatives(raw,file);
 if(nativeFile){
  const nativeBytes=await readFile(nativeFile);assert.ok(nativeBytes.length<=protocol.limits.maximumNativeBytes);const native=JSON.parse(nativeBytes),observations=[],attachments=[];
  assert.equal(native.stats.expected,162);assert.equal(native.stats.unexpected,0);assert.equal(native.stats.flaky,0);assert.equal(native.stats.skipped,0);assert.equal(native.errors.length,0);assert.ok(native.stats.duration<900000);
  assert.equal(native.config.workers,3);assert.ok(native.config.webServer==null);equal(native.config.projects.map(project=>project.name).sort(),["chromium","firefox","webkit"]);assert.ok(native.config.projects.every(project=>project.retries===0));let tests=0;
  function walk(suites){for(const suite of suites){
   for(const spec of suite.specs??[])for(const test of spec.tests){
    tests++;assert.equal(spec.ok,true);assert.equal(test.expectedStatus,"passed");assert.equal(test.status,"expected");assert.equal(test.results.length,1);
    const result=test.results[0];assert.equal(result.status,"passed");assert.equal(result.retry,0);const selected=result.attachments.filter(attachment=>attachment.name.startsWith("discarded-body-"));equal(selected.map(attachment=>attachment.name).sort(),["discarded-body-baseline","discarded-body-candidate"]);
    for(const attachment of selected){
     const body=Buffer.from(attachment.body,"base64"),envelope=JSON.parse(body);assert.equal(attachment.name,`discarded-body-${envelope.arm}`);assert.equal(spec.title,envelope.observation.id);assert.ok(typeof envelope.browserVersion==="string"&&envelope.browserVersion.length>0);
     assert.equal(envelope.sourceCommit,envelope.arm==="baseline"?raw.baseline:raw.sourceCommit);assert.equal(envelope.executableSha256,raw.executables[envelope.arm].sha256);assert.equal(envelope.fixtureSha256,raw.fixture.sha256);assert.equal(envelope.transport,"json-text");verifyObservation(envelope.observation,envelope.arm);
     const node=raw.rows.find(row=>row.arm===envelope.arm&&row.id===envelope.observation.id);equal(normalised(envelope.observation),normalised(node),"Native complete Node correspondence");
     observations.push({engine:test.projectName,...envelope});attachments.push({engine:test.projectName,case:spec.title,arm:envelope.arm,bytes:body.length,sha256:sha(body)});
    }
   }walk(suite.suites??[]);
  }}
  walk(native.suites);assert.equal(tests,162);assert.equal(observations.length,324);
  for(const engine of["chromium","firefox","webkit"]){
   assert.equal(observations.filter(row=>row.engine===engine).length,108);assert.equal(new Set(observations.filter(row=>row.engine===engine).map(row=>row.browserVersion)).size,1);
   for(const spec of specifications()){const b=observations.find(row=>row.engine===engine&&row.arm==="baseline"&&row.observation.id===id(spec)),c=observations.find(row=>row.engine===engine&&row.arm==="candidate"&&row.observation.id===id(spec));assert.ok(b&&c);if(control(spec))equal(normalised(b.observation),normalised(c.observation));}
  }
  console.log(JSON.stringify({nativeVerified:true,tests:162,observations:324,controls:54,versions:Object.fromEntries(["chromium","firefox","webkit"].map(engine=>[engine,observations.find(row=>row.engine===engine).browserVersion])),attachments}));
 }
 console.log(JSON.stringify({verified:true,rows:108,replays:108,controls:18,inputs:raw.source.length,apiModulesPerArm:19,fixtureModules:1}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
