import {describe,it,expect} from "vitest";
import * as api from "../src/index.js";
import {allSpecs,runCase,type Reader} from "../benchmarks/discarded-response-bodies/fixtures.js";
import {verifyObservation} from "../benchmarks/discarded-response-bodies/verify.mjs";
describe("discarded HTTP response bodies",()=>{
  it.each(allSpecs())("$reader/$status/$body",async spec=>{
    expect(verifyObservation(await runCase(api,spec),"candidate")).toBe(true);
  },15_000);
  for(const reader of ["bytes","json","bundle"] as const){
    it(`preserves ${reader} outcomes when the discarded body is locked`,async()=>{
      const row=await runCase(api,{reader,status:404,body:"locked"});
      expect(row.fatal).toBeNull();expect(row.outcome.error).toBeNull();expect(row.sourceState).toMatchObject({cancels:1,underlying:0,locked:true,bodyUsed:false});expect(row.unhandled).toEqual([]);expect(row.cleanup.bodyDisturbedOrNull).toBe(true);
    });
    it(`contains ${reader} synchronous custom cancellation failures`,async()=>{
      const row=await runCase(api,{reader,status:404,body:"throw"});
      expect(row.fatal).toBeNull();expect(row.outcome.error).toBeNull();expect(row.sourceState).toMatchObject({cancels:1,underlying:0,bodyUsed:false});expect(row.unhandled).toEqual([]);expect(row.cleanup.bodyDisturbedOrNull).toBe(true);
    });
    it(`preserves ${reader} successful-body read failures`,async()=>{
      const row=await runCase(api,{reader,status:200,body:"read-error"});
      expect(row.fatal).toBeNull();expect(row.outcome.error?.message).toBe("body-read-failed");expect(row.sourceState?.cancels).toBe(0);expect(row.cleanup.bodyDisturbedOrNull).toBe(true);
    });
    it(`preserves ${reader} bodyless 204 behaviour`,async()=>{
      const row=await runCase(api,{reader,status:204,body:"null"});
      expect(row.fatal).toBeNull();expect(row.sourceState?.cancels).toBe(0);
      if(reader==="bytes")expect(row.outcome.value).toMatchObject({status:"found",bytes:[]});else expect(row.outcome.error?.name).toBe("SyntaxError");
    });
  }
  it.each(["json","bundle"] as const)("consumes malformed %s successes before rejecting",async(reader:Reader)=>{
    const row=await runCase(api,{reader,status:200,body:"closed",variant:reader==="json"?"malformed-json":"malformed-bundle"});
    expect(row.fatal).toBeNull();expect(row.outcome.error).not.toBeNull();expect(row.sourceState).toMatchObject({bodyUsed:true,cancels:0});expect(row.unhandled).toEqual([]);
  });
  it.each(["bytes","json"] as const)("rejects %s missing-ETag responses before consumption",async(reader:Reader)=>{
    const row=await runCase(api,{reader,status:200,body:"closed",variant:"missing-etag"});
    expect(row.outcome.error?.message).toContain("missing an ETag");expect(row.sourceState).toMatchObject({bodyUsed:true,cancels:1});
    expect(row.work.exercise.arrayBuffers).toBe(0);
  });
  it("uses a fresh response for each repeated request",async()=>{
    let requests=0,cancels=0;
    const reader=new api.HttpByteObjectReader("https://objects.example.test",async()=>{
      requests++;return new Response(requests<3?new ReadableStream({cancel(){cancels++}}):"ok",{status:requests<3?404:200,headers:{etag:'"v1"'}});
    });
    expect(await reader.get("record")).toMatchObject({status:"missing"});expect(await reader.get("record")).toMatchObject({status:"missing"});
    expect(await reader.get("record")).toMatchObject({status:"found",bytes:new TextEncoder().encode("ok")});expect(requests).toBe(3);expect(cancels).toBe(2);
  });
});
