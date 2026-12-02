import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import { ThimbleClient } from "../../src/browser/client.js";
import { MemoryObjectCache, TieredObjectCache } from "../../src/browser/cache.js";
import { HttpPointReadBundleReader } from "../../src/browser/remote-reader.js";
import { readPointBundle } from "../../src/read-bundle.js";
import { createFixtures } from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const { values } = parseArgs({ options: { output: { type: "string" } } });
if (!values.output) throw new Error("Provide --output with a new JSON filename");
const output = path.resolve(values.output);
if (path.dirname(output) !== path.join(here, "results")) throw new Error("Write captures into this experiment's results directory");
const stem = output.slice(0, -path.extname(output).length);
for (const file of [output, `${stem}-cells.csv`, `${stem}-requests.svg`]) {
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
  "benchmarks/read-bundle-coalescing/protocol.json",
  "benchmarks/read-bundle-coalescing/fixtures.ts",
  "benchmarks/read-bundle-coalescing/run.ts",
  "benchmarks/read-bundle-coalescing/tsconfig.json",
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
});
const baselineBytes = baselineBuild.outputFiles[0]!.contents;
const baseline = await import(`data:text/javascript;base64,${Buffer.from(baselineBytes).toString("base64")}`) as
  { ThimbleClient: typeof ThimbleClient };
