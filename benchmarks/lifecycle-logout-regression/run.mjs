import assert from "node:assert/strict";
import {readFile,writeFile,mkdir,access} from "node:fs/promises";
import {parseArgs} from "node:util";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {allSpecs,caseId,runCase,mutate,mutations,classify} from "./fixtures.ts";
import {render} from "./formats.mjs";
import {AUTHORITATIVE_PROTOCOL,sha,norm,git,equal,verifyProtocol,specifications,products,freshApi,fixtureBundle,verifyObservation,verifyInputs,verifyFormats,sourceInputs,verifyScope} from "./verify.mjs";
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"..",".."),protocol=await verifyProtocol();
equal(allSpecs(),specifications());equal(mutations,protocol.matrix.oracleMutations);
const {values}=parseArgs({options:{preflight:{type:"boolean"},output:{type:"string"}}});
async function collect(inputs=[],rows=[]){
 for(const spec of allSpecs()){const observation=await runCase(await freshApi(spec),spec);inputs.push({id:caseId(spec),kind:"actual",valid:true,observation});verifyObservation(observation)}
 for(const base of inputs.filter(input=>input.observation.spec.fanout===8&&input.observation.spec.admitted===8))for(const mutation of mutations)inputs.push({id:`${base.id}#${mutation}`,kind:"oracle-mutation",baseId:base.id,mutation,valid:false,observation:mutate(base.observation,mutation)});
 for(const input of inputs)for(const oracle of["legacy","lifecycle"]){const result=classify(input.observation,oracle);rows.push({inputId:input.id,oracle,...result,correct:result.accepted===input.valid})}
 return{inputs,rows};
}
if(values.preflight){
 const {inputs,rows}=await collect();verifyInputs(inputs,rows);const formats=render(inputs,rows);verifyFormats(inputs,rows,formats);const fixture=await fixtureBundle(null);
 console.log(JSON.stringify({preflight:true,authoritativeProtocolIdentity:true,independentCohort:true,actualCases:36,syntheticFaults:54,oracleRows:180,acceptedControls:24,decisionOnlyRejectControls:30,candidateFormats:true,fixtureModules:fixture.loaded.length,archivedModulesPerProduct:19}));
}else{
 assert.ok(values.output);const output=path.resolve(values.output);assert.equal(path.extname(output),".json");assert.equal(path.dirname(output),path.join(here,"results"));
 const stem=output.slice(0,-5),outputs=[output,`${stem}-trials.csv`,`${stem}-decisions.svg`,`${stem}-admissions.svg`];
 for(const file of outputs){try{await access(file);throw new Error(`Evidence exists: ${file}`)}catch(error){if(error.code!=="ENOENT")throw error}}
 const sourceCommit=git("rev-parse","HEAD").toString().trim();assert.equal(git("branch","--show-current").toString().trim(),"");verifyScope(sourceCommit);
 const paths=sourceInputs(sourceCommit),inventory=()=>Promise.all(paths.map(async file=>({path:file,sha256:sha(norm(await readFile(path.join(root,...file.split("/")))))}))),source=await inventory();
 for(const input of source)assert.equal(sha(norm(git("show",`${sourceCommit}:${input.path}`))),input.sha256);
 const startedAt=new Date().toISOString(),data={inputs:[],rows:[]};let fatal=null;
 try{await collect(data.inputs,data.rows);verifyInputs(data.inputs,data.rows)}catch(error){fatal={name:error.name,message:error.message,stack:error.stack}}
 const formats=render(data.inputs,data.rows),bodies=[formats.csv,formats.decisions,formats.admissions],derivatives=outputs.slice(1).map((file,index)=>({path:path.basename(file),sha256:sha(bodies[index])}));
 const raw={schemaVersion:1,experiment:protocol.experiment,baseline:protocol.baseline,sourceCommit,authoritativeProtocol:AUTHORITATIVE_PROTOCOL,protocolSha256:sha(norm(await readFile(path.join(here,"protocol.json")))),startedAt,finishedAt:new Date().toISOString(),environment:{node:process.version,platform:process.platform,osRelease:os.release()},source,products:await products(),fixture:await fixtureBundle(sourceCommit),...data,fatal,derivatives,complete:!fatal};
 if(!fatal)try{equal(source,await inventory());verifyFormats(data.inputs,data.rows,formats);assert.ok(Date.parse(raw.finishedAt)-Date.parse(startedAt)<protocol.limits.maximumRunMinutes*60000)}catch(error){raw.fatal={name:error.name,message:error.message,stack:error.stack};raw.complete=false}
 const body=JSON.stringify(raw)+"\n";assert.ok(Buffer.byteLength(body)<=protocol.limits.maximumRawBytes);
 await mkdir(path.dirname(output),{recursive:true});for(const[index,data]of[body,...bodies].entries())await writeFile(outputs[index],data,{flag:"wx"});
 console.log(JSON.stringify({complete:raw.complete,inputs:raw.inputs.length,rows:raw.rows.length,sourceInputs:source.length,bytes:Buffer.byteLength(body),fatal:raw.fatal}));assert.equal(raw.complete,true);
}
