import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {defineConfig} from "vitest/config";
const root=fileURLToPath(new URL("../../",import.meta.url));
const {baseline}=JSON.parse(readFileSync(new URL("./protocol.json",import.meta.url),"utf8")) as {baseline:string};
const file=path.join(root,"src","stores.ts").replaceAll("\\","/"),source=execFileSync("git",["show",`${baseline}:src/stores.ts`],{cwd:root,encoding:"utf8"});
export default defineConfig({root,plugins:[{name:"exact-local-prefix-baseline",enforce:"pre",load(id){return id.replaceAll("\\","/").split("?")[0]===file?source:null}}],test:{include:["tests/local-prefix-listing.test.ts"]}});
