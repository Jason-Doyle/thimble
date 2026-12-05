import {describe,it,expect} from "vitest";
import * as api from "../src/index.js";
import {allSpecs,runCase} from "../benchmarks/early-etag-validation/fixtures.js";
import {verifyObservation} from "../benchmarks/early-etag-validation/verify.mjs";
describe("early required ETag validation",()=>{
  it.each(allSpecs())("$reader/$status/$header/$body",async spec=>{
    expect(verifyObservation(await runCase(api,spec),"candidate")).toBe(true);
  },15_000);
  for(const reader of ["bytes","json"] as const){
    for(const cancel of ["reject","pending","throw","locked"] as const)it(`contains ${reader} ${cancel} cancellation`,async()=>{
      const row=await runCase(api,{reader,status:200,header:"absent",body:"gated",cancel});
      expect(row.fatal).toBeNull();expect(row.beforeRelease).toMatchObject({settled:true,arrayBuffers:0,cancels:1});
      expect(row.beforeRelease?.outcome?.error?.message).toContain("missing an ETag");expect(row.unhandled).toEqual([]);expect(row.cleanup).toEqual({bodyDisturbedOrNull:true,listenerRemoved:true,cancellationReleased:true});
    });
    it(`accepts ${reader} quoted-empty opaque tags`,async()=>{
      const row=await runCase(api,{reader,status:200,header:"quoted-empty",body:"closed"});
      expect(row.fatal).toBeNull();expect(row.outcome?.error).toBeNull();expect(row.outcome?.value).toMatchObject({status:"found",etag:'""'});expect(row.beforeRelease?.cancels).toBe(0);
    });
    it(`rejects ${reader} whitespace-only metadata before delivery`,async()=>{
      const row=await runCase(api,{reader,status:200,header:"whitespace",body:"gated"});
      expect(row.fatal).toBeNull();expect(row.beforeRelease).toMatchObject({settled:true,arrayBuffers:0});expect(row.outcome?.error?.message).toContain("missing an ETag");
    });
    it(`rejects ${reader} bodyless 204 missing metadata without reading`,async()=>{
      const row=await runCase(api,{reader,status:204,header:"absent",body:"null"});
      expect(row.fatal).toBeNull();expect(row.beforeRelease).toMatchObject({settled:true,arrayBuffers:0,cancels:0});expect(row.outcome?.error?.message).toContain("missing an ETag");
    });
    it(`captures ${reader} response-time metadata instead of a late replacement`,async()=>{
      const row=await runCase(api,{reader,status:200,header:"strong",body:"gated",lateHeader:'"etag-late"'});
      expect(row.fatal).toBeNull();expect(row.outcome?.value).toMatchObject({etag:'"etag-new"'});expect(row.work.all.headerGets).toBe(1);
    });
    it(`does not accept ${reader} metadata supplied after rejection`,async()=>{
      const row=await runCase(api,{reader,status:200,header:"absent",body:"gated",lateHeader:'"etag-late"'});
      expect(row.fatal).toBeNull();expect(row.beforeRelease).toMatchObject({settled:true,arrayBuffers:0});expect(row.outcome?.error?.message).toContain("missing an ETag");
    });
  }
  it("does not require an ETag for a valid bundle response",async()=>{
    const bundle={collection:"notes",id:"record",revision:1,document:null,objects:[]};
    const reader=new api.HttpPointReadBundleReader("https://objects.example.test","scope",async()=>new Response(JSON.stringify(bundle),{status:200}));
    expect(await reader.get("notes","record")).toMatchObject({status:"found",bundle});
  });
});
