import {nativeSpecs,caseId,type Observation,type Spec} from "../immutable-fill-coalescing/fixtures.js";
import {assertImmutableFillContract,expectedImmutableWork} from "../../tests/helpers/immutable-fill-contract.js";
export {nativeSpecs as allSpecs,caseId};
export const faults=["wrong-document","wrong-index-plan","fulfilled-logout","logout-publication","missing-caller","extra-remote"] as const;
export type Fault=typeof faults[number];
export function faultSpec(fault:Fault):Spec{
 const base={payload:"multibyte" as const,replicate:0 as const};
 const specs:Record<Fault,Pick<Spec,"recipe"|"path"|"fanout">>={
  "wrong-document":{recipe:"publication-gap",path:"snapshot-point",fanout:2},
  "wrong-index-plan":{recipe:"warm-hit",path:"index-covered",fanout:2},
  "fulfilled-logout":{recipe:"logout-during-fill",path:"trie-point",fanout:8},
  "logout-publication":{recipe:"logout-during-fill",path:"trie-point",fanout:8},
  "missing-caller":{recipe:"different-clients",path:"snapshot-point",fanout:2},
  "extra-remote":{recipe:"remote-overlap",path:"snapshot-point",fanout:8},
 };
 return{...base,...specs[fault]};
}
export function mutate(row:Observation,fault:Fault):Observation{
 const copy=JSON.parse(JSON.stringify(row)) as Observation,first=copy.outcomes[0]!;
 if(fault==="wrong-document"&&first.status==="fulfilled")first.value=null;
 if(fault==="wrong-index-plan"&&first.status==="fulfilled")first.value={...(first.value as Record<string,never>),plan:"scan"};
 if(fault==="fulfilled-logout")copy.outcomes[0]={caller:0,owner:0,round:0,status:"fulfilled",value:copy.fixtures[0]!.document};
 if(fault==="logout-publication")copy.work.exercise.publications=1;
 if(fault==="missing-caller")copy.outcomes.pop();
 if(fault==="extra-remote")copy.work.exercise.remoteAttempts+=1;
 return copy;
}
export function classify(row:Observation,spec:Spec,oracle:"legacy-qualified-browser"|"current-shared"){
 try{
  if(oracle==="current-shared")assertImmutableFillContract(row,spec);
  else{
   const[reads,publications]=expectedImmutableWork(spec),work=row.work.exercise;
   if(row.fatal!==null||!row.cleanup.empty||!row.cleanup.restored||!row.inputsUnchanged||!row.ownership.detached||work.remoteAttempts!==reads||work.publications!==publications||work.persistentSets!==publications)throw new Error("Legacy qualified browser assertion failed");
  }
  return{accepted:true,error:null};
 }catch(error){return{accepted:false,error:error instanceof Error?error.message:String(error)}}
}
export const faultBaseId=(fault:Fault)=>caseId(faultSpec(fault));
