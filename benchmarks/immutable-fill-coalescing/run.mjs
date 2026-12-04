import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { allSpecs, canonical, caseId, controlRecipes, nativeSpecs, recipes, runCase } from "./fixtures.ts";
import { expectedOutcomes, normalised, verifyObservation } from "./verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild");
const normal = (value) => value.toString().replace(/\r\n/g, "\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const protocolBody = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
const { values } = parseArgs({ options: { output: { type: "string" }, preflight: { type: "boolean" } } });
const phases = ["setup", "exercise", "ownership", "cleanup"];
async function buildApi(commit) {
  const loaded = new Map();
  const built = await esbuild.build({
    absWorkingDir: root,
    stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p20-public-entry.ts", loader: "ts" },
    bundle: true, platform: "browser", format: "esm", target: "es2022", write: false,
    plugins: [{ name: "exact-revision-public-api", setup(build) {
      build.onLoad({ filter: /\.ts$/ }, async ({ path: filename }) => {
        const relative = path.relative(root, filename).replaceAll("\\", "/");
        assert.ok(relative.startsWith("src/"));
        const contents = normal(commit ? git("show", `${commit}:${relative}`) : await readFile(filename));
        loaded.set(relative, sha(contents));
        return { contents, loader: "ts" };
      });
    } }],
  });
  const code = built.outputFiles[0].text;
  return {
    api: await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),
    executable: { sha256: sha(code), code, loaded: [...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })) },
  };
}
if (values.preflight) {
  assert.ok(!values.output);
  const candidate = await buildApi(null), baseline = await buildApi(protocol.baseline);
  for (const spec of nativeSpecs()) verifyObservation(await runCase(candidate.api, spec), "candidate");
  console.log(JSON.stringify({ preflight: true, candidateCases: nativeSpecs().length, candidateModules: candidate.executable.loaded.length, baselineModules: baseline.executable.loaded.length, esbuild: esbuild.version }));
} else {
  assert.ok(values.output, "Provide an unused --output JSON filename in results");
  const output = path.resolve(values.output), stem = output.slice(0, -5);
  assert.equal(path.dirname(output), path.join(here, "results")); assert.equal(path.extname(output), ".json");
  const outputs = [output, `${stem}-trials.csv`, `${stem}-remote-attempts.svg`, `${stem}-publications.svg`];
  for (const filename of outputs) {
    try { await access(filename); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    throw new Error(`Evidence already exists: ${path.basename(filename)}`);
  }
  const sourceCommit = git("rev-parse", "HEAD").toString().trim();
  assert.equal(git("branch", "--show-current").toString().trim(), "", "Scored collection requires detached frozen source");
  assert.deepEqual(normal(git("diff", "--name-only", protocol.baseline, sourceCommit, "--", "src")).trim().split("\n"), ["src/browser/client.ts"]);
  const inputs = [...new Set([
    ...git("ls-files", "-z", "--", "src", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
    ...["protocol.json", ".gitattributes", "fixtures.ts", "run.mjs", "verify.mjs", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/immutable-fill-coalescing/${file}`),
    ".gitattributes", "tests/browser-immutable-fills.test.ts", "tests/browser-read-ownership.test.ts", "tests/e2e/immutable-fills.spec.ts", "vitest.config.ts", "playwright.config.ts", "tsconfig.json",
  ])].sort();
  const inventory = () => Promise.all(inputs.map(async (file) => ({ path: file, sha256: sha(normal(await readFile(path.join(root, ...file.split("/"))))) })));
  const source = await inventory();
  for (const input of source) assert.equal(sha(normal(git("show", `${sourceCommit}:${input.path}`))), input.sha256, `Uncommitted input: ${input.path}`);
  const startedAt = new Date().toISOString(), started = performance.now(), rows = [];
  let baseline, candidate, attemptedCase = null, fatal = null;
  try {
    baseline = await buildApi(protocol.baseline); candidate = await buildApi(sourceCommit);
    for (const [index, spec] of allSpecs().entries()) for (const arm of index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      attemptedCase = { arm, spec };
      assert.ok(performance.now() - started < protocol.limits.maximumRunMinutes * 60_000, "Capture deadline exceeded");
      const row = { arm, expected: expectedOutcomes(spec), ...await runCase(arm === "baseline" ? baseline.api : candidate.api, spec) };
      rows.push(row);
      if (row.fatal) throw new Error(`${arm}/${row.id}: ${JSON.stringify(row.fatal)}`);
    }
  } catch (error) { fatal = { name: error.name, message: error.message, stack: error.stack }; }
  const pairs = allSpecs().map((spec) => {
    const before = rows.find((row) => row.arm === "baseline" && row.id === caseId(spec)), after = rows.find((row) => row.arm === "candidate" && row.id === caseId(spec));
    const control = controlRecipes.includes(spec.recipe);
    return { id: caseId(spec), control, controlWorkEqual: control ? Boolean(before && after && canonical(normalised(before)) === canonical(normalised(after))) : null };
  });
  const count = (events) => ({
    remoteAttempts: events.filter((event) => event.op === "remote-request").length,
    publications: events.filter((event) => event.op === "cache-set-done").length,
    persistentSets: events.filter((event) => event.op === "persistent-set").length,
    delegateCalls: events.filter((event) => event.op.startsWith("persistent-")).length,
    cacheGets: events.filter((event) => event.op === "cache-get").length,
  });
  const cost = (selected, phase) => {
    const events = selected.flatMap((row) => row.events.filter((event) => !phase || event.phase === phase));
    return { ...count(events), events: events.length, clones: selected.reduce((sum, row) => sum + row.clones.filter((clone) => !phase || clone.phase === phase).length, 0) };
  };
  const summary = recipes.map((recipe) => ({ recipe, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const selected = rows.filter((row) => row.arm === arm && row.spec.recipe === recipe);
    return [arm, { trials: selected.length, all: cost(selected), phases: Object.fromEntries(phases.map((phase) => [phase, cost(selected, phase)])) }];
  })) }));
  const audit = (arm) => rows.filter((row) => row.arm === arm).every((row) => {
    try { return verifyObservation(row, arm); } catch (error) { fatal ??= { name: error.name, message: error.message, stack: error.stack }; return false; }
  });
  const gates = {
    sourceUnchanged: canonical(source) === canonical(await inventory()) && sourceCommit === git("rev-parse", "HEAD").toString().trim(),
    candidateContracts: audit("candidate"), historicalContracts: audit("baseline"),
    controls: pairs.filter((pair) => pair.control).every((pair) => pair.controlWorkEqual),
    completeRows: rows.length === protocol.matrix.rawRows && pairs.length === 192 && pairs.filter((pair) => pair.control).length === 120,
    withinTimeLimit: performance.now() - started < protocol.limits.maximumRunMinutes * 60_000,
  };
  const header = ["arm", "recipe", "path", "payload", "fanout", "replicate",
    ...["exercise", "all"].flatMap((phase) => ["remoteAttempts", "publications", "persistentSets", "delegateCalls", "cacheGets"].map((key) => `${phase}.${key}`)),
    ...phases.flatMap((phase) => [`${phase}.events`, `${phase}.clones`])];
  const csv = [header, ...rows.map((row) => [
    row.arm, row.spec.recipe, row.spec.path, row.spec.payload, row.spec.fanout, row.spec.replicate,
    ...["exercise", "all"].flatMap((phase) => ["remoteAttempts", "publications", "persistentSets", "delegateCalls", "cacheGets"].map((key) => row.work[phase][key])),
    ...phases.flatMap((phase) => [row.events.filter((event) => event.phase === phase).length, row.clones.filter((clone) => clone.phase === phase).length]),
  ])].map((cells) => cells.join(",")).join("\n") + "\n";
  function graph(metric, title) {
    const maximum = Math.max(1, ...summary.flatMap((entry) => ["baseline", "candidate"].map((arm) => entry[arm].phases.exercise[metric])));
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="560" viewBox="0 0 1000 560" role="img">',
      `<title>${title}</title><desc>All 24 trials per recipe and arm. Exercise counts, not timings.</desc>`,
      '<rect width="1000" height="560" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
      `<text x="20" y="28" font-size="18">${title} (24 trials per recipe and arm)</text>`,
      '<text x="350" y="53" fill="#4267a4">Baseline</text><text x="460" y="53" fill="#24834b">Candidate</text>',
      ...summary.flatMap((entry, index) => {
        const y = 80 + index * 54;
        return [`<text x="20" y="${y + 13}">${entry.recipe}</text>`,
          ...["baseline", "candidate"].map((arm, n) => `<rect data-recipe="${entry.recipe}" data-arm="${arm}" data-count="${entry[arm].phases.exercise[metric]}" x="300" y="${y + n * 13}" width="${(entry[arm].phases.exercise[metric] / maximum * 500).toFixed(2)}" height="10" fill="${n ? "#24834b" : "#4267a4"}"/>`),
          `<text x="830" y="${y + 13}">${entry.baseline.phases.exercise[metric]} / ${entry.candidate.phases.exercise[metric]}</text>`];
      }),
      '<text x="20" y="540">Controlled schedules; no latency or production-frequency measurement.</text></g></svg>\n',
    ].join("\n");
  }
  const remoteGraph = graph("remoteAttempts", "Immutable target remote attempts"), publicationGraph = graph("publications", "Immutable cache publications");
  const derivatives = outputs.slice(1).map((filename, index) => ({ path: path.basename(filename), sha256: sha([csv, remoteGraph, publicationGraph][index]) }));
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
  for (const [index, data] of [body, csv, remoteGraph, publicationGraph].entries()) await writeFile(outputs[index], data, { flag: "wx" });
  console.log(JSON.stringify({ complete: result.complete, rows: rows.length, gates, rawBytes: Buffer.byteLength(body), fatal, summary }));
  assert.ok(result.complete, JSON.stringify(result.fatal ?? gates));
}
