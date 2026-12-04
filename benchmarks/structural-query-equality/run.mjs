import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allSpecs, canonical, caseId, completeControl, nativeSpecs, profiles, runCase, semanticControl } from "./fixtures.ts";
import { expectedOutcomes, normalised, verifyObservation } from "./verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild");
const normal = (body) => body.toString().replace(/\r\n/g, "\n");
const sha = (body) => createHash("sha256").update(body).digest("hex");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const protocolBody = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
const { values } = parseArgs({ options: { output: { type: "string" }, preflight: { type: "boolean" } } });
const phases = ["setup", "exercise", "ownership", "cleanup"];
const metrics = ["readerGets", "readerBytes", "cacheGets", "cacheSets", "memoryOperations", "clones", "cloneBytes", "stringifyCalls", "stringifyBytes", "localeCalls", "localeInputBytes", "events"];
const correctQueries = (row) => row.outcomes.filter((outcome, index) => canonical(outcome) === canonical(expectedOutcomes(row.spec, "candidate")[index])).length;
async function buildApi(commit) {
  const loaded = new Map();
  const built = await esbuild.build({
    absWorkingDir: root, stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p22-public-entry.ts", loader: "ts" },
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
  const candidate = await buildApi(null), historical = await buildApi(protocol.baseline), rows = [];
  for (const spec of allSpecs()) {
    const row = await runCase(candidate.api, spec); verifyObservation(row, "candidate"); rows.push(row);
  }
  console.log(JSON.stringify({ preflight: true, candidateCases: rows.length, candidatePrimaryQueries: rows.reduce((sum, row) => sum + correctQueries(row), 0),
    candidateModules: candidate.executable.loaded.length, baselineModules: historical.executable.loaded.length,
    candidateObservationBytes: rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0),
    candidateNativeObservationBytes: rows.filter((row) => row.spec.permutation === 0).reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0),
    nativeCasesPerEngine: nativeSpecs().length, esbuild: esbuild.version }));
} else {
  assert.ok(values.output);
  const output = path.resolve(values.output), stem = output.slice(0, -5);
  assert.equal(path.dirname(output), path.join(here, "results")); assert.equal(path.extname(output), ".json");
  const outputs = [output, `${stem}-trials.csv`, `${stem}-correct-queries.svg`, `${stem}-evaluator-stringify.svg`];
  for (const filename of outputs) {
    try { await access(filename); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error(`Evidence already exists: ${path.basename(filename)}`);
  }
  const sourceCommit = git("rev-parse", "HEAD").toString().trim();
  assert.equal(git("branch", "--show-current").toString().trim(), "", "Scored collection requires detached frozen source");
  assert.deepEqual(normal(git("diff", "--name-only", protocol.baseline, sourceCommit, "--", "src")).trim().split("\n"), ["src/query.ts"]);
  const inputs = [...new Set([
    ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
    ...["protocol.json", ".gitattributes", "fixtures.ts", "run.mjs", "verify.mjs", "verify.d.mts", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/structural-query-equality/${file}`),
    ".gitattributes", "tests/query-structural-equality.test.ts", "tests/query.test.ts", "tests/query-own-fields.test.ts", "tests/e2e/structural-equality.spec.ts",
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
      const row = { arm, expected: expectedOutcomes(spec, arm), ...await runCase(arm === "baseline" ? baseline.api : candidate.api, spec) };
      rows.push(row); if (row.fatal) throw new Error(`${arm}/${row.id}: ${JSON.stringify(row.fatal)}`);
    }
  } catch (error) { fatal = { name: error.name, message: error.message, stack: error.stack }; }
  const pairs = allSpecs().map((spec) => {
    const before = rows.find((row) => row.arm === "baseline" && row.id === caseId(spec)), after = rows.find((row) => row.arm === "candidate" && row.id === caseId(spec));
    const io = semanticControl(spec), complete = completeControl(spec);
    return { id: caseId(spec), ioControl: io, completeControl: complete,
      fixtureBytesEqual: Boolean(before && after && canonical(before.fixture) === canonical(after.fixture)),
      ioControlEqual: io ? Boolean(before && after && canonical(normalised(before, "io")) === canonical(normalised(after, "io"))) : null,
      completeControlEqual: complete ? Boolean(before && after && canonical(normalised(before)) === canonical(normalised(after))) : null };
  });
  const sum = (selected, phase) => Object.fromEntries(metrics.map((key) => [key, selected.reduce((sum, row) => sum + row.work[phase][key], 0)]));
  const summary = profiles.map((profile) => ({ profile, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const selected = rows.filter((row) => row.arm === arm && row.spec.profile === profile);
    return [arm, { trials: selected.length, correctQueries: selected.reduce((sum, row) => sum + correctQueries(row), 0),
      all: sum(selected, "all"), phases: Object.fromEntries(phases.map((phase) => [phase, sum(selected, phase)])),
      evaluatorExercise: sum(selected.filter((row) => row.spec.path === "evaluator"), "exercise") }];
  })) }));
  const audit = (arm) => rows.filter((row) => row.arm === arm).every((row) => {
    try { return verifyObservation(row, arm); } catch (error) { fatal ??= { name: error.name, message: error.message, stack: error.stack }; return false; }
  });
  const gates = {
    sourceUnchanged: canonical(source) === canonical(await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
    candidateContracts: audit("candidate"), historicalContracts: audit("baseline"),
    candidateCorrectQueries: rows.filter((row) => row.arm === "candidate").reduce((sum, row) => sum + correctQueries(row), 0) === 240,
    historicalCorrectQueries: rows.filter((row) => row.arm === "baseline").reduce((sum, row) => sum + correctQueries(row), 0) === 160,
    ioControls: pairs.filter((pair) => pair.ioControl).every((pair) => pair.ioControlEqual),
    completeControls: pairs.filter((pair) => pair.completeControl).every((pair) => pair.completeControlEqual),
    fixtureBytes: pairs.every((pair) => pair.fixtureBytesEqual),
    completeRows: rows.length === 120 && pairs.length === 60 && pairs.filter((pair) => pair.ioControl).length === 40 && pairs.filter((pair) => pair.completeControl).length === 10,
    withinTimeLimit: performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
  };
  const header = ["arm", "profile", "path", "permutation", "correctQueries", ...["exercise", "all"].flatMap((phase) => metrics.map((key) => `${phase}.${key}`)),
    ...phases.flatMap((phase) => ["clones", "cloneBytes", "stringifyCalls", "stringifyBytes", "localeCalls", "events"].map((key) => `${phase}.${key}`))];
  const csv = [header, ...rows.map((row) => [row.arm, row.spec.profile, row.spec.path, row.spec.permutation, correctQueries(row),
    ...["exercise", "all"].flatMap((phase) => metrics.map((key) => row.work[phase][key])),
    ...phases.flatMap((phase) => ["clones", "cloneBytes", "stringifyCalls", "stringifyBytes", "localeCalls", "events"].map((key) => row.work[phase][key]))])].map((row) => row.join(",")).join("\n") + "\n";
  function graph(metric, title) {
    const count = (item, arm) => metric === "correctQueries" ? item[arm].correctQueries : item[arm].evaluatorExercise.stringifyCalls;
    const maximum = Math.max(1, ...summary.flatMap((item) => ["baseline", "candidate"].map((arm) => count(item, arm))));
    return ['<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="440" viewBox="0 0 1000 440" role="img">',
      `<title>${title}</title><desc>All retained profiles and arms; counts, not timings.</desc>`,
      '<rect width="1000" height="440" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
      `<text x="20" y="28" font-size="18">${title}</text>`,
      '<text x="350" y="53" fill="#4267a4">Baseline</text><text x="460" y="53" fill="#24834b">Candidate</text>',
      ...summary.flatMap((item, index) => {
        const y = 80 + index * 50;
        return [`<text x="20" y="${y + 13}">${item.profile}</text>`,
          ...["baseline", "candidate"].map((arm, n) => `<rect data-profile="${item.profile}" data-arm="${arm}" data-count="${count(item, arm)}" x="300" y="${y + n * 13}" width="${(count(item, arm) / maximum * 500).toFixed(2)}" height="10" fill="${n ? "#24834b" : "#4267a4"}"/>`),
          `<text x="830" y="${y + 13}">${count(item, "baseline")} / ${count(item, "candidate")}</text>`];
      }),
      `<text x="20" y="420">${metric === "correctQueries" ? "40 primary outcomes per profile and arm." : "Pure evaluator only: both permutations, four primary queries and one budget rejection each."} No runtime-speed inference.</text></g></svg>\n`].join("\n");
  }
  const graphs = [graph("correctQueries", "Correct primary query outcomes"), graph("stringifyCalls", "Pure-evaluator JSON.stringify calls")];
  const derivatives = outputs.slice(1).map((filename, index) => ({ path: path.basename(filename), sha256: sha([csv, ...graphs][index]) }));
  const result = {
    schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
    environment: { platform: process.platform, osRelease: os.release(), arch: process.arch, node: process.version, esbuild: esbuild.version, typescript: require("typescript").version },
    protocolSha256: sha(protocolBody), baseline: protocol.baseline, sourceCommit, source,
    executables: { baseline: baseline?.executable, candidate: candidate?.executable },
    complete: fatal === null && Object.values(gates).every(Boolean), fatal, attemptedCase, gates, summary, pairs, rows, derivatives,
  };
  let body = JSON.stringify(result) + "\n";
  if (Buffer.byteLength(body) > protocol.limits.maximumRawBytes) { result.complete = false; result.fatal ??= { name: "Error", message: "Raw-byte limit exceeded" }; body = JSON.stringify(result) + "\n"; }
  await mkdir(path.dirname(output), { recursive: true });
  for (const [index, data] of [body, csv, ...graphs].entries()) await writeFile(outputs[index], data, { flag: "wx" });
  console.log(JSON.stringify({ complete: result.complete, rows: rows.length, rawBytes: Buffer.byteLength(body), gates, fatal,
    correctQueries: Object.fromEntries(["baseline", "candidate"].map((arm) => [arm, rows.filter((row) => row.arm === arm).reduce((sum, row) => sum + correctQueries(row), 0)])) }));
  assert.ok(result.complete, JSON.stringify(result.fatal ?? gates));
}
