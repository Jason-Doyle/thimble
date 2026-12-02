import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(import.meta.url);
const baselineCommit = "f1bd920d92269bd4383077258e5d44796748adbf";
const origin = "https://benchmark.example.test";
const scopeId = "tenant:cas-benchmark";
const modes = ["baseline", "disabled", "enabled"];
const configurations = ["trie-plain", "trie-indexed", "snapshot-plain", "snapshot-indexed"];
const policy = { maxElapsedMs: 2_000, baseDelayMs: 10, maxDelayMs: 250 };
const indexes = Object.fromEntries(configurations.filter((name) => name.endsWith("indexed"))
  .map((name) => [name, [{ name: "by-category", fields: ["category"], mode: "equality" }]]));
const layouts = Object.fromEntries(configurations.filter((name) => name.startsWith("snapshot"))
  .map((name) => [name, "snapshot"]));

if (process.argv[2] === "--authority-child") {
  await authorityChild(process.argv[3], process.argv[4]);
} else {
  await benchmark();
}

async function benchmark() {
  const { values } = parseArgs({ options: {
    samples: { type: "string", default: "64" }, warmup: { type: "string", default: "12" },
    "burst-samples": { type: "string", default: "16" }, "burst-warmup": { type: "string", default: "4" },
    rounds: { type: "string", default: "3" }, output: { type: "string" }, chart: { type: "string" },
  } });
  assert.ok(values.output, "Supply --output with a fresh JSON path");
  const samples = positive(values.samples), warmup = positive(values.warmup);
  const burstSamples = positive(values["burst-samples"]), burstWarmup = positive(values["burst-warmup"]);
  const rounds = positive(values.rounds);
  const output = path.resolve(values.output);
  const chart = values.chart ? path.resolve(values.chart) : null;
  assert.equal(path.extname(output), ".json");
  if (chart) assert.equal(path.extname(chart), ".svg");
  const candidate = await sourceSnapshot();
  const baseline = baselineSnapshot();
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const previous = JSON.parse(git(["show", `${baselineCommit}:package.json`]));
  for (const key of ["dependencies", "devDependencies", "peerDependencies", "engines"]) {
    assert.deepEqual(manifest[key], previous[key], `Dependency/runtime declaration changed: ${key}`);
  }
  const report = {
    schemaVersion: 1, measuredAt: new Date().toISOString(), baselineCommit,
    candidateGitHead: git(["rev-parse", "HEAD"]).trim(), candidateSource: candidate.hashes,
    baselineSource: baseline.hashes,
    sourceNormalization: "UTF-8 source with CRLF normalised to LF; these texts are the identical bundler inputs.",
    environment: { sharedHost: true, node: process.version, v8: process.versions.v8, platform: process.platform,
      release: os.release(), architecture: process.arch, cpu: os.cpus()[0]?.model, logicalProcessors: os.cpus().length },
    method: {
      policy, rounds, samples, warmup, burstSamples, burstWarmup, writers: [1, 4, 8],
      dataset: "32 fixed encrypted/gzipped records per collection, 1 KiB repeated ASCII payload; distinct existing IDs within each burst; indexed and unindexed Trie/Snapshot.",
      transport: "Parent times full loopback HTTP response bodies. One policy burst at a time; rotate policy order each group/round. Three isolated child authorities/stores per round.",
      diagnostics: "P3 is identically enabled for all modes. A no-I/O sink records selected completion fields; this qualifies incremental retry-policy cost with diagnostics, not the fully uninstrumented authority.",
      verification: "Outside the timer, compare all 32 documents, exact HEAD revision, and each decoded secondary index against an independent rebuild. Snapshot provider counters exclude verification.",
      providerCounts: "Underlying LocalObjectStore invocations include internal calls; scoped dataCalls come from P3 boundary counts. Neither measures SDK wire retries, syscalls, or billing.",
      protocol: "Uncontended response digest excludes only Date header and objects[].etag. Concurrent commit order is not required to match; every response document and final collection/index must match.",
      excludes: ["cloud or external identity traffic", "SDK transport retries (qualified separately)", "external diagnostic collectors", "sustained contention, large or incompressible documents, production latency guarantees"],
      gates: { disabledSingleP95: { absoluteMs: 2, relative: 0.10 },
        enabledSingleP95: { absoluteMs: 5, relative: 0.25 }, enabledBurstP95: { absoluteMs: 25, relative: 0.25 },
        conflictReduction: 0.15, dataCallReduction: 0.10, improvingConfigurations: 3, maximumConfigurationConflictRegression: 0.10 },
    },
    qualifyingRun: rounds >= 3 && samples >= 64 && warmup >= 12 && burstSamples >= 16 && burstWarmup >= 4,
    bundles: {}, groups: [], summaries: [], comparisons: [], accepted: false,
  };
  const cache = path.join(root, "node_modules", ".cache");
  await mkdir(cache, { recursive: true });
  const workspace = await mkdtemp(path.join(cache, "cas-retries-"));
  let failure;
  try {
    const bundles = {};
    for (const [label, source] of [["baseline", baseline], ["candidate", candidate]]) {
      const directory = path.join(workspace, label);
      bundles[label] = await buildAuthority(label, source.files, directory, manifest);
      report.bundles[label] = await directoryHashes(directory);
    }
    for (let round = 0; round < rounds; round += 1) {
      const authorities = new Map();
      const expected = new Map(configurations.map((name) => [name, Array.from({ length: 32 }, (_, id) => document(id, 0))]));
      const revisions = new Map(configurations.map((name) => [name, 32]));
      try {
        for (const mode of modes) {
          const directory = await mkdtemp(path.join(workspace, `${mode}-${round}-`));
          const child = await startAuthority(mode === "baseline" ? bundles.baseline : bundles.candidate, mode, directory);
          authorities.set(mode, { child });
          const health = await fetch(`${child.base}/healthz`);
          assert.equal(health.status, 200);
          await health.text();
          const session = await login(child.base);
          authorities.get(mode).session = session;
          for (const configuration of configurations) {
            for (const value of expected.get(configuration)) {
              const seeded = await request(child.base, session, configuration, value);
              assert.equal(seeded.status, 200, await seeded.text());
            }
          }
        }
        for (const configuration of configurations) {
          for (const writers of [1, 4, 8]) {
            const count = writers === 1 ? samples : burstSamples;
            const warming = writers === 1 ? warmup : burstWarmup;
            for (let index = 0; index < count + warming; index += 1) {
              const sequence = writers * 100_000 + index + 1;
              const documents = Array.from({ length: writers }, (_, id) => document(id, sequence));
              for (const value of documents) expected.get(configuration)[Number(value.id.slice(4))] = value;
              revisions.set(configuration, revisions.get(configuration) + writers);
              const offset = (round + index) % modes.length;
              for (const mode of [...modes.slice(offset), ...modes.slice(0, offset)]) {
                const { child, session } = authorities.get(mode);
                const before = await child.call("snapshot", { reset: true });
                const startedAt = performance.now();
                let burstDurationMs = 0;
                const requests = await Promise.all(documents.map(async (value) => {
                  const start = performance.now();
                  try {
                    const response = await request(child.base, session, configuration, value);
                    const text = await response.text();
                    const completedAt = performance.now();
                    const durationMs = completedAt - start;
                    burstDurationMs = Math.max(burstDurationMs, completedAt - startedAt);
                    let body;
                    try { body = JSON.parse(text); } catch { body = {}; }
                    return { durationMs, status: response.status,
                      documentMatches: isDeepStrictEqual(body.document, value),
                      protocolSha256: digest(JSON.stringify({ body: { ...body, objects: body.objects?.map(({ etag, ...object }) => object) },
                        headers: Object.fromEntries([...response.headers].filter(([key]) => key !== "date")) })) };
                  } catch {
                    const completedAt = performance.now();
                    burstDurationMs = Math.max(burstDurationMs, completedAt - startedAt);
                    return { durationMs: completedAt - start, status: 0, documentMatches: false, protocolSha256: null };
                  }
                }));
                const after = await child.call("snapshot", { expected: writers });
                const group = { round, configuration, writers, index, warmup: index < warming, mode,
                  burstDurationMs, requests, observations: after.events,
                  operations: Object.fromEntries(Object.keys(before.operations).map((name) =>
                    [name, after.operations[name] - before.operations[name]])), verification: null };
                report.groups.push(group);
                group.verification = await child.call("verify", {
                  configuration, documents: expected.get(configuration), revision: revisions.get(configuration),
                });
              }
            }
          }
        }
      } finally {
        const closed = await Promise.allSettled([...authorities.values()].map(({ child }) => child.close()));
        const rejected = closed.find((entry) => entry.status === "rejected");
        if (rejected) throw rejected.reason;
      }
    }
  } catch (error) {
    failure = error;
    report.failure = { name: error.name };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  report.sourceUnchanged = JSON.stringify((await sourceSnapshot()).hashes) === JSON.stringify(candidate.hashes);
  evaluate(report);
  report.accepted = !failure && report.sourceUnchanged && report.qualifyingRun &&
    report.semanticGate && report.comparisons.every((row) => row.accepted) && report.workGate.accepted;
  await mkdir(path.dirname(output), { recursive: true });
  const raw = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(output, raw, { flag: "wx" });
  if (chart && report.summaries.length === configurations.length * 3 * modes.length &&
      report.summaries.every((row) => row.requests > 0 && row.p95Ms !== null)) {
    await mkdir(path.dirname(chart), { recursive: true });
    await writeFile(chart, renderChart(report, digest(raw)), { flag: "wx" });
  }
  console.table(report.summaries);
  console.table(report.comparisons);
  console.log(JSON.stringify({ output, qualifyingRun: report.qualifyingRun, semanticGate: report.semanticGate,
    workGate: report.workGate, sourceUnchanged: report.sourceUnchanged, accepted: report.accepted }));
  if (failure) throw failure;
  assert.ok(report.sourceUnchanged && report.semanticGate, "Source or semantic gate failed; retain raw report");
  if (report.qualifyingRun) assert.ok(report.accepted, "Predeclared merit gate failed; retain raw report");
}

function evaluate(report) {
  const measured = report.groups.filter((group) => !group.warmup);
  for (const configuration of configurations) for (const writers of [1, 4, 8]) {
    for (const mode of modes) {
      const groups = measured.filter((group) => group.configuration === configuration && group.writers === writers && group.mode === mode);
      const requests = groups.flatMap((group) => group.requests);
      const observations = groups.flatMap((group) => group.observations);
      report.summaries.push({ configuration, writers, mode, requests: requests.length,
        successes: requests.filter((request) => request.status === 200 && request.documentMatches).length,
        p50Ms: percentile(requests.map((request) => request.durationMs), 0.50),
        p95Ms: percentile(requests.map((request) => request.durationMs), 0.95),
        casAttempts: sum(observations, (record) => record.commit.casAttempts),
        conflicts: sum(observations, (record) => record.commit.casConflicts),
        retries: sum(observations, (record) => record.commit.casRetries),
        dataCalls: sum(observations, (record) => record.dataCalls) });
    }
    const baseline = report.summaries.find((row) => row.configuration === configuration && row.writers === writers && row.mode === "baseline");
    for (const mode of writers === 1 ? ["disabled", "enabled"] : ["enabled"]) {
      const candidate = report.summaries.find((row) => row.configuration === configuration && row.writers === writers && row.mode === mode);
      const allowanceMs = Math.max(writers > 1 ? 25 : mode === "disabled" ? 2 : 5,
        baseline.p95Ms * (mode === "disabled" ? 0.10 : 0.25));
      report.comparisons.push({ configuration, writers, mode, p95DeltaMs: candidate.p95Ms - baseline.p95Ms,
        allowanceMs, accepted: candidate.p95Ms - baseline.p95Ms <= allowanceMs });
    }
  }
  report.measuredRequests = sum(measured, (group) => group.requests.length);
  report.warmupRequests = sum(report.groups.filter((group) => group.warmup), (group) => group.requests.length);
  report.semanticGate = report.groups.length === report.method.rounds * modes.length * configurations.length *
    (report.method.samples + report.method.warmup + 2 * (report.method.burstSamples + report.method.burstWarmup)) &&
    report.groups.every((group) => {
      const control = group.writers === 1 ? report.groups.find((other) =>
        other.round === group.round && other.configuration === group.configuration &&
        other.writers === 1 && other.index === group.index && other.mode === "baseline") : null;
      return group.requests.every((request) => request.status === 200 && request.documentMatches) &&
        group.observations.length === group.writers &&
        group.observations.every((record) => record.status === 200 && record.inFlight === 0) &&
        group.verification?.passed &&
        (!control || (group.requests[0].protocolSha256 === control.requests[0].protocolSha256 &&
          JSON.stringify(group.operations) === JSON.stringify(control.operations)));
    });
  const costs = (mode, configuration) => report.summaries.filter((row) =>
    row.mode === mode && row.writers > 1 && (!configuration || row.configuration === configuration));
  const totals = (rows) => ({ successes: sum(rows, (row) => row.successes),
    conflicts: sum(rows, (row) => row.conflicts), dataCalls: sum(rows, (row) => row.dataCalls) });
  const baseline = totals(costs("baseline")), enabled = totals(costs("enabled"));
  const reduction = (field) => 1 - (enabled[field] / enabled.successes) / (baseline[field] / baseline.successes);
  const perConfiguration = configurations.map((configuration) => {
    const control = totals(costs("baseline", configuration)), candidate = totals(costs("enabled", configuration));
    const delta = (candidate.conflicts / candidate.successes) / (control.conflicts / control.successes) - 1;
    return { configuration, conflictRateDelta: delta, improves: delta < 0, accepted: delta <= 0.10 };
  });
  report.workGate = { baseline, enabled, conflictReduction: reduction("conflicts"), dataCallReduction: reduction("dataCalls"),
    perConfiguration, accepted: reduction("conflicts") >= 0.15 && reduction("dataCalls") >= 0.10 &&
      perConfiguration.filter((row) => row.improves).length >= 3 && perConfiguration.every((row) => row.accepted) };
}

async function buildAuthority(label, files, outDir, manifest) {
  const { build, transformWithEsbuild } = await import("vite");
  const prefix = `\0cas-${label}:`, entry = `${prefix}entry`;
  const exports = {
    "src/server.ts": ["createNodeAuthorityServer"], "src/auth/oidc.ts": ["OidcIdentityAdapter"],
    "src/stores.ts": ["LocalObjectStore", "PrefixObjectStore"], "src/server-keys.ts": ["loadScopeMaterial"],
    "src/authority/request-runtime.ts": ["createAuthorityScopeRuntime"],
    "src/secondary-index.ts": ["buildSecondaryIndexPage"],
    "src/snapshot-protocol.ts": ["snapshotHeadKey", "snapshotIndexKey"],
    "src/trie-protocol.ts": ["trieHeadKey", "trieIndexKey"],
  };
  await build({ root, configFile: false, publicDir: false, logLevel: "error",
    plugins: [{ name: "cas-source-snapshot",
      resolveId(source, importer) {
        if (source.startsWith(prefix)) return source;
        if (!importer?.startsWith(prefix) || !source.startsWith(".")) return null;
        const relative = path.posix.normalize(path.posix.join(path.posix.dirname(importer.slice(prefix.length)), source)).replace(/\.js$/, ".ts");
        assert.ok(files.has(relative), `Missing source: ${relative}`);
        return `${prefix}${relative}`;
      },
      load(id) {
        if (id === entry) return Object.entries(exports).map(([file, names]) =>
          `export { ${names.join(", ")} } from ${JSON.stringify(`${prefix}${file}`)};`).join("\n");
        return id.startsWith(prefix) ? files.get(id.slice(prefix.length)) : null;
      },
      transform(code, id) {
        if (!id.startsWith(prefix) || id === entry) return null;
        return transformWithEsbuild(code, path.join(root, ...id.slice(prefix.length).split("/")), {
          loader: "ts", target: "es2022", tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
        });
      } }],
    ssr: { external: [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)] },
    build: { ssr: true, outDir, emptyOutDir: false, minify: false, target: "node22",
      rollupOptions: { input: entry, output: { entryFileNames: "authority.mjs" } } },
  });
  return path.join(outDir, "authority.mjs");
}

