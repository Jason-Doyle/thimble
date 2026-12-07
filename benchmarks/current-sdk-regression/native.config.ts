import path from "node:path";
import {fileURLToPath} from "node:url";
import {defineConfig,devices} from "@playwright/test";
const here=path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
 testDir:here,testMatch:"native.ts",timeout:30_000,globalTimeout:15*60_000,fullyParallel:false,workers:3,retries:0,reporter:"json",
 metadata:{experiment:"P30",preparation:process.env.P30_PREPARATION==="1"},
 use:{baseURL:"http://localhost",trace:"retain-on-failure"},
 projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}},{name:"firefox",use:{...devices["Desktop Firefox"]}},{name:"webkit",use:{...devices["Desktop Safari"]}}],
});
