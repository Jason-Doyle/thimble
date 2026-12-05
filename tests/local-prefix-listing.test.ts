import {describe,it,expect} from "vitest";
import * as api from "../src/providers/local.js";
import {allSpecs,runCase,keys} from "../benchmarks/local-lexical-prefix-listing/fixtures.js";
describe("local lexical prefix listing",()=>{
  it.each(allSpecs())("$facade/$prefix",async spec=>{
    const row=await runCase(api,spec);expect(row.fatal).toBeNull();expect(row.outcome).toEqual({value:keys.filter(key=>key.startsWith(spec.prefix)),error:null});expect(row.before).toEqual(row.after);expect(row.cleanup.rootAbsent).toBe(true);expect(row.cleanup.observerRestored).toBe(true);
  },30_000);
  for(const facade of ["raw","scoped"] as const){
    it.each(["/group/","group\\","group//","group/./"])(`preserves ${facade} local path alias %s`,async prefix=>{
      const row=await runCase(api,{facade,prefix});expect(row.fatal).toBeNull();expect(row.outcome).toEqual({value:keys.filter(key=>key.startsWith("group/")),error:null});expect(row.cleanup.rootAbsent).toBe(true);
    });
    it(`returns no ${facade} keys for a lexical miss`,async()=>{
      const row=await runCase(api,{facade,prefix:"zz-no-match"});expect(row.outcome).toEqual({value:[],error:null});expect(row.cleanup.rootAbsent).toBe(true);
    });
    it.each(["group-a.json/","group-a.json/child"])(`returns no ${facade} descendants beneath a file prefix %s`,async prefix=>{
      const row=await runCase(api,{facade,prefix});expect(row.outcome).toEqual({value:[],error:null});expect(row.cleanup.rootAbsent).toBe(true);
    });
    it(`matches ${facade} filename prefixes case-sensitively`,async()=>{
      const row=await runCase(api,{facade,prefix:"group/ITEM"});expect(row.outcome).toEqual({value:[],error:null});expect(row.cleanup.rootAbsent).toBe(true);
    });
    it.each(["../outside",".thimbledb-write-00000000-0000-4000-8000-000000000001.tmp","group/.thimbledb-write-00000000-0000-4000-8000-000000000002.tmp/"])(`preserves ${facade} invalid-prefix rejection %s`,async prefix=>{
      const row=await runCase(api,{facade,prefix});expect(row.fatal).toBeNull();expect(row.outcome.error?.message).toMatch(/Invalid object key|reserved local staging name/);expect(row.before).toEqual(row.after);expect(row.cleanup.rootAbsent).toBe(true);
    });
    it(`does not expose ${facade} staging keys through a partial prefix`,async()=>{
      const row=await runCase(api,{facade,prefix:".thimbledb-write-"});expect(row.outcome).toEqual({value:[],error:null});
    });
  }
});
