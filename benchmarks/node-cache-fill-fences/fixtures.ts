import {createHash} from "node:crypto";
import type * as PublicApi from "../../src/providers/local.js";
import type {CachePolicy,ObjectStore,PutConditions,StoredObject} from "../../src/core.js";
type Api=typeof PublicApi;
export type Spec={keyForm:"trie-head"|"snapshot-head";policy:"content"|"locations";scenario:"put"|"delete"|"clear"|"policy-roundtrip"|"precondition"|"steady"|"other-put"|"no-op-policy"};
export const EPOCH=Date.UTC(2026,11,6),TTL=60_000;
export const scenarios=["put","delete","clear","policy-roundtrip","precondition","steady","other-put","no-op-policy"] as const;
export const allSpecs=():Spec[] =>(["trie-head","snapshot-head"] as const).flatMap(keyForm=>(["content","locations"] as const).flatMap(policy=>scenarios.map(scenario=>({keyForm,policy,scenario}))));
export const caseId=(s:Spec)=>[s.keyForm,s.policy,s.scenario].join("/");
export const isControl=(s:Spec)=>["steady","other-put","no-op-policy"].includes(s.scenario);
export const objectKey=(s:Spec,other=false)=>`${s.keyForm==="trie-head"?"content-trie":"content-snapshot"}/${other?"other":"notes"}/HEAD.json`;
const sha=(value:Uint8Array)=>createHash("sha256").update(value).digest("hex");
export const objectValue=(revision:number):StoredObject=>{const bytes=new TextEncoder().encode(JSON.stringify({revision,rootHash:`root-${revision}`}));return{bytes,etag:sha(bytes)}};
const clone=(value:StoredObject|null|undefined):StoredObject|null=>value?{bytes:new Uint8Array(value.bytes),etag:value.etag}:null;
export const packed=(value:StoredObject|null|undefined)=>value?{bytes:Array.from(value.bytes),etag:value.etag}:null;
export const canonical=(v:unknown):string=>v===null||typeof v!=="object"?JSON.stringify(v)??"undefined":Array.isArray(v)?`[${v.map(canonical).join(",")}]`:`{${Object.keys(v).sort().map(key=>`${JSON.stringify(key)}:${canonical((v as Record<string,unknown>)[key])}`).join(",")}}`;
type Failure={name:string;message:string};
const failure=(error:unknown):Failure=>({name:error instanceof Error?error.name:typeof error,message:error instanceof Error?error.message:String(error)});
type Token={pending:number;valid:boolean};
type Internals={cache:Map<string,{object:StoredObject;expiresAt:number|null}>;pendingReads?:Map<string,Token>};
export async function runCase(api:Api,spec:Spec){
 const realNow=Date.now,realSet=globalThis.setTimeout,realClear=globalThis.clearTimeout;
 Date.now=()=>EPOCH;
 let phase="setup",request=0,held=true,admittedSettled=false,fatal:Failure|null=null,mutationError:Failure|null=null;
 let admitted:StoredObject|null=null,probe:StoredObject|null=null,oldRead:Promise<StoredObject|null>|undefined,cache:InstanceType<Api["CachedObjectStore"]>|undefined;
 const events:Array<{sequence:number;phase:string;op:string;[key:string]:unknown}>=[],checkpoints:Array<{label:string;state:unknown}>=[],coordination:Array<{label:string;supported:boolean;activeKeys:number;activeReaders:number;generations:Array<{key:string;pending:number;valid:boolean}>}>=[];
 const record=(op:string,detail:Record<string,unknown>={})=>events.push({sequence:events.length,phase,op,...JSON.parse(JSON.stringify(detail))});
 const key=objectKey(spec),other=objectKey(spec,true),backing=new Map<string,StoredObject>([[key,objectValue(0)]]);
 let release:()=>void=()=>undefined,entered:()=>void=()=>undefined;
 const gate=new Promise<void>(resolve=>{release=resolve}),ready=new Promise<void>(resolve=>{entered=resolve});
 const bounded=async<T>(promise:Promise<T>):Promise<T>=>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=realSet(()=>reject(new Error("Driver liveness deadline")),5000)})])}finally{if(timer!==undefined)realClear(timer)}};
 const drain=async()=>{for(let n=0;n<2;n++)await new Promise<void>(resolve=>realSet(resolve,0))};
 const resident=()=>[...(cache as unknown as Internals).cache].map(([key,entry])=>({key,object:packed(entry.object),expiresAt:entry.expiresAt}));
 const checkpoint=(label:string)=>{
  checkpoints.push({label,state:{metrics:cache!.snapshot(),resident:resident()}});
  const reads=(cache as unknown as Internals).pendingReads,generations=reads?[...reads].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,token])=>({key,pending:token.pending,valid:token.valid})):[];
  coordination.push({label,supported:reads instanceof Map,activeKeys:generations.length,activeReaders:generations.reduce((sum,generation)=>sum+generation.pending,0),generations});
 };
 const delegate:ObjectStore={
  async get(k){
   const own=request++,snapshot=clone(backing.get(k));record("get",{request:own,key:k,snapshot:packed(snapshot)});
   if(held&&k===key){held=false;record("hold",{request:own});entered();await gate}
   record("get-result",{request:own,key:k,result:packed(snapshot)});return snapshot;
  },
  async put(k,bytes,conditions?:PutConditions){
   record("put",{key:k,bytes:Array.from(bytes),conditions:conditions??null});
   if(conditions?.ifMatch==="wrong"){const error=new Error("conflict");error.name="PreconditionFailedError";record("put-error",{key:k,error:failure(error)});throw error}
   const object={bytes:new Uint8Array(bytes),etag:sha(bytes)};backing.set(k,object);record("put-result",{key:k,etag:object.etag});return{etag:object.etag};
  },
  async delete(k){record("delete",{key:k});backing.delete(k);record("delete-result",{key:k})},
  async list(prefix){const keys=[...backing.keys()].filter(k=>k.startsWith(prefix)).sort();record("list",{prefix,keys});return keys},
 };
 try{
  cache=new api.CachedObjectStore(delegate,{mutableTtlMs:TTL,maxBytes:65536,maxEntries:8});cache.setPolicy(spec.policy as CachePolicy);
  record("seed",{key,object:packed(objectValue(0))});checkpoint("initial");
  phase="exercise";record("read-start",{key});oldRead=cache.get(key);await bounded(ready);checkpoint("read-held");
  record("action",{scenario:spec.scenario});
  if(spec.scenario==="put")await bounded(cache.put(key,objectValue(1).bytes));
  if(spec.scenario==="delete")await bounded(cache.delete(key));
  if(["clear","policy-roundtrip","precondition"].includes(spec.scenario)){
   const object=objectValue(1);backing.set(key,object);record("external-set",{key,object:packed(object)});
  }
  if(spec.scenario==="clear")cache.clear();
  if(spec.scenario==="policy-roundtrip"){cache.setPolicy("none");record("policy",{value:"none"});cache.setPolicy(spec.policy);record("policy",{value:spec.policy})}
  if(spec.scenario==="precondition")try{await bounded(cache.put(key,objectValue(2).bytes,{ifMatch:"wrong"}))}catch(error){mutationError=failure(error)}
  if(spec.scenario==="other-put")await bounded(cache.put(other,objectValue(1).bytes));
  if(spec.scenario==="no-op-policy")cache.setPolicy(spec.policy);
  record("action-result",{error:mutationError});checkpoint("after-action");
  phase="release";record("release",{request:0});release();admitted=await bounded(oldRead);record("admitted",{object:packed(admitted)});checkpoint("after-admitted");
  phase="verification";probe=await bounded(cache.get(key));record("probe",{object:packed(probe)});checkpoint("after-probe");
 }catch(error){fatal=failure(error)}
 finally{
  try{
   phase="cleanup";release();if(oldRead){await bounded(oldRead.catch(()=>null));admittedSettled=true}cache?.clear();record("driver-clear");
   if(cache)checkpoint("cleanup");await drain();
  }finally{Date.now=realNow}
 }
 const cost=(scope?:string)=>{
  const selected=events.filter(event=>!scope||event.phase===scope),count=(op:string)=>selected.filter(event=>event.op===op).length;
  return{gets:count("get"),getCompletions:count("get-result"),puts:count("put"),putCompletions:count("put-result"),putBytes:selected.filter(event=>event.op==="put").reduce((sum,event)=>sum+(event.bytes as number[]).length,0),deletes:count("delete"),deleteCompletions:count("delete-result"),lists:count("list"),failures:count("put-error"),events:selected.length};
 };
 return{id:caseId(spec),spec,fatal,mutationError,admitted:packed(admitted),probe:packed(probe),backing:[...backing].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,object])=>({key,object:packed(object)})),checkpoints,coordination,events,
  work:{setup:cost("setup"),exercise:cost("exercise"),release:cost("release"),verification:cost("verification"),cleanup:cost("cleanup"),all:cost()},
  cleanup:{admittedSettled,cacheEmpty:cache?(cache as unknown as Internals).cache.size===0:false,trackingEmpty:(cache as unknown as Internals|undefined)?.pendingReads?.size===undefined||(cache as unknown as Internals).pendingReads!.size===0,clockRestored:Date.now===realNow},
  transportSentinel:JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}')};
}
