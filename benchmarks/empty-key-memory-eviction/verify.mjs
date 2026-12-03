import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const directory = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(directory, "..", "..");
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const normal = value => value.toString().replace(/\r\n/g, "\n");
const sha = value => createHash("sha256").update(value).digest("hex");
const clone = value => JSON.parse(JSON.stringify(value));
const charge = item => Buffer.byteLength(JSON.stringify(item.value)) + item.key.length + item.etag.length + 48;
const cloneBytes = item => Buffer.byteLength(JSON.stringify(item));
const encoded = (target, key) => target === "root" ? key : `${target.length}:${target}:${key}`;
const names = [
  "empty-oldest-pressure", "empty-oldest-burst", "empty-becomes-oldest",
  "empty-hit-then-pressure", "empty-replacement-then-pressure",
  "shared-namespaces-pressure", "namespace-clear-reuse", "oversized-replacement",
  "ordinary-oldest-pressure", "empty-without-pressure", "delete-empty-before-pressure",
  "clear-reuse", "oversized-new", "exact-byte-fit", "same-key-replacement",
  "namespaced-empty-logical-key",
];
const controls = names.slice(7);
function entry(key, size, payload, serial) {
  const item = { key, etag: `v${serial}`, value: { kind: "branch", revision: serial, payload: "" },
    cachedAt: serial, checkedAt: serial, immutable: false };
  const room = size - charge(item);
  assert.ok(room >= 0);
  item.value.payload = payload === "ascii" ? "x".repeat(room)
    : String.fromCodePoint(0x1f4a1).repeat(Math.floor(room / 4)) + "x".repeat(room % 4);
  assert.equal(charge(item), size);
  return item;
}
function bounds(pressure, capacity) {
  return pressure === "entries" ? { maxEntries: capacity, maxBytes: 16384 }
    : { maxEntries: 128, maxBytes: capacity * 256 };
}
function commandsFor(name, pressure, payload, capacity) {
  const result = [], limit = bounds(pressure, capacity);
  let serial = 0;
  const put = (key, target = "root", size = 256) => {
    const item = entry(encoded(target, key), size, payload, serial++);
    result.push({ kind: "set", target, entry: { ...item, key } });
  };
  const read = key => result.push({ kind: "get", target: "root", key });
  const series = (length, label = "incoming", target = "root") => {
    for (let i = 0; i !== length; i++) put(`${label}-${i}/HEAD.json`, target);
  };
  const start = () => { put(""); series(capacity - 1, "seed"); };
  if (name === names[0]) { start(); put("incoming/HEAD.json"); }
  else if (name === names[1]) { put(""); series(capacity * 4, "burst"); }
  else if (name === names[2]) {
    series(capacity - 1, "seed"); put("");
    for (let i = 0; i < capacity - 1; i++) read(`seed-${i}/HEAD.json`);
    put("incoming/HEAD.json");
  } else if (name === names[3]) { start(); read(""); series(capacity); }
  else if (name === names[4]) { start(); put(""); series(capacity); }
  else if (name === names[5]) {
    put("");
    for (let i = 0; i < capacity + 2; i++) put(`shared-${i}/HEAD.json`, i % 2 === 0 ? "one" : "two");
  } else if (name === names[6]) {
    put(""); put("foreign/HEAD.json", "two"); series(capacity + 1, "clear", "one");
    result.push({ kind: "clear", target: "one" }); series(capacity + 1, "reuse", "two");
  } else if (name === names[7]) { start(); put("", "root", limit.maxBytes + 1); series(capacity + 1); }
  else if (name === names[8]) { put("0"); series(capacity + 1); }
  else if (name === names[9]) { start(); read(""); }
  else if (name === names[10]) { start(); result.push({ kind: "delete", target: "root", key: "" }); series(capacity + 1); }
  else if (name === names[11]) { start(); result.push({ kind: "clear", target: "root" }); series(capacity + 1); }
  else if (name === names[12]) { start(); put("oversized/HEAD.json", "root", limit.maxBytes + 1); }
  else if (name === names[13]) { put("", "root", limit.maxBytes); read(""); }
  else if (name === names[14]) { put(""); put(""); put(""); read(""); }
  else if (name === names[15]) { put("", "one"); put("", "two"); series(capacity + 1, "encoded", "one"); }
  else assert.fail(`Unknown recipe: ${name}`);
  return result;
}
class Reference {
  values = [];
  evictions = 0;
  constructor(limit) { this.limit = limit; }
  snapshot() {
    return { entries: clone(this.values), stats: { entries: this.values.length,
      bytes: this.values.reduce((sum, item) => sum + charge(item), 0), evictions: this.evictions } };
  }
  apply(command) {
    let returned = null;
    const clones = [];
    if (command.kind === "clear") {
      this.values = command.target === "root" ? [] : this.values.filter(item => !item.key.startsWith(encoded(command.target, "")));
    } else {
      const key = encoded(command.target, command.kind === "set" ? command.entry.key : command.key);
      const index = this.values.findIndex(item => item.key === key);
      if (command.kind === "get") {
        if (index >= 0) {
          const item = this.values.splice(index, 1)[0]; this.values.push(item);
          clones.push({ event: "clone", method: "get", entry: clone(item), inputBytes: cloneBytes(item) });
          returned = { ...clone(item), key: command.key };
        }
      } else {
        if (index >= 0) this.values.splice(index, 1);
        if (command.kind === "set") {
          const item = { ...clone(command.entry), key };
          if (charge(item) <= this.limit.maxBytes) {
            this.values.push(item);
            clones.push({ event: "clone", method: "set", entry: clone(item), inputBytes: cloneBytes(item) });
            while (this.values.length > this.limit.maxEntries || this.snapshot().stats.bytes > this.limit.maxBytes) {
              this.values.splice(0, 1); this.evictions++;
            }
          }
        }
      }
    }
    return { returned, clones, snapshot: this.snapshot() };
  }
}
class PrimitiveReplay {
  values = new Map();
  evictions = 0;
  calls = 0;
  cloneCount = 0;
  snapshot() {
    const entries = [...this.values.values()];
    return { entries: clone(entries), stats: { entries: entries.length,
      bytes: entries.reduce((sum, item) => sum + charge(item), 0), evictions: this.evictions } };
  }
  apply(command, events, limit) {
    const stack = [], topCalls = [], observedClones = [];
    const expectedCalls = command.kind === "clear"
      ? command.target === "root" ? [{ event: "call", method: "clear" }]
        : [...this.values.keys()].filter(key => key.startsWith(encoded(command.target, ""))).map(key => ({ event: "call", method: "delete", key }))
      : command.kind === "set" ? [{ event: "call", method: "set", entry: { ...command.entry, key: encoded(command.target, command.entry.key) } }]
        : [{ event: "call", method: command.kind, key: encoded(command.target, command.key) }];
    let returned = null;
    for (const event of events) {
      if (event.event === "call") {
        this.calls++;
        const parent = stack.at(-1), frame = { method: event.method, cloned: false, deletions: 0, eviction: false };
        if (!parent) topCalls.push(event);
        else assert.equal(parent.method === "set" && event.method === "delete", true, "Only set -> delete nesting is expected");
        if (event.method === "set") {
          assert.deepEqual(event, { event: "call", method: "set", entry: event.entry });
          frame.entry = clone(event.entry);
        } else if (event.method === "get") {
          assert.deepEqual(event, { event: "call", method: "get", key: event.key });
          frame.read = clone(this.values.get(event.key) ?? null);
          if (frame.read) { this.values.delete(event.key); this.values.set(event.key, frame.read); }
        } else if (event.method === "delete") {
          assert.deepEqual(event, { event: "call", method: "delete", key: event.key });
          if (parent) {
            if (parent.deletions++ === 0) assert.equal(event.key, parent.entry.key, "First set deletion removes the previous same key");
            else {
              assert.equal(parent.cloned, true);
              assert.equal(this.values.has(event.key), true);
              assert.equal(event.key, [...this.values.keys()][0], "Recorded eviction must remove the actual eldest");
              frame.eviction = true;
            }
          }
          this.values.delete(event.key);
        } else {
          assert.deepEqual(event, { event: "call", method: "clear" }); this.values.clear();
        }
        stack.push(frame);
      } else if (event.event === "clone") {
        const frame = stack.at(-1);
        assert.ok(frame && ["get", "set"].includes(frame.method) && !frame.cloned);
        assert.equal(event.method, frame.method);
        assert.deepEqual(event, { event: "clone", method: frame.method, entry: event.entry, inputBytes: cloneBytes(event.entry) });
        if (frame.method === "set") {
          assert.equal(frame.deletions, 1); assert.ok(charge(frame.entry) <= limit.maxBytes);
          assert.deepEqual(event.entry, frame.entry); this.values.set(frame.entry.key, clone(frame.entry));
        } else assert.deepEqual(event.entry, frame.read);
        frame.cloned = true; this.cloneCount++; observedClones.push(event);
      } else {
        assert.equal(event.event, "return");
        const frame = stack.pop(); assert.ok(frame); assert.equal(event.method, frame.method);
        const value = frame.method === "get" ? frame.read : null;
        assert.deepEqual(event, { event: "return", method: frame.method, returned: value });
        if (frame.method === "get") assert.equal(frame.cloned, frame.read !== null);
        if (frame.method === "set") {
          assert.ok(frame.deletions >= 1);
          assert.equal(frame.cloned, charge(frame.entry) <= limit.maxBytes);
        }
        if (frame.eviction) this.evictions++;
        if (stack.length === 0 && frame.method === "get") returned = value ? { ...value, key: command.key } : null;
      }
    }
    assert.equal(stack.length, 0); assert.deepEqual(topCalls, expectedCalls);
    return { returned, clones: observedClones, snapshot: this.snapshot() };
  }
}
export function verifyMemoryRow(row) {
  assert.ok(names.includes(row.scenario));
  assert.ok(["entries", "bytes"].includes(row.pressure));
  assert.ok(["ascii", "multibyte"].includes(row.payload));
  assert.ok([1, 8].includes(row.capacity));
  const limit = bounds(row.pressure, row.capacity), model = new Reference(limit), replay = new PrimitiveReplay();
  assert.deepEqual(row.limits, limit);
  const commands = commandsFor(row.scenario, row.pressure, row.payload, row.capacity);
  const unique = new Set(), probes = [];
  for (const command of commands) if (command.kind === "set") {
    const id = JSON.stringify([command.target, command.entry.key]);
    if (!unique.has(id)) { unique.add(id); probes.push({ kind: "get", target: command.target, key: command.entry.key }); }
  }
  for (const [phase, prescribed] of [[row.work, commands], [row.verification, probes]]) {
    assert.deepEqual(phase.steps.map(step => step.command), prescribed);
    for (const step of phase.steps) {
      const expected = model.apply(step.command), observed = replay.apply(step.command, step.events, limit);
      assert.deepEqual(step.actual, observed.snapshot); assert.deepEqual(step.returned, observed.returned);
      assert.deepEqual(step.expected, expected.snapshot); assert.deepEqual(step.expectedReturned, expected.returned);
      assert.deepEqual(step.expectedClones, expected.clones);
      const clonePass = isDeepStrictEqual(observed.clones, expected.clones);
      assert.equal(step.cloneWorkPass, clonePass);
      assert.equal(step.correct, isDeepStrictEqual(observed.snapshot, expected.snapshot) &&
        isDeepStrictEqual(observed.returned, expected.returned) && clonePass);
      assert.equal(step.budgetPass, observed.snapshot.stats.entries <= limit.maxEntries && observed.snapshot.stats.bytes <= limit.maxBytes);
    }
    const tape = phase.steps.flatMap(step => step.events), copies = tape.filter(event => event.event === "clone");
    assert.equal(phase.correct, phase.steps.every(step => step.correct));
    assert.equal(phase.budgetPass, phase.steps.every(step => step.budgetPass));
    assert.equal(phase.cloneWorkPass, phase.steps.every(step => step.cloneWorkPass));
    assert.equal(phase.rootCalls, tape.filter(event => event.event === "call").length);
    assert.deepEqual(phase.clones, { calls: copies.length, inputBytes: copies.reduce((sum, event) => sum + event.inputBytes, 0) });
    assert.equal(phase.peakEntries, Math.max(0, ...phase.steps.map(step => step.actual.stats.entries)));
    assert.equal(phase.peakBytes, Math.max(0, ...phase.steps.map(step => step.actual.stats.bytes)));
  }
  assert.equal(row.correct, row.work.correct && row.verification.correct);
  return { rootCalls: replay.calls, clones: replay.cloneCount, commands: commands.length + probes.length };
}
export function verifyFactoryObservation(observed) {
  assert.ok(["content", "locations"].includes(observed.policy));
  assert.equal(typeof observed.rawEmptySeed, "boolean");
  const model = new Reference({ maxEntries: 2, maxBytes: 8192 });
  const expectedSeed = observed.rawEmptySeed ? entry("", 256, "multibyte", 0) : null;
  assert.deepEqual(observed.seed, expectedSeed);
  if (expectedSeed) model.apply({ kind: "set", target: "root", entry: expectedSeed });
  assert.deepEqual(observed.initial, { actual: model.snapshot(), expected: model.snapshot() });
  assert.deepEqual(observed.configurationRequests, Array(2).fill("https://p17.example.test/api/config"));
  const namespace = connection => `local:https://p17.example.test:/api/objects:p17-${connection ? "two" : "one"}`;
  assert.equal(observed.steps.length, 6); assert.equal(observed.verification.length, 6);
  for (const [index, step] of observed.steps.entries()) {
    const logical = entry(`item-${index}/HEAD.json`, 256, "multibyte", index + 1), connection = index % 2;
    assert.equal(step.connection, connection); assert.deepEqual(step.entry, logical);
    const scope = namespace(connection), key = `${scope.length}:${scope}:${logical.key}`;
    model.apply({ kind: "set", target: "root", entry: { ...logical, key } });
    assert.deepEqual(step.actual, model.snapshot()); assert.deepEqual(step.expected, model.snapshot()); assert.equal(step.correct, true);
  }
  const hits = [0, 0], misses = [0, 0];
  for (const [index, step] of observed.verification.entries()) {
    const logical = entry(`item-${index}/HEAD.json`, 256, "multibyte", index + 1), connection = index % 2;
    assert.equal(step.connection, connection); assert.deepEqual(step.entry, logical);
    const scope = namespace(connection), key = `${scope.length}:${scope}:${logical.key}`;
    const result = model.apply({ kind: "get", target: "root", key });
    const returned = result.returned ? { ...result.returned, key: logical.key } : null;
    assert.deepEqual(step.returned, returned); assert.deepEqual(step.expectedReturned, returned);
    assert.deepEqual(step.actual, model.snapshot()); assert.deepEqual(step.expected, model.snapshot()); assert.equal(step.correct, true);
    (returned ? hits : misses)[connection]++;
  }
  assert.equal(observed.metrics.length, 2);
  for (const [index, metric] of observed.metrics.entries()) assert.deepEqual(metric, {
    policy: observed.policy, memoryHits: hits[index], indexedDbHits: 0, misses: misses[index], writes: 3,
    memoryEntries: 2, memoryBytes: model.snapshot().stats.bytes, evictions: observed.rawEmptySeed ? 5 : 4,
    persistentErrors: 0, persistentAvailable: false, persistentEvictions: 0, persistentQuotaRetries: 0,
    persistentQuotaRecoveries: 0, persistentSkippedWrites: 0,
  });
  assert.equal(observed.correct, true);
}
function summarise(rows) {
  return names.map(scenario => {
    const arm = name => {
      const selected = rows.filter(row => row.scenario === scenario && row.arm === name);
      return {
        trials: selected.length, contracts: selected.filter(row => row.correct).length,
        workBudgets: selected.filter(row => row.work.budgetPass).length,
        finalMatches: selected.filter(row => isDeepStrictEqual(row.work.steps.at(-1).actual, row.work.steps.at(-1).expected)).length,
        peakEntries: Math.max(0, ...selected.map(row => row.work.peakEntries)), peakBytes: Math.max(0, ...selected.map(row => row.work.peakBytes)),
        workRootCalls: selected.reduce((sum, row) => sum + row.work.rootCalls, 0),
        allRootCalls: selected.reduce((sum, row) => sum + row.work.rootCalls + row.verification.rootCalls, 0),
        workClones: selected.reduce((sum, row) => sum + row.work.clones.calls, 0),
        workCloneInputBytes: selected.reduce((sum, row) => sum + row.work.clones.inputBytes, 0),
        allClones: selected.reduce((sum, row) => sum + row.work.clones.calls + row.verification.clones.calls, 0),
        evictions: selected.reduce((sum, row) => sum + row.work.steps.at(-1).actual.stats.evictions, 0),
      };
    };
    return { scenario, baseline: arm("baseline"), candidate: arm("candidate") };
  });
}
function verifyGraphs(stem, rows, summary) {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="700" viewBox="0 0 800 700" role="img">',
    '<title>Memory LRU contract passes</title><desc>All 24 paired trials per recipe; raw logical-cache contracts, not timings.</desc>',
    '<rect width="800" height="700" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Memory LRU contract passes (24 per recipe)</text>',
    '<text x="320" y="52" fill="#4267a4">Baseline</text><text x="420" y="52" fill="#24834b">Candidate</text>',
    ...summary.flatMap((item, index) => {
      const y = 82 + index * 36;
      return [`<text x="20" y="${y + 6}">${item.scenario}</text>`,
        `<rect x="320" y="${y - 7}" width="${item.baseline.contracts * 12}" height="8" fill="#4267a4"/>`,
        `<rect x="320" y="${y + 3}" width="${item.candidate.contracts * 12}" height="8" fill="#24834b"/>`,
        `<text x="620" y="${y + 6}">${item.baseline.contracts} / ${item.candidate.contracts}</text>`];
    }),
    '<text x="20" y="682">Three deterministic replicates; no production-frequency or physical-heap inference.</text></g></svg>\n',
  ].join("\n");
  assert.equal(readFileSync(`${stem}-contracts.svg`, "utf8"), svg);
  const selected = ["baseline", "candidate"].map(arm => rows.find(row => row.arm === arm && row.scenario === names[1] &&
    row.pressure === "entries" && row.payload === "ascii" && row.capacity === 8 && row.replicate === 0));
  const point = (index, entries) => `${(80 + index / 33 * 600).toFixed(2)},${(250 - entries / 33 * 180).toFixed(2)}`;
  const growth = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="330" viewBox="0 0 800 330" role="img">',
    '<title>Logical resident growth under an eight-entry budget</title><desc>Preselected empty-oldest burst, entry pressure, ASCII, capacity 8, replicate 0.</desc>',
    '<rect width="800" height="330" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Logical residents under an eight-entry budget</text>',
    '<text x="80" y="50" fill="#4267a4">Baseline</text><text x="180" y="50" fill="#24834b">Candidate</text>',
    '<path d="M80 65V250H690" fill="none" stroke="#17212b"/>',
    `<path d="M80 ${(250 - 8 / 33 * 180).toFixed(2)}H690" stroke="#777" stroke-dasharray="5 4"/><text x="695" y="${(254 - 8 / 33 * 180).toFixed(2)}">budget 8</text>`,
    ...selected.map((row, index) => `<polyline points="${[point(0, 0), ...row.work.steps.map((step, i) => point(i + 1, step.actual.stats.entries))].join(" ")}" fill="none" stroke="${index ? "#24834b" : "#4267a4"}" stroke-width="3"/>`),
    ...[0, 8, 16, 24, 33].flatMap(value => [
      `<text x="${(76 + value / 33 * 600).toFixed(2)}" y="270">${value}</text>`,
      `<text x="48" y="${(254 - value / 33 * 180).toFixed(2)}">${value}</text>`,
    ]),
    '<text x="280" y="295">Fitting sets, including the raw empty seed</text>',
    '<text x="20" y="320">Logical retained objects only; payload accounting is unchanged.</text></g></svg>\n',
  ].join("\n");
  assert.equal(readFileSync(`${stem}-growth.svg`, "utf8"), growth);
}
export function verifyNative(report, sourceCommit) {
  assert.equal(report.sourceCommit, sourceCommit);
  assert.equal(report.cases.length, 36);
  const expected = [], selected = [names[0], names[5], names[9], names[15]];
  for (const engine of ["chromium", "firefox", "webkit"]) {
    for (const name of selected) for (const pressure of ["entries", "bytes"]) expected.push(`${engine}/memory/${name}/${pressure}`);
    for (const policy of ["content", "locations"]) for (const seed of [true, false]) expected.push(`${engine}/factory/${policy}/${seed}`);
  }
  const seen = [];
  for (const item of report.cases) {
    assert.equal(item.status, "passed"); assert.equal(item.retry, 0); assert.ok(/^\d/.test(item.browserVersion));
    if (item.kind === "memory") {
      verifyMemoryRow(item.observation); assert.equal(item.observation.correct, true);
      assert.equal(item.observation.payload, "multibyte"); assert.equal(item.observation.capacity, 8);
      seen.push(`${item.engine}/memory/${item.observation.scenario}/${item.observation.pressure}`);
    } else {
      assert.equal(item.kind, "factory"); verifyFactoryObservation(item.observation);
      seen.push(`${item.engine}/factory/${item.observation.policy}/${item.observation.rawEmptySeed}`);
    }
  }
  assert.deepEqual(seen.sort(), expected.sort());
}
async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { native: { type: "string" } } });
  assert.equal(positionals.length, 1, "Provide one raw comparative JSON path");
  const file = path.resolve(positionals[0]), result = JSON.parse(readFileSync(file, "utf8"));
  const protocolText = normal(readFileSync(path.join(directory, "protocol.json"))), protocol = JSON.parse(protocolText);
  assert.deepEqual(protocol.matrix.scenarios, names); assert.deepEqual(protocol.matrix.ordinaryControls, controls);
  assert.equal(result.protocolSha256, sha(protocolText)); assert.equal(result.baseline, protocol.baseline);
  assert.equal(result.experiment, protocol.experiment); assert.equal(result.schemaVersion, 1);
  assert.match(result.sourceCommit, /^[0-9a-f]{40}$/); assert.match(result.baseline, /^[0-9a-f]{40}$/);
  const historical = normal(git("show", `${result.baseline}:src/browser/cache.ts`));
  const current = normal(git("show", `${result.sourceCommit}:src/browser/cache.ts`));
  assert.equal(result.baselineCacheSha256, sha(historical));
  assert.equal(current, historical.replace("if (!oldest) {", "if (oldest === undefined) {"));
  assert.equal(git("diff", "--name-only", result.baseline, result.sourceCommit, "--", "src").toString().trim(), "src/browser/cache.ts");
  const inputNames = [...new Set([
    ...git("ls-tree", "-r", "--name-only", result.sourceCommit, "--", "src", "package.json", "package-lock.json").toString().trim().split(/\r?\n/),
    ...["protocol.json", "fixtures.ts", "factory-fixtures.ts", "native-fixtures.ts", "run.ts", "verify.mjs", "tsconfig.json", "baseline-vitest.config.ts"]
      .map(name => `benchmarks/empty-key-memory-eviction/${name}`),
    "tests/browser-memory-empty-key.test.ts", "tests/e2e/cache-empty-key.spec.ts", "vitest.config.ts", "playwright.config.ts",
  ])].sort();
  assert.deepEqual(result.source.map(item => item.path), inputNames);
  for (const item of result.source) {
    assert.equal(item.sha256, sha(normal(git("show", `${result.sourceCommit}:${item.path}`))));
    const workingText = normal(readFileSync(path.join(root, ...item.path.split("/"))));
    assert.equal(item.sha256, sha(workingText));
  }
  assert.equal(result.rows.length, 768);
  const prescribedOrder = [];
  for (const [s, scenario] of names.entries()) for (const [p, pressure] of ["entries", "bytes"].entries()) {
    for (const [v, payload] of ["ascii", "multibyte"].entries()) for (const [c, capacity] of [1, 8].entries()) {
      for (let replicate = 0; replicate < 3; replicate++) for (const arm of (s + p + v + c + replicate) % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
        prescribedOrder.push({ arm, scenario, pressure, payload, capacity, replicate });
      }
    }
  }
  let rootCalls = 0, clones = 0, commands = 0;
  for (const [index, row] of result.rows.entries()) {
    const identity = Object.fromEntries(["arm", "scenario", "pressure", "payload", "capacity", "replicate"].map(key => [key, row[key]]));
    assert.deepEqual(identity, prescribedOrder[index]);
    const counts = verifyMemoryRow(row); rootCalls += counts.rootCalls; clones += counts.clones; commands += counts.commands;
    if (row.arm === "candidate") assert.equal(row.correct && row.work.budgetPass && row.verification.budgetPass, true);
  }
  assert.equal(result.rootCalls, rootCalls); assert.ok(rootCalls <= 50000);
  const id = row => `${row.scenario}/${row.pressure}/${row.payload}/${row.capacity}/${row.replicate}`;
  const baseline = new Map(result.rows.filter(row => row.arm === "baseline").map(row => [id(row), row]));
  const candidate = new Map(result.rows.filter(row => row.arm === "candidate").map(row => [id(row), row]));
  assert.equal(baseline.size, 384); assert.equal(candidate.size, 384);
  const setClones = row => row.work.steps.flatMap(step => step.events).filter(event => event.event === "clone" && event.method === "set");
  const pairs = [...baseline].map(([key, before]) => {
    const after = candidate.get(key);
    return {
      id: key, acceptedSetClonesEqual: isDeepStrictEqual(setClones(before), setClones(after)),
      workClonesEqual: isDeepStrictEqual(before.work.clones, after.work.clones),
      ordinaryWorkEqual: controls.includes(before.scenario) ? isDeepStrictEqual(before.work, after.work) && isDeepStrictEqual(before.verification, after.verification) : null,
      baselineCorrect: before.correct, candidateCorrect: after.correct,
    };
  });
  assert.deepEqual(result.pairs, pairs);
  assert.equal(pairs.every(pair => pair.acceptedSetClonesEqual && pair.workClonesEqual && pair.ordinaryWorkEqual !== false && pair.candidateCorrect), true);
  assert.equal([...baseline.values()].filter(row => row.scenario === names[0] && !row.work.budgetPass).length, 24);
  const summary = summarise(result.rows); assert.deepEqual(result.summary, summary);
  const header = ["arm", "scenario", "pressure", "payload", "capacity", "replicate", "contract", "workBudget",
    "finalEntries", "finalBytes", "evictions", "peakEntries", "peakBytes", "workRootCalls", "allRootCalls",
    "workClones", "workCloneInputBytes", "allClones"];
  const csv = result.rows.map(row => [
    row.arm, row.scenario, row.pressure, row.payload, row.capacity, row.replicate, row.correct, row.work.budgetPass,
    row.work.steps.at(-1).actual.stats.entries, row.work.steps.at(-1).actual.stats.bytes, row.work.steps.at(-1).actual.stats.evictions,
    row.work.peakEntries, row.work.peakBytes, row.work.rootCalls, row.work.rootCalls + row.verification.rootCalls,
    row.work.clones.calls, row.work.clones.inputBytes, row.work.clones.calls + row.verification.clones.calls,
  ]);
  const stem = file.slice(0, -5);
  assert.equal(readFileSync(`${stem}-trials.csv`, "utf8"), [header, ...csv].map(row => row.join(",")).join("\n") + "\n");
  verifyGraphs(stem, result.rows, summary);
  assert.deepEqual(result.gates, { sourceUnchanged: true, allCandidateContracts: true,
    baselinePrimaryReproduced: true, pairedWork: true, withinLimits: true });
  assert.equal(result.complete, true); assert.equal(result.fatal, null);
  const elapsed = Date.parse(result.finishedAt) - Date.parse(result.startedAt);
  assert.ok(elapsed >= 0 && elapsed <= 300000);
  if (values.native) verifyNative(JSON.parse(readFileSync(path.resolve(values.native), "utf8")), result.sourceCommit);
  console.log(JSON.stringify({ complete: true, rows: 768, pairs: pairs.length, commands, rootCalls, clones, frozenInputs: inputNames.length,
    nativeCases: values.native ? 36 : 0, csvAndBothGraphs: "exact" }));
}
if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
