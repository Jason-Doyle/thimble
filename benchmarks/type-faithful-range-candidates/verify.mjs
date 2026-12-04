import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const normal = (value) => value.toString().replace(/\r\n/g, "\n");
const canonical = (value) => value === null || typeof value !== "object" ? JSON.stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
const equal = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message);
const copy = (value) => JSON.parse(JSON.stringify(value));
const byteLength = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const own = (value, key) => Object.entries(value).find(([field]) => field === key)?.[1];
const stableJson = (value) => value === null || typeof value !== "object" ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(stableJson).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;

function reconstruct(spec) {
  let values = [["n-low", -2], ["n-zero", 0], ["n-high", 2], ["s-low", "a"], ["s-high", "z"], ["b-false", false], ["b-true", true], ["v-null", null], ["v-missing"], ["v-array", [0]], ["v-object", { tag: "nested" }]];
  if (["literal-nfc", "literal-nfd", "equality-index"].includes(spec.recipe)) values = [["nfc", "\u00e9"], ["nfd", "e\u0301"], ["a", "a"], ["z", "z"], ["boolean", false], ["null", null], ["number", 2]];
  if (spec.recipe === "same-type-numbers") values = [["n-low", -2], ["n-zero", 0], ["n-high", 2]];
  if (spec.recipe === "same-type-strings") values = [["a", "a"], ["z", "z"], ["nfc", "\u00e9"], ["nfd", "e\u0301"]];
  if (spec.recipe === "residual-budget") values = [["one", 1], ["two", 2], ["three", 3]];
  const text = spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea";
  let documents = values.map(([id, value], n) => ({
    id, label: { text, detail: { count: 1 } }, marker: n === 0 ? "keep" : "skip", ...(value === undefined ? {} : { value }),
  }));
  if (spec.replicate === 1) documents = documents.reverse();
  else if (spec.replicate === 2) documents = documents.slice(1).concat(documents.slice(0, 1));
  else assert.equal(spec.replicate, 0);
  const c = (operator, value, field = "value") => ({ field, operator, value });
  const definitions = {
    "numeric-gt": c("gt", 0), "numeric-gte": c("gte", 0), "numeric-lt": c("lt", 0), "numeric-lte": c("lte", 0),
    "string-gt": c("gt", "a"), "string-gte": c("gte", "a"), "string-lt": c("lt", "z"), "string-lte": c("lte", "a"),
    "literal-nfc": c("eq", "\u00e9"), "literal-nfd": c("eq", "e\u0301"), "equality-index": c("eq", "\u00e9"),
    "contradictory-types": { and: [c("gt", 0), c("gt", "a")] }, "bounded-range": { and: [c("gte", -2), c("lt", 2)] },
    "same-type-numbers": { and: [c("gte", 0), c("lte", 2)] }, "same-type-strings": { and: [c("gte", "\u00e9"), c("lte", "\u00e9")] },
    "null-eq": c("eq", null), "true-eq": c("eq", true), "false-eq": c("eq", false), "zero-eq": c("eq", 0),
    "residual-budget": { and: [c("gt", 0), c("eq", "keep", "marker")] },
  };
  const expression = definitions[spec.recipe];
  assert.ok(expression);
  const predicates = expression.and ?? [expression];
  const apply = (document, comparison) => {
    const value = own(document, comparison.field), target = comparison.value;
    if (comparison.operator === "eq") return value === target;
    if (!["number", "string"].includes(typeof value) || typeof value !== typeof target) return false;
    const order = typeof value === "number" ? value - target : value.localeCompare(target);
    return { lt: order < 0, lte: order <= 0, gt: order > 0, gte: order >= 0 }[comparison.operator];
  };
  const planned = predicates.filter((predicate) => predicate.field === "value");
  const candidates = documents.filter((document) => {
    const value = own(document, "value");
    return (value === null || ["string", "boolean"].includes(typeof value) || typeof value === "number" && Number.isFinite(value)) &&
      planned.every((predicate) => apply(document, predicate));
  }).map((document) => document.id).sort();
  const maximum = spec.budget === "wide" ? 64 : spec.recipe === "residual-budget" ? 1 : Math.max(1, candidates.length);
  const query = { version: 1, where: expression, maxScanDocuments: maximum, limit: spec.recipe === "residual-budget" ? 1 : 100 };
  const selected = documents.filter((document) => predicates.every((predicate) => apply(document, predicate)))
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, query.limit)
    .map((document) => spec.path === "snapshot-covered" ? { id: document.id, label: copy(document.label) } : copy(document));
  return {
    documents, expected: { candidates, query, documents: selected, budgetReject: spec.path !== "ids" && candidates.length > maximum },
    definition: { name: "by-value", fields: ["value"], mode: spec.recipe === "equality-index" ? "equality" : "range", include: ["label", "marker"] },
    planned,
  };
}

