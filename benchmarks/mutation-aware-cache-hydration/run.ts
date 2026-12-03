import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import { TieredObjectCache } from "../../src/browser/cache.js";
import { runScenario, scenarios, shapes, type CacheClass } from "./fixtures.js";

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
for (const file of [output, `${stem}-trials.csv`, `${stem}-failures.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolText = normal(await readFile(path.join(here, "protocol.json"), "utf8"));
const protocol = JSON.parse(protocolText);
assert.deepEqual(scenarios, protocol.matrix.scenarios);
assert.deepEqual(shapes, protocol.matrix.entryShapes);
const sourceCommit = git("rev-parse", "HEAD").toString().trim();
const branch = git("branch", "--show-current").toString().trim();
assert.equal(
  git("ls-remote", "--heads", "origin", `refs/heads/${branch}`).toString().split(/\s/)[0],
  sourceCommit, "Push the source freeze before capture",
);
assert.deepEqual(
  git("diff", "--name-only", protocol.baseline, "--", "src").toString().trim().split(/\r?\n/),
  ["src/browser/cache.ts"],
);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "client-fixtures.ts", "run.ts", "tsconfig.json", "baseline-vitest.config.ts"]
    .map((file) => `benchmarks/mutation-aware-cache-hydration/${file}`),
  "benchmarks/caller-owned-read-results/fixtures.ts",
  "benchmarks/read-bundle-coalescing/fixtures.ts",
  "tests/browser-cache-hydration.test.ts", "tests/e2e/cache-hydration.spec.ts",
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
const baseline = (await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`))
  .TieredObjectCache as CacheClass;
const startedAt = new Date().toISOString();
const started = performance.now();
const rows: Array<Awaited<ReturnType<typeof runScenario>> & {
  arm: "baseline" | "candidate"; replicate: number;
}> = [];
const defects = new Set<string>(protocol.matrix.defectScenarios);
const ordinary = new Set(["unchanged-hit", "unchanged-miss", "unrelated-set",
  "unrelated-delete", "same-policy", "warm-hit", "disabled-policy"]);
let fatal: string | null = null;
try {
  for (const [scenarioIndex, scenario] of scenarios.entries()) {
    for (const [shapeIndex, shape] of shapes.entries()) {
      for (const [policyIndex, policy] of (["content", "locations"] as const).entries()) {
        for (let replicate = 0; replicate < protocol.matrix.replicates; replicate += 1) {
          const arms = (scenarioIndex + shapeIndex + policyIndex + replicate) % 2
            ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
          for (const arm of arms) {
            assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
            rows.push({ arm, replicate, ...await runScenario(
              arm === "baseline" ? baseline : TieredObjectCache, scenario, shape, policy,
            ) });
            assert.ok(rows.reduce((sum, row) => sum + row.persistentOperations.length, 0) <=
              protocol.limits.maximumPersistentCalls, "Persistent operation cap exceeded");
          }
        }
      }
    }
    console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = String(error); }
const key = (row: typeof rows[number]) => `${row.scenario}/${row.shape}/${row.policy}/${row.replicate}`;
const baselineRows = new Map(rows.filter((row) => row.arm === "baseline").map((row) => [key(row), row]));
const candidateRows = new Map(rows.filter((row) => row.arm === "candidate").map((row) => [key(row), row]));
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id);
  const lookups = (row: typeof before) => row.memoryOperations.filter((operation) => operation.operation === "get").length;
  const affected = before.scenario === "four-readers-set" ? 4 : 1;
  return {
    id, persistentEqual: Boolean(after && isDeepStrictEqual(before.persistentOperations, after.persistentOperations)),
    controlWorkEqual: !ordinary.has(before.scenario) || Boolean(after &&
      isDeepStrictEqual(before.memoryOperations, after.memoryOperations) &&
      isDeepStrictEqual(before.copies, after.copies)),
    lookupBounded: Boolean(after && lookups(after) >= lookups(before) &&
      lookups(after) - lookups(before) <= (defects.has(before.scenario) || before.scenario === "miss-then-set" ? affected : 0)),
    invalidatedCopiesRejected: !defects.has(before.scenario) || Boolean(after &&
      after.copies.every((copy) => copy.phase === "reading" || !copy.oldInput)),
  };
});
const sourceUnchanged = isDeepStrictEqual(source, await inventory());
const summary = scenarios.map((scenario) => {
  const armSummary = (arm: "baseline" | "candidate") => {
    const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
    return {
      trials: selected.length, correct: selected.filter((row) => row.correct).length,
      persistentCalls: selected.reduce((sum, row) => sum + row.persistentOperations.length, 0),
      memoryLookups: selected.reduce((sum, row) => sum + row.memoryOperations.filter((operation) => operation.operation === "get").length, 0),
      copyCalls: selected.reduce((sum, row) => sum + row.copies.length, 0),
      copyInputBytes: selected.reduce((sum, row) => sum + row.copies.reduce((total, copy) => total + copy.bytes, 0), 0),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const complete = fatal === null && sourceUnchanged && rows.length === protocol.matrix.trialsPerArm * 2 &&
  baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm &&
  rows.every((row) => row.error === null && row.bookkeepingBounded && row.finalTrackedKeys === 0 &&
    (row.arm === "candidate" ? row.correct && row.preferredMemory && row.trackingPresent
      : row.correct !== defects.has(row.scenario))) &&
  pairs.every((pair) => pair.persistentEqual && pair.controlWorkEqual && pair.lookupBounded && pair.invalidatedCopiesRejected);
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline,
  baselineCacheSha256: sha(historical), sourceCommit, source, sourceUnchanged,
  complete, fatal, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "shape", "policy", "replicate", "correct", "error",
  "persistentCalls", "memoryLookups", "copyCalls", "copyInputBytes", "finalTrackedKeys"];
const csv = rows.map((row) => [
  row.arm, row.scenario, row.shape, row.policy, row.replicate, row.correct, row.error ?? "",
  row.persistentOperations.length, row.memoryOperations.filter((operation) => operation.operation === "get").length,
  row.copies.length, row.copies.reduce((sum, copy) => sum + copy.bytes, 0), row.finalTrackedKeys,
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map((row) =>
  row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n", { flag: "wx" });
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  const before = row.baseline.trials - row.baseline.correct;
  const after = row.candidate.trials - row.candidate.correct;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="215" y="${y}" width="${before * 20}" height="12" fill="#b34735"/><text x="${222 + before * 20}" y="${y + 10}">${before}</text>` +
    `<rect x="215" y="${y + 15}" width="${after * 20}" height="12" fill="#287c67"/><text x="${222 + after * 20}" y="${y + 25}">${after}</text>`;
});
await writeFile(`${stem}-failures.svg`, [
  '<svg xmlns="http://www.w3.org/2000/svg" width="700" height="780" viewBox="0 0 700 780" role="img" aria-labelledby="title description">',
  '<title id="title">Incorrect cache-hydration trials by schedule</title>',
  '<desc id="description">Eighteen trials per arm and schedule. Upper red bars are baseline; lower green bars are candidate. Exact counts appear beside bars.</desc>',
  '<rect width="700" height="780" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Incorrect cache-hydration trials</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green). Lower is better.</text>',
  ...bars, '<text x="16" y="759">Source: paired raw trial rows. Structural local qualification, not a latency result.</text>',
  '</g></svg>\n',
].join("\n"), { flag: "wx" });
console.log(JSON.stringify({ complete, fatal, rows: rows.length, sourceCommit, summary }));
if (!complete) process.exitCode = 1;
