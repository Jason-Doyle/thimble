import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "@playwright/test";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
  options: {
    samples: { type: "string", default: "96" },
    warmup: { type: "string", default: "16" },
    repeats: { type: "string", default: "3" },
    browsers: { type: "string", default: "chromium,firefox,webkit" },
    output: { type: "string" },
    chart: { type: "string" },
  },
});
const sampleCount = positiveInteger(values.samples, "samples");
const warmupCount = positiveInteger(values.warmup, "warmup");
const repeats = positiveInteger(values.repeats, "repeats");
const engines = { chromium, firefox, webkit };
const browserNames = values.browsers.split(",");
assert.ok(browserNames.every((name) => Object.hasOwn(engines, name)));
assert.equal(new Set(browserNames).size, browserNames.length);
const output = outputPath(values.output, ".json");
const chart = values.chart ? outputPath(values.chart, ".svg") : null;
const sourceFiles = [
  path.join("src", "browser", "cache.ts"),
  path.join("src", "browser", "connect.ts"),
  path.join("benchmarks", "browser-cache.mjs"),
];
const sourceHashes = await hashes();
const report = {
  schemaVersion: 1,
  measuredAt: new Date().toISOString(),
  gitHead: execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim(),
  sourceHashes,
  environment: {
    sharedHost: true,
    node: process.version,
    platform: process.platform,
    release: os.release(),
    architecture: process.arch,
    cpuModel: os.cpus()[0]?.model,
    logicalProcessors: os.cpus().length,
  },
  method: {
    comparison: "Same source with opt-in limits disabled or enabled; not two package releases.",
    residency: "Both policies start at the same entry count; only the bounded policy evicts subsequent inserts.",
    eviction: "Oldest checkedAt first, without hit-time persistence writes.",
    latency: "Awaited encrypted IndexedDB set, including any budget eviction.",
    payloadTextBytes: 2048,
    residentEntries: [128, 512],
    samplesPerRound: sampleCount,
    warmupsPerRound: warmupCount,
    repeats,
    alternatingPolicyOrder: true,
    growthWrites: 128,
    growthPayloadTextBytes: 8192,
    growthLimits: { maxEntries: 64, maxBytes: 128 * 1024 },
    acceptance: { residentEntries: 512, boundedWriteP95MaximumMs: 50 },
    excludes: [
      "network, authority, rendering and authentication latency",
      "physical browser database size or a reserved browser quota",
      "mobile devices, Safari on Apple hardware and persistent user profiles",
    ],
  },
  browsers: [],
  summaries: [],
  accepted: false,
};

