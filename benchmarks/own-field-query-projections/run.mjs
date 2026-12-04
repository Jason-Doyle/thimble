import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allSpecs, canonical, nativeSpecs, runCase } from "./fixtures.ts";
import { verifyObservation } from "./verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const require = createRequire(path.join(root, "package.json"));
const esbuild = require("esbuild");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const normal = (value) => value.toString().replace(/\r\n/g, "\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const protocol = JSON.parse(await readFile(path.join(here, "protocol.json"), "utf8"));
const { values } = parseArgs({ options: { output: { type: "string" }, preflight: { type: "boolean" } } });

async function buildApi(commit) {
  const loaded = new Map();
  const built = await esbuild.build({
    absWorkingDir: root,
    stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p18-public-entry.ts", loader: "ts" },
    bundle: true, platform: "node", format: "esm", target: "es2022", write: false,
    plugins: [{
      name: "exact-revision-source-graph",
      setup(build) {
        build.onLoad({ filter: /\.ts$/ }, async ({ path: filename }) => {
          const relative = path.relative(root, filename).replaceAll("\\", "/");
          if (!relative.startsWith("src/")) return null;
          const contents = normal(commit ? git("show", `${commit}:${relative}`) : await readFile(filename));
          loaded.set(relative, sha(contents));
          return { contents, loader: "ts" };
        });
      },
    }],
  });
  const code = built.outputFiles[0].text;
  return {
    api: await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),
    executable: { sha256: sha(code), code, loaded: [...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([file, sha256]) => ({ path: file, sha256 })) },
  };
}

