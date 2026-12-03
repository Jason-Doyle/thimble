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
for (const file of [output, `${stem}-trials.csv`, `${stem}-retention.svg`]) {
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
    .map((file) => `benchmarks/oversized-memory-admission/${file}`),
  "tests/browser-memory-admission.test.ts", "tests/e2e/memory-admission.spec.ts",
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
const startedAt = new Date().toISOString();
const started = performance.now();
type Row = Awaited<ReturnType<typeof runTrial>> & { arm: "baseline" | "candidate"; replicate: number };
const rows: Row[] = [];
const defects = new Set<string>(protocol.matrix.defectScenarios);
const ordinary = new Set<string>(protocol.matrix.ordinaryWorkControls);
let fatal: string | null = null;
let attemptedCase: object | null = null;
try {
  for (const [scenarioIndex, scenario] of scenarios.entries()) {
    for (const [budgetIndex, budget] of (protocol.matrix.maxBytes as number[]).entries()) {
      for (const [payloadIndex, payload] of (["ascii", "multibyte"] as const).entries()) {
        for (const [policyIndex, policy] of (["content", "locations"] as const).entries()) {
          for (let replicate = 0; replicate < protocol.matrix.replicates; replicate += 1) {
            const arms = (scenarioIndex + budgetIndex + payloadIndex + policyIndex + replicate) % 2
              ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
            for (const arm of arms) {
              attemptedCase = { arm, scenario, budget, payload, policy, replicate };
              assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
              rows.push({ arm, replicate, ...await runTrial(
                arm === "baseline" ? baseline : candidate, scenario, budget, payload, policy,
              ) });
              assert.ok(rows.reduce((sum, row) => sum + row.persistentOperations.length, 0) <=
                protocol.limits.maximumPersistentCalls, "Persistent operation cap exceeded");
            }
          }
        }
      }
    }
    console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = String(error); }
const key = (row: Row) => `${row.scenario}/${row.maxBytes}/${row.payload}/${row.policy}/${row.replicate}`;
const baselineRows = new Map(rows.filter((row) => row.arm === "baseline").map((row) => [key(row), row]));
const candidateRows = new Map(rows.filter((row) => row.arm === "candidate").map((row) => [key(row), row]));
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id);
  return {
    id,
    persistentEqual: Boolean(after && isDeepStrictEqual(before.persistentOperations, after.persistentOperations) &&
      isDeepStrictEqual(before.persisted, after.persisted) && isDeepStrictEqual(before.readResult, after.readResult)),
    ordinaryWorkEqual: !ordinary.has(before.scenario) || Boolean(after &&
      isDeepStrictEqual(before.memoryOperations, after.memoryOperations) &&
      isDeepStrictEqual(before.copies, after.copies) && isDeepStrictEqual(before.metrics, after.metrics)),
    oversizedCopiesRejected: Boolean(after && after.copies.every((copy) => !copy.oversized)),
    rejectionEvictionsZero: !defects.has(before.scenario) && before.scenario !== "replacement-only" ||
      Boolean(after && after.admissionStats.evictions === after.beforeStats.evictions),
  };
});
const sourceUnchanged = isDeepStrictEqual(source, await inventory());
const summary = scenarios.map((scenario) => {
  const armSummary = (arm: Row["arm"]) => {
    const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
    return {
      trials: selected.length, correct: selected.filter((row) => row.correct).length,
      retainedEntries: selected.reduce((sum, row) => sum + row.retained.length, 0),
      persistentCalls: selected.reduce((sum, row) => sum + row.persistentOperations.length, 0),
      memoryEvictions: selected.reduce((sum, row) => sum + row.stats.evictions, 0),
      copyCalls: selected.reduce((sum, row) => sum + row.copies.length, 0),
      copyInputBytes: selected.reduce((sum, row) => sum + row.copies.reduce((total, copy) => total + copy.bytes, 0), 0),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const complete = fatal === null && sourceUnchanged && rows.length === protocol.matrix.trialsPerArm * 2 &&
  baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm &&
  rows.every((row) => row.arm === "candidate" ? row.correct : row.correct !== defects.has(row.scenario)) &&
  pairs.every((pair) => pair.persistentEqual && pair.ordinaryWorkEqual &&
    pair.oversizedCopiesRejected && pair.rejectionEvictionsZero);
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline,
  baselineCacheSha256: sha(historical), sourceCommit, source, sourceUnchanged,
  complete, fatal, attemptedCase, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "maxBytes", "payload", "policy", "replicate",
  "correct", "retainedEntries", "residentBytes", "memoryEvictions", "persistentCalls",
  "memoryGets", "memorySets", "memoryDeletes", "copyCalls", "copyInputBytes", "oversizedCopies"];
const csv = rows.map((row) => [
  row.arm, row.scenario, row.maxBytes, row.payload, row.policy, row.replicate,
  row.correct, row.retained.length, row.stats.bytes, row.stats.evictions, row.persistentOperations.length,
  ...["get", "set", "delete"].map((operation) => row.memoryOperations.filter((item) => item.operation === operation).length),
  row.copies.length, row.copies.reduce((sum, copy) => sum + copy.bytes, 0),
  row.copies.filter((copy) => copy.oversized).length,
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map((row) =>
  row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n", { flag: "wx" });
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  const before = row.baseline.retainedEntries, after = row.candidate.retainedEntries;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="215" y="${y}" width="${before * 7}" height="12" fill="#b34735"/><text x="${222 + before * 7}" y="${y + 10}">${before}</text>` +
    `<rect x="215" y="${y + 15}" width="${after * 7}" height="12" fill="#287c67"/><text x="${222 + after * 7}" y="${y + 25}">${after}</text>`;
});
await writeFile(`${stem}-retention.svg`, [
  '<svg xmlns="http://www.w3.org/2000/svg" width="700" height="700" viewBox="0 0 700 700" role="img" aria-labelledby="title description">',
  '<title id="title">Memory entries retained after each admission schedule</title>',
  '<desc id="description">Totals across 24 trials per arm and schedule. Upper red bars are baseline; lower green bars are candidate. Exact counts appear beside bars.</desc>',
  '<rect width="700" height="700" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Retained memory entries across 24 trials per arm</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green).</text>',
  ...bars, '<text x="16" y="683">Source: paired raw trial rows. Retention and local work, not heap or latency.</text>',
  '</g></svg>\n',
].join("\n"), { flag: "wx" });
console.log(JSON.stringify({ complete, fatal, rows: rows.length, sourceCommit, summary }));
if (!complete) process.exitCode = 1;
