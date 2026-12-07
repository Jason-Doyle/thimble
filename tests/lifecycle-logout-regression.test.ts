import {beforeAll,describe,expect,it} from "vitest";
import {allSpecs,caseId,runCase,mutate,mutations,type Observation} from "../benchmarks/lifecycle-logout-regression/fixtures.js";
import {assertLogoutContract} from "../benchmarks/lifecycle-logout-regression/assert-logout.js";
import {freshApi,verifyObservation} from "../benchmarks/lifecycle-logout-regression/verify.mjs";
const observations=new Map<string,Observation>();
describe("lifecycle-aware logout regression assertions",()=>{
 beforeAll(async()=>{
  for(const spec of allSpecs()){const row=await runCase(await freshApi(spec),spec);verifyObservation(row);observations.set(caseId(spec),row)}
 },60_000);
 it.each(allSpecs())("accepts $path/$fanout/$admitted/$product",spec=>{
  expect(()=>assertLogoutContract(observations.get(caseId(spec))!,spec.fanout,spec.product)).not.toThrow();
 });
 for(const spec of allSpecs().filter(spec=>spec.fanout===8&&spec.admitted===8)){
  it.each(mutations)(`rejects ${caseId(spec)}: %s`,mutation=>{
   const row=mutate(observations.get(caseId(spec))!,mutation);
   expect(()=>assertLogoutContract(row,spec.fanout,spec.product)).toThrow();
  });
 }
});