if (values.preflight) {
  assert.ok(!values.output);
  const current = await buildApi(null);
  for (const spec of nativeSpecs()) {
    const observed = await runCase(current.api, spec);
    verifyObservation(observed, true);
  }
  const historical = await buildApi(protocol.baseline);
  console.log(JSON.stringify({ preflight: true, candidateRecipes: nativeSpecs().length, candidateModules: current.executable.loaded.length, baselineModules: historical.executable.loaded.length, esbuild: esbuild.version }));
} else {
  assert.ok(values.output, "Provide --output with an unused JSON filename");
  const output = path.resolve(values.output);
  assert.equal(path.dirname(output), path.join(here, "results"));
  assert.equal(path.extname(output), ".json");
  const stem = output.slice(0, -5);
  const outputs = [output, `${stem}-trials.csv`, `${stem}-contracts.svg`, `${stem}-outcomes.svg`];
  for (const file of outputs) {
    try { await access(file); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error(`Evidence already exists: ${path.basename(file)}`);
  }
  const sourceCommit = git("rev-parse", "HEAD").toString().trim();
  assert.equal(git("branch", "--show-current").toString().trim(), "", "Capture requires detached source");
  assert.deepEqual(normal(git("diff", "--name-only", protocol.baseline, "--", "src")).trim().split("\n"), [
    "src/browser/client.ts", "src/browser/collection.ts", "src/query.ts", "src/secondary-index.ts",
  ]);
  const inputs = [...new Set([
    ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
    ...["protocol.json", "fixtures.ts", "run.mjs", "verify.mjs", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/own-field-query-projections/${file}`),
    "tests/query-own-fields.test.ts", "tests/secondary-index.test.ts", "tests/e2e/query-own-fields.spec.ts", "vitest.config.ts", "playwright.config.ts",
  ])].sort();
  const inventory = async () => Promise.all(inputs.map(async (file) => ({ path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/"))))) })));
  const source = await inventory();
  for (const input of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted input: ${input.path}`);
  const specs = allSpecs();
  assert.equal(specs.length, protocol.matrix.trialsPerArm);
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const rows = [];
  let baseline, candidate, fatal = null, attemptedCase = null;
  try {
    baseline = await buildApi(protocol.baseline);
    candidate = await buildApi(sourceCommit);
    for (const [index, spec] of specs.entries()) {
      for (const arm of index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
        attemptedCase = { arm, spec };
        assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Capture deadline exceeded");
        rows.push({ arm, ...await runCase(arm === "baseline" ? baseline.api : candidate.api, spec) });
      }
    }
  } catch (error) { fatal = { name: error.name, message: error.message, stack: error.stack }; }
  const pairs = specs.map((spec) => {
    const id = Object.values(spec).join("/");
    const before = rows.find((row) => row.arm === "baseline" && canonical(row.spec) === canonical(spec));
    const after = rows.find((row) => row.arm === "candidate" && canonical(row.spec) === canonical(spec));
    const control = ["title", "_custom"].includes(spec.field) || spec.availability === "present";
    return {
      id: before?.id ?? id, control,
      baselineCorrect: before?.correct ?? false, candidateCorrect: after?.correct ?? false,
      controlWorkEqual: control ? canonical(before && [before.outcome, before.calls, before.clones, before.ownership]) === canonical(after && [after.outcome, after.calls, after.clones, after.ownership]) : null,
    };
  });
  const summary = ["query", "projection"].flatMap((family) => protocol.matrix[family].recipes.map((recipe) => {
    const counts = (arm) => {
      const selected = rows.filter((row) => row.arm === arm && row.spec.family === family && row.spec.recipe === recipe);
      return {
        trials: selected.length,
        correct: selected.filter((row) => row.correct).length,
        incorrect: selected.filter((row) => row.outcome.status === "returned" && !row.correct).length,
        threw: selected.filter((row) => row.outcome.status === "threw").length,
        readerCalls: selected.reduce((sum, row) => sum + row.calls.length, 0),
        cloneAttempts: selected.reduce((sum, row) => sum + row.clones.length, 0),
        cloneSuccesses: selected.reduce((sum, row) => sum + row.clones.filter((event) => "output" in event).length, 0),
        functionClones: selected.reduce((sum, row) => sum + row.clones.filter((event) => event.input.type === "function").length, 0),
      };
    };
    return { family, recipe, baseline: counts("baseline"), candidate: counts("candidate") };
  }));
  const gates = {
    sourceUnchanged: canonical(source) === canonical(await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
    allCandidateContracts: rows.filter((row) => row.arm === "candidate").every((row) => row.correct),
    ordinaryControls: pairs.filter((pair) => pair.control).every((pair) => pair.baselineCorrect && pair.candidateCorrect && pair.controlWorkEqual),
    completePairs: rows.length === protocol.matrix.trialsPerArm * 2 && pairs.every((pair) => pair.candidateCorrect),
    noCandidateFunctionClones: rows.filter((row) => row.arm === "candidate").every((row) => row.clones.every((event) => event.input.type !== "function")),
    historicalFailures: rows.some((row) => row.arm === "baseline" && row.spec.recipe === "eq-object" && row.spec.field === "__proto__" && !row.correct) &&
      rows.some((row) => row.arm === "baseline" && row.spec.recipe === "covering-build-roundtrip" && row.spec.field === "toString" && row.outcome.status === "threw"),
    withinLimits: rows.length <= protocol.limits.maximumRows && performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
  };
  const complete = fatal === null && Object.values(gates).every(Boolean);
  const header = ["arm", "family", "recipe", "field", "availability", "payload", "replicate", "contract", "outcome", "error", "documents", "readerCalls", "cloneAttempts", "cloneSuccesses", "functionClones", "ownershipProbes", "inputUnchanged", "detached"];
  const csv = [header, ...rows.map((row) => [
    row.arm, row.spec.family, row.spec.recipe, row.spec.field, row.spec.availability, row.spec.payload, row.spec.replicate,
    row.correct, row.outcome.status, row.outcome.status === "threw" ? row.outcome.error.name : "",
    row.outcome.status === "returned" ? row.outcome.value.documents.length : 0,
    row.calls.length, row.clones.length, row.clones.filter((event) => "output" in event).length,
    row.clones.filter((event) => event.input.type === "function").length,
    row.ownership.probes.length, row.ownership.inputUnchanged, row.ownership.detached,
  ])].map((row) => row.join(",")).join("\n") + "\n";
  const contracts = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="570" viewBox="0 0 1000 570" role="img">',
    '<title>Own-field contracts by recipe</title><desc>All 108 trials per recipe and arm; logical results, not timings.</desc>',
    '<rect width="1000" height="570" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Own-field contracts (108 trials per recipe and arm)</text>',
    '<text x="350" y="53" fill="#4267a4">Baseline</text><text x="460" y="53" fill="#24834b">Candidate</text>',
    ...summary.flatMap((item, index) => {
      const y = 80 + index * 36;
      return [`<text x="20" y="${y + 6}">${item.recipe}</text>`,
        ...["baseline", "candidate"].map((arm, n) => `<rect data-arm="${arm}" data-recipe="${item.recipe}" data-pass="${item[arm].correct}" x="300" y="${y - 7 + n * 10}" width="${(item[arm].correct / 108 * 420).toFixed(2)}" height="8" fill="${n ? "#24834b" : "#4267a4"}"/>`),
        `<text x="740" y="${y + 6}">${item.baseline.correct} / ${item.candidate.correct}</text>`];
    }),
    '<text x="20" y="548">Three deterministic replicates; no production-frequency or performance inference.</text></g></svg>\n',
  ].join("\n");
  const outcomes = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="330" viewBox="0 0 1000 330" role="img">',
    '<title>All outcomes by family</title><desc>Every 648-row family/arm split into correct, incorrect and thrown outcomes.</desc>',
    '<rect width="1000" height="330" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">All outcomes (648 trials per family and arm)</text>',
    '<text x="220" y="55" fill="#24834b">Correct</text><text x="330" y="55" fill="#bd4141">Incorrect</text><text x="450" y="55" fill="#b87719">Threw</text>',
    ...["query", "projection"].flatMap((family, f) => ["baseline", "candidate"].flatMap((arm, a) => {
      const y = 85 + (f * 2 + a) * 48;
      let x = 220;
      return [`<text x="20" y="${y + 15}">${family}/${arm}</text>`, ...["correct", "incorrect", "threw"].map((bucket, n) => {
        const count = summary.filter((item) => item.family === family).reduce((sum, item) => sum + item[arm][bucket], 0);
        const width = count / 648 * 560;
        const rect = `<rect data-family="${family}" data-arm="${arm}" data-bucket="${bucket}" data-count="${count}" x="${x.toFixed(2)}" y="${y}" width="${width.toFixed(2)}" height="22" fill="${["#24834b", "#bd4141", "#b87719"][n]}"/>`;
        x += width;
        return rect;
      }), `<text x="800" y="${y + 15}">${summary.filter((item) => item.family === family).map((item) => item[arm]).reduce((acc, item) => { for (const key of ["correct", "incorrect", "threw"]) acc[key] += item[key]; return acc; }, { correct: 0, incorrect: 0, threw: 0 }).correct} correct</text>`];
    })),
    '<text x="20" y="310">Full fixed matrix, including unchanged ordinary-field and all-present controls.</text></g></svg>\n',
  ].join("\n");
  const derivatives = [{ path: path.basename(`${stem}-trials.csv`), sha256: sha(csv) }, { path: path.basename(`${stem}-contracts.svg`), sha256: sha(contracts) }, { path: path.basename(`${stem}-outcomes.svg`), sha256: sha(outcomes) }];
  const result = {
    schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
    environment: { platform: process.platform, arch: process.arch, node: process.version, esbuild: esbuild.version, typescript: require("typescript").version },
    protocolSha256: sha(normal(await readFile(path.join(here, "protocol.json")))),
    baseline: protocol.baseline, sourceCommit, source, executables: { baseline: baseline?.executable, candidate: candidate?.executable },
    complete, fatal, attemptedCase, gates, summary, pairs, rows, derivatives,
  };
  await mkdir(path.dirname(output), { recursive: true });
  for (const [index, data] of [JSON.stringify(result, null, 2) + "\n", csv, contracts, outcomes].entries()) {
    await writeFile(outputs[index], data, { flag: "wx" });
  }
  console.log(JSON.stringify({ complete, rows: rows.length, pairs: pairs.length, gates, summary }));
  assert.ok(complete, JSON.stringify(fatal ?? gates));
}
