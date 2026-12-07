import {test,expect} from "@playwright/test";
import {caseId,nativeSpecs,type Observation} from "../../benchmarks/immutable-fill-coalescing/fixtures.js";
import {assertImmutableFillContract} from "../helpers/immutable-fill-contract.js";

type Envelope={observation:Observation;globalsRestored:{clock:boolean;clone:boolean;locks:boolean};transportSentinel:Record<string,unknown>};
for(const spec of nativeSpecs())test(caseId(spec),async({page,browser},testInfo)=>{
  await page.route("**/__current_immutable__/fixture.html",route=>route.fulfill({contentType:"text/html",body:"<!doctype html><title>Current immutable-fill regression</title>"}));
  await page.goto("/__current_immutable__/fixture.html");
  const encoded=await page.evaluate(async spec=>{
    const api=await import(`${location.origin}/src/index.ts`);
    const fixture=await import(`${location.origin}/benchmarks/immutable-fill-coalescing/fixtures.ts`);
    const now=Date.now,clone=structuredClone,locks=navigator.locks,observation=await fixture.runCase(api,spec);
    return JSON.stringify({observation,globalsRestored:{clock:Date.now===now,clone:structuredClone===clone,locks:navigator.locks===locks},transportSentinel:JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}')});
  },spec);
  const envelope=JSON.parse(encoded) as Envelope;
  await testInfo.attach("immutable-fill-current",{body:JSON.stringify({browserVersion:browser.version(),target:"/src/index.ts",envelope}),contentType:"application/json"});
  expect(envelope.globalsRestored).toEqual({clock:true,clone:true,locks:true});
  expect(Object.hasOwn(envelope.transportSentinel,"__proto__")).toBe(true);
  assertImmutableFillContract(envelope.observation,spec);
});
