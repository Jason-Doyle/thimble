import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { npmInvocation } from "../scripts/npm-invocation.mjs";

it("keeps npm on the invoking Node and preserves arguments without a shell", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "thimble npm invocation "),
  );
  try {
    const cli = path.join(directory, "npm cli.mjs");
    await writeFile(
      cli,
      'console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2) }));\n',
    );
    vi.stubEnv("npm_execpath", cli);
    const args = ["run", "path with spaces", "value&name"];
    const invocation = npmInvocation(args);
    const result = spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      shell: invocation.shell,
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      node: process.execPath,
      args,
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
