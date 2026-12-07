import {test,expect} from "@playwright/test";
import {currentAssets} from "./assets.mjs";
const preparation=process.env.P30_PREPARATION==="1",source=process.env.P30_SOURCE_COMMIT??null;
if(source!==null&&!/^[a-f0-9]{40}$/.test(source)||!preparation&&source===null)throw new Error("P30 source identity is required");
const assets=await currentAssets();
const requests=new WeakMap<object,string[]>();
test.beforeEach(async({page})=>{
 const observed:string[]=[];requests.set(page,observed);
 page.on("request",request=>observed.push(new URL(request.url()).pathname));
 await page.route("**/*",route=>{
  const url=new URL(route.request().url());
  if(url.origin!=="http://localhost")return route.abort();
  if(url.pathname==="/src/index.ts")return route.fulfill({contentType:"text/javascript",body:assets.api.code});
  if(url.pathname==="/benchmarks/immutable-fill-coalescing/fixtures.ts")return route.fulfill({contentType:"text/javascript",body:assets.driver.code});
  return route.abort();
 });
});
test.afterEach(async({page},testInfo)=>{
 const observed=requests.get(page)??[];
 await testInfo.attach("p30-current-source",{body:JSON.stringify({preparation,sourceCommit:source,target:"/src/index.ts",api:{sha256:assets.api.sha256,loaded:assets.api.loaded},driver:{sha256:assets.driver.sha256,loaded:assets.driver.loaded},ordinaryTest:assets.ordinaryTest,contract:assets.contract,requests:observed}),contentType:"application/json"});
 expect(observed.filter(path=>path==="/src/index.ts")).toHaveLength(1);
 expect(observed.filter(path=>path==="/benchmarks/immutable-fill-coalescing/fixtures.ts")).toHaveLength(1);
 expect(observed.some(path=>path.includes("/__p20__/")||path.endsWith("baseline.mjs")||path.endsWith("candidate.mjs"))).toBe(false);
});
await import("../../tests/e2e/immutable-fills.spec.js");
