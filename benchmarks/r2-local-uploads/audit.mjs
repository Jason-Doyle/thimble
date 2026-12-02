import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(directory, "..", "..");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "--output is required");
const output = path.resolve(values.output);
assert.equal(path.dirname(output), path.join(directory, "results"));
assert.equal(path.extname(output), ".json");
assert.equal(existsSync(output), false, "Refusing to overwrite an existing readiness capture");

const relative = (file) => path.relative(root, file).split(path.sep).join("/");
const local = (file) => path.resolve(root, file.replaceAll("/", path.sep));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lf = (bytes) => Buffer.from(bytes.toString("utf8").replaceAll("\r\n", "\n"));
const protocolPath = path.join(directory, "protocol.json");
const protocol = JSON.parse(readFileSync(protocolPath, "utf8"));
assert.equal(protocol.approval.granted, false);
assert.equal(protocol.status, "awaiting-cloud-resource-approval");

function command(executable, args) {
  const result = spawnSync(executable, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", WRANGLER_SEND_METRICS: "false" },
  });
  assert.ifError(result.error);
  if (result.status !== 0) {
    throw new Error(`${path.basename(executable)} exited ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

const git = (...args) => command("git", args);
const sourceScopes = [
  "src", "tests", "package.json", "package-lock.json", "tsconfig.json",
  "vite.config.ts", "vitest.config.ts", "benchmarks/current-regional/scenario.ts",
  "benchmarks/write-scaling/regional", protocol.historicalArtifact,
];
assert.equal(git("diff", "--name-only", protocol.productionBaseline, "--", ...sourceScopes).trim(), "");
const captureCommit = git("rev-parse", "HEAD").trim();
assert.match(captureCommit, /^[a-f0-9]{40}$/);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", ...sourceScopes).split("\0").filter(Boolean),
  relative(fileURLToPath(import.meta.url)), relative(protocolPath),
])].sort();
const sourceHashes = () => Object.fromEntries(inputs.map((file) => {
  const bytes = readFileSync(local(file));
  const text = /\.(?:[cm]?[jt]sx?|jsonc?|css|md|txt|svg|html|ya?ml)$/.test(file);
  return [file, hash(text ? lf(bytes) : bytes)];
}));
const before = sourceHashes();
const historicalBytes = readFileSync(local(protocol.historicalArtifact));
const historical = JSON.parse(historicalBytes);
assert.equal(historical.sourceCommit, protocol.historicalSourceCommit);

const byLayout = {
  snapshot: { attempts: 0, succeeded: 0, failed: 0 },
  trie: { attempts: 0, succeeded: 0, failed: 0 },
};
const failures = [];
const runIdentities = new Set();
const caseNames = new Set();
for (const run of historical.runs) {
  const identity = `${run.replicate}:${run.region}`;
  assert.equal(runIdentities.has(identity), false, `Duplicate run: ${identity}`);
  runIdentities.add(identity);
  assert.equal(run.result.sourceCommit, historical.sourceCommit);
  assert.equal(run.result.region, run.region);
  for (const [name, samples] of Object.entries(run.result.samples)) {
    caseNames.add(name);
    const layout = name.split("-").at(-1);
    assert.ok(Object.hasOwn(byLayout, layout), name);
    for (const sample of samples) {
      assert.equal(typeof sample.success, "boolean", name);
      assert.ok(Number.isInteger(sample.status), name);
      assert.ok(Number.isFinite(sample.clientElapsedMs) && sample.clientElapsedMs >= 0, name);
      const group = byLayout[layout];
      group.attempts++;
      group[sample.success ? "succeeded" : "failed"]++;
      if (!sample.success) {
        failures.push({
          region: run.region, replicate: run.replicate, case: name,
          status: sample.status, error: sample.error ?? null,
        });
      }
    }
  }
}
const attemptedMutations = Object.values(byLayout).reduce((total, row) => total + row.attempts, 0);
assert.equal(attemptedMutations, historical.totals.operations);
assert.equal(historical.runs.length, historical.totals.runs);
assert.equal(caseNames.size, Object.keys(historical.overall.cases).length);
const localUploadsFields = [];
function findLocalUploadsFields(value, prefix = "$") {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const field = `${prefix}.${key}`;
    if (/local[-_]?uploads/i.test(key)) localUploadsFields.push(field);
    findLocalUploadsFields(child, field);
  }
}
findLocalUploadsFields(historical);

const wranglerDirectory = path.join(root, "node_modules", "wrangler");
const wrangler = JSON.parse(readFileSync(path.join(wranglerDirectory, "package.json"), "utf8"));
const wranglerEntry = path.join(wranglerDirectory, "bin", "wrangler.js");
const help = command(process.execPath, [wranglerEntry, "r2", "bucket", "local-uploads", "--help"]);
const getHelp = command(process.execPath, [wranglerEntry, "r2", "bucket", "local-uploads", "get", "--help"]);
for (const verb of ["get", "enable", "disable"]) {
  assert.ok(help.includes(`local-uploads ${verb} <bucket>`), verb);
}
assert.ok(getHelp.includes("Get the local uploads configuration"));

for (const test of protocol.localQualification.tests) {
  assert.match(test, /^tests\/[A-Za-z0-9._-]+\.test\.ts$/);
}
const testArguments = [
  "run", ...protocol.localQualification.tests.map(local),
  `--maxWorkers=${protocol.localQualification.maximumWorkers}`, "--reporter=json",
];
const testOutput = command(process.execPath, [
  path.join(root, "node_modules", "vitest", "vitest.mjs"), ...testArguments,
]);
const tests = JSON.parse(testOutput);
assert.equal(tests.success, true);
assert.equal(tests.numFailedTests, 0);
assert.equal(tests.numFailedTestSuites, 0);
assert.equal(tests.testResults.length, protocol.localQualification.tests.length);
assert.deepEqual(sourceHashes(), before);
assert.equal(git("rev-parse", "HEAD").trim(), captureCommit);

const cells = protocol.matrix.layouts.length * protocol.matrix.documentCounts.length *
  protocol.matrix.coveringIndexCounts.length * protocol.proposedResources.regionalCallers.length;
const armsAndReplicates = 2 * protocol.matrix.replicates;
const report = {
  schemaVersion: 1,
  capturedAt: new Date().toISOString(),
  kind: "local-readiness-audit-not-live-ab-evidence",
  liveExperimentPerformed: false,
  liveOnOffTrials: 0,
  cloudResourcesCreated: 0,
  bucketSettingsChanged: false,
  promotionQualified: false,
  productionBaseline: protocol.productionBaseline,
  captureCommit,
  runtime: {
    node: process.version, platform: process.platform, arch: process.arch,
    executableSha256: hash(readFileSync(process.execPath)),
  },
  source: {
    encoding: "SHA-256 of UTF-8 text with CRLF normalised to LF; non-text fixtures use unchanged bytes.",
    inventoryEncoding: "SHA-256 of UTF-8 JSON.stringify(files), with lexicographically sorted repository-relative paths.",
    inventorySha256: hash(Buffer.from(JSON.stringify(before))),
    filesVerifiedUnchanged: inputs.length,
    files: before,
  },
  historical: {
    path: protocol.historicalArtifact,
    rawSha256: hash(historicalBytes),
    sourceCommit: historical.sourceCommit,
    generatedAt: historical.generatedAt,
    runs: historical.runs.length,
    callerRegions: historical.methodology.regions,
    cases: caseNames.size,
    attemptedMutations,
    byLayout,
    failures,
    recordedLocalUploadsFields: localUploadsFields,
    localUploadsState: localUploadsFields.length === 0 ? "not-recorded" : "requires-manual-review",
    runMetadataKeys: [...new Set(historical.runs.flatMap((run) => Object.keys(run.result)))].sort(),
  },
  installedTooling: {
    wrangler: wrangler.version,
    localUploadsHelpExitCode: 0,
    getHelpExitCode: 0,
    availableCommands: ["get", "enable", "disable"],
    commandsExecuted: ["r2 bucket local-uploads --help", "r2 bucket local-uploads get --help"],
    helpSha256: hash(Buffer.from(help)),
    getHelpSha256: hash(Buffer.from(getHelp)),
    bucketOrAccountSelected: false,
  },
  localQualification: {
    runner: "Vitest",
    version: JSON.parse(readFileSync(path.join(root, "node_modules", "vitest", "package.json"), "utf8")).version,
    command: "node node_modules\\vitest\\vitest.mjs run <protocol tests> --maxWorkers=2 --reporter=json",
    success: tests.success,
    totalTests: tests.numTotalTests,
    passedTests: tests.numPassedTests,
    failedTests: tests.numFailedTests,
    pendingTests: tests.numPendingTests,
    suites: tests.testResults.map((suite) => ({
      file: relative(suite.name),
      status: suite.status,
      assertions: suite.assertionResults.map((test) => ({ name: test.fullName, status: test.status })),
    })),
    provesProviderLocalUploadsBehaviour: false,
  },
  proposedWorkloadArithmetic: {
    cellsPerArm: cells,
    measuredMutations: cells * armsAndReplicates * protocol.matrix.measuredMutationsPerCellPerArmPerReplicate,
    warmupMutations: cells * armsAndReplicates * protocol.matrix.warmupMutationsPerCellPerArmPerReplicate,
    immediateMeasuredReadChecks: 2 * cells * armsAndReplicates * protocol.matrix.measuredMutationsPerCellPerArmPerReplicate,
    providerOperationCountsMeasured: false,
    resourceAndMonetaryApprovalGranted: false,
  },
};
mkdirSync(path.dirname(output), { recursive: true });
const encoded = JSON.stringify(report, null, 2).replace(/[\u007f-\uffff]/g, (character) =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
writeFileSync(output, `${encoded}\n`, { flag: "wx" });
console.log(JSON.stringify({
  output: relative(output), rawSha256: hash(readFileSync(output)),
  historicalMutations: attemptedMutations, historicalFailures: failures.length,
  localTestsPassed: tests.numPassedTests, verifiedInputs: inputs.length,
  liveExperimentPerformed: false, promotionQualified: false,
}));
