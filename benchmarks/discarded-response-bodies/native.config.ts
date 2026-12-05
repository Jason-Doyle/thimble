import path from "node:path";
import {fileURLToPath} from "node:url";
import {defineConfig,devices} from "@playwright/test";
const here=path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  testDir:path.resolve(here,"..","..","tests","e2e"),testMatch:"discarded-response-bodies.spec.ts",
  timeout:30_000,fullyParallel:false,workers:3,retries:0,reporter:"json",
  use:{trace:"retain-on-failure"},
  projects:[{name:"chromium",use:{...devices["Desktop Chrome"]}},{name:"firefox",use:{...devices["Desktop Firefox"]}},{name:"webkit",use:{...devices["Desktop Safari"]}}],
});
