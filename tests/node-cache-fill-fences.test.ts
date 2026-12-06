import {describe,expect,it,vi} from "vitest";
import * as api from "../src/providers/local.js";
import type {ObjectStore,StoredObject} from "../src/core.js";
import {allSpecs,objectValue,packed,runCase} from "../benchmarks/node-cache-fill-fences/fixtures.js";
import {desired} from "../benchmarks/node-cache-fill-fences/verify.mjs";

type Token={pending:number;valid:boolean};
const reads=(cache:api.CachedObjectStore)=>(cache as unknown as {pendingReads:Map<string,Token>}).pendingReads;
function deferred<T>(){
 let resolve!:(value:T)=>void,reject!:(reason:Error)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});
 return{promise,resolve,reject};
}
function harness(){
 const requests:Array<ReturnType<typeof deferred<StoredObject|null>>>=[];
 const delegate:ObjectStore={
  get:vi.fn(()=>{const request=deferred<StoredObject|null>();requests.push(request);return request.promise}),
  put:vi.fn(async(_key,bytes)=>({etag:packed({bytes,etag:"written"})!.etag})),
  delete:vi.fn(async()=>{}),
  list:vi.fn(async()=>[]),
 };
 const cache=new api.CachedObjectStore(delegate,{mutableTtlMs:1000,maxBytes:65536,maxEntries:8});
 return{cache,delegate,requests};
}
const key="content-trie/notes/HEAD.json";

