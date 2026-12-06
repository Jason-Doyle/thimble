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
import {AUTHORITATIVE_PROTOCOL,buildApi,verifyProtocol,verifyObservation,normalised,desired,verifyFormats,specifications,sourceInputs,verifyProduction} from "./verify.mjs";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..","..");
const sha=body=>createHash("sha256").update(body).digest("hex"),norm=body=>body.toString().replace(/\r\n/g,"\n");
const git=(...args)=>execFileSync("git",["--no-pager",...args],{cwd:root,maxBuffer:80*1024*1024});
const protocol=await verifyProtocol(),protocolBody=norm(await readFile(path.join(here,"protocol.json")));
assert.equal(canonical(allSpecs()),canonical(specifications()),"Independent fixed cohort");
const {values}=parseArgs({options:{preflight:{type:"boolean"},output:{type:"string"}}});
const phases=["setup","exercise","release","verification","cleanup"],metrics=["gets","getCompletions","puts","putCompletions","putBytes","deletes","deleteCompletions","lists","failures","events"];
function formats(rows){
 const header=["arm","keyForm","policy","scenario","contract","admittedEtag","probeEtag","hits","misses","entries","bytes",...metrics,...phases.map(phase=>`${phase}Gets`)];
 const csv=[header,...rows.map(row=>{
  const last=row.checkpoints.find(checkpoint=>checkpoint.label==="after-probe")?.state.metrics;
  return[row.arm,row.spec.keyForm,row.spec.policy,row.spec.scenario,Number(desired(row)),row.admitted?.etag??"",row.probe?.etag??"",last?.hits??"",last?.misses??"",last?.entries??"",last?.bytes??"",...metrics.map(metric=>row.work.all[metric]),...phases.map(phase=>row.work[phase].gets)];
 })].map(row=>row.join(",")).join("\n")+"\n";
 function graph(kind){
  const groups=["content","locations"],count=(group,arm)=>rows.filter(row=>row.arm===arm&&row.spec.policy===group).reduce((sum,row)=>sum+(kind==="success"?Number(desired(row)):row.work.all.gets),0),maximum=Math.max(1,...groups.flatMap(group=>["baseline","candidate"].map(arm=>count(group,arm))));
  const title=kind==="success"?"Desired Node cache publication contracts":"Delegate get interface calls";
  return[
   '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">',
   `<title>${title}</title>`,"<desc>Controlled Node cache schedules: sixteen cases and six complete measured controls per policy and arm.</desc>",
   `<text x="10" y="24" font-size="18">${title}</text>`,
   '<text x="10" y="48" font-size="12">Blue: baseline. Green: candidate. Corrected stale hits can require additional delegate reads.</text>',
   ...groups.flatMap((group,index)=>["baseline","candidate"].map((arm,n)=>`<rect data-policy="${group}" data-arm="${arm}" data-count="${count(group,arm)}" x="280" y="${90+index*70+n*14}" width="${(count(group,arm)/maximum*600).toFixed(2)}" height="11" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${102+index*70+n*14}" font-size="12">${group}: ${arm} ${count(group,arm)}</text>`)),
   '<text x="10" y="320" font-size="12">Interface counts, not CPU, heap, latency, throughput or physical storage measurements.</text>',"</svg>\n",
  ].join("\n");
 }
 return{csv,success:graph("success"),work:graph("work")};
}
if(values.preflight){
 const candidate=await buildApi(null),baseline=await buildApi(protocol.baseline),rows=[];
 for(const spec of allSpecs()){const row={arm:"candidate",...await runCase(candidate.api,spec)};verifyObservation(row,"candidate");rows.push(row)}
 verifyFormats(rows,formats(rows));
 console.log(JSON.stringify({preflight:true,protocolIdentityPassed:true,independentCohortPassed:true,cases:32,candidateModules:candidate.executable.loaded.length,baselineModules:baseline.executable.loaded.length,candidateOnlyFormatProbe:true}));
}else{
 assert.ok(values.output);const output=path.resolve(values.output),stem=output.slice(0,-5),outputs=[output,`${stem}-trials.csv`,`${stem}-success.svg`,`${stem}-work.svg`];
 assert.equal(path.extname(output),".json");assert.equal(path.dirname(output),path.join(here,"results"));
 for(const file of outputs){try{await access(file);throw Error(`Evidence exists: ${file}`)}catch(error){if(error.code!=="ENOENT")throw error}}
 const sourceCommit=git("rev-parse","HEAD").toString().trim();assert.equal(git("branch","--show-current").toString().trim(),"");verifyProduction(protocol.baseline,sourceCommit);
 const inputs=sourceInputs(sourceCommit),inventory=()=>Promise.all(inputs.map(async file=>({path:file,sha256:sha(norm(await readFile(path.join(root,...file.split("/")))))}))),source=await inventory();
 for(const input of source)assert.equal(sha(norm(git("show",`${sourceCommit}:${input.path}`))),input.sha256);
 const startedAt=new Date().toISOString(),start=performance.now(),rows=[];let fatal=null,executables={};
 try{
  const b=await buildApi(protocol.baseline),c=await buildApi(sourceCommit);executables={baseline:b.executable,candidate:c.executable};
  for(const[index,spec]of allSpecs().entries())for(const arm of index%2?["candidate","baseline"]:["baseline","candidate"]){
   assert.ok(performance.now()-start<protocol.limits.maximumRunMinutes*60_000);const row={arm,...await runCase(arm==="baseline"?b.api:c.api,spec)};rows.push(row);verifyObservation(row,arm);
  }
 }catch(error){fatal={name:error.name,message:error.message,stack:error.stack}}
 const pairs=allSpecs().map(spec=>{const b=rows.find(row=>row.arm==="baseline"&&row.id===caseId(spec)),c=rows.find(row=>row.arm==="candidate"&&row.id===caseId(spec));return{id:caseId(spec),control:isControl(spec),equal:isControl(spec)?Boolean(b&&c&&canonical(normalised(b))===canonical(normalised(c))):null}});
 const gates={rows:rows.length===64&&new Set(rows.map(row=>`${row.arm}/${row.id}`)).size===64,controls:pairs.filter(pair=>pair.control).length===12&&pairs.filter(pair=>pair.control).every(pair=>pair.equal),source:canonical(source)===canonical(await inventory()),candidateContracts:rows.filter(row=>row.arm==="candidate"&&desired(row)).length===32,baselineContracts:rows.filter(row=>row.arm==="baseline"&&desired(row)).length===12};
 const rendered=formats(rows),bodies=[rendered.csv,rendered.success,rendered.work],derivatives=outputs.slice(1).map((file,index)=>({path:path.basename(file),sha256:sha(bodies[index])}));
 const require=createRequire(path.join(root,"package.json"));
 const raw={schemaVersion:1,experiment:protocol.experiment,baseline:protocol.baseline,sourceCommit,startedAt,finishedAt:new Date().toISOString(),environment:{node:process.version,platform:process.platform,osRelease:os.release(),typescript:require("typescript/package.json").version,esbuild:require("esbuild/package.json").version},protocolSha256:sha(protocolBody),authoritativeProtocol:AUTHORITATIVE_PROTOCOL,source,production:protocol.production,executables,rows,pairs,gates,fatal,derivatives,complete:!fatal&&Object.values(gates).every(Boolean)};
 let body=JSON.stringify(raw)+"\n";if(Buffer.byteLength(body)>protocol.limits.maximumRawBytes){raw.complete=false;raw.fatal={name:"Error",message:"Byte limit exceeded"};body=JSON.stringify(raw)+"\n"}
 await mkdir(path.dirname(output),{recursive:true});for(const[index,data]of[body,...bodies].entries())await writeFile(outputs[index],data,{flag:"wx"});
 console.log(JSON.stringify({complete:raw.complete,rows:rows.length,bytes:Buffer.byteLength(body),gates,fatal}));assert.equal(raw.complete,true);
}