export function verifyObservation(row, requireCorrect = false) {
  const { documents, expected, definition, planned } = reconstruct(row.spec);
  const id = [row.spec.recipe, row.spec.path, row.spec.budget, row.spec.payload, row.spec.replicate].join("/");
  assert.equal(row.id, id);
  equal(row.documents, documents, `${id}: inputs`);
  equal(row.expected, expected, `${id}: independent reference`);
  equal(row.plan, { definition, comparisons: planned }, `${id}: plan`);
  const page = JSON.parse(row.page.encoded);
  equal(row.page.decoded, page);
  assert.equal(row.page.encoded, stableJson(page), `${id}: encoded page`);
  assert.equal(page.version, 1); equal(page.definition, definition);
  const grouped = new Map();
  for (const document of documents) {
    if (own(document, "value") === undefined || typeof document.value === "object" && document.value !== null) continue;
    const key = JSON.stringify([document.value]);
    grouped.set(key, [...(grouped.get(key) ?? []), document.id].sort());
  }
  assert.equal(page.entries.length, grouped.size);
  const seenValues = new Set(), seenIds = new Set();
  for (const entry of page.entries) {
    const key = JSON.stringify(entry.values);
    assert.ok(!seenValues.has(key)); seenValues.add(key);
    equal(entry.ids, grouped.get(key));
    for (const documentId of entry.ids) {
      assert.ok(!seenIds.has(documentId)); seenIds.add(documentId);
      const document = documents.find((item) => item.id === documentId);
      equal(page.projections[documentId], { id: documentId, value: document.value, label: document.label, marker: document.marker });
    }
  }
  equal(Object.keys(page.projections).sort(), [...seenIds].sort());
  assert.equal(new Set(row.candidateIds).size, row.candidateIds.length);
  assert.ok(row.candidateIds.every((documentId) => seenIds.has(documentId)));
  const falsePositiveIds = row.candidateIds.filter((documentId) => !expected.candidates.includes(documentId));
  const missingIds = expected.candidates.filter((documentId) => !row.candidateIds.includes(documentId));
  equal(row.falsePositiveIds, falsePositiveIds); equal(row.missingIds, missingIds);
  assert.equal(missingIds.length, 0, `${id}: true candidates lost`);
  const candidateExact = falsePositiveIds.length === 0 && row.candidateIds.length === expected.candidates.length;
  assert.equal(row.candidateExact, candidateExact);
  const budgetError = row.outcome.status === "threw" && row.outcome.error.name === "Error" &&
    row.outcome.error.message === `Secondary index by-value matched ${row.candidateIds.length} documents, above the configured maximum of ${expected.query.maxScanDocuments}`;
  let semanticCorrect = false, kind = "other", reportedWorkCorrect;
  if (row.spec.path === "ids") {
    kind = "candidate-set";
    semanticCorrect = row.outcome.status === "returned" && canonical([...row.outcome.value.ids].sort()) === canonical(expected.candidates);
    reportedWorkCorrect = row.outcome.status === "returned" && canonical(row.outcome.value.ids) === canonical(row.candidateIds);
  } else {
    if (row.outcome.status === "threw") {
      kind = budgetError ? expected.budgetReject ? "legitimate-rejection" : "unnecessary-rejection" : "other";
      semanticCorrect = kind === "legitimate-rejection";
    } else {
      equal(row.outcome.value.documents, expected.documents, `${id}: wrong document results`);
      if (!expected.budgetReject) { kind = "expected-results"; semanticCorrect = true; }
    }
    reportedWorkCorrect = row.outcome.status === "returned"
      ? row.outcome.value.plan === "index" && row.outcome.value.indexName === "by-value" && row.outcome.value.scannedDocuments === row.candidateIds.length
      : budgetError;
  }
  equal([row.kind, row.semanticCorrect, row.reportedWorkCorrect], [kind, semanticCorrect, reportedWorkCorrect]);
  assert.equal(row.inputUnchanged, true);
  assert.equal(row.ownership.detached, true);
  const probes = row.spec.path !== "ids" && row.outcome.status === "returned"
    ? expected.documents.map((document) => ({ id: document.id, before: document.label, after: { ...document.label, detail: { count: 99 } } })) : [];
  equal(row.ownership.probes, probes);
  equal(row.ownership.requery, probes.length ? row.outcome : null);
  for (const event of row.clones) {
    assert.equal(event.input.type, "json");
    assert.ok(!event.error);
    equal(event.output, event.input, `${id}: clone input/output`);
  }
  const headKey = "content-snapshot/notes/HEAD.json";
  const indexKey = `content-snapshot/notes/indexes/by-value/${"e".repeat(64)}.json`;
  const dataKey = `content-snapshot/notes/snapshots/${"d".repeat(64)}.json`;
  const snapshot = { documents: Object.fromEntries(documents.map((document) => [document.id, document])) };
  const head = {
    revision: 1, snapshotHash: "d".repeat(64), records: documents.length, tombstones: 0, decodedBytes: byteLength(snapshot),
    indexes: { "by-value": { hash: "e".repeat(64), entries: page.entries.length, decodedBytes: Buffer.byteLength(row.page.encoded) } },
  };
  const objects = new Map([[headKey, head], [indexKey, page], [dataKey, snapshot]]);
  const remote = row.calls.filter((call) => call.kind === "remote");
  equal(remote.map((call) => call.key), row.spec.path === "ids" ? [] : [
    headKey, indexKey, ...(row.spec.path === "snapshot-full" && row.candidateIds.length > 0 && row.candidateIds.length <= expected.query.maxScanDocuments ? [dataKey] : []),
  ]);
  for (const call of row.calls) {
    if (call.kind === "remote") {
      assert.equal(call.ifNoneMatch, null);
      equal(call.response, { status: "found", key: call.key, etag: `p19:${call.key}`, value: objects.get(call.key), bytes: byteLength(objects.get(call.key)) });
    } else if (call.kind === "persistent-get") {
      assert.ok(objects.has(call.key));
    } else if (call.kind === "persistent-set") {
      assert.ok(objects.has(call.entry.key));
      equal(call.entry.value, objects.get(call.entry.key));
      assert.equal(call.entry.etag, `p19:${call.entry.key}`);
      assert.equal(call.entry.checkedAt, Date.UTC(2026, 11, 4) + row.spec.replicate);
    } else assert.fail(`${id}: unexpected delegate operation ${call.kind}`);
  }
  if (row.spec.path === "ids") assert.equal(row.calls.length, 0);
  const correct = candidateExact && semanticCorrect && reportedWorkCorrect && row.inputUnchanged && row.ownership.detached;
  assert.equal(row.correct, correct);
  if (requireCorrect) assert.ok(correct, `${id}: candidate contract`);
  return correct;
}

