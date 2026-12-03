import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { build } from "esbuild";
import type { CachePolicy, JsonDocument } from "../../src/core.js";
import { MemoryObjectCache, TieredObjectCache } from "../../src/browser/cache.js";
import { ThimbleClient } from "../../src/browser/client.js";
import {
  EnvelopeJsonObjectReader, HttpByteObjectReader, HttpPointReadBundleReader,
} from "../../src/browser/remote-reader.js";
import { encodeEnvelope } from "../../src/envelope.js";
import { stableStringify } from "../../src/shared-utils.js";
import {
  collectionIndexes, createOwnershipFixture, indexQuery, scanQuery,
  type Layout, type NestedValue,
} from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");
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
const protocolText = (await readFile(path.join(here, "protocol.json"), "utf8")).replace(/\r\n/g, "\n");
const protocol = JSON.parse(protocolText);
const sourceCommit = git("rev-parse", "HEAD").toString("utf8").trim();
assert.deepEqual(
  git("diff", "--name-only", protocol.baseline, "--", "src").toString("utf8").trim().split(/\r?\n/),
  ["src/browser/client.ts"],
);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString("utf8").split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "run.ts", "tsconfig.json", "baseline-vitest.config.ts"]
    .map((file) => `benchmarks/caller-owned-read-results/${file}`),
  "benchmarks/read-bundle-coalescing/fixtures.ts",
  "tests/browser-read-ownership.test.ts", "tests/e2e/read-ownership.spec.ts",
  "vitest.config.ts", "playwright.config.ts",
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
assert.ok(typeof navigator === "undefined" || !navigator.locks, "Run without Web Locks; native browsers qualify locks separately");
type Operation = "get" | "scan" | "query" | "point-query" | "index-query" |
  "projected-query" | "covering-query" | "sibling-get" | "deleted-get" | "missing-get";
