import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const normal = (value) => value.toString().replace(/\r\n/g, "\n");
const canonical = (value) => value === null || typeof value !== "object"
  ? JSON.stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
const equal = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message);
const own = (value, field) => Object.entries(value).find(([key]) => key === field)?.[1];

function reconstruct(spec) {
  const ids = [["c", "a", "d", "b"], ["d", "c", "b", "a"], ["b", "d", "a", "c"]][spec.replicate];
  assert.ok(ids);
  const label = spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea";
  const documents = ids.map((id) => Object.fromEntries([
    ["id", id], ["status", "ready"],
    ...((spec.availability === "present" || spec.availability === "mixed" && ["a", "c"].includes(id))
      ? [[spec.field, ["a", "d"].includes(id) ? {} : { label }]] : []),
  ]));
  let query, expected;
  const emptyTest = { field: spec.field, operator: "eq", value: {} };
  if (spec.family === "query") {
    query = spec.recipe.startsWith("order-")
      ? { version: 1, orderBy: [{ field: spec.field, direction: spec.recipe.endsWith("asc") ? "asc" : "desc" }] }
      : { version: 1, where: spec.recipe === "and-not"
          ? { and: [{ field: "status", operator: "eq", value: "ready" }, { not: emptyTest }] }
          : spec.recipe === "in-object"
            ? { field: spec.field, operator: "in", value: [{}, { label }] }
            : { ...emptyTest, operator: spec.recipe === "ne-object" ? "ne" : "eq" } };
    let result = [...documents];
    if (spec.recipe.startsWith("order-")) {
      const sign = spec.recipe.endsWith("asc") ? 1 : -1;
      result.sort((left, right) => {
        const a = own(left, spec.field), b = own(right, spec.field);
        const comparison = a === undefined ? Number(b !== undefined)
          : b === undefined ? -1 : JSON.stringify(a).localeCompare(JSON.stringify(b));
        return sign * comparison || left.id.localeCompare(right.id);
      });
    } else {
      result = result.filter((document) => {
        const field = own(document, spec.field);
        if (spec.recipe === "in-object") return field !== undefined;
        const matches = field !== undefined && Object.keys(field).length === 0;
        return spec.recipe === "eq-object" ? matches : !matches;
      }).sort((a, b) => a.id.localeCompare(b.id));
    }
    expected = { documents: result, plan: "scan", indexName: null, scannedDocuments: 4 };
  } else {
    const point = spec.recipe === "browser-point-projection";
    query = { version: 1, where: { field: point ? "id" : "status", operator: "eq", value: point ? "b" : "ready" } };
    const covering = ["covering-build-roundtrip", "covering-update"].includes(spec.recipe);
    const projected = documents.filter((document) => !point || document.id === "b").sort((a, b) => a.id.localeCompare(b.id))
      .map((document) => Object.fromEntries([
        ["id", document.id], ...(covering ? [["status", "ready"]] : []),
        ...(own(document, spec.field) === undefined ? [] : [[spec.field, own(document, spec.field)]]),
      ]));
    expected = covering ? {
      documents: projected,
      page: { version: 1, definition: { name: "by-status", fields: ["status"], mode: "equality", include: [spec.field] }, entries: [{ values: ["ready"], ids: ["a", "b", "c", "d"] }], projections: Object.fromEntries(projected.map((document) => [document.id, document])) },
    } : {
      documents: projected, plan: point ? "point" : spec.recipe === "covered-browser-projection" ? "index" : "scan",
      indexName: spec.recipe === "covered-browser-projection" ? "by-status" : null, scannedDocuments: point ? 1 : 4,
    };
  }
  return { documents, query, expected };
}

