import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import { currentRuntime, runTrial, scenarios, type Policy, type Runtime, type Shape } from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const git = (...arguments_: string[]) => execFileSync("git", ["--no-pager", ...arguments_], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const normal = (value: string | Buffer) => value.toString().replace(/\r\n/g, "\n");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "Provide --output with an unused JSON filename");
const output = path.resolve(values.output);
assert.equal(path.dirname(output), path.join(here, "results"));
assert.equal(path.extname(output), ".json");
const stem = output.slice(0, -5);
for (const file of [output, `${stem}-trials.csv`, `${stem}-contracts.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolText = normal(await readFile(path.join(here, "protocol.json"), "utf8"));
const protocol = JSON.parse(protocolText), sourceCommit = git("rev-parse", "HEAD").toString().trim();
assert.equal(git("rev-parse", "--abbrev-ref", "HEAD").toString().trim(), "HEAD", "Capture requires a detached source checkout");
assert.deepEqual(scenarios, protocol.matrix.scenarios);
assert.deepEqual(protocol.matrix.policies, ["content", "locations"]);
assert.deepEqual(protocol.matrix.shapes, ["head", "branch"]);
assert.deepEqual(protocol.matrix.callers, [2, 4]);
assert.deepEqual(git("diff", "--name-only", protocol.baseline, "--", "src").toString().trim().split(/\r?\n/), ["src/browser/cache.ts"]);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "factory-fixtures.ts", "native-fixtures.ts", "run.ts",
    "verify.mjs", "tsconfig.json", "baseline-vitest.config.ts"].map(file => `benchmarks/shared-persistent-namespace-ordering/${file}`),
  "tests/browser-persistent-namespace.test.ts", "tests/e2e/cache-shared-namespace.spec.ts",
  "vitest.config.ts", "playwright.config.ts",
])].sort();
async function inventory() {
  return Promise.all(inputs.map(async file => ({
    path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/")), "utf8"))),
  })));
}
const source = await inventory();
for (const input of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted input: ${input.path}`);
const historical = normal(git("show", `${protocol.baseline}:src/browser/cache.ts`));
const compiled = ts.transpileModule(historical, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
assert.ok(!/^\s*import\s/m.test(compiled), "Historical cache must have no runtime imports");
const module = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const baseline: Runtime = { Wrapper: module.NamespacedPersistentObjectCache, Memory: module.MemoryObjectCache, Tiered: module.TieredObjectCache };
type Trial = Awaited<ReturnType<typeof runTrial>>;
function stats(row: Trial, phase?: string) {
  const selected = row.events.filter(event => phase === undefined || event.phase === phase);
  const starts = selected.filter(event => event.event === "start");
  const registry = (key?: string) => key?.endsWith(":__thimbledb_cache_keys__");
  const count = (kind: string, marker?: boolean) => starts.filter(event => event.kind === kind &&
    (marker === undefined || Boolean(registry(event.key)) === marker)).length;
  return {
    registryReads: count("get", true), payloadReads: count("get", false),
    registryWrites: count("set", true), payloadWrites: count("set", false),
    registryDeletes: count("delete", true), payloadDeletes: count("delete", false),
    failures: selected.filter(event => event.event === "failure").length,
    commits: selected.filter(event => event.event === "commit").length, total: starts.length,
  };
}
type Row = Trial & { arm: "baseline" | "candidate"; replicate: number; work: ReturnType<typeof stats>; totalPrimitives: number };
const rows: Row[] = [];
const startedAt = new Date().toISOString(), started = performance.now();
let fatal: string | null = null, attemptedCase: object | null = null, primitiveCalls = 0;
try {
  for (const [s, scenario] of scenarios.entries()) for (const [p, policy] of (protocol.matrix.policies as Policy[]).entries()) {
    for (const [h, shape] of (protocol.matrix.shapes as Shape[]).entries()) for (const [c, callers] of (protocol.matrix.callers as Array<2 | 4>).entries()) {
      for (let replicate = 0; replicate < protocol.matrix.replicates; replicate++) {
        const arms = (s + p + h + c + replicate) % 2 ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
        for (const arm of arms) {
          attemptedCase = { arm, scenario, policy, shape, callers, replicate };
          assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
          const row = await runTrial(arm === "baseline" ? baseline : currentRuntime, scenario, policy, shape, callers);
          const totalPrimitives = stats(row).total;
          rows.push({ arm, replicate, ...row, work: stats(row, "work"), totalPrimitives });
          primitiveCalls += totalPrimitives;
          assert.ok(primitiveCalls <= protocol.limits.maximumPrimitiveCalls, "Primitive call cap exceeded");
        }
      }
    }
    if (p === protocol.matrix.policies.length - 1) console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = error instanceof Error ? error.stack ?? error.message : String(error); }
const key = (row: Row) => `${row.scenario}/${row.policy}/${row.shape}/${row.callers}/${row.replicate}`;
const baselineRows = new Map(rows.filter(row => row.arm === "baseline").map(row => [key(row), row]));
const candidateRows = new Map(rows.filter(row => row.arm === "candidate").map(row => [key(row), row]));
const primitiveTape = (row: Row) => row.events.filter(event => ["start", "read", "commit", "failure", "finish"].includes(event.event));
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id);
  return {
    id,
    memoryAndCloneWorkEqual: Boolean(after && isDeepStrictEqual(before.memory, after.memory) && isDeepStrictEqual(before.workClones, after.workClones)),
    metricsAndOutcomesEqual: Boolean(after && isDeepStrictEqual(before.metrics, after.metrics) && isDeepStrictEqual(before.actions, after.actions)),
    sequentialPrimitiveTapeEqual: before.scenario === "sequential-reuse" ? Boolean(after && isDeepStrictEqual(primitiveTape(before), primitiveTape(after))) : null,
    candidateContract: Boolean(after?.correct),
  };
});
const summary = scenarios.map(scenario => {
  const armSummary = (arm: Row["arm"]) => {
    const selected = rows.filter(row => row.scenario === scenario && row.arm === arm);
    return {
      trials: selected.length, correct: selected.filter(row => row.correct).length,
      stateCorrect: selected.filter(row => row.stateCorrect).length,
      coldCorrect: selected.filter(row => row.coldCorrect).length,
      blockedCorrectly: selected.filter(row => row.conflictingBlocked).length,
      workPrimitiveCalls: selected.reduce((sum, row) => sum + row.work.total, 0),
      allPrimitiveCalls: selected.reduce((sum, row) => sum + row.totalPrimitives, 0),
      workClones: selected.reduce((sum, row) => sum + row.workClones.calls, 0),
      workCloneInputBytes: selected.reduce((sum, row) => sum + row.workClones.inputBytes, 0),
      peakActive: Math.max(0, ...selected.flatMap(row => row.coordinator.map(sample => sample.active))),
      peakKeys: Math.max(0, ...selected.flatMap(row => row.coordinator.map(sample => sample.keys))),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const mainMarker = "3:p16:__thimbledb_cache_keys__";
const lostMembership = (row: Row) => {
  const marker = row.actual.find(value => value.key === mainMarker);
  return row.actions.filter(action => action.kind === "set").some(action => !Array.isArray(marker?.value) || !marker.value.includes(action.key!));
};
const primary = [...baselineRows.values()].filter(row => row.scenario === "concurrent-distinct-sets");
const scope = [...candidateRows.values()].filter(row => row.scenario === "split-delegate-control");
const gates = {
  sourceUnchanged: isDeepStrictEqual(source, await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
  allCandidateContracts: [...candidateRows.values()].every(row => row.correct),
  baselinePrimaryReproduced: primary.length === 24 && primary.every(row => lostMembership(row) &&
    row.actions.every(action => action.outcome === "fulfilled") && row.metrics.every(value => value.persistentErrors === 0) &&
    row.purge?.cold.returned.some(value => value !== null)),
  scopeBoundaryRetained: scope.length === 24 && scope.every(row => row.correct && !row.scopedProtection &&
    lostMembership(row) && row.purge?.cold.returned.some(value => value !== null)),
  pairedMemoryAndOutcomes: pairs.every(pair => pair.memoryAndCloneWorkEqual && pair.metricsAndOutcomesEqual &&
    pair.sequentialPrimitiveTapeEqual !== false && pair.candidateContract),
  withinLimits: primitiveCalls <= protocol.limits.maximumPrimitiveCalls && performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
};
const complete = fatal === null && Object.values(gates).every(Boolean) &&
  rows.length === protocol.matrix.trialsPerArm * 2 && baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm;
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline, baselineCacheSha256: sha(historical),
  sourceCommit, source, complete, fatal, attemptedCase, primitiveCalls, gates, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "policy", "shape", "callers", "replicate", "correct", "stateCorrect",
  "coldCorrect", "conflictingBlocked", "progress", "resourcesClean", "resourcesBound", "workPrimitives",
  "allPrimitives", "registryReads", "registryWrites", "payloadWrites", "payloadDeletes", "registryDeletes",
  "failures", "workClones", "workCloneInputBytes", "peakActive", "peakKeys"];
const csv = rows.map(row => [
  row.arm, row.scenario, row.policy, row.shape, row.callers, row.replicate, row.correct, row.stateCorrect,
  row.coldCorrect, row.conflictingBlocked, row.progress, row.resourcesClean, row.resourcesBound, row.work.total,
  row.totalPrimitives, row.work.registryReads, row.work.registryWrites, row.work.payloadWrites, row.work.payloadDeletes,
  row.work.registryDeletes, row.work.failures, row.workClones.calls, row.workClones.inputBytes,
  Math.max(...row.coordinator.map(sample => sample.active)), Math.max(...row.coordinator.map(sample => sample.keys)),
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map(row =>
  row.map(field => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n", { flag: "wx" });
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="235" y="${y}" width="${row.baseline.correct * 15}" height="12" fill="#b34735"/><text x="${242 + row.baseline.correct * 15}" y="${y + 10}">${row.baseline.correct}/24</text>` +
    `<rect x="235" y="${y + 15}" width="${row.candidate.correct * 15}" height="12" fill="#287c67"/><text x="${242 + row.candidate.correct * 15}" y="${y + 25}">${row.candidate.correct}/24</text>`;
});
await writeFile(`${stem}-contracts.svg`, [
  '<svg xmlns="http://www.w3.org/2000/svg" width="790" height="720" viewBox="0 0 790 720" role="img" aria-labelledby="title description">',
  '<title id="title">Shared persistent namespace contract outcomes</title>',
  '<desc id="description">Declared contract passes out of 24 trials per arm and recipe. Baseline is upper red; candidate is lower green. Split-delegate-control passes by retaining the explicitly uncoordinated orphan outcome.</desc>',
  '<rect width="790" height="720" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Declared persistent, memory and ordering contracts</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green). Controlled schedules, no timing inference.</text>',
  ...bars, '<text x="16" y="683">Split-delegate-control intentionally retains lost membership and readable orphans.</text>',
  '<text x="16" y="703">Source: paired raw event/state rows. Same immediate delegate identity and loaded module only.</text>',
  '</g></svg>\n',
].join("\n"), { flag: "wx" });
console.log(JSON.stringify({ complete, fatal, rows: rows.length, primitiveCalls, sourceCommit, gates, summary }));
if (!complete) process.exitCode = 1;
