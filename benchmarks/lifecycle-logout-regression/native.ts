import {test,expect} from "@playwright/test";
import {allSpecs,caseId,type Observation} from "./fixtures.js";
import {products,fixtureBundle,verifyObservation,git,verifyProtocol} from "./verify.mjs";
const preparation=process.env.P29_PREPARATION==="1",source=process.env.P29_SOURCE_COMMIT;
if(!preparation){
 if(!source||!/^[a-f0-9]{40}$/.test(source))throw new Error("Scored native source is required");
 if(git("rev-parse","HEAD").toString().trim()!==source)throw new Error("Native source differs from HEAD");
 if(git("branch","--show-current").toString().trim()!=="")throw new Error("Scored native invocation requires detached source");
}
await verifyProtocol();
const retained=await products(),fixture=await fixtureBundle(preparation?null:source!);
type Envelope={observation:Observation;decisions:{legacy:{accepted:boolean;error:string|null};lifecycle:{accepted:boolean;error:string|null}};secureContext:boolean;globalsRestored:{clock:boolean;locks:boolean;clone:boolean}};
for(const spec of allSpecs())test(caseId(spec),async({page,browser},testInfo)=>{
 const product=retained.variants[spec.product]!;
 await page.route("**/*",route=>{
  const url=new URL(route.request().url());
  if(url.origin!=="http://localhost")return route.abort();
  if(url.pathname==="/__p29__/fixture.html")return route.fulfill({contentType:"text/html",body:"<!doctype html><title>P29 lifecycle contract qualification</title>"});
  if(url.pathname==="/__p29__/fixture.mjs")return route.fulfill({contentType:"text/javascript",body:fixture.code});
  if(url.pathname==="/__p29__/product.mjs")return route.fulfill({contentType:"text/javascript",body:product.code});
  return route.abort();
 });
 await page.goto("http://localhost/__p29__/fixture.html");
 const encoded=await page.evaluate(async spec=>{
  const fixture=await import(`${location.origin}/__p29__/fixture.mjs`),api=await import(`${location.origin}/__p29__/product.mjs`);
  const now=Date.now,locks=navigator.locks,clone=structuredClone,observation=await fixture.runCase(api,spec);
  return JSON.stringify({observation,decisions:{legacy:fixture.classify(observation,"legacy"),lifecycle:fixture.classify(observation,"lifecycle")},secureContext:isSecureContext,globalsRestored:{clock:Date.now===now,locks:navigator.locks===locks,clone:structuredClone===clone}});
 },spec);
 const envelope=JSON.parse(encoded) as Envelope;
 await testInfo.attach("p29-observation",{body:JSON.stringify({preparation,sourceCommit:source??null,productSourceCommit:product.sourceCommit,productSha256:product.sha256,fixtureSha256:fixture.sha256,browserVersion:browser.version(),envelope}),contentType:"application/json"});
 verifyObservation(envelope.observation);expect(envelope.observation.binding.lockProvider).toBe("native");
 expect(envelope.secureContext).toBe(true);expect(envelope.globalsRestored).toEqual({clock:true,locks:true,clone:true});
 expect(envelope.decisions.lifecycle).toEqual({accepted:true,error:null});
 expect(envelope.decisions.legacy.accepted).toBe(spec.product==="qualified-p20"||spec.admitted===spec.fanout);
});