const scenarios: Record<string, Operation[]> = {
  "get/get": ["get", "get"],
  "get/scan": ["get", "scan"],
  "scan/scan": ["scan", "scan"],
  "query/query": ["query", "query"],
  "get/point-query": ["get", "point-query"],
  "index-query/index-query": ["index-query", "index-query"],
  "get/get-late-cache-write": ["get", "get"],
  "projected-query/projected-query": ["projected-query", "projected-query"],
  "covering-query/covering-query": ["covering-query", "covering-query"],
  "bundle-get/bundle-get": ["get", "get"],
  "distinct-get": ["get", "sibling-get"],
  "missing-get": ["deleted-get", "missing-get"],
  "single-get": ["get"],
};
assert.deepEqual(Object.keys(scenarios), protocol.matrix.scenarios);
const defects = new Set(Object.keys(scenarios).slice(0, 7));
const fixtures = { trie: await createOwnershipFixture("trie"), snapshot: await createOwnershipFixture("snapshot") };
type Fixture = typeof fixtures.trie;
type Result = { documents: JsonDocument[]; plan: string; indexName: string | null; scannedDocuments: number | null };
type RequestRecord = { trialId: string; key: string; kind: "object" | "bundle"; phase: string; status: number; bytes: number };
type Copy = { category: string; id: string | null; bytes: number };
type Transport = {
  id: string; fixture: Fixture; requests: RequestRecord[]; phase: string; heldKey: string;
  entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; errors: string[];
};
type Row = {
  trialId: string; layout: Layout; policy: CachePolicy; scenario: string; replicate: number; arm: "baseline" | "candidate";
  expected: ReturnType<typeof observe>[]; onCompletion: ReturnType<typeof observe>[];
  afterMutation: ReturnType<typeof observe>[]; aliases: Array<{ id: string; document: boolean; nested: boolean }>;
  firstCompleted: number | null; mutationBeforeSecondCacheWrite: boolean;
  initialValuesMatch: boolean; independent: boolean; mutable: boolean; cacheRetained: boolean;
  copies: Copy[]; requests: RequestRecord[]; metrics: ReturnType<ThimbleClient["metrics"]> | null;
  metricsMatch: boolean; correct: boolean; elapsedMs: number; error: string | null;
};
const frames = new Map<string, { bytes: Buffer; etag: string }>();
const bundles = new Map<Layout, Buffer>();
for (const fixture of Object.values(fixtures)) {
  bundles.set(fixture.layout, Buffer.from(JSON.stringify(fixture.bundle)));
  for (const [key, object] of fixture.store.objects) {
    frames.set(key, {
      bytes: Buffer.from(await encodeEnvelope(object.bytes, { compression: "none" })),
      etag: `"${object.etag}"`,
    });
  }
}
let active: Transport | undefined;
let totalRequests = 0;
const transportViolations: Array<{ expected: string | null; received: string }> = [];
const server = createServer(async (request, response) => {
  if (request.url === "/health") { response.end("ready"); return; }
  const trial = active;
  try {
    const received = String(request.headers["x-p10-trial"] ?? "");
    if (!trial || received !== trial.id) {
      transportViolations.push({ expected: trial?.id ?? null, received });
    }
    assert.ok(trial, "No active trial");
    assert.equal(received, trial.id, "Late or mismatched trial request");
    assert.equal(request.method, "GET");
    assert.ok(++totalRequests <= protocol.limits.maximumHttpRequests, "HTTP request cap exceeded");
    const url = new URL(request.url!, "http://127.0.0.1");
    const bundle = url.pathname.startsWith("/p10-bundles/");
    assert.ok(bundle || url.pathname.startsWith("/p10-objects/"));
    const key = bundle ? "bundle" : decodeURIComponent(url.pathname.slice("/p10-objects/".length));
    const record: RequestRecord = { trialId: trial.id, key, kind: bundle ? "bundle" : "object", phase: trial.phase, status: 0, bytes: 0 };
    trial.requests.push(record);
    if (key === trial.heldKey) { trial.entered.resolve(); await trial.release.promise; }
    const frame = bundle ? { bytes: bundles.get(trial.fixture.layout)!, etag: '"bundle"' } : frames.get(key);
    assert.ok(frame, `Missing fixture: ${key}`);
    record.status = 200;
    record.bytes = frame.bytes.byteLength;
    response.writeHead(200, {
      etag: frame.etag, "cache-control": "no-store",
      "content-type": bundle ? "application/json" : "application/octet-stream",
    });
    response.end(frame.bytes);
  } catch (error) {
    trial?.errors.push(message(error));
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
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(5_000, Math.floor(deadline - performance.now()))));
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
};
const rows: Row[] = [];
let fatal: string | null = null;
let index = 0;
try {
  for (const layout of protocol.matrix.layouts as Layout[]) {
    for (const policy of protocol.matrix.cachePolicies as CachePolicy[]) {
      for (const scenario of protocol.matrix.scenarios as string[]) {
        for (let replicate = 1; replicate <= protocol.matrix.replicates; replicate += 1) {
          const order = index++ % 2 ? ["baseline", "candidate"] as const : ["candidate", "baseline"] as const;
          for (const arm of order) {
            assert.ok(performance.now() < deadline, "Local time cap exceeded");
            assert.ok(totalRequests < protocol.limits.maximumHttpRequests, "HTTP request cap reached");
            rows.push(await runTrial(layout, policy, scenario, replicate, arm));
            if (rows.length % 78 === 0) console.error(`Captured ${rows.length}/${protocol.matrix.trialsPerArm * 2} trials`);
          }
        }
      }
    }
  }
} catch (error) { fatal = message(error); }
finally {
  active?.release.resolve();
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
const sourceUnchanged = isDeepStrictEqual(await inventory(), source);
const pairs = rows.filter((row) => row.arm === "candidate").map((candidate) => {
  const control = rows.find((row) => row.arm === "baseline" && row.layout === candidate.layout &&
    row.policy === candidate.policy && row.scenario === candidate.scenario && row.replicate === candidate.replicate);
  const expectedCopies = scenarios[candidate.scenario]!.flatMap((operation) =>
    expected(fixtures[candidate.layout], operation).documents.filter((document) => typeof document.body === "string"));
  const documentCopies = candidate.copies.filter((copy) => copy.category === "document");
  return {
    layout: candidate.layout, policy: candidate.policy, scenario: candidate.scenario, replicate: candidate.replicate,
    transportEqual: Boolean(control && isDeepStrictEqual(transportSignature(candidate), transportSignature(control))),
    documentCopiesExact: isDeepStrictEqual(
      documentCopies.map((copy) => `${copy.id}:${copy.bytes}`).sort(),
      expectedCopies.map((document) => `${document.id}:${jsonBytes(document)}`).sort(),
    ),
    noRawPageCopies: !candidate.copies.some((copy) => copy.category === "raw-page"),
    preservedControlCopyVolume: !["bundle-get/bundle-get", "projected-query/projected-query", "covering-query/covering-query"]
      .includes(candidate.scenario) || Boolean(control && isDeepStrictEqual(copySignature(candidate), copySignature(control))),
  };
});
const summary = Object.keys(scenarios).map((scenario) => ({
  scenario,
  ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
    return [arm, { trials: selected.length, correct: selected.filter((row) => row.correct).length }];
  })),
}));
const complete = fatal === null && rows.length === protocol.matrix.trialsPerArm * 2 &&
  sourceUnchanged && transportViolations.length === 0;
