import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import { TieredObjectCache } from "../../src/browser/cache.js";
import {
  runTrial, scenarios, type CacheClass, type Policy, type ReleaseOrder, type Shape,
} from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const git = (...arguments_: string[]) => execFileSync("git", ["--no-pager", ...arguments_], { cwd: root });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const normal = (value: string | Buffer) => value.toString().replace(/\r\n/g, "\n");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "Provide --output with a new JSON filename");
const output = path.resolve(values.output);
assert.equal(path.dirname(output), path.join(here, "results"));
assert.equal(path.extname(output), ".json");
const stem = output.slice(0, -5);
for (const file of [output, `${stem}-trials.csv`, `${stem}-correctness.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolText = normal(await readFile(path.join(here, "protocol.json"), "utf8"));
const protocol = JSON.parse(protocolText), sourceCommit = git("rev-parse", "HEAD").toString().trim();
assert.deepEqual(scenarios, protocol.matrix.scenarios);
assert.deepEqual(protocol.matrix.policies, ["content", "locations"]);
assert.deepEqual(protocol.matrix.shapes, ["head", "branch"]);
assert.deepEqual(protocol.matrix.releaseOrders, ["oldest-ready-first", "newest-ready-first"]);
assert.deepEqual(git("diff", "--name-only", protocol.baseline, "--", "src").toString().trim().split(/\r?\n/), ["src/browser/cache.ts"]);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "native-fixtures.ts", "run.ts", "tsconfig.json", "baseline-vitest.config.ts"]
    .map((file) => `benchmarks/ordered-persistent-cache-mutations/${file}`),
  "tests/browser-cache-mutations.test.ts", "tests/e2e/cache-mutations.spec.ts",
  "vitest.config.ts", "playwright.config.ts",
])].sort();
async function inventory() {
  return Promise.all(inputs.map(async (file) => ({
    path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/")), "utf8"))),
  })));
}
const source = await inventory();
for (const input of source) {
  assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted input: ${input.path}`);
}
const historical = normal(git("show", `${protocol.baseline}:src/browser/cache.ts`));
const compiled = ts.transpileModule(historical, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
assert.ok(!/^\s*import\s/m.test(compiled), "Baseline cache must have no runtime imports");
const baseline = (await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`)).TieredObjectCache as CacheClass;
type Row = Awaited<ReturnType<typeof runTrial>> & { arm: "baseline" | "candidate"; replicate: number };
const rows: Row[] = [];
const conflicts = new Set<string>(protocol.matrix.conflictingScenarios);
const startedAt = new Date().toISOString(), started = performance.now();
let fatal: string | null = null, attemptedCase: object | null = null;
try {
  for (const [s, scenario] of scenarios.entries()) {
    for (const [p, policy] of (protocol.matrix.policies as Policy[]).entries()) {
      for (const [h, shape] of (protocol.matrix.shapes as Shape[]).entries()) {
        for (const [o, releaseOrder] of (protocol.matrix.releaseOrders as ReleaseOrder[]).entries()) {
          for (let replicate = 0; replicate < protocol.matrix.replicates; replicate += 1) {
            const arms = (s + p + h + o + replicate) % 2
              ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
            for (const arm of arms) {
              attemptedCase = { arm, scenario, policy, shape, releaseOrder, replicate };
              assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
              rows.push({ arm, replicate, ...await runTrial(
                arm === "baseline" ? baseline : TieredObjectCache, scenario, policy, shape, releaseOrder,
              ) });
              assert.ok(rows.reduce((sum, row) => sum + Object.values(row.adapterCounts).reduce(
                (total, count) => total + count, 0,
              ) + row.verification.gets, 0) <= protocol.limits.maximumAdapterCalls, "Adapter call cap exceeded");
            }
          }
        }
      }
    }
    console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = String(error); }
const key = (row: Row) => `${row.scenario}/${row.policy}/${row.shape}/${row.releaseOrder}/${row.replicate}`;
const baselineRows = new Map(rows.filter((row) => row.arm === "baseline").map((row) => [key(row), row]));
const candidateRows = new Map(rows.filter((row) => row.arm === "candidate").map((row) => [key(row), row]));
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id);
  const intentionallyChanged = conflicts.has(before.scenario) && before.releaseOrder === "newest-ready-first";
  return {
    id,
    actionMemoryAndMetricsEqual: Boolean(after && isDeepStrictEqual(before.action, after.action)),
    adapterAttemptsEqual: Boolean(after && isDeepStrictEqual(before.adapterCounts, after.adapterCounts) &&
      isDeepStrictEqual(before.submissions.map(({ id, admitted, outcome }) => ({ id, admitted, outcome })),
        after.submissions.map(({ id, admitted, outcome }) => ({ id, admitted, outcome })))),
    unchangedOutcomesEqual: intentionallyChanged || Boolean(after &&
      isDeepStrictEqual(before.actualPersistent, after.actualPersistent) && isDeepStrictEqual(before.returned, after.returned)),
    candidateOrdered: Boolean(after?.ordered),
    candidateResourcesClean: Boolean(after?.resourcesClean && after.resourceBound),
    candidateOverlapPreserved: Boolean(after?.overlap),
  };
});
const sourceUnchanged = isDeepStrictEqual(source, await inventory());
const summary = scenarios.map((scenario) => {
  const armSummary = (arm: Row["arm"]) => {
    const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
    return {
      trials: selected.length, correct: selected.filter((row) => row.correct).length,
      ordered: selected.filter((row) => row.ordered).length,
      adapterCalls: selected.reduce((sum, row) => sum + Object.values(row.adapterCounts)
        .reduce((total, count) => total + count, 0) + row.verification.gets, 0),
      cloneCalls: selected.reduce((sum, row) => sum + row.action.cloneCalls, 0),
      cloneInputBytes: selected.reduce((sum, row) => sum + row.action.cloneInputBytes, 0),
      maximumAdapterOverlap: Math.max(...selected.map((row) => row.peakActive)),
      maximumTrackedKeyQueues: Math.max(...selected.flatMap((row) => row.queueObservations.map((sample) => sample.keys))),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const complete = fatal === null && sourceUnchanged && rows.length === protocol.matrix.trialsPerArm * 2 &&
  baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm &&
  rows.every((row) => row.arm === "candidate"
    ? row.correct && row.ordered && row.resourceBound && row.resourcesClean && row.overlap
    : row.correct === !(conflicts.has(row.scenario) && row.releaseOrder === "newest-ready-first")) &&
  pairs.every((pair) => pair.actionMemoryAndMetricsEqual && pair.adapterAttemptsEqual &&
    pair.unchangedOutcomesEqual && pair.candidateOrdered && pair.candidateResourcesClean && pair.candidateOverlapPreserved);
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline, baselineCacheSha256: sha(historical),
  sourceCommit, source, sourceUnchanged, complete, fatal, attemptedCase, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "policy", "shape", "releaseOrder", "replicate",
  "correct", "ordered", "startedAtFinalDrain", "peakActive", "peakTrackedKeys", "quiescentKeys", "quiescentBarrier",
  "admitted", "sets", "deletes", "clears", "destroys", "actionClones", "actionCloneInputBytes",
  "persistentErrors", "verificationGets", "returnCorrect"];
const csv = rows.map((row) => [
  row.arm, row.scenario, row.policy, row.shape, row.releaseOrder, row.replicate,
  row.correct, row.ordered, row.startedAtFinalDrain, row.peakActive,
  Math.max(...row.queueObservations.map((sample) => sample.keys)),
  row.queueObservations.at(-1)!.keys, row.queueObservations.at(-1)!.barrier,
  row.submissions.filter((operation) => operation.admitted).length,
  row.adapterCounts.set, row.adapterCounts.delete, row.adapterCounts.clear, row.adapterCounts.destroy,
  row.action.cloneCalls, row.action.cloneInputBytes, row.action.metrics.persistentErrors,
  row.verification.gets, row.returnCorrect,
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map((row) =>
  row.map((field) => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n", { flag: "wx" });
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="215" y="${y}" width="${row.baseline.correct * 15}" height="12" fill="#b34735"/><text x="${222 + row.baseline.correct * 15}" y="${y + 10}">${row.baseline.correct}/24</text>` +
    `<rect x="215" y="${y + 15}" width="${row.candidate.correct * 15}" height="12" fill="#287c67"/><text x="${222 + row.candidate.correct * 15}" y="${y + 25}">${row.candidate.correct}/24</text>`;
});
await writeFile(`${stem}-correctness.svg`, [
  '<svg xmlns="http://www.w3.org/2000/svg" width="760" height="700" viewBox="0 0 760 700" role="img" aria-labelledby="title description">',
  '<title id="title">Persistent mutation outcome correctness</title>',
  '<desc id="description">Correct outcomes out of 24 trials per arm and recipe. Baseline is upper red; candidate is lower green. The ten conflicts fail only under newest-ready-first release in the baseline.</desc>',
  '<rect width="760" height="700" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Expected persistent, memory and read outcomes</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green). Both ready-release orders included.</text>',
  ...bars, '<text x="16" y="683">Source: paired raw event/state rows. Controlled correctness schedules, not latency measurements.</text>',
  '</g></svg>\n',
].join("\n"), { flag: "wx" });
console.log(JSON.stringify({ complete, fatal, rows: rows.length, sourceCommit, summary }));
if (!complete) process.exitCode = 1;
