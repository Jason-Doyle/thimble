import assert from "node:assert/strict";
import {readFile,writeFile,mkdir,access} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {parseArgs} from "node:util";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {allSpecs,runCase,canonical,caseId,role} from "./fixtures.ts";
import {buildApi,buildFixture,verifyObservation,verifySemanticPair,normalised,desired} from "./verify.mjs";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
const sha=body=>createHash("sha256").update(body).digest("hex"),norm=body=>body.toString().replace(/\r\n/g,"\n");
const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
const protocolBody=norm(await readFile(path.join(here,"protocol.json"))),protocol=JSON.parse(protocolBody);
const {values}=parseArgs({options:{preflight:{type:"boolean"},output:{type:"string"}}});
if(values.preflight){
 const candidate=await buildApi(null),baseline=await buildApi(protocol.baseline),fixture=await buildFixture(null);
 for(const spec of allSpecs())verifyObservation(await runCase(candidate.api,spec),"candidate");
 console.log(JSON.stringify({preflight:true,cases:40,candidateModules:candidate.executable.loaded.length,baselineModules:baseline.executable.loaded.length,fixtureModules:fixture.loaded.length}));
}else{
 assert.ok(values.output);const output=path.resolve(values.output),stem=output.slice(0,-5),outputs=[output,`${stem}-trials.csv`,`${stem}-success.svg`,`${stem}-reads.svg`];
 assert.equal(path.extname(output),".json");assert.equal(path.dirname(output),path.join(here,"results"));
 for(const file of outputs){try{await access(file);throw Error(`Evidence exists: ${file}`)}catch(error){if(error.code!=="ENOENT")throw error}}
 const sourceCommit=git("rev-parse","HEAD").toString().trim();assert.equal(git("branch","--show-current").toString().trim(),"");
 const production=norm(git("diff","--name-only",protocol.baseline,sourceCommit,"--","src")).trim().split("\n").sort();assert.deepEqual(production,[...protocol.production].sort());
 const inputs=[...new Set([
  ...git("ls-files","-z","--","src","tests","package.json","package-lock.json").toString().split("\0").filter(Boolean),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","native.config.ts","tsconfig.json"].map(file=>`benchmarks/early-etag-validation/${file}`),
  ...["fixtures.ts","verify.mjs","verify.d.mts"].map(file=>`benchmarks/discarded-response-bodies/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();
 const inventory=()=>Promise.all(inputs.map(async file=>({path:file,sha256:sha(norm(await readFile(path.join(root,...file.split("/")))))}))),source=await inventory();
 for(const input of source)assert.equal(sha(norm(git("show",`${sourceCommit}:${input.path}`))),input.sha256);
 const startedAt=new Date().toISOString(),start=performance.now(),rows=[];let fatal=null,executables={},fixture=null;
 try{
  const baseline=await buildApi(protocol.baseline),candidate=await buildApi(sourceCommit);fixture=await buildFixture(sourceCommit);executables={baseline:baseline.executable,candidate:candidate.executable};
  for(const[index,spec]of allSpecs().entries())for(const arm of index%2?["candidate","baseline"]:["baseline","candidate"]){
   assert.ok(performance.now()-start<protocol.limits.maximumRunMinutes*60_000);const row={arm,...await runCase(arm==="baseline"?baseline.api:candidate.api,spec)};rows.push(row);verifyObservation(row,arm);
  }
 }catch(error){fatal={name:error.name,message:error.message,stack:error.stack}}
 const pairs=allSpecs().map(spec=>{
  const b=rows.find(row=>row.arm==="baseline"&&row.id===caseId(spec)),c=rows.find(row=>row.arm==="candidate"&&row.id===caseId(spec)),kind=role(spec);
  let semanticVerified=null,semanticError=null;
  if(kind.startsWith("semantic-"))try{assert.ok(b&&c);verifySemanticPair(b,c);semanticVerified=true}catch(error){semanticVerified=false;semanticError={name:error.name,message:error.message}}
  return{id:caseId(spec),role:kind,completeWorkEqual:kind==="full-work"?Boolean(b&&c&&canonical(normalised(b))===canonical(normalised(c))):null,semanticVerified,semanticError};
 });
 const gates={rows:rows.length===80&&new Set(rows.map(row=>`${row.arm}/${row.id}`)).size===80,fullControls:pairs.filter(pair=>pair.role==="full-work").length===16&&pairs.filter(pair=>pair.role==="full-work").every(pair=>pair.completeWorkEqual),semanticControls:pairs.filter(pair=>pair.role.startsWith("semantic-")).length===8&&pairs.filter(pair=>pair.role.startsWith("semantic-")).every(pair=>pair.semanticVerified),source:canonical(source)===canonical(await inventory()),candidateContracts:rows.filter(row=>row.arm==="candidate"&&desired(row)).length===40,baselineContracts:rows.filter(row=>row.arm==="baseline"&&desired(row)).length===24};
 const metrics=["fetches","headerGets","arrayBuffers","cancels","underlying","deliveries","events"],states=["settled","headerGets","arrayBuffers","cancels","underlying","bodyUsed","locked"];
 const header=["arm","reader","status","header","body","role","contract",...states.map(state=>`before.${state}`),...["setup","exercise","delivery","cleanup","all"].flatMap(phase=>metrics.map(metric=>`${phase}.${metric}`))];
 const csv=[header,...rows.map(row=>[row.arm,row.spec.reader,row.spec.status,row.spec.header,row.spec.body,row.role,Number(desired(row)),...states.map(state=>row.beforeRelease?Number(row.beforeRelease[state]):""),...["setup","exercise","delivery","cleanup","all"].flatMap(phase=>metrics.map(metric=>row.work[phase][metric]))])].map(row=>row.join(",")).join("\n")+"\n";
 function graph(kind){
  const groups=["bytes","json"],count=(group,arm)=>rows.filter(row=>row.arm===arm&&row.spec.reader===group).reduce((sum,row)=>sum+(kind==="success"?Number(desired(row)):row.role==="target"?row.work.all.arrayBuffers:0),0),maximum=Math.max(1,...groups.flatMap(group=>["baseline","candidate"].map(arm=>count(group,arm))));
  const title=kind==="success"?"Desired early-ETag contracts":"arrayBuffer starts on missing or empty ETags";
  return[
   '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">',
   `<title>${title}</title>`,"<desc>Controlled reader/interface counts: forty trials per arm, sixteen full-work controls and eight explicitly costed semantic controls.</desc>",
   `<text x="10" y="24" font-size="18">${title}</text>`,
   '<text x="10" y="48" font-size="12">Blue: baseline. Green: candidate. Body-delivery gates establish ordering, not elapsed-time performance.</text>',
   ...groups.flatMap((group,index)=>["baseline","candidate"].map((arm,n)=>`<rect data-reader="${group}" data-arm="${arm}" data-count="${count(group,arm)}" x="280" y="${90+index*70+n*14}" width="${(count(group,arm)/maximum*600).toFixed(2)}" height="11" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${102+index*70+n*14}" font-size="12">${group}: ${arm} ${count(group,arm)}</text>`)),
   '<text x="10" y="320" font-size="12">Interface/ordering counts, not clock latency, physical memory, CPU or HTTP/TCP measurements.</text>',"</svg>\n",
  ].join("\n");
 }
 const graphs=[graph("success"),graph("reads")],derivatives=outputs.slice(1).map((file,index)=>({path:path.basename(file),sha256:sha([csv,...graphs][index])}));
 const require=createRequire(path.join(root,"package.json"));
 const raw={schemaVersion:1,experiment:protocol.experiment,baseline:protocol.baseline,sourceCommit,startedAt,finishedAt:new Date().toISOString(),environment:{node:process.version,undici:process.versions.undici,platform:process.platform,osRelease:os.release(),typescript:require("typescript/package.json").version,esbuild:require("esbuild/package.json").version,playwright:require("@playwright/test/package.json").version},protocolSha256:sha(protocolBody),initialProtocol:"438832b3c3c51949185fb43ce865c7a7c15b28c4",refinedProtocol:"bae41664f3e25552cc855b2f75da855b067d420a",source,production,executables,fixture,rows,pairs,gates,fatal,derivatives,complete:!fatal&&Object.values(gates).every(Boolean)};
 let body=JSON.stringify(raw)+"\n";if(Buffer.byteLength(body)>protocol.limits.maximumRawBytes){raw.complete=false;raw.fatal={name:"Error",message:"Byte limit exceeded"};body=JSON.stringify(raw)+"\n"}
 await mkdir(path.dirname(output),{recursive:true});for(const[index,data]of[body,csv,...graphs].entries())await writeFile(outputs[index],data,{flag:"wx"});
 console.log(JSON.stringify({complete:raw.complete,rows:rows.length,bytes:Buffer.byteLength(body),gates,fatal}));assert.equal(raw.complete,true);
}
