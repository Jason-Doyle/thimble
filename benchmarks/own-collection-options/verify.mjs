import assert from "node:assert/strict";
import{createHash}from"node:crypto";
import{readFile}from"node:fs/promises";
import{execFileSync}from"node:child_process";
import{createRequire}from"node:module";
import path from"node:path";
import{fileURLToPath}from"node:url";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
const sha=b=>createHash("sha256").update(b).digest("hex"),normal=b=>b.toString().replace(/\r\n/g,"\n");
const text=v=>v===null||typeof v!=="object"?JSON.stringify(v):Array.isArray(v)?`[${v.map(text)}]`:`{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${text(v[k])}`)}}`;
const equal=(a,b,m="JSON equality")=>assert.equal(sha(text(a)),sha(text(b)),m);
const names=["notes","constructor","toString","__proto__"],forms=["empty","own","null-prototype"],paths=["snapshot-engine","trie-engine","browser-query","browser-explain","browser-bundle"];
export const specifications=()=>names.flatMap(collection=>forms.flatMap(form=>paths.map(path=>({collection,form,path}))));
export const control=s=>s.form!=="empty"||s.collection==="notes";
export const id=s=>[s.collection,s.form,s.path].join("/");
export function verifyObservation(row,arm){
 assert.ok(["baseline","candidate"].includes(arm));assert.ok(specifications().some(s=>text(s)===text(row.spec)));assert.equal(row.id,id(row.spec));
 assert.equal(row.fatal,null,JSON.stringify(row.fatal));assert.equal(row.inputsUnchanged,true);equal(row.cleanup,{empty:true,restored:true});
 assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);equal(row.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
 const s=row.spec,configured=s.form!=="empty",failed=arm==="baseline"&&!control(s);
 const keys=configured?[s.collection]:[];equal(row.configuration.ownIndexKeys,keys);equal(row.configuration.ownLayoutKeys,keys);assert.equal(row.configuration.nullPrototype,s.form==="null-prototype");
 equal(row.configuration.indexes,configured?Object.fromEntries([[s.collection,[{name:"by-kind",fields:["kind"],mode:"equality",include:["label"]}]]]):{});
 equal(row.configuration.layouts,configured?Object.fromEntries([[s.collection,"snapshot"]]):{});
 if(failed){
  assert.equal(row.outcome.value,null);assert.equal(row.outcome.error.name,s.path==="browser-bundle"?"Error":"TypeError");
  assert.equal(row.outcome.failedStage,s.path.endsWith("engine")?"replace":s.path.slice("browser-".length));
  assert.equal(row.layoutChanges,s.path==="browser-bundle"?1:0);
  if(s.path==="browser-bundle")assert.equal(row.outcome.error.message,"Collection layout changed; reload required");
  if(s.path.endsWith("engine"))assert.equal(row.state.length,0);
 }else{
  assert.equal(row.outcome.error,null);assert.equal(row.outcome.failedStage,null);assert.equal(row.layoutChanges,0);
  const doc={id:"record",kind:"kept",label:s.path.endsWith("engine")?"v2":"v1"};
  if(s.path.endsWith("engine"))equal(row.outcome.value,{document:doc,scan:[doc],revision:2,indexNames:configured?["by-kind"]:[]});
  else if(s.path==="browser-query")equal(row.outcome.value,{documents:[{id:"record",label:"v1"}],plan:configured?"index":"scan",indexName:configured?"by-kind":null,scannedDocuments:1});
  else if(s.path==="browser-explain")equal(row.outcome.value,{plan:configured?"index":"scan",indexName:configured?"by-kind":null,reason:configured?"Query fields match configured equality index by-kind":"No configured secondary index matches the bounded query"});
  else{equal(row.outcome.value,doc);assert.equal(row.cached.value.revision,1);}
 }
 const state=new Map(),pending=new Map();
 for(const[n,e]of row.events.entries()){
  assert.equal(e.sequence,n);assert.ok(["setup","exercise","cleanup"].includes(e.phase));
  if(e.op==="get")equal(e.result,state.get(e.key)??null,"store read snapshot");
  else if(e.op==="put"){assert.equal(Buffer.byteLength(e.text),e.bytes);JSON.parse(e.text);pending.set(e.key,e);}
  else if(e.op==="put-done"){const p=pending.get(e.key);assert.ok(p);assert.equal(e.etag,sha(p.text));state.set(e.key,{text:p.text,etag:e.etag});pending.delete(e.key);}
  else if(e.op==="put-rejected"){assert.ok(pending.has(e.key));pending.delete(e.key);}
  else if(e.op==="delete")state.delete(e.key);
  else if(e.op==="list")equal(e.keys,[...state.keys()].filter(k=>k.startsWith(e.prefix)).sort());
  else assert.equal(e.op,"reader-get");
 }
 assert.equal(pending.size,0);equal(row.state,[...state].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,v])=>({key,...v})));
 for(const item of row.state){
  const value=JSON.parse(item.text);assert.equal(item.etag,sha(item.text));
  if(!item.key.endsWith("/HEAD.json"))assert.equal(item.key.split("/").at(-1),`${sha(item.text)}.json`);
  else{
   const prefix=item.key.slice(0,-"HEAD.json".length),hash=value.rootHash??value.snapshotHash;
   assert.ok(state.has(`${prefix}${value.rootHash?"nodes":"snapshots"}/${hash}.json`));
   for(const[name,ref]of Object.entries(value.indexes??{}))assert.ok(state.has(`${prefix}indexes/${name}/${ref.hash}.json`));
  }
 }
 for(const scope of["all","setup","exercise","cleanup"]){
  const es=row.events.filter(e=>scope==="all"||e.phase===scope);
  equal(row.work[scope],{gets:es.filter(e=>e.op==="get").length,puts:es.filter(e=>e.op==="put").length,putBytes:es.filter(e=>e.op==="put").reduce((n,e)=>n+e.bytes,0),readerGets:es.filter(e=>e.op==="reader-get").length,events:es.length});
 }
 return true;
}
export function normalised(row){
 const{arm,...value}=row;return{...value,events:row.events.map(({sequence,...e})=>text(e)).sort()};
}
function portable(row) {
 const result=normalised(row);
 return {...result,outcome:row.outcome.error?{...row.outcome,error:{name:row.outcome.error.name}}:row.outcome};
}
export async function buildApi(commit){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map();
 const built=await esbuild.build({absWorkingDir:root,stdin:{contents:'export * from "./src/index.ts";',resolveDir:root,sourcefile:"p23-api.ts",loader:"ts"},bundle:true,platform:"browser",format:"esm",target:"es2022",write:false,
 plugins:[{name:"exact-api",setup(b){b.onLoad({filter:/\.ts$/},async({path:f})=>{const relative=path.relative(root,f).replaceAll("\\","/");assert.ok(relative.startsWith("src/"));const contents=normal(commit?execFileSync("git",["show",`${commit}:${relative}`],{cwd:root}):await readFile(f));loaded.set(relative,sha(contents));return{contents,loader:"ts"}})}}]});
 const code=built.outputFiles[0].text;return{api:await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),executable:{code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256}))}};
}
async function main(){
 const[filename,nativeFile]=process.argv.slice(2),raw=JSON.parse(await readFile(filename));assert.equal(raw.complete,true);assert.equal(raw.rows.length,120);
 for(const input of raw.source){assert.equal(sha(normal(execFileSync("git",["show",`${raw.sourceCommit}:${input.path}`],{cwd:root}))),input.sha256);assert.equal(sha(normal(await readFile(path.join(root,...input.path.split("/"))))),input.sha256);}
 for(const arm of["baseline","candidate"]){const built=await buildApi(arm==="baseline"?raw.baseline:raw.sourceCommit);equal(built.executable,raw.executables[arm]);assert.equal(built.executable.loaded.length,19);
  const{runCase}=await import("./fixtures.ts");for(const row of raw.rows.filter(r=>r.arm===arm)){verifyObservation(row,arm);const replay=await runCase(built.api,row.spec);verifyObservation(replay,arm);equal(normalised(replay),normalised(row),`${arm}/${row.id} replay`);}}
 for(const s of specifications()){const b=raw.rows.find(r=>r.arm==="baseline"&&r.id===id(s)),c=raw.rows.find(r=>r.arm==="candidate"&&r.id===id(s));if(control(s))equal(normalised(b),normalised(c),"paired I/O control");}
 const metrics=["gets","puts","putBytes","readerGets","events"],header=["arm","collection","form","path","success",...["all","setup","exercise","cleanup"].flatMap(p=>metrics.map(k=>`${p}.${k}`))];
 const csv=[header,...raw.rows.map(r=>[r.arm,r.spec.collection,r.spec.form,r.spec.path,r.outcome.error?0:1,...["all","setup","exercise","cleanup"].flatMap(p=>metrics.map(k=>r.work[p][k]))])].map(r=>r.join(",")).join("\n")+"\n";
 assert.equal((await readFile(path.join(path.dirname(filename),raw.derivatives[0].path))).toString(),csv);
 for(const[kind,groups]of[["success",names],["work",paths]]){
  const file=raw.derivatives.find(d=>d.path.endsWith(`-${kind}.svg`)),svg=(await readFile(path.join(path.dirname(filename),file.path))).toString(),bars=[...svg.matchAll(/<rect data-group="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="250" y="(\d+)" width="([\d.]+)" height="11" fill="([^"]+)"\/>/g)];
  assert.equal(bars.length,groups.length*2);const count=(g,a)=>raw.rows.filter(r=>r.arm===a&&r.spec[kind==="success"?"collection":"path"]===g).reduce((n,r)=>n+(kind==="success"?!r.outcome.error:r.events.filter(e=>["get","put","delete","list","reader-get"].includes(e.op)).length),0),max=Math.max(1,...groups.flatMap(g=>["baseline","candidate"].map(a=>count(g,a))));
  for(const[i,g]of groups.entries())for(const[n,a]of["baseline","candidate"].entries())equal(bars[i*2+n].slice(1),[g,a,String(count(g,a)),String(60+i*50+n*14),(count(g,a)/max*600).toFixed(2),n?"#24834b":"#4267a4"]);
 }
 for(const d of raw.derivatives)assert.equal(sha(await readFile(path.join(path.dirname(filename),d.path))),d.sha256);
 if(nativeFile){const native=JSON.parse(await readFile(nativeFile)),observations=[],attachments=[];assert.equal(native.stats.expected,180);assert.equal(native.stats.unexpected,0);assert.equal(native.stats.flaky,0);assert.equal(native.stats.skipped,0);
  function walk(suites) {
   for(const suite of suites) {
    for(const spec of suite.specs??[]) for(const test of spec.tests) for(const result of test.results) {
     assert.equal(result.status,"passed");assert.equal(result.retry,0);
     for(const a of result.attachments.filter(a=>a.name.startsWith("own-options-"))) {
      const bytes=Buffer.from(a.body,"base64"),entry=JSON.parse(bytes);
      assert.equal(entry.sourceCommit,entry.arm==="baseline"?raw.baseline:raw.sourceCommit);
      assert.equal(entry.executableSha256,raw.executables[entry.arm].sha256);
      verifyObservation(entry.observation,entry.arm);
      const node=raw.rows.find(r=>r.arm===entry.arm&&r.id===entry.observation.id);
      equal(portable(entry.observation),portable(node),"native logical/I-O correspondence");
      observations.push({engine:test.projectName,...entry});
      attachments.push({engine:test.projectName,case:spec.title,arm:entry.arm,bytes:bytes.length,sha256:sha(bytes)});
     }
    }
    walk(suite.suites??[]);
   }
  }
  walk(native.suites);assert.equal(observations.length,360);
  for(const engine of["chromium","firefox","webkit"])for(const s of specifications()){const b=observations.find(r=>r.engine===engine&&r.arm==="baseline"&&r.observation.id===id(s)),c=observations.find(r=>r.engine===engine&&r.arm==="candidate"&&r.observation.id===id(s));assert.ok(b&&c);if(control(s))equal(normalised(b.observation),normalised(c.observation));}
  console.log(JSON.stringify({nativeVerified:true,tests:180,observations:360,controls:135,versions:Object.fromEntries(["chromium","firefox","webkit"].map(e=>[e,observations.find(r=>r.engine===e).browserVersion])),attachments}));
 }
 console.log(JSON.stringify({verified:true,rows:120,replays:120,controls:45,inputs:raw.source.length}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
