import assert from "node:assert/strict";
import {readFile,writeFile,mkdir,access} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {parseArgs} from "node:util";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {allSpecs,runCase,canonical,caseId,isControl} from "./fixtures.ts";
import {buildApi,verifyProtocol,verifyObservation,normalised,desired,verifyFormats} from "./verify.mjs";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
const sha=body=>createHash("sha256").update(body).digest("hex"),norm=body=>body.toString().replace(/\r\n/g,"\n");
const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
const protocol=await verifyProtocol(),protocolBody=norm(await readFile(path.join(here,"protocol.json")));
const {values}=parseArgs({options:{preflight:{type:"boolean"},output:{type:"string"}}});
const metrics=["readdirStarts","readdirCompleted","readdirErrors","returnedEntries","returnedDirectories","returnedFiles"];
function formats(rows){
 const header=["arm","facade","prefix","contract","matches","errorCode",...metrics,"fixtureFiles","fixtureDirectories"];
 const csv=[header,...rows.map(row=>[row.arm,row.spec.facade,row.spec.prefix,Number(desired(row)),row.outcome.value?.length??"",row.outcome.error?.code??"",...metrics.map(metric=>row.work[metric]),row.before?.files.length??"",row.before?.directories.length??""])].map(row=>row.join(",")).join("\n")+"\n";
 function graph(kind){
  const groups=["raw","scoped"],count=(group,arm)=>rows.filter(row=>row.arm===arm&&row.spec.facade===group).reduce((sum,row)=>sum+(kind==="success"?Number(desired(row)):row.work.readdirStarts),0),maximum=Math.max(1,...groups.flatMap(group=>["baseline","candidate"].map(arm=>count(group,arm))));
  const title=kind==="success"?"Desired local prefix contracts":"Source native directory enumerations";
  return[
   '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">',
   `<title>${title}</title>`,"<desc>Controlled actual filesystem interfaces: fourteen prefixes per facade and arm, including six complete measured-work controls.</desc>",
   `<text x="10" y="24" font-size="18">${title}</text>`,
   '<text x="10" y="48" font-size="12">Blue: baseline. Green: candidate. Correct lexical matches can require additional relevant-parent traversal.</text>',
   ...groups.flatMap((group,index)=>["baseline","candidate"].map((arm,n)=>`<rect data-facade="${group}" data-arm="${arm}" data-count="${count(group,arm)}" x="280" y="${90+index*70+n*14}" width="${(count(group,arm)/maximum*600).toFixed(2)}" height="11" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${102+index*70+n*14}" font-size="12">${group}: ${arm} ${count(group,arm)}</text>`)),
   '<text x="10" y="320" font-size="12">Native interface counts, not physical IOPS, clock latency, CPU, heap or cloud measurements.</text>',"</svg>\n",
  ].join("\n");
 }
 return{csv,success:graph("success"),work:graph("work")};
}
if(values.preflight){
 const candidate=await buildApi(null),baseline=await buildApi(protocol.baseline),rows=[];
 for(const spec of allSpecs()){const row={arm:"candidate",...await runCase(candidate.api,spec)};verifyObservation(row,"candidate");rows.push(row)}
 verifyFormats(rows,formats(rows));
 console.log(JSON.stringify({preflight:true,protocolIdentityPassed:true,cases:28,candidateModules:candidate.executable.loaded.length,baselineModules:baseline.executable.loaded.length,candidateOnlyFormatProbe:true}));
}else{
 assert.ok(values.output);const output=path.resolve(values.output),stem=output.slice(0,-5),outputs=[output,`${stem}-trials.csv`,`${stem}-success.svg`,`${stem}-work.svg`];
 assert.equal(path.extname(output),".json");assert.equal(path.dirname(output),path.join(here,"results"));
 for(const file of outputs){try{await access(file);throw Error(`Evidence exists: ${file}`)}catch(error){if(error.code!=="ENOENT")throw error}}
 const sourceCommit=git("rev-parse","HEAD").toString().trim();assert.equal(git("branch","--show-current").toString().trim(),"");
 const production=norm(git("diff","--name-only",protocol.baseline,sourceCommit,"--","src")).trim().split("\n").sort();assert.deepEqual(production,[...protocol.production].sort());
 const inputs=[...new Set([
  ...git("ls-files","-z","--","src","tests","package.json","package-lock.json").toString().split("\0").filter(Boolean),
  ...[".gitattributes","protocol.json","fixtures.ts","run.mjs","verify.mjs","verify.d.mts","baseline-vitest.config.ts","tsconfig.json"].map(file=>`benchmarks/local-lexical-prefix-listing/${file}`),
  ".gitattributes","vitest.config.ts","playwright.config.ts","tsconfig.json","tsconfig.package.json","studio/tsconfig.json","benchmarks/current-regional/tsconfig.worker.json","scripts/verify-package.mjs",".github/workflows/ci.yml",
 ])].sort();
 const inventory=()=>Promise.all(inputs.map(async file=>({path:file,sha256:sha(norm(await readFile(path.join(root,...file.split("/")))))}))),source=await inventory();
 for(const input of source)assert.equal(sha(norm(git("show",`${sourceCommit}:${input.path}`))),input.sha256);
 const startedAt=new Date().toISOString(),start=performance.now(),rows=[];let fatal=null,executables={};
 try{
  const b=await buildApi(protocol.baseline),c=await buildApi(sourceCommit);executables={baseline:b.executable,candidate:c.executable};
  for(const[index,spec]of allSpecs().entries())for(const arm of index%2?["candidate","baseline"]:["baseline","candidate"]){
   assert.ok(performance.now()-start<protocol.limits.maximumRunMinutes*60_000);const row={arm,...await runCase(arm==="baseline"?b.api:c.api,spec)};rows.push(row);verifyObservation(row,arm);
  }
 }catch(error){fatal={name:error.name,message:error.message,stack:error.stack}}
 const pairs=allSpecs().map(spec=>{const b=rows.find(row=>row.arm==="baseline"&&row.id===caseId(spec)),c=rows.find(row=>row.arm==="candidate"&&row.id===caseId(spec));return{id:caseId(spec),control:isControl(spec),equal:isControl(spec)?Boolean(b&&c&&canonical(normalised(b))===canonical(normalised(c))):null}});
 const gates={rows:rows.length===56&&new Set(rows.map(row=>`${row.arm}/${row.id}`)).size===56,controls:pairs.filter(pair=>pair.control).length===12&&pairs.filter(pair=>pair.control).every(pair=>pair.equal),source:canonical(source)===canonical(await inventory()),candidateContracts:rows.filter(row=>row.arm==="candidate"&&desired(row)).length===28,baselineContracts:rows.filter(row=>row.arm==="baseline"&&desired(row)).length===12};
 const rendered=formats(rows),bodies=[rendered.csv,rendered.success,rendered.work],derivatives=outputs.slice(1).map((file,index)=>({path:path.basename(file),sha256:sha(bodies[index])}));
 const require=createRequire(path.join(root,"package.json"));
 const raw={schemaVersion:1,experiment:protocol.experiment,baseline:protocol.baseline,sourceCommit,startedAt,finishedAt:new Date().toISOString(),environment:{node:process.version,platform:process.platform,osRelease:os.release(),typescript:require("typescript/package.json").version,esbuild:require("esbuild/package.json").version},protocolSha256:sha(protocolBody),initialProtocol:"f739a8da826b84d4ad1a56e7bd714997433792a4",authoritativeProtocol:"282b4a5b93ab71ab97a8bf4c0c0c75ad3b0d9baa",source,production,executables,rows,pairs,gates,fatal,derivatives,complete:!fatal&&Object.values(gates).every(Boolean)};
 let body=JSON.stringify(raw)+"\n";if(Buffer.byteLength(body)>protocol.limits.maximumRawBytes){raw.complete=false;raw.fatal={name:"Error",message:"Byte limit exceeded"};body=JSON.stringify(raw)+"\n"}
 await mkdir(path.dirname(output),{recursive:true});for(const[index,data]of[body,...bodies].entries())await writeFile(outputs[index],data,{flag:"wx"});
 console.log(JSON.stringify({complete:raw.complete,rows:rows.length,bytes:Buffer.byteLength(body),gates,fatal}));assert.equal(raw.complete,true);
}
