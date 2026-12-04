import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allSpecs, canonical, caseId, isControl, nativeSpecs, recipes, runCase, safetyRecipes } from "./fixtures.ts";
import { expectedOutcomes, normalised, verifyObservation } from "./verify.mjs";
import { verifyPreparation } from "./preparation/replay.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild");
const normal = (value) => value.toString().replace(/\r\n/g, "\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const protocolBody = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
const { values } = parseArgs({ options: { output: { type: "string" }, preflight: { type: "boolean" }, "fake-indexeddb": { type: "boolean" } } });
const phases = ["setup", "exercise", "ownership", "cleanup"];
const metrics = ["persistentGets", "persistentCalls", "cacheGets", "memoryOperations", "objectStoreGets", "decryptions", "encryptions", "clones", "cloneBytes", "events"];
async function buildApi(commit) {
  const loaded = new Map();
  const built = await esbuild.build({
    absWorkingDir: root, stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p21-public-entry.ts", loader: "ts" },
    bundle: true, platform: "browser", format: "esm", target: "es2022", write: false,
    plugins: [{ name: "exact-revision-public-api", setup(build) {
      build.onLoad({ filter: /\.ts$/ }, async ({ path: filename }) => {
        const relative = path.relative(root, filename).replaceAll("\\", "/"); assert.ok(relative.startsWith("src/"));
        const contents = normal(commit ? git("show", `${commit}:${relative}`) : await readFile(filename));
        loaded.set(relative, sha(contents)); return { contents, loader: "ts" };
      });
    } }],
  });
  const code = built.outputFiles[0].text;
  return { api: await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),
    executable: { sha256: sha(code), code, loaded: [...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })) } };
}
if (values.preflight) {
  assert.ok(!values.output);
  const candidate = await buildApi(null), historical = await buildApi(protocol.baseline), observations = new Map();
  for (const spec of nativeSpecs()) {
    const row = await runCase(candidate.api, spec); verifyObservation(row, "candidate"); observations.set(row.id, row);
  }
  let compatibilityCases = 0;
  if (values["fake-indexeddb"]) {
    const fake = require("fake-indexeddb"), descriptors = new Map();
    try {
      for (const [key, value] of Object.entries(fake)) if (key === "indexedDB" || key.startsWith("IDB")) {
        descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      }
      for (const spec of nativeSpecs()) {
        const row = await runCase(candidate.api, spec, "indexeddb"), reference = observations.get(row.id);
        for (const key of ["id", "spec", "entries", "fatal", "inputsUnchanged", "outcomes", "ownership", "states", "tracking", "replacementSurvived", "metrics", "cleanup"]) {
          assert.equal(canonical(row[key]), canonical(reference[key]), `${row.id}: fake-IDB semantic/state preparation ${key}`);
        }
        compatibilityCases++;
      }
    } finally {
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
      }
    }
  }
  console.log(JSON.stringify({ preflight: true, candidateCases: observations.size, fakeIndexedDbSemanticStateCases: compatibilityCases,
    fakeIntrinsicClonesNotQualified: true, candidateModules: candidate.executable.loaded.length, baselineModules: historical.executable.loaded.length,
    preparation: await verifyPreparation(), esbuild: esbuild.version }));
} else {
  assert.ok(values.output && !values["fake-indexeddb"]);
  const output = path.resolve(values.output), stem = output.slice(0, -5);
  assert.equal(path.dirname(output), path.join(here, "results")); assert.equal(path.extname(output), ".json");
  const outputs = [output, `${stem}-trials.csv`, `${stem}-persistent-gets.svg`];
  for (const filename of outputs) {
    try { await access(filename); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error(`Evidence already exists: ${path.basename(filename)}`);
  }
  const sourceCommit = git("rev-parse", "HEAD").toString().trim();
  assert.equal(git("branch", "--show-current").toString().trim(), "", "Scored collection requires detached frozen source");
  assert.deepEqual(normal(git("diff", "--name-only", protocol.baseline, sourceCommit, "--", "src")).trim().split("\n"), ["src/browser/cache.ts"]);
  const inputs = [...new Set([
    ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
    ...["protocol.json", ".gitattributes", "fixtures.ts", "run.mjs", "verify.mjs", "verify.d.mts", "baseline-vitest.config.ts", "tsconfig.json",
      "preparation/first-prototype.patch", "preparation/first-prototype.json", "preparation/replay.mjs"].map((file) => `benchmarks/persistent-read-coalescing/${file}`),
    ".gitattributes", "tests/browser-persistent-reads.test.ts", "tests/browser-cache-hydration.test.ts", "tests/e2e/persistent-reads.spec.ts",
    "vitest.config.ts", "playwright.config.ts", "tsconfig.json", ".github/workflows/ci.yml",
  ])].sort();
  const inventory = () => Promise.all(inputs.map(async (file) => ({ path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/"))))) })));
  const source = await inventory();
  for (const input of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted frozen input: ${input.path}`);
  const startedAt = new Date().toISOString(), started = performance.now(), rows = [];
  let baseline, candidate, attemptedCase = null, fatal = null;
  try {
    baseline = await buildApi(protocol.baseline); candidate = await buildApi(sourceCommit);
    for (const [index, spec] of allSpecs().entries()) for (const arm of index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      attemptedCase = { arm, spec };
      assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Capture deadline exceeded");
      const row = { arm, expected: expectedOutcomes(spec), ...await runCase(arm === "baseline" ? baseline.api : candidate.api, spec) };
      rows.push(row); if (row.fatal) throw new Error(`${arm}/${row.id}: ${JSON.stringify(row.fatal)}`);
    }
  } catch (error) { fatal = { name: error.name, message: error.message, stack: error.stack }; }
  const pairs = allSpecs().map((spec) => {
    const before = rows.find((row) => row.arm === "baseline" && row.id === caseId(spec)), after = rows.find((row) => row.arm === "candidate" && row.id === caseId(spec));
    const control = isControl(spec);
    return { id: caseId(spec), control, controlWorkEqual: control ? Boolean(before && after && canonical(normalised(before)) === canonical(normalised(after))) : null };
  });
  const sum = (selected, phase) => Object.fromEntries(metrics.map((key) => [key, selected.reduce((sum, row) => sum + row.work[phase][key], 0)]));
  const summary = [...recipes, ...safetyRecipes].map((recipe) => ({ recipe, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const selected = rows.filter((row) => row.arm === arm && row.spec.recipe === recipe);
    return [arm, { trials: selected.length, all: sum(selected, "all"), phases: Object.fromEntries(phases.map((phase) => [phase, sum(selected, phase)])) }];
  })) }));
  const audit = (arm) => rows.filter((row) => row.arm === arm).every((row) => {
    try { return verifyObservation(row, arm); } catch (error) { fatal ??= { name: error.name, message: error.message, stack: error.stack }; return false; }
  });
  const gates = {
    sourceUnchanged: canonical(source) === canonical(await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
    candidateContracts: audit("candidate"), historicalContracts: audit("baseline"),
    controls: pairs.filter((pair) => pair.control).every((pair) => pair.controlWorkEqual),
    completeRows: rows.length === protocol.matrix.rawRows && pairs.length === 264 && pairs.filter((pair) => pair.control).length === 200,
    withinTimeLimit: performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
  };
  const header = ["arm", "recipe", "policy", "shape", "payload", "fanout", "replicate",
    ...["exercise", "all"].flatMap((phase) => metrics.map((key) => `${phase}.${key}`)),
    ...phases.flatMap((phase) => ["persistentGets", "clones", "cloneBytes", "events"].map((key) => `${phase}.${key}`))];
  const csv = [header, ...rows.map((row) => [row.arm, row.spec.recipe, row.spec.policy, row.spec.shape, row.spec.payload, row.spec.fanout, row.spec.replicate,
    ...["exercise", "all"].flatMap((phase) => metrics.map((key) => row.work[phase][key])),
    ...phases.flatMap((phase) => ["persistentGets", "clones", "cloneBytes", "events"].map((key) => row.work[phase][key]))])].map((cells) => cells.join(",")).join("\n") + "\n";
  const maximum = Math.max(1, ...summary.flatMap((entry) => ["baseline", "candidate"].map((arm) => entry[arm].phases.exercise.persistentGets)));
  const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="680" viewBox="0 0 1000 680" role="img">',
    '<title>Persistent delegate get calls</title><desc>All trials, including unchanged HEAD metadata and safety cases. Exercise counts, not timings.</desc>',
    '<rect width="1000" height="680" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Persistent delegate gets, including unchanged metadata controls</text>',
    '<text x="350" y="53" fill="#4267a4">Baseline</text><text x="460" y="53" fill="#24834b">Candidate</text>',
    ...summary.flatMap((entry, index) => {
      const y = 80 + index * 45;
      return [`<text x="20" y="${y + 13}">${entry.recipe}</text>`,
        ...["baseline", "candidate"].map((arm, n) => `<rect data-recipe="${entry.recipe}" data-arm="${arm}" data-count="${entry[arm].phases.exercise.persistentGets}" x="300" y="${y + n * 13}" width="${(entry[arm].phases.exercise.persistentGets / maximum * 500).toFixed(2)}" height="10" fill="${n ? "#24834b" : "#4267a4"}"/>`),
        `<text x="830" y="${y + 13}">${entry.baseline.phases.exercise.persistentGets} / ${entry.candidate.phases.exercise.persistentGets}</text>`];
    }), '<text x="20" y="660">Controlled schedules; no latency or production-frequency measurement.</text></g></svg>\n'].join("\n");
  const derivatives = outputs.slice(1).map((filename, index) => ({ path: path.basename(filename), sha256: sha([csv, svg][index]) }));
  const result = {
    schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
    environment: { platform: process.platform, osRelease: os.release(), arch: process.arch, node: process.version, esbuild: esbuild.version, typescript: require("typescript").version },
    protocolSha256: sha(protocolBody), protocolRevision: protocol.revision, baseline: protocol.baseline, sourceCommit, source,
    executables: { baseline: baseline?.executable, candidate: candidate?.executable },
    complete: fatal === null && Object.values(gates).every(Boolean), fatal, attemptedCase, gates, summary, pairs, rows, derivatives,
  };
  let body = JSON.stringify(result) + "\n";
  if (Buffer.byteLength(body) > protocol.limits.maximumRawBytes) { result.complete = false; result.fatal ??= { name: "Error", message: "Raw-byte limit exceeded" }; body = JSON.stringify(result) + "\n"; }
  await mkdir(path.dirname(output), { recursive: true });
  for (const [index, data] of [body, csv, svg].entries()) await writeFile(outputs[index], data, { flag: "wx" });
  console.log(JSON.stringify({ complete: result.complete, rows: rows.length, gates, rawBytes: Buffer.byteLength(body), fatal, summary }));
  assert.ok(result.complete, JSON.stringify(result.fatal ?? gates));
}