const artifact = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  protocolSha256: sha(protocolText), baseline: protocol.baseline, baselineClientSha256: sha(baselineSource.replace(/\r\n/g, "\n")),
  sourceCommit, source, sourceUnchanged, environment: { node: process.version, platform: process.platform, arch: process.arch, webLocks: false },
  fixture: Object.values(fixtures).map((fixture) => ({
    layout: fixture.layout, targetId: fixture.target.id, siblingId: fixture.sibling.id,
    targetBytes: jsonBytes(fixture.target), siblingBytes: jsonBytes(fixture.sibling), pageBytes: fixture.pageBytes,
    targetKey: fixture.targetKey, indexKey: fixture.indexKey,
  })),
  complete, fatal, transportViolations, totalRequests, primaryRequests: rows.reduce((sum, row) => sum + primary(row).length, 0),
  copyMeasurement: "Successful structuredClone input calls and UTF-8 JSON bytes; excludes JSON measurement work and is not heap allocation or CPU measurement",
  documentFingerprints: "SHA-256 of stableStringify(document), independent of object property insertion order",
  summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(artifact, null, 2)}\n`, { flag: "wx" });
const headers = ["arm", "layout", "policy", "scenario", "replicate", "correct", "initialValuesMatch", "independent",
  "cacheRetained", "remoteReads", "remoteBytes", "documentCopies", "documentCopyBytes", "cacheCopies", "cacheCopyBytes", "error"];
const csv = rows.map((row) => [
  row.arm, row.layout, row.policy, row.scenario, row.replicate, row.correct, row.initialValuesMatch, row.independent,
  row.cacheRetained, row.metrics?.remoteReads ?? "", row.metrics?.remoteBytes ?? "",
  row.copies.filter((copy) => copy.category === "document").length,
  row.copies.filter((copy) => copy.category === "document").reduce((sum, copy) => sum + copy.bytes, 0),
  row.copies.filter((copy) => copy.category === "cache-entry").length,
  row.copies.filter((copy) => copy.category === "cache-entry").reduce((sum, copy) => sum + copy.bytes, 0), row.error ?? "",
].map((value) => `"${String(value).replaceAll('"', '""')}"`).join(","));
await writeFile(`${stem}-trials.csv`, `${headers.join(",")}\n${csv.join("\n")}\n`, { flag: "wx" });
await writeFile(`${stem}-failures.svg`, graph(), { flag: "wx" });
console.log(JSON.stringify({
  output: path.relative(root, output), complete, fatal, totalRequests,
  baselineCorrect: rows.filter((row) => row.arm === "baseline" && row.correct).length,
  candidateCorrect: rows.filter((row) => row.arm === "candidate" && row.correct).length,
  failedPairs: pairs.filter((pair) => !pair.transportEqual || !pair.documentCopiesExact || !pair.noRawPageCopies || !pair.preservedControlCopyVolume),
}, null, 2));
assert.ok(complete, "Capture is incomplete or source changed; retained partial evidence");
assert.ok(rows.filter((row) => row.arm === "candidate").every((row) => row.correct), "Candidate correctness gate failed");
assert.ok(rows.filter((row) => row.arm === "baseline").every((row) =>
  defects.has(row.scenario) ? !row.correct && !row.independent && row.error === null : row.correct), "Baseline qualification gate failed");
