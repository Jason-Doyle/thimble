import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import * as candidate from "../../src/browser/cache.js";
import { runTrial, scenarios, type CacheModule } from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const git = (...arguments_: string[]) => execFileSync("git", ["--no-pager", ...arguments_], { cwd: root });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const normal = (value: string | Buffer) => value.toString().replace(/\r\n/g, "\n");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "Provide --output with a new JSON filename");
const output = path.resolve(values.output);
assert.equal(path.dirname(output), path.join(here, "results"));
assert.equal(path.extname(output), ".json");
const stem = output.slice(0, -5);
for (const file of [output, `${stem}-trials.csv`, `${stem}-history.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolText = normal(await readFile(path.join(here, "protocol.json"), "utf8"));
const protocol = JSON.parse(protocolText);
assert.deepEqual(scenarios, protocol.matrix.scenarios);
const sourceCommit = git("rev-parse", "HEAD").toString().trim();
assert.deepEqual(
  git("diff", "--name-only", protocol.baseline, "--", "src").toString().trim().split(/\r?\n/),
  ["src/browser/cache.ts"],
);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "run.ts", "tsconfig.json", "baseline-vitest.config.ts"]
    .map((file) => `benchmarks/memory-namespace-bookkeeping/${file}`),
  "tests/browser-memory-namespace.test.ts", "tests/e2e/memory-namespace.spec.ts",
  "vitest.config.ts", "playwright.config.ts",
])].sort();
async function inventory() {
  return Promise.all(inputs.map(async (file) => ({
    path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/")), "utf8"))),
  })));
}
const source = await inventory();
for (const input of source) {
  assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256,
    `Uncommitted input: ${input.path}`);
}
const historical = normal(git("show", `${protocol.baseline}:src/browser/cache.ts`));
const compiled = ts.transpileModule(historical, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
assert.ok(!/^\s*import\s/m.test(compiled), "Baseline cache must have no runtime imports");
const baseline = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`) as CacheModule;
type Row = Awaited<ReturnType<typeof runTrial>> & { arm: "baseline" | "candidate"; replicate: number };
const rows: Row[] = [];
const history = new Set<string>(protocol.matrix.historicalRetentionScenarios);
const semantics = new Set<string>(protocol.matrix.namespaceSemanticsScenarios);
const ordinary = new Set<string>(protocol.matrix.ordinaryWorkControls);
const startedAt = new Date().toISOString(), started = performance.now();
let fatal: string | null = null, attemptedCase: object | null = null;
try {
  for (const [scenarioIndex, scenario] of scenarios.entries()) {
    for (const [limitIndex, limit] of (protocol.matrix.maxEntries as number[]).entries()) {
      for (const [historyIndex, count] of (protocol.matrix.historyLengths as number[]).entries()) {
        for (const [encodingIndex, encoding] of (["ascii", "delimiter-unicode"] as const).entries()) {
          for (let replicate = 0; replicate < protocol.matrix.replicates; replicate += 1) {
            const arms = (scenarioIndex + limitIndex + historyIndex + encodingIndex + replicate) % 2
              ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
            for (const arm of arms) {
              attemptedCase = { arm, scenario, limit, count, encoding, replicate };
              assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
              rows.push({ arm, replicate, ...await runTrial(
                arm === "baseline" ? baseline : candidate, scenario, limit, count, encoding,
              ) });
              assert.ok(rows.reduce((sum, row) => sum + [row.work, row.clearing].reduce(
                (total, phase) => total + phase.get + phase.set + phase.delete + phase.clear, 0,
              ), 0) <= protocol.limits.maximumRootMemoryCalls, "Memory operation cap exceeded");
            }
          }
        }
      }
    }
    console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = String(error); }
const key = (row: Row) => `${row.scenario}/${row.maxEntries}/${row.history}/${row.encoding}/${row.replicate}`;
const baselineRows = new Map(rows.filter((row) => row.arm === "baseline").map((row) => [key(row), row]));
const candidateRows = new Map(rows.filter((row) => row.arm === "candidate").map((row) => [key(row), row]));
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id);
  return {
    id,
    ordinaryWorkEqual: !ordinary.has(before.scenario) || Boolean(after &&
      isDeepStrictEqual(before.work, after.work) && isDeepStrictEqual(before.before, after.before) &&
      isDeepStrictEqual(before.stats, after.stats)),
    resultsEqualOutsideDeclaredChange: Boolean(after && before.returnedSha256 === after.returnedSha256 &&
      (semantics.has(before.scenario) || isDeepStrictEqual(before.retained, after.retained))),
    customDelegationEqual: !before.custom || Boolean(after &&
      isDeepStrictEqual(before.work, after.work) && isDeepStrictEqual(before.clearing, after.clearing) &&
      isDeepStrictEqual(before.failure, after.failure) &&
      isDeepStrictEqual(before.trackedBefore, after.trackedBefore) &&
      isDeepStrictEqual(before.trackedAfter, after.trackedAfter)),
    candidateClearBounded: Boolean(after?.boundedClear),
    candidateDefaultHistoryZero: Boolean(after && (after.custom || after.zeroHistory)),
  };
});
const sourceUnchanged = isDeepStrictEqual(source, await inventory());
const summary = scenarios.map((scenario) => {
  const armSummary = (arm: Row["arm"]) => {
    const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
    return {
      trials: selected.length, qualified: selected.filter((row) => row.qualified).length,
      dataCorrect: selected.filter((row) => row.dataCorrect).length,
      trackedKeysBefore: selected.reduce((sum, row) => sum + row.trackedKeysBefore, 0),
      clearKeyVisits: selected.reduce((sum, row) => sum + row.clearing.rootKeyVisits + row.clearing.historicalKeyVisits, 0),
      clearDeleteCalls: selected.reduce((sum, row) => sum + row.clearing.delete, 0),
      copyCalls: selected.reduce((sum, row) => sum + row.work.cloneCalls + row.clearing.cloneCalls, 0),
      copyInputBytes: selected.reduce((sum, row) => sum + row.work.cloneInputBytes + row.clearing.cloneInputBytes, 0),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const complete = fatal === null && sourceUnchanged && rows.length === protocol.matrix.trialsPerArm * 2 &&
  baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm &&
  rows.every((row) => row.arm === "candidate"
    ? row.qualified && row.dataCorrect && row.boundedClear && (row.custom || row.zeroHistory)
    : row.qualified === (!history.has(row.scenario) && !semantics.has(row.scenario)) &&
      row.dataCorrect === !semantics.has(row.scenario)) &&
  pairs.every((pair) => pair.ordinaryWorkEqual && pair.resultsEqualOutsideDeclaredChange &&
    pair.customDelegationEqual && pair.candidateClearBounded && pair.candidateDefaultHistoryZero);
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline,
  baselineCacheSha256: sha(historical), sourceCommit, source, sourceUnchanged,
  complete, fatal, attemptedCase, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "maxEntries", "history", "encoding", "replicate",
  "qualified", "dataCorrect", "trackedKeysBefore", "trackedKeysAfter", "beforeResidents", "afterResidents",
  "workGets", "workSets", "workDeletes", "clearDeletes", "rootKeyVisits", "historicalKeyVisits",
  "workClones", "workCloneInputBytes", "clearClones", "boundedClear"];
const csv = rows.map((row) => [
  row.arm, row.scenario, row.maxEntries, row.history, row.encoding, row.replicate,
  row.qualified, row.dataCorrect, row.trackedKeysBefore, row.trackedKeysAfter, row.before.length, row.retained.length,
  row.work.get, row.work.set, row.work.delete, row.clearing.delete,
  row.clearing.rootKeyVisits, row.clearing.historicalKeyVisits,
  row.work.cloneCalls, row.work.cloneInputBytes, row.clearing.cloneCalls, row.boundedClear,
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map((row) =>
  row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n", { flag: "wx" });
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  const before = row.baseline.trackedKeysBefore / row.baseline.trials;
  const after = row.candidate.trackedKeysBefore / row.candidate.trials;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="215" y="${y}" width="${before * 0.6}" height="12" fill="#b34735"/><text x="${222 + before * 0.6}" y="${y + 10}">${before}</text>` +
    `<rect x="215" y="${y + 15}" width="${after * 0.6}" height="12" fill="#287c67"/><text x="${222 + after * 0.6}" y="${y + 25}">${after}</text>`;
});
await writeFile(`${stem}-history.svg`, [
  '<svg xmlns="http://www.w3.org/2000/svg" width="760" height="700" viewBox="0 0 760 700" role="img" aria-labelledby="title description">',
  '<title id="title">Historical namespace keys retained before clearing</title>',
  '<desc id="description">Means across 24 trials per arm and schedule. Upper red bars are baseline; lower green bars are candidate. Custom-subclass compatibility retains historical keys in both arms.</desc>',
  '<rect width="760" height="700" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Historical namespace keys before clear, mean per trial</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green). Custom fallback is not bounded.</text>',
  ...bars, '<text x="16" y="683">Source: paired raw counter rows. Logical references, not heap or GC measurements.</text>',
  '</g></svg>\n',
].join("\n"), { flag: "wx" });
console.log(JSON.stringify({ complete, fatal, rows: rows.length, sourceCommit, summary }));
if (!complete) process.exitCode = 1;
