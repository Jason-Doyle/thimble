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
const keys=["group-a.json","group-ab.json","group/item.json","group/nested/leaf.json","group/nested-old.json","group-extra/item.json","other/item.json","other-unrelated.json","caf\u00e9/item.json","cafe.json"].sort();
const targets=["gr","group","group-a","group-a.json","group/n","group/nested","group/nested/leaf.json","caf"],controls=["","group/","group/nested/","other/","missing/","empty/"];
const reserved=/^\.thimbledb-write-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
export const specifications=()=>["raw","scoped"].flatMap(facade=>[...targets,...controls].map(prefix=>({facade,prefix})));
export const id=s=>`${s.facade}/${encodeURIComponent(s.prefix)||"(root)"}`;
export const control=s=>controls.includes(s.prefix);
export const PLATFORM_ADAPTER='import {mkdir,open,readFile,rename,rm} from "node:fs/promises";\nimport {readdir as nativeReaddir} from "node:fs/promises";\nexport {mkdir,open,readFile,rename,rm};\nexport function readdir(directory,options){const observer=globalThis[Symbol.for("thimbledb.p27.fs")];return observer?observer(directory,options,()=>nativeReaddir(directory,options)):nativeReaddir(directory,options);}\n';
export function expectedTree(s){
 const base=s.facade==="scoped"?"scopes/app":"",files=keys.map(key=>({key:[base,key].filter(Boolean).join("/"),text:JSON.stringify({key,version:1})}));
 files.push({key:[base,".thimbledb-write-00000000-0000-4000-8000-000000000001.tmp"].filter(Boolean).join("/"),text:"staging-file"});
 files.push({key:[base,"group/.thimbledb-write-00000000-0000-4000-8000-000000000002.tmp/hidden.json"].filter(Boolean).join("/"),text:"staging-directory"});
 if(base)for(const key of["scopes/app-foreign/private.json","scopes/other/private.json"])files.push({key,text:JSON.stringify({foreign:key})});
 const directories=new Set([".",[base,"empty"].filter(Boolean).join("/")]);
 for(const file of files){let parent=path.posix.dirname(file.key);while(parent!=="."){directories.add(parent);parent=path.posix.dirname(parent)}}
 return{directories:[...directories].sort(),files:files.sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0).map(file=>({...file,bytes:Buffer.byteLength(file.text),sha256:sha(file.text)}))};
}
function model(s,arm){
 const tree=expectedTree(s),base=s.facade==="scoped"?"scopes/app":"",prefix=base?`${base}/${s.prefix}`:s.prefix;
 const start=arm==="baseline"?(prefix.replace(/\/+$/,"")||"."):(prefix.includes("/")?prefix.slice(0,prefix.lastIndexOf("/"))||".":".");
 const directories=new Set(tree.directories),fileSet=new Set(tree.files.map(file=>file.key)),calls=[],visited=[];
 function walk(directory){
  if(!directories.has(directory)){
   const error={name:"Error",message:null,code:fileSet.has(directory)?"ENOTDIR":"ENOENT",syscall:"scandir",path:directory};
   calls.push({path:directory,error});return error;
  }
  const parent=directory==="."?"":`${directory}/`,entries=[];
  for(const key of tree.directories){if(key!=="."&&key.startsWith(parent)&&!key.slice(parent.length).includes("/"))entries.push({name:key.slice(parent.length),kind:"directory"})}
  for(const file of tree.files){if(file.key.startsWith(parent)&&!file.key.slice(parent.length).includes("/"))entries.push({name:file.key.slice(parent.length),kind:"file"})}
  entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);calls.push({path:directory,entries});
  for(const entry of entries){
   if(reserved.test(entry.name))continue;const key=`${parent}${entry.name}`;
   if(entry.kind==="directory"){if(arm==="baseline"||key.startsWith(prefix)||prefix.startsWith(`${key}/`))walk(key);}
   else if(arm==="baseline"||key.startsWith(prefix))visited.push(key);
  }
  return null;
 }
 const failure=walk(start),publicError=failure&&failure.code!=="ENOENT"?failure:null;
 const value=publicError?null:visited.filter(key=>!base||key.startsWith(`${base}/`)).map(key=>base?key.slice(base.length+1):key).sort();
 return{tree,calls,outcome:{value,error:publicError}};
}
export function normalised(row){
 const{arm,binding,...value}=row;return{...value,events:row.events.map(({sequence,token,...event})=>text(event)).sort()};
}
export function desired(row){return row.fatal===null&&row.outcome.error===null&&text(row.outcome.value)===text(keys.filter(key=>key.startsWith(row.spec.prefix)))&&text(row.before)===text(row.after)&&row.cleanup.rootAbsent&&row.cleanup.observerRestored;}
export function verifyObservation(row,arm){
 const s=row.spec;assert.ok(["baseline","candidate"].includes(arm));assert.ok(specifications().some(spec=>text(spec)===text(s)));assert.equal(row.id,id(s));assert.equal(row.role,control(s)?"control":"target");assert.equal(row.base,s.facade==="scoped"?"scopes/app":"");assert.equal(row.fatal,null,JSON.stringify(row.fatal));
 const expected=model(s,arm);equal(row.expected,keys.filter(key=>key.startsWith(s.prefix)));equal(row.before,expected.tree);equal(row.after,expected.tree);equal(row.outcome,expected.outcome,`${row.id}: exact key/error contract`);
 assert.equal(Object.hasOwn(row.transportSentinel,"__proto__"),true);equal(row.transportSentinel,JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'));
 assert.ok(path.isAbsolute(row.binding.root));assert.ok(path.basename(row.binding.root).startsWith("thimbledb-p27-"));assert.equal(row.binding.platform,process.platform);
 equal(row.cleanup,{rootAbsent:true,observerRestored:true,removedFiles:expected.tree.files.length,removedDirectories:expected.tree.directories.length});
 const pending=new Map(),actualCalls=[],errors=[];let next=0;
 for(const[n,event]of row.events.entries()){
  assert.equal(event.sequence,n);assert.equal(event.phase,"exercise");
  if(event.op==="readdir"){assert.equal(event.token,next++);assert.equal(event.withFileTypes,true);pending.set(event.token,event.path);}
  else{
   assert.equal(pending.get(event.token),event.path);pending.delete(event.token);
   if(event.op==="readdir-result")actualCalls.push({path:event.path,entries:event.entries});
   else{assert.equal(event.op,"readdir-error");actualCalls.push({path:event.path,error:event.error});errors.push({token:event.token,error:event.error});}
  }
 }
 assert.equal(pending.size,0);equal(actualCalls.map(text).sort(),expected.calls.map(text).sort(),`${row.id}: exact traversal/pruning ledger`);
 assert.equal(row.binding.nativeErrors.length,errors.length);
 for(const entry of row.binding.nativeErrors){
  const canonical=errors.find(error=>error.token===entry.token);assert.ok(canonical);assert.equal(entry.error.code,canonical.error.code);assert.equal(entry.error.name,canonical.error.name);assert.equal(entry.error.syscall,canonical.error.syscall);assert.equal(path.relative(row.binding.root,entry.error.path).split(path.sep).join("/"),canonical.error.path);assert.ok(entry.error.message.includes(entry.error.path));
 }
 const results=actualCalls.filter(call=>call.entries),entries=results.flatMap(call=>call.entries);
 equal(row.work,{readdirStarts:actualCalls.length,readdirCompleted:results.length,readdirErrors:errors.length,returnedEntries:entries.length,returnedDirectories:entries.filter(entry=>entry.kind==="directory").length,returnedFiles:entries.filter(entry=>entry.kind==="file").length});
 assert.equal(desired(row),arm==="candidate"||control(s));return true;
}
export async function verifyProtocol(){
 const body=norm(await readFile(path.join(here,"protocol.json"))),published=norm(execFileSync("git",["show","282b4a5b93ab71ab97a8bf4c0c0c75ad3b0d9baa:benchmarks/local-lexical-prefix-listing/protocol.json"],{cwd:root}));
 assert.equal(sha(body),sha(published));const protocol=JSON.parse(body);
 equal([...protocol.matrix.keys].sort(),keys);
 equal(protocol.matrix.targetPrefixes,targets);equal(protocol.matrix.controlPrefixes,controls);equal(protocol.matrix.facades,["raw","scoped"]);
 assert.equal(protocol.matrix.trialsPerArm,specifications().length);assert.equal(protocol.matrix.rawRows,56);assert.equal(protocol.matrix.completeMeasuredControlPairs,12);assert.equal(protocol.matrix.targetPairs,16);return protocol;
}
export async function buildApi(commit){
 const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild"),loaded=new Map();
 const result=await esbuild.build({absWorkingDir:root,stdin:{contents:'export * from "./src/providers/local.ts";',resolveDir:root,sourcefile:"p27-api.ts",loader:"ts"},bundle:true,format:"esm",platform:"node",target:"es2022",write:false,plugins:[{name:"exact-p27",setup(builder){
  builder.onResolve({filter:/^node:fs\/promises$/},args=>args.namespace==="p27-fs"?{path:args.path,external:true}:{path:"observer",namespace:"p27-fs"});
  builder.onLoad({filter:/.*/,namespace:"p27-fs"},()=>({contents:PLATFORM_ADAPTER,loader:"js"}));
  builder.onLoad({filter:/\.ts$/},async({path:file})=>{const relative=path.relative(root,file).replaceAll("\\","/");assert.ok(relative.startsWith("src/"));const contents=norm(commit?execFileSync("git",["show",`${commit}:${relative}`],{cwd:root}):await readFile(file));loaded.set(relative,sha(contents));return{contents,loader:"ts"}});
 }}]});
 const code=result.outputFiles[0].text,executable={code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256})),platformAdapter:{code:PLATFORM_ADAPTER,sha256:sha(PLATFORM_ADAPTER)}};
 return{api:await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),executable};
}
export function verifyFormats(rows,formats){
 const metrics=["readdirStarts","readdirCompleted","readdirErrors","returnedEntries","returnedDirectories","returnedFiles"],header=["arm","facade","prefix","contract","matches","errorCode",...metrics,"fixtureFiles","fixtureDirectories"];
 const records=formats.csv.trimEnd().split("\n").map(line=>line.split(","));equal(records.shift(),header);assert.equal(records.length,rows.length);
 for(const[index,row]of rows.entries())equal(records[index],[row.arm,row.spec.facade,row.spec.prefix,Number(desired(row)),row.outcome.value?.length??"",row.outcome.error?.code??"",...metrics.map(metric=>row.work[metric]),row.before.files.length,row.before.directories.length].map(String),`CSV row ${index}`);
 for(const[kind,svg]of[["success",formats.success],["work",formats.work]]){
  const success=kind==="success",title=success?"Desired local prefix contracts":"Source native directory enumerations";
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">'));assert.ok(svg.includes(`<title>${title}</title>`));assert.ok(svg.includes("six complete measured-work controls"));assert.ok(svg.includes("not physical IOPS, clock latency, CPU, heap or cloud"));
  const values=["raw","scoped"].flatMap(facade=>["baseline","candidate"].map(arm=>rows.filter(row=>row.arm===arm&&row.spec.facade===facade).reduce((sum,row)=>sum+(success?Number(desired(row)):row.work.readdirStarts),0))),maximum=Math.max(1,...values);
  const bars=[...svg.matchAll(/<rect data-facade="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="([^"]+)"\/>/g)];assert.equal(bars.length,4);
  for(const[n,bar]of bars.entries()){
   const facade=["raw","scoped"][Math.floor(n/2)],arm=n%2?"candidate":"baseline",count=values[n];
   equal(bar.slice(1),[facade,arm,String(count),"280",String(90+Math.floor(n/2)*70+n%2*14),(count/maximum*600).toFixed(2),"11",n%2?"#24834b":"#4267a4"],`SVG bar ${n}`);
   assert.ok(svg.includes(`<text x="10" y="${102+Math.floor(n/2)*70+n%2*14}" font-size="12">${facade}: ${arm} ${count}</text>`));
  }
 }
 return true;
}
async function main(){
 const[file]=process.argv.slice(2),bytes=await readFile(file),raw=JSON.parse(bytes),protocol=await verifyProtocol(),git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
 assert.equal(raw.complete,true);assert.equal(raw.schemaVersion,1);assert.equal(raw.rows.length,56);assert.match(raw.sourceCommit,/^[0-9a-f]{40}$/);assert.equal(raw.fatal,null);assert.equal(raw.baseline,protocol.baseline);assert.equal(raw.experiment,protocol.experiment);
 const frozenProtocol=norm(git("show",`${raw.sourceCommit}:benchmarks/local-lexical-prefix-listing/protocol.json`));assert.equal(sha(frozenProtocol),raw.protocolSha256);equal(JSON.parse(frozenProtocol),protocol);assert.equal(raw.authoritativeProtocol,"282b4a5b93ab71ab97a8bf4c0c0c75ad3b0d9baa");
 assert.ok(bytes.length<=protocol.limits.maximumRawBytes);assert.ok(Date.parse(raw.finishedAt)>=Date.parse(raw.startedAt));assert.ok(Date.parse(raw.finishedAt)-Date.parse(raw.startedAt)<900000);assert.equal(raw.environment.platform,process.platform);
 equal(raw.production,["src/stores.ts"]);equal(norm(git("diff","--name-only",raw.baseline,raw.sourceCommit,"--","src")).trim().split("\n"),raw.production);
 const inputs=[...new Set([
  ...git("ls-tree","-r","--name-only",raw.sourceCommit,"--","src","tests","package.json","package-lock.json").toString().trim().split("\n"),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","tsconfig.json"].map(file=>`benchmarks/local-lexical-prefix-listing/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();equal(raw.source.map(input=>input.path),inputs);
 for(const input of raw.source){assert.equal(sha(norm(git("show",`${raw.sourceCommit}:${input.path}`))),input.sha256);assert.equal(sha(norm(await readFile(path.join(root,...input.path.split("/"))))),input.sha256);}
 const {runCase}=await import("./fixtures.ts");
 for(const arm of["baseline","candidate"]){
  const rows=raw.rows.filter(row=>row.arm===arm);assert.equal(rows.length,28);equal(rows.map(row=>row.id).sort(),specifications().map(id).sort());
  const built=await buildApi(arm==="baseline"?raw.baseline:raw.sourceCommit);equal(built.executable,raw.executables[arm]);assert.equal(built.executable.loaded.length,7);assert.equal(built.executable.platformAdapter.sha256,sha(PLATFORM_ADAPTER));
  for(const row of rows){verifyObservation(row,arm);const replay=await runCase(built.api,row.spec);verifyObservation(replay,arm);equal(normalised(replay),normalised(row),"Complete exact native-filesystem replay");}
 }
 const pairs=specifications().map(spec=>{const b=raw.rows.find(row=>row.arm==="baseline"&&row.id===id(spec)),c=raw.rows.find(row=>row.arm==="candidate"&&row.id===id(spec));if(control(spec))equal(normalised(b),normalised(c));return{id:id(spec),control:control(spec),equal:control(spec)?true:null}});
 equal(raw.pairs,pairs);assert.equal(pairs.filter(pair=>pair.control).length,12);assert.equal(raw.rows.filter(row=>row.arm==="candidate"&&desired(row)).length,28);assert.equal(raw.rows.filter(row=>row.arm==="baseline"&&desired(row)).length,12);equal(raw.gates,{rows:true,controls:true,source:true,candidateContracts:true,baselineContracts:true});
 const rendered={};for(const[index,derivative]of raw.derivatives.entries()){const body=await readFile(path.join(path.dirname(file),derivative.path));assert.equal(sha(body),derivative.sha256);rendered[["csv","success","work"][index]]=body.toString()}
 equal(raw.derivatives.map(derivative=>derivative.path),["trials.csv","success.svg","work.svg"].map(suffix=>`${path.basename(file,".json")}-${suffix}`));verifyFormats(raw.rows,rendered);
 console.log(JSON.stringify({verified:true,rows:56,replays:56,controls:12,inputs:raw.source.length,apiModulesPerArm:7,nativePlatform:process.platform,originalNativeBindings:raw.rows.reduce((sum,row)=>sum+row.binding.nativeErrors.length,0)}));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