export function verifyObservation(row, requireCorrect = false) {
  const { documents, query, expected } = reconstruct(row.spec);
  const id = [row.spec.family, row.spec.recipe, row.spec.field, row.spec.availability, row.spec.payload, row.spec.replicate].join("/");
  assert.equal(row.id, id);
  equal(row.documents, documents, `${id}: inputs`);
  equal(row.query, query, `${id}: query`);
  equal(row.expected, expected, `${id}: reference`);
  assert.equal(row.ownership.applicable, row.spec.family === "projection");
  assert.equal(row.ownership.inputUnchanged, true);
  assert.equal(row.ownership.detached, true);
  const correct = row.outcome.status === "returned" && canonical(row.outcome.value) === canonical(expected);
  assert.equal(row.correct, correct, `${id}: contract`);
  if (requireCorrect) assert.ok(correct, `${id}: candidate contract`);
  for (const event of row.clones) {
    if (event.input.type === "function") {
      assert.equal(event.error?.name, "DataCloneError");
      assert.ok(!("output" in event));
      assert.ok(!requireCorrect, `${id}: candidate cloned an inherited function`);
    } else {
      assert.equal(event.input.type, "json");
      assert.ok(!event.error);
      equal(event.output, event.input, `${id}: clone payload`);
    }
  }
  for (const call of row.calls) {
    if (call.kind !== "remote") {
      assert.equal(call.kind, "scan");
      assert.equal(row.spec.recipe, "collection-projection");
      continue;
    }
    assert.equal(call.response.status, "found");
    assert.equal(call.response.key, call.key);
    assert.equal(call.response.etag, `p18:${call.key}`);
    assert.equal(call.ifNoneMatch, null);
    assert.equal(call.response.bytes, new TextEncoder().encode(JSON.stringify(call.response.value)).byteLength);
    if (call.key.endsWith("/HEAD.json")) {
      assert.equal(call.response.value.revision, 1);
      assert.equal(call.response.value.records, 4);
    } else if (call.key.includes("/snapshots/")) {
      equal(call.response.value.documents, Object.fromEntries(documents.map((document) => [document.id, document])), `${id}: snapshot`);
    } else {
      assert.ok(call.key.includes("/indexes/by-status/"));
      assert.equal(row.spec.recipe, "covered-browser-projection");
      const page = reconstruct({ ...row.spec, recipe: "covering-build-roundtrip" }).expected.page;
      equal(call.response.value, page, `${id}: covering read`);
    }
  }
  const expectedProbes = row.spec.family === "projection" && row.outcome.status === "returned"
    ? expected.documents.filter((document) => own(document, row.spec.field) !== undefined).map((document) => ({
        id: document.id, field: row.spec.field, before: own(document, row.spec.field),
        after: { ...own(document, row.spec.field), _p18_probe: true },
      })) : [];
  equal(row.ownership.probes, expectedProbes, `${id}: ownership probes`);
  if (correct && row.spec.family === "projection") {
    if (row.spec.recipe === "collection-projection") equal(row.calls, [{ kind: "scan" }]);
    if (row.spec.recipe.includes("browser")) {
      assert.equal(row.calls.length, 2);
      assert.ok(row.calls[0].key.endsWith("/HEAD.json"));
      assert.ok(row.calls[1].key.includes(row.spec.recipe === "covered-browser-projection" ? "/indexes/" : "/snapshots/"));
    }
  }
  return correct;
}

