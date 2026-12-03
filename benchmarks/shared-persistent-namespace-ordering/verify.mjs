import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const sha = value => createHash("sha256").update(value).digest("hex");
const normal = value => value.toString().replace(/\r\n/g, "\n");
assert.ok(process.argv[2], "Provide the raw capture filename");
const input = path.resolve(process.argv[2]), stem = input.slice(0, -5);
assert.equal(path.dirname(input), path.join(here, "results"));
assert.equal(path.extname(input), ".json");
const capture = JSON.parse(await readFile(input, "utf8"));
for (const commit of [capture.sourceCommit, capture.baseline]) assert.match(commit, /^[a-f0-9]{40}$/);
const protocolText = normal(git("show", `${capture.sourceCommit}:benchmarks/shared-persistent-namespace-ordering/protocol.json`));
const protocol = JSON.parse(protocolText);
assert.equal(capture.protocolSha256, sha(protocolText));
assert.equal(capture.baseline, protocol.baseline);
assert.equal(capture.baselineCacheSha256, sha(normal(git("show", `${capture.baseline}:src/browser/cache.ts`))));
assert.equal(new Set(capture.source.map(item => item.path)).size, capture.source.length);
for (const item of capture.source) {
  assert.match(item.path, /^[A-Za-z0-9_./-]+$/); assert.ok(!item.path.includes(".."));
  assert.equal(sha(normal(git("show", `${capture.sourceCommit}:${item.path}`))), item.sha256, item.path);
}
assert.deepEqual(normal(git("diff", "--name-only", capture.baseline, capture.sourceCommit, "--", "src")).trim().split("\n"), ["src/browser/cache.ts"]);
const ordered = values => [...values].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const clone = value => structuredClone(value);
const owner = "p16", foreign = "p16:other", clock = 1_700_000_000_000;
const scoped = (namespace, key) => `${namespace.length}:${namespace}:${key}`;
const registry = namespace => scoped(namespace, "__thimbledb_cache_keys__");
const keysOf = entry => new Set(Array.isArray(entry?.value) && entry.value.every(key => typeof key === "string") ? entry.value : []);
const marker = (namespace, keys) => ({
  key: registry(namespace), etag: "", value: [...keys].sort(), cachedAt: clock, checkedAt: clock, immutable: false,
});
const entry = (shape, version, key) => ({
  key, etag: shape === "head" ? `version-${version}` : "immutable-content",
  value: shape === "head" ? { revision: version, rootHash: `root-${version}` } : { kind: "branch", children: { a: "immutable-child" } },
  cachedAt: version * 100, checkedAt: version * 100, immutable: shape === "branch",
});
const snapshot = store => ordered(store.values());
const makeStore = values => new Map(clone(values).map(value => [value.key, value]));
function recipe(row) {
  const suffix = row.shape === "head" ? "HEAD.json" : "branch.json";
  const key = `item-0/${suffix}`, keep = `kept/${suffix}`, held = `held/${suffix}`, failure = `failure/${suffix}`;
  const other = index => `item-${index}/${suffix}`, actions = [];
  const add = (kind, actor, logicalKey = key, fail, namespace = owner) => {
    const id = actions.length;
    actions.push({ id, actor, namespace, kind, ...(fail ? { fail } : {}),
      ...(kind === "set" || kind === "delete" ? { key: logicalKey } : {}),
      ...(kind === "set" ? { entry: entry(row.shape, id + 1, logicalKey) } : {}) });
  };
  switch (row.scenario) {
    case "concurrent-distinct-sets": case "split-delegate-control":
      for (let actor = 0; actor < row.callers; actor++) add("set", actor, other(actor)); break;
    case "concurrent-distinct-deletes":
      for (let actor = 0; actor < row.callers; actor++) add("delete", actor, other(actor)); break;
    case "late-set-delete": add("set", 0); add("delete", 1); break;
    case "late-delete-set": add("delete", 0); add("set", 1); break;
    case "late-set-clear": case "late-set-destroy": add("set", 0); add(row.scenario.endsWith("clear") ? "clear" : "destroy", 1); break;
    case "late-clear-set": case "late-destroy-set": add(row.scenario.startsWith("late-clear") ? "clear" : "destroy", 0); add("set", 1); break;
    case "cross-wrapper-barrier-chain": add("set", 0); add("clear", 1); add("set", 2 % row.callers); add("destroy", 3 % row.callers); add("set", 0); break;
    case "independent-key-progress": case "foreign-namespace-progress":
      add("set", 0);
      for (let actor = 1; actor < row.callers; actor++) add("set", actor, other(actor), undefined, row.scenario.startsWith("foreign") ? foreign : owner);
      break;
    case "sequential-reuse": add("set", 0); add("set", 1); add("delete", 0); add("clear", 1); add("destroy", 0); add("set", 1, other(1)); break;
    case "registry-failure": case "payload-failure": add("set", 0, key, row.scenario.startsWith("registry") ? "registry" : "payload"); add("set", 1, other(1)); break;
    case "cleanup-failure": add("destroy", 0, key, "cleanup"); add("set", 1, held); break;
    default: assert.fail(`Unknown recipe ${row.scenario}`);
  }
  const initial = new Map(), seed = (namespace, values) => {
    for (const value of values) initial.set(scoped(namespace, value.key), { ...value, key: scoped(namespace, value.key) });
    initial.set(registry(namespace), marker(namespace, new Set(values.map(value => value.key))));
  };
  const own = [entry(row.shape, 90, keep)];
  if (row.scenario === "concurrent-distinct-deletes") for (let actor = 0; actor < row.callers; actor++) own.push(entry(row.shape, 0, other(actor)));
  if (["late-delete-set", "late-clear-set", "late-destroy-set"].includes(row.scenario)) own.push(entry(row.shape, 0, key));
  if (row.scenario === "cleanup-failure") own.push(entry(row.shape, 0, failure), entry(row.shape, 0, held));
  seed(owner, own); seed(foreign, [entry(row.shape, 99, key)]);
  initial.set("unrelated/raw-object", entry(row.shape, 777, "unrelated/raw-object"));
  return { actions, initial, key, keep, held, failure, other };
}
function stats(row, phase) {
  const events = row.events.filter(event => phase === undefined || event.phase === phase);
  const starts = events.filter(event => event.event === "start");
  const count = (kind, isRegistry) => starts.filter(event => event.kind === kind &&
    event.key.endsWith(":__thimbledb_cache_keys__") === isRegistry).length;
  return {
    registryReads: count("get", true), payloadReads: count("get", false),
    registryWrites: count("set", true), payloadWrites: count("set", false),
    registryDeletes: count("delete", true), payloadDeletes: count("delete", false),
    failures: events.filter(event => event.event === "failure").length,
    commits: events.filter(event => event.event === "commit").length, total: starts.length,
  };
}
let replayedPrimitives = 0, replayedReads = 0, replayedCommits = 0, replayedFailures = 0;
const key = row => `${row.scenario}/${row.policy}/${row.shape}/${row.callers}/${row.replicate}`;
for (const row of capture.rows) {
  const label = `${row.arm}/${key(row)}`, plan = recipe(row);
  assert.deepEqual(row.options, {}, label);
  assert.equal(row.effectivePolicy, row.policy, label);
  assert.deepEqual(row.initial, snapshot(plan.initial), label);
  assert.deepEqual(row.actions.map(({ admitted, settled, outcome, originalReason, ...action }) => action), plan.actions, label);
  assert.ok(row.actions.every(action => action.admitted && action.settled), label);
  const store = makeStore(row.initial), primitives = new Map(), admitted = new Set(), settled = new Set();
  let atQuiescence = false, gates = 0, releases = 0, checkpoint = -1, sampleIndex = 0, previous;
  const inspectSample = (sample, event, outstanding) => {
    assert.equal(sample.phase, event.phase, label); assert.equal(sample.event, event.event, label);
    assert.equal(sample.outstanding, outstanding, label);
    for (const field of ["namespaces", "keys", "barriers", "active", "outstanding"]) assert.ok(Number.isInteger(sample[field]) && sample[field] >= 0, label);
    assert.ok(sample.active <= outstanding && sample.keys + sample.barriers <= sample.active && sample.namespaces <= sample.active, label);
    if (outstanding === 0) assert.equal(sample.active + sample.keys + sample.barriers + sample.namespaces, 0, label);
  };
  for (const [index, event] of row.events.entries()) {
    if (previous?.phase === "purge" && event.phase !== "purge") inspectSample(row.coordinator[sampleIndex++], previous, 0);
    if (event.event === "admit") { assert.ok(!admitted.has(event.action), label); admitted.add(event.action); }
    if (event.event === "settle") { assert.ok(admitted.has(event.action) && !settled.has(event.action), label); settled.add(event.action); }
    inspectSample(row.coordinator[sampleIndex++], event, admitted.size - settled.size + Number(event.phase === "purge"));
    if (event.event === "start") {
      assert.equal(event.id, primitives.size, label); assert.ok(["get", "set", "delete"].includes(event.kind), label);
      if (event.kind === "set") assert.equal(event.entry.key, event.key, label);
      primitives.set(event.id, { ...event, read: false, committed: false, failed: false, finished: false });
    } else if (["read", "commit", "failure", "finish", "gate", "released"].includes(event.event)) {
      const primitive = primitives.get(event.id);
      assert.ok(primitive && !primitive.finished && primitive.phase === event.phase, label);
      if (event.event === "read") {
        assert.equal(primitive.kind, "get", label); assert.equal(primitive.read, false, label);
        assert.deepEqual(event.entry, store.get(primitive.key) ?? null, label); primitive.read = true; replayedReads++;
      }
      if (event.event === "commit") {
        assert.ok(primitive.kind !== "get" && !primitive.committed && !primitive.failed, label);
        if (primitive.kind === "set") store.set(primitive.key, clone(primitive.entry)); else store.delete(primitive.key);
        primitive.committed = true; replayedCommits++;
      }
      if (event.event === "failure") {
        assert.ok(!primitive.committed && !primitive.failed, label);
        assert.equal(event.error, `Injected ${row.scenario} failure`, label);
        primitive.failed = true; replayedFailures++;
      }
      if (event.event === "finish") {
        assert.ok(primitive.kind === "get" ? primitive.read : primitive.committed !== primitive.failed, label); primitive.finished = true;
      }
      if (event.event === "gate") { assert.equal(gates++, 0, label); primitive.gated = true; }
      if (event.event === "released") { assert.ok(primitive.gated && checkpoint >= 0, label); assert.equal(releases++, 0, label); }
    } else if (event.event === "checkpoint") {
      assert.equal(event.kind, "before-release", label); assert.equal(checkpoint, -1, label); checkpoint = index;
    } else if (event.event === "quiescent") {
      assert.equal(event.phase, "work", label); assert.equal(atQuiescence, false, label); atQuiescence = true;
      assert.ok([...primitives.values()].every(value => value.finished), label); assert.equal(settled.size, plan.actions.length, label);
      assert.deepEqual(snapshot(store), row.actual, label);
    } else assert.ok(["admit", "settle", "namespace-io"].includes(event.event), label);
    previous = event;
  }
  assert.equal(sampleIndex, row.coordinator.length, label);
  assert.ok(atQuiescence && [...primitives.values()].every(value => value.finished), label);
  assert.equal(row.totalPrimitives, primitives.size, label); replayedPrimitives += primitives.size;
  assert.deepEqual(row.work, stats(row, "work"), label);
  assert.deepEqual(snapshot(store), row.purge?.actual ?? row.actual, label);
  const logical = makeStore(row.initial), memories = Array.from({ length: row.callers }, () => new Map());
  const operations = Array.from({ length: row.callers }, () => []), errors = Array(row.callers).fill(0), writes = Array(row.callers).fill(0);
  let clones = 0, cloneBytes = 0;
  for (const action of plan.actions) {
    const keys = keysOf(logical.get(registry(action.namespace))), memory = memories[action.actor], tape = operations[action.actor];
    if (action.kind === "set") {
      memory.set(action.key, clone(action.entry)); tape.push({ kind: "set", key: action.key }, { kind: "delete", key: action.key });
      clones++; cloneBytes += Buffer.byteLength(JSON.stringify(action.entry)); writes[action.actor]++;
      if (action.fail !== "registry") {
        keys.add(action.key); logical.set(registry(action.namespace), marker(action.namespace, keys));
        if (action.fail !== "payload") logical.set(scoped(action.namespace, action.key), { ...clone(action.entry), key: scoped(action.namespace, action.key) });
      }
    } else if (action.kind === "delete") {
      memory.delete(action.key); tape.push({ kind: "delete", key: action.key });
      logical.delete(scoped(action.namespace, action.key)); keys.delete(action.key); logical.set(registry(action.namespace), marker(action.namespace, keys));
    } else {
      memory.clear(); tape.push({ kind: "clear" });
      for (const item of keys) if (action.fail !== "cleanup" || item !== plan.failure) logical.delete(scoped(action.namespace, item));
      if (!action.fail) logical.delete(registry(action.namespace));
    }
    if (action.fail) errors[action.actor]++;
  }
  if (row.scenario === "split-delegate-control") logical.set(registry(owner), marker(owner, new Set([plan.keep, plan.other(row.callers - 1)])));
  assert.deepEqual(row.expected, snapshot(logical), label);
  const memoryCorrect = row.memory.every((memory, actor) => equal(memory.values, snapshot(memories[actor])) && equal(memory.operations, operations[actor]));
  const expectedMetrics = memories.map((memory, actor) => ({
    policy: row.policy, memoryHits: 0, indexedDbHits: 0, misses: 0, writes: writes[actor],
    memoryEntries: memory.size,
    memoryBytes: [...memory.values()].reduce((sum, value) => sum + Buffer.byteLength(JSON.stringify(value.value)) + value.key.length + value.etag.length + 48, 0),
    evictions: 0, persistentErrors: errors[actor], persistentAvailable: errors[actor] === 0,
    persistentEvictions: 0, persistentQuotaRetries: 0, persistentQuotaRecoveries: 0, persistentSkippedWrites: 0,
  }));
  const metricsCorrect = equal(row.metrics, expectedMetrics);
  assert.deepEqual(row.workClones, { calls: clones, inputBytes: cloneBytes }, label);
  const outcomesCorrect = row.actions.every(action => action.outcome === (action.fail && action.kind === "destroy" ? `Injected ${row.scenario} failure` : "fulfilled") &&
    (!(action.fail && action.kind === "destroy") || action.originalReason === true));
  const coldKeys = [...new Set([plan.keep, plan.key, ...plan.actions.flatMap(action => action.key === undefined ? [] : [action.key])])].sort();
  const cold = (recorded, expectedStore, actualStore) => {
    assert.deepEqual(recorded.keys, coldKeys, label);
    const returns = selected => coldKeys.map(item => selected.has(scoped(owner, item)) ? { ...clone(selected.get(scoped(owner, item))), key: item } : null);
    assert.deepEqual(recorded.expected, returns(expectedStore), label); assert.deepEqual(recorded.returned, returns(actualStore), label);
    assert.equal(recorded.correct, equal(recorded.expected, recorded.returned), label); return recorded.correct;
  };
  const beforeCold = cold(row.beforePurge, logical, makeStore(row.actual));
  let stateCorrect = equal(row.actual, row.expected), coldCorrect = beforeCold;
  if (["concurrent-distinct-sets", "split-delegate-control"].includes(row.scenario)) {
    assert.ok(row.purge, label);
    for (const item of keysOf(logical.get(registry(owner)))) logical.delete(scoped(owner, item));
    logical.delete(registry(owner));
    assert.deepEqual(row.purge.expected, snapshot(logical), label);
    const afterCold = cold(row.purge.cold, logical, makeStore(row.purge.actual));
    coldCorrect = coldCorrect && afterCold;
    stateCorrect &&= equal(row.purge.actual, row.purge.expected);
  } else assert.equal(row.purge, null, label);
  const independent = ["independent-key-progress", "foreign-namespace-progress"].includes(row.scenario);
  const hasGate = row.scenario.startsWith("late-") || ["cross-wrapper-barrier-chain", "cleanup-failure"].includes(row.scenario) || independent;
  assert.equal(gates, Number(hasGate), label); assert.equal(releases, Number(hasGate), label); assert.equal(row.gateUsed, hasGate, label);
  const early = checkpoint < 0 ? [] : row.events.slice(0, checkpoint);
  const progress = !independent || plan.actions.slice(1).every(action => early.some(event => event.event === "settle" && event.action === action.id));
  const conflictingBlocked = !hasGate || independent || !early.some(event => event.event === "namespace-io" && (event.action ?? 0) > 0) &&
    !(row.scenario === "late-set-delete" && early.some(event => event.event === "start" && event.kind === "delete" && event.key === scoped(owner, plan.key)));
  assert.equal(row.scopedProtection, row.scenario !== "split-delegate-control", label);
  assert.equal(row.failureUsed, plan.actions.some(action => action.fail), label);
  const derived = { stateCorrect, coldCorrect, memoryCorrect, metricsCorrect, outcomesCorrect, progress, conflictingBlocked, resourcesClean: true, resourcesBound: true };
  for (const [field, value] of Object.entries(derived)) assert.equal(row[field], value, `${label}/${field}`);
  assert.equal(row.correct, Object.values(derived).every(Boolean), label);
}
const expectedOrder = [];
for (const [s, scenario] of protocol.matrix.scenarios.entries()) for (const [p, policy] of protocol.matrix.policies.entries()) {
  for (const [h, shape] of protocol.matrix.shapes.entries()) for (const [c, callers] of protocol.matrix.callers.entries()) {
    for (let replicate = 0; replicate < protocol.matrix.replicates; replicate++) for (const arm of (s + p + h + c + replicate) % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
      expectedOrder.push(`${arm}/${scenario}/${policy}/${shape}/${callers}/${replicate}`);
    }
  }
}
assert.deepEqual(capture.rows.map(row => `${row.arm}/${key(row)}`), expectedOrder);
assert.equal(replayedPrimitives, capture.primitiveCalls); assert.ok(replayedPrimitives <= protocol.limits.maximumPrimitiveCalls);
const before = new Map(capture.rows.filter(row => row.arm === "baseline").map(row => [key(row), row]));
const after = new Map(capture.rows.filter(row => row.arm === "candidate").map(row => [key(row), row]));
const primitiveTape = row => row.events.filter(event => ["start", "read", "commit", "failure", "finish"].includes(event.event));
const pairs = [...before].map(([id, baseline]) => {
  const candidate = after.get(id);
  return {
    id, memoryAndCloneWorkEqual: equal(baseline.memory, candidate.memory) && equal(baseline.workClones, candidate.workClones),
    metricsAndOutcomesEqual: equal(baseline.metrics, candidate.metrics) && equal(baseline.actions, candidate.actions),
    sequentialPrimitiveTapeEqual: baseline.scenario === "sequential-reuse" ? equal(primitiveTape(baseline), primitiveTape(candidate)) : null,
    candidateContract: candidate.correct,
  };
});
assert.deepEqual(capture.pairs, pairs);
const summary = protocol.matrix.scenarios.map(scenario => {
  const summarize = arm => {
    const rows = capture.rows.filter(row => row.scenario === scenario && row.arm === arm);
    return {
      trials: rows.length, correct: rows.filter(row => row.correct).length,
      stateCorrect: rows.filter(row => row.stateCorrect).length, coldCorrect: rows.filter(row => row.coldCorrect).length,
      blockedCorrectly: rows.filter(row => row.conflictingBlocked).length,
      workPrimitiveCalls: rows.reduce((sum, row) => sum + row.work.total, 0),
      allPrimitiveCalls: rows.reduce((sum, row) => sum + row.totalPrimitives, 0),
      workClones: rows.reduce((sum, row) => sum + row.workClones.calls, 0),
      workCloneInputBytes: rows.reduce((sum, row) => sum + row.workClones.inputBytes, 0),
      peakActive: Math.max(0, ...rows.flatMap(row => row.coordinator.map(sample => sample.active))),
      peakKeys: Math.max(0, ...rows.flatMap(row => row.coordinator.map(sample => sample.keys))),
    };
  };
  return { scenario, baseline: summarize("baseline"), candidate: summarize("candidate") };
});
assert.deepEqual(capture.summary, summary);
const lost = row => row.actions.filter(action => action.kind === "set").some(action => !keysOf(row.actual.find(value => value.key === registry(owner))).has(action.key));
const primary = [...before.values()].filter(row => row.scenario === "concurrent-distinct-sets");
const scope = [...after.values()].filter(row => row.scenario === "split-delegate-control");
const gates = {
  sourceUnchanged: true, allCandidateContracts: [...after.values()].every(row => row.correct),
  baselinePrimaryReproduced: primary.length === 24 && primary.every(row => lost(row) && row.actions.every(action => action.outcome === "fulfilled") &&
    row.metrics.every(value => value.persistentErrors === 0) && row.purge.cold.returned.some(value => value !== null)),
  scopeBoundaryRetained: scope.length === 24 && scope.every(row => row.correct && !row.scopedProtection && lost(row) && row.purge.cold.returned.some(value => value !== null)),
  pairedMemoryAndOutcomes: pairs.every(pair => pair.memoryAndCloneWorkEqual && pair.metricsAndOutcomesEqual && pair.sequentialPrimitiveTapeEqual !== false && pair.candidateContract),
  withinLimits: replayedPrimitives <= protocol.limits.maximumPrimitiveCalls && Date.parse(capture.finishedAt) - Date.parse(capture.startedAt) < protocol.limits.maximumRunMinutes * 60_000,
};
assert.deepEqual(capture.gates, gates); assert.ok(Object.values(gates).every(Boolean));
assert.equal(capture.fatal, null); assert.equal(capture.complete, true);
const header = ["arm", "scenario", "policy", "shape", "callers", "replicate", "correct", "stateCorrect",
  "coldCorrect", "conflictingBlocked", "progress", "resourcesClean", "resourcesBound", "workPrimitives",
  "allPrimitives", "registryReads", "registryWrites", "payloadWrites", "payloadDeletes", "registryDeletes",
  "failures", "workClones", "workCloneInputBytes", "peakActive", "peakKeys"];
