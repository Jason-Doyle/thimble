import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {root,sha,norm,currentAssets,ordinaryImportGraph} from "./assets.mjs";
export {root,sha,norm};
export const AUTHORITATIVE_PROTOCOL="e4c83829410fe6d211db2e10e9bdc81a3899eef2";
export const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
export const text=value=>value===null||typeof value!=="object"?JSON.stringify(value):Array.isArray(value)?`[${value.map(text).join(",")}]`:`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${text(value[key])}`).join(",")}}`;
export const equal=(a,b,message="JSON equality")=>assert.equal(text(a),text(b),message);
const here=path.dirname(fileURLToPath(import.meta.url));
export const recipes=["publication-gap","remote-overlap","sequential-cold","warm-hit","different-keys","different-clients","remote-failure-retry","logout-during-fill"];
export const faultNames=["wrong-document","wrong-index-plan","fulfilled-logout","logout-publication","missing-caller","extra-remote"];
export const specifications=()=>recipes.flatMap(recipe=>["snapshot-point","trie-point","index-covered"].flatMap(path=>[2,8].map(fanout=>({recipe,path,payload:"multibyte",fanout,replicate:0}))));
export const id=spec=>[spec.recipe,spec.path,spec.payload,spec.fanout,spec.replicate].join("/");
export function expectedWork(spec){
 if(["sequential-cold","different-keys","different-clients"].includes(spec.recipe))return[spec.fanout,spec.fanout];
 if(spec.recipe==="warm-hit")return[0,0];if(spec.recipe==="remote-failure-retry")return[2,1];if(spec.recipe==="logout-during-fill")return[1,0];return[1,1];
}
export async function verifyProtocol(){
 const body=norm(await readFile(path.join(here,"protocol.json"))),published=norm(git("show",`${AUTHORITATIVE_PROTOCOL}:benchmarks/current-sdk-regression/protocol.json`));assert.equal(sha(body),sha(published));
 const p=JSON.parse(body);equal(p.scope.production,[]);equal(p.matrix.recipes,recipes);equal(p.matrix.paths,["snapshot-point","trie-point","index-covered"]);equal(p.matrix.fanouts,[2,8]);equal(p.matrix.syntheticFaults,faultNames);
 equal([p.matrix.actualCurrentCases,p.matrix.syntheticFaultCases,p.matrix.localInputs,p.matrix.localOracleRows],[48,6,54,108]);assert.equal(p.matrix.native.tests,144);assert.equal(p.preparation.mustPrecedeFreeze,true);return p;
}
export function verifyObservation(row){
 const s=row.spec;assert.ok(specifications().some(spec=>text(spec)===text(s)));assert.equal(row.id,id(s));assert.equal(row.fatal,null,JSON.stringify(row.fatal));equal(row.cleanup,{empty:true,restored:true});assert.equal(row.inputsUnchanged,true);assert.equal(row.ownership.detached,true);assert.ok(["native","model"].includes(row.lockProvider));
 const[reads,pubs]=expectedWork(s);assert.equal(row.work.exercise.remoteAttempts,reads);assert.equal(row.work.exercise.publications,pubs);assert.equal(row.work.exercise.persistentSets,pubs);
 const separate=["different-keys","different-clients"].includes(s.recipe),retry=s.recipe==="remote-failure-retry",logout=s.recipe==="logout-during-fill",expectedCount=s.fanout+Number(retry),seen=new Set();
 assert.equal(row.fixtures.length,separate?s.fanout:1);assert.equal(row.outcomes.length,expectedCount);
 const expectedValue=owner=>{
  const document=row.fixtures[owner].document;assert.equal(document.id,"record");assert.equal(document.kind,"kept");equal(document.label,{text:"caf\u00e9-\u96ea",detail:{count:owner+1}});
  return s.path==="index-covered"?{documents:[{id:document.id,label:document.label}],plan:"index",indexName:"by-kind",scannedDocuments:1}:document;
 };
 let fulfilled=0;
 for(const outcome of row.outcomes){
  const key=`${outcome.round}/${outcome.caller}`;assert.equal(seen.has(key),false);seen.add(key);assert.ok(Number.isInteger(outcome.caller)&&outcome.caller>=0&&outcome.caller<s.fanout);assert.equal(outcome.owner,separate?outcome.caller:0);
  assert.ok(outcome.round===0||retry&&outcome.round===1&&outcome.caller===0);
  if(outcome.round===0&&(retry||logout)){
   assert.equal(outcome.status,"rejected");
   if(logout)equal(outcome.error,{name:"Error",message:"ThimbleDB client is logged out",status:null});
   else{assert.equal(outcome.error.name,"HttpObjectReadError");assert.equal(outcome.error.status,503);assert.ok(typeof outcome.error.message==="string")}
  }else{assert.equal(outcome.status,"fulfilled");equal(outcome.value,expectedValue(outcome.owner));fulfilled++}
 }
 for(let caller=0;caller<s.fanout;caller++)assert.ok(seen.has(`0/${caller}`));if(retry)assert.ok(seen.has("1/0"));
 assert.equal(row.ownership.probes.length,fulfilled);
 for(const probe of row.ownership.probes){
  const expected=expectedValue(probe.owner),mutated=JSON.parse(JSON.stringify(expected)),document=s.path==="index-covered"?mutated.documents[0]:mutated;document.label.detail.count+=100;
  equal(probe.before,expected);equal(probe.requery,expected);equal(probe.mutated,mutated);
 }
 const phases=["setup","exercise","ownership","cleanup"],stores=new Map(),pending=new Map(),active=new Set(),remotePending=new Map();let phase=0;
 const objects=new Map();
 for(const fixture of row.fixtures){
  const owner=s.recipe==="different-clients"?fixture.owner:0;if(!objects.has(owner))objects.set(owner,new Map());
  for(const object of fixture.objects)objects.get(owner).set(object.key,object);
 }
 for(const[n,event]of row.events.entries()){
  assert.equal(event.sequence,n);const next=phases.indexOf(event.phase);assert.ok(next>=phase);phase=next;
  const owner=event.owner??0;if(!stores.has(owner))stores.set(owner,new Map());const store=stores.get(owner),available=objects.get(owner);
  if(event.op==="persistent-set")store.set(event.entry.key,event.entry);
  if(event.op==="persistent-get")equal(event.value,store.get(event.key)??null,"Exact persistent delegate result");
  if(event.op==="persistent-delete")store.delete(event.key);
  if(["persistent-clear","persistent-destroy"].includes(event.op))store.clear();
  if(event.op==="cache-get"&&event.value!==null){
   const object=available.get(event.key);assert.ok(object);equal(event.value.value,object.value);assert.equal(event.value.etag,object.etag);
  }
  if(event.op==="remote-request"){
   assert.ok(available.has(event.key));assert.equal(event.ifNoneMatch,null);const key=`${owner}/${event.key}`;remotePending.set(key,(remotePending.get(key)??0)+1);
  }
  if(event.op==="remote-result"){
   const key=`${owner}/${event.key}`,object=available.get(event.key);assert.ok(remotePending.get(key)>0);remotePending.set(key,remotePending.get(key)-1);
   equal(event.response,{status:"found",key:event.key,etag:object.etag,value:object.value,bytes:Buffer.byteLength(JSON.stringify(object.value))});
  }
  if(event.op==="remote-error"){
   assert.equal(retry,true);assert.equal(event.phase,"exercise");assert.equal(event.error.status,503);const key=`${owner}/${event.key}`;assert.ok(remotePending.get(key)>0);remotePending.set(key,remotePending.get(key)-1);
  }
  if(event.op==="lock-request")pending.set(event.key,(pending.get(event.key)??0)+1);
  if(event.op==="lock-enter"){assert.ok(pending.get(event.key)>0);assert.equal(active.has(event.key),false);active.add(event.key)}
  if(event.op==="lock-exit"){assert.equal(active.has(event.key),true);active.delete(event.key);pending.set(event.key,pending.get(event.key)-1)}
 }
 assert.equal(active.size,0);assert.ok([...pending.values()].every(value=>value===0));assert.ok([...remotePending.values()].every(value=>value===0));assert.ok([...stores.values()].every(store=>store.size===0));
 for(const scope of["exercise","all"]){
  const events=row.events.filter(event=>scope==="all"||event.phase===scope),count=op=>events.filter(event=>event.op===op).length;
  equal(row.work[scope],{remoteAttempts:count("remote-request"),publications:count("cache-set-done"),persistentSets:count("persistent-set"),delegateCalls:events.filter(event=>event.op.startsWith("persistent-")).length,cacheGets:count("cache-get")});
 }
 let clonePhase=0;
 for(const clone of row.clones){const next=phases.indexOf(clone.phase);assert.ok(next>=clonePhase);clonePhase=next;assert.equal(clone.error,undefined);equal(clone.output,clone.input,"Complete structuredClone input/output")}
 return true;
}
export function normalised(row){
 const{events,clones,...rest}=row;return{...rest,events:events.map(({sequence,...event})=>text(event)).sort(),clones:clones.map(text).sort()};
}
export function sourceInputs(commit){
 return[...new Set([
  ...git("ls-tree","-r","--name-only",commit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","cases.ts","assets.mjs","assets.d.mts","native.ts","native.config.ts","tsconfig.json","legacy-vitest.config.mjs","verify.mjs","verify.d.mts","formats.mjs","run.mjs"].map(file=>`benchmarks/current-sdk-regression/${file}`),
  ...["fixtures.ts","protocol.json","results/local-2026-12-04.json"].map(file=>`benchmarks/immutable-fill-coalescing/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();
}
export function verifyScope(commit){
 const base="43255db4bd0db64744ab86f99bea9f87a3e24632";
 assert.equal(norm(git("diff","--name-only",base,commit,"--","src","package.json","package-lock.json",".github","benchmarks/immutable-fill-coalescing")).trim(),"");
 const unit="tests/browser-immutable-fills.test.ts",before=norm(git("show",`${base}:${unit}`)),after=norm(git("show",`${commit}:${unit}`)),marker='  it.each(["none", "locations"] as const)';
 assert.equal(after.slice(after.indexOf(marker)),before.slice(before.indexOf(marker)),"Existing policy and authorisation tests preserved");
 const browser=norm(git("show",`${commit}:tests/e2e/immutable-fills.spec.ts`));
 assert.ok(browser.includes('import(`${location.origin}/src/index.ts`)'));assert.ok(!browser.includes("retained.executables")&&!browser.includes("executable.code")&&!browser.includes("readFileSync")&&!browser.includes("/__p20__/")&&!browser.includes("local-2026-12-04.json"));
}
export async function verifyPreparation(file){
 const p=JSON.parse(await readFile(file));assert.equal(p.verified,true);assert.equal(p.preparationOnly,true);assert.equal(p.frozen,false);assert.equal(p.depth,1);assert.equal(p.ordinaryUnit.passed,58);assert.equal(p.ordinaryBrowser.expected,144);assert.equal(p.ordinaryBrowser.unexpected,0);assert.ok(p.missingHistoricalCommits.every(commit=>!commit.present));assert.equal(p.noHistoryFetch,true);
 for(const input of p.validatedSources)assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256,"Ordinary source changed after shallow validation");
 equal(await ordinaryImportGraph(),p.ordinaryImportGraph);return p;
}
let instance=0;
export async function freshApi(assets,spec){
 return import(`data:text/javascript;base64,${Buffer.from(assets.api.code).toString("base64")}#p30-${encodeURIComponent(id(spec))}-${++instance}`);
}
export async function archivedReference(){
 const file="benchmarks/immutable-fill-coalescing/results/local-2026-12-04.json",body=await readFile(path.join(root,...file.split("/"))),retained=JSON.parse(body),modules=[];
 for(const module of retained.executables.candidate.loaded){const currentSha256=sha(norm(await readFile(path.join(root,...module.path.split("/")))));modules.push({...module,currentSha256,current:module.sha256===currentSha256})}
 return{path:file,sha256:sha(body),sourceCommit:retained.sourceCommit,projectModules:modules,changedFromCurrent:modules.filter(module=>!module.current).map(module=>module.path),metadataOnly:true,noArchivedProductExecuted:true};
}
export function oracleTruth(input){
 return{"legacy-qualified-browser":input.kind==="actual"||!["logout-publication","extra-remote"].includes(input.fault),"current-shared":input.kind==="actual"};
}
export function verifyInputs(inputs,rows){
 assert.equal(inputs.length,54);assert.equal(rows.length,108);assert.equal(new Set(inputs.map(input=>input.id)).size,54);
 const actual=inputs.filter(input=>input.kind==="actual"),faults=inputs.filter(input=>input.kind==="oracle-fault");equal(actual.map(input=>input.id).sort(),specifications().map(id).sort());equal(faults.map(input=>input.fault).sort(),[...faultNames].sort());
 for(const input of inputs){
  if(input.kind==="actual"){assert.equal(input.valid,true);verifyObservation(input.observation)}
  else{assert.equal(input.valid,false);assert.equal(input.id,`${input.baseId}#${input.fault}`);assert.equal(input.baseId,id(input.observation.spec))}
  const truth=oracleTruth(input),selected=rows.filter(row=>row.inputId===input.id);assert.equal(selected.length,2);
  for(const oracle of["legacy-qualified-browser","current-shared"]){
   const row=selected.find(row=>row.oracle===oracle);assert.ok(row);assert.equal(row.accepted,truth[oracle]);assert.equal(row.correct,row.accepted===input.valid);assert.equal(row.error===null,row.accepted);
  }
  if(input.valid)equal(selected.map(({oracle,...rest})=>rest)[0],selected.map(({oracle,...rest})=>rest)[1],"Complete accepted oracle control");
 }
 assert.equal(rows.filter(row=>row.oracle==="legacy-qualified-browser"&&row.correct).length,50);assert.equal(rows.filter(row=>row.oracle==="current-shared"&&row.correct).length,54);
 return true;
}
export function verifyFormats(inputs,rows,formats){
 const metrics=["remoteAttempts","publications","persistentSets","delegateCalls","cacheGets"],header=["inputId","kind","fault","recipe","path","fanout","oracle","expectedAccepted","accepted","correct",...metrics,"outcomes","lockProvider","cleanupEmpty","restored"],lines=formats.csv.trimEnd().split("\n").map(line=>line.split(",")),byId=new Map(inputs.map(input=>[input.id,input]));
 equal(lines.shift(),header);assert.equal(lines.length,rows.length);
 for(const[n,row]of rows.entries()){
  const input=byId.get(row.inputId),o=input.observation,s=o.spec;
  equal(lines[n],[input.id,input.kind,input.fault??"",s.recipe,s.path,s.fanout,row.oracle,Number(input.valid),Number(row.accepted),Number(row.correct),...metrics.map(metric=>o.work.exercise[metric]),o.outcomes.length,o.lockProvider,Number(o.cleanup.empty),Number(o.cleanup.restored)].map(String),`CSV row ${n}`);
 }
 const decision=formats.decisions;assert.ok(decision.includes("<title>Current-observation assertion accuracy</title>"));assert.ok(decision.includes("Synthetic faults are not product incidents"));
 const groups=["valid","faults"],oracles=["legacy-qualified-browser","current-shared"],count=(group,oracle)=>rows.filter(row=>row.oracle===oracle&&byId.get(row.inputId).valid===(group==="valid")&&row.correct).length,max=Math.max(1,...groups.flatMap(group=>oracles.map(oracle=>count(group,oracle)))),bars=[...decision.matchAll(/<rect data-group="([^"]+)" data-oracle="([^"]+)" data-count="([^"]+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(bars.length,4);
 for(const[n,bar]of bars.entries()){
  const group=groups[Math.floor(n/2)],oracle=oracles[n%2],value=count(group,oracle);equal(bar.slice(1),[group,oracle,String(value),"350",String(90+Math.floor(n/2)*70+n%2*16),(value/max*600).toFixed(2),"12",n%2?"#24834b":"#4267a4"]);
  assert.ok(decision.includes(`<text x="10" y="${102+Math.floor(n/2)*70+n%2*16}" font-size="12">${group}: ${oracle} ${value}</text>`));
 }
 const work=formats.work;assert.ok(work.includes("<title>Current-SDK exercise interfaces</title>"));assert.ok(work.includes("No saved-SDK performance comparison"));
 const workMetrics=["remoteAttempts","publications"],total=(recipe,metric)=>inputs.filter(input=>input.kind==="actual"&&input.observation.spec.recipe===recipe).reduce((sum,input)=>sum+input.observation.work.exercise[metric],0),workMax=Math.max(1,...recipes.flatMap(recipe=>workMetrics.map(metric=>total(recipe,metric)))),workBars=[...work.matchAll(/<rect data-recipe="([^"]+)" data-metric="([^"]+)" data-count="([^"]+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(workBars.length,16);
 for(const[n,bar]of workBars.entries()){
  const recipe=recipes[Math.floor(n/2)],metric=workMetrics[n%2],value=total(recipe,metric);equal(bar.slice(1),[recipe,metric,String(value),"380",String(85+Math.floor(n/2)*60+n%2*14),(value/workMax*650).toFixed(2),"11",n%2?"#24834b":"#4267a4"]);
  assert.ok(work.includes(`<text x="10" y="${97+Math.floor(n/2)*60+n%2*14}" font-size="12">${recipe}: ${metric} ${value}</text>`));
 }
 return true;
}
export async function verifyNativeFile(file,assets,sourceCommit,preparation=false){
 const native=JSON.parse(await readFile(file));assert.equal(native.stats.expected,144);assert.equal(native.stats.unexpected,0);assert.equal(native.stats.skipped,0);assert.equal(native.stats.flaky,0);assert.equal(native.config.workers,3);
 const captured=[],visit=suites=>{for(const suite of suites??[]){for(const spec of suite.specs??[])for(const test of spec.tests??[]){
  assert.equal(test.status,"expected");assert.equal(test.results.length,1);const result=test.results[0];assert.equal(result.status,"passed");
  const attachment=name=>{const data=result.attachments.find(item=>item.name===name);assert.ok(data);return JSON.parse(Buffer.from(data.body,"base64").toString())};
  captured.push({project:test.projectId,current:attachment("immutable-fill-current"),provenance:attachment("p30-current-source")});
 }visit(suite.suites)}};visit(native.suites);assert.equal(captured.length,144);
 for(const project of["chromium","firefox","webkit"]){
  const selected=captured.filter(row=>row.project===project);assert.equal(selected.length,48);equal(selected.map(row=>row.current.envelope.observation.id).sort(),specifications().map(id).sort());
  for(const{current,provenance}of selected){
   const row=current.envelope.observation;verifyObservation(row);assert.equal(row.lockProvider,"native");assert.equal(current.target,"/src/index.ts");equal(current.envelope.globalsRestored,{clock:true,clone:true,locks:true});assert.equal(Object.hasOwn(current.envelope.transportSentinel,"__proto__"),true);equal(current.envelope.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
   assert.equal(provenance.preparation,preparation);assert.equal(provenance.sourceCommit,sourceCommit);assert.equal(provenance.api.sha256,assets.api.sha256);equal(provenance.api.loaded,assets.api.loaded);assert.equal(provenance.driver.sha256,assets.driver.sha256);equal(provenance.ordinaryTest,assets.ordinaryTest);equal(provenance.contract,assets.contract);assert.equal(provenance.requests.filter(path=>path==="/src/index.ts").length,1);assert.ok(!provenance.requests.some(path=>path.includes("/__p20__/")));
  }
 }
 return captured;
}
async function main(){
 const[file,nativeFile]=process.argv.slice(2),bytes=await readFile(file),raw=JSON.parse(bytes),protocol=await verifyProtocol();
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.authoritativeProtocol,AUTHORITATIVE_PROTOCOL);assert.equal(raw.protocolSha256,sha(norm(git("show",`${raw.sourceCommit}:benchmarks/current-sdk-regression/protocol.json`))));verifyScope(raw.sourceCommit);
 equal(raw.source.map(input=>input.path),sourceInputs(raw.sourceCommit));
 for(const input of raw.source){assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${input.path}`))),input.sha256);assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256)}
 const assets=await currentAssets();equal(raw.assets,assets);equal(raw.archivedReference,await archivedReference());assert.equal(raw.archivedReference.changedFromCurrent.length,5);equal(raw.ordinaryImportGraph,await ordinaryImportGraph());
 for(const input of raw.preparation.validatedSources)assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256);
 assert.equal(raw.preparation.depth,1);assert.equal(raw.preparation.ordinaryUnit.passed,58);assert.equal(raw.preparation.ordinaryBrowser.expected,144);assert.equal(raw.preparation.noHistoryFetch,true);
 assert.ok(bytes.length<=protocol.limits.maximumRawBytes);assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);verifyInputs(raw.inputs,raw.rows);
 const{runCase}=await import("../immutable-fill-coalescing/fixtures.ts"),{mutate,faultSpec,classify}=await import("./cases.ts");
 for(const input of raw.inputs){
  if(input.kind==="actual"){const replay=await runCase(await freshApi(assets,input.observation.spec),input.observation.spec);verifyObservation(replay);equal(normalised(replay),normalised(input.observation),"Complete current-source Node replay")}
  else{const base=raw.inputs.find(value=>value.kind==="actual"&&value.id===input.baseId);assert.ok(base);equal(input.observation.spec,faultSpec(input.fault));equal(input.observation,mutate(base.observation,input.fault),"Exact labelled synthetic fault")}
  for(const oracle of["legacy-qualified-browser","current-shared"])equal(classify(input.observation,input.observation.spec,oracle),(({accepted,error})=>({accepted,error}))(raw.rows.find(row=>row.inputId===input.id&&row.oracle===oracle)));
 }
 const rendered={};for(const[index,derivative]of raw.derivatives.entries()){const body=await readFile(path.join(path.dirname(file),derivative.path));assert.equal(sha(body),derivative.sha256);rendered[["csv","decisions","work"][index]]=body.toString()}verifyFormats(raw.inputs,raw.rows,rendered);
 if(nativeFile)await verifyNativeFile(nativeFile,assets,raw.sourceCommit);
 console.log(JSON.stringify({verified:true,localInputs:54,oracleRows:108,actualReplays:48,syntheticFaults:6,completeAcceptedControls:48,decisionOnlyRejectControls:2,sourceInputs:raw.source.length,currentSdkModules:19,ordinaryProjectModules:raw.ordinaryImportGraph.loaded.length,shallowUnitPassed:58,shallowBrowserPassed:144,nativeObservations:nativeFile?144:0}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
