import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { convertV4MiniflareOptions, Miniflare, Log, LogLevel } from "miniflare";
import { sha } from "./cloud.mjs";

const { values } = parseArgs({
  options: { bundle: { type: "string" }, output: { type: "string" } },
});
if (!values.bundle || !values.output) throw new Error("--bundle and a new --output capture are required");
const source = await readFile(path.resolve(values.bundle));
const token = "local-workerd-synthetic-token";
let runtime;
const capture = {
  schemaVersion: 1, kind: "r2-local-uploads-local-workerd",
  capturedAt: new Date().toISOString(), bundleSha256: sha(source),
  compatibilityDate: "2026-09-01", compatibilityFlags: ["global_fetch_strictly_public"],
  providerPerformanceEmulated: false, checks: {}, passed: false,
};
try {
  runtime = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true, scriptPath: path.resolve(values.bundle),
      compatibilityDate: "2026-09-01", port: 0, cf: false,
      compatibilityFlags: ["global_fetch_strictly_public"],
      log: new Log(LogLevel.NONE),
      r2Buckets: { DB: "p7-local-data", AUTH_DB: "p7-local-data" },
      r2Persist: false,
      bindings: {
        P7_TOKEN: token, P7_RUN_ID: "p7-local-workerd",
        P7_SCOPE_ID: "tenant:p7-local-workerd", P7_JWK: "{}",
        P7_DEADLINE: String(Date.now() + 60_000),
        THIMBLE_MASTER_KEY: Buffer.alloc(32, 71).toString("base64"),
      },
    }),
    telemetry: { enabled: false },
  });
  await runtime.ready;
  const unauthorised = await runtime.dispatchFetch("https://p7.example.test/p7/health");
  assert.equal(unauthorised.status, 401);
  capture.checks.unauthorisedStorageAccessRejected = true;
  const health = await runtime.dispatchFetch("https://p7.example.test/p7/health", {
    headers: { "x-p7-token": token },
  });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).runId, "p7-local-workerd");
  capture.checks.randomnessRunsInsideRequestScope = true;
  for (const layout of ["snapshot", "trie"]) {
    const response = await runtime.dispatchFetch("https://p7.example.test/p7/probe", {
      method: "POST", headers: { "x-p7-token": token, "content-type": "application/json" },
      body: JSON.stringify({ collection: `r1-eastus-${layout}-128-i0` }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    capture.checks[`${layout}ConditionalAndConcurrentContracts`] = result;
  }
  capture.passed = true;
} catch (error) {
  capture.error = { name: error.name, globalScopeViolation: /global scope/i.test(error.message) };
  process.exitCode = 1;
} finally {
  try { await runtime?.dispose(); }
  catch (error) {
    capture.disposalError = { name: error.name };
    process.exitCode = 1;
  }
  await writeFile(path.resolve(values.output), `${JSON.stringify(capture, null, 2)}\n`, { flag: "wx" });
}
console.log(JSON.stringify({ passed: capture.passed, checks: capture.checks, error: capture.error ?? null }));
