import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
export const AUTHORITATIVE_PROTOCOL="66d5c80f716ee13121ea79db275bcf8bd6a1732b";
export const sha=body=>createHash("sha256").update(body).digest("hex");
export const norm=body=>body.toString().replace(/\r\n/g,"\n");
export const text=value=>value===null||typeof value!=="object"?JSON.stringify(value):Array.isArray(value)?`[${value.map(text).join(",")}]`:`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${text(value[key])}`).join(",")}}`;
export const equal=(a,b,message="JSON equality")=>assert.equal(text(a),text(b),message);
export const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
export const specifications=()=>["snapshot-point","trie-point","index-covered"].flatMap(path=>[2,8].flatMap(fanout=>(fanout===2?[1,2]:[1,3,7,8]).flatMap(admitted=>["historical-p20","qualified-p20"].map(product=>({path,fanout,admitted,product})))));
export const id=spec=>[spec.path,spec.fanout,spec.admitted,spec.product].join("/");
export const faults=["fulfilled-caller","wrong-error","missing-caller","duplicate-caller","zero-reads","excess-reads","fractional-reads","publication","persistent-set"];
export async function verifyProtocol(){
 const body=norm(await readFile(path.join(here,"protocol.json"))),published=norm(git("show",`${AUTHORITATIVE_PROTOCOL}:benchmarks/lifecycle-logout-regression/protocol.json`));assert.equal(sha(body),sha(published));
 const protocol=JSON.parse(body);equal(protocol.scope.production,[]);equal(protocol.matrix.paths,["snapshot-point","trie-point","index-covered"]);equal(protocol.matrix.fanouts,{"2":[1,2],"8":[1,3,7,8]});equal(protocol.matrix.productVariants,["historical-p20","qualified-p20"]);equal(protocol.matrix.oracleMutations,faults);
 equal([protocol.matrix.actualObservationsPerRuntime,protocol.matrix.syntheticInvalidObservations,protocol.matrix.localInputs,protocol.matrix.localOracleRows],[36,54,90,180]);
 equal([protocol.matrix.completeAcceptedControls,protocol.matrix.decisionOnlyRejectControls],[24,30]);assert.equal(protocol.matrix.native.tests,108);return protocol;
}
let retained;
export async function products(){
 if(!retained){
  const asset="benchmarks/immutable-fill-coalescing/results/local-2026-12-04.json",bytes=git("show",`43255db4bd0db64744ab86f99bea9f87a3e24632:${asset}`),original=JSON.parse(bytes);
  retained={asset,sha256:sha(bytes),variants:{}};
  for(const[name,arm]of[["historical-p20","baseline"],["qualified-p20","candidate"]]){
   const executable=original.executables[arm],commit=arm==="baseline"?original.baseline:original.sourceCommit;
   assert.equal(sha(executable.code),executable.sha256);assert.equal(executable.loaded.length,19);
   for(const module of executable.loaded)assert.equal(sha(norm(git("show",`${commit}:${module.path}`))),module.sha256);
   retained.variants[name]={sourceCommit:commit,...executable};
  }
 }
 return retained;
}
export async function freshApi(spec){
 const product=(await products()).variants[spec.product];
 return import(`data:text/javascript;base64,${Buffer.from(product.code).toString("base64")}#p29-${encodeURIComponent(id(spec))}`);
}
export async function fixtureBundle(commit){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map();
 const result=await esbuild.build({absWorkingDir:root,stdin:{contents:'export * from "./benchmarks/lifecycle-logout-regression/fixtures.ts";',resolveDir:root,sourcefile:"p29-fixture.ts",loader:"ts"},bundle:true,format:"esm",platform:"browser",target:"es2022",write:false,plugins:[{name:"exact-p29-fixture",setup(builder){
  builder.onLoad({filter:/\.ts$/},async({path:file})=>{
   const relative=path.relative(root,file).replaceAll("\\","/");assert.ok(relative.startsWith("benchmarks/lifecycle-logout-regression/"));
   const contents=norm(commit?git("show",`${commit}:${relative}`):await readFile(file));loaded.set(relative,sha(contents));return{contents,loader:"ts"};
  });
 }}]});
 const code=result.outputFiles[0].text;assert.equal(loaded.size,2);return{code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256}))};
}
export function verifyObservation(row){
 const s=row.spec;assert.ok(specifications().some(spec=>text(spec)===text(s)));assert.equal(row.id,id(s));assert.equal(row.fatal,null,JSON.stringify(row.fatal));assert.equal(row.inputsUnchanged,true);assert.equal(row.ownership.detached,true);equal(row.cleanup,{empty:true,restored:true});assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);equal(row.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
 const reads=s.product==="historical-p20"?s.admitted:1;
 equal(row.outcomes,Array.from({length:s.fanout},(_,caller)=>({caller,owner:0,round:0,status:"rejected",error:{name:"Error",message:"ThimbleDB client is logged out",status:null}})));
 equal(row.work.exercise,{remoteAttempts:reads,publications:0,persistentSets:0});assert.equal(row.binding.misses,s.fanout);assert.equal(row.binding.publicationRequests,reads);assert.ok(["native","model"].includes(row.binding.lockProvider));assert.equal(row.metrics.memoryEntries,0);
 const events=row.events;for(const[n,event]of events.entries())assert.equal(event.sequence,n);
 const exercise=events.filter(event=>event.phase==="exercise"),selected=op=>exercise.filter(event=>event.op===op),logout=events.findIndex(event=>event.op==="logout-start"),release=events.findIndex(event=>event.op==="release-target-misses");
 assert.ok(logout>0&&release>logout);equal(selected("caller-start").map(event=>event.caller),Array.from({length:s.fanout},(_,n)=>n));assert.equal(selected("caller-rejected").length,s.fanout);assert.equal(selected("caller-fulfilled").length,0);
 equal(selected("target-miss").map(event=>({ordinal:event.ordinal,held:event.held})),Array.from({length:s.fanout},(_,n)=>({ordinal:n+1,held:n+1>s.admitted})));
 equal(selected("target-miss-return").map(event=>event.ordinal).sort((a,b)=>a-b),Array.from({length:s.fanout},(_,n)=>n+1));
 for(const event of selected("target-miss"))assert.ok(event.sequence<logout);
 for(const event of selected("target-miss-return"))assert.ok(event.ordinal>s.admitted?event.sequence>release:event.sequence<logout);
 assert.equal(selected("remote-request").length,reads);assert.equal(selected("remote-result").length,reads);assert.equal(selected("cache-set").length,0);assert.equal(selected("cache-set-done").length,0);assert.equal(selected("persistent-set").length,0);
 const target=row.fixture.objects.find(object=>object.key===row.fixture.targetKey);assert.ok(target);assert.equal(row.fixture.document.id,"record");equal(row.fixture.document.label,{text:"caf\u00e9-\u96ea",detail:{count:1}});
 for(const event of selected("remote-request")){assert.equal(event.key,row.fixture.targetKey);assert.equal(event.ifNoneMatch,null);assert.ok(event.sequence<logout)}
 const response={status:"found",key:target.key,etag:target.etag,value:target.value,bytes:Buffer.byteLength(JSON.stringify(target.value))};
 for(const event of selected("remote-result"))equal(event,{sequence:event.sequence,phase:"exercise",op:"remote-result",key:target.key,response});
 equal(selected("logout-start").map(({misses,publicationRequests})=>({misses,publicationRequests})),[{misses:s.fanout,publicationRequests:reads}]);
 const stored=new Map(),pending=new Map(),active=new Set();
 for(const event of events){
  if(event.op==="persistent-set")stored.set(event.entry.key,event.entry);
  if(event.op==="persistent-get")equal(event.value,stored.get(event.key)??null,"Exact persistent delegate state");
  if(event.op==="persistent-delete")stored.delete(event.key);
  if(["persistent-clear","persistent-destroy"].includes(event.op))stored.clear();
  if(event.op==="lock-request")pending.set(event.key,(pending.get(event.key)??0)+1);
  if(event.op==="lock-enter"){assert.ok(pending.get(event.key)>0);assert.equal(active.has(event.key),false);active.add(event.key)}
  if(event.op==="lock-exit"){assert.equal(active.has(event.key),true);active.delete(event.key);pending.set(event.key,pending.get(event.key)-1)}
 }
 assert.equal(stored.size,0);assert.equal(active.size,0);assert.ok([...pending.values()].every(value=>value===0));
 return true;
}
export function normalised(row){
 const {events,...rest}=row;return{...rest,events:events.map(({sequence,...event})=>text(event)).sort()};
}
export function oracleTruth(input){
 const valid=input.kind==="actual",legacyAccept=valid?(input.observation.spec.product==="qualified-p20"||input.observation.spec.admitted===input.observation.spec.fanout):["fulfilled-caller","wrong-error","missing-caller","duplicate-caller"].includes(input.mutation);
 return{legacy:legacyAccept,lifecycle:valid};
}
export function sourceInputs(commit){
 return[...new Set([
  ...git("ls-tree","-r","--name-only",commit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","assert-logout.ts","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","formats.mjs","native.ts","native.config.ts","baseline-vitest.config.ts","tsconfig.json"].map(file=>`benchmarks/lifecycle-logout-regression/${file}`),
  ...["fixtures.ts","protocol.json","results/local-2026-12-04.json"].map(file=>`benchmarks/immutable-fill-coalescing/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();
}
export function verifyScope(commit){
 const baseline="43255db4bd0db64744ab86f99bea9f87a3e24632";
 assert.equal(norm(git("diff","--name-only",baseline,commit,"--","src","package.json","package-lock.json",".github","benchmarks/immutable-fill-coalescing")).trim(),"");
 const file="tests/e2e/immutable-fills.spec.ts",before=norm(git("show",`${baseline}:${file}`)),after=norm(git("show",`${commit}:${file}`));
 const insertion='    if (spec.recipe === "logout-during-fill") {\n      assertLogoutContract(observation, spec.fanout, arm === "baseline" ? "historical-p20" : "qualified-p20");\n      continue;\n    }\n';
 assert.equal(after.replace('import { assertLogoutContract } from "../../benchmarks/lifecycle-logout-regression/assert-logout.js";\n',"").replace(insertion,""),before,"All pre-existing non-logout and common CI assertions are preserved");
}
export function verifyFormats(inputs,rows,formats){
 const header=["inputId","kind","mutation","path","fanout","admitted","product","oracle","expectedAccepted","accepted","correct","remoteAttempts","publications","persistentSets","callers","lockProvider","cleanupEmpty","globalsRestored"],lines=formats.csv.trimEnd().split("\n").map(line=>line.split(",")),byId=new Map(inputs.map(input=>[input.id,input]));
 equal(lines.shift(),header);assert.equal(lines.length,rows.length);
 for(const[n,row]of rows.entries()){
  const input=byId.get(row.inputId),o=input.observation,s=o.spec,w=o.work.exercise;
  equal(lines[n],[input.id,input.kind,input.mutation??"",s.path,s.fanout,s.admitted,s.product,row.oracle,Number(input.valid),Number(row.accepted),Number(row.correct),w.remoteAttempts,w.publications,w.persistentSets,o.outcomes.length,o.binding.lockProvider,Number(o.cleanup.empty),Number(o.cleanup.restored)].map(String),`CSV row ${n}`);
 }
 for(const[kind,svg]of[["decisions",formats.decisions],["admissions",formats.admissions]]){
  const decision=kind==="decisions",groups=decision?["valid","invalid"]:["fanout2","fanout8"],series=decision?["legacy","lifecycle"]:["historical-p20","qualified-p20"],title=decision?"Logout oracle classification accuracy":"Remote attempts under explicit admission schedules";
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">'));assert.ok(svg.includes(`<title>${title}</title>`));
  assert.ok(svg.includes(decision?"fault observations are not product executions":"not a P29 performance comparison"));
  const count=(group,arm)=>decision?rows.filter(row=>row.oracle===arm&&byId.get(row.inputId).valid===(group==="valid")&&row.correct).length:inputs.filter(input=>input.kind==="actual"&&input.observation.spec.product===arm&&input.observation.spec.fanout===Number(group.slice(6))).reduce((sum,input)=>sum+input.observation.work.exercise.remoteAttempts,0);
  const maximum=Math.max(1,...groups.flatMap(group=>series.map(arm=>count(group,arm)))),bars=[...svg.matchAll(/<rect data-group="([^"]+)" data-series="([^"]+)" data-count="([^"]+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(bars.length,4);
  for(const[n,bar]of bars.entries()){
   const group=groups[Math.floor(n/2)],arm=series[n%2],value=count(group,arm);
   equal(bar.slice(1),[group,arm,String(value),"340",String(90+Math.floor(n/2)*70+n%2*16),(value/maximum*600).toFixed(2),"12",n%2?"#24834b":"#4267a4"]);
   assert.ok(svg.includes(`<text x="10" y="${102+Math.floor(n/2)*70+n%2*16}" font-size="12">${group}: ${arm} ${value}</text>`));
  }
 }
 return true;
}
export function verifyInputs(inputs,rows){
 assert.equal(inputs.length,90);assert.equal(rows.length,180);assert.equal(new Set(inputs.map(input=>input.id)).size,90);
 const actual=inputs.filter(input=>input.kind==="actual"),mutated=inputs.filter(input=>input.kind==="oracle-mutation");
 equal(actual.map(input=>input.id).sort(),specifications().map(id).sort());assert.equal(mutated.length,54);
 equal(mutated.map(input=>input.id).sort(),specifications().filter(spec=>spec.fanout===8&&spec.admitted===8).flatMap(spec=>faults.map(fault=>`${id(spec)}#${fault}`)).sort());
 let acceptedControls=0,rejectControls=0;
 for(const input of inputs){
  if(input.kind==="actual"){assert.equal(input.valid,true);verifyObservation(input.observation)}
  else{assert.equal(input.valid,false);assert.ok(faults.includes(input.mutation));assert.equal(input.observation.spec.fanout,8);assert.equal(input.observation.spec.admitted,8);assert.equal(input.baseId,id(input.observation.spec));assert.equal(input.id,`${input.baseId}#${input.mutation}`)}
  const truth=oracleTruth(input),selected=rows.filter(row=>row.inputId===input.id);assert.equal(selected.length,2);
  for(const oracle of["legacy","lifecycle"]){
   const row=selected.find(row=>row.oracle===oracle);assert.ok(row);assert.equal(row.accepted,truth[oracle]);assert.equal(row.correct,row.accepted===input.valid);assert.equal(row.error===null,row.accepted);
  }
  if(truth.legacy===truth.lifecycle){if(input.valid){equal(selected.map(({oracle,...value})=>value)[0],selected.map(({oracle,...value})=>value)[1]);acceptedControls++}else rejectControls++}
 }
 assert.equal(acceptedControls,24);assert.equal(rejectControls,30);
 assert.equal(rows.filter(row=>row.oracle==="legacy"&&row.correct).length,54);assert.equal(rows.filter(row=>row.oracle==="lifecycle"&&row.correct).length,90);
 return{acceptedControls,rejectControls};
}
async function main(){
 const[file,nativeFile]=process.argv.slice(2),bytes=await readFile(file),raw=JSON.parse(bytes),protocol=await verifyProtocol();
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.authoritativeProtocol,AUTHORITATIVE_PROTOCOL);assert.equal(raw.protocolSha256,sha(norm(git("show",`${raw.sourceCommit}:benchmarks/lifecycle-logout-regression/protocol.json`))));
 verifyScope(raw.sourceCommit);equal(raw.source.map(input=>input.path),sourceInputs(raw.sourceCommit));
 for(const input of raw.source){assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${input.path}`))),input.sha256);assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256)}
 equal(raw.products,await products());equal(raw.fixture,await fixtureBundle(raw.sourceCommit));assert.ok(bytes.length<=protocol.limits.maximumRawBytes);assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);verifyInputs(raw.inputs,raw.rows);
 const {runCase,mutate,classify}=await import("./fixtures.ts");
 for(const input of raw.inputs){
  if(input.kind==="actual"){
   const replay=await runCase(await freshApi(input.observation.spec),input.observation.spec);verifyObservation(replay);equal(normalised(replay),normalised(input.observation),"Complete Node replay with global event interleaving removed");
  }else{
   const base=raw.inputs.find(value=>value.kind==="actual"&&value.id===input.baseId);assert.ok(base);equal(input.observation,mutate(base.observation,input.mutation),"Exact labelled oracle mutation");
  }
  for(const oracle of["legacy","lifecycle"])equal(classify(input.observation,oracle),(({accepted,error})=>({accepted,error}))(raw.rows.find(row=>row.inputId===input.id&&row.oracle===oracle)));
 }
 const rendered={};for(const[index,derivative]of raw.derivatives.entries()){
  const body=await readFile(path.join(path.dirname(file),derivative.path));assert.equal(sha(body),derivative.sha256);rendered[["csv","decisions","admissions"][index]]=body.toString();
 }
 verifyFormats(raw.inputs,raw.rows,rendered);
 if(nativeFile){
  const native=JSON.parse(await readFile(nativeFile));assert.equal(native.stats.expected,108);assert.equal(native.stats.unexpected,0);assert.equal(native.stats.skipped,0);assert.equal(native.stats.flaky,0);assert.equal(native.config.workers,3);
  const attachments=[],visit=suites=>{for(const suite of suites??[]){for(const spec of suite.specs??[])for(const test of spec.tests??[]){
   assert.equal(test.status,"expected");assert.equal(test.results.length,1);const result=test.results[0];assert.equal(result.status,"passed");
   for(const attachment of result.attachments??[])if(attachment.name==="p29-observation")attachments.push({project:test.projectId,value:JSON.parse(Buffer.from(attachment.body,"base64").toString())});
  }visit(suite.suites)}};visit(native.suites);assert.equal(attachments.length,108);
  for(const project of["chromium","firefox","webkit"]){
   const selected=attachments.filter(attachment=>attachment.project===project);assert.equal(selected.length,36);equal(selected.map(attachment=>attachment.value.envelope.observation.id).sort(),specifications().map(id).sort());
   for(const{value}of selected){
    const row=value.envelope.observation;assert.equal(value.preparation,false);assert.equal(value.sourceCommit,raw.sourceCommit);assert.equal(value.productSha256,raw.products.variants[row.spec.product].sha256);assert.equal(value.fixtureSha256,raw.fixture.sha256);verifyObservation(row);assert.equal(row.binding.lockProvider,"native");assert.equal(value.envelope.secureContext,true);equal(value.envelope.globalsRestored,{clock:true,locks:true,clone:true});
    for(const oracle of["legacy","lifecycle"])equal(value.envelope.decisions[oracle],classify(row,oracle));
    assert.equal(value.envelope.decisions.lifecycle.accepted,true);
   }
  }
 }
 console.log(JSON.stringify({verified:true,localInputs:90,oracleRows:180,actualReplays:36,syntheticFaults:54,acceptedControls:24,decisionOnlyRejectControls:30,sourceInputs:raw.source.length,nativeObservations:nativeFile?108:0,nativeOracleEvaluations:nativeFile?216:0,archivedModulesPerProduct:19}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
