import{execFileSync}from"node:child_process";import{readFileSync}from"node:fs";import{fileURLToPath}from"node:url";import path from"node:path";import{defineConfig}from"vitest/config";
const root=fileURLToPath(new URL("../../",import.meta.url)),{baseline}=JSON.parse(readFileSync(new URL("./protocol.json",import.meta.url),"utf8")) as {baseline:string};
const file=path.join(root,"src","browser","client.ts").replaceAll("\\","/"),source=execFileSync("git",["show",`${baseline}:src/browser/client.ts`],{cwd:root,encoding:"utf8"});
export default defineConfig({root,plugins:[{name:"exact-expiry-baseline",enforce:"pre",load(id){return id.replaceAll("\\","/").split("?")[0]===file?source:null}}],test:{include:["tests/browser-key-expiry.test.ts"]}});
