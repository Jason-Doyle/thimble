import assert from "node:assert/strict";
import {readFile,writeFile,mkdir,access} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {parseArgs} from "node:util";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {allSpecs,runCase,canonical,isControl,caseId} from "./fixtures.ts";
import {buildApi,buildFixture,verifyObservation,normalised,desired} from "./verify.mjs";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
const sha=body=>createHash("sha256").update(body).digest("hex"),norm=body=>body.toString().replace(/\r\n/g,"\n");
const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
const protocolBody=norm(await readFile(path.join(here,"protocol.json"))),protocol=JSON.parse(protocolBody);
const {values}=parseArgs({options:{preflight:{type:"boolean"},output:{type:"string"}}});
if(values.preflight){
 const candidate=await buildApi(null),baseline=await buildApi(protocol.baseline),fixture=await buildFixture(null);
 for(const spec of allSpecs())verifyObservation(await runCase(candidate.api,spec),"candidate");
 console.log(JSON.stringify({preflight:true,cases:54,candidateModules:candidate.executable.loaded.length,baselineModules:baseline.executable.loaded.length,fixtureModules:fixture.loaded.length}));
}else{
 assert.ok(values.output);const output=path.resolve(values.output),stem=output.slice(0,-5);
 const outputs=[output,`${stem}-trials.csv`,`${stem}-success.svg`,`${stem}-cancel.svg`];
 assert.equal(path.extname(output),".json");assert.equal(path.dirname(output),path.join(here,"results"));
 for(const file of outputs){try{await access(file);throw Error(`Evidence exists: ${file}`)}catch(error){if(error.code!=="ENOENT")throw error}}
 const sourceCommit=git("rev-parse","HEAD").toString().trim();assert.equal(git("branch","--show-current").toString().trim(),"");
 const production=norm(git("diff","--name-only",protocol.baseline,sourceCommit,"--","src")).trim().split("\n").sort();assert.deepEqual(production,[...protocol.production].sort());
 const inputs=[...new Set([
  ...git("ls-files","-z","--","src","tests","package.json","package-lock.json").toString().split("\0").filter(Boolean),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","native.config.ts","tsconfig.json"].map(file=>`benchmarks/discarded-response-bodies/${file}`),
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
 const pairs=allSpecs().map(spec=>{const b=rows.find(row=>row.arm==="baseline"&&row.id===caseId(spec)),c=rows.find(row=>row.arm==="candidate"&&row.id===caseId(spec));return{id:caseId(spec),control:isControl(spec),equal:isControl(spec)?Boolean(b&&c&&canonical(normalised(b))===canonical(normalised(c))):null}});
 const gates={rows:rows.length===108&&new Set(rows.map(row=>`${row.arm}/${row.id}`)).size===108,controls:pairs.filter(pair=>pair.control).length===18&&pairs.filter(pair=>pair.control).every(pair=>pair.equal),source:canonical(source)===canonical(await inventory()),candidateContracts:rows.filter(row=>row.arm==="candidate"&&desired(row)).length===54,baselineContracts:rows.filter(row=>row.arm==="baseline"&&desired(row)).length===18};
 const metrics=["fetches","arrayBuffers","texts","cancels","underlying","releases","events"],states=["bodyUsed","locked","cancels","underlying","pendingCancellation"];
 const header=["arm","reader","status","body","contract",...states.map(state=>`source.${state}`),...["setup","exercise","cleanup","all"].flatMap(phase=>metrics.map(metric=>`${phase}.${metric}`))];
 const csv=[header,...rows.map(row=>[row.arm,row.spec.reader,row.spec.status,row.spec.body,Number(desired(row)),...states.map(state=>row.sourceState?Number(row.sourceState[state]):""),...["setup","exercise","cleanup","all"].flatMap(phase=>metrics.map(metric=>row.work[phase][metric]))])].map(row=>row.join(",")).join("\n")+"\n";
 function graph(kind){
  const groups=["bytes","json","bundle"],count=(group,arm)=>rows.filter(row=>row.arm===arm&&row.spec.reader===group).reduce((sum,row)=>sum+(kind==="success"?Number(desired(row)):row.sourceState?.cancels??0),0);
  const maximum=Math.max(1,...groups.flatMap(group=>["baseline","candidate"].map(arm=>count(group,arm)))),title=kind==="success"?"Desired response-body ownership contracts":"Source cancellation requests for discarded bodies";
  return[
   '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">',
   `<title>${title}</title>`,"<desc>Controlled native Response/ReadableStream interfaces. Each reader has 18 trials per arm: six controls and twelve discarded non-null bodies.</desc>",
   `<text x="10" y="24" font-size="18">${title}</text>`,
   '<text x="10" y="48" font-size="12">Blue: baseline. Green: candidate. Cancellation starts before return; underlying cleanup may reject or stay pending.</text>',
   ...groups.flatMap((group,index)=>["baseline","candidate"].map((arm,n)=>`<rect data-reader="${group}" data-arm="${arm}" data-count="${count(group,arm)}" x="280" y="${90+index*60+n*14}" width="${(count(group,arm)/maximum*600).toFixed(2)}" height="11" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${102+index*60+n*14}" font-size="12">${group}: ${arm} ${count(group,arm)}</text>`)),
   '<text x="10" y="320" font-size="12">Interface counts, not HTTP/TCP, memory, CPU or latency measurements.</text>',"</svg>\n",
  ].join("\n");
 }
 const graphs=[graph("success"),graph("cancel")],derivatives=outputs.slice(1).map((file,index)=>({path:path.basename(file),sha256:sha([csv,...graphs][index])}));
 const require=createRequire(path.join(root,"package.json"));
 const raw={schemaVersion:1,experiment:protocol.experiment,baseline:protocol.baseline,sourceCommit,startedAt,finishedAt:new Date().toISOString(),environment:{node:process.version,undici:process.versions.undici,platform:process.platform,osRelease:os.release(),typescript:require("typescript/package.json").version,esbuild:require("esbuild/package.json").version,playwright:require("@playwright/test/package.json").version},protocolSha256:sha(protocolBody),source,production,executables,fixture,rows,pairs,gates,fatal,derivatives,complete:!fatal&&Object.values(gates).every(Boolean)};
 let body=JSON.stringify(raw)+"\n";if(Buffer.byteLength(body)>protocol.limits.maximumRawBytes){raw.complete=false;raw.fatal={name:"Error",message:"Byte limit exceeded"};body=JSON.stringify(raw)+"\n"}
 await mkdir(path.dirname(output),{recursive:true});for(const[index,data]of[body,csv,...graphs].entries())await writeFile(outputs[index],data,{flag:"wx"});
 console.log(JSON.stringify({complete:raw.complete,rows:rows.length,bytes:Buffer.byteLength(body),gates,fatal}));assert.equal(raw.complete,true);
}