assert.ok(pairs.every((pair) => pair.transportEqual && pair.documentCopiesExact && pair.noRawPageCopies &&
  pair.preservedControlCopyVolume), "Transport or copy-volume gate failed");

async function runTrial(layout: Layout, policy: CachePolicy, scenario: string, replicate: number, arm: Row["arm"]): Promise<Row> {
  const fixture = fixtures[layout];
  const operations = scenarios[scenario]!;
  const bundle = scenario === "bundle-get/bundle-get";
  const covered = scenario === "covering-query/covering-query";
  const late = scenario === "get/get-late-cache-write";
  const arrivals = scenario === "index-query/index-query" ? 4 : operations.length;
  const cache = new TieredObjectCache(new MemoryObjectCache(), false, policy);
  const barriers = new Map<string, { count: number; ready: ReturnType<typeof deferred> }>();
  const get = cache.get.bind(cache);
  let gating = true;
  cache.get = async (key) => {
    const entry = await get(key);
    if (!gating || entry || key === fixture.head.key) return entry;
    let barrier = barriers.get(key);
    if (!barrier) { barrier = { count: 0, ready: deferred() }; barriers.set(key, barrier); }
    const count = key === fixture.indexKey ? Math.min(arrivals, 2) : arrivals;
    if (++barrier.count === count) barrier.ready.resolve();
    await barrier.ready.promise;
    return entry;
  };
  const writeEntered = deferred();
  const writeRelease = deferred();
  const set = cache.set.bind(cache);
  let writes = 0;
  cache.set = async (entry) => {
    if (late && entry.key === fixture.targetKey && ++writes === 2) {
      writeEntered.resolve(); await writeRelease.promise;
    }
    return set(entry);
  };
  const trial: Transport = {
    id: String(rows.length), fixture, requests: [], phase: "primary", heldKey: bundle ? "bundle" : covered ? fixture.indexKey : fixture.targetKey,
    entered: deferred(), release: deferred(), errors: [],
  };
  active = trial;
  const cancellation = new AbortController();
  const trialFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-p10-trial", trial.id);
    return boundedFetch(input, { ...init, headers, signal: cancellation.signal });
  };
  const Client = arm === "baseline" ? baseline.ThimbleClient : ThimbleClient;
  const client = new Client({
    cache, headTtlMs: 10_000, collectionLayouts: { notes: layout }, collectionIndexes,
    channelName: `p10-${rows.length}`,
    reader: new EnvelopeJsonObjectReader(new HttpByteObjectReader(`${origin}/p10-objects`, trialFetch)),
    ...(bundle ? { bundleReader: new HttpPointReadBundleReader(`${origin}/p10-bundles`, "p10", trialFetch) } : {}),
  });
  const row: Row = {
    trialId: trial.id, layout, policy, scenario, replicate, arm, expected: operations.map((operation) => observe(expected(fixture, operation))),
    onCompletion: [], afterMutation: [], aliases: [], firstCompleted: null, mutationBeforeSecondCacheWrite: false,
    initialValuesMatch: false, independent: false, mutable: false, cacheRetained: false,
    copies: [], requests: trial.requests, metrics: null, metricsMatch: false, correct: false, elapsedMs: 0, error: null,
  };
  const originalClone = globalThis.structuredClone;
  globalThis.structuredClone = function<T>(value: T, options?: StructuredSerializeOptions): T {
    const cloned = originalClone(value, options);
    const record = isRecord(value);
    const category = record && "cachedAt" in value && "immutable" in value ? "cache-entry" :
      record && typeof value.id === "string" && typeof value.body === "string" ? "document" :
      record && typeof value.id === "string" && "nested" in value ? "index-projection" :
      record && value.marker === "p10-nested" ? "field" :
      record && ("documents" in value || "kind" in value || ("definition" in value && "entries" in value)) ? "raw-page" : "other";
    let bytes = 0;
    try { bytes = jsonBytes(value); } catch { /* Non-JSON platform inputs are outside the logical-byte measure. */ }
    row.copies.push({ category, id: record && typeof value.id === "string" ? value.id : null, bytes });
    return cloned;
  };
  const began = performance.now();
  const matches: boolean[] = [];
  const pending = operations.map((operation, position) => invoke(client, fixture, operation).then((result) => {
    row.onCompletion[position] = observe(result);
    matches[position] = isDeepStrictEqual(result, expected(fixture, operation));
    if (row.firstCompleted === null) row.firstCompleted = position;
    return result;
  }));
  const settled = Promise.allSettled(pending);
  let verification: Promise<JsonDocument | null> | undefined;
  try {
    await bounded(trial.entered.promise, "Immutable transport did not reach its gate");
    trial.release.resolve();
    let mutated = 0;
    if (late) {
      await bounded(writeEntered.promise, "Second cache write did not reach its gate");
      const first = await bounded(Promise.race(pending.map(async (read, position) => ({ result: await read, position }))),
        "Earlier caller did not complete");
      first.result.documents.forEach(mutate);
      mutated = first.position;
      row.mutationBeforeSecondCacheWrite = true;
      writeRelease.resolve();
    }
    const results = await bounded(Promise.all(pending), "Public reads did not complete");
    globalThis.structuredClone = originalClone;
    row.initialValuesMatch = matches.filter(Boolean).length === operations.length;
    for (let left = 0; left < results.length; left += 1) {
      for (let right = left + 1; right < results.length; right += 1) {
        for (const document of results[left]!.documents) {
          const other = results[right]!.documents.find((value) => value.id === document.id);
          if (other) row.aliases.push({ id: document.id, document: document === other, nested: document.nested === other.nested });
        }
      }
    }
    if (!late) results[mutated]!.documents.forEach(mutate);
    row.mutable = results[mutated]!.documents.every((document) => document.localOnly === true);
    row.afterMutation = results.map(observe);
    row.independent = results.every((result, position) =>
      position === mutated || isDeepStrictEqual(result, expected(fixture, operations[position]!))) &&
      row.aliases.every((alias) => !alias.document && !alias.nested);
    row.metrics = client.metrics();
    const requests = primary(row);
    row.metricsMatch = row.metrics.remoteReads === requests.length &&
      row.metrics.remoteBytes === requests.reduce((sum, request) => sum + request.bytes, 0) &&
      row.metrics.bundleReads === requests.filter((request) => request.kind === "bundle").length &&
      row.metrics.bundleBytes === requests.filter((request) => request.kind === "bundle").reduce((sum, request) => sum + request.bytes, 0);
    trial.phase = "verification";
    gating = false;
    verification = client.get("notes", fixture.target.id);
    row.cacheRetained = isDeepStrictEqual(await bounded(verification, "Verification read stalled"), fixture.target);
    assert.equal(trial.errors.length, 0, trial.errors.join("; "));
    row.correct = row.initialValuesMatch && row.independent && row.mutable && row.cacheRetained && row.metricsMatch;
  } catch (error) { row.error = message(error); }
  finally {
    globalThis.structuredClone = originalClone;
    gating = false;
    trial.release.resolve(); writeRelease.resolve();
    for (const barrier of barriers.values()) barrier.ready.resolve();
    cancellation.abort();
    try { await bounded(Promise.allSettled([settled, ...(verification ? [verification] : [])]), "Pending reads did not drain"); }
    catch (error) { row.error = [row.error, message(error)].filter(Boolean).join("; "); row.correct = false; }
    client.close();
    await cache.destroy();
    active = undefined;
    row.elapsedMs = performance.now() - began;
  }
  return row;
}

