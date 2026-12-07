import type * as PublicApi from "../../src/index.js";
import type {CachedJsonObject,PersistentObjectCache} from "../../src/browser/cache.js";
import type {JsonValue} from "../../src/core.js";
import {assertLogoutContract,type LogoutObservation,type Product} from "./assert-logout.js";
type Api=typeof PublicApi;
type FixtureDocument={id:string;kind:string;label:{text:string;detail:{count:number}}};
export type Spec={path:"snapshot-point"|"trie-point"|"index-covered";fanout:2|8;admitted:number;product:Product};
export const allSpecs=():Spec[]=>(["snapshot-point","trie-point","index-covered"] as const).flatMap(path=>([2,8] as const).flatMap(fanout=>(fanout===2?[1,2]:[1,3,7,8]).flatMap(admitted=>(["historical-p20","qualified-p20"] as const).map(product=>({path,fanout,admitted,product})))));
export const caseId=(spec:Spec)=>[spec.path,spec.fanout,spec.admitted,spec.product].join("/");
export const canonical=(value:unknown):string=>value===null||typeof value!=="object"?JSON.stringify(value)??"undefined":Array.isArray(value)?`[${value.map(canonical).join(",")}]`:`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical((value as Record<string,unknown>)[key])}`).join(",")}}`;
const clone=<T>(value:T):T=>JSON.parse(JSON.stringify(value)) as T;
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(yes=>{resolve=yes});return{promise,resolve}}
type Locks={request<T>(name:string,operation:()=>Promise<T>):Promise<T>};
function modelLocks():Locks{
 const pending=new Map<string,Promise<void>>();
 return{request<T>(name:string,operation:()=>Promise<T>){
  const result=(pending.get(name)??Promise.resolve()).then(operation),done=result.then(()=>undefined,()=>undefined);
  pending.set(name,done);void done.then(()=>{if(pending.get(name)===done)pending.delete(name)});return result;
 }};
}
async function fixtureFor(api:Api,spec:Spec){
 const collection="notes",document={id:"record",kind:"kept",label:{text:"caf\u00e9-\u96ea",detail:{count:1}}};
 const object=(key:string,value:unknown)=>({key,etag:`p29:${key}`,value:value as JsonValue});
 if(spec.path==="trie-point"){
  const hash=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(document.id)))].map(byte=>byte.toString(16).padStart(2,"0")).join("");
  const[first,second]=api.triePathFromHash(hash),headKey=api.trieHeadKey(collection),targetKey=api.trieNodeKey(collection,"c".repeat(64));
  return{collection,document,headKey,targetKey,objects:[object(headKey,{revision:1,rootHash:"a".repeat(64)}),object(api.trieNodeKey(collection,"a".repeat(64)),{kind:"root",children:{[first!]:"b".repeat(64)}}),object(api.trieNodeKey(collection,"b".repeat(64)),{kind:"branch",children:{[second!]:"c".repeat(64)}}),object(targetKey,{kind:"leaf",documents:{record:document}})]};
 }
 const headKey=api.snapshotHeadKey(collection);
 if(spec.path==="index-covered"){
  const definition={name:"by-kind",fields:["kind"],mode:"equality" as const,include:["label"]},page=api.buildSecondaryIndexPage(definition,[document]),encoded=api.encodeSecondaryIndexPage(page),targetKey=api.snapshotIndexKey(collection,"by-kind","e".repeat(64));
  return{collection,document,headKey,targetKey,objects:[object(headKey,{revision:1,snapshotHash:"d".repeat(64),indexes:{"by-kind":{hash:"e".repeat(64),entries:1,decodedBytes:encoded.byteLength}}}),object(targetKey,page)]};
 }
 const targetKey=api.snapshotPageKey(collection,"d".repeat(64));
 return{collection,document,headKey,targetKey,objects:[object(headKey,{revision:1,snapshotHash:"d".repeat(64)}),object(targetKey,{documents:{record:document}})]};
}
export async function runCase(api:Api,spec:Spec){
 const realNow=Date.now,realSet=setTimeout,realClear=clearTimeout,navigatorDescriptor=Object.getOwnPropertyDescriptor(globalThis,"navigator");
 if(typeof navigator==="undefined")Object.defineProperty(globalThis,"navigator",{configurable:true,value:{}});
 const locksDescriptor=Object.getOwnPropertyDescriptor(navigator,"locks"),native=navigator.locks,provider:Locks=native?{async request<T>(name:string,operation:()=>Promise<T>){return await native.request(name,operation)}}:modelLocks();
 Date.now=()=>Date.UTC(2026,11,7);
 const events:Array<{sequence:number;phase:string;op:string;[key:string]:unknown}>=[],outcomes:Array<LogoutObservation["outcomes"][number]&{value?:unknown}>=[];
 let phase="setup",misses=0,publicationRequests=0,logoutStarted=false,fatal:{name:string;message:string}|null=null;
 let cache:InstanceType<Api["TieredObjectCache"]>|undefined,client:InstanceType<Api["ThimbleClient"]>|undefined,held:Promise<unknown>|undefined,logout:Promise<void>|undefined;
 let fixture:Awaited<ReturnType<typeof fixtureFor>>|undefined,inputBefore="",inputsUnchanged=false,empty=false,restored=false;
 const store=new Map<string,CachedJsonObject>(),jobs:Promise<void>[]=[],releaseMisses=deferred(),releasePublication=deferred(),acquired=deferred(),allMisses=deferred(),publications=Array.from({length:spec.fanout},deferred);
 const scope=`p29:${caseId(spec)}`,lifecycleKey=`thimbledb:lifecycle:${scope}`;
 const record=(op:string,detail:Record<string,unknown>={})=>events.push({sequence:events.length,phase,op,...clone(detail)});
 const bounded=async<T>(promise:Promise<T>,name:string):Promise<T>=>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=realSet(()=>reject(new Error(`Driver barrier ${name} timed out`)),10_000)})])}finally{if(timer!==undefined)realClear(timer)}};
 const observed:Locks={request(name,operation){
  record("lock-request",{key:name});
  if(phase==="exercise"&&!logoutStarted&&name===lifecycleKey){publicationRequests++;publications[publicationRequests-1]?.resolve()}
  return provider.request(name,async()=>{record("lock-enter",{key:name});try{return await operation()}finally{record("lock-exit",{key:name})}});
 }};
 Object.defineProperty(navigator,"locks",{configurable:true,value:observed});
 let metrics:ReturnType<InstanceType<Api["TieredObjectCache"]>["metrics"]>|null=null;
 try{
  fixture=await fixtureFor(api,spec);inputBefore=canonical(fixture);
  const persistent:PersistentObjectCache={
   async get(key){const value=store.get(key)??null;record("persistent-get",{key,value});return value?structuredClone(value):null},
   async set(entry){record("persistent-set",{entry});store.set(entry.key,structuredClone(entry))},
   async delete(key){record("persistent-delete",{key});store.delete(key)},
   async clear(){record("persistent-clear");store.clear()},
   async destroy(){record("persistent-destroy");store.clear()},
  };
  class RecordingCache extends api.TieredObjectCache{
   override async get(key:string){
    const value=await super.get(key);record("cache-get",{key,value});
    if(phase==="exercise"&&key===fixture!.targetKey&&value===null){
     const ordinal=++misses;record("target-miss",{ordinal,held:ordinal>spec.admitted});
     if(misses===spec.fanout)allMisses.resolve();
     if(ordinal>spec.admitted)await releaseMisses.promise;
     record("target-miss-return",{ordinal});
    }
    return value;
   }
   override async set(entry:CachedJsonObject){record("cache-set",{entry});await super.set(entry);record("cache-set-done",{key:entry.key})}
   override async destroy(){record("cache-destroy");await super.destroy()}
  }
  cache=new RecordingCache(new api.MemoryObjectCache(),persistent);
  const objects=new Map(fixture.objects.map(object=>[object.key,object]));
  const reader:PublicApi.JsonObjectReader={async get(key,ifNoneMatch){
   record("remote-request",{key,ifNoneMatch:ifNoneMatch??null});
   const object=objects.get(key),response:PublicApi.RemoteJsonObject=object?{status:"found",key,etag:object.etag,value:structuredClone(object.value),bytes:new TextEncoder().encode(JSON.stringify(object.value)).byteLength}:{status:"missing",key};
   record("remote-result",{key,response});return response;
  }};
  client=new api.ThimbleClient({cache,reader,scopeId:scope,channelName:scope,headTtlMs:60_000,collectionLayouts:{notes:spec.path==="trie-point"?"trie":"snapshot"},collectionIndexes:spec.path==="index-covered"?{notes:[{name:"by-kind",fields:["kind"],mode:"equality",include:["label"]}]}:{}});
  for(const object of fixture.objects)if(object.key!==fixture.targetKey)await cache.set({...object,cachedAt:Date.now(),checkedAt:Date.now(),immutable:object.key!==fixture.headKey});
  const read=()=>spec.path==="index-covered"?client!.queryDocuments<FixtureDocument>("notes",{version:1,where:{field:"kind",operator:"eq",value:"kept"},maxScanDocuments:1},["label"]):client!.get("notes","record");
  const launch=(caller:number)=>{
   record("caller-start",{caller});
   jobs.push(read().then(value=>{outcomes.push({caller,owner:0,round:0,status:"fulfilled",value:clone(value)});record("caller-fulfilled",{caller,value})},(error:unknown)=>{
    const failure={name:error instanceof Error?error.name:typeof error,message:error instanceof Error?error.message:String(error),status:typeof(error as {status?:unknown}|null)?.status==="number"?(error as {status:number}).status:null};
    outcomes.push({caller,owner:0,round:0,status:"rejected",error:failure});record("caller-rejected",{caller,error:failure});
   }));
  };
  phase="exercise";
  held=provider.request(lifecycleKey,async()=>{record("driver-lock-held");acquired.resolve();await releasePublication.promise;record("driver-lock-released")});
  await bounded(acquired.promise,"lifecycle holder");
  launch(0);await bounded(publications[0]!.promise,"leader publication");
  for(let caller=1;caller<spec.fanout;caller++){
   launch(caller);
   if(spec.product==="historical-p20"&&caller<spec.admitted)await bounded(publications[caller]!.promise,"admitted publication");
  }
  await bounded(allMisses.promise,"all target misses");
  record("logout-start",{misses,publicationRequests});logoutStarted=true;logout=client.logout();
  record("release-target-misses");releaseMisses.resolve();record("release-publication");releasePublication.resolve();
  await bounded(Promise.all(jobs),"all caller outcomes");await bounded(logout,"logout cleanup");await bounded(held,"holder completion");
  inputsUnchanged=canonical(fixture)===inputBefore;metrics=cache.metrics();
 }catch(error){fatal={name:error instanceof Error?error.name:typeof error,message:error instanceof Error?error.message:String(error)}}
 finally{
  try{
   releaseMisses.resolve();releasePublication.resolve();
   await bounded(Promise.allSettled(jobs),"final callers");
   if(held)await bounded(held.catch(()=>undefined),"final holder");
   if(logout)await bounded(logout.catch(()=>undefined),"final logout");
   phase="cleanup";client?.close();await cache?.destroy();empty=(cache?.metrics().memoryEntries??-1)===0&&store.size===0;
  }finally{
   if(locksDescriptor)Object.defineProperty(navigator,"locks",locksDescriptor);else Reflect.deleteProperty(navigator,"locks");
   if(!navigatorDescriptor)Reflect.deleteProperty(globalThis,"navigator");
   Date.now=realNow;restored=Date.now===realNow&&(typeof navigator==="undefined"?!navigatorDescriptor:navigator.locks===native);
  }
 }
 outcomes.sort((a,b)=>a.caller-b.caller);
 const exercise=events.filter(event=>event.phase==="exercise"),count=(op:string)=>exercise.filter(event=>event.op===op).length;
 return{id:caseId(spec),spec,fixture,fatal,outcomes,work:{exercise:{remoteAttempts:count("remote-request"),publications:count("cache-set-done"),persistentSets:count("persistent-set")}},inputsUnchanged,ownership:{detached:outcomes.every(outcome=>outcome.status==="rejected")},metrics,events,cleanup:{empty,restored},binding:{lockProvider:native?"native":"model",misses,publicationRequests,lifecycleKey},transportSentinel:JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}')};
}
export type Observation=Awaited<ReturnType<typeof runCase>>;
export const mutations=["fulfilled-caller","wrong-error","missing-caller","duplicate-caller","zero-reads","excess-reads","fractional-reads","publication","persistent-set"] as const;
export type Mutation=typeof mutations[number];
export function mutate(row:Observation,kind:Mutation):Observation{
 const copy=clone(row);
 if(kind==="fulfilled-caller"){copy.outcomes[0]!.status="fulfilled";delete copy.outcomes[0]!.error}
 if(kind==="wrong-error")copy.outcomes[0]!.error={name:"Error",message:"unrelated failure",status:null};
 if(kind==="missing-caller")copy.outcomes.pop();
 if(kind==="duplicate-caller")copy.outcomes[copy.outcomes.length-1]!.caller=0;
 if(kind==="zero-reads")copy.work.exercise.remoteAttempts=0;
 if(kind==="excess-reads")copy.work.exercise.remoteAttempts=copy.spec.fanout+1;
 if(kind==="fractional-reads")copy.work.exercise.remoteAttempts=1.5;
 if(kind==="publication")copy.work.exercise.publications=1;
 if(kind==="persistent-set")copy.work.exercise.persistentSets=1;
 return copy;
}
export function classify(observation:Observation,oracle:"legacy"|"lifecycle"){
 try{
  if(oracle==="lifecycle")assertLogoutContract(observation,observation.spec.fanout,observation.spec.product);
  else{
   const expected=observation.spec.product==="historical-p20"?observation.spec.fanout:1,work=observation.work.exercise;
   if(observation.fatal!==null||!observation.cleanup.empty||!observation.cleanup.restored||!observation.inputsUnchanged||!observation.ownership.detached||work.remoteAttempts!==expected||work.publications!==0||work.persistentSets!==0)throw new Error("Legacy common or exact-work assertion failed");
  }
  return{accepted:true,error:null};
 }catch(error){return{accepted:false,error:error instanceof Error?error.message:String(error)}}
}