const server = await createServer({
  root,
  configFile: false,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
});
server.middlewares.use((request, response, next) => {
  if (request.url !== "/__browser_cache_benchmark__") {
    next();
    return;
  }
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end("<!doctype html><title>Browser cache benchmark</title>");
});
try {
  await server.listen();
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/__browser_cache_benchmark__`;
  for (const name of browserNames) {
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();
      const response = await page.goto(url);
      assert.equal(response.status(), 200);
      const result = { name, version: browser.version(), rounds: [], growth: [] };
      for (const capacity of [128, 512]) {
        for (let round = 0; round < repeats; round += 1) {
          const policies = round % 2
            ? ["bounded", "unbounded"]
            : ["unbounded", "bounded"];
          for (const policy of policies) {
            result.rounds.push(await runCase(page, {
              round,
              capacity,
              policy,
              payloadTextBytes: 2048,
              warmupCount,
              sampleCount,
              limits: policy === "bounded"
                ? { maxEntries: capacity, maxBytes: 16 * 1024 * 1024 }
                : null,
            }));
          }
        }
      }
      for (const policy of ["unbounded", "bounded"]) {
        result.growth.push(await runCase(page, {
          round: 0,
          capacity: 0,
          policy,
          payloadTextBytes: 8192,
          warmupCount: 0,
          sampleCount: 128,
          limits: policy === "bounded" ? report.method.growthLimits : null,
        }));
      }
      report.browsers.push(result);
    } finally {
      await browser.close();
    }
  }
} finally {
  await server.close();
}

for (const browser of report.browsers) {
  for (const capacity of [128, 512]) {
    for (const policy of ["unbounded", "bounded"]) {
      const rounds = browser.rounds.filter((round) =>
        round.capacity === capacity && round.policy === policy,
      );
      const samples = rounds.flatMap((round) => round.samples);
      const successful = samples.filter((sample) => sample.success);
      const durations = successful.map((sample) => sample.durationMs);
      report.summaries.push({
        browser: browser.name,
        capacity,
        policy,
        attempts: samples.length,
        successes: successful.length,
        p50Ms: percentile(durations, 0.5),
        p95Ms: percentile(durations, 0.95),
      });
    }
  }
}
assert.deepEqual(await hashes(), sourceHashes, "Source changed during measurement");
report.accepted =
  report.summaries.every((summary) =>
    summary.attempts === summary.successes &&
    (summary.policy !== "bounded" || summary.capacity !== 512 ||
      summary.p95Ms <= report.method.acceptance.boundedWriteP95MaximumMs),
  ) &&
  report.browsers.every((browser) =>
    browser.rounds.every((round) =>
      round.warmups.every((sample) => sample.success) &&
      round.io.readwriteTransactions === sampleCount &&
      round.io.puts === sampleCount &&
      round.io.scans === (round.policy === "bounded" ? sampleCount : 0),
    ) &&
    browser.growth.every((round) => round.samples.every((sample) => sample.success)),
  );
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
if (chart) {
  await mkdir(path.dirname(chart), { recursive: true });
  await writeFile(chart, renderChart(report));
}
console.table(report.summaries.map((summary) => ({
  ...summary,
  p50Ms: Number(summary.p50Ms.toFixed(4)),
  p95Ms: Number(summary.p95Ms.toFixed(4)),
})));
console.log(`Acceptance gate: ${report.accepted ? "PASS" : "FAIL"}`);
process.exitCode = report.accepted ? 0 : 1;

async function runCase(page, options) {
  return page.evaluate(async (options) => {
    const { IndexedDbObjectCache } = await import("/src/browser/cache.ts");
    const namespace = "benchmark";
    const databaseName = `thimbledb-cache-benchmark-${crypto.randomUUID()}`;
    const payload = { text: "x".repeat(options.payloadTextBytes) };
    const makeEntry = (key, sequence) => ({
      key,
      etag: `etag-${sequence}`,
      value: payload,
      cachedAt: sequence,
      checkedAt: sequence,
      immutable: true,
    });
    const seed = new IndexedDbObjectCache(namespace, databaseName);
    for (let index = 0; index < options.capacity; index += 1) {
      await seed.set(makeEntry(`seed-${index}`, index));
    }
    seed.close();
    const cache = new IndexedDbObjectCache(
      namespace,
      databaseName,
      options.limits ?? undefined,
    );
    const samples = [];
    const warmups = [];
    const io = { readwriteTransactions: 0, puts: 0, deletes: 0, scans: 0 };
    const transaction = IDBDatabase.prototype.transaction;
    const put = IDBObjectStore.prototype.put;
    const remove = IDBObjectStore.prototype.delete;
    const getAll = IDBIndex.prototype.getAll;
    let measuring = false;
    IDBDatabase.prototype.transaction = function (...args) {
      if (measuring && this.name === databaseName && args[1] === "readwrite") {
        io.readwriteTransactions += 1;
      }
      return Reflect.apply(transaction, this, args);
    };
    IDBObjectStore.prototype.put = function (...args) {
      if (measuring && this.transaction.db.name === databaseName) io.puts += 1;
      return Reflect.apply(put, this, args);
    };
    IDBObjectStore.prototype.delete = function (...args) {
      if (measuring && this.transaction.db.name === databaseName) io.deletes += 1;
      return Reflect.apply(remove, this, args);
    };
    IDBIndex.prototype.getAll = function (...args) {
      if (measuring && this.objectStore.transaction.db.name === databaseName) {
        io.scans += 1;
      }
      return Reflect.apply(getAll, this, args);
    };
    try {
      for (let index = 0; index < options.warmupCount + options.sampleCount; index += 1) {
        measuring = index >= options.warmupCount;
        if (index === options.warmupCount) cache.resetMetrics();
        const start = performance.now();
        let errorName;
        try {
          await cache.set(makeEntry(`new-${index}`, options.capacity + index));
        } catch (error) {
          errorName = error instanceof Error ? error.name : "UnknownError";
        }
        const sample = {
          durationMs: performance.now() - start,
          success: errorName === undefined,
          ...(errorName ? { errorName } : {}),
        };
        (measuring ? samples : warmups).push(sample);
      }
    } finally {
      IDBDatabase.prototype.transaction = transaction;
      IDBObjectStore.prototype.put = put;
      IDBObjectStore.prototype.delete = remove;
      IDBIndex.prototype.getAll = getAll;
    }
    let database;
    try {
      database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, 2);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const read = database.transaction(["objects", "keys"], "readonly");
      const objects = read.objectStore("objects").getAll();
      const keys = read.objectStore("keys").getAllKeys();
      await new Promise((resolve, reject) => {
        read.oncomplete = resolve;
        read.onabort = () => reject(read.error);
      });
      const encoder = new TextEncoder();
      const accountedBytes = objects.result.reduce((total, entry) =>
        total + entry.ciphertext.byteLength + entry.iv.byteLength + 48 +
        [entry.key, entry.etag, entry.cacheKey, entry.namespace].reduce(
          (sum, text) => sum + encoder.encode(text).byteLength,
          0,
        ), 0);
      const latestKey = `new-${options.warmupCount + options.sampleCount - 1}`;
      const latest = await cache.get(latestKey);
      if (
        keys.result.length !== 1 ||
        objects.result.some((entry) => "value" in entry) ||
        JSON.stringify(latest?.value) !== JSON.stringify(payload) ||
        (options.limits &&
          (objects.result.length > options.limits.maxEntries ||
            accountedBytes > options.limits.maxBytes))
      ) {
        throw new Error("Persisted cache qualification failed");
      }
      return {
        ...options,
        samples,
        warmups,
        io,
        metrics: cache.metrics(),
        storedEntries: objects.result.length,
        accountedBytes,
        ciphertextBytes: objects.result.reduce(
          (total, entry) => total + entry.ciphertext.byteLength,
          0,
        ),
        latestValueVerified: true,
        deviceKeyCount: keys.result.length,
      };
    } finally {
      database?.close();
      cache.close();
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(databaseName);
        request.onsuccess = resolve;
        request.onerror = () => reject(request.error);
      });
    }
  }, options);
}

function percentile(samples, fraction) {
  const sorted = [...samples].sort((first, second) => first - second);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null;
}

function positiveInteger(value, name) {
  const number = Number(value);
  assert.ok(Number.isSafeInteger(number) && number > 0, `${name} must be positive`);
  return number;
}

function outputPath(value, extension) {
  assert.ok(value, `Specify an output ${extension} path`);
  const absolute = path.resolve(root, value);
  const relative = path.relative(root, absolute);
  assert.ok(
    relative !== ".." && !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative) && path.extname(absolute) === extension,
    "Output must be inside the repository with the expected extension",
  );
  return absolute;
}

async function hashes() {
  const result = {};
  for (const file of sourceFiles) {
    const source = (await readFile(path.join(root, file), "utf8")).replaceAll("\r\n", "\n");
    result[file.replaceAll("\\", "/")] = createHash("sha256").update(source).digest("hex");
  }
  return result;
}

function renderChart(report) {
  const rows = report.summaries.filter((summary) => summary.capacity === 512);
  const maximum = Math.max(...rows.map((row) => row.p95Ms), 1);
  const bars = rows.map((row, index) => {
    const y = 85 + index * 42;
    const width = row.p95Ms / maximum * 400;
    return `<text x="20" y="${y + 17}">${row.browser} ${row.policy}</text>
<rect x="195" y="${y}" width="${width.toFixed(2)}" height="24" fill="${row.policy === "bounded" ? "#0f766e" : "#64748b"}"/>
<text x="${(205 + width).toFixed(2)}" y="${y + 17}">${row.p95Ms.toFixed(4)} ms</text>`;
  }).join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="390" viewBox="0 0 760 390" role="img" aria-labelledby="title description">
<title id="title">Persistent browser-cache write p95 from 512 initial entries</title>
<desc id="description">Optional namespace limits add an indexed scan and eviction. Local shared-host measurements exclude network requests and are not an application latency comparison.</desc>
<rect width="760" height="390" fill="#ffffff"/>
<g font-family="system-ui, sans-serif" font-size="14" fill="#172033">
<text x="20" y="30" font-size="18">Persistent browser-cache write p95</text>
<text x="20" y="55">512 initial entries, 2 KiB text payload, ${report.method.samplesPerRound * report.method.repeats} samples per bar</text>
${bars}
<text x="20" y="365">Lower is faster. Raw samples and source hashes are retained with the benchmark.</text>
</g>
</svg>
`;
}