async function invoke(client: ThimbleClient, fixture: Fixture, operation: Operation): Promise<Result> {
  if (operation === "scan") {
    return { documents: await client.scan("notes"), plan: "direct-scan", indexName: null, scannedDocuments: null };
  }
  if (["get", "sibling-get", "deleted-get", "missing-get"].includes(operation)) {
    const id = operation === "sibling-get" ? fixture.sibling.id : operation === "deleted-get" ? fixture.deletedId :
      operation === "missing-get" ? fixture.missingId : fixture.target.id;
    const document = await client.get("notes", id);
    return { documents: document ? [document] : [], plan: "direct-get", indexName: null, scannedDocuments: null };
  }
  return client.queryDocuments<JsonDocument>("notes", operation === "point-query"
    ? { version: 1, where: { field: "id", operator: "eq", value: fixture.target.id } }
    : operation === "index-query" || operation === "covering-query" ? indexQuery : scanQuery,
  operation === "projected-query" || operation === "covering-query" ? ["nested"] : undefined);
}
function expected(fixture: Fixture, operation: Operation): Result {
  const direct = ["get", "sibling-get", "deleted-get", "missing-get"].includes(operation);
  const projected = operation === "projected-query" || operation === "covering-query";
  return {
    documents: operation === "scan" ? [...fixture.documents].sort((a, b) => a.id.localeCompare(b.id)) :
      operation === "deleted-get" || operation === "missing-get" ? [] :
      operation === "sibling-get" ? [fixture.sibling] :
      projected ? [{ id: fixture.target.id, nested: fixture.target.nested! }] : [fixture.target],
    plan: direct ? "direct-get" : operation === "scan" ? "direct-scan" :
      operation === "point-query" ? "point" :
      operation === "index-query" || operation === "covering-query" ? "index" : "scan",
    indexName: operation === "index-query" || operation === "covering-query" ? "byStatus" : null,
    scannedDocuments: direct || operation === "scan" ? null : operation === "point-query" ? 1 : 2,
  };
}
function observe(result: Result) {
  return {
    ...result,
    documents: result.documents.map((document) => ({
      id: document.id, sha256: sha(stableStringify(document)), bytes: jsonBytes(document),
      fields: Object.keys(document).sort(), titleJson: JSON.stringify(document.title ?? null),
      nestedJson: JSON.stringify(document.nested ?? null), tagsJson: JSON.stringify(document.tags ?? null),
    })),
  };
}
function mutate(document: JsonDocument) {
  document.title = "Local edit";
  document.localOnly = true;
  const nested = document.nested as NestedValue;
  nested.preferences.theme = "Local theme";
  nested.preferences.flags.push(false);
  if (Array.isArray(document.tags)) document.tags.push("Local tag");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}
