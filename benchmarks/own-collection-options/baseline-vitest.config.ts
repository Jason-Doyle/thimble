import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {defineConfig} from "vitest/config";
const root=fileURLToPath(new URL("../../",import.meta.url));
const protocol=JSON.parse(readFileSync(new URL("./protocol.json",import.meta.url),"utf8")) as {baseline:string;production:string[]};
const sources=new Map(protocol.production.map(p=>[path.join(root,...p.split("/")).replaceAll("\\","/"),execFileSync("git",["show",`${protocol.baseline}:${p}`],{cwd:root,encoding:"utf8"})]));
export default defineConfig({root,plugins:[{name:"exact-own-options-baseline",enforce:"pre",load(id){return sources.get(id.replaceAll("\\","/").split("?")[0]!)??null}}],test:{include:["tests/own-collection-options.test.ts"]}});
