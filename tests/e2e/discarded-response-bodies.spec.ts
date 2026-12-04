import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {test,expect} from "@playwright/test";
import {allSpecs,caseId} from "../../benchmarks/discarded-response-bodies/fixtures.js";
import {verifyObservation} from "../../benchmarks/discarded-response-bodies/verify.mjs";
type Executable={code:string;sha256:string};
const raw=JSON.parse(readFileSync(new URL("../../benchmarks/discarded-response-bodies/results/local-2026-12-04.json",import.meta.url),"utf8")) as {baseline:string;sourceCommit:string;fixture:Executable;executables:Record<"baseline"|"candidate",Executable>};
for(const[index,spec]of allSpecs().entries())test(caseId(spec),async({page,browser},testInfo)=>{
  await page.route("**/*",route=>route.abort());
  await page.route("**/__p25__/fixture.html",route=>route.fulfill({contentType:"text/html",body:"<!doctype html><title>P25 discarded bodies</title>"}));
  for(const[name,executable]of Object.entries({...raw.executables,fixture:raw.fixture})){
    expect(createHash("sha256").update(executable.code).digest("hex")).toBe(executable.sha256);
    await page.route(`**/__p25__/${name}.mjs`,route=>route.fulfill({contentType:"text/javascript",body:executable.code}));
  }
  await page.goto("http://p25.invalid/__p25__/fixture.html");
  const records=[];
  for(const arm of index%2?["candidate","baseline"]as const:["baseline","candidate"]as const){
    const text=await page.evaluate(async({spec,arm})=>{
      const fixture=await import(`${location.origin}/__p25__/fixture.mjs`),api=await import(`${location.origin}/__p25__/${arm}.mjs`);
      return JSON.stringify(await fixture.runCase(api,spec));
    },{spec,arm});
    const observation=JSON.parse(text);
    await testInfo.attach(`discarded-body-${arm}`,{body:JSON.stringify({arm,browserVersion:browser.version(),sourceCommit:arm==="baseline"?raw.baseline:raw.sourceCommit,executableSha256:raw.executables[arm].sha256,fixtureSha256:raw.fixture.sha256,transport:"json-text",observation}),contentType:"application/json"});
    records.push({arm,observation});
  }
  for(const record of records)expect(verifyObservation(record.observation,record.arm)).toBe(true);
});