async function bounded<T>(pending: Promise<T>, description: string): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}
function primary(row: Row) { return row.requests.filter((request) => request.phase === "primary"); }
function transportSignature(row: Row) {
  return primary(row).map(({ key, kind, status, bytes }) => `${kind}:${key}:${status}:${bytes}`).sort();
}
function copySignature(row: Row) {
  return row.copies.map(({ category, id, bytes }) => `${category}:${id}:${bytes}`).sort();
}
function message(error: unknown) { return error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
function graph() {
  const bars = Object.keys(scenarios).map((scenario, position) => {
    const y = 90 + position * 48;
    const values = ["baseline", "candidate"].map((arm) => {
      const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
      return { total: selected.length, failures: selected.filter((row) => !row.correct).length };
    });
    return `<text x="20" y="${y + 10}">${scenario}</text>` + values.map((value, arm) =>
      `<rect x="300" y="${y + arm * 17 - 4}" width="${value.failures * 23}" height="12" fill="${arm ? "#166534" : "#b34430"}"/>` +
      `<text x="${310 + value.failures * 23}" y="${y + arm * 17 + 7}">${value.failures}/${value.total}</text>`).join("");
  }).join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="760" viewBox="0 0 900 760" role="img" aria-labelledby="title description">
<title id="title">P10 incorrect trials by scenario</title><desc id="description">Incorrect baseline and candidate trials; eighteen trials per arm and scenario. Lower is better. Raw JSON is the source of truth.</desc>
<rect width="900" height="760" fill="white"/><g font-family="sans-serif" font-size="13" fill="#17212b">
<text x="20" y="28" font-size="20">Incorrect trials by scenario (lower is better)</text>
<text x="20" y="52" fill="#b34430">Baseline: upper bar</text><text x="210" y="52" fill="#166534">Candidate: lower bar</text>
${bars}
<text x="20" y="740">Controlled local correctness trials; no latency or heap-allocation inference.</text></g></svg>\n`;
}
