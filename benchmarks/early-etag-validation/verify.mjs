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
const paths=["bytes","json"],headers=["absent","empty","strong","weak"],key="content-trie/notes/HEAD.json";
const headerValue=s=>({absent:null,empty:"",strong:'"etag-new"',weak:'W/"etag-new"'})[s.header];
const invalid=s=>s.status===200&&["absent","empty"].includes(s.header);
export const role=s=>s.status!==200||(!invalid(s)&&s.body==="closed")?"full-work":!invalid(s)?`semantic-${s.body}`:"target";
export const id=s=>[s.reader,s.status,s.header,s.body].join("/");
export const specifications=()=>paths.flatMap(reader=>[
 ...headers.flatMap(header=>["closed","gated","error"].map(body=>({reader,status:200,header,body}))),
 ...[304,404,503].flatMap(status=>["absent","strong"].map(header=>({reader,status,header,body:status===304?"null":"closed"}))),
 ...["absent","empty"].map(header=>({reader,status:200,header,body:"null"})),
]);
const document=()=>({id:"record",label:"kept",nested:{ok:true}});
const payload=()=>JSON.stringify(document());
const error=message=>({name:"Error",message,status:null,key:null});
const missing=()=>({value:null,error:error(`Object response is missing an ETag for ${key}`)});
export function expectedOutcome(s,arm,binding=error("body-read-failed")){
 if(s.status===404)return{value:{status:"missing",key},error:null};
 if(s.status===304)return{value:{status:"not-modified",key,etag:headerValue(s)??"etag-old"},error:null};
 if(s.status===503)return{value:null,error:{name:"HttpObjectReadError",message:`Object read failed with 503 for ${key}`,status:503,key}};
 if(invalid(s)&&arm==="candidate")return missing();
 if(s.body==="error")return{value:null,error:binding};
 if(invalid(s))return missing();
 return{value:{status:"found",key,etag:headerValue(s),...(s.reader==="json"?{value:document(),bytes:Buffer.byteLength(payload())}:{bytes:[...Buffer.from(payload())]})},error:null};
}
function state(s,arm,after,binding){
 const read=s.status===200&&!(arm==="candidate"&&invalid(s)),cancel=[404,503].includes(s.status)||(arm==="candidate"&&invalid(s)&&s.body!=="null");
 const settled=s.body!=="gated"||!read||after;
 const headerGets=Number(s.status===304||(s.status===200&&(arm==="candidate"||(s.body!=="error"&&(s.body!=="gated"||after)))));
 return{settled,outcome:settled?expectedOutcome(s,arm,binding):null,bodyUsed:s.body!=="null"&&(read||cancel),locked:s.body!=="null"&&read,headerGets,arrayBuffers:Number(read),cancels:Number(cancel),underlying:Number(cancel&&s.body!=="error"),pendingCancellation:false};
}
function expectedEvents(s,arm,binding){
 const list=[],add=(phase,op,detail={})=>list.push({phase,op,...detail}),bytes=Buffer.byteLength(payload()),candidate=arm==="candidate";
 if(s.body==="null")add("setup","body-null");else{
  add("setup","stream-start",{payloadBytes:bytes});
  if(s.body==="closed"){add("setup","enqueue",{bytes});add("setup","stream-close");}
  if(s.body==="error")add("setup","stream-error");
 }
 add("exercise","fetch",{url:"https://objects.example.test/base/content-trie/notes/HEAD.json?sig=read",globalReceiver:true,headers:[["if-none-match",'"etag-old"']],credentials:null,cache:null});
 const header=phase=>add(phase,"header-get",{name:"etag",value:headerValue(s)});
 if(s.status===304||(s.status===200&&candidate))header("exercise");
 const before=state(s,arm,false,binding);
 if(before.cancels){add("exercise","cancel",{reason:"undefined"});if(before.underlying)add("exercise","underlying-cancel",{reason:"undefined"});}
 if(before.arrayBuffers)add("exercise","array-buffer");
 if(s.status===200&&!candidate&&s.body!=="gated"&&s.body!=="error")header("exercise");
 if(before.settled)add("exercise","outcome",expectedOutcome(s,arm,binding));
 if(s.body==="gated"){
  const accepted=!before.underlying;add("delivery","deliver",{accepted,bytes:accepted?bytes:0});
  if(accepted){add("delivery","enqueue",{bytes});add("delivery","stream-close");}
 }
 if(s.status===200&&!candidate&&s.body==="gated")header("delivery");
 if(!before.settled)add("delivery","outcome",expectedOutcome(s,arm,binding));
 return list;
}
export function normalised(row){
 const{arm,...value}=row;return{...value,events:row.events.map(({sequence,...event})=>text(event)).sort()};
}
export function correspondence(row){
 if(row.readErrorBinding===null)return normalised(row);
 const binding=row.readErrorBinding,canonical=error("calibrated-native-body-read-failure");
 const copy=JSON.parse(JSON.stringify(row,(_key,value)=>value&&typeof value==="object"&&!Array.isArray(value)&&value.name===binding.name&&value.message===binding.message&&value.status===binding.status&&value.key===binding.key?canonical:value));
 return normalised(copy);
}
export function desired(row){
 if(row.fatal!==null||row.unhandled.length||text(row.cleanup)!==text({bodyDisturbedOrNull:true,listenerRemoved:true,cancellationReleased:true}))return false;
 if(text(row.outcome)!==text(expectedOutcome(row.spec,"candidate",row.readErrorBinding)))return false;
 if(role(row.spec)!=="target")return row.beforeRelease.settled===(row.spec.body!=="gated");
 const s=row.beforeRelease;return s.settled&&s.arrayBuffers===0&&s.headerGets===1&&s.cancels===Number(row.spec.body!=="null");
}
export function verifyObservation(row,arm){
 const s=row.spec;assert.ok(["baseline","candidate"].includes(arm));assert.ok(specifications().some(spec=>text(spec)===text(s)));assert.equal(row.id,id(s));assert.equal(row.role,role(s));assert.equal(row.fatal,null,JSON.stringify(row.fatal));
 assert.equal(row.payloadText,payload());equal(row.payload,[...Buffer.from(payload())]);assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);equal(row.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
 if(s.body==="error"){assert.ok(row.readErrorBinding);equal(Object.keys(row.readErrorBinding).sort(),["key","message","name","status"]);assert.ok(["Error","TypeError","AbortError"].includes(row.readErrorBinding.name));assert.ok(typeof row.readErrorBinding.message==="string"&&row.readErrorBinding.message.length>0&&row.readErrorBinding.message.length<1024);assert.equal(row.readErrorBinding.status,null);assert.equal(row.readErrorBinding.key,null);}
 else assert.equal(row.readErrorBinding,null);
 equal(row.outcome,expectedOutcome(s,arm,row.readErrorBinding),`${row.id}: final result`);equal(row.beforeRelease,state(s,arm,false,row.readErrorBinding),`${row.id}: pre-delivery settlement/state`);equal(row.afterDelivery,state(s,arm,true,row.readErrorBinding),`${row.id}: post-delivery state`);equal(row.unhandled,[]);
 const final=state(s,arm,true,row.readErrorBinding);equal(row.finalState,{bodyUsed:final.bodyUsed,locked:final.locked});equal(row.cleanup,{bodyDisturbedOrNull:true,listenerRemoved:true,cancellationReleased:true});
 for(const[n,event]of row.events.entries())assert.equal(event.sequence,n);
 equal(row.events.map(({sequence,...event})=>event),expectedEvents(s,arm,row.readErrorBinding),`${row.id}: complete ordered phase ledger`);
 for(const scope of["setup","exercise","delivery","cleanup","all"]){
  const selected=row.events.filter(event=>scope==="all"||event.phase===scope),count=op=>selected.filter(event=>event.op===op).length;
  equal(row.work[scope],{fetches:count("fetch"),headerGets:count("header-get"),arrayBuffers:count("array-buffer"),cancels:count("cancel"),underlying:count("underlying-cancel"),deliveries:count("deliver"),events:selected.length});
 }
 assert.equal(desired(row),arm==="candidate"||role(s)!=="target");return true;
}
export function verifySemanticPair(b,c){
 assert.equal(b.id,c.id);assert.ok(role(b.spec).startsWith("semantic-"));equal(b.outcome,c.outcome);
 assert.equal(b.beforeRelease.settled,c.beforeRelease.settled);assert.equal(b.beforeRelease.arrayBuffers,1);assert.equal(c.beforeRelease.arrayBuffers,1);assert.equal(b.beforeRelease.headerGets,0);assert.equal(c.beforeRelease.headerGets,1);
 assert.equal(b.afterDelivery.headerGets,b.spec.body==="gated"?1:0);assert.equal(c.afterDelivery.headerGets,1);
 assert.equal(b.work.all.cancels,0);assert.equal(c.work.all.cancels,0);
 equal(b.events.filter(event=>event.op!=="header-get").map(({sequence,...event})=>event),c.events.filter(event=>event.op!=="header-get").map(({sequence,...event})=>event));
 return true;
}
async function build(commit,fixture){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map(),entry=fixture?"benchmarks/early-etag-validation/fixtures.ts":"src/index.ts";
 const result=await esbuild.build({absWorkingDir:root,stdin:{contents:`export * from "./${entry}";`,resolveDir:root,sourcefile:fixture?"p26-fixture.ts":"p26-api.ts",loader:"ts"},bundle:true,format:"esm",platform:"browser",target:"es2022",write:false,plugins:[{name:"exact-p26",setup(builder){
  builder.onLoad({filter:/\.ts$/},async({path:file})=>{const relative=path.relative(root,file).replaceAll("\\","/");assert.ok(fixture?relative==="benchmarks/early-etag-validation/fixtures.ts":relative.startsWith("src/"));const contents=norm(commit?execFileSync("git",["show",`${commit}:${relative}`],{cwd:root}):await readFile(file));loaded.set(relative,sha(contents));return{contents,loader:"ts"}});
 }}]});
 const code=result.outputFiles[0].text;return{code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256}))};
}
export async function buildApi(commit){const executable=await build(commit,false);return{api:await import(`data:text/javascript;base64,${Buffer.from(executable.code).toString("base64")}`),executable};}
export async function buildFixture(commit){return build(commit,true);}
async function verifyDerivatives(raw,file){
 const names=["trials.csv","success.svg","reads.svg"].map(suffix=>`${path.basename(file,".json")}-${suffix}`);equal(raw.derivatives.map(d=>d.path),names);
 const metrics=["fetches","headerGets","arrayBuffers","cancels","underlying","deliveries","events"],states=["settled","headerGets","arrayBuffers","cancels","underlying","bodyUsed","locked"];
 const header=["arm","reader","status","header","body","role","contract",...states.map(state=>`before.${state}`),...["setup","exercise","delivery","cleanup","all"].flatMap(phase=>metrics.map(metric=>`${phase}.${metric}`))];
 await Promise.all(raw.derivatives.map(async(derivative,index)=>{
  const bytes=await readFile(path.join(path.dirname(file),derivative.path));assert.equal(sha(bytes),derivative.sha256);
  if(index===0){
   const records=bytes.toString().trimEnd().split("\n").map(line=>line.split(","));equal(records.shift(),header);assert.equal(records.length,80);
   for(const[n,row]of raw.rows.entries())equal(records[n],[row.arm,row.spec.reader,row.spec.status,row.spec.header,row.spec.body,row.role,Number(desired(row)),...states.map(state=>Number(row.beforeRelease[state])),...["setup","exercise","delivery","cleanup","all"].flatMap(phase=>metrics.map(metric=>row.work[phase][metric]))].map(String),`CSV row ${n}`);
  }else{
   const svg=bytes.toString(),success=index===1,title=success?"Desired early-ETag contracts":"arrayBuffer starts on missing or empty ETags";
   assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">'));assert.ok(svg.includes(`<title>${title}</title>`));assert.ok(svg.includes("sixteen full-work controls and eight explicitly costed semantic controls"));assert.ok(svg.includes("ordering, not elapsed-time performance"));assert.ok(svg.includes("not clock latency, physical memory, CPU or HTTP/TCP"));
   const values=paths.flatMap(reader=>["baseline","candidate"].map(arm=>raw.rows.filter(row=>row.arm===arm&&row.spec.reader===reader).reduce((sum,row)=>sum+(success?Number(desired(row)):role(row.spec)==="target"?row.work.all.arrayBuffers:0),0))),maximum=Math.max(1,...values);
   const bars=[...svg.matchAll(/<rect data-reader="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(bars.length,4);
   for(const[n,bar]of bars.entries()){
    const reader=paths[Math.floor(n/2)],arm=n%2?"candidate":"baseline",count=values[n];
    equal(bar.slice(1),[reader,arm,String(count),"280",String(90+Math.floor(n/2)*70+n%2*14),(count/maximum*600).toFixed(2),"11",n%2?"#24834b":"#4267a4"],`SVG bar ${n}`);
    assert.ok(svg.includes(`<text x="10" y="${102+Math.floor(n/2)*70+n%2*14}" font-size="12">${reader}: ${arm} ${count}</text>`));
   }
  }
 }));
}
async function main(){
 const[file,nativeFile]=process.argv.slice(2),bytes=await readFile(file),raw=JSON.parse(bytes),git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.rows.length,80);assert.match(raw.sourceCommit,/^[0-9a-f]{40}$/);assert.equal(raw.fatal,null);
 const protocolBytes=norm(git("show",`${raw.sourceCommit}:benchmarks/early-etag-validation/protocol.json`)),protocol=JSON.parse(protocolBytes);
 assert.equal(sha(protocolBytes),raw.protocolSha256);assert.equal(sha(norm(git("show","bae41664f3e25552cc855b2f75da855b067d420a:benchmarks/early-etag-validation/protocol.json"))),raw.protocolSha256);
 assert.equal(raw.initialProtocol,"438832b3c3c51949185fb43ce865c7a7c15b28c4");assert.equal(raw.refinedProtocol,"bae41664f3e25552cc855b2f75da855b067d420a");equal(JSON.parse(norm(git("show",`${raw.initialProtocol}:benchmarks/early-etag-validation/protocol.json`))).matrix,protocol.matrix);
 assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.experiment,protocol.experiment);assert.ok(bytes.length<=protocol.limits.maximumRawBytes);assert.ok(Date.parse(raw.finishedAt)>=Date.parse(raw.startedAt));assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);
 equal(raw.production,["src/browser/remote-reader.ts"]);equal(norm(git("diff","--name-only",raw.baseline,raw.sourceCommit,"--","src")).trim().split("\n"),raw.production);
 const inputs=[...new Set([
  ...git("ls-tree","-r","--name-only",raw.sourceCommit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","native.config.ts","tsconfig.json"].map(file=>`benchmarks/early-etag-validation/${file}`),
  ...["fixtures.ts","verify.mjs","verify.d.mts"].map(file=>`benchmarks/discarded-response-bodies/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();equal(raw.source.map(input=>input.path),inputs);
 for(const input of raw.source){assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${input.path}`))),input.sha256);assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256);}
 equal(await buildFixture(raw.sourceCommit),raw.fixture);assert.equal(raw.fixture.loaded.length,1);const {runCase}=await import("./fixtures.ts");
 for(const arm of["baseline","candidate"]){
  const rows=raw.rows.filter(row=>row.arm===arm);assert.equal(rows.length,40);equal(rows.map(row=>row.id).sort(),specifications().map(id).sort());
  const built=await buildApi(arm==="baseline"?raw.baseline:raw.sourceCommit);equal(built.executable,raw.executables[arm]);assert.equal(built.executable.loaded.length,19);
  for(const row of rows){verifyObservation(row,arm);const replay=await runCase(built.api,row.spec);verifyObservation(replay,arm);equal(normalised(replay),normalised(row),"Complete exact same-runtime replay");}
 }
 const pairs=specifications().map(spec=>{const b=raw.rows.find(row=>row.arm==="baseline"&&row.id===id(spec)),c=raw.rows.find(row=>row.arm==="candidate"&&row.id===id(spec)),kind=role(spec);if(kind==="full-work")equal(normalised(b),normalised(c));if(kind.startsWith("semantic-"))verifySemanticPair(b,c);return{id:id(spec),role:kind,completeWorkEqual:kind==="full-work"?true:null,semanticVerified:kind.startsWith("semantic-")?true:null,semanticError:null}});
 equal(raw.pairs,pairs);assert.equal(pairs.filter(pair=>pair.role==="full-work").length,16);assert.equal(pairs.filter(pair=>pair.role.startsWith("semantic-")).length,8);assert.equal(raw.rows.filter(row=>row.arm==="candidate"&&desired(row)).length,40);assert.equal(raw.rows.filter(row=>row.arm==="baseline"&&desired(row)).length,24);
 equal(raw.gates,{rows:true,fullControls:true,semanticControls:true,source:true,candidateContracts:true,baselineContracts:true});await verifyDerivatives(raw,file);
 if(nativeFile){
  const nativeBytes=await readFile(nativeFile);assert.ok(nativeBytes.length<=protocol.limits.maximumNativeBytes);const native=JSON.parse(nativeBytes),observations=[],attachments=[];
  assert.equal(native.stats.expected,120);assert.equal(native.stats.unexpected,0);assert.equal(native.stats.flaky,0);assert.equal(native.stats.skipped,0);assert.equal(native.errors.length,0);assert.ok(native.stats.duration<900000);
  assert.equal(native.config.workers,3);assert.ok(native.config.webServer==null);equal(native.config.projects.map(project=>project.name).sort(),["chromium","firefox","webkit"]);assert.ok(native.config.projects.every(project=>project.retries===0));let tests=0;
  function walk(suites){for(const suite of suites){
   for(const spec of suite.specs??[])for(const test of spec.tests){
    tests++;assert.equal(spec.ok,true);assert.equal(test.expectedStatus,"passed");assert.equal(test.status,"expected");assert.equal(test.results.length,1);
    const result=test.results[0];assert.equal(result.status,"passed");assert.equal(result.retry,0);const selected=result.attachments.filter(attachment=>attachment.name.startsWith("early-etag-"));equal(selected.map(attachment=>attachment.name).sort(),["early-etag-baseline","early-etag-candidate"]);
    for(const attachment of selected){
     const body=Buffer.from(attachment.body,"base64"),envelope=JSON.parse(body);assert.equal(attachment.name,`early-etag-${envelope.arm}`);assert.equal(spec.title,envelope.observation.id);assert.ok(typeof envelope.browserVersion==="string"&&envelope.browserVersion.length>0);
     assert.equal(envelope.sourceCommit,envelope.arm==="baseline"?raw.baseline:raw.sourceCommit);assert.equal(envelope.executableSha256,raw.executables[envelope.arm].sha256);assert.equal(envelope.fixtureSha256,raw.fixture.sha256);assert.equal(envelope.transport,"json-text");verifyObservation(envelope.observation,envelope.arm);
     const node=raw.rows.find(row=>row.arm===envelope.arm&&row.id===envelope.observation.id);equal(correspondence(envelope.observation),correspondence(node),"Native correspondence with only calibrated body-read projection");
     observations.push({engine:test.projectName,...envelope});attachments.push({engine:test.projectName,case:spec.title,arm:envelope.arm,bytes:body.length,sha256:sha(body)});
    }
   }walk(suite.suites??[]);
  }}
  walk(native.suites);assert.equal(tests,120);assert.equal(observations.length,240);
  for(const engine of["chromium","firefox","webkit"]){
   assert.equal(observations.filter(row=>row.engine===engine).length,80);assert.equal(new Set(observations.filter(row=>row.engine===engine).map(row=>row.browserVersion)).size,1);
   for(const spec of specifications()){
    const b=observations.find(row=>row.engine===engine&&row.arm==="baseline"&&row.observation.id===id(spec)),c=observations.find(row=>row.engine===engine&&row.arm==="candidate"&&row.observation.id===id(spec));assert.ok(b&&c);
    if(role(spec)==="full-work")equal(normalised(b.observation),normalised(c.observation));if(role(spec).startsWith("semantic-"))verifySemanticPair(b.observation,c.observation);
   }
  }
  console.log(JSON.stringify({nativeVerified:true,tests:120,observations:240,fullControls:48,semanticControls:24,versions:Object.fromEntries(["chromium","firefox","webkit"].map(engine=>[engine,observations.find(row=>row.engine===engine).browserVersion])),attachments}));
 }
 console.log(JSON.stringify({verified:true,rows:80,replays:80,fullControls:16,semanticControls:8,inputs:raw.source.length,apiModulesPerArm:19,fixtureModules:1}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