async function authorityChild(bundle, mode) {
  const api = await import(pathToFileURL(bundle).href);
  api.OidcIdentityAdapter.prototype.authenticate = async () => ({
    provider: "oidc", issuer: "https://identity.example.test", subject: "benchmark-user",
    tenantId: "cas-benchmark", roles: ["thimble.tenant.writer"], scopes: ["thimble.access"],
  });
  const operations = { get: 0, put: 0, delete: 0, list: 0 };
  for (const name of Object.keys(operations)) {
    const original = api.LocalObjectStore.prototype[name];
    api.LocalObjectStore.prototype[name] = function (...args) { operations[name] += 1; return original.apply(this, args); };
  }
  let events = [];
  const authority = await api.createNodeAuthorityServer({ collectionLayouts: layouts, collectionIndexes: indexes,
    ...(mode === "enabled" ? { casRetryPolicy: policy } : {}),
    onRequestDiagnostics(record) {
      events.push({ status: record.status, durationMs: record.durationMs, commit: record.commit,
        dataCalls: sum(Object.values({ get: record.stores.data.get, put: record.stores.data.put,
          delete: record.stores.data.delete, list: record.stores.data.list }), (value) => value.count),
        dataDurationMs: sum([record.stores.data.get, record.stores.data.put, record.stores.data.delete, record.stores.data.list], (value) => value.durationMs),
        inFlight: record.stores.data.inFlight + record.stores.auth.inFlight,
        phasesMs: Object.fromEntries(Object.entries(record.phases).map(([name, value]) => [name, value.durationMs])) });
    } });
  await new Promise((resolve, reject) => {
    authority.server.once("error", reject);
    authority.server.listen(0, "127.0.0.1", resolve);
  });
  const material = await api.loadScopeMaterial({ scopeId, encrypted: true, keyVersion: 1, local: true });
  const verification = api.createAuthorityScopeRuntime(
    new api.PrefixObjectStore(new api.LocalObjectStore(process.env.THIMBLE_LOCAL_DATA_ROOT), process.env.THIMBLE_PREFIX),
    [material], indexes,
  );
  process.on("message", async ({ id, command, argument }) => {
    try {
      let value;
      if (command === "snapshot") {
        if (argument?.reset) events = [];
        if (argument?.expected) {
          const until = performance.now() + 5_000;
          while (events.length < argument.expected && performance.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        }
        value = { operations: { ...operations }, events };
      } else if (command === "verify") {
        const { configuration, documents, revision } = argument;
        const engine = configuration.startsWith("snapshot") ? verification.snapshot : verification.trie;
        const stored = await engine.scan(configuration);
        const headKey = configuration.startsWith("snapshot") ? api.snapshotHeadKey : api.trieHeadKey;
        const indexKey = configuration.startsWith("snapshot") ? api.snapshotIndexKey : api.trieIndexKey;
        const head = JSON.parse(new TextDecoder().decode((await verification.store.get(headKey(configuration))).bytes));
        let matches = true;
        for (const definition of indexes[configuration] ?? []) {
          const reference = head.indexes?.[definition.name];
          if (!reference) { matches = false; continue; }
          const object = await verification.store.get(indexKey(configuration, definition.name, reference.hash));
          const page = JSON.parse(new TextDecoder().decode(object.bytes));
          try { assert.deepEqual(page, JSON.parse(JSON.stringify(api.buildSecondaryIndexPage(definition, documents)))); }
          catch { matches = false; }
        }
        const actualDigest = digest(canonical(stored)), expectedDigest = digest(canonical(documents));
        value = { documentSha256: actualDigest, expectedDocumentSha256: expectedDigest,
          revision: head.revision, expectedRevision: revision, indexesMatch: matches,
          passed: actualDigest === expectedDigest && head.revision === revision && matches };
      } else if (command === "stop") {
        await new Promise((resolve, reject) => authority.server.close((error) => error ? reject(error) : resolve()));
        process.send({ id, value: null }, () => { if (process.connected) process.disconnect(); });
        return;
      } else {
        throw new Error("Unknown benchmark command");
      }
      process.send({ id, value });
    } catch (error) {
      process.send({ id, error: error.name });
    }
  });
  process.send({ ready: true, port: authority.server.address().port });
}

async function startAuthority(bundle, mode, directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(THIMBLE_|OIDC_|ENTRA_)/.test(key)));
  Object.assign(env, { NODE_ENV: "test", THIMBLE_PROVIDER: "local", THIMBLE_HOST: "127.0.0.1",
    THIMBLE_ALLOWED_ORIGIN: origin, THIMBLE_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    THIMBLE_PREFIX: "cas-benchmark", THIMBLE_LOCAL_DATA_ROOT: path.join(directory, "data"),
    THIMBLE_LOCAL_AUTH_ROOT: path.join(directory, "auth"), THIMBLE_LOCAL_SECRET_ROOT: path.join(directory, "secrets"),
    OIDC_PROVIDER_ID: "benchmark", OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "thimbledb", OIDC_JWKS_URI: "https://identity.example.test/jwks", OIDC_REQUIRED_SCOPE: "thimble.access" });
  const child = fork(script, ["--authority-child", bundle, mode], { cwd: root, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let errors = "", readyResolve, readyReject, sequence = 0;
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-16_384); });
  child.stdout.resume();
  const pending = new Map();
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.once("error", (error) => readyReject(error));
  child.on("exit", (code) => {
    const error = new Error(`Authority child exited (${code}): ${errors}`);
    readyReject(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  child.on("message", (message) => {
    if (message.ready) { readyResolve(message.port); return; }
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry?.reject(new Error(`Benchmark command failed: ${message.error}`));
    else entry?.resolve(message.value);
  });
  const startup = setTimeout(() => readyReject(new Error(`Authority startup timed out: ${errors}`)), 30_000);
  startup.unref();
  let port;
  try { port = await ready; }
  catch (error) { child.kill(); await exited; throw error; }
  finally { clearTimeout(startup); }
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const call = (command, argument = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    child.send({ id, command, argument }, (error) => {
      if (error) { pending.delete(id); reject(error); }
    });
  });
  return { base: `http://127.0.0.1:${port}`, call,
    async close() {
      const timer = setTimeout(() => child.kill(), 5_000);
      timer.unref();
      try { await call("stop"); assert.equal(await exited, 0, errors); }
      finally { clearTimeout(timer); }
    } };
}

async function login(base) {
  const response = await fetch(`${base}/api/auth/oidc/benchmark/session`, { method: "POST",
    headers: { origin, authorization: "Bearer benchmark-token", "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const config = await fetch(`${base}/api/config?scope=${encodeURIComponent(scopeId)}`, { headers: { cookie } });
  assert.equal(config.status, 200);
  return { cookie, ...await config.json() };
}

function document(index, sequence) {
  return { id: `doc-${String(index).padStart(4, "0")}`, payload: "x".repeat(1024), category: (index + sequence) % 4, sequence };
}

function request(base, session, configuration, value) {
  return fetch(`${base}/api/collections/${configuration}/documents/${value.id}`, { method: "POST",
    headers: { cookie: session.cookie, origin, "content-type": "application/json", "x-thimble-csrf": session.csrfToken,
      "x-thimble-layout-generation": session.layoutGeneration, "x-thimble-scope": scopeId },
    body: JSON.stringify(value), signal: AbortSignal.timeout(10_000) });
}

async function sourceSnapshot() {
  const names = git(["ls-files", "--cached", "--others", "--exclude-standard", "--", "src"]).trim().split(/\r?\n/).filter((file) => file.endsWith(".ts")).sort();
  const files = new Map(await Promise.all(names.map(async (file) =>
    [file, normalise(await readFile(path.join(root, ...file.split("/")), "utf8"))])));
  const hashes = Object.fromEntries([...files].map(([file, text]) => [file, digest(text)]));
  for (const file of ["benchmarks/cas-retries.mjs", "benchmarks/cas-retry-sdk.mjs", "package.json", "package-lock.json", "tsconfig.json"]) {
    hashes[file] = digest(normalise(await readFile(path.join(root, ...file.split("/")), "utf8")));
  }
  return { files, hashes };
}
function baselineSnapshot() {
  const names = git(["ls-tree", "-r", "--name-only", baselineCommit, "--", "src"]).trim().split(/\r?\n/).filter((file) => file.endsWith(".ts")).sort();
  const files = new Map(names.map((file) => [file, normalise(git(["show", `${baselineCommit}:${file}`]))]));
  return { files, hashes: Object.fromEntries([...files].map(([file, code]) => [file, digest(code)])) };
}
async function directoryHashes(directory) {
  const names = (await readdir(directory, { recursive: true })).filter((name) => /\.(mjs|js)$/.test(name)).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) =>
    [name.split(path.sep).join("/"), digest(await readFile(path.join(directory, name)))])));
}
function git(args) { return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); }
function normalise(text) { return text.replaceAll("\r\n", "\n"); }
function canonical(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}
function digest(value) { return createHash("sha256").update(value).digest("hex"); }
function positive(text) { const result = Number(text); assert.ok(Number.isSafeInteger(result) && result > 0); return result; }
function sum(rows, select) { return rows.reduce((total, row) => total + select(row), 0); }
function percentile(values, fraction) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
}
function renderChart(report, sourceHash) {
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="680" viewBox="0 0 1080 680" role="img" aria-labelledby="title description" data-source-sha256="${sourceHash}">`,
    '<title id="title">Budgeted CAS retries: local burst work and p95</title>',
    `<desc id="description">Shared-host loopback Node results, not cloud guarantees. Raw JSON SHA-256: ${sourceHash}.</desc>`,
    '<rect width="1080" height="680" fill="#ffffff"/><g font-family="system-ui,sans-serif" fill="#15222b">',
    '<text x="24" y="30" font-size="21">Budgeted CAS retries: local burst work and latency</text>'];
  const colors = ["#657786", "#1d7891", "#995511"];
  for (const [panel, heading] of ["CAS conflicts per mutation (4/8-writer bursts)", "Per-write p95 ms (8-writer bursts)"].entries()) {
    const rows = configurations.flatMap((configuration) => modes.map((mode) => {
      const source = report.summaries.filter((row) => row.configuration === configuration && row.mode === mode && (panel === 0 ? row.writers > 1 : row.writers === 8));
      return { configuration, mode, value: panel === 0 ? sum(source, (row) => row.conflicts) / sum(source, (row) => row.requests) : source[0].p95Ms };
    }));
    const maximum = Math.max(...rows.map((row) => row.value)) * 1.15;
    const top = 70 + panel * 280;
    parts.push(`<text x="24" y="${top}" font-size="16">${heading}</text>`);
    configurations.forEach((configuration, index) => {
      const y = top + 20 + index * 54;
      parts.push(`<text x="180" y="${y + 22}" text-anchor="end" font-size="13">${configuration}</text>`);
      modes.forEach((mode, offset) => {
        const value = rows.find((row) => row.configuration === configuration && row.mode === mode).value;
        const width = maximum ? value / maximum * 730 : 0;
        parts.push(`<rect x="194" y="${y + offset * 14}" width="${width}" height="11" fill="${colors[offset]}"/><text x="${200 + width}" y="${y + offset * 14 + 10}" font-size="11">${value.toFixed(3)}</text>`);
      });
    });
  }
  modes.forEach((mode, index) => parts.push(`<rect x="${194 + index * 180}" y="630" width="14" height="14" fill="${colors[index]}"/><text x="${215 + index * 180}" y="642" font-size="13">${mode}</text>`));
  parts.push('<text x="24" y="668" font-size="12">32 encrypted/gzipped records, 1 KiB text, optional equality index. No-I/O P3 sink in all modes.</text></g></svg>\n');
  return parts.join("\n");
}