const fixtures = {
  trie: await createFixtures("trie"),
  snapshot: await createFixtures("snapshot"),
};
type Row = {
  layout: "trie" | "snapshot"; policy: "content" | "locations"; workload: string;
  concurrency: number; replicate: number; wave: number; warmup: boolean; arm: string;
  requests: number; bytes: number; storageReads: number; elapsedMs: number;
  metricsMatch: boolean; correct: boolean; error?: string;
};
type Cell = Pick<Row, "layout" | "policy" | "workload" | "concurrency" | "replicate" | "wave"> & {
  baselineRequests: number; candidateRequests: number;
  baselineBytes: number; candidateBytes: number;
  baselineStorageReads: number; candidateStorageReads: number;
};
const samples: Row[] = [];
let current = fixtures.trie;
let requests = 0, bytes = 0, totalRequests = 0;
const server = createServer(async (request, response) => {
  if (request.url === "/health") { response.end("ready"); return; }
  try {
    const parts = new URL(request.url!, "http://127.0.0.1").pathname.split("/").filter(Boolean).map(decodeURIComponent);
    assert.equal(request.method, "GET");
    assert.deepEqual(parts.slice(0, 3), ["p8", "scope-p8", "notes"]);
    assert.equal(parts.length, 4);
    if (++totalRequests > protocol.limits.maximumHttpRequests) throw new Error("HTTP request cap exceeded");
    requests += 1;
    const body = JSON.stringify(await readPointBundle(current.engine, "notes", parts[3]!));
    bytes += Buffer.byteLength(body);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(body);
  } catch {
    response.writeHead(500, { "content-type": "application/json" });
    response.end('{"error":"local-fixture-request-failed"}');
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string");
const origin = `http://127.0.0.1:${address.port}`;
assert.equal((await fetch(`${origin}/health`)).status, 200);
const startedAt = new Date().toISOString();
const deadline = Date.now() + protocol.limits.maximumRunMinutes * 60_000;
const boundedFetch: typeof fetch = (input, init) => {
  assert.equal(new URL(String(input)).origin, origin);
  return fetch(input, { ...init, signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now()))) });
};
let fatal: string | null = null;
let caseIndex = 0;
try {
  for (const [layout, fixture] of Object.entries(fixtures) as Array<["trie" | "snapshot", typeof current]>) {
    current = fixture;
    for (const policy of protocol.matrix.cachePolicies as Array<"content" | "locations">) {
      for (const workload of protocol.matrix.workloads as string[]) {
        for (const concurrency of protocol.matrix.concurrency as number[]) {
          for (let replicate = 1; replicate <= protocol.matrix.replicates; replicate += 1) {
            const waves = protocol.matrix.warmupWavesPerCasePerArm + protocol.matrix.measuredWavesPerCasePerArm;
            for (let wave = 0; wave < waves; wave += 1) {
              const order = (caseIndex + replicate + wave) % 2 ? ["baseline", "candidate"] : ["candidate", "baseline"];
              for (const arm of order) {
                if (Date.now() >= deadline) throw new Error("Local experiment time cap exceeded");
                const Client = arm === "baseline" ? baseline.ThimbleClient : ThimbleClient;
                const cache = new TieredObjectCache(new MemoryObjectCache(), false, policy);
                const client = new Client({
                  cache, bundleReader: new HttpPointReadBundleReader(`${origin}/p8`, "scope-p8", boundedFetch),
                  reader: { async get() { throw new Error("Unexpected object fallback"); } },
                  headTtlMs: 60_000, collectionLayouts: { notes: layout },
                  scopeId: `p8:${samples.length}`, channelName: `p8:${samples.length}`,
                });
                requests = 0; bytes = 0; fixture.store.reads = 0;
                const began = performance.now();
                const row: Row = {
                  layout, policy, workload, concurrency, replicate, wave,
                  warmup: wave < protocol.matrix.warmupWavesPerCasePerArm, arm,
                  requests: 0, bytes: 0, storageReads: 0, elapsedMs: 0, metricsMatch: false, correct: false,
                };
                try {
                  const ids = Array.from({ length: concurrency }, (_, index) =>
                    `document-${workload === "same-document" ? 0 : index}`);
                  const outcomes = await Promise.allSettled(ids.map((id) => client.get("notes", id)));
                  row.elapsedMs = performance.now() - began;
                  const documents = outcomes.map((outcome) => {
                    if (outcome.status === "rejected") throw outcome.reason;
                    return outcome.value;
                  });
                  documents.forEach((document, index) => assert.deepEqual(document, fixture.documents.get(ids[index]!)));
                  if (concurrency > 1 && workload === "same-document") assert.notEqual(documents[0], documents[1]);
                  row.correct = true;
                  const metrics = client.metrics();
                  row.metricsMatch = metrics.bundleReads === requests && metrics.remoteReads === requests &&
                    metrics.bundleBytes === bytes && metrics.remoteBytes === bytes && metrics.bundleFallbacks === 0;
                } catch (error) { row.error = error instanceof Error ? error.message : "Unknown capture failure"; }
                finally {
                  row.requests = requests; row.bytes = bytes; row.storageReads = fixture.store.reads;
                  if (!row.elapsedMs) row.elapsedMs = performance.now() - began;
                  client.close(); await cache.destroy(); samples.push(row);
                }
                caseIndex += 1;
              }
            }
          }
        }
      }
    }
  }
} catch (error) { fatal = error instanceof Error ? error.message : "Unknown campaign failure"; }
finally {
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
const sourceUnchanged = JSON.stringify(await inventory()) === JSON.stringify(source);
const measured = samples.filter((row) => !row.warmup);
const countGates = samples.every((row) =>
  row.requests === (row.arm === "candidate" && row.workload === "same-document" ? 1 : row.concurrency));
const expectedWaves = 2 * 2 * 3 * 2 * 3 * (2 + 5) * 2;
const cells: Cell[] = [];
for (let index = 0; index < measured.length; index += 2) {
  const pair = measured.slice(index, index + 2);
  const off = pair.find((row) => row.arm === "baseline")!;
  const on = pair.find((row) => row.arm === "candidate")!;
  if (off && on) cells.push({ layout: off.layout, policy: off.policy, workload: off.workload,
    concurrency: off.concurrency, replicate: off.replicate, wave: off.wave,
    baselineRequests: off.requests, candidateRequests: on.requests,
    baselineBytes: off.bytes, candidateBytes: on.bytes,
    baselineStorageReads: off.storageReads, candidateStorageReads: on.storageReads });
}
const byteGates = cells.every((cell) => cell.candidateBytes ===
  (cell.workload === "same-document" ? cell.baselineBytes / cell.concurrency : cell.baselineBytes));
const qualified = !fatal && sourceUnchanged && samples.length === expectedWaves && countGates && byteGates &&
  samples.every((row) => row.correct && row.metricsMatch);
const result = {
  schemaVersion: 1, kind: "local-read-bundle-coalescing", startedAt, completedAt: new Date().toISOString(),
  protocolSha256: sha(protocolBytes), baseline: protocol.baseline, sourceCommit,
  sourceHashPolicy: "UTF-8 CRLF normalised to LF", source, baselineClientSourceSha256: sha(baselineSource.replace(/\r\n/g, "\n")),
  baselineBundleSha256: sha(baselineBytes), node: process.version, platform: process.platform, arch: process.arch,
  fixtures: { documentsPerLayout: 32, productionEngines: true, syntheticPlaintextFixtureStore: true },
  transport: "Actual loopback HTTP; no production authority/authentication, encryption or provider latency qualification",
  limits: protocol.limits, totalRequests, fatal, sourceUnchanged, expectedWaves,
  gates: { completeCoverage: samples.length === expectedWaves, countGates, byteGates,
    correctResults: samples.every((row) => row.correct), metricsMatch: samples.every((row) => row.metricsMatch) },
  qualified, samples,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
const columns = Object.keys(cells[0] ?? {});
await writeFile(`${stem}-cells.csv`, [columns.join(","), ...cells.map((cell) =>
  columns.map((column) => cell[column as keyof typeof cell]).join(","))].join("\n") + "\n", { flag: "wx" });
const bars = [...new Set(cells.filter((cell) => cell.workload === "same-document").map((cell) => cell.concurrency))]
  .sort((a, b) => a - b).map((concurrency) => {
    const cell = cells.find((cell) => cell.workload === "same-document" && cell.concurrency === concurrency)!;
    return { concurrency, baseline: cell.baselineRequests, candidate: cell.candidateRequests };
  });
const graph = `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="300" viewBox="0 0 760 300">
<rect width="760" height="300" fill="white"/><g font-family="sans-serif" fill="#222">
<text x="20" y="30" font-size="18">Identical cold point reads: bundle HTTP requests per wave</text>
<text x="20" y="54" font-size="12">All measured layout/policy/replicate cases agree. Loopback request counts, not cloud latency.</text>
${bars.map((bar, i) => `<text x="20" y="${100 + i * 58}">${bar.concurrency} callers</text>
<rect x="125" y="${82 + i * 58}" width="${bar.baseline * 15}" height="15" fill="#2556a5"/>
<rect x="125" y="${99 + i * 58}" width="${bar.candidate * 15}" height="15" fill="#17803d"/>
<text x="${140 + bar.baseline * 15}" y="${94 + i * 58}">${bar.baseline}</text>
<text x="${140 + bar.candidate * 15}" y="${111 + i * 58}">${bar.candidate}</text>`).join("\n")}
<text x="125" y="282" font-size="12">Blue: exact main baseline. Green: candidate. Distinct documents retain one request per caller.</text>
</g></svg>\n`;
if (qualified) await writeFile(`${stem}-requests.svg`, graph, { flag: "wx" });
console.log(JSON.stringify({ qualified, samples: samples.length, measuredWaves: measured.length, totalRequests,
  gates: result.gates, rawSha256: sha(await readFile(output)) }));
if (!qualified) process.exitCode = 1;
