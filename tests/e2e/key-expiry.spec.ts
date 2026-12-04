import{readFileSync}from"node:fs";import{createHash}from"node:crypto";import{test,expect}from"@playwright/test";
import{allSpecs,caseId}from"../../benchmarks/key-expiry-timer-lifecycle/fixtures.js";
import{verifyObservation}from"../../benchmarks/key-expiry-timer-lifecycle/verify.mjs";
const raw=JSON.parse(readFileSync(new URL("../../benchmarks/key-expiry-timer-lifecycle/results/local-2026-12-04.json",import.meta.url),"utf8")) as {baseline:string;sourceCommit:string;executables:Record<"baseline"|"candidate",{code:string;sha256:string}>};
for(const[index,spec]of allSpecs().entries())test(caseId(spec),async({page,browser},testInfo)=>{
 await page.route("**/__p24__/fixture.html",r=>r.fulfill({contentType:"text/html",body:"<!doctype html><title>P24 expiry timers</title>"}));
 for(const arm of["baseline","candidate"] as const){const executable=raw.executables[arm];expect(createHash("sha256").update(executable.code).digest("hex")).toBe(executable.sha256);await page.route(`**/__p24__/${arm}.mjs`,r=>r.fulfill({contentType:"text/javascript",body:executable.code}))}
 await page.goto("/__p24__/fixture.html");const records=[];
 for(const arm of index%2?["candidate","baseline"]as const:["baseline","candidate"]as const){
  const text=await page.evaluate(async({spec,arm})=>{const fixture=await import(`${location.origin}/benchmarks/key-expiry-timer-lifecycle/fixtures.ts`),api=await import(`${location.origin}/__p24__/${arm}.mjs`);return JSON.stringify(await fixture.runCase(api,spec))},{spec,arm});
  const observation=JSON.parse(text);await testInfo.attach(`key-expiry-${arm}`,{body:JSON.stringify({arm,browserVersion:browser.version(),sourceCommit:arm==="baseline"?raw.baseline:raw.sourceCommit,executableSha256:raw.executables[arm].sha256,transport:"json-text",observation}),contentType:"application/json"});records.push({arm,observation});
 }
 for(const record of records)expect(verifyObservation(record.observation,record.arm)).toBe(true);
});
