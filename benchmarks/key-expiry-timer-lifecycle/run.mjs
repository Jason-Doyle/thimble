import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { allSpecs, runCase, canonical, isControl, caseId } from "./fixtures.ts";
import { buildApi, verifyObservation, normalised, desired } from "./verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const sha = body => createHash("sha256").update(body).digest("hex"), norm = body => body.toString().replace(/\r\n/g, "\n");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 80 * 1024 * 1024 });
const protocolBody = norm(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
const { values } = parseArgs({ options: { preflight: { type: "boolean" }, output: { type: "string" } } });

if (values.preflight) {
  const candidate = await buildApi(null), baseline = await buildApi(protocol.baseline);
  for (const spec of allSpecs()) verifyObservation(await runCase(candidate.api, spec), "candidate");
  console.log(JSON.stringify({ preflight: true, cases: 52, candidateModules: candidate.executable.loaded.length, baselineModules: baseline.executable.loaded.length }));
} else {
  assert.ok(values.output);
  const output = path.resolve(values.output), stem = output.slice(0, -5);
  const outputs = [output, `${stem}-trials.csv`, `${stem}-success.svg`, `${stem}-pending.svg`];
  assert.equal(path.extname(output), ".json");
  assert.equal(path.dirname(output), path.join(here, "results"));
  for (const file of outputs) {
    try { await access(file); throw Error(`Evidence exists: ${file}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const sourceCommit = git("rev-parse", "HEAD").toString().trim();
  assert.equal(git("branch", "--show-current").toString().trim(), "");
  const production = norm(git("diff", "--name-only", protocol.baseline, sourceCommit, "--", "src")).trim().split("\n").sort();
  assert.deepEqual(production, [...protocol.production].sort());
  const inputs = [...new Set([
    ...git("ls-files", "-z", "--", "src", "tests", "package.json", "package-lock.json").toString().split("\0").filter(Boolean),
    ...[".gitattributes", "protocol.json", "fixtures.ts", "run.mjs", "verify.mjs", "verify.d.mts", "baseline-vitest.config.ts", "tsconfig.json"].map(file => `benchmarks/key-expiry-timer-lifecycle/${file}`),
    ".gitattributes", "tests/browser-key-expiry.test.ts", "tests/e2e/key-expiry.spec.ts", "vitest.config.ts", "playwright.config.ts", "tsconfig.json",
    "tsconfig.package.json", "studio/tsconfig.json", "benchmarks/current-regional/tsconfig.worker.json", "scripts/verify-package.mjs", ".github/workflows/ci.yml",
  ])].sort();
  const inventory = () => Promise.all(inputs.map(async file => ({ path: file, sha256: sha(norm(await readFile(path.join(root, ...file.split("/"))))) })));
  const source = await inventory();
  for (const input of source) assert.equal(sha(norm(git("show", `${sourceCommit}:${input.path}`))), input.sha256);
  const startedAt = new Date().toISOString(), start = performance.now(), rows = [];
  let fatal = null, executables = {};
  try {
    const baseline = await buildApi(protocol.baseline), candidate = await buildApi(sourceCommit);
    executables = { baseline: baseline.executable, candidate: candidate.executable };
    for (const [index, spec] of allSpecs().entries()) {
      for (const arm of index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
        assert.ok(performance.now() - start < protocol.limits.maximumRunMinutes * 60_000);
        const row = { arm, ...await runCase(arm === "baseline" ? baseline.api : candidate.api, spec) };
        rows.push(row);
        verifyObservation(row, arm);
      }
    }
  } catch (error) { fatal = { name: error.name, message: error.message, stack: error.stack }; }
  const pairs = allSpecs().map(spec => {
    const baseline = rows.find(row => row.arm === "baseline" && row.id === caseId(spec));
    const candidate = rows.find(row => row.arm === "candidate" && row.id === caseId(spec));
    return { id: caseId(spec), control: isControl(spec), equal: isControl(spec) ? Boolean(baseline && candidate && canonical(normalised(baseline)) === canonical(normalised(candidate))) : null };
  });
  const gates = {
    rows: rows.length === 104 && new Set(rows.map(row => `${row.arm}/${row.id}`)).size === 104,
    controls: pairs.filter(pair => pair.control).length === 18 && pairs.filter(pair => pair.control).every(pair => pair.equal),
    source: canonical(source) === canonical(await inventory()),
    candidateContracts: rows.filter(row => row.arm === "candidate" && desired(row)).length === 52,
    baselineContracts: rows.filter(row => row.arm === "baseline" && desired(row)).length === 18,
  };
  const metrics = ["sets", "clears", "fires", "cache", "authority", "notifications", "reader", "events"];
  const header = ["arm", "scenario", "layout", "handle", "contract", "peak", "sourcePendingBeforeDriver", "driverCancelled", ...["all", "setup", "exercise", "cleanup"].flatMap(phase => metrics.map(metric => `${phase}.${metric}`))];
  const csv = [header, ...rows.map(row => [row.arm, row.spec.scenario, row.spec.layout, row.spec.handle, Number(desired(row)), row.peak, row.sourcePendingBeforeDriver, row.driverCancelled, ...["all", "setup", "exercise", "cleanup"].flatMap(phase => metrics.map(metric => row.work[phase][metric]))])].map(row => row.join(",")).join("\n") + "\n";
  function graph(kind) {
    const groups = [...protocol.matrix.virtualScenarios, ...protocol.matrix.hostScenarios];
    const count = (group, arm) => rows.filter(row => row.arm === arm && row.spec.scenario === group).reduce((total, row) => total + (kind === "success" ? Number(desired(row)) : row.checkpoints.find(checkpoint => checkpoint.label === (row.actions.length ? "after-action" : group === "long-expiry" ? "chunk-one" : "initial"))?.pending ?? 0), 0);
    const maximum = Math.max(1, ...groups.flatMap(group => ["baseline", "candidate"].map(arm => count(group, arm))));
    const title = kind === "success" ? "Desired timer-lifecycle contracts" : "Pending source timers at first decision";
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="640" viewBox="0 0 1000 640" role="img">',
      `<title>${title}</title>`,
      "<desc>Six virtual trials per scenario and arm; two actual host-binding trials per host scenario and arm. Counts are not timings.</desc>",
      `<text x="10" y="24" font-size="18">${title}</text>`,
      '<text x="10" y="48" font-size="12">Pending: after lifecycle action, first long chunk, or initial ordinary state. Blue: baseline. Green: candidate.</text>',
      ...groups.flatMap((group, index) => ["baseline", "candidate"].map((arm, n) => `<rect data-group="${group}" data-arm="${arm}" data-count="${count(group, arm)}" x="350" y="${80 + index * 50 + n * 14}" width="${(count(group, arm) / maximum * 600).toFixed(2)}" height="11" fill="${n ? "#24834b" : "#4267a4"}"/><text x="10" y="${92 + index * 50 + n * 14}" font-size="12">${group}: ${arm} ${count(group, arm)}</text>`)),
      '<text x="10" y="610" font-size="12">Virtual advance does not measure long-duration wall-clock delivery, background suspension, CPU or memory.</text>',
      "</svg>\n",
    ].join("\n");
  }
  const graphs = [graph("success"), graph("pending")];
  const derivatives = outputs.slice(1).map((file, index) => ({ path: path.basename(file), sha256: sha([csv, ...graphs][index]) }));
  const require = createRequire(path.join(root, "package.json"));
  const raw = {
    schemaVersion: 1, experiment: protocol.experiment, baseline: protocol.baseline, sourceCommit, startedAt, finishedAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, osRelease: os.release(), typescript: require("typescript/package.json").version, esbuild: require("esbuild/package.json").version, playwright: require("@playwright/test/package.json").version },
    protocolSha256: sha(protocolBody), source, production, executables, rows, pairs, gates, fatal, derivatives, complete: !fatal && Object.values(gates).every(Boolean),
  };
  let body = JSON.stringify(raw) + "\n";
  if (Buffer.byteLength(body) > protocol.limits.maximumRawBytes) { raw.complete = false; raw.fatal = { name: "Error", message: "Byte limit exceeded" }; body = JSON.stringify(raw) + "\n"; }
  await mkdir(path.dirname(output), { recursive: true });
  for (const [index, data] of [body, csv, ...graphs].entries()) await writeFile(outputs[index], data, { flag: "wx" });
  console.log(JSON.stringify({ complete: raw.complete, rows: rows.length, bytes: Buffer.byteLength(body), gates, fatal }));
  assert.equal(raw.complete, true);
}
