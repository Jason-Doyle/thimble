import path from "node:path";
import {fileURLToPath} from "node:url";
import {defineConfig} from "vitest/config";
const root=fileURLToPath(new URL("../../",import.meta.url)),file=path.join(root,"benchmarks","lifecycle-logout-regression","assert-logout.ts").replaceAll("\\","/");
const source=`export function assertLogoutContract(o,fanout,product){const w=o.work.exercise,expected=product==="historical-p20"?fanout:1;if(o.fatal!==null||!o.cleanup.empty||!o.cleanup.restored||!o.inputsUnchanged||!o.ownership.detached||w.remoteAttempts!==expected||w.publications!==0||w.persistentSets!==0)throw new Error("Legacy common or exact-work assertion failed")}`;
export default defineConfig({root,plugins:[{name:"legacy-ci-logout-oracle",enforce:"pre",load(id){return id.replaceAll("\\","/").split("?")[0]===file?source:null}}],test:{include:["tests/lifecycle-logout-regression.test.ts"]}});
