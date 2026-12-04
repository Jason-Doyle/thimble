import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const normal = (body) => body.toString().replace(/\r\n/g, "\n");
const sha = (body) => createHash("sha256").update(body).digest("hex");
const text = (value) => value === null || typeof value !== "object" ? JSON.stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(text).join(",")}]`
    : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${text(value[key])}`).join(",")}}`;
const equal = (actual, expected, message = "JSON equality") => assert.equal(sha(text(actual)), sha(text(expected)), message);
const copy = (value) => JSON.parse(JSON.stringify(value));
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const profiles = ["latin-collision", "ring-collision", "ordinary-object", "ordered-array", "strict-scalar", "prototype-keys"];
const paths = ["evaluator", "trie-scan", "snapshot-scan", "trie-covered", "snapshot-covered"];
const operators = ["eq", "ne", "in", "contains"], phases = ["setup", "exercise", "ownership", "cleanup"];
const computationMetrics = new Set(["stringifyCalls", "stringifyBytes", "localeCalls", "localeInputBytes"]);
const metricKeys = ["readerGets", "readerBytes", "cacheGets", "cacheSets", "memoryOperations", "clones", "cloneBytes", "stringifyCalls", "stringifyBytes", "localeCalls", "localeInputBytes", "events"];
const defect = (spec) => ["latin-collision", "ring-collision"].includes(spec.profile);
const caseId = (spec) => [spec.profile, spec.path, spec.permutation].join("/");
export function specifications() {
  const result = [];
  for (const profile of profiles) for (const path of paths) for (const permutation of [0, 1]) result.push({ profile, path, permutation });
  return result;
}
function reordered(value, reverse) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => reordered(item, reverse));
  const keys = Object.keys(value); if (reverse) keys.reverse();
  const result = {};
  for (const key of keys) Object.defineProperty(result, key, { enumerable: true, configurable: true, writable: true, value: reordered(value[key], reverse) });
  return result;
}
function referenceData(spec) {
  const label = "caf\u00e9-\u96ea";
  let first, second;
  if (spec.profile === "latin-collision") {
    first = JSON.parse('{"\\u00e9":1,"e\\u0301":2}'); second = JSON.parse('{"\\u00e9":9,"e\\u0301":2}');
  } else if (spec.profile === "ring-collision") {
    first = { wrap: [JSON.parse('{"\\u00c5":{"n":1},"\\u212b":{"n":2},"A\\u030a":{"n":3}}')], final: true };
    for (const item of Object.values(first.wrap[0])) item.text = label;
    second = copy(first); second.wrap[0]["\u00c5"].n = 9;
  } else if (spec.profile === "ordinary-object") {
    first = { first: { alpha: 1, beta: [label, false, null] }, second: { count: 2, text: label } };
    second = copy(first); second.first.alpha = 9;
  } else if (spec.profile === "ordered-array") {
    first = [1, { alpha: label, beta: [false, null] }]; second = copy(first).reverse();
  } else if (spec.profile === "strict-scalar") { first = 1; second = "1"; }
  else {
    first = JSON.parse('{"__proto__":{"kept":1},"constructor":[2],"toString":""}');
    first.constructor.push(label); first.toString = label;
    second = copy(first); second.__proto__.kept = 9;
  }
  const document = (id, value, count) => ({ id, kind: "kept", payload: reordered(value, spec.permutation === 1),
    group: [reordered(value, spec.permutation === 1)], label: { text: label, detail: { count } } });
  const documents = [document("match", first, 1), document("other", second, 2)];
  if (spec.permutation) documents.reverse();
  return { documents, operand: reordered(first, spec.permutation === 0) };
}
function queriesFor(spec, operand) {
  return operators.map((operator) => {
    const comparison = { field: operator === "contains" ? "group" : "payload", operator, value: operator === "in" ? [operand] : operand };
    return { version: 1, maxScanDocuments: 2, limit: 2, where: spec.path.endsWith("covered")
      ? { and: [{ field: "kind", operator: "eq", value: "kept" }, comparison] } : comparison };
  });
}
export function expectedOutcomes(spec, arm) {
  const { documents } = referenceData(spec), byId = new Map(documents.map((document) => [document.id, document]));
  return operators.map((operator) => {
    const ids = arm === "baseline" && defect(spec) ? operator === "ne" ? ["match", "other"] : [] : [operator === "ne" ? "other" : "match"];
    return { operator, result: { documents: ids.map((id) => spec.path.endsWith("covered") ? { id, label: byId.get(id).label } : byId.get(id)),
      plan: spec.path.endsWith("covered") ? "index" : "scan", indexName: spec.path.endsWith("covered") ? "by-kind" : null, scannedDocuments: 2 }, error: null };
  });
}
function budgetMessage(spec) {
  if (spec.path.endsWith("covered")) return "Secondary index by-kind matched 2 documents, above the configured maximum of 1";
  if (spec.path === "trie-scan") return "Query scan contains more than 1 documents";
  return "Query scan contains 2 documents, above the configured maximum of 1";
}
function counts(row, phase) {
  const events = row.events.filter((item) => !phase || item.phase === phase), clones = row.clones.filter((item) => !phase || item.phase === phase);
  const computations = row.computations.filter((item) => !phase || item.phase === phase);
  return {
    readerGets: events.filter((item) => item.op === "reader-get").length,
    readerBytes: events.filter((item) => item.op === "reader-found").reduce((sum, item) => sum + item.bytes, 0),
    cacheGets: events.filter((item) => item.op === "cache-get").length,
    cacheSets: events.filter((item) => item.op === "cache-set").length,
    memoryOperations: events.filter((item) => item.op.startsWith("memory-")).length,
    clones: clones.length, cloneBytes: clones.reduce((sum, item) => sum + item.bytes, 0),
    stringifyCalls: computations.filter((item) => item.kind === "stringify").length,
    stringifyBytes: computations.filter((item) => item.kind === "stringify").reduce((sum, item) => sum + item.bytes, 0),
    localeCalls: computations.filter((item) => item.kind === "localeCompare").length,
    localeInputBytes: computations.filter((item) => item.kind === "localeCompare").reduce((sum, item) => sum + item.bytes, 0),
    events: events.length,
  };
}
export function normalised(row, scope = "all") {
  const { arm, expected, ...result } = row;
  result.events = row.events.map(({ sequence, ...event }) => text(event)).sort();
  result.clones = row.clones.map(text).sort();
  if (scope === "io") {
    delete result.computations;
    result.work = Object.fromEntries(Object.entries(row.work).map(([phase, work]) => [phase, Object.fromEntries(Object.entries(work).filter(([key]) => !computationMetrics.has(key)))]));
  } else result.computations = row.computations.map(({ sequence, ...entry }) => text(entry)).sort();
  return result;
}
function validatePages(row, data) {
  const { spec, fixture } = row, covered = spec.path.endsWith("covered"), layout = spec.path.startsWith("snapshot") ? "snapshot" : "trie";
  assert.equal(fixture.collection, "notes"); assert.equal(fixture.layout, layout); assert.equal(fixture.covered, covered);
  const definition = { name: "by-kind", fields: ["kind"], mode: "equality", include: ["payload", "group", "label"] };
  equal(fixture.definition, definition);
  if (spec.path === "evaluator") { equal(fixture.objects, []); return; }
  const prefix = `content-${layout}/notes`, objects = new Map(fixture.objects.map((object) => [object.key, object]));
  assert.equal(objects.size, fixture.objects.length);
  const used = new Set(), node = (hash, type = "node") => {
    const key = type === "index" ? `${prefix}/indexes/by-kind/${hash}.json` : type === "snapshot" ? `${prefix}/snapshots/${hash}.json` : `${prefix}/nodes/${hash}.json`;
    const object = objects.get(key); assert.ok(object, `Missing fixture reference ${key}`); used.add(key); return object;
  };
  for (const object of fixture.objects) {
    assert.equal(object.bytes, Buffer.byteLength(object.encoded));
    equal(JSON.parse(object.encoded), object.value); assert.equal(JSON.stringify(object.value), object.encoded);
    if (object.hash !== null) { assert.equal(sha(object.encoded), object.hash); assert.equal(object.etag, `p22:${object.hash}`); }
  }
  const headKey = `${prefix}/HEAD.json`, head = objects.get(headKey); assert.ok(head);
  assert.equal(head.hash, null); assert.equal(head.etag, "p22:HEAD:1"); used.add(headKey); assert.equal(head.value.revision, 1);
  const expectedHead = { revision: 1 };
  if (layout === "snapshot") {
    const page = node(head.value.snapshotHash, "snapshot");
    equal(page.value, { documents: Object.fromEntries(data.documents.map((document) => [document.id, document])) });
    Object.assign(expectedHead, { snapshotHash: page.hash, records: 2, tombstones: 0, decodedBytes: page.bytes });
  } else {
    const root = node(head.value.rootHash), expectedChildren = {};
    assert.equal(root.value.kind, "root");
    for (const document of data.documents) {
      const path = sha(document.id).slice(0, 2), branchHash = root.value.children[path[0]];
      assert.ok(branchHash); expectedChildren[path[0]] = branchHash;
      const branch = node(branchHash), secondChildren = {}, metadata = {};
      assert.equal(branch.value.kind, "branch");
      for (const [second, hash] of Object.entries(branch.value.children)) {
        const selected = data.documents.filter((item) => sha(item.id).slice(0, 2) === path[0] + second);
        assert.ok(selected.length > 0);
        const leaf = node(hash); equal(leaf.value, { kind: "leaf", documents: Object.fromEntries(selected.map((item) => [item.id, item])) });
        secondChildren[second] = hash; metadata[second] = { records: selected.length, tombstones: 0, decodedBytes: leaf.bytes };
      }
      equal(branch.value, { kind: "branch", children: secondChildren, leafMetadata: metadata });
    }
    equal(root.value, { kind: "root", children: expectedChildren }); expectedHead.rootHash = root.hash;
  }
  if (covered) {
    const reference = head.value.indexes["by-kind"], index = node(reference.hash, "index");
    equal(index.value, { version: 1, definition, entries: [{ values: ["kept"], ids: ["match", "other"] }],
      projections: Object.fromEntries(data.documents.map((document) => [document.id, document])) });
    expectedHead.indexes = { "by-kind": { hash: index.hash, entries: 1, decodedBytes: index.bytes } };
  }
  equal(head.value, expectedHead); equal([...used].sort(), [...objects.keys()].sort(), "Every fixture page is referenced");
}
export function verifyObservation(row, arm) {
  const spec = row.spec, id = caseId(spec), data = referenceData(spec);
  assert.ok(["baseline", "candidate"].includes(arm));
  assert.ok(specifications().some((candidate) => text(candidate) === text(spec))); assert.equal(row.id, id);
  assert.equal(row.fatal, null, `${id}: ${JSON.stringify(row.fatal)}`); assert.equal(row.inputsUnchanged, true);
  equal(row.cleanup, { empty: true, restored: true }); assert.ok(typeof row.locale === "string" && row.locale.length > 0);
  equal(row.fixture.documents, data.documents, `${id}: independent input documents`); equal(row.fixture.operand, data.operand);
  assert.equal(JSON.stringify(row.fixture.documents), JSON.stringify(data.documents), `${id}: declared insertion permutation`);
  assert.equal(JSON.stringify(row.fixture.operand), JSON.stringify(data.operand), `${id}: opposite operand permutation`);
  const queries = queriesFor(spec, data.operand); equal(row.fixture.queries, queries);
  validatePages(row, data);
  const expected = expectedOutcomes(spec, arm); equal(row.outcomes, expected, `${id}: full query results, plans and budgets`);
  if (row.expected) equal(row.expected, expected);
  equal(row.budget, { query: { ...queries[0], maxScanDocuments: 1 }, result: null, error: { name: "Error", message: budgetMessage(spec) } });
  const probes = [], live = expected.flatMap((outcome) => outcome.result.documents.map((document, index) => ({ operator: outcome.operator, index, document })));
  if (spec.path !== "evaluator") {
    const snapshots = new Map(live.map((item) => [`${item.operator}:${item.index}`, copy(item.document)]));
    for (const [index, item] of live.entries()) {
      const before = copy(item.document), mutated = copy(before); mutated.label.detail.count += 100 + index;
      snapshots.set(`${item.operator}:${item.index}`, mutated);
      probes.push({ operator: item.operator, index: item.index, before, mutated,
        others: live.filter((other) => other !== item).map((other) => ({ operator: other.operator, index: other.index, document: snapshots.get(`${other.operator}:${other.index}`) })),
        requery: expected.find((outcome) => outcome.operator === item.operator).result });
    }
  }
  equal(row.ownership, { mode: spec.path === "evaluator" ? "borrowed" : "owned", valid: true, probes }, `${id}: complete ownership probes`);
  const objects = new Map(row.fixture.objects.map((object) => [object.key, object])), memory = new Map(), pendingSets = new Map();
  const clock = Date.UTC(2026, 11, 4) + spec.permutation;
  const entryFor = (key) => {
    const object = objects.get(key); assert.ok(object, `${id}: unknown key ${key}`);
    return { key, etag: object.etag, value: object.value, cachedAt: clock, checkedAt: clock, immutable: !key.endsWith("/HEAD.json") };
  };
  const readKeys = spec.path === "evaluator" ? [] : row.fixture.objects.filter((object) => !spec.path.endsWith("covered") || object.key.endsWith("/HEAD.json") || object.key.includes("/indexes/")).map((object) => object.key);
  const retained = spec.path === "evaluator" ? [] : row.fixture.objects.map((object) => ({ key: object.key, entry: readKeys.includes(object.key) ? entryFor(object.key) : null }));
  equal(row.retained, retained, `${id}: cached pages and metadata unchanged`);
  const labels = new Map(operators.map((operator, index) => [operator, { query: queries[index], result: expected[index].result, error: null }]));
  labels.set("budget", { query: { ...queries[0], maxScanDocuments: 1 }, result: null, error: { name: "Error", message: budgetMessage(spec) } });
  for (const probe of probes) labels.set(`ownership:${probe.operator}:${probe.index}`, { query: queries[operators.indexOf(probe.operator)], result: probe.requery, error: null });
  const started = new Set(), finished = new Set(), allowedValues = new Set();
  const allow = (value) => {
    allowedValues.add(text(value));
    if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) { allowedValues.add(text(key)); allow(item); }
    }
  };
  allow(row.fixture); allow(expected);
  for (const key of readKeys) allow(entryFor(key));
  for (const outcome of expected) allow(outcome.result.documents);
  let currentPhase = 0;
  const knownOps = new Set(["query-start", "query-result", "query-error", "memory-get", "memory-set", "memory-set-done", "memory-delete", "memory-clear", "cache-get", "cache-result", "cache-set", "cache-set-done", "cache-destroy", "cache-destroy-done", "reader-get", "reader-found"]);
  for (const [sequence, event] of row.events.entries()) {
    assert.equal(event.sequence, sequence); assert.ok(knownOps.has(event.op), `${id}: unexpected operation ${event.op}`);
    const nextPhase = phases.indexOf(event.phase); assert.ok(nextPhase >= currentPhase); currentPhase = nextPhase;
    const key = event.key;
    if (event.op === "query-start") { assert.ok(labels.has(event.label)); assert.ok(!started.has(event.label)); started.add(event.label); equal(event.query, labels.get(event.label).query); }
    else if (event.op === "query-result" || event.op === "query-error") {
      assert.ok(started.has(event.label) && !finished.has(event.label)); finished.add(event.label);
      const wanted = labels.get(event.label);
      if (event.op === "query-result") { assert.equal(wanted.error, null); equal(event.result, wanted.result); }
      else equal(event.error, wanted.error);
    } else if (event.op === "reader-get") {
      assert.ok(readKeys.includes(key)); assert.equal(event.ifNoneMatch, null);
    } else if (event.op === "reader-found") {
      const object = objects.get(key); assert.ok(object);
      equal({ status: event.status, key, etag: event.etag, value: event.value, bytes: event.bytes }, { status: "found", key, etag: object.etag, value: object.value, bytes: object.bytes });
    } else if (event.op === "memory-set") { equal(event.entry, entryFor(event.entry.key)); pendingSets.set(event.entry.key, event.entry); }
    else if (event.op === "memory-set-done") { assert.ok(pendingSets.has(key)); memory.set(key, pendingSets.get(key)); pendingSets.delete(key); }
    else if (event.op === "memory-delete") memory.delete(key);
    else if (event.op === "memory-clear") memory.clear();
    else if (event.op === "memory-get") equal(event.entry, memory.get(key) ?? null, `${id}: memory ledger state`);
    else if (event.op === "cache-set") equal(event.entry, entryFor(event.entry.key));
    else if (event.op === "cache-result") { assert.ok(objects.has(key)); assert.ok(event.entry === null || text(event.entry) === text(entryFor(key))); }
  }
  assert.equal(memory.size, 0); assert.equal(pendingSets.size, 0);
  equal([...started].sort(), [...labels.keys()].sort()); equal([...finished].sort(), [...labels.keys()].sort());
  const requests = row.events.filter((event) => event.op === "reader-get").map((event) => event.key);
  equal([...requests].sort(), [...readKeys].sort(), `${id}: cold read set, no covering document reads`);
  assert.equal(row.events.filter((event) => event.op === "reader-found").length, requests.length);
  equal(row.events.filter((event) => event.op === "cache-set").map((event) => event.entry.key).sort(), [...readKeys].sort());
  const exerciseEvents = row.events.filter((event) => event.phase === "exercise"), residents = readKeys.map(entryFor);
  if (spec.path === "evaluator") assert.equal(row.metrics, null);
  else equal(row.metrics, {
    remoteReads: readKeys.length, remoteBytes: residents.reduce((sum, entry) => sum + objects.get(entry.key).bytes, 0),
    bundleReads: 0, bundleBytes: 0, bundleFallbacks: 0, notModified: 0, missing: 0, offlineFallbacks: 0,
    cache: {
      policy: "content", memoryHits: exerciseEvents.filter((event) => event.op === "cache-result" && event.entry !== null).length,
      indexedDbHits: 0, misses: exerciseEvents.filter((event) => event.op === "cache-result" && event.entry === null).length,
      writes: readKeys.length, memoryEntries: readKeys.length,
      memoryBytes: residents.reduce((sum, entry) => sum + bytes(entry.value) + entry.key.length + entry.etag.length + 48, 0),
      evictions: 0, persistentErrors: 0, persistentAvailable: false,
      persistentEvictions: 0, persistentQuotaRetries: 0, persistentQuotaRecoveries: 0, persistentSkippedWrites: 0,
    },
  }, `${id}: complete public-client metrics`);
  for (const clone of row.clones) {
    assert.ok(phases.includes(clone.phase)); assert.equal(clone.error, undefined);
    equal(clone.input, clone.output); assert.equal(clone.input.type, "json");
    assert.equal(clone.bytes, bytes(clone.input.value));
    assert.ok(allowedValues.has(text(clone.input.value)), `${id}: unexpected clone payload`);
  }
  const collator = new Intl.Collator(row.locale);
  for (const [sequence, computation] of row.computations.entries()) {
    assert.equal(computation.sequence, sequence); assert.ok(phases.includes(computation.phase));
    assert.ok(computation.query === null || labels.has(computation.query));
    if (computation.kind === "stringify") {
      assert.equal(computation.arguments, 1); assert.equal(computation.input.type, "json");
      assert.equal(computation.output, JSON.stringify(computation.input.value));
      assert.equal(computation.bytes, Buffer.byteLength(computation.output));
      assert.ok(allowedValues.has(text(computation.input.value)), `${id}: unexpected stringify payload`);
    } else {
      assert.equal(computation.kind, "localeCompare"); assert.equal(computation.locales, null); assert.equal(computation.options, null);
      const comparison = collator.compare(computation.left, computation.right);
      assert.equal(computation.sign, comparison === 0 ? 0 : comparison < 0 ? -1 : 1);
      assert.equal(computation.bytes, Buffer.byteLength(computation.left) + Buffer.byteLength(computation.right));
    }
  }
  if (defect(spec)) {
    const keys = spec.profile === "latin-collision" ? ["\u00e9", "e\u0301"] : ["\u00c5", "\u212b", "A\u030a"];
    assert.ok(keys.every((key) => collator.compare(key, keys[0]) === 0));
  }
  equal(row.work, { all: counts(row), ...Object.fromEntries(phases.map((phase) => [phase, counts(row, phase)])) }, `${id}: every phase counter`);
  if (spec.path === "evaluator") {
    assert.equal(row.work.all.readerGets, 0); assert.equal(row.work.all.clones, 0);
    if (arm === "candidate") assert.equal(row.work.exercise.stringifyCalls, 0);
    else if (spec.profile !== "strict-scalar") assert.ok(row.work.exercise.stringifyCalls > 0);
  }
  return true;
}

async function buildApi(commit) {
  const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild"), loaded = new Map();
  const built = await esbuild.build({
    absWorkingDir: root, stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p22-public-entry.ts", loader: "ts" },
    bundle: true, platform: "browser", format: "esm", target: "es2022", write: false,
    plugins: [{ name: "independent-exact-git-api", setup(build) {
      build.onLoad({ filter: /\.ts$/ }, ({ path: filename }) => {
        const relative = path.relative(root, filename).replaceAll("\\", "/"); assert.ok(relative.startsWith("src/"));
        const contents = normal(git("show", `${commit}:${relative}`)); loaded.set(relative, sha(contents));
        return { contents, loader: "ts" };
      });
    } }],
  });
  const code = built.outputFiles[0].text;
  return { api: await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`),
    executable: { sha256: sha(code), code, loaded: [...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })) } };
}
const correctQueries = (row) => row.outcomes.filter((outcome, index) => text(outcome) === text(expectedOutcomes(row.spec, "candidate")[index])).length;
function summaryFor(rows) {
  return profiles.map((profile) => ({ profile, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const selected = rows.filter((row) => row.arm === arm && row.spec.profile === profile);
    const sum = (selected, phase) => Object.fromEntries(metricKeys.map((key) => [key, selected.reduce((sum, row) => sum + row.work[phase][key], 0)]));
    return [arm, { trials: selected.length, correctQueries: selected.reduce((sum, row) => sum + correctQueries(row), 0),
      all: sum(selected, "all"), phases: Object.fromEntries(phases.map((phase) => [phase, sum(selected, phase)])),
      evaluatorExercise: sum(selected.filter((row) => row.spec.path === "evaluator"), "exercise") }];
  })) }));
}
function semantic(row) {
  return {
    id: row.id, spec: row.spec, fixture: Object.fromEntries(["documents", "operand", "collection", "layout", "covered", "definition", "queries"].map((key) => [key, row.fixture[key]])),
    outcomes: row.outcomes, budget: row.budget, ownership: row.ownership, metrics: row.metrics, inputsUnchanged: row.inputsUnchanged, fatal: row.fatal, cleanup: row.cleanup,
  };
}
async function main() {
  const [filename, nativeFilename] = process.argv.slice(2); assert.ok(filename, "Provide scored JSON and optional original native JSON");
  const body = await readFile(filename), raw = JSON.parse(body);
  const protocolBody = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
  assert.equal(raw.complete, true); assert.equal(raw.fatal, null); assert.equal(raw.baseline, protocol.baseline);
  assert.equal(raw.protocolSha256, sha(protocolBody)); assert.equal(raw.rows.length, 120); assert.ok(Object.values(raw.gates).every(Boolean));
  for (const input of raw.source) {
    assert.equal(sha(normal(git("show", `${raw.sourceCommit}:${input.path}`))), input.sha256);
    assert.equal(sha(normal(await readFile(path.join(root, ...input.path.split("/"))))), input.sha256);
  }
  assert.deepEqual(normal(git("diff", "--name-only", raw.baseline, raw.sourceCommit, "--", "src")).trim().split("\n"), ["src/query.ts"]);
  const outsideEquality = (body) => body.slice(0, body.indexOf("function equalJson(")) + body.slice(body.indexOf("\nfunction orderDocuments(", body.indexOf("function equalJson(")));
  assert.equal(outsideEquality(normal(git("show", `${raw.baseline}:src/query.ts`))), outsideEquality(normal(git("show", `${raw.sourceCommit}:src/query.ts`))));
  const pairs = [];
  for (const spec of specifications()) {
    const pair = {};
    for (const arm of ["baseline", "candidate"]) {
      const rows = raw.rows.filter((row) => row.arm === arm && row.id === caseId(spec)); assert.equal(rows.length, 1);
      verifyObservation(rows[0], arm); pair[arm] = rows[0];
    }
    equal(pair.baseline.fixture, pair.candidate.fixture, `${caseId(spec)}: complete fixture bytes, keys and metadata`);
    const io = !defect(spec), complete = spec.profile === "strict-scalar";
    if (io) equal(normalised(pair.baseline, "io"), normalised(pair.candidate, "io"), `${caseId(spec)}: semantic/I-O/copy control`);
    if (complete) equal(normalised(pair.baseline), normalised(pair.candidate), `${caseId(spec)}: complete-work control`);
    pairs.push({ id: caseId(spec), ioControl: io, completeControl: complete, fixtureBytesEqual: true, ioControlEqual: io ? true : null, completeControlEqual: complete ? true : null });
  }
  equal(raw.pairs, pairs); assert.equal(pairs.filter((pair) => pair.ioControl).length, 40); assert.equal(pairs.filter((pair) => pair.completeControl).length, 10);
  const fixture = await import("./fixtures.ts");
  for (const arm of ["baseline", "candidate"]) {
    const built = await buildApi(arm === "baseline" ? raw.baseline : raw.sourceCommit);
    equal(built.executable, raw.executables[arm]); assert.equal(built.executable.loaded.length, 19);
    for (const row of raw.rows.filter((row) => row.arm === arm)) {
      const replay = await fixture.runCase(built.api, row.spec); verifyObservation(replay, arm);
      equal(normalised(replay), normalised(row), `Complete replay: ${arm}/${row.id}`);
    }
  }
  const summary = summaryFor(raw.rows); equal(raw.summary, summary);
  const header = ["arm", "profile", "path", "permutation", "correctQueries", ...["exercise", "all"].flatMap((phase) => metricKeys.map((key) => `${phase}.${key}`)),
    ...phases.flatMap((phase) => ["clones", "cloneBytes", "stringifyCalls", "stringifyBytes", "localeCalls", "events"].map((key) => `${phase}.${key}`))];
  const csv = [header, ...raw.rows.map((row) => [row.arm, row.spec.profile, row.spec.path, row.spec.permutation, correctQueries(row),
    ...["exercise", "all"].flatMap((phase) => metricKeys.map((key) => row.work[phase][key])),
    ...phases.flatMap((phase) => ["clones", "cloneBytes", "stringifyCalls", "stringifyBytes", "localeCalls", "events"].map((key) => row.work[phase][key]))])].map((row) => row.join(",")).join("\n") + "\n";
  const csvEntry = raw.derivatives.find((entry) => entry.path.endsWith(".csv")); assert.ok(csvEntry);
  assert.equal((await readFile(path.join(path.dirname(filename), csvEntry.path))).toString(), csv);
  for (const [metric, suffix] of [["correctQueries", "-correct-queries.svg"], ["stringifyCalls", "-evaluator-stringify.svg"]]) {
    const entry = raw.derivatives.find((entry) => entry.path.endsWith(suffix)); assert.ok(entry);
    const svg = (await readFile(path.join(path.dirname(filename), entry.path))).toString();
    const bars = [...svg.matchAll(/<rect data-profile="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="300" y="(\d+)" width="([\d.]+)" height="10" fill="([^"]+)"\/>/g)];
    assert.equal(bars.length, 12);
    const countFor = (item, arm) => metric === "correctQueries" ? item[arm].correctQueries : item[arm].evaluatorExercise.stringifyCalls;
    const maximum = Math.max(1, ...summary.flatMap((item) => ["baseline", "candidate"].map((arm) => countFor(item, arm))));
    for (const [index, item] of summary.entries()) for (const [n, arm] of ["baseline", "candidate"].entries()) {
      const count = countFor(item, arm);
      equal(bars[index * 2 + n].slice(1), [item.profile, arm, String(count), String(80 + index * 50 + n * 13), (count / maximum * 500).toFixed(2), n ? "#24834b" : "#4267a4"]);
    }
  }
  for (const entry of raw.derivatives) assert.equal(sha(await readFile(path.join(path.dirname(filename), entry.path))), entry.sha256);
  if (nativeFilename) {
    const nativeBody = await readFile(nativeFilename), native = JSON.parse(nativeBody), observations = [], attachments = [];
    assert.ok(nativeBody.length <= protocol.limits.maximumNativeBytes); assert.equal(native.stats.expected, 90);
    assert.equal(native.stats.unexpected, 0); assert.equal(native.stats.flaky, 0); assert.equal(native.stats.skipped, 0);
    function walk(suites) {
      for (const suite of suites) {
        for (const spec of suite.specs ?? []) for (const test of spec.tests) {
          assert.equal(test.results.length, 1);
          for (const result of test.results) {
            assert.equal(result.status, "passed"); assert.equal(result.retry, 0);
            for (const attachment of result.attachments.filter((entry) => entry.name.startsWith("structural-equality-"))) {
              assert.ok(attachment.body); const bytes = Buffer.from(attachment.body, "base64"), entry = JSON.parse(bytes);
              assert.equal(entry.sourceCommit, entry.arm === "baseline" ? raw.baseline : raw.sourceCommit);
              assert.equal(entry.executableSha256, raw.executables[entry.arm].sha256); assert.equal(entry.requestedLocale, "en-US");
              assert.equal(entry.observation.id, spec.title); verifyObservation(entry.observation, entry.arm);
              const node = raw.rows.find((row) => row.id === entry.observation.id && row.arm === entry.arm); assert.ok(node);
              equal(semantic(entry.observation), semantic(node), `${test.projectName}/${spec.title}: logical/state correspondence`);
              observations.push({ engine: test.projectName, ...entry });
              attachments.push({ engine: test.projectName, case: spec.title, arm: entry.arm, bytes: bytes.length, sha256: sha(bytes) });
            }
          }
        }
        walk(suite.suites ?? []);
      }
    }
    walk(native.suites); assert.equal(observations.length, 180);
    const nativeSummary = [];
    for (const engine of ["chromium", "firefox", "webkit"]) {
      const selected = observations.filter((item) => item.engine === engine), versions = new Set(selected.map((item) => item.browserVersion)), locales = new Set(selected.map((item) => item.observation.locale));
      assert.equal(versions.size, 1); assert.equal(locales.size, 1);
      for (const spec of specifications().filter((spec) => spec.permutation === 0)) {
        const pair = {};
        for (const arm of ["baseline", "candidate"]) {
          const found = selected.filter((item) => item.arm === arm && item.observation.id === caseId(spec)); assert.equal(found.length, 1); pair[arm] = found[0].observation;
        }
        equal(pair.baseline.fixture, pair.candidate.fixture);
        if (!defect(spec)) equal(normalised(pair.baseline, "io"), normalised(pair.candidate, "io"), `${engine}: semantic/I-O/copy control`);
        if (spec.profile === "strict-scalar") equal(normalised(pair.baseline), normalised(pair.candidate), `${engine}: complete-work control`);
      }
      nativeSummary.push({ engine, version: [...versions][0], locale: [...locales][0], pairs: 30,
        arms: Object.fromEntries(["baseline", "candidate"].map((arm) => {
          const rows = selected.filter((item) => item.arm === arm).map((item) => item.observation);
          return [arm, { correctQueries: rows.reduce((sum, row) => sum + correctQueries(row), 0), primaryQueries: rows.length * 4,
            all: Object.fromEntries(metricKeys.map((key) => [key, rows.reduce((sum, row) => sum + row.work.all[key], 0)])) }];
        })) });
    }
    console.log(JSON.stringify({ nativeVerified: true, tests: 90, observations: 180, ioControls: 60, completeControls: 15, nativeSha256: sha(nativeBody), nativeSummary, nativeAttachments: attachments }));
  }
  console.log(JSON.stringify({ verified: true, rows: 120, completeReplays: 120, ioControls: 40, completeControls: 10, frozenInputs: raw.source.length,
    originalRawSha256: sha(body), clones: raw.rows.reduce((sum, row) => sum + row.clones.length, 0), computations: raw.rows.reduce((sum, row) => sum + row.computations.length, 0) }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
