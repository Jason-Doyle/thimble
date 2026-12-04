import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { baseline } = JSON.parse(readFileSync(new URL("./protocol.json", import.meta.url), "utf8")) as { baseline: string };
const filename = resolve(root, "src/browser/cache.ts").replaceAll("\\", "/");
const source = execFileSync("git", ["--no-pager", "show", `${baseline}:src/browser/cache.ts`], { cwd: root, encoding: "utf8" });
export default defineConfig({
  root,
  plugins: [{
    name: "exact-baseline-persistent-reads", enforce: "pre",
    load(id) { return id.replaceAll("\\", "/").split("?")[0] === filename ? source : null; },
  }],
  test: { include: ["tests/browser-persistent-reads.test.ts"] },
});
