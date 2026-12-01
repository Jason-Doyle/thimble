import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(import.meta.url);
const baselineDefault = "5a121a053a4e92c8db70c344afa0693f22796ce6";
const origin = "https://benchmark.example.test";
const scopeId = "tenant:diagnostics-benchmark";
const modes = ["baseline", "disabled", "enabled"];
const workloads = ["trie-read", "trie-write", "snapshot-read", "snapshot-write"];

if (process.argv[2] === "--authority-child") {
  await authorityChild(process.argv[3], process.argv[4] === "enabled");
} else {
  await benchmark();
}

async function benchmark() {
  const { values } = parseArgs({
    options: {
      baseline: { type: "string", default: baselineDefault },
      samples: { type: "string", default: "64" },
      warmup: { type: "string", default: "12" },
      repeats: { type: "string", default: "3" },
      output: { type: "string" },
      chart: { type: "string" },
    },
  });
  assert.match(values.baseline, /^[0-9a-f]{40}$/);
  assert.equal(git(["rev-parse", `${values.baseline}^{commit}`]).trim(), values.baseline);
  const samples = positiveInteger(values.samples);
  const warmup = positiveInteger(values.warmup);
  const repeats = positiveInteger(values.repeats);
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const output = path.resolve(root, values.output ??
    path.join("benchmarks", "request-diagnostics", "results", `${process.platform}-${stamp}.json`));
  assert.equal(path.extname(output), ".json");
  const chart = values.chart ? path.resolve(root, values.chart) : null;
  if (chart) assert.equal(path.extname(chart), ".svg");
  const source = await sourceSnapshot();
  const baseline = baselineSnapshot(values.baseline);
  const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const baselinePackage = JSON.parse(git(["show", `${values.baseline}:package.json`]));
  for (const key of ["dependencies", "devDependencies", "peerDependencies", "engines"]) {
    assert.deepEqual(packageJson[key], baselinePackage[key], `Dependency/runtime declaration changed: ${key}`);
  }
  const report = {
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    baselineCommit: values.baseline,
    candidateGitHead: git(["rev-parse", "HEAD"]).trim(),
    candidateSource: source.hashes,
    baselineSource: baseline.hashes,
    sourceNormalization: "UTF-8 source with CRLF normalised to LF; the hashed text is the bundler input.",
    environment: {
      sharedHost: true, node: process.version, v8: process.versions.v8,
      openssl: process.versions.openssl, platform: process.platform,
      release: os.release(), architecture: process.arch,
      cpuModel: os.cpus()[0]?.model, logicalProcessors: os.cpus().length,
    },
    method: {
      comparison: "Frozen Git source versus candidate callback omitted or enabled; identical Vite SSR build and external dependencies.",
      transport: "Sequential loopback HTTP; parent measures through response.text(), excluding verification and IPC.",
      store: "Real LocalObjectStore, encrypted tenant scope, gzip and durable local replacement.",
      sink: "No I/O or serialisation; retains only the latest diagnostic record and an invocation count.",
      providerCounts: "LocalObjectStore method invocations, including internal calls; not filesystem syscalls or provider billing.",
      identity: "Deterministic mocked OIDC identity; no external authentication traffic.",
      protocolComparison: "Exact JSON and HTTP-header digest except Date and opaque objects[].etag; document fields are retained.",
      dataset: { recordsPerCollection: 32, payloadTextBytes: 1024, payload: "Repeated ASCII x", indexes: 0 },
      samplesPerRound: samples, warmupsPerRound: warmup, repeats,
      policyOrder: "At index i in round r, rotate baseline/disabled/enabled by (r+i)%3; one outstanding HTTP request across three isolated authorities.",
      isolation: "One fresh child process and store per mode/round. All modes remain running but measured requests never overlap.",
      acceptance: {
        disabledP95DeltaMaximumMs: 2, disabledP95RelativeAllowance: 0.10,
        enabledP95DeltaMaximumMs: 5, enabledP95RelativeAllowance: 0.25,
        exactOperationCounts: true, exactProtocolDigests: true,
        qualifyingMinimum: { samples: 64, warmup: 12, repeats: 3 },
      },
      excludes: [
        "external sink, exporter, logging and network-delivery overhead",
        "cloud latency, deployed Worker CPU timings, throughput or tail-latency guarantees",
        "contention, secondary indexes, large documents and uncompressible payloads",
      ],
    },
    bundles: {},
    rounds: [],
    summaries: [],
    comparisons: [],
    sourceUnchanged: false,
    qualifyingRun: samples >= 64 && warmup >= 12 && repeats >= 3,
    accepted: false,
  };
  const cache = path.join(root, "node_modules", ".cache");
  await mkdir(cache, { recursive: true });
  const workspace = await mkdtemp(path.join(cache, "request-diagnostics-"));
  let failure;
  try {
    const bundles = {};
    for (const [label, snapshot] of [["baseline", baseline], ["candidate", source]]) {
      const directory = path.join(workspace, label);
      bundles[label] = await buildAuthority(label, snapshot.files, directory, packageJson);
      report.bundles[label] = await directoryHashes(directory);
    }
    for (let round = 0; round < repeats; round += 1) {
      const order = [...modes.slice(round % 3), ...modes.slice(0, round % 3)];
      const authorities = new Map();
      try {
        for (const mode of order) {
          const directory = await mkdtemp(path.join(workspace, `${mode}-${round}-`));
          const child = await startAuthority(
            mode === "baseline" ? bundles.baseline : bundles.candidate,
            mode, directory,
          );
          authorities.set(mode, { child });
          const health = await fetch(`${child.base}/healthz`);
          assert.equal(health.status, 200);
          await health.text();
          const session = await login(child.base);
          authorities.get(mode).session = session;
          for (const workload of workloads) {
            for (let i = 0; i < 32; i += 1) {
              const response = await request(child.base, session, workload, i, true);
              assert.equal(response.status, 200, await response.text());
            }
          }
        }
        for (const workload of workloads) {
          const results = new Map(modes.map((mode) => [
            mode, { round, mode, workload, warmups: [], samples: [] },
          ]));
          for (let i = 0; i < warmup + samples; i += 1) {
            const offset = (round + i) % modes.length;
            const sampleOrder = [...modes.slice(offset), ...modes.slice(0, offset)];
            for (const mode of sampleOrder) {
              const { child, session } = authorities.get(mode);
              const before = await child.call("snapshot");
              const startedAt = performance.now();
              const response = await request(child.base, session, workload, i);
              const text = await response.text();
              const durationMs = performance.now() - startedAt;
              const after = await child.call("snapshot");
              const body = JSON.parse(text);
              const expected = document(i % 32, workload.endsWith("write") ? i + 1 : 0);
              const sample = {
                index: i,
                durationMs,
                status: response.status,
                documentMatches: JSON.stringify(body.document) === JSON.stringify(expected),
                protocolSha256: digest(JSON.stringify({
                  body: {
                    ...body,
                    objects: body.objects?.map(({ etag, ...object }) => object),
                  },
                  headers: Object.fromEntries([...response.headers].filter(([key]) => key !== "date")),
                })),
                operations: Object.fromEntries(
                  ["get", "put", "delete", "list"].map((key) => [key, after.operations[key] - before.operations[key]]),
                ),
                diagnosticCallbacks: after.events - before.events,
                ...(mode === "enabled" ? { diagnostics: after.latest } : {}),
              };
              const result = results.get(mode);
              (i < warmup ? result.warmups : result.samples).push(sample);
            }
          }
          report.rounds.push(...results.values());
        }
      } finally {
        const closed = await Promise.allSettled([...authorities.values()].map(({ child }) => child.close()));
        const failed = closed.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  report.sourceUnchanged = JSON.stringify((await sourceSnapshot()).hashes) === JSON.stringify(source.hashes);
  for (const workload of workloads) {
    for (const mode of modes) {
      const rows = report.rounds.filter((row) => row.workload === workload && row.mode === mode);
      const measured = rows.flatMap((row) => row.samples);
      const durations = measured.map((sample) => sample.durationMs);
      report.summaries.push({
        workload, mode, attempts: measured.length,
        successes: measured.filter((sample) => sample.status === 200 && sample.documentMatches).length,
        p50Ms: percentile(durations, 0.50), p95Ms: percentile(durations, 0.95),
      });
    }
    const control = report.summaries.find((row) => row.workload === workload && row.mode === "baseline");
    for (const mode of ["disabled", "enabled"]) {
      const candidate = report.summaries.find((row) => row.workload === workload && row.mode === mode);
      const allowanceMs = Math.max(
        mode === "disabled" ? 2 : 5,
        control.p95Ms * (mode === "disabled" ? 0.10 : 0.25),
      );
      report.comparisons.push({
        workload, mode, p95DeltaMs: candidate.p95Ms - control.p95Ms,
        allowanceMs, accepted: candidate.p95Ms - control.p95Ms <= allowanceMs,
      });
    }
  }
  const semanticGate = report.rounds.length === repeats * modes.length * workloads.length &&
    report.rounds.every((row) => {
      const control = report.rounds.find((other) =>
        other.round === row.round && other.mode === "baseline" && other.workload === row.workload);
      return [...row.warmups, ...row.samples].every((sample, index) => {
        const expected = [...control.warmups, ...control.samples][index];
        return sample.status === 200 && sample.documentMatches &&
          sample.protocolSha256 === expected.protocolSha256 &&
          JSON.stringify(sample.operations) === JSON.stringify(expected.operations) &&
          sample.diagnosticCallbacks === (row.mode === "enabled" ? 1 : 0) &&
          (row.mode !== "enabled" ||
            (sample.diagnostics?.stores.data.inFlight === 0 &&
              sample.diagnostics?.stores.auth.inFlight === 0));
      });
    });
  report.semanticGate = semanticGate;
  report.accepted = !failure && report.sourceUnchanged && report.qualifyingRun &&
    semanticGate && report.comparisons.every((row) => row.accepted);
  report.measuredRequests = report.rounds.reduce((total, row) => total + row.samples.length, 0);
  report.warmupRequests = report.rounds.reduce((total, row) => total + row.warmups.length, 0);
  report.timedRequests = report.measuredRequests + report.warmupRequests;
  await mkdir(path.dirname(output), { recursive: true });
  const raw = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(output, raw, { flag: "wx" });
  if (chart && !failure) {
    await mkdir(path.dirname(chart), { recursive: true });
    await writeFile(chart, renderChart(report, digest(raw)), { flag: "wx" });
  }
  console.table(report.summaries);
  console.table(report.comparisons);
  console.log(JSON.stringify({
    output, sourceUnchanged: report.sourceUnchanged, semanticGate,
    qualifyingRun: report.qualifyingRun, accepted: report.accepted,
  }));
  if (failure) throw failure;
  assert.ok(report.sourceUnchanged && semanticGate, "Source or protocol/operation-count gate failed");
  if (report.qualifyingRun) assert.ok(report.accepted, "Measured overhead gate failed; retain the raw report");
}

async function buildAuthority(label, files, outDir, packageJson) {
  const { build, transformWithEsbuild } = await import("vite");
  const prefix = `\0diagnostics-${label}:`;
  const entry = `${prefix}entry`;
  await build({
    root, configFile: false, publicDir: false, logLevel: "error",
    plugins: [{
      name: "diagnostics-source-snapshot",
      resolveId(source, importer) {
        if (source.startsWith(prefix)) return source;
        if (!importer?.startsWith(prefix) || !source.startsWith(".")) return null;
        const relative = path.posix.normalize(path.posix.join(
          path.posix.dirname(importer.slice(prefix.length)), source,
        )).replace(/\.js$/, ".ts");
        assert.ok(files.has(relative), `Missing source: ${relative}`);
        return `${prefix}${relative}`;
      },
      load(id) {
        if (id === entry) return [
          `export { createNodeAuthorityServer } from ${JSON.stringify(`${prefix}src/server.ts`)};`,
          `export { OidcIdentityAdapter } from ${JSON.stringify(`${prefix}src/auth/oidc.ts`)};`,
          `export { LocalObjectStore } from ${JSON.stringify(`${prefix}src/stores.ts`)};`,
        ].join("\n");
        return id.startsWith(prefix) ? files.get(id.slice(prefix.length)) : null;
      },
      transform(code, id) {
        if (!id.startsWith(prefix) || id === entry) return null;
        return transformWithEsbuild(code, path.join(root, ...id.slice(prefix.length).split("/")), {
          loader: "ts", target: "es2022",
          tsconfigRaw: { compilerOptions: { useDefineForClassFields: true } },
        });
      },
    }],
    ssr: { external: [...Object.keys(packageJson.dependencies), ...Object.keys(packageJson.peerDependencies)] },
    build: {
      ssr: true, outDir, emptyOutDir: false, minify: false, target: "node22",
      rollupOptions: { input: entry, output: { entryFileNames: "authority.mjs" } },
    },
  });
  return path.join(outDir, "authority.mjs");
}

async function authorityChild(bundle, enabled) {
  const { createNodeAuthorityServer, OidcIdentityAdapter, LocalObjectStore } =
    await import(pathToFileURL(bundle).href);
  OidcIdentityAdapter.prototype.authenticate = async () => ({
    provider: "oidc", issuer: "https://identity.example.test", subject: "benchmark-user",
    tenantId: "diagnostics-benchmark", roles: ["thimble.tenant.writer"], scopes: ["thimble.access"],
  });
  const operations = { get: 0, put: 0, delete: 0, list: 0 };
  for (const operation of Object.keys(operations)) {
    const original = LocalObjectStore.prototype[operation];
    LocalObjectStore.prototype[operation] = function (...args) {
      operations[operation] += 1;
      return original.apply(this, args);
    };
  }
  let events = 0;
  let latest = null;
  const authority = await createNodeAuthorityServer({
    readBundles: true,
    collectionLayouts: { "snapshot-read": "snapshot", "snapshot-write": "snapshot" },
    ...(enabled ? { onRequestDiagnostics(event) { events += 1; latest = event; } } : {}),
  });
  await new Promise((resolve, reject) => {
    authority.server.once("error", reject);
    authority.server.listen(0, "127.0.0.1", resolve);
  });
  process.on("message", async ({ id, command }) => {
    if (command === "snapshot") {
      process.send({ id, value: { operations: { ...operations }, events, latest } });
    } else if (command === "stop") {
      await new Promise((resolve, reject) => authority.server.close((error) => error ? reject(error) : resolve()));
      process.send({ id, value: null }, () => { if (process.connected) process.disconnect(); });
    }
  });
  process.send({ ready: true, port: authority.server.address().port });
}

async function startAuthority(bundle, mode, directory) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(THIMBLE_|OIDC_|ENTRA_)/.test(key)) delete env[key];
  Object.assign(env, {
    NODE_ENV: "test", THIMBLE_PROVIDER: "local", THIMBLE_HOST: "127.0.0.1",
    THIMBLE_ALLOWED_ORIGIN: origin, THIMBLE_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    THIMBLE_PREFIX: "diagnostics-benchmark",
    THIMBLE_LOCAL_DATA_ROOT: path.join(directory, "data"),
    THIMBLE_LOCAL_AUTH_ROOT: path.join(directory, "auth"),
    THIMBLE_LOCAL_SECRET_ROOT: path.join(directory, "secrets"),
    OIDC_PROVIDER_ID: "benchmark", OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "thimbledb", OIDC_JWKS_URI: "https://identity.example.test/jwks",
    OIDC_REQUIRED_SCOPE: "thimble.access",
  });
  const child = fork(script, ["--authority-child", bundle, mode], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-16_384); });
  child.stdout.resume();
  const pending = new Map();
  let sequence = 0;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.on("error", (error) => readyReject(error));
  child.on("exit", (code) => {
    const error = new Error(`Authority child exited (${code}): ${errors}`);
    readyReject(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  child.on("message", (message) => {
    if (message.ready) readyResolve(message.port);
    else {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      entry?.resolve(message.value);
    }
  });
  const timer = setTimeout(() => readyReject(new Error(`Authority startup timed out: ${errors}`)), 30_000);
  timer.unref();
  let port;
  try { port = await ready; }
  catch (error) { child.kill(); await exited; throw error; }
  finally { clearTimeout(timer); }
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const call = (command) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    child.send({ id, command }, (error) => {
      if (error) { pending.delete(id); reject(error); }
    });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    call,
    async close() {
      const timeout = setTimeout(() => child.kill(), 5_000);
      timeout.unref();
      try {
        await call("stop");
        assert.equal(await exited, 0, `Authority child failed: ${errors}`);
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

async function login(base) {
  const response = await fetch(`${base}/api/auth/oidc/benchmark/session`, {
    method: "POST",
    headers: { origin, authorization: "Bearer benchmark-token", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 200, await response.text());
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const config = await fetch(`${base}/api/config?scope=${encodeURIComponent(scopeId)}`, { headers: { cookie } });
  assert.equal(config.status, 200);
  return { cookie, ...await config.json() };
}

function document(index, sequence) {
  return { id: `doc-${String(index).padStart(4, "0")}`, payload: "x".repeat(1024), sequence };
}

function request(base, session, workload, index, seed = false) {
  const writing = seed || workload.endsWith("write");
  const value = document(index % 32, seed ? 0 : index + 1);
  const target = writing
    ? `/api/collections/${workload}/documents/${value.id}`
    : `/api/read-bundles/${encodeURIComponent(scopeId)}/${workload}/${value.id}`;
  return fetch(`${base}${target}`, {
    method: writing ? "POST" : "GET",
    headers: {
      cookie: session.cookie,
      ...(writing ? {
        origin, "content-type": "application/json",
        "x-thimble-csrf": session.csrfToken, "x-thimble-layout-generation": session.layoutGeneration,
        "x-thimble-scope": scopeId,
      } : {}),
    },
    ...(writing ? { body: JSON.stringify(value) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
}

async function sourceSnapshot() {
  const paths = git(["ls-files", "--cached", "--others", "--exclude-standard", "--", "src"])
    .trim().split(/\r?\n/).filter((file) => file.endsWith(".ts"));
  const files = new Map();
  for (const file of paths.sort()) {
    files.set(file, normalise(await readFile(path.join(root, ...file.split("/")), "utf8")));
  }
  const hashes = Object.fromEntries([...files].map(([file, contents]) => [file, digest(contents)]));
  for (const file of ["benchmarks/request-diagnostics.mjs", "package.json", "package-lock.json", "tsconfig.json"]) {
    hashes[file] = digest(normalise(await readFile(path.join(root, ...file.split("/")), "utf8")));
  }
  return { files, hashes };
}

function baselineSnapshot(ref) {
  const paths = git(["ls-tree", "-r", "--name-only", ref, "--", "src"])
    .trim().split(/\r?\n/).filter((file) => file.endsWith(".ts")).sort();
  const files = new Map(paths.map((file) => [file, normalise(git(["show", `${ref}:${file}`]))]));
  return { files, hashes: Object.fromEntries([...files].map(([file, code]) => [file, digest(code)])) };
}

async function directoryHashes(directory) {
  const files = await readdir(directory, { recursive: true });
  const hashes = {};
  for (const file of files.filter((name) => name.endsWith(".mjs") || name.endsWith(".js")).sort()) {
    hashes[file.split(path.sep).join("/")] = digest(await readFile(path.join(directory, file)));
  }
  return hashes;
}

function git(args) { return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); }
function normalise(text) { return text.replaceAll("\r\n", "\n"); }
function digest(value) { return createHash("sha256").update(value).digest("hex"); }
function positiveInteger(value) { const result = Number(value); assert.ok(Number.isSafeInteger(result) && result > 0); return result; }
function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function renderChart(report, sourceHash) {
  const width = 900;
  const left = 180;
  const plot = 560;
  const maximum = Math.max(...report.summaries.map((row) => row.p95Ms)) * 1.15;
  const colors = { baseline: "#657786", disabled: "#1d7891", enabled: "#995511" };
  const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="460" viewBox="0 0 ${width} 460" role="img" aria-labelledby="title description" data-source-sha256="${sourceHash}">`,
    '<title id="title">Request diagnostics: local Node HTTP p95</title>',
    `<desc id="description">Three rounds, 64 samples per workload and policy per round. Shared ${escape(report.environment.platform)} host, ${escape(report.environment.node)}. Raw JSON SHA-256: ${sourceHash}. Not a cloud latency or production performance guarantee.</desc>`,
    '<rect width="900" height="460" fill="#ffffff"/>',
    '<g font-family="system-ui, sans-serif" fill="#15222b">',
    '<text x="24" y="30" font-size="20">Request diagnostics: local HTTP p95 (ms)</text>',
  ];
  for (let i = 0; i <= 5; i += 1) {
    const value = maximum * i / 5;
    const x = left + plot * i / 5;
    parts.push(`<path d="M${x} 60V365" stroke="#dbe3e7"/><text x="${x}" y="387" text-anchor="middle" font-size="12">${value.toFixed(1)}</text>`);
  }
  workloads.forEach((workload, index) => {
    const y = 70 + index * 75;
    parts.push(`<text x="168" y="${y + 22}" text-anchor="end" font-size="14">${workload}</text>`);
    modes.forEach((mode, offset) => {
      const row = report.summaries.find((entry) => entry.workload === workload && entry.mode === mode);
      const length = plot * row.p95Ms / maximum;
      parts.push(`<rect x="${left}" y="${y + offset * 19}" width="${length}" height="15" fill="${colors[mode]}"/><text x="${left + length + 6}" y="${y + offset * 19 + 12}" font-size="12">${row.p95Ms.toFixed(3)}</text>`);
    });
  });
  modes.forEach((mode, index) => {
    const x = 180 + index * 180;
    parts.push(`<rect x="${x}" y="409" width="14" height="14" fill="${colors[mode]}"/><text x="${x + 21}" y="421" font-size="13">${mode}</text>`);
  });
  parts.push('<text x="24" y="448" font-size="12">Loopback, encrypted local storage, 32 records x 1 KiB text, no indexes. No-I/O diagnostic sink.</text></g></svg>\n');
  return parts.join("\n");
}