const csv = capture.rows.map(row => [
  row.arm, row.scenario, row.policy, row.shape, row.callers, row.replicate, row.correct, row.stateCorrect,
  row.coldCorrect, row.conflictingBlocked, row.progress, row.resourcesClean, row.resourcesBound, row.work.total,
  row.totalPrimitives, row.work.registryReads, row.work.registryWrites, row.work.payloadWrites, row.work.payloadDeletes,
  row.work.registryDeletes, row.work.failures, row.workClones.calls, row.workClones.inputBytes,
  Math.max(...row.coordinator.map(sample => sample.active)), Math.max(...row.coordinator.map(sample => sample.keys)),
]);
assert.equal(await readFile(`${stem}-trials.csv`, "utf8"), [header, ...csv].map(row => row.map(field => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\n") + "\n");
const bars = summary.map((row, index) => {
  const y = 84 + index * 36;
  return `<text x="16" y="${y + 13}">${row.scenario}</text>` +
    `<rect x="235" y="${y}" width="${row.baseline.correct * 15}" height="12" fill="#b34735"/><text x="${242 + row.baseline.correct * 15}" y="${y + 10}">${row.baseline.correct}/24</text>` +
    `<rect x="235" y="${y + 15}" width="${row.candidate.correct * 15}" height="12" fill="#287c67"/><text x="${242 + row.candidate.correct * 15}" y="${y + 25}">${row.candidate.correct}/24</text>`;
});
assert.equal(await readFile(`${stem}-contracts.svg`, "utf8"), [
  '<svg xmlns="http://www.w3.org/2000/svg" width="790" height="720" viewBox="0 0 790 720" role="img" aria-labelledby="title description">',
  '<title id="title">Shared persistent namespace contract outcomes</title>',
  '<desc id="description">Declared contract passes out of 24 trials per arm and recipe. Baseline is upper red; candidate is lower green. Split-delegate-control passes by retaining the explicitly uncoordinated orphan outcome.</desc>',
  '<rect width="790" height="720" fill="white"/><g font-family="sans-serif" font-size="12" fill="#18202a">',
  '<text x="16" y="27" font-size="18">Declared persistent, memory and ordering contracts</text>',
  '<text x="16" y="51">Baseline (upper, red); candidate (lower, green). Controlled schedules, no timing inference.</text>',
  ...bars, '<text x="16" y="683">Split-delegate-control intentionally retains lost membership and readable orphans.</text>',
  '<text x="16" y="703">Source: paired raw event/state rows. Same immediate delegate identity and loaded module only.</text>',
  '</g></svg>\n',
].join("\n"));
console.log(JSON.stringify({
  complete: true, sourceCommit: capture.sourceCommit, inputs: capture.source.length, rows: capture.rows.length,
  baselineCorrect: [...before.values()].filter(row => row.correct).length, candidateCorrect: [...after.values()].filter(row => row.correct).length,
  primitives: replayedPrimitives, reads: replayedReads, commits: replayedCommits, failures: replayedFailures, pairs: pairs.length,
}));
