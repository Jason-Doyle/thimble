import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { PreconditionFailedError } from "../src/core.ts";
import { normalizeObjectKey } from "../src/store-utils.ts";
import { sha256 } from "../src/utils.ts";

const baselineCommit = "0e0c6035b96fc97d1721a9067e307756bf779638";
const keyCount = 8;
const { values } = parseArgs({
  options: {
    iterations: { type: "string", default: "200" },
    warmup: { type: "string", default: "32" },
    sizes: { type: "string", default: "1024,65536,1048576" },
    output: { type: "string" },
  },
});

// Reproduce the baseline read/hash/conditions/queue/mkdir/direct-write path;
// this is not a measurement of a second installed package version.
class PriorDirectWriteLocalObjectStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.queues = new Map();
  }

  async get(key) {
    const normalized = normalizeObjectKey(key);
    return this.withKeyLock(normalized, () => this.readUnlocked(normalized));
  }

  async readUnlocked(normalized) {
    const objectPath = this.resolveKey(normalized);
    try {
      const bytes = await readFile(objectPath);
      return { bytes, etag: sha256(bytes) };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  async put(key, bytes, conditions = {}) {
    const normalized = normalizeObjectKey(key);
    return this.withKeyLock(normalized, async () => {
      const current = await this.readUnlocked(normalized);
      if (conditions.ifNoneMatch && current !== null) {
        throw new PreconditionFailedError(`Object already exists: ${normalized}`);
      }
      if (conditions.ifMatch !== undefined && current?.etag !== conditions.ifMatch) {
        throw new PreconditionFailedError(`ETag does not match for ${normalized}`);
      }
      const objectPath = this.resolveKey(normalized);
      await mkdir(path.dirname(objectPath), { recursive: true });
      await writeFile(objectPath, bytes);
      return { etag: sha256(bytes) };
    });
  }

  resolveKey(key) {
    const normalized = normalizeObjectKey(key);
    const resolved = path.resolve(this.root, ...normalized.split("/"));
    if (!resolved.startsWith(`${this.root}${path.sep}`)) {
      throw new Error(`Object key escapes storage root: ${key}`);
    }
    return resolved;
  }

  async withKeyLock(key, operation) {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.queues.set(key, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release?.();
      if (this.queues.get(key) === queued) {
        this.queues.delete(key);
      }
    }
  }
}

async function main() {
  const iterations = positiveInteger(values.iterations, "iterations");
  const warmup = positiveInteger(values.warmup, "warmup");
  assert.ok(warmup >= keyCount, `warmup must be at least ${keyCount}`);
  const payloadSizesBytes = values.sizes.split(",").map((size) =>
    positiveInteger(size, "payload size"),
  );
  assert.ok(new Set(payloadSizesBytes).size === payloadSizesBytes.length);
  assert.ok(payloadSizesBytes.length > 1, "Use more than one payload size");
  if (values.output !== undefined) {
    const relative = path.relative(process.cwd(), path.resolve(values.output));
    assert.ok(
      !path.isAbsolute(values.output) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`),
      "output must be a relative path inside the working directory",
    );
  }

  const sourcePath = new URL("../src/stores.ts", import.meta.url);
  const candidateSourceSha256 = sha256(await readFile(sourcePath));
  const baselineSource = execFileSync(
    "git",
    ["show", `${baselineCommit}:src/stores.ts`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.match(baselineSource.toString("utf8"), /await writeFile\(objectPath, bytes\);/);
  const { LocalObjectStore } = await import("../src/stores.ts");
  assert.equal(sha256(await readFile(sourcePath)), candidateSourceSha256);
  const temporaryRoot = os.tmpdir();
  const relativeTemporaryRoot = path.relative(process.cwd(), temporaryRoot);
  const root = await mkdtemp(path.join(temporaryRoot, "thimbledb-local-object-replacement-"));
  let filesystem;
  const results = [];
  const scenarios = payloadSizesBytes.flatMap((payloadBytes) =>
    ["create-if-absent", "replace-if-match"].map((workload) => ({ payloadBytes, workload })),
  );
  try {
    filesystem = await identifyFilesystem(root);
    for (const [scenarioIndex, { payloadBytes, workload }] of scenarios.entries()) {
      const scenarioRoot = path.join(root, `${payloadBytes}-${workload}`);
      const strategies = {
        baseline: {
          store: new PriorDirectWriteLocalObjectStore(path.join(scenarioRoot, "baseline")),
          etags: new Map(),
          writesVerified: 0,
          readbacksVerified: 0,
        },
        candidate: {
          store: new LocalObjectStore(path.join(scenarioRoot, "candidate")),
          etags: new Map(),
          writesVerified: 0,
          readbacksVerified: 0,
        },
      };
      const expected = new Map();
      const samples = [];
      for (let iteration = 0; iteration < warmup + iterations; iteration += 1) {
        const keyIndex = workload === "create-if-absent" ? iteration : iteration % keyCount;
        const key = `records/group-${keyIndex % 4}/item-${keyIndex}.bin`;
        const payload = makePayload(payloadBytes, iteration);
        const expectedEtag = createHash("sha256").update(payload).digest("hex");
        const order = (iteration + scenarioIndex) % 2 === 0
          ? ["baseline", "candidate"]
          : ["candidate", "baseline"];
        const elapsed = {};
        for (const name of order) {
          const strategy = strategies[name];
          const previous = strategy.etags.get(key);
          const conditions = previous === undefined
            ? { ifNoneMatch: true }
            : { ifMatch: previous };
          const started = performance.now();
          const result = await strategy.store.put(key, payload, conditions);
          elapsed[name] = performance.now() - started;
          assert.equal(result.etag, expectedEtag);
          strategy.etags.set(key, result.etag);
          strategy.writesVerified += 1;
        }
        for (const name of order) {
          const strategy = strategies[name];
          const object = await strategy.store.get(key);
          assert.ok(object !== null);
          assert.deepEqual(Buffer.from(object.bytes), payload);
          assert.equal(object.etag, expectedEtag);
          strategy.readbacksVerified += 1;
        }
        expected.set(key, { iteration, etag: expectedEtag });
        if (iteration >= warmup) {
          samples.push({
            iteration: iteration - warmup,
            keyIndex,
            first: order[0],
            baselineMs: elapsed.baseline,
            candidateMs: elapsed.candidate,
          });
        }
      }
      const verification = {};
      for (const [name, strategy] of Object.entries(strategies)) {
        const [key, object] = expected.entries().next().value;
        await assert.rejects(
          strategy.store.put(key, Buffer.from("must not be published"), { ifNoneMatch: true }),
          PreconditionFailedError,
        );
        await assert.rejects(
          strategy.store.put(key, Buffer.from("must not be published"), { ifMatch: "wrong-etag" }),
          PreconditionFailedError,
        );
        const digest = createHash("sha256");
        for (const [finalKey, finalObject] of [...expected].sort(([left], [right]) => left.localeCompare(right))) {
          const actual = await strategy.store.get(finalKey);
          assert.ok(actual !== null);
          assert.deepEqual(Buffer.from(actual.bytes), makePayload(payloadBytes, finalObject.iteration));
          assert.equal(actual.etag, finalObject.etag);
          digest.update(finalKey).update("\0").update(actual.bytes).update("\0").update(actual.etag);
        }
        assert.equal(strategy.etags.get(key), object.etag);
        verification[name] = {
          writesVerified: strategy.writesVerified,
          immediateReadbacksVerified: strategy.readbacksVerified,
          finalObjectsVerified: expected.size,
          conditionalRejectionsVerified: 2,
          finalStateSha256: digest.digest("hex"),
        };
      }
      assert.deepEqual(verification.baseline, verification.candidate);
      const baseline = summarize(samples.map((sample) => sample.baselineMs));
      const candidate = summarize(samples.map((sample) => sample.candidateMs));
      results.push({
        workload,
        payloadBytes,
        distinctKeysWritten: expected.size,
        baseline,
        candidate,
        difference: {
          p50Ms: candidate.p50Ms - baseline.p50Ms,
          p50Percent: 100 * (candidate.p50Ms / baseline.p50Ms - 1),
          p95Ms: candidate.p95Ms - baseline.p95Ms,
          p95Percent: 100 * (candidate.p95Ms / baseline.p95Ms - 1),
        },
        logicalVerification: { identical: true, ...verification },
        samples,
      });
      await rm(scenarioRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    assert.equal(
      sha256(await readFile(sourcePath)),
      candidateSourceSha256,
      "Candidate source changed during measurement",
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  const output = {
    schemaVersion: 1,
    benchmark: "LocalObjectStore sequential conditional creation/replacement latency",
    generatedAt: new Date().toISOString(),
    scope: "Local microbenchmark only; no cloud/provider-wide, database-wide, or power-loss durability claims.",
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
    },
    filesystem,
    source: {
      baselineCommit,
      baselineSourceSha256: sha256(baselineSource),
      baselineStrategy: "Reproduction of prior direct-write put, including read/hash, conditions, per-instance queue, key resolution, mkdir, writeFile, and returned SHA256.",
      candidateSourceSha256,
      benchmarkSourceSha256: sha256(await readFile(new URL(import.meta.url))),
    },
    method: {
      measuredIterationsPerStrategyPerScenario: iterations,
      warmupIterationsPerStrategyPerScenario: warmup,
      payloadSizesBytes,
      replacementKeyCount: keyCount,
      keyPattern: "records/group-{keyIndex % 4}/item-{keyIndex}.bin",
      workloads: {
        "create-if-absent": "Fresh keys with ifNoneMatch in both warmup and measurement; warmed parent directories.",
        "replace-if-match": "Eight cycling keys; warmup creates with ifNoneMatch then replaces with ifMatch; every measured put replaces with ifMatch.",
      },
      order: "Strategies alternate first position each iteration; starting position alternates per scenario.",
      timing: "performance.now around await put only; identical payload generation, expected hash calculation, and readback verification are outside timing.",
      preparation: "Separate empty strategy roots on the same filesystem; both put paths perform recursive parent mkdir and read/hash their current object.",
      temporaryRoot: {
        selection: "os.tmpdir()",
        matchesWorkingDirectory: relativeTemporaryRoot === "",
        withinWorkingDirectory: relativeTemporaryRoot === "" ||
          (!relativeTemporaryRoot.startsWith(`..${path.sep}`) &&
            relativeTemporaryRoot !== ".." &&
            !path.isAbsolute(relativeTemporaryRoot)),
        environment: {
          TEMPMatchesSelectedRoot: process.env.TEMP !== undefined &&
            path.relative(process.env.TEMP, temporaryRoot) === "",
          TMPMatchesSelectedRoot: process.env.TMP !== undefined &&
            path.relative(process.env.TMP, temporaryRoot) === "",
        },
      },
      percentile: "Nearest rank: sorted[ceil(sampleCount * quantile) - 1], without rounding samples or summaries.",
      limitations: "One local sequential run with warm filesystem caches; no concurrent writers/readers, power interruption, directory fsync, or filesystem/platform generalization.",
    },
    results,
  };
  if (values.output !== undefined) {
    await mkdir(path.dirname(values.output), { recursive: true });
    await writeFile(values.output, `${JSON.stringify(output, null, 2)}\n`);
  }
  console.log(JSON.stringify({
    runtime: output.runtime,
    filesystem,
    source: output.source,
    method: output.method,
    results: results.map(({ samples: _samples, ...result }) => result),
  }, null, 2));
}

function positiveInteger(value, label) {
  assert.match(value, /^\d+$/, `${label} must be a positive integer`);
  const number = Number(value);
  assert.ok(Number.isSafeInteger(number) && number > 0, `${label} must be a positive integer`);
  return number;
}

function makePayload(size, iteration) {
  const payload = Buffer.alloc(size, (iteration * 37 + 19) % 256);
  payload.write(`replacement-${iteration}:`, 0, Math.min(size, 64));
  return payload;
}

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    sampleCount: sorted.length,
    p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

async function identifyFilesystem(root) {
  const information = await statfs(root);
  let name = null;
  if (process.platform === "win32") {
    try {
      name = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$root = [System.IO.Path]::GetPathRoot([Console]::In.ReadToEnd()); ([System.IO.DriveInfo]::new($root)).DriveFormat",
        ],
        {
          input: root,
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      ).trim() || null;
    } catch {
      name = null;
    }
  }
  return {
    name,
    nameIdentification: name === null ? null : "Windows System.IO.DriveInfo.DriveFormat",
    statfsTypeHex: `0x${information.type.toString(16)}`,
    blockSizeBytes: information.bsize,
  };
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
