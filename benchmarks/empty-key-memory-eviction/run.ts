import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import { currentRuntime, runTrial, scenarios, type Payload, type Pressure, type Runtime } from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const git = (...args: string[]) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const normal = (value: string | Buffer) => value.toString().replace(/\r\n/g, "\n");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "Provide --output with an unused JSON filename");
const output = path.resolve(values.output), stem = output.slice(0, -5);
assert.equal(path.dirname(output), path.join(here, "results"));
assert.equal(path.extname(output), ".json");
for (const file of [output, `${stem}-trials.csv`, `${stem}-contracts.svg`, `${stem}-growth.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolText = normal(await readFile(path.join(here, "protocol.json"), "utf8")), protocol = JSON.parse(protocolText);
const sourceCommit = git("rev-parse", "HEAD").toString().trim();
assert.equal(git("rev-parse", "--abbrev-ref", "HEAD").toString().trim(), "HEAD", "Capture requires a detached source checkout");
assert.deepEqual(scenarios, protocol.matrix.scenarios);
assert.deepEqual(protocol.matrix.pressure, ["entries", "bytes"]);
assert.deepEqual(protocol.matrix.payloads, ["ascii", "multibyte"]);
assert.deepEqual(protocol.matrix.capacities, [1, 8]);
assert.deepEqual(git("diff", "--name-only", protocol.baseline, "--", "src").toString().trim().split(/\r?\n/), ["src/browser/cache.ts"]);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "factory-fixtures.ts", "native-fixtures.ts", "run.ts",
    "verify.mjs", "tsconfig.json", "baseline-vitest.config.ts"].map(file => `benchmarks/empty-key-memory-eviction/${file}`),
  "tests/browser-memory-empty-key.test.ts", "tests/e2e/cache-empty-key.spec.ts", "vitest.config.ts", "playwright.config.ts",
])].sort();
async function inventory() {
  return Promise.all(inputs.map(async file => ({
    path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/")), "utf8"))),
  })));
}
const source = await inventory();
for (const file of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${file.path}`))), file.sha256, `Uncommitted input: ${file.path}`);
const historical = normal(git("show", `${protocol.baseline}:src/browser/cache.ts`));
const compiled = ts.transpileModule(historical, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
assert.ok(!/^\s*import\s/m.test(compiled), "Historical cache must have no runtime imports");
const module = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const baseline: Runtime = { MemoryObjectCache: module.MemoryObjectCache, NamespacedMemoryObjectCache: module.NamespacedMemoryObjectCache };
type Row = ReturnType<typeof runTrial> & { arm: "baseline" | "candidate"; replicate: number };
const rows: Row[] = [];
const startedAt = new Date().toISOString(), started = performance.now();
let fatal: string | null = null, attemptedCase: object | null = null, rootCalls = 0;
try {
  for (const [s, scenario] of scenarios.entries()) for (const [p, pressure] of (protocol.matrix.pressure as Pressure[]).entries()) {
    for (const [v, payload] of (protocol.matrix.payloads as Payload[]).entries()) for (const [c, capacity] of (protocol.matrix.capacities as number[]).entries()) {
      for (let replicate = 0; replicate < protocol.matrix.replicates; replicate++) {
        const arms = (s + p + v + c + replicate) % 2 ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
        for (const arm of arms) {
          attemptedCase = { arm, scenario, pressure, payload, capacity, replicate };
          assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
          const row = runTrial(arm === "baseline" ? baseline : currentRuntime, scenario, pressure, payload, capacity);
          rows.push({ arm, replicate, ...row }); rootCalls += row.work.rootCalls + row.verification.rootCalls;
          assert.ok(rootCalls <= protocol.limits.maximumRootCalls, "Root call cap exceeded");
        }
      }
    }
    if (p === protocol.matrix.pressure.length - 1) console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = error instanceof Error ? error.stack ?? error.message : String(error); }
const key = (row: Row) => `${row.scenario}/${row.pressure}/${row.payload}/${row.capacity}/${row.replicate}`;
const baselineRows = new Map(rows.filter(row => row.arm === "baseline").map(row => [key(row), row]));
const candidateRows = new Map(rows.filter(row => row.arm === "candidate").map(row => [key(row), row]));
const setClones = (row: Row) => row.work.steps.flatMap(step => step.events).filter(event => event.event === "clone" && event.method === "set");
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id), ordinary = protocol.matrix.ordinaryControls.includes(before.scenario);
  return {
    id, acceptedSetClonesEqual: Boolean(after && isDeepStrictEqual(setClones(before), setClones(after))),
    workClonesEqual: Boolean(after && isDeepStrictEqual(before.work.clones, after.work.clones)),
    ordinaryWorkEqual: ordinary ? Boolean(after && isDeepStrictEqual(before.work, after.work) && isDeepStrictEqual(before.verification, after.verification)) : null,
    baselineCorrect: before.correct, candidateCorrect: Boolean(after?.correct),
  };
});
const summary = scenarios.map(scenario => {
  const armSummary = (arm: Row["arm"]) => {
    const selected = rows.filter(row => row.scenario === scenario && row.arm === arm);
    return {
      trials: selected.length, contracts: selected.filter(row => row.correct).length,
      workBudgets: selected.filter(row => row.work.budgetPass).length,
      finalMatches: selected.filter(row => isDeepStrictEqual(row.work.steps.at(-1)!.actual, row.work.steps.at(-1)!.expected)).length,
      peakEntries: Math.max(0, ...selected.map(row => row.work.peakEntries)), peakBytes: Math.max(0, ...selected.map(row => row.work.peakBytes)),
      workRootCalls: selected.reduce((sum, row) => sum + row.work.rootCalls, 0),
      allRootCalls: selected.reduce((sum, row) => sum + row.work.rootCalls + row.verification.rootCalls, 0),
      workClones: selected.reduce((sum, row) => sum + row.work.clones.calls, 0),
      workCloneInputBytes: selected.reduce((sum, row) => sum + row.work.clones.inputBytes, 0),
      allClones: selected.reduce((sum, row) => sum + row.work.clones.calls + row.verification.clones.calls, 0),
      evictions: selected.reduce((sum, row) => sum + row.work.steps.at(-1)!.actual.stats.evictions, 0),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const primary = [...baselineRows.values()].filter(row => row.scenario === "empty-oldest-pressure");
const gates = {
  sourceUnchanged: isDeepStrictEqual(source, await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
  allCandidateContracts: [...candidateRows.values()].every(row => row.correct && row.work.budgetPass && row.verification.budgetPass),
  baselinePrimaryReproduced: primary.length === 24 && primary.every(row => !row.work.budgetPass),
  pairedWork: pairs.every(pair => pair.acceptedSetClonesEqual && pair.workClonesEqual && pair.ordinaryWorkEqual !== false && pair.candidateCorrect),
  withinLimits: rootCalls <= protocol.limits.maximumRootCalls && performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
};
const complete = fatal === null && Object.values(gates).every(Boolean) && rows.length === protocol.matrix.trialsPerArm * 2 &&
  baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm;
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version, typescript: ts.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline, baselineCacheSha256: sha(historical),
  sourceCommit, source, complete, fatal, attemptedCase, rootCalls, gates, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "pressure", "payload", "capacity", "replicate", "contract", "workBudget",
  "finalEntries", "finalBytes", "evictions", "peakEntries", "peakBytes", "workRootCalls", "allRootCalls",
  "workClones", "workCloneInputBytes", "allClones"];
const csv = rows.map(row => [
  row.arm, row.scenario, row.pressure, row.payload, row.capacity, row.replicate, row.correct, row.work.budgetPass,
  row.work.steps.at(-1)!.actual.stats.entries, row.work.steps.at(-1)!.actual.stats.bytes, row.work.steps.at(-1)!.actual.stats.evictions,
  row.work.peakEntries, row.work.peakBytes, row.work.rootCalls, row.work.rootCalls + row.verification.rootCalls,
  row.work.clones.calls, row.work.clones.inputBytes, row.work.clones.calls + row.verification.clones.calls,
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map(row => row.join(",")).join("\n") + "\n", { flag: "wx" });
const contractSvg = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="700" viewBox="0 0 800 700" role="img">',
  '<title>Memory LRU contract passes</title><desc>All 24 paired trials per recipe; raw logical-cache contracts, not timings.</desc>',
  '<rect width="800" height="700" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
  '<text x="20" y="28" font-size="18">Memory LRU contract passes (24 per recipe)</text>',
  '<text x="320" y="52" fill="#4267a4">Baseline</text><text x="420" y="52" fill="#24834b">Candidate</text>',
  ...summary.flatMap((item, index) => {
    const y = 82 + index * 36;
    return [`<text x="20" y="${y + 6}">${item.scenario}</text>`,
      `<rect x="320" y="${y - 7}" width="${item.baseline.contracts * 12}" height="8" fill="#4267a4"/>`,
      `<rect x="320" y="${y + 3}" width="${item.candidate.contracts * 12}" height="8" fill="#24834b"/>`,
      `<text x="620" y="${y + 6}">${item.baseline.contracts} / ${item.candidate.contracts}</text>`];
  }),
  '<text x="20" y="682">Three deterministic replicates; no production-frequency or physical-heap inference.</text></g></svg>\n',
].join("\n");
await writeFile(`${stem}-contracts.svg`, contractSvg, { flag: "wx" });
const growthRows = (["baseline", "candidate"] as const).map(arm => rows.find(row =>
  row.arm === arm && row.scenario === "empty-oldest-burst" && row.pressure === "entries" &&
  row.payload === "ascii" && row.capacity === 8 && row.replicate === 0)!);
const point = (index: number, entries: number) => `${(80 + index / 33 * 600).toFixed(2)},${(250 - entries / 33 * 180).toFixed(2)}`;
const growthSvg = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="330" viewBox="0 0 800 330" role="img">',
  '<title>Logical resident growth under an eight-entry budget</title><desc>Preselected empty-oldest burst, entry pressure, ASCII, capacity 8, replicate 0.</desc>',
  '<rect width="800" height="330" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
  '<text x="20" y="28" font-size="18">Logical residents under an eight-entry budget</text>',
  '<text x="80" y="50" fill="#4267a4">Baseline</text><text x="180" y="50" fill="#24834b">Candidate</text>',
  '<path d="M80 65V250H690" fill="none" stroke="#17212b"/>',
  `<path d="M80 ${(250 - 8 / 33 * 180).toFixed(2)}H690" stroke="#777" stroke-dasharray="5 4"/><text x="695" y="${(254 - 8 / 33 * 180).toFixed(2)}">budget 8</text>`,
  ...growthRows.map((row, index) => `<polyline points="${[point(0, 0), ...row.work.steps.map((step, i) => point(i + 1, step.actual.stats.entries))].join(" ")}" fill="none" stroke="${index ? "#24834b" : "#4267a4"}" stroke-width="3"/>`),
  ...[0, 8, 16, 24, 33].flatMap(value => [
    `<text x="${(76 + value / 33 * 600).toFixed(2)}" y="270">${value}</text>`,
    `<text x="48" y="${(254 - value / 33 * 180).toFixed(2)}">${value}</text>`,
  ]),
  '<text x="280" y="295">Fitting sets, including the raw empty seed</text>',
  '<text x="20" y="320">Logical retained objects only; payload accounting is unchanged.</text></g></svg>\n',
].join("\n");
await writeFile(`${stem}-growth.svg`, growthSvg, { flag: "wx" });
console.log(JSON.stringify({ complete, rows: rows.length, pairs: pairs.length, rootCalls, gates, summary }));
assert.ok(complete, fatal ?? "Comparative gates failed");
