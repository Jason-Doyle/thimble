import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { build } from "esbuild";
import { ThimbleClient } from "../../src/browser/client.js";
import { MemoryObjectCache, TieredObjectCache, type CachedJsonObject } from "../../src/browser/cache.js";
import { EnvelopeJsonObjectReader, HttpByteObjectReader } from "../../src/browser/remote-reader.js";
import { encodeEnvelope } from "../../src/envelope.js";
import { createHeadFixture } from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "Provide --output with a new JSON filename");
const output = path.resolve(values.output);
assert.equal(path.dirname(output), path.join(here, "results"), "Use this experiment's results directory");
assert.equal(path.extname(output), ".json");
const stem = output.slice(0, -5);
for (const file of [output, `${stem}-trials.csv`, `${stem}-failures.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolBytes = (await readFile(path.join(here, "protocol.json"), "utf8")).replace(/\r\n/g, "\n");
const protocol = JSON.parse(protocolBytes);
const sourceCommit = git("rev-parse", "HEAD").toString("utf8").trim();
assert.deepEqual(git("diff", "--name-only", protocol.baseline, "--", "src").toString("utf8").trim().split(/\r?\n/),
  ["src/browser/client.ts"]);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString("utf8").split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "run.ts", "tsconfig.json", "baseline-vitest.config.ts"]
    .map((file) => `benchmarks/monotonic-head-publication/${file}`),
  "benchmarks/read-bundle-coalescing/fixtures.ts",
  "tests/browser-head-publication.test.ts",
  "tests/e2e/head-publication.spec.ts",
])].sort();
async function inventory() {
  return Promise.all(inputs.map(async (file) => ({
    path: file, sha256: sha((await readFile(path.join(root, ...file.split("/")), "utf8")).replace(/\r\n/g, "\n")),
  })));
}
const source = await inventory();
for (const file of source) {
  assert.equal(sha(git("show", `${sourceCommit}:${file.path}`).toString("utf8").replace(/\r\n/g, "\n")), file.sha256,
    `Uncommitted experiment input: ${file.path}`);
}
const baselineSource = git("show", `${protocol.baseline}:src/browser/client.ts`).toString("utf8");
const baselineBuild = await build({
  stdin: { contents: baselineSource, resolveDir: path.join(root, "src", "browser"), sourcefile: "client.ts", loader: "ts" },
  bundle: true, format: "esm", platform: "node", target: "node22", write: false, logLevel: "silent",
  plugins: [{
    name: "shared-unchanged-dependencies",
    setup(builder) {
      builder.onResolve({ filter: /^\./ }, (args) => ({
        path: pathToFileURL(path.resolve(args.resolveDir, args.path.replace(/\.js$/, ".ts"))).href,
        external: true,
      }));
    },
  }],
});
const baseline = await import(`data:text/javascript;base64,${Buffer.from(baselineBuild.outputFiles[0]!.contents).toString("base64")}`) as
  { ThimbleClient: typeof ThimbleClient };
assert.ok(typeof navigator === "undefined" || !navigator.locks, "Run this matrix without Web Locks; native browsers qualify locks separately");
const fixtures = { trie: await createHeadFixture("trie"), snapshot: await createHeadFixture("snapshot") };
type Fixture = typeof fixtures.trie;
type Head = Fixture["versions"][number]["head"];
type Summary = ReturnType<typeof summary>;
type RequestRecord = { key: string; ifNoneMatch: string | null; status: number; bytes: number };
type Row = {
  layout: "trie" | "snapshot"; policy: "content" | "locations"; schedule: string; replicate: number;
  arm: "baseline" | "candidate"; expected: { document: unknown; head: Summary };
  actualDocument: unknown; beforeResponse: Summary; afterRead: Summary; finalHead: Summary;
  requests: RequestRecord[]; metrics: ReturnType<ThimbleClient["metrics"]> | null; headLookups: number;
  metricsMatch: boolean; correct: boolean; deviations: string[]; elapsedMs: number; error: string | null;
};
type Transport = {
  fixture: Fixture; head: Head; status: 200 | 304; received: ReturnType<typeof deferred>;
  release: ReturnType<typeof deferred>; requests: RequestRecord[]; errors: string[];
};
let active: Transport | undefined;
let totalRequests = 0;
const server = createServer(async (request, response) => {
  if (request.url === "/health") { response.end("ready"); return; }
  const trial = active;
  try {
    assert.ok(trial, "No active trial");
    assert.equal(request.method, "GET");
    const url = new URL(request.url!, "http://127.0.0.1");
    assert.ok(url.pathname.startsWith("/p9-objects/"));
    const key = decodeURIComponent(url.pathname.slice("/p9-objects/".length));
    if (++totalRequests > protocol.limits.maximumHttpRequests) throw new Error("HTTP request cap exceeded");
    const record = { key, ifNoneMatch: request.headers["if-none-match"] ?? null, status: 0, bytes: 0 };
    trial.requests.push(record);
    let bytes: Uint8Array;
    let etag: string;
    if (key === trial.head.key) {
      trial.received.resolve();
      await trial.release.promise;
      etag = `"${trial.head.etag}"`;
      if (trial.status === 304) {
        assert.equal(record.ifNoneMatch, etag, "A 304 must validate the requested representation");
        record.status = 304;
        response.writeHead(304, { etag, "cache-control": "no-store" });
        response.end();
        return;
      }
      bytes = await encodeEnvelope(new TextEncoder().encode(JSON.stringify(trial.head.value)), { compression: "none" });
    } else {
      const object = await trial.fixture.store.get(key);
      assert.ok(object, `Missing immutable fixture: ${key}`);
      etag = `"${object.etag}"`;
      bytes = await encodeEnvelope(object.bytes, { compression: "none" });
    }
    record.status = 200;
    record.bytes = bytes.byteLength;
    response.writeHead(200, { etag, "cache-control": "no-store", "content-type": "application/octet-stream" });
    response.end(bytes);
  } catch (error) {
    trial?.errors.push(error instanceof Error ? error.message : String(error));
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string");
const origin = `http://127.0.0.1:${address.port}`;
assert.equal((await fetch(`${origin}/health`)).status, 200);
const startedAt = new Date().toISOString();
const deadline = performance.now() + protocol.limits.maximumRunMinutes * 60_000;
const boundedFetch: typeof fetch = (input, init) => {
  assert.equal(new URL(String(input)).origin, origin);
  return fetch(input, { ...init, signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, Math.floor(deadline - performance.now())))) });
};
const samples: Row[] = [];
let fatal: string | null = null;
let index = 0;
try {
  for (const layout of protocol.matrix.layouts as Array<"trie" | "snapshot">) {
    const fixture = fixtures[layout];
    const [old, latest, newer] = fixture.versions;
    for (const policy of protocol.matrix.cachePolicies as Array<"content" | "locations">) {
      for (const schedule of protocol.matrix.schedules as string[]) {
        for (let replicate = 1; replicate <= protocol.matrix.replicates; replicate += 1) {
          const order = index++ % 2 ? ["baseline", "candidate"] as const : ["candidate", "baseline"] as const;
          for (const arm of order) {
            assert.ok(performance.now() < deadline, "Local time cap exceeded");
            let now = 1_000;
            const realNow = Date.now;
            const memory = new MemoryObjectCache();
            const cache = new TieredObjectCache(memory, false, policy);
            let headLookups = 0;
            const get = cache.get.bind(cache);
            cache.get = async (key) => { if (key === old!.head.key) headLookups += 1; return get(key); };
            const incoming = schedule === "newer-200-after-write" ? newer! :
              schedule === "equal-200-after-write" ? latest! : old!;
            const responseHead = schedule === "equal-200-after-write"
              ? { ...incoming.head, etag: `equal-repacked-${incoming.head.etag}` } : incoming.head;
            const status = schedule.startsWith("cached-304") ? 304 : 200;
            const trial: Transport = {
              fixture, head: responseHead, status, received: deferred(), release: deferred(), requests: [], errors: [],
            };
            active = trial;
            const Client = arm === "baseline" ? baseline.ThimbleClient : ThimbleClient;
            const client = new Client({
              cache, headTtlMs: 0, collectionLayouts: { notes: layout },
              scopeId: `p9-${samples.length}`, channelName: `p9-${samples.length}`,
              reader: new EnvelopeJsonObjectReader(new HttpByteObjectReader(`${origin}/p9-objects`, boundedFetch)),
            });
            const row: Row = {
              layout, policy, schedule, replicate, arm, expected: { document: null, head: null },
              actualDocument: null, beforeResponse: null, afterRead: null, finalHead: null,
              requests: trial.requests, metrics: null, headLookups: 0, metricsMatch: false, correct: false,
              deviations: [], elapsedMs: 0, error: null,
            };
            const began = performance.now();
            let settled: Promise<unknown> | undefined;
            Date.now = () => now;
            try {
              if (!schedule.startsWith("cold-")) await client.applyBundle(old!.bundle);
              const read = client.get("notes", "one");
              settled = Promise.allSettled([read]);
              const timeout = setTimeout(() => trial.received.resolve(), 5_000);
              try {
                await trial.received.promise;
                assert.equal(trial.requests.filter((item) => item.key === old!.head.key).length, 1, "HEAD request did not reach the fixture");
              } finally { clearTimeout(timeout); }
              if (schedule === "cold-200-before-write") {
                row.beforeResponse = summary(memory.get(old!.head.key));
                trial.release.resolve();
                row.actualDocument = await read;
                row.afterRead = summary(memory.get(old!.head.key));
                now = 2_000;
                await client.applyBundle(latest!.bundle);
                row.expected = { document: old!.document, head: expectedHead(latest!.head, 2_000) };
              } else {
                now = 2_000;
                if (schedule === "cached-304-after-validator-replacement") {
                  const entry = memory.get(old!.head.key)!;
                  await cache.set({ ...entry, etag: "replacement-validator", cachedAt: now, checkedAt: now });
                  row.expected = { document: old!.document, head: summary(memory.get(old!.head.key)) };
                } else {
                  await client.applyBundle(latest!.bundle);
                  row.expected = { document: latest!.document, head: expectedHead(latest!.head, 2_000) };
                }
                row.beforeResponse = summary(memory.get(old!.head.key));
                if (schedule === "newer-200-after-write" || schedule === "equal-200-after-write") {
                  row.expected = { document: incoming.document,
                    head: expectedHead({ ...responseHead, etag: `"${responseHead.etag}"` }, 3_000) };
                }
                now = 3_000;
                trial.release.resolve();
                row.actualDocument = await read;
                row.afterRead = summary(memory.get(old!.head.key));
              }
              assert.equal(trial.errors.length, 0, trial.errors.join("; "));
            } catch (error) {
              row.error = error instanceof Error ? error.message : String(error);
            } finally {
              trial.release.resolve();
              await settled;
              row.finalHead = summary(memory.get(old!.head.key));
              row.metrics = client.metrics();
              row.headLookups = headLookups;
              row.elapsedMs = performance.now() - began;
              Date.now = realNow;
              client.close();
              await cache.destroy();
              row.metricsMatch = row.metrics.remoteReads === row.requests.length &&
                row.metrics.remoteBytes === row.requests.reduce((sum, item) => sum + item.bytes, 0) &&
                row.metrics.notModified === row.requests.filter((item) => item.status === 304).length &&
                row.metrics.missing === 0 && row.metrics.bundleReads === 0;
              if (!isDeepStrictEqual(row.actualDocument, row.expected.document)) row.deviations.push("document");
              if (!isDeepStrictEqual(row.finalHead?.value, row.expected.head?.value)) row.deviations.push("head-value");
              if (row.finalHead?.etag !== row.expected.head?.etag) row.deviations.push("validator");
              if (row.finalHead?.checkedAt !== row.expected.head?.checkedAt ||
                  row.finalHead?.cachedAt !== row.expected.head?.cachedAt) row.deviations.push("freshness");
              row.correct = !row.error && row.deviations.length === 0 && row.metricsMatch;
              samples.push(row);
            }
            if (row.error) throw new Error(`Trial ${samples.length}: ${row.error}`);
          }
        }
      }
    }
  }
} catch (error) { fatal = error instanceof Error ? error.message : String(error); }
finally {
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
const sourceUnchanged = JSON.stringify(await inventory()) === JSON.stringify(source);
const baselineFails = new Set(["cold-200-after-write", "cached-304-after-write", "cached-304-after-validator-replacement"]);
const pairs = Array.from({ length: Math.floor(samples.length / 2) }, (_, pair) => {
  const rows = samples.slice(pair * 2, pair * 2 + 2);
  return { baseline: rows.find((row) => row.arm === "baseline")!, candidate: rows.find((row) => row.arm === "candidate")! };
});
const gates = {
  complete: samples.length === protocol.matrix.trialsPerArm * 2,
  sourceUnchanged,
  noUnexpectedErrors: !fatal && samples.every((row) => !row.error && row.metricsMatch),
  candidateCorrect: samples.filter((row) => row.arm === "candidate").every((row) => row.correct),
  baselineDiscriminates: samples.filter((row) => row.arm === "baseline").every((row) => row.correct !== baselineFails.has(row.schedule)),
  noExtraRequests: pairs.every((pair) => pair.candidate.requests.length <= pair.baseline.requests.length),
  boundedCacheLookup: pairs.every((pair) => pair.candidate.headLookups === pair.baseline.headLookups + 1),
};
const result = {
  schemaVersion: 1, kind: "local-monotonic-head-publication", startedAt, completedAt: new Date().toISOString(),
  protocolSha256: sha(protocolBytes), baseline: protocol.baseline, sourceCommit,
  sourceHashPolicy: "UTF-8 CRLF normalised to LF", source,
  baselineClientSourceSha256: sha(baselineSource.replace(/\r\n/g, "\n")),
  baselineCompilation: "Exact baseline client with shared unchanged dependencies; external file URLs preserve imported class identity",
  node: process.version, platform: process.platform, arch: process.arch, webLocks: false,
  fixtures: { documentsPerLayout: 1, generatedRevisions: [1, 2, 3], productionEngines: true,
    publicTdb1Envelopes: true, encryptedIndexedDb: false, logicalCacheTimes: [1_000, 2_000, 3_000] },
  limits: protocol.limits, totalRequests, fatal, gates,
  qualified: Object.values(gates).every(Boolean), samples,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const csv = ["layout,policy,schedule,replicate,baseline_correct,candidate_correct,baseline_requests,candidate_requests,baseline_head_lookups,candidate_head_lookups"];
for (const pair of pairs) {
  const a = pair.baseline, b = pair.candidate;
  csv.push([a.layout, a.policy, a.schedule, a.replicate, a.correct, b.correct,
    a.requests.length, b.requests.length, a.headLookups, b.headLookups].join(","));
}
await writeFile(`${stem}-trials.csv`, `${csv.join("\n")}\n`, { flag: "wx" });
const staleCounts = ["cold-200-after-write", "cached-304-after-write", "cached-304-after-validator-replacement"];
const graph = staleCounts.map((schedule, index) => {
  const baseline = samples.filter((row) => row.arm === "baseline" && row.schedule === schedule && !row.correct).length;
  const candidate = samples.filter((row) => row.arm === "candidate" && row.schedule === schedule && !row.correct).length;
  const y = 55 + index * 75;
  return `<text x="15" y="${y}">${["Delayed 200 after write", "Delayed 304 after write", "304 after validator replacement"][index]}</text>
<rect x="295" y="${y - 15}" width="${baseline * 20}" height="20" fill="#b45309"/><text x="${305 + baseline * 20}" y="${y}">${baseline}/12 baseline</text>
<rect x="295" y="${y + 10}" width="${candidate * 20}" height="20" fill="#0369a1"/><text x="${305 + candidate * 20}" y="${y + 25}">${candidate}/12 candidate</text>`;
}).join("\n");
await writeFile(`${stem}-failures.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="305" viewBox="0 0 720 305" role="img" aria-labelledby="title description">
<title id="title">Controlled HEAD publication failures</title><desc id="description">Incorrect trials among 12 per stale-response schedule and arm. Local correctness evidence, not a latency or throughput comparison.</desc>
<rect width="720" height="305" fill="white"/><g font-family="sans-serif" font-size="14" fill="#111827"><text x="15" y="24">Incorrect controlled trials (lower is better)</text>${graph}<text x="15" y="290">2 layouts x 2 cache policies x 3 replicates per schedule and arm</text></g></svg>\n`, { flag: "wx" });
console.log(JSON.stringify({ qualified: result.qualified, gates, samples: samples.length, totalRequests, fatal, rawSha256: sha(await readFile(output)) }));
if (!result.qualified) process.exitCode = 1;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function summary(entry: CachedJsonObject | null) {
  return entry ? { etag: entry.etag, value: entry.value, cachedAt: entry.cachedAt, checkedAt: entry.checkedAt } : null;
}

function expectedHead(head: Head, at: number): Summary {
  return { etag: head.etag, value: head.value, cachedAt: at, checkedAt: at };
}
