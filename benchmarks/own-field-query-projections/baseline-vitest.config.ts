import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { baseline } = JSON.parse(readFileSync(new URL("./protocol.json", import.meta.url), "utf8"));
const paths = ["src/query.ts", "src/secondary-index.ts", "src/browser/client.ts", "src/browser/collection.ts"];
const sources = new Map(paths.map((path) => [
  resolve(root, path).replaceAll("\\", "/"),
  execFileSync("git", ["--no-pager", "show", `${baseline}:${path}`], { cwd: root, encoding: "utf8" }),
]));
export default defineConfig({
  root,
  plugins: [{
    name: "exact-baseline-own-field-queries", enforce: "pre",
    load(id) { return sources.get(id.replaceAll("\\", "/").split("?")[0]!) ?? null; },
  }],
  test: { include: ["tests/query-own-fields.test.ts", "tests/secondary-index.test.ts"] },
});
