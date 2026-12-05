import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {test,expect} from "@playwright/test";
import {allSpecs,caseId,role} from "../../benchmarks/early-etag-validation/fixtures.js";
import {verifyObservation,verifySemanticPair,normalised} from "../../benchmarks/early-etag-validation/verify.mjs";
type Executable={code:string;sha256:string};
const raw=JSON.parse(readFileSync(new URL("../../benchmarks/early-etag-validation/results/local-2026-12-05.json",import.meta.url),"utf8")) as {baseline:string;sourceCommit:string;fixture:Executable;executables:Record<"baseline"|"candidate",Executable>};
for(const[index,spec]of allSpecs().entries())test(caseId(spec),async({page,browser},testInfo)=>{
  await page.route("**/*",route=>route.abort());
  await page.route("**/__p26__/fixture.html",route=>route.fulfill({contentType:"text/html",body:"<!doctype html><title>P26 early ETag validation</title>"}));
  for(const[name,executable]of Object.entries({...raw.executables,fixture:raw.fixture})){
    expect(createHash("sha256").update(executable.code).digest("hex")).toBe(executable.sha256);
    await page.route(`**/__p26__/${name}.mjs`,route=>route.fulfill({contentType:"text/javascript",body:executable.code}));
  }
  await page.goto("http://p26.invalid/__p26__/fixture.html");
  const records=[];
  for(const arm of index%2?["candidate","baseline"]as const:["baseline","candidate"]as const){
    const text=await page.evaluate(async({spec,arm})=>{
      const fixture=await import(`${location.origin}/__p26__/fixture.mjs`),api=await import(`${location.origin}/__p26__/${arm}.mjs`);
      return JSON.stringify(await fixture.runCase(api,spec));
    },{spec,arm});
    const observation=JSON.parse(text);
    await testInfo.attach(`early-etag-${arm}`,{body:JSON.stringify({arm,browserVersion:browser.version(),sourceCommit:arm==="baseline"?raw.baseline:raw.sourceCommit,executableSha256:raw.executables[arm].sha256,fixtureSha256:raw.fixture.sha256,transport:"json-text",observation}),contentType:"application/json"});
    records.push({arm,observation});
  }
  for(const record of records)expect(verifyObservation(record.observation,record.arm)).toBe(true);
  const b=records.find(record=>record.arm==="baseline")!.observation,c=records.find(record=>record.arm==="candidate")!.observation;
  if(role(spec)==="full-work")expect(normalised(b)).toEqual(normalised(c));
  if(role(spec).startsWith("semantic-"))expect(verifySemanticPair(b,c)).toBe(true);
});
