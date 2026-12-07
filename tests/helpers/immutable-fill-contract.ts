import type {Observation,Spec} from "../../benchmarks/immutable-fill-coalescing/fixtures.js";
const canonical=(value:unknown):string=>value===null||typeof value!=="object"?JSON.stringify(value)??"undefined":Array.isArray(value)?`[${value.map(canonical).join(",")}]`:`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical((value as Record<string,unknown>)[key])}`).join(",")}}`;

export function expectedImmutableWork(spec:Spec):[number,number]{
  const counts:Record<Spec["recipe"],[number,number]>={
    "publication-gap":[1,1],"remote-overlap":[1,1],
    "sequential-cold":[spec.fanout,spec.fanout],"warm-hit":[0,0],
    "different-keys":[spec.fanout,spec.fanout],"different-clients":[spec.fanout,spec.fanout],
    "remote-failure-retry":[2,1],"logout-during-fill":[1,0],
  };
  return counts[spec.recipe];
}

export function assertImmutableFillContract(row:Observation,spec:Spec):void{
  const require=(condition:boolean,message:string)=>{if(!condition)throw new Error(message)};
  require(row.fatal===null,"Immutable-fill fixture failed");
  require(row.cleanup.empty&&row.cleanup.restored,"Immutable-fill cleanup failed");
  require(row.inputsUnchanged&&row.ownership.detached,"Immutable-fill inputs or ownership changed");
  const[reads,publications]=expectedImmutableWork(spec),work=row.work.exercise;
  require(work.remoteAttempts===reads&&work.publications===publications&&work.persistentSets===publications,"Unexpected immutable-fill work");
  const retry=spec.recipe==="remote-failure-retry";
  require(row.outcomes.length===spec.fanout+Number(retry),"Missing immutable-fill caller outcome");
  const seen=new Set<string>();
  for(const outcome of row.outcomes){
    const identity=`${outcome.round}/${outcome.caller}`;
    require(Number.isInteger(outcome.caller)&&outcome.caller>=0&&outcome.caller<spec.fanout&&!seen.has(identity),"Invalid or duplicate immutable-fill caller");
    seen.add(identity);
    const owner=["different-keys","different-clients"].includes(spec.recipe)?outcome.caller:0;
    require(outcome.owner===owner,"Unexpected immutable-fill owner");
    require(outcome.round===0||retry&&outcome.round===1&&outcome.caller===(spec.replicate===1?spec.fanout-1:0),"Unexpected immutable-fill retry");
    if(outcome.round===0&&(retry||spec.recipe==="logout-during-fill")){
      require(outcome.status==="rejected","Interrupted immutable read fulfilled");
      if(outcome.status!=="rejected")continue;
      if(retry)require(outcome.error.name==="HttpObjectReadError"&&outcome.error.status===503,"Unexpected immutable-read failure");
      else require(outcome.error.name==="Error"&&outcome.error.message==="ThimbleDB client is logged out"&&outcome.error.status===null,"Unexpected logout error");
    }else{
      require(outcome.status==="fulfilled","Successful immutable read rejected");
      if(outcome.status!=="fulfilled")continue;
      const fixture=row.fixtures[owner];require(fixture!==undefined,"Missing immutable fixture owner");
      const document=fixture!.document,expected=spec.path==="index-covered"?{documents:[{id:document.id,label:document.label}],plan:"index",indexName:"by-kind",scannedDocuments:1}:document;
      require(canonical(outcome.value)===canonical(expected),"Immutable read returned an unexpected value or plan");
    }
  }
  for(let caller=0;caller<spec.fanout;caller++)require(seen.has(`0/${caller}`),"Missing initial immutable-fill caller");
}