export async function verifyCapture(filename) {
  const rawBytes = await readFile(filename), raw = JSON.parse(rawBytes);
  const protocolBytes = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBytes);
  assert.equal(raw.protocolSha256, sha(protocolBytes));
  assert.equal(raw.baseline, protocol.baseline);
  assert.equal(raw.complete, true); assert.equal(raw.fatal, null);
  assert.ok(rawBytes.byteLength <= protocol.limits.maximumRawBytes);
  assert.ok(Object.values(raw.gates).every((gate) => gate === true));
  assert.match(raw.sourceCommit, /^[a-f0-9]{40}$/);
  const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const inputs = [...new Set([
    ...git("ls-tree", "-r", "--name-only", raw.sourceCommit, "--", "src", "package.json", "package-lock.json").toString().trim().split("\n"),
    ...["protocol.json", "fixtures.ts", "run.mjs", "verify.mjs", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/type-faithful-range-candidates/${file}`),
    "tests/range-index-predicates.test.ts", "tests/secondary-index.test.ts", "tests/e2e/range-index-predicates.spec.ts", "vitest.config.ts", "playwright.config.ts",
  ])].sort();
  equal(raw.source.map((input) => input.path), inputs);
  for (const input of raw.source) {
    assert.equal(sha(normal(git("show", `${raw.sourceCommit}:${input.path}`))), input.sha256);
    assert.equal(sha(normal(await readFile(path.join(root, ...input.path.split("/"))))), input.sha256);
  }
  equal(normal(git("diff", "--name-only", raw.baseline, raw.sourceCommit, "--", "src")).trim().split("\n"), ["src/secondary-index.ts"]);
  const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild");
  assert.equal(esbuild.version, raw.environment.esbuild);
  const apis = new Map();
  for (const arm of ["baseline", "candidate"]) {
    const revision = arm === "baseline" ? raw.baseline : raw.sourceCommit, loaded = new Map();
    const built = await esbuild.build({
      absWorkingDir: root, stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p19-public-entry.ts", loader: "ts" },
      bundle: true, platform: "node", format: "esm", target: "es2022", write: false,
      plugins: [{ name: "independent-exact-git-rebuild", setup(build) {
        build.onLoad({ filter: /\.ts$/ }, ({ path: filename }) => {
          const relative = path.relative(root, filename).replaceAll("\\", "/");
          if (!relative.startsWith("src/")) return null;
          const contents = normal(git("show", `${revision}:${relative}`));
          loaded.set(relative, sha(contents));
          return { contents, loader: "ts" };
        });
      } }],
    });
    const executable = raw.executables[arm], code = built.outputFiles[0].text;
    assert.equal(code, executable.code, `${arm}: executable differs from independent Git rebuild`);
    assert.equal(sha(code), executable.sha256);
    equal([...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([filename, sha256]) => ({ path: filename, sha256 })), executable.loaded);
    assert.ok(loaded.size > 10);
    for (const required of ["src/query.ts", "src/secondary-index.ts", "src/browser/client.ts", "src/browser/collection.ts"]) assert.ok(loaded.has(required));
    apis.set(arm, await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`));
  }
  const specs = [];
  for (const recipe of protocol.matrix.recipes) for (const queryPath of protocol.matrix.paths) {
    for (const budget of protocol.matrix.budgets) for (const payload of protocol.matrix.payloads) for (const replicate of protocol.matrix.replicates) {
      specs.push({ recipe, path: queryPath, budget, payload, replicate });
    }
  }
  assert.equal(specs.length, protocol.matrix.trialsPerArm); assert.equal(raw.rows.length, protocol.matrix.rawRows);
  const byArm = new Map();
  const { runCase } = await import("./fixtures.ts");
  for (const arm of ["baseline", "candidate"]) {
    const rows = raw.rows.filter((row) => row.arm === arm);
    equal(rows.map((row) => row.spec), specs);
    for (const row of rows) {
      verifyObservation(row, arm === "candidate");
      const { arm: _arm, ...observation } = row;
      equal(await runCase(apis.get(arm), row.spec), observation, `${arm}/${row.id}: executable work replay`);
    }
    byArm.set(arm, new Map(rows.map((row) => [row.id, row])));
  }
  assert.equal(raw.pairs.length, specs.length);
  for (const [index, spec] of specs.entries()) {
    const id = [spec.recipe, spec.path, spec.budget, spec.payload, spec.replicate].join("/");
    const before = byArm.get("baseline").get(id), after = byArm.get("candidate").get(id);
    const control = protocol.controls.recipes.includes(spec.recipe);
    const workEqual = canonical([before.candidateIds, before.outcome, before.calls, before.clones, before.ownership]) === canonical([after.candidateIds, after.outcome, after.calls, after.clones, after.ownership]);
    const pair = { id, control, baselineCorrect: before.correct, candidateCorrect: after.correct, pageEqual: before.page.encoded === after.page.encoded, planEqual: canonical(before.plan) === canonical(after.plan), controlWorkEqual: control ? workEqual : null };
    equal(raw.pairs[index], pair);
    assert.ok(pair.pageEqual && pair.planEqual);
    if (control) assert.ok(before.correct && after.correct && workEqual);
    equal(raw.rows.slice(index * 2, index * 2 + 2).map((row) => [row.arm, row.id]), (index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]).map((arm) => [arm, id]));
  }
  assert.equal(raw.pairs.filter((pair) => pair.control).length, protocol.controls.pairs);
  const count = (rows) => ({
    trials: rows.length, exactCandidates: rows.filter((row) => row.candidateExact).length, contracts: rows.filter((row) => row.correct).length,
    browserTrials: rows.filter((row) => row.spec.path !== "ids").length,
    expectedResults: rows.filter((row) => row.kind === "expected-results").length, legitimateRejections: rows.filter((row) => row.kind === "legitimate-rejection").length,
    unnecessaryRejections: rows.filter((row) => row.kind === "unnecessary-rejection").length, otherBrowserOutcomes: rows.filter((row) => row.spec.path !== "ids" && row.kind === "other").length,
    falsePositiveIds: rows.reduce((sum, row) => sum + row.falsePositiveIds.length, 0), missingIds: rows.reduce((sum, row) => sum + row.missingIds.length, 0),
    readerCalls: rows.reduce((sum, row) => sum + row.calls.filter((call) => call.kind === "remote").length, 0),
    delegateCalls: rows.reduce((sum, row) => sum + row.calls.filter((call) => call.kind !== "remote").length, 0),
    cloneAttempts: rows.reduce((sum, row) => sum + row.clones.length, 0), cloneSuccesses: rows.reduce((sum, row) => sum + row.clones.filter((event) => "output" in event).length, 0),
  });
  equal(raw.summary, protocol.matrix.recipes.map((recipe) => ({
    recipe, ...Object.fromEntries(["baseline", "candidate"].map((arm) => [arm, count(raw.rows.filter((row) => row.arm === arm && row.spec.recipe === recipe))])),
  })));
  equal(raw.browserOutcomes, ["tight", "wide"].flatMap((budget) => ["baseline", "candidate"].map((arm) => ({
    budget, arm, ...count(raw.rows.filter((row) => row.arm === arm && row.spec.budget === budget && row.spec.path !== "ids")),
  }))));
  for (const artifact of raw.derivatives) assert.equal(sha(await readFile(path.join(path.dirname(filename), artifact.path))), artifact.sha256);
  const stem = filename.slice(0, -5), csv = (await readFile(`${stem}-trials.csv`, "utf8")).trimEnd().split("\n").map((line) => line.split(","));
  equal(csv[0], ["arm", "recipe", "path", "budget", "payload", "replicate", "contract", "candidateExact", "semanticCorrect", "kind", "actualCandidates", "expectedCandidates", "falsePositives", "missing", "readerCalls", "delegateCalls", "cloneAttempts", "cloneSuccesses", "reportedWorkCorrect", "ownershipDetached", "inputUnchanged", "pageBytes"]);
  assert.equal(csv.length, raw.rows.length + 1);
  for (const [index, row] of raw.rows.entries()) equal(csv[index + 1], [
    row.arm, row.spec.recipe, row.spec.path, row.spec.budget, row.spec.payload, row.spec.replicate,
    row.correct, row.candidateExact, row.semanticCorrect, row.kind, row.candidateIds.length, row.expected.candidates.length,
    row.falsePositiveIds.length, row.missingIds.length, row.calls.filter((call) => call.kind === "remote").length,
    row.calls.filter((call) => call.kind !== "remote").length, row.clones.length, row.clones.filter((event) => "output" in event).length,
    row.reportedWorkCorrect, row.ownership.detached, row.inputUnchanged, Buffer.byteLength(row.page.encoded),
  ].map(String));
  const candidateSvg = await readFile(`${stem}-candidates.svg`, "utf8");
  const bars = [...candidateSvg.matchAll(/<rect data-arm="([^"]+)" data-recipe="([^"]+)" data-exact="(\d+)" x="300" y="(\d+)" width="([\d.]+)" height="8" fill="([^"]+)"\/>/g)];
  assert.equal(bars.length, protocol.matrix.recipes.length * 2);
  for (const [index, bar] of bars.entries()) {
    const entry = raw.summary[Math.floor(index / 2)], arm = index % 2 ? "candidate" : "baseline";
    equal(bar.slice(1), [arm, entry.recipe, entry[arm].exactCandidates, 82 + Math.floor(index / 2) * 30 - 7 + index % 2 * 10, (entry[arm].exactCandidates / 36 * 420).toFixed(2), index % 2 ? "#24834b" : "#4267a4"].map(String));
  }
  const outcomeSvg = await readFile(`${stem}-outcomes.svg`, "utf8");
  const segments = [...outcomeSvg.matchAll(/<rect data-budget="([^"]+)" data-arm="([^"]+)" data-bucket="([^"]+)" data-count="(\d+)" x="([\d.]+)" y="(\d+)" width="([\d.]+)" height="24" fill="([^"]+)"\/>/g)];
  assert.equal(segments.length, 16);
  for (const [index, entry] of raw.browserOutcomes.entries()) {
    let x = 230;
    for (const [n, bucket] of ["expectedResults", "legitimateRejections", "unnecessaryRejections", "otherBrowserOutcomes"].entries()) {
      const count = entry[bucket], width = count / 240 * 610;
      equal(segments[index * 4 + n].slice(1), [entry.budget, entry.arm, bucket, count, x.toFixed(2), 95 + index * 58, width.toFixed(2), ["#24834b", "#6b7785", "#b87719", "#bd4141"][n]].map(String));
      x += width;
    }
  }
  return {
    verified: true, rows: raw.rows.length, replayedRows: raw.rows.length, pairs: raw.pairs.length,
    controls: raw.pairs.filter((pair) => pair.control).length, sourceInputs: raw.source.length,
    clones: raw.rows.reduce((sum, row) => sum + row.clones.length, 0), readerAndDelegateCalls: raw.rows.reduce((sum, row) => sum + row.calls.length, 0),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2], "Provide the raw capture filename");
  console.log(JSON.stringify(await verifyCapture(path.resolve(process.argv[2]))));
  if (process.argv[3]) {
    const raw = JSON.parse(await readFile(path.resolve(process.argv[2]), "utf8"));
    const native = JSON.parse(await readFile(path.resolve(process.argv[3]), "utf8"));
    const protocol = JSON.parse(await readFile(path.join(here, "protocol.json"), "utf8"));
    assert.equal(native.sourceCommit, raw.sourceCommit); assert.equal(native.protocolSha256, raw.protocolSha256);
    assert.equal(native.observations.length, protocol.native.totalCases);
    const candidates = new Map(raw.rows.filter((row) => row.arm === "candidate").map(({ arm: _arm, ...row }) => [row.id, row]));
    const seen = new Set(), versions = new Map();
    for (const entry of native.observations) {
      assert.ok(protocol.native.engines.includes(entry.engine)); assert.ok(entry.browserVersion);
      verifyObservation(entry.observation, true);
      equal(entry.observation, candidates.get(entry.observation.id), "Native work differs from the frozen candidate row");
      const spec = entry.observation.spec;
      assert.ok(protocol.native.recipes.includes(spec.recipe));
      assert.equal(spec.payload, protocol.native.payload); assert.equal(spec.replicate, protocol.native.replicate);
      const id = `${entry.engine}/${entry.observation.id}`;
      assert.ok(!seen.has(id)); seen.add(id);
      if (versions.has(entry.engine)) assert.equal(entry.browserVersion, versions.get(entry.engine));
      versions.set(entry.engine, entry.browserVersion);
    }
    equal([...versions.keys()].sort(), [...protocol.native.engines].sort());
    for (const engine of versions.keys()) assert.equal(native.observations.filter((entry) => entry.engine === engine).length, protocol.native.casesPerEngine);
    console.log(JSON.stringify({ nativeVerified: true, cases: seen.size, versions: Object.fromEntries(versions) }));
  }
}
