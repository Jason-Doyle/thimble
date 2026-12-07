import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import path from "node:path";
import {fileURLToPath} from "node:url";
export const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..","..");
export const sha=body=>createHash("sha256").update(body).digest("hex");
export const norm=body=>body.toString().replace(/\r\n/g,"\n");
const require=createRequire(path.join(root,"package.json")),esbuild=require("esbuild");
async function build(entry,{platform="browser",external=[]}={}){
 const loaded=new Map();
 const result=await esbuild.build({absWorkingDir:root,entryPoints:[entry],bundle:true,format:"esm",platform,target:"es2022",write:false,metafile:true,preserveSymlinks:true,external,plugins:[{name:"current-worktree-source",setup(builder){
  builder.onLoad({filter:/\.ts$/},async({path:file})=>{
   const relative=path.relative(root,file).replaceAll("\\","/");
   assert.ok(!relative.startsWith("../")&&!relative.startsWith("node_modules/"),"Unexpected TypeScript input");
   const contents=norm(await readFile(file));loaded.set(relative,sha(contents));return{contents,loader:"ts"};
  });
 }}]});
 const code=result.outputFiles[0].text;
 return{code,sha256:sha(code),loaded:[...loaded].sort().map(([path,sha256])=>({path,sha256})),externalImports:[...new Set(Object.values(result.metafile.outputs).flatMap(output=>output.imports.filter(item=>item.external).map(item=>item.path)))].sort()};
}
export async function currentAssets(){
 const api=await build("src/index.ts"),driver=await build("benchmarks/immutable-fill-coalescing/fixtures.ts");
 assert.equal(api.loaded.length,19);assert.equal(driver.loaded.length,1);assert.equal(api.externalImports.length,0);assert.equal(driver.externalImports.length,0);
 const ordinaryTest={path:"tests/e2e/immutable-fills.spec.ts",sha256:sha(norm(await readFile(path.join(root,"tests","e2e","immutable-fills.spec.ts"))))};
 const contract={path:"tests/helpers/immutable-fill-contract.ts",sha256:sha(norm(await readFile(path.join(root,"tests","helpers","immutable-fill-contract.ts"))))};
 return{api,driver,ordinaryTest,contract};
}
export async function ordinaryImportGraph(){
 const graph=await build("tests/browser-immutable-fills.test.ts",{platform:"node",external:["vitest"]}),paths=graph.loaded.map(module=>module.path);
 for(const file of["src/index.ts","tests/browser-immutable-fills.test.ts","tests/helpers/immutable-fill-contract.ts","benchmarks/current-sdk-regression/cases.ts","benchmarks/immutable-fill-coalescing/fixtures.ts"])assert.ok(paths.includes(file));
 assert.ok(paths.every(file=>!/(?:verify|assets|run)\.mjs$/.test(file)&&!file.includes("/results/")));
 assert.deepEqual(graph.externalImports,["vitest"]);
 const {code,...metadata}=graph;return{...metadata,historyFree:true,savedSdkAssetFree:true,currentSdkIncluded:true};
}
