import {describe,it,expect} from "vitest";
import * as api from "../src/index.js";
import {allSpecs,runCase,definition} from "../benchmarks/own-collection-options/fixtures.js";
import {verifyObservation} from "../benchmarks/own-collection-options/verify.mjs";
describe("own collection options",()=>{
 it.each(allSpecs())("$collection/$form/$path",async spec=>{expect(verifyObservation(await runCase(api,spec),"candidate")).toBe(true)},30_000);
 it("ignores inherited index entries without reading their getter",()=>{
  let inheritedReads=0;const prototype={};Object.defineProperty(prototype,"notes",{get(){inheritedReads++;return[definition]}});
  const cache=new api.TieredObjectCache(new api.MemoryObjectCache(),false);
  const client=new api.ThimbleClient({cache,collectionIndexes:Object.create(prototype),reader:{async get(key){return{status:"missing",key}}},headTtlMs:1,channelName:"p23-inherited"});
  try{expect(client.explainQuery<api.JsonDocument>("notes",{version:1,where:{field:"kind",operator:"eq",value:"kept"}}).plan).toBe("scan");expect(inheritedReads).toBe(0)}finally{client.close()}
 });
 it("preserves own index and option getters",()=>{
  let maps=0,entries=0;const indexes={};Object.defineProperty(indexes,"notes",{get(){entries++;return[definition]}});
  const cache=new api.TieredObjectCache(new api.MemoryObjectCache(),false);
  const client=new api.ThimbleClient({cache,get collectionIndexes(){maps++;return indexes},reader:{async get(key){return{status:"missing",key}}},headTtlMs:1,channelName:"p23-own"});
  try{expect(client.explainQuery<api.JsonDocument>("notes",{version:1,where:{field:"kind",operator:"eq",value:"kept"}}).plan).toBe("index");expect(maps).toBe(1);expect(entries).toBe(1)}finally{client.close()}
 });
 it("preserves own undefined fallback",()=>{
  const cache=new api.TieredObjectCache(new api.MemoryObjectCache(),false),indexes=Object.create(null);indexes.constructor=undefined;
  const client=new api.ThimbleClient({cache,collectionIndexes:indexes,reader:{async get(key){return{status:"missing",key}}},headTtlMs:1,channelName:"p23-undefined"});
  try{expect(client.explainQuery("constructor",{version:1}).plan).toBe("scan")}finally{client.close()}
 });
 for(const layout of["snapshot","trie"]as const)for(const collection of["constructor","toString","__proto__"]){
  it(`retains ${layout}/${collection} existing-index protection for inherited configuration`,async()=>{
   const objects=new Map<string,api.StoredObject>();let version=0;
   const store:api.ObjectStore={async get(k){return objects.get(k)??null},async put(k,bytes){const etag=String(++version);objects.set(k,{etag,bytes:bytes.slice()});return{etag}},async delete(k){objects.delete(k)},async list(p){return[...objects.keys()].filter(k=>k.startsWith(p))}};
   const own=Object.create(null) as api.CollectionIndexConfiguration;Object.defineProperty(own,collection,{value:[definition],enumerable:true});
   const make=(config:api.CollectionIndexConfiguration)=>layout==="snapshot"?new api.ImmutableSnapshotEngine(store,40,undefined,false,config):new api.ContentAddressedTrieEngine(store,40,undefined,false,config);
   await make(own).replaceStored(collection,[{id:"record",kind:"kept",label:"v1"}]);
   const before=[...objects].map(([key,v])=>({key,etag:v.etag,text:new TextDecoder().decode(v.bytes)}));
   await expect(make(Object.create(own)).putMany(collection,[{id:"record",kind:"kept",label:"v2"}])).rejects.toThrow(/index/i);
   expect([...objects].map(([key,v])=>({key,etag:v.etag,text:new TextDecoder().decode(v.bytes)}))).toEqual(before);
  });
 }
});