export async function verifyCapture(filename) {
  const raw = JSON.parse(await readFile(filename, "utf8"));
  const protocolBytes = normal(await readFile(path.join(here, "protocol.json")));
  const protocol = JSON.parse(protocolBytes);
  assert.equal(raw.protocolSha256, sha(protocolBytes));
  assert.equal(raw.baseline, protocol.baseline);
  assert.equal(raw.complete, true);
  assert.equal(raw.fatal, null);
  assert.ok(Object.values(raw.gates).every((value) => value === true));
  assert.match(raw.sourceCommit, /^[a-f0-9]{40}$/);
  const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const expectedInputs = [...new Set([
    ...git("ls-tree", "-r", "--name-only", raw.sourceCommit, "--", "src", "package.json", "package-lock.json").toString().trim().split("\n"),
    ...["protocol.json", "fixtures.ts", "run.mjs", "verify.mjs", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/own-field-query-projections/${file}`),
    "tests/query-own-fields.test.ts", "tests/secondary-index.test.ts", "tests/e2e/query-own-fields.spec.ts", "vitest.config.ts", "playwright.config.ts",
  ])].sort();
  equal(raw.source.map((input) => input.path), expectedInputs);
  for (const input of raw.source) {
    assert.equal(sha(normal(git("show", `${raw.sourceCommit}:${input.path}`))), input.sha256, input.path);
    assert.equal(sha(normal(await readFile(path.join(root, ...input.path.split("/"))))), input.sha256, `Current frozen input: ${input.path}`);
  }
  for (const arm of ["baseline", "candidate"]) {
    const executable = raw.executables[arm];
    assert.equal(sha(executable.code), executable.sha256);
    assert.ok(executable.loaded.length > 10);
    assert.equal(new Set(executable.loaded.map((item) => item.path)).size, executable.loaded.length);
    for (const input of executable.loaded) {
      assert.ok(input.path.startsWith("src/"));
      assert.equal(sha(normal(git("show", `${arm === "baseline" ? raw.baseline : raw.sourceCommit}:${input.path}`))), input.sha256);
    }
    for (const required of ["src/query.ts", "src/secondary-index.ts", "src/browser/client.ts", "src/browser/collection.ts"]) {
      assert.ok(executable.loaded.some((item) => item.path === required));
    }
    const api = await import(`data:text/javascript;base64,${Buffer.from(executable.code).toString("base64")}`);
    const check = api.evaluateThimbleQuery([JSON.parse('{"id":"missing"}'), JSON.parse('{"id":"owned","__proto__":{}}')], {
      version: 1, where: { field: "__proto__", operator: "eq", value: {} },
    }).documents.map((document) => document.id);
    equal(check, arm === "baseline" ? ["missing", "owned"] : ["owned"]);
  }
  const expectedIds = [];
  for (const family of ["query", "projection"]) for (const recipe of protocol.matrix[family].recipes) {
    for (const field of protocol.matrix[family].fields) for (const availability of protocol.matrix.availability) {
      for (const payload of protocol.matrix.payloads) for (let replicate = 0; replicate < protocol.matrix.replicates; replicate++) {
        expectedIds.push([family, recipe, field, availability, payload, replicate].join("/"));
      }
    }
  }
  assert.equal(raw.rows.length, protocol.matrix.trialsPerArm * 2);
  const byArm = new Map();
  for (const arm of ["baseline", "candidate"]) {
    const selected = raw.rows.filter((row) => row.arm === arm);
    assert.equal(selected.length, expectedIds.length);
    equal(selected.map((row) => row.id), expectedIds);
    for (const row of selected) verifyObservation(row, arm === "candidate");
    byArm.set(arm, new Map(selected.map((row) => [row.id, row])));
  }
  assert.equal(raw.pairs.length, expectedIds.length);
  for (const [index, id] of expectedIds.entries()) {
    const before = byArm.get("baseline").get(id), after = byArm.get("candidate").get(id);
    const control = ["title", "_custom"].includes(before.spec.field) || before.spec.availability === "present";
    const workEqual = canonical([before.outcome, before.calls, before.clones, before.ownership]) === canonical([after.outcome, after.calls, after.clones, after.ownership]);
    equal(raw.pairs[index], { id, control, baselineCorrect: before.correct, candidateCorrect: after.correct, controlWorkEqual: control ? workEqual : null });
    if (control) assert.ok(before.correct && after.correct && workEqual);
    const pair = raw.rows.slice(index * 2, index * 2 + 2);
    equal(pair.map((row) => row.arm), index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]);
    assert.ok(pair.every((row) => row.id === id));
  }
  for (const entry of raw.summary) {
    for (const arm of ["baseline", "candidate"]) {
      const rows = raw.rows.filter((row) => row.arm === arm && row.spec.family === entry.family && row.spec.recipe === entry.recipe);
      equal(entry[arm], {
        trials: rows.length, correct: rows.filter((row) => row.correct).length,
        incorrect: rows.filter((row) => row.outcome.status === "returned" && !row.correct).length,
        threw: rows.filter((row) => row.outcome.status === "threw").length,
        readerCalls: rows.reduce((sum, row) => sum + row.calls.length, 0),
        cloneAttempts: rows.reduce((sum, row) => sum + row.clones.length, 0),
        cloneSuccesses: rows.reduce((sum, row) => sum + row.clones.filter((event) => "output" in event).length, 0),
        functionClones: rows.reduce((sum, row) => sum + row.clones.filter((event) => event.input.type === "function").length, 0),
      });
    }
  }
  const stem = filename.slice(0, -5);
  for (const derivative of raw.derivatives) assert.equal(sha(await readFile(path.join(path.dirname(filename), derivative.path))), derivative.sha256);
  const csv = (await readFile(`${stem}-trials.csv`, "utf8")).trimEnd().split("\n").map((line) => line.split(","));
  equal(csv[0], ["arm", "family", "recipe", "field", "availability", "payload", "replicate", "contract", "outcome", "error", "documents", "readerCalls", "cloneAttempts", "cloneSuccesses", "functionClones", "ownershipProbes", "inputUnchanged", "detached"]);
  assert.equal(csv.length, raw.rows.length + 1);
  for (const [index, row] of raw.rows.entries()) equal(csv[index + 1], [
    row.arm, row.spec.family, row.spec.recipe, row.spec.field, row.spec.availability, row.spec.payload, row.spec.replicate,
    row.correct, row.outcome.status, row.outcome.status === "threw" ? row.outcome.error.name : "",
    row.outcome.status === "returned" ? row.outcome.value.documents.length : 0, row.calls.length,
    row.clones.length, row.clones.filter((event) => "output" in event).length,
    row.clones.filter((event) => event.input.type === "function").length,
    row.ownership.probes.length, row.ownership.inputUnchanged, row.ownership.detached,
  ].map(String));
  const contracts = await readFile(`${stem}-contracts.svg`, "utf8");
  const bars = [...contracts.matchAll(/<rect data-arm="([^"]+)" data-recipe="([^"]+)" data-pass="(\d+)" x="300" y="(\d+)" width="([\d.]+)" height="8" fill="([^"]+)"\/>/g)];
  assert.equal(bars.length, 24);
  for (const [index, bar] of bars.entries()) {
    const entry = raw.summary[Math.floor(index / 2)], arm = index % 2 ? "candidate" : "baseline";
    equal(bar.slice(1), [arm, entry.recipe, entry[arm].correct, 80 + Math.floor(index / 2) * 36 - 7 + index % 2 * 10, (entry[arm].correct / 108 * 420).toFixed(2), index % 2 ? "#24834b" : "#4267a4"].map(String));
  }
  const outcomes = await readFile(`${stem}-outcomes.svg`, "utf8");
  const segments = [...outcomes.matchAll(/<rect data-family="([^"]+)" data-arm="([^"]+)" data-bucket="([^"]+)" data-count="(\d+)" x="([\d.]+)" y="(\d+)" width="([\d.]+)" height="22" fill="([^"]+)"\/>/g)];
  assert.equal(segments.length, 12);
  let segment = 0;
  for (const [f, family] of ["query", "projection"].entries()) for (const [a, arm] of ["baseline", "candidate"].entries()) {
    let x = 220;
    for (const [n, bucket] of ["correct", "incorrect", "threw"].entries()) {
      const count = raw.summary.filter((entry) => entry.family === family).reduce((sum, entry) => sum + entry[arm][bucket], 0);
      const width = count / 648 * 560;
      equal(segments[segment++].slice(1), [family, arm, bucket, count, x.toFixed(2), 85 + (f * 2 + a) * 48, width.toFixed(2), ["#24834b", "#bd4141", "#b87719"][n]].map(String));
      x += width;
    }
  }
  return { verified: true, rows: raw.rows.length, pairs: raw.pairs.length, controls: raw.pairs.filter((pair) => pair.control).length, sourceInputs: raw.source.length, clones: raw.rows.reduce((sum, row) => sum + row.clones.length, 0), readerCalls: raw.rows.reduce((sum, row) => sum + row.calls.length, 0) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2], "Provide the raw capture filename");
  console.log(JSON.stringify(await verifyCapture(path.resolve(process.argv[2]))));
  if (process.argv[3]) {
    const comparative = JSON.parse(await readFile(path.resolve(process.argv[2]), "utf8"));
    const native = JSON.parse(await readFile(path.resolve(process.argv[3]), "utf8"));
    assert.equal(native.sourceCommit, comparative.sourceCommit);
    assert.equal(native.protocolSha256, comparative.protocolSha256);
    const candidates = new Map(comparative.rows.filter((row) => row.arm === "candidate").map(({ arm: _arm, ...row }) => [row.id, row]));
    assert.equal(native.observations.length, 108);
    const seen = new Set();
    const versions = new Map();
    for (const entry of native.observations) {
      assert.ok(["chromium", "firefox", "webkit"].includes(entry.engine));
      assert.ok(entry.browserVersion);
      verifyObservation(entry.observation, true);
      equal(entry.observation, candidates.get(entry.observation.id), "Native observation differs from its fixed-clock candidate row");
      const spec = entry.observation.spec;
      assert.equal(spec.availability, "mixed");
      assert.equal(spec.payload, "multibyte");
      assert.equal(spec.replicate, 0);
      assert.ok((spec.family === "query" ? ["__proto__", "toString", "title"] : ["toString", "hasOwnProperty", "title"]).includes(spec.field));
      const key = `${entry.engine}/${entry.observation.id}`;
      assert.ok(!seen.has(key)); seen.add(key);
      versions.set(entry.engine, entry.browserVersion);
    }
    equal([...versions.keys()].sort(), ["chromium", "firefox", "webkit"]);
    for (const engine of versions.keys()) assert.equal(native.observations.filter((entry) => entry.engine === engine).length, 36);
    console.log(JSON.stringify({ nativeVerified: true, cases: seen.size, versions: Object.fromEntries(versions) }));
  }
}
