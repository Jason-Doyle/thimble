import{describe,it,expect}from"vitest";
import * as api from"../src/index.js";
import{allSpecs,runCase,type Spec}from"../benchmarks/key-expiry-timer-lifecycle/fixtures.js";
import{verifyObservation}from"../benchmarks/key-expiry-timer-lifecycle/verify.mjs";
describe("client-owned key expiry",()=>{
 it.each(allSpecs())("$scenario/$layout/$handle",async spec=>{expect(verifyObservation(await runCase(api,spec),"candidate")).toBe(true)},30_000);
 for(const scenario of["invalid-expiry","empty-expiry","exact-max","clock-backward","access-forward","failed-dispose","duplicate-close"] as const){
  it(`handles ${scenario}`,async()=>{
   const row=await runCase(api,{scenario,layout:"trie",handle:"zero-number"} as Spec);
   expect(row.fatal).toBeNull();expect(row.cleanup).toEqual({empty:true,restored:true});expect(row.sourcePendingBeforeDriver).toBe(0);
   if(scenario==="invalid-expiry")expect(row.counts).toMatchObject({authority:1,logout:1});
   if(scenario==="empty-expiry")expect(row.checkpoints.find(c=>c.label==="after-deadline")).toMatchObject({active:true,pending:0});
   if(scenario==="exact-max")expect(row.counts).toMatchObject({authority:1,logout:1});
   if(scenario==="clock-backward")expect(row.checkpoints.find(c=>c.label==="early-wall")).toMatchObject({active:true,pending:1});
   if(scenario==="access-forward")expect(row.checkpoints.find(c=>c.label==="after-access")).toMatchObject({active:false,pending:0});
   if(scenario==="failed-dispose"){expect(row.actions[0]?.error?.message).toBe("cleanup-failed");expect(row.actions[1]?.error).toBeNull();expect(row.counts).toMatchObject({cache:2,cacheHook:1,authority:0,logout:0});}
   if(scenario==="duplicate-close")expect(row.counts).toMatchObject({authority:0,logout:0});
  });
 }
 it("ignores an already selected stale expiry callback after close",async()=>{
  const set=globalThis.setTimeout,clear=globalThis.clearTimeout;let callback:(()=>void)|undefined,authority=0;
  globalThis.setTimeout=((fn:()=>void)=>{callback=fn;return 0}) as unknown as typeof setTimeout;
  globalThis.clearTimeout=(()=>undefined) as typeof clearTimeout;
  const cache=new api.TieredObjectCache(new api.MemoryObjectCache(),false);
  const client=new api.ThimbleClient({cache,headTtlMs:1,keyExpiresAt:new Date(Date.now()+3600000).toISOString(),channelName:"p24-stale",reader:{async get(key){return{status:"missing",key}}},onAuthorityLogout:async()=>{authority++}});
  try{client.close();callback!();await new Promise<void>(resolve=>set(resolve,0));expect(authority).toBe(0);}
  finally{client.close();await cache.destroy();globalThis.setTimeout=set;globalThis.clearTimeout=clear}
 });
});
