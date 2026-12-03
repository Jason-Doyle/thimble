import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));
const target = fileURLToPath(new URL("../../src/browser/cache.ts", import.meta.url)).replaceAll("\\", "/");
const { baseline } = JSON.parse(readFileSync(new URL("./protocol.json", import.meta.url), "utf8"));
const source = execFileSync("git", ["--no-pager", "show", `${baseline}:src/browser/cache.ts`], { cwd: root, encoding: "utf8" });
export default defineConfig({
  root,
  plugins: [{
    name: "exact-baseline-shared-persistent-namespace", enforce: "pre",
    load(id) { return id.replaceAll("\\", "/").split("?")[0] === target ? source : null; },
  }],
  test: { include: ["tests/browser-persistent-namespace.test.ts"] },
});
