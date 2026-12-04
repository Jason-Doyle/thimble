import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allSpecs, canonical, controlRecipes, nativeSpecs, runCase } from "./fixtures.ts";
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
    stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p19-public-entry.ts", loader: "ts" },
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
  const candidate = await buildApi(null);
  let bytes = 0, maximumRowBytes = 0;
  for (const spec of nativeSpecs()) {
    const row = await runCase(candidate.api, spec);
    verifyObservation(row, true);
    const size = Buffer.byteLength(JSON.stringify(row));
    bytes += size; maximumRowBytes = Math.max(maximumRowBytes, size);
  }
  const baseline = await buildApi(protocol.baseline);
  console.log(JSON.stringify({
    preflight: true, candidateRecipes: nativeSpecs().length,
    candidateModules: candidate.executable.loaded.length, baselineModules: baseline.executable.loaded.length,
    esbuild: esbuild.version, maximumRowBytes, estimatedRawRowsBytes: Math.ceil(bytes / nativeSpecs().length * protocol.matrix.rawRows),
  }));
} else {
  assert.ok(values.output, "Provide --output with an unused JSON filename");
  const output = path.resolve(values.output);
  assert.equal(path.dirname(output), path.join(here, "results"));
  assert.equal(path.extname(output), ".json");
  const stem = output.slice(0, -5);
  const outputs = [output, `${stem}-trials.csv`, `${stem}-candidates.svg`, `${stem}-outcomes.svg`];
  for (const file of outputs) {
    try { await access(file); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error(`Evidence already exists: ${path.basename(file)}`);
  }
  const sourceCommit = git("rev-parse", "HEAD").toString().trim();
  assert.equal(git("branch", "--show-current").toString().trim(), "", "Capture requires detached source");
  assert.deepEqual(normal(git("diff", "--name-only", protocol.baseline, "--", "src")).trim().split("\n"), ["src/secondary-index.ts"]);
  const inputs = [...new Set([
    ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
    ...["protocol.json", "fixtures.ts", "run.mjs", "verify.mjs", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/type-faithful-range-candidates/${file}`),
    "tests/range-index-predicates.test.ts", "tests/secondary-index.test.ts", "tests/e2e/range-index-predicates.spec.ts", "vitest.config.ts", "playwright.config.ts",
  ])].sort();
  const inventory = async () => Promise.all(inputs.map(async (file) => ({ path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/"))))) })));
  const source = await inventory();
  for (const input of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted input: ${input.path}`);
  const specs = allSpecs();
  assert.equal(specs.length, protocol.matrix.trialsPerArm);
  const startedAt = new Date().toISOString(), started = performance.now();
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
  } catch (error) { fatal = { name: error.name, message: error.message }; }
  const pairs = specs.map((spec) => {
    const before = rows.find((row) => row.arm === "baseline" && canonical(row.spec) === canonical(spec));
    const after = rows.find((row) => row.arm === "candidate" && canonical(row.spec) === canonical(spec));
    const control = controlRecipes.includes(spec.recipe);
    return {
      id: before?.id ?? Object.values(spec).join("/"), control,
      baselineCorrect: before?.correct ?? false, candidateCorrect: after?.correct ?? false,
      pageEqual: !!before && !!after && before.page.encoded === after.page.encoded,
      planEqual: canonical(before?.plan) === canonical(after?.plan),
      controlWorkEqual: control ? canonical(before && [before.candidateIds, before.outcome, before.calls, before.clones, before.ownership]) ===
        canonical(after && [after.candidateIds, after.outcome, after.calls, after.clones, after.ownership]) : null,
    };
  });
  const counts = (selected) => ({
    trials: selected.length, exactCandidates: selected.filter((row) => row.candidateExact).length,
    contracts: selected.filter((row) => row.correct).length,
    browserTrials: selected.filter((row) => row.spec.path !== "ids").length,
    expectedResults: selected.filter((row) => row.kind === "expected-results").length,
    legitimateRejections: selected.filter((row) => row.kind === "legitimate-rejection").length,
    unnecessaryRejections: selected.filter((row) => row.kind === "unnecessary-rejection").length,
    otherBrowserOutcomes: selected.filter((row) => row.spec.path !== "ids" && row.kind === "other").length,
    falsePositiveIds: selected.reduce((sum, row) => sum + row.falsePositiveIds.length, 0),
    missingIds: selected.reduce((sum, row) => sum + row.missingIds.length, 0),
    readerCalls: selected.reduce((sum, row) => sum + row.calls.filter((call) => call.kind === "remote").length, 0),
    delegateCalls: selected.reduce((sum, row) => sum + row.calls.filter((call) => call.kind !== "remote").length, 0),
    cloneAttempts: selected.reduce((sum, row) => sum + row.clones.length, 0),
    cloneSuccesses: selected.reduce((sum, row) => sum + row.clones.filter((event) => "output" in event).length, 0),
  });
  const summary = protocol.matrix.recipes.map((recipe) => ({
    recipe, ...Object.fromEntries(["baseline", "candidate"].map((arm) => [arm, counts(rows.filter((row) => row.arm === arm && row.spec.recipe === recipe))])),
  }));
  const browserOutcomes = ["tight", "wide"].flatMap((budget) => ["baseline", "candidate"].map((arm) => ({
    budget, arm, ...counts(rows.filter((row) => row.arm === arm && row.spec.budget === budget && row.spec.path !== "ids")),
  })));
  const gates = {
    sourceUnchanged: canonical(source) === canonical(await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
    allCandidateContracts: rows.filter((row) => row.arm === "candidate").every((row) => row.correct),
    noTrueCandidatesLost: rows.every((row) => row.missingIds.length === 0),
    exactControls: pairs.filter((pair) => pair.control).length === protocol.controls.pairs && pairs.filter((pair) => pair.control).every((pair) => pair.baselineCorrect && pair.candidateCorrect && pair.controlWorkEqual),
    unchangedPagesAndPlans: pairs.every((pair) => pair.pageEqual && pair.planEqual),
    completePairs: rows.length === protocol.matrix.rawRows && pairs.every((pair) => pair.candidateCorrect),
    noWrongBrowserResults: rows.every((row) => row.spec.path === "ids" || row.kind !== "other"),
    wideBrowserResults: rows.filter((row) => row.spec.path !== "ids" && row.spec.budget === "wide").every((row) => row.semanticCorrect),
    discoveryReproduced: ["numeric-gt", "string-gt", "literal-nfc", "contradictory-types"].every((recipe) =>
      rows.some((row) => row.arm === "baseline" && row.spec.recipe === recipe && row.spec.path === "snapshot-full" && row.spec.budget === "tight" && row.kind === "unnecessary-rejection")),
    withinRunLimits: rows.length <= protocol.limits.maximumRows && performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
    rawWithinLimit: true,
  };
  const header = ["arm", "recipe", "path", "budget", "payload", "replicate", "contract", "candidateExact", "semanticCorrect", "kind", "actualCandidates", "expectedCandidates", "falsePositives", "missing", "readerCalls", "delegateCalls", "cloneAttempts", "cloneSuccesses", "reportedWorkCorrect", "ownershipDetached", "inputUnchanged", "pageBytes"];
  const csv = [header, ...rows.map((row) => [
    row.arm, row.spec.recipe, row.spec.path, row.spec.budget, row.spec.payload, row.spec.replicate,
    row.correct, row.candidateExact, row.semanticCorrect, row.kind, row.candidateIds.length, row.expected.candidates.length,
    row.falsePositiveIds.length, row.missingIds.length, row.calls.filter((call) => call.kind === "remote").length,
    row.calls.filter((call) => call.kind !== "remote").length, row.clones.length, row.clones.filter((event) => "output" in event).length,
    row.reportedWorkCorrect, row.ownership.detached, row.inputUnchanged, Buffer.byteLength(row.page.encoded),
  ])].map((row) => row.join(",")).join("\n") + "\n";
  const candidates = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="730" viewBox="0 0 1000 730" role="img">',
    '<title>Exact indexed-predicate candidate sets</title><desc>All 36 trials per recipe and arm. Logical candidate contracts, not timings.</desc>',
    '<rect width="1000" height="730" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Exact candidate sets (36 trials per recipe and arm)</text>',
    '<text x="320" y="54" fill="#4267a4">Baseline</text><text x="430" y="54" fill="#24834b">Candidate</text>',
    ...summary.flatMap((entry, index) => {
      const y = 82 + index * 30;
      return [`<text x="20" y="${y + 6}">${entry.recipe}</text>`,
        ...["baseline", "candidate"].map((arm, n) => `<rect data-arm="${arm}" data-recipe="${entry.recipe}" data-exact="${entry[arm].exactCandidates}" x="300" y="${y - 7 + n * 10}" width="${(entry[arm].exactCandidates / 36 * 420).toFixed(2)}" height="8" fill="${n ? "#24834b" : "#4267a4"}"/>`),
        `<text x="740" y="${y + 6}">${entry.baseline.exactCandidates} / ${entry.candidate.exactCandidates}</text>`];
    }),
    '<text x="20" y="708">Full fixed matrix. Excess candidates are separate from wrong document returns.</text></g></svg>\n',
  ].join("\n");
  const buckets = ["expectedResults", "legitimateRejections", "unnecessaryRejections", "otherBrowserOutcomes"];
  const colours = ["#24834b", "#6b7785", "#b87719", "#bd4141"];
  const outcomes = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="390" viewBox="0 0 1100 390" role="img">',
    '<title>Browser query outcomes by candidate budget</title><desc>All 240 browser trials per budget and arm; includes genuine budget rejections.</desc>',
    '<rect width="1100" height="390" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Browser outcomes (240 trials per budget and arm)</text>',
    '<text x="20" y="58" fill="#24834b">Expected results</text><text x="200" y="58" fill="#6b7785">Genuine rejection</text><text x="390" y="58" fill="#b87719">Unnecessary rejection</text><text x="600" y="58" fill="#bd4141">Other</text>',
    ...browserOutcomes.flatMap((entry, index) => {
      const y = 95 + index * 58;
      let x = 230;
      return [`<text x="20" y="${y + 16}">${entry.budget}/${entry.arm}</text>`, ...buckets.map((bucket, n) => {
        const count = entry[bucket], width = count / 240 * 610;
        const rect = `<rect data-budget="${entry.budget}" data-arm="${entry.arm}" data-bucket="${bucket}" data-count="${count}" x="${x.toFixed(2)}" y="${y}" width="${width.toFixed(2)}" height="24" fill="${colours[n]}"/>`;
        x += width; return rect;
      }), `<text x="860" y="${y + 16}">${entry.expectedResults}/${entry.legitimateRejections}/${entry.unnecessaryRejections}/${entry.otherBrowserOutcomes}</text>`];
    }),
    '<text x="20" y="366">Candidate-based limits and residual filtering remain enforced. No latency or production-frequency inference.</text></g></svg>\n',
  ].join("\n");
  const derivatives = [
    { path: path.basename(`${stem}-trials.csv`), sha256: sha(csv) },
    { path: path.basename(`${stem}-candidates.svg`), sha256: sha(candidates) },
    { path: path.basename(`${stem}-outcomes.svg`), sha256: sha(outcomes) },
  ];
  const result = {
    schemaVersion: 1, experiment: protocol.experiment, startedAt, finishedAt: new Date().toISOString(),
    environment: { platform: process.platform, arch: process.arch, node: process.version, icu: process.versions.icu, locale: new Intl.Collator().resolvedOptions(), esbuild: esbuild.version, typescript: require("typescript").version },
    protocolSha256: sha(normal(await readFile(path.join(here, "protocol.json")))),
    baseline: protocol.baseline, sourceCommit, source, executables: { baseline: baseline?.executable, candidate: candidate?.executable },
    complete: fatal === null && Object.values(gates).every(Boolean), fatal, attemptedCase, gates, summary, browserOutcomes, pairs, rows, derivatives,
  };
  let json = JSON.stringify(result) + "\n";
  if (Buffer.byteLength(json) > protocol.limits.maximumRawBytes) {
    gates.rawWithinLimit = false; result.complete = false; json = JSON.stringify(result) + "\n";
  }
  await mkdir(path.dirname(output), { recursive: true });
  for (const [index, data] of [json, csv, candidates, outcomes].entries()) await writeFile(outputs[index], data, { flag: "wx" });
  console.log(JSON.stringify({ complete: result.complete, rows: rows.length, pairs: pairs.length, rawBytes: Buffer.byteLength(json), gates, summary, browserOutcomes }));
  assert.ok(result.complete, JSON.stringify(fatal ?? gates));
}