describe("mutation-fenced Node cache fills",()=>{
 it.each(allSpecs())("$keyForm/$policy/$scenario",async spec=>{
  expect(desired(await runCase(api,spec))).toBe(true);
 });

 it("releases tracking and preserves a rejected get error",async()=>{
  const {cache,requests}=harness(),error=new Error("read failed");
  const pending=cache.get(key),rejected=expect(pending).rejects.toBe(error);
  requests[0]!.reject(error);await rejected;
  expect(reads(cache).size).toBe(0);
  const retry=cache.get(key);requests[1]!.resolve(objectValue(1));
  await expect(retry).resolves.toEqual(objectValue(1));
  expect(reads(cache).size).toBe(0);
 });

 it.each(["put","delete"] as const)("preserves an admitted fill after ordinary %s failure",async operation=>{
  const {cache,delegate,requests}=harness(),error=new Error("mutation failed");
  vi.mocked(delegate[operation]).mockRejectedValueOnce(error);
  const pending=cache.get(key),token=reads(cache).get(key);
  const mutation=operation==="put"?cache.put(key,objectValue(1).bytes):cache.delete(key);
  await expect(mutation).rejects.toBe(error);
  expect(reads(cache).get(key)).toBe(token);expect(token?.valid).toBe(true);
  requests[0]!.resolve(objectValue(0));await pending;
  await expect(cache.get(key)).resolves.toEqual(objectValue(0));
  expect(delegate.get).toHaveBeenCalledTimes(1);expect(reads(cache).size).toBe(0);
 });

 it.each([false,true])("keeps overlapping callers independent (reverse=%s)",async reverse=>{
  const {cache,delegate,requests}=harness();
  const first=cache.get(key),second=cache.get(key);
  expect(delegate.get).toHaveBeenCalledTimes(2);expect(reads(cache).get(key)?.pending).toBe(2);
  const order=reverse?[1,0] as const:[0,1] as const,promises=[first,second] as const;
  requests[order[0]]!.resolve(objectValue(order[0]));await promises[order[0]];
  expect(reads(cache).get(key)?.pending).toBe(1);
  requests[order[1]]!.resolve(objectValue(order[1]));await promises[order[1]];
  expect(await first).toEqual(objectValue(0));expect(await second).toEqual(objectValue(1));
  expect(reads(cache).size).toBe(0);
  await expect(cache.get(key)).resolves.toEqual(objectValue(order[1]));
 });

 it.each(["resolve","reject"] as const)("keeps a replacement token when a retired read %ss",async settlement=>{
  const {cache,requests}=harness(),old=cache.get(key),oldResult=old.catch(error=>error);
  const token=reads(cache).get(key);cache.clear();
  expect(token?.valid).toBe(false);expect(reads(cache).size).toBe(0);
  const fresh=cache.get(key),replacement=reads(cache).get(key);
  expect(replacement).not.toBe(token);
  if(settlement==="resolve")requests[0]!.resolve(objectValue(0));else requests[0]!.reject(new Error("retired"));
  await oldResult;
  expect(reads(cache).get(key)).toBe(replacement);expect(replacement?.pending).toBe(1);
  requests[1]!.resolve(objectValue(1));await fresh;
  await expect(cache.get(key)).resolves.toEqual(objectValue(1));
  expect(reads(cache).size).toBe(0);
 });

 it.each(["put","delete"] as const)("fences a read started during an unfinished %s",async operation=>{
  const {cache,delegate,requests}=harness(),write=deferred<{etag:string}>(),removal=deferred<void>();
  vi.mocked(delegate.put).mockReturnValueOnce(write.promise);
  vi.mocked(delegate.delete).mockReturnValueOnce(removal.promise);
  const mutation=operation==="put"?cache.put(key,objectValue(1).bytes):cache.delete(key);
  const pending=cache.get(key);
  if(operation==="put")write.resolve({etag:objectValue(1).etag});else removal.resolve();
  await mutation;requests[0]!.resolve(objectValue(0));
  await expect(pending).resolves.toEqual(objectValue(0));
  expect(reads(cache).size).toBe(0);
  const probe=cache.get(key);
  if(operation==="delete")requests[1]!.resolve(null);
  await expect(probe).resolves.toEqual(operation==="put"?objectValue(1):null);
 });

 it("bypasses read tracking and cache fills under policy none",async()=>{
  const {cache,delegate,requests}=harness();cache.setPolicy("none");
  const first=cache.get(key);expect(reads(cache).size).toBe(0);
  requests[0]!.resolve(objectValue(0));await first;
  const second=cache.get(key);requests[1]!.resolve(objectValue(1));await second;
  expect(delegate.get).toHaveBeenCalledTimes(2);
  expect(cache.snapshot()).toMatchObject({policy:"none",entries:0,hits:0,misses:2});
 });

 it("retains TTL expiry and fresh-fill accounting",async()=>{
  const {cache,requests}=harness();let now=100;
  const clock=vi.spyOn(Date,"now").mockImplementation(()=>now);
  try{
   const first=cache.get(key);requests[0]!.resolve(objectValue(0));await first;
   now=1099;await expect(cache.get(key)).resolves.toEqual(objectValue(0));
   now=1100;const second=cache.get(key);requests[1]!.resolve(objectValue(1));await second;
   expect(cache.snapshot()).toMatchObject({hits:1,misses:2,expired:1,entries:1});
   expect(reads(cache).size).toBe(0);
  }finally{clock.mockRestore();cache.clear()}
 });

 it("does not invalidate a pending fill when metrics are reset",async()=>{
  const {cache,requests}=harness(),pending=cache.get(key),token=reads(cache).get(key);
  expect(cache.snapshot(true).misses).toBe(1);cache.resetMetrics();
  expect(reads(cache).get(key)).toBe(token);expect(token?.valid).toBe(true);
  requests[0]!.resolve(objectValue(0));await pending;
  await expect(cache.get(key)).resolves.toEqual(objectValue(0));
  expect(cache.snapshot()).toMatchObject({hits:1,misses:0,entries:1});
 });

 it("retains no historical key registry after distinct-key reads",async()=>{
  const {cache,requests}=harness();
  for(let n=0;n<40;n++){
   const pending=cache.get(`content-trie/notes/HEAD-${n}.json`);
   requests[n]!.resolve(objectValue(n));await pending;
   expect(reads(cache).size).toBe(0);
  }
  expect(cache.snapshot()).toMatchObject({misses:40,entries:8,evictions:32});
  cache.clear();expect(reads(cache).size).toBe(0);
 });
});
