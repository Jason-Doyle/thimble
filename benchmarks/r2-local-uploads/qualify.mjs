import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const { values } = parseArgs({ options: { output: { type: "string" } } });
if (!values.output) throw new Error("--output requires a new qualification JSON file");
const output = path.resolve(values.output);
if (path.dirname(output) !== path.join(here, "results")) throw new Error("Write qualification into this benchmark's results directory");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inputs = ["worker.ts", "caller.ts", "control.ts", "scenario.ts", "cloud.mjs",
  "live.mjs", "analyse.ts", "analyse-v2.ts", "post-run-audit.mjs", "post-run-audit.d.mts",
  "analysis-plan.json", "protocol.json", "protocol-v2.json", "qualify.mjs"];
const hashes = async () => Promise.all(inputs.map(async (file) => ({
  file, sha256: sha((await readFile(path.join(here, file), "utf8")).replace(/\r\n/g, "\n")),
})));
const before = await hashes();
const compile = (entry, extra = {}) => build({
  entryPoints: [path.join(here, entry)], bundle: true, format: "esm",
  platform: "browser", target: "es2022", write: false, minify: false, logLevel: "silent", ...extra,
});
const controlBuild = await compile("control.ts", { platform: "node", target: "node22" });
const { collectMirrored, paired, pairedRead } = await import(
  `data:text/javascript;base64,${Buffer.from(controlBuild.outputFiles[0].contents).toString("base64")}`);
