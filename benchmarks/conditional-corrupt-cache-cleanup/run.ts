import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript";
import { IndexedDbObjectCache } from "../../src/browser/cache.js";
import { runTrial, scenarios, type CacheClass, type Limit, type Policy, type Shape } from "./fixtures.js";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const git = (...arguments_: string[]) => execFileSync("git", ["--no-pager", ...arguments_], { cwd: root, maxBuffer: 32 * 1024 * 1024 });
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const normal = (value: string | Buffer) => value.toString().replace(/\r\n/g, "\n");
const { values } = parseArgs({ options: { output: { type: "string" } } });
assert.ok(values.output, "Provide --output with an unused JSON filename");
const output = path.resolve(values.output);
assert.equal(path.dirname(output), path.join(here, "results"));
assert.equal(path.extname(output), ".json");
const stem = output.slice(0, -5);
for (const file of [output, `${stem}-trials.csv`, `${stem}-outcomes.svg`]) {
  try { await access(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
  throw new Error(`Evidence already exists: ${path.basename(file)}`);
}
const protocolText = normal(await readFile(path.join(here, "protocol.json"), "utf8"));
const protocol = JSON.parse(protocolText), sourceCommit = git("rev-parse", "HEAD").toString().trim();
assert.deepEqual(scenarios, protocol.matrix.scenarios);
assert.deepEqual(protocol.matrix.policies, ["content", "locations"]);
assert.deepEqual(protocol.matrix.limits, ["unbounded", "bounded"]);
assert.deepEqual(protocol.matrix.shapes, ["head", "branch"]);
assert.deepEqual(git("diff", "--name-only", protocol.baseline, "--", "src").toString().trim().split(/\r?\n/), ["src/browser/cache.ts"]);
const inputs = [...new Set([
  ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
  ...["protocol.json", "fixtures.ts", "native-fixtures.ts", "run.ts", "tsconfig.json", "baseline-vitest.config.ts"]
    .map((file) => `benchmarks/conditional-corrupt-cache-cleanup/${file}`),
  "tests/browser-cache-corrupt-read.test.ts", "tests/e2e/cache-corrupt-read.spec.ts",
  "vitest.config.ts", "playwright.config.ts",
])].sort();
async function inventory() {
  return Promise.all(inputs.map(async (file) => ({
    path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/")), "utf8"))),
  })));
}
const source = await inventory();
for (const input of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted input: ${input.path}`);
const historical = normal(git("show", `${protocol.baseline}:src/browser/cache.ts`));
const compiled = ts.transpileModule(historical, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
assert.ok(!/^\s*import\s/m.test(compiled), "Baseline cache must have no runtime imports");
const baseline = (await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`)).IndexedDbObjectCache as CacheClass;
type Trial = Awaited<ReturnType<typeof runTrial>>;
type Event = Trial["events"][number];
function stats(row: Trial, phase: string) {
  const events = row.events.filter((event) => event.phase === phase);
  const count = (match: (event: Event) => boolean) => events.filter(match).length;
  return {
    readonly: count((event) => event.event === "transaction" && event.mode === "readonly"),
    readwrite: count((event) => event.event === "transaction" && event.mode === "readwrite"),
    objectGets: count((event) => event.event === "request" && event.store === "objects" && event.method === "get"),
    objectPuts: count((event) => event.event === "request" && event.store === "objects" && event.method === "put"),
    objectDeletes: count((event) => event.event === "request" && event.store === "objects" && event.method === "delete"),
    namespaceScans: count((event) => event.event === "request" && event.store === "objects" && (event.method === "getAll" || event.method === "openKeyCursor")),
    keyRequests: count((event) => event.event === "request" && event.store === "keys"),
    comparisons: count((event) => event.event === "compare"),
    encryptions: count((event) => event.event === "encrypt"),
    decryptions: count((event) => event.event === "decrypt"),
    decryptFailures: count((event) => event.event === "decrypt-failed"),
    objectRequests: count((event) => event.event === "request" && event.store === "objects"),
    aborts: count((event) => event.event === "abort"),
  };
}
type Row = Trial & { arm: "baseline" | "candidate"; replicate: number; work: ReturnType<typeof stats>; coldWork: ReturnType<typeof stats> };
const rows: Row[] = [];
const protectedRecipes = new Set<string>(protocol.matrix.protectedScenarios);
const startedAt = new Date().toISOString(), started = performance.now();
let fatal: string | null = null, attemptedCase: object | null = null;
try {
  for (const [s, scenario] of scenarios.entries()) for (const [p, policy] of (protocol.matrix.policies as Policy[]).entries()) {
    for (const [l, limit] of (protocol.matrix.limits as Limit[]).entries()) for (const [h, shape] of (protocol.matrix.shapes as Shape[]).entries()) {
      for (let replicate = 0; replicate < protocol.matrix.replicates; replicate++) {
        const arms = (s + p + l + h + replicate) % 2 ? ["candidate", "baseline"] as const : ["baseline", "candidate"] as const;
        for (const arm of arms) {
          attemptedCase = { arm, scenario, policy, limit, shape, replicate };
          assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Matrix deadline exceeded");
          const row = await runTrial(arm === "baseline" ? baseline : IndexedDbObjectCache, scenario, policy, limit, shape);
          rows.push({ arm, replicate, ...row, work: stats(row, "work"), coldWork: stats(row, "verification") });
          assert.ok(rows.reduce((sum, item) => sum + item.work.objectRequests + item.coldWork.objectRequests, 0)
            <= protocol.limits.maximumRecordedObjectRequests, "Object request cap exceeded");
        }
      }
    }
    if (p === protocol.matrix.policies.length - 1) console.log(`Captured ${scenario}: ${rows.length}/${protocol.matrix.trialsPerArm * 2} rows`);
  }
} catch (error) { fatal = String(error); }
const key = (row: Row) => `${row.scenario}/${row.policy}/${row.limit}/${row.shape}/${row.replicate}`;
const baselineRows = new Map(rows.filter((row) => row.arm === "baseline").map((row) => [key(row), row]));
const candidateRows = new Map(rows.filter((row) => row.arm === "candidate").map((row) => [key(row), row]));
const workTransactions = (row: Row) => row.events.filter((event) => event.phase === "work" && event.event === "transaction")
  .map(({ mode, stores }) => ({ mode, stores }));
const cryptoWork = (row: Row) => row.events.filter((event) => event.phase === "work" &&
  ["encrypt", "decrypt", "decrypted", "decrypt-failed"].includes(event.event))
  .map(({ event, id, error }) => ({ event, id, error })).sort((a, b) => a.id! - b.id! || a.event.localeCompare(b.event));
const requests = (row: Row) => {
  const counts: Record<string, number> = {};
  for (const event of row.events.filter((event) => event.phase === "work" && event.event === "request")) {
    const name = `${event.store}/${event.method}/${event.key ?? ""}`;
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
};
function stateShape(snapshot: Trial["afterRead"]) {
  const shapeBinary = (value: Trial["afterRead"]["objects"][number]["iv"]) =>
    typeof value.hex === "string" ? { kind: "binary", bytes: value.hex.length / 2 } : { kind: "other", value: value.value };
  return {
    keys: snapshot.keys,
    objects: snapshot.objects.map(({ iv, ciphertext, ...metadata }) =>
      ({ ...metadata, iv: shapeBinary(iv), ciphertext: shapeBinary(ciphertext) })),
  };
}
const pairs = [...baselineRows].map(([id, before]) => {
  const after = candidateRows.get(id);
  const eligible = !["subclass-delete-control", "malformed-binary-control", "successful-read", "cache-miss"].includes(before.scenario);
  const extraGets = eligible ? before.scenario === "two-failed-readers" ? 2 : 1 : 0;
  const skippedDeletes = eligible && before.scenario !== "unchanged-corrupt" ? extraGets : 0;
  const expectedRequests = requests(before), get = `objects/get/p15:${before.key}`, remove = `objects/delete/p15:${before.key}`;
  if (extraGets) expectedRequests[get] = (expectedRequests[get] ?? 0) + extraGets;
  if (skippedDeletes) {
    expectedRequests[remove] = (expectedRequests[remove] ?? 0) - skippedDeletes;
    if (!expectedRequests[remove]) delete expectedRequests[remove];
  }
  return {
    id, extraGets, skippedDeletes,
    fixtureStateShapesEqual: Boolean(after && isDeepStrictEqual(stateShape(before.seeded), stateShape(after.seeded)) &&
      isDeepStrictEqual(stateShape(before.beforeCleanup), stateShape(after.beforeCleanup))),
    actionMemoryCopiesMetricsEqual: Boolean(after && isDeepStrictEqual(before.action, after.action)),
    workCryptoEqual: Boolean(after && isDeepStrictEqual(cryptoWork(before), cryptoWork(after))),
    transactionPlanEqual: Boolean(after && isDeepStrictEqual(workTransactions(before), workTransactions(after))),
    requestDeltaCorrect: Boolean(after && isDeepStrictEqual(expectedRequests, requests(after))),
    declaredOutcomeOnly: protectedRecipes.has(before.scenario) || Boolean(after &&
      isDeepStrictEqual(stateShape(before.afterRead), stateShape(after.afterRead)) && isDeepStrictEqual(before.cold, after.cold)),
    legacyHooksEqual: Boolean(after && before.delegatedDeletes === after.delegatedDeletes),
    ordinaryWorkEqual: !["successful-read", "cache-miss"].includes(before.scenario) || Boolean(after &&
      before.work.readonly === 1 && before.work.readwrite === 0 && before.work.objectGets === 1 &&
      before.work.objectRequests === 1 && before.work.keyRequests === 0 &&
      isDeepStrictEqual(before.work, after.work) && isDeepStrictEqual(before.verification, after.verification)),
  };
});
const sourceUnchanged = isDeepStrictEqual(source, await inventory());
const summary = scenarios.map((scenario) => {
  const armSummary = (arm: Row["arm"]) => {
    const selected = rows.filter((row) => row.scenario === scenario && row.arm === arm);
    const sum = (get: (row: Row) => number) => selected.reduce((total, row) => total + get(row), 0);
    return {
      trials: selected.length, correct: sum((row) => Number(row.correct)), coldCorrect: sum((row) => Number(row.coldCorrect)),
      readonly: sum((row) => row.work.readonly), readwrite: sum((row) => row.work.readwrite),
      objectGets: sum((row) => row.work.objectGets), objectDeletes: sum((row) => row.work.objectDeletes),
      comparisons: sum((row) => row.work.comparisons), decryptFailures: sum((row) => row.work.decryptFailures),
      cloneCalls: sum((row) => row.action.cloneCalls), cloneInputBytes: sum((row) => row.action.cloneInputBytes),
    };
  };
  return { scenario, baseline: armSummary("baseline"), candidate: armSummary("candidate") };
});
const complete = fatal === null && sourceUnchanged && rows.length === protocol.matrix.trialsPerArm * 2 &&
  baselineRows.size === protocol.matrix.trialsPerArm && candidateRows.size === protocol.matrix.trialsPerArm &&
  rows.every((row) => row.correct === (row.arm === "candidate" || !protectedRecipes.has(row.scenario))) &&
  pairs.every(({ id: _id, extraGets: _gets, skippedDeletes: _skips, ...gates }) => Object.values(gates).every(Boolean));
const result = {
  schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version },
  protocolSha256: sha(protocolText), baseline: protocol.baseline, baselineCacheSha256: sha(historical),
  sourceCommit, source, sourceUnchanged, complete, fatal, attemptedCase, summary, pairs, rows,
};
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
const header = ["arm", "scenario", "policy", "limit", "shape", "replicate",
  "correct", "stateCorrect", "coldCorrect", "pendingReturnCorrect", "workReadonly", "workReadwrite",
  "workObjectGets", "workObjectPuts", "workObjectDeletes", "workNamespaceScans", "workComparisons",
  "workDecryptions", "workDecryptFailures", "actionClones", "actionCloneInputBytes",
  "persistentErrors", "persistentAvailable", "delegatedDeletes", "coldObjectGets", "coldObjectDeletes"];
const csv = rows.map((row) => [
  row.arm, row.scenario, row.policy, row.limit, row.shape, row.replicate,
  row.correct, row.stateCorrect, row.coldCorrect, row.returnCorrect, row.work.readonly, row.work.readwrite,
  row.work.objectGets, row.work.objectPuts, row.work.objectDeletes, row.work.namespaceScans, row.work.comparisons,
  row.work.decryptions, row.work.decryptFailures, row.action.cloneCalls, row.action.cloneInputBytes,
  row.action.metrics.persistentErrors, row.action.metrics.persistentAvailable, row.delegatedDeletes,
  row.coldWork.objectGets, row.coldWork.objectDeletes,
]);
await writeFile(`${stem}-trials.csv`, [header, ...csv].map((row) =>
  row.map((field) => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n", { flag: "wx" });
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="235" y="${y}" width="${row.baseline.correct * 15}" height="12" fill="#b34735"/><text x="${242 + row.baseline.correct * 15}" y="${y + 10}">${row.baseline.correct}/24</text>` +
    `<rect x="235" y="${y + 15}" width="${row.candidate.correct * 15}" height="12" fill="#287c67"/><text x="${242 + row.candidate.correct * 15}" y="${y + 25}">${row.candidate.correct}/24</text>`;
});
await writeFile(`${stem}-outcomes.svg`, [
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="700" viewBox="0 0 800 700" role="img" aria-labelledby="title description">',
  '<title id="title">Conditional failed-read cleanup qualification</title>',
  '<desc id="description">Qualified outcomes out of 24 trials per arm and recipe. Baseline is upper red; candidate is lower green. Legacy controls retain their declared exceptions. This is not a production failure rate.</desc>',
  '<rect width="800" height="700" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Snapshot retention, deletion and declared cold outcomes</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green). Legacy exceptions are controls.</text>',
  ...bars, '<text x="16" y="683">Source: raw encrypted-state/event rows. Controlled correctness schedules, not latency measurements.</text>',
  '</g></svg>\n',
].join("\n"), { flag: "wx" });
console.log(JSON.stringify({ complete, fatal, rows: rows.length, sourceCommit, summary }));
if (!complete) process.exitCode = 1;
