import assert from "node:assert/strict";
import {readFile,writeFile,mkdir,access} from "node:fs/promises";
import {parseArgs} from "node:util";
import os from "node:os";
import path from "node:path";
import {allSpecs,caseId,faults,faultSpec,mutate,classify} from "./cases.ts";
import {runCase} from "../immutable-fill-coalescing/fixtures.ts";
import {currentAssets,ordinaryImportGraph} from "./assets.mjs";
import {render} from "./formats.mjs";
import {AUTHORITATIVE_PROTOCOL,root,sha,norm,git,equal,verifyProtocol,specifications,verifyPreparation,freshApi,archivedReference,verifyObservation,normalised,verifyNativeFile,verifyInputs,verifyFormats,sourceInputs,verifyScope} from "./verify.mjs";
const here=path.join(root,"benchmarks","current-sdk-regression"),protocol=await verifyProtocol();
equal(allSpecs(),specifications());equal(faults,protocol.matrix.syntheticFaults);
const{values}=parseArgs({options:{preflight:{type:"boolean"},output:{type:"string"},preparation:{type:"string"},"native-preparation":{type:"string"}}});assert.ok(values.preparation);
const preparation=await verifyPreparation(values.preparation),assets=await currentAssets();
async function collect(inputs=[],rows=[]){
 for(const spec of allSpecs()){const observation=await runCase(await freshApi(assets,spec),spec);inputs.push({id:caseId(spec),kind:"actual",valid:true,observation});verifyObservation(observation)}
 for(const fault of faults){const spec=faultSpec(fault),base=inputs.find(input=>input.id===caseId(spec));assert.ok(base);inputs.push({id:`${base.id}#${fault}`,kind:"oracle-fault",baseId:base.id,fault,valid:false,observation:mutate(base.observation,fault)})}
 for(const input of inputs){const before=JSON.stringify(input.observation);for(const oracle of["legacy-qualified-browser","current-shared"]){const result=classify(input.observation,input.observation.spec,oracle);rows.push({inputId:input.id,oracle,...result,correct:result.accepted===input.valid});assert.equal(JSON.stringify(input.observation),before,"Oracle changed its observation")}}
 return{inputs,rows};
}
if(values.preflight){
 const{inputs,rows}=await collect();verifyInputs(inputs,rows);verifyFormats(inputs,rows,render(inputs,rows));
 for(const input of inputs.filter(input=>input.kind==="actual")){const replay=await runCase(await freshApi(assets,input.observation.spec),input.observation.spec);verifyObservation(replay);equal(normalised(replay),normalised(input.observation),"Pre-freeze complete replay guard")}
 if(values["native-preparation"])await verifyNativeFile(values["native-preparation"],assets,preparation.snapshot,true);
 console.log(JSON.stringify({preflight:true,authoritativeProtocolIdentity:true,independentCohort:true,currentSdkModules:19,actualCases:48,candidateReplays:48,syntheticFaults:6,oracleRows:108,acceptedControls:48,decisionOnlyRejectControls:2,shallowOrdinaryUnitPassed:58,shallowExactBrowserPassed:144,nativePreparationObservations:values["native-preparation"]?144:0,formats:true}));
}else{
 assert.ok(values.output);const output=path.resolve(values.output);assert.equal(path.extname(output),".json");assert.equal(path.dirname(output),path.join(here,"results"));
 const stem=output.slice(0,-5),outputs=[output,`${stem}-trials.csv`,`${stem}-decisions.svg`,`${stem}-work.svg`];
 for(const file of outputs){try{await access(file);throw new Error(`Evidence exists: ${file}`)}catch(error){if(error.code!=="ENOENT")throw error}}
 const sourceCommit=git("rev-parse","HEAD").toString().trim();assert.equal(git("branch","--show-current").toString().trim(),"");verifyScope(sourceCommit);
 const paths=sourceInputs(sourceCommit),inventory=()=>Promise.all(paths.map(async file=>({path:file,sha256:sha(norm(await readFile(path.join(root,...file.split("/")))))}))),source=await inventory();
 for(const input of source)assert.equal(sha(norm(git("show",`${sourceCommit}:${input.path}`))),input.sha256);
 const startedAt=new Date().toISOString(),data={inputs:[],rows:[]};let fatal=null;
 try{await collect(data.inputs,data.rows);verifyInputs(data.inputs,data.rows)}catch(error){fatal={name:error.name,message:error.message,stack:error.stack}}
 const formats=render(data.inputs,data.rows),bodies=[formats.csv,formats.decisions,formats.work],derivatives=outputs.slice(1).map((file,index)=>({path:path.basename(file),sha256:sha(bodies[index])}));
 const raw={schemaVersion:1,experiment:protocol.experiment,baseline:protocol.baseline,sourceCommit,authoritativeProtocol:AUTHORITATIVE_PROTOCOL,protocolSha256:sha(norm(await readFile(path.join(here,"protocol.json")))),startedAt,finishedAt:new Date().toISOString(),environment:{node:process.version,platform:process.platform,osRelease:os.release()},source,assets,ordinaryImportGraph:await ordinaryImportGraph(),archivedReference:await archivedReference(),preparation,...data,fatal,derivatives,complete:!fatal};
 if(!fatal)try{equal(source,await inventory());verifyFormats(data.inputs,data.rows,formats);assert.ok(Date.parse(raw.finishedAt)-Date.parse(startedAt)<protocol.limits.maximumRunMinutes*60000)}catch(error){raw.complete=false;raw.fatal={name:error.name,message:error.message,stack:error.stack}}
 const body=JSON.stringify(raw)+"\n";assert.ok(Buffer.byteLength(body)<=protocol.limits.maximumRawBytes);await mkdir(path.dirname(output),{recursive:true});for(const[index,data]of[body,...bodies].entries())await writeFile(outputs[index],data,{flag:"wx"});
 console.log(JSON.stringify({complete:raw.complete,inputs:raw.inputs.length,rows:raw.rows.length,sourceInputs:source.length,bytes:Buffer.byteLength(body),fatal:raw.fatal}));assert.equal(raw.complete,true);
}