const workers = [];
const token = "synthetic-local-qualification-token";
async function worker(script, name) {
  const instance = new Miniflare(convertV4MiniflareOptions({
    modules: true, script, compatibilityDate: "2026-09-01",
    compatibilityFlags: ["global_fetch_strictly_public"],
    r2Buckets: { DB: name, AUTH_DB: name },
    bindings: {
      P7_TOKEN: token, P7_RUN_ID: "p7-local-qualification", P7_SCOPE_ID: "tenant:p7-local-qualification",
      P7_JWK: "{}", P7_DEADLINE: String(Date.now() + 10 * 60_000),
      P7_CLEANUP_DEADLINE: String(Date.now() + 15 * 60_000),
    },
    host: "127.0.0.1", port: 0, r2Persist: false,
  }));
  workers.push(instance);
  await instance.ready;
  const response = await instance.dispatchFetch("https://p7.example.test/p7/health", {
    headers: { "x-p7-token": token },
  });
  assert.equal(response.status, 200);
  await response.text();
  return instance;
}
async function request(instance, route, value, headers = {}) {
  const response = await instance.dispatchFetch(`https://p7.example.test${route}`, {
    method: value === undefined ? "GET" : "POST",
    headers: { "x-p7-token": token, "content-type": "application/json", ...headers },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
  const body = await response.json();
  return { status: response.status, body, metrics: JSON.parse(response.headers.get("x-p7-metrics") ?? "null") };
}
let result;
try {
  const manifest = JSON.parse(await readFile(path.join(here, "results", "live-p7-cc7bf2fe2b-manifest.json"), "utf8"));
  assert.match(manifest.sourceCommit, /^[a-f0-9]{40}$/);
  const historical = await compile("worker.ts", {
    plugins: [{
      name: "frozen-historical-source",
      setup(builder) {
        builder.onLoad({ filter: /\.(ts|json)$/ }, (args) => {
          const relative = path.relative(root, args.path);
          if (relative.startsWith("..") || relative.split(path.sep)[0] === "node_modules") return;
          return {
            contents: execFileSync("git", ["show", `${manifest.sourceCommit}:${relative.split(path.sep).join("/")}`], {
              cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true,
            }),
            loader: args.path.endsWith(".json") ? "json" : "ts", resolveDir: path.dirname(args.path),
          };
        });
      },
    }],
  });
  assert.equal(sha(historical.outputFiles[0].contents), manifest.bundles.worker.sha256);
  const previous = await worker(historical.outputFiles[0].text, "historical-replay");
  const raw = JSON.parse(await readFile(path.join(here, "results", "live-p7-cc7bf2fe2b-raw.json"), "utf8"));
  const compressed = await readFile(path.join(here, "results", raw.outcomesArtifact.file));
  assert.equal(sha(compressed), raw.outcomesArtifact.gzipSha256);
  const text = gunzipSync(compressed);
  assert.equal(sha(text), raw.outcomesArtifact.uncompressedSha256);
  const records = text.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const bucket = await previous.getR2Bucket("DB");
  for (const record of records) await bucket.put(record.key, JSON.stringify(record.value));
  let historicalRequests = 0;
  for (let replay = 0; replay < 3; replay += 1) {
    const observed = new Map();
    let cursor;
    do {
      const page = await request(previous, `/p7/results${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      historicalRequests += 1;
      assert.equal(page.status, 200, JSON.stringify(page.body));
      for (let offset = 0; offset < page.body.objects.length; offset += 32) {
        const batch = await request(previous, "/p7/results", {
          keys: page.body.objects.slice(offset, offset + 32).map((object) => object.key),
        });
        historicalRequests += 1;
        assert.equal(batch.status, 200, JSON.stringify(batch.body));
        for (const record of batch.body.values) observed.set(record.key, record.value);
      }
      cursor = page.body.truncated ? page.body.cursor : undefined;
    } while (cursor);
    assert.equal(observed.size, records.length);
    for (const record of records) assert.deepEqual(observed.get(record.key), record.value);
  }
  await previous.dispose();
  workers.splice(workers.indexOf(previous), 1);
  const wrapper = await build({
    stdin: {
      resolveDir: here, sourcefile: "local-qualification-wrapper.ts", contents: `
import { createHarness } from "./worker.js";
const app = createHarness();
let injected = false;
export default {
  fetch(request, env, context) {
    const DB = {
      get(key) {
        if (request.headers.has("x-p7-qa-fail") && !injected) {
          injected = true;
          throw new Error("R2 GET failed: (10001) synthetic local failure");
        }
        return env.DB.get(key);
      },
      put: (...args) => env.DB.put(...args),
      list: (...args) => env.DB.list(...args),
      delete: (...args) => env.DB.delete(...args),
    };
    return app.fetch(request, { ...env, DB, AUTH_DB: DB }, context);
  },
};`,
    },
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, logLevel: "silent",
  });
  const arms = { A: await worker(wrapper.outputFiles[0].text, "repaired-a"), B: await worker(wrapper.outputFiles[0].text, "repaired-b") };
  const stress = Array.from({ length: 5201 }, (_, index) => ({
    key: `p7-shakedown/frames/record-${String(index).padStart(4, "0")}.json`,
    value: { kind: "shakedown", index, payload: "x".repeat(6144) },
  }));
  for (let offset = 0; offset < stress.length; offset += 32) await paired(async (arm) => {
    const response = await request(arms[arm], "/p7/shakedown", { records: stress.slice(offset, offset + 32) });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  });
  const copies = { A: new Map(), B: new Map() }, failures = [], retries = [];
  const calls = { A: 0, B: 0 };
  const collected = await collectMirrored(async (arm, route, value) => {
    calls[arm] += 1;
    const response = await request(arms[arm], route, value,
      arm === "A" && value ? { "x-p7-qa-fail": "once" } : {});
    if (response.status !== 200) {
      failures.push({ arm, ...response });
      throw Object.assign(new Error("Local storage failure"), { status: response.status, classification: response.body.classification });
    }
    return response.body;
  }, copies, async () => {}, "p7-shakedown/", (operation) =>
    pairedRead(operation, async (attempt, errors) => { retries.push({ attempt, errors }); }, async () => {}));
  assert.deepEqual(collected, { observed: 5201, unmatched: [] });
  assert.equal(calls.A, calls.B);
  assert.equal(failures.length, 1);
  assert.equal(retries.length, 1);
  assert.equal(failures[0].body.storageFailure.code, 10001);
  assert.equal(failures[0].metrics.calls, 32);
  assert.deepEqual([...copies.A], [...copies.B]);
  for (const record of stress) assert.deepEqual(copies.A.get(record.key), record.value);
  for (;;) {
    const removed = await paired((arm) => request(arms[arm], "/p7/shakedown", { cleanup: true }));
    assert.ok(removed.every((response) => response.status === 200));
    if (removed.every((response) => response.body.deleted === 0)) break;
  }
  for (const arm of ["A", "B"]) assert.deepEqual((await request(arms[arm], "/p7/results?scope=shakedown")).body.objects, []);
  assert.deepEqual(await hashes(), before, "Qualification source changed during execution");
  result = {
    schemaVersion: 2, kind: "r2-local-uploads-local-workerd-qualification",
    checkedAt: new Date().toISOString(), environment: { node: process.version, platform: process.platform, sharedHost: true },
    sourceHashes: before,
    historicalReplay: {
      sourceCommit: manifest.sourceCommit, exactFrozenWorkerBundleSha256: manifest.bundles.worker.sha256,
      outcomeSha256: sha(text), records: records.length, replays: 3, requests: historicalRequests,
      capturedValuesMatch: true, originalHttp500Reproduced: false,
      limitation: "Local workerd/R2 storage does not reproduce live provider faults; the historical HTTP 500 remains undiagnosed.",
    },
    repairedCollector: {
      recordsPerArm: 5201, valuePayloadBytes: 6144, realPagination: true,
      injectedReadFailures: failures, pairedRetries: retries.length, readRequestsPerArm: calls.A,
      matchingCopies: true, allRequestedGetsDrained: true, prefixVerifiedEmpty: true,
    },
    noCloudResourcesCreated: true, providerPerformanceEmulated: false, passed: true,
  };
} finally {
  const disposed = await Promise.allSettled(workers.map((instance) => instance.dispose()));
  const failure = disposed.find((outcome) => outcome.status === "rejected");
  if (failure) throw failure.reason;
}
await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ passed: result.passed, historicalHttp500Reproduced: false, recordsPerRepairedArm: 5201 }));
