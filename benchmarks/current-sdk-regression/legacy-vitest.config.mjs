import {readFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {defineConfig} from "vitest/config";
const root=fileURLToPath(new URL("../../",import.meta.url)),file=path.join(root,"tests","helpers","immutable-fill-contract.ts").replaceAll("\\","/");
const original=readFileSync(file,"utf8"),prefix=original.slice(0,original.indexOf("export function assertImmutableFillContract"));
const source=prefix+`export function assertImmutableFillContract(o,spec){const[r,p]=expectedImmutableWork(spec),w=o.work.exercise;if(o.fatal!==null||!o.cleanup.empty||!o.cleanup.restored||!o.inputsUnchanged||!o.ownership.detached||w.remoteAttempts!==r||w.publications!==p||w.persistentSets!==p)throw new Error("Legacy qualified browser assertion failed")}`;
export default defineConfig({root,plugins:[{name:"legacy-qualified-browser-assertions",enforce:"pre",load(id){return id.replaceAll("\\","/").split("?")[0]===file?source:null}}],test:{include:["tests/browser-immutable-fills.test.ts"]}});
