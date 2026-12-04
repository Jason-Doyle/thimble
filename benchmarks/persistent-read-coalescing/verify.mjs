import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const normal = (body) => body.toString().replace(/\r\n/g, "\n");
const sha = (body) => createHash("sha256").update(body).digest("hex");
const canonical = (value) => value === null || typeof value !== "object" ? JSON.stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
const equal = (actual, expected, message = "JSON equality") => assert.equal(canonical(actual), canonical(expected), message);
const copy = (value) => JSON.parse(JSON.stringify(value));
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const mainRecipes = ["overlapping-hit", "overlapping-miss", "sequential-cold", "warm-hit", "different-keys", "different-instances", "invalidated-set", "replacement-generation"];
const safety = ["invalidated-delete", "invalidated-clear", "invalidated-destroy", "invalidated-policy"];
const controls = new Set(["sequential-cold", "warm-hit", "different-keys", "different-instances"]);
const isControl = (spec) => spec.shape === "head" || controls.has(spec.recipe);
const phases = ["setup", "exercise", "ownership", "cleanup"];
const metricsKeys = ["persistentGets", "persistentCalls", "cacheGets", "memoryOperations", "objectStoreGets", "decryptions", "encryptions", "clones", "cloneBytes", "events"];
const caseId = (spec) => [spec.recipe, spec.policy, spec.shape, spec.payload, spec.fanout, spec.replicate].join("/");
export function specifications() {
  const result = [];
  for (const recipe of mainRecipes) for (const policy of ["content", "locations"]) for (const shape of ["head", "branch"]) {
    for (const payload of ["ascii", "multibyte"]) for (const fanout of [2, 8]) for (const replicate of [0, 1]) result.push({ recipe, policy, shape, payload, fanout, replicate });
  }
  for (const recipe of safety) for (const policy of ["content", "locations"]) result.push({ recipe, policy, shape: "head", payload: "multibyte", fanout: 8, replicate: 0 });
  return result;
}
function referenceEntries(spec) {
  const count = ["different-keys", "different-instances"].includes(spec.recipe) ? spec.fanout : 1;
  return Array.from({ length: count }, (_, owner) => {
    const collection = spec.recipe === "different-keys" ? `notes${owner}` : "notes";
    const key = `content-trie/${collection}/${spec.shape === "head" ? "HEAD.json" : `nodes/${"b".repeat(64)}.json`}`;
    const detail = { text: spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea", nested: { count: owner + 1 } };
    const clock = Date.UTC(2026, 11, 4) + spec.replicate;
    return { key, etag: `p21:${owner}:1`, value: spec.shape === "head"
      ? { revision: 1, rootHash: "a".repeat(64), detail } : { kind: "branch", children: { a: "c".repeat(64) }, detail },
    cachedAt: clock, checkedAt: clock, immutable: spec.shape !== "head" };
  });
}
function newer(entry) {
  const result = copy(entry); result.etag = result.etag.replace(/:1$/, ":2");
  result.value.detail.nested.count += 10;
  if ("revision" in result.value) result.value.revision = 2;
  return result;
}
export function expectedOutcomes(spec) {
  const entries = referenceEntries(spec), result = [];
  const nullResult = ["overlapping-miss", ...safety].includes(spec.recipe);
  for (let caller = 0; caller < spec.fanout; caller++) {
    const owner = entries.length === 1 ? 0 : caller;
    result.push({ caller, owner, round: 0, value: spec.recipe === "replacement-generation" || nullResult ? null
      : spec.recipe === "invalidated-set" ? newer(entries[owner]) : entries[owner], error: null });
  }
  if (spec.recipe === "overlapping-miss") result.push({ caller: spec.replicate ? spec.fanout - 1 : 0, owner: 0, round: 1, value: null, error: null });
  if (spec.recipe === "replacement-generation") for (let caller = 0; caller < spec.fanout; caller++) result.push({ caller, owner: 0, round: 1, value: newer(entries[0]), error: null });
  return result;
}
function expectedGets(spec, arm) {
  const n = spec.fanout, shared = arm === "candidate" && spec.shape !== "head" ? 1 : n;
  if (controls.has(spec.recipe)) return spec.recipe === "warm-hit" ? 0 : n;
  if (spec.recipe === "overlapping-miss") return shared + 1;
  return spec.recipe === "replacement-generation" ? shared * 2 : shared;
}
function work(events, clones, phase) {
  const selected = events.filter((event) => !phase || event.phase === phase), copied = clones.filter((clone) => !phase || clone.phase === phase);
  return {
    persistentGets: selected.filter((event) => event.op === "persistent-get").length,
    persistentCalls: selected.filter((event) => ["persistent-get", "persistent-set", "persistent-delete", "persistent-clear", "persistent-destroy"].includes(event.op)).length,
    cacheGets: selected.filter((event) => event.op === "cache-get").length,
    memoryOperations: selected.filter((event) => event.op.startsWith("memory-")).length,
    objectStoreGets: selected.filter((event) => event.op === "idb-get" && event.store === "objects").length,
    decryptions: selected.filter((event) => event.op === "crypto-decrypt").length,
    encryptions: selected.filter((event) => event.op === "crypto-encrypt").length,
    clones: copied.length, cloneBytes: copied.reduce((sum, clone) => sum + clone.bytes, 0), events: selected.length,
  };
}
export function normalised(row) {
  const { arm, expected, ...result } = row;
  return { ...result, events: row.events.map(({ sequence, ...event }) => canonical(event)).sort(), clones: row.clones.map(canonical).sort() };
}
function semantics(row) {
  return Object.fromEntries(["id", "spec", "entries", "fatal", "inputsUnchanged", "outcomes", "ownership", "states", "tracking", "replacementSurvived", "metrics", "cleanup"].map((key) => [key, row[key]]));
}
export function verifyObservation(row, arm) {
  const spec = row.spec, id = caseId(spec), entries = referenceEntries(spec);
  assert.ok(["baseline", "candidate"].includes(arm));
  assert.ok(specifications().some((item) => canonical(item) === canonical(spec)), `${id}: specification`);
  assert.equal(row.id, id); assert.ok(["recording", "indexeddb"].includes(row.backend));
  equal(row.entries, entries, `${id}: independently reconstructed entries`);
  equal(row.outcomes, expectedOutcomes(spec), `${id}: exact caller results`);
  if (row.expected) equal(row.expected, expectedOutcomes(spec));
  assert.equal(row.fatal, null, `${id}: ${JSON.stringify(row.fatal)}`); assert.equal(row.inputsUnchanged, true);
  equal(row.cleanup, { empty: true, restored: true });
  assert.equal(row.ownership.detached, true);
  const expected = expectedOutcomes(spec), positive = expected.filter((item) => item.value !== null), previous = new Map(positive.map((item) => [`${item.round}:${item.caller}`, copy(item.value)]));
  const persistedFinal = ["overlapping-miss", "invalidated-delete", "invalidated-clear", "invalidated-destroy"].includes(spec.recipe) ? null
    : ["invalidated-set", "replacement-generation"].includes(spec.recipe) ? newer(entries[0]) : entries[0];
  const memoryFinal = spec.recipe === "invalidated-policy" ? null : persistedFinal;
  const cacheCount = spec.recipe === "different-instances" ? spec.fanout : 1;
  const ownerEntries = (owner) => spec.recipe === "different-instances" ? [entries[owner]] : entries;
  const expectedStates = Array.from({ length: cacheCount }, (_, owner) => ({
    owner, memory: ownerEntries(owner).map((entry) => memoryFinal === null ? null : entries.length > 1 ? entry : memoryFinal),
    persistent: ownerEntries(owner).map((entry) => persistedFinal === null ? null : entries.length > 1 ? entry : persistedFinal),
  }));
  equal(row.states, expectedStates, `${id}: final memory and backing state`);
  const probes = positive.map((item) => {
    const before = copy(item.value), mutated = copy(before); mutated.value.detail.nested.count += 100 + item.caller;
    previous.set(`${item.round}:${item.caller}`, mutated);
    return { caller: item.caller, owner: item.owner, round: item.round, before, mutated,
      others: positive.filter((other) => other !== item).map((other) => ({ caller: other.caller, round: other.round, value: previous.get(`${other.round}:${other.caller}`) })),
      requery: entries.length > 1 ? entries[item.owner] : memoryFinal };
  });
  equal(row.ownership.probes, probes, `${id}: every independent-mutation/requery probe`);
  const zero = () => Array.from({ length: cacheCount }, () => ({ keys: 0, readers: 0 }));
  const initial = () => Array.from({ length: cacheCount }, () => ({
    keys: spec.recipe === "warm-hit" ? 0 : spec.recipe === "different-keys" ? spec.fanout : 1,
    readers: spec.recipe === "warm-hit" ? 0 : spec.recipe === "different-instances" ? 1 : spec.fanout,
  }));
  const tracking = [];
  if (spec.recipe !== "sequential-cold") tracking.push({ label: "launched-0", caches: initial() });
  if (spec.recipe === "replacement-generation") tracking.push({ label: "launched-1", caches: initial() }, { label: "old-finished-new-pending", caches: initial() });
  for (const label of ["exercise-settled", "ownership-settled", "cleanup-settled"]) tracking.push({ label, caches: zero() });
  equal(row.tracking, tracking, `${id}: active-only generation bookkeeping`);
  assert.equal(row.replacementSurvived, spec.recipe === "replacement-generation" ? true : null);
  const metricFor = (owner) => {
    const outcomes = expected.filter((item) => spec.recipe !== "different-instances" || item.owner === owner);
    const misses = outcomes.filter((item) => item.value === null).length;
    const memoryHits = spec.recipe === "warm-hit" || spec.recipe === "invalidated-set" ? outcomes.length : 0;
    const residents = expectedStates[owner].memory.filter(Boolean);
    return { policy: spec.policy, memoryHits, indexedDbHits: outcomes.length - misses - memoryHits, misses,
      writes: spec.recipe === "invalidated-set" ? 1 : 0, memoryEntries: residents.length,
      memoryBytes: residents.reduce((sum, entry) => sum + bytes(entry.value) + entry.key.length + entry.etag.length + 48, 0),
      evictions: 0, persistentErrors: 0, persistentAvailable: true,
      persistentEvictions: 0, persistentQuotaRetries: 0, persistentQuotaRecoveries: 0, persistentSkippedWrites: 0 };
  };
  equal(row.metrics, Array.from({ length: cacheCount }, (_, owner) => metricFor(owner)), `${id}: unchanged public per-caller metrics`);
  const backing = Array.from({ length: cacheCount }, () => new Map()), memory = backing.map(() => new Map());
  const writing = new Map(), pendingReads = new Map(), expectedClones = [];
  const allowed = new Set(["persistent-get", "persistent-captured", "persistent-result", "persistent-set", "persistent-set-done", "persistent-delete", "persistent-delete-done", "persistent-clear", "persistent-clear-done", "persistent-destroy", "persistent-destroy-done", "memory-get", "memory-set", "memory-set-done", "memory-delete", "memory-clear", "cache-get", "cache-result", "caller-start", "caller-result", "tracking", "idb-get", "idb-result", "crypto-encrypt", "crypto-encrypted", "crypto-decrypt", "crypto-decrypted", "database-deleted"]);
  const allowedEntries = new Set([...entries, ...entries.map(newer)].map(canonical));
  const allowEntry = (entry) => assert.ok(entry === null || allowedEntries.has(canonical(entry)), `${id}: unexpected payload`);
  const clone = (phase, value) => expectedClones.push(canonical({ phase, input: { type: "json", value }, output: { type: "json", value }, bytes: bytes(value) }));
  let phaseIndex = 0;
  for (const [sequence, event] of row.events.entries()) {
    assert.equal(event.sequence, sequence); assert.ok(allowed.has(event.op), `${id}: unexpected event ${event.op}`);
    const nextPhase = phases.indexOf(event.phase); assert.ok(nextPhase >= phaseIndex); phaseIndex = nextPhase;
    if ("owner" in event) assert.ok(Number.isInteger(event.owner) && event.owner >= 0 && event.owner < cacheCount || ["caller-start", "caller-result", "cache-get", "cache-result"].includes(event.op) && event.owner < entries.length);
    const owner = event.owner, key = event.key, token = `${owner}:${key}`;
    if (event.op === "persistent-get") {
      const queue = pendingReads.get(token) ?? []; queue.push({ captured: false, value: null }); pendingReads.set(token, queue);
    } else if (event.op === "persistent-captured") {
      const request = pendingReads.get(token)?.find((item) => !item.captured); assert.ok(request);
      const expected = backing[owner].get(key) ?? null; equal(event.value, expected, `${id}: captured backing snapshot`);
      request.captured = true; request.value = event.value;
      if (row.backend === "recording") clone(event.phase, event.value);
    } else if (event.op === "persistent-result") {
      const queue = pendingReads.get(token); assert.ok(queue?.length && queue[0].captured);
      equal(event.value, queue.shift().value, `${id}: held snapshot preserved`); if (!queue.length) pendingReads.delete(token);
    } else if (event.op === "persistent-set") {
      allowEntry(event.entry); assert.ok(event.entry !== null);
      writing.set(`${owner}:persistent:${event.entry.key}`, event.entry);
      if (row.backend === "recording") clone(event.phase, event.entry);
    } else if (event.op === "persistent-set-done") {
      const entry = writing.get(`${owner}:persistent:${key}`); assert.ok(entry); backing[owner].set(key, entry); writing.delete(`${owner}:persistent:${key}`);
    } else if (event.op === "persistent-delete-done") backing[owner].delete(key);
    else if (["persistent-clear-done", "persistent-destroy-done"].includes(event.op)) backing[owner].clear();
    else if (event.op === "memory-set") { allowEntry(event.entry); writing.set(`${owner}:memory:${event.entry.key}`, event.entry); }
    else if (event.op === "memory-set-done") {
      const entry = writing.get(`${owner}:memory:${key}`); assert.ok(entry); memory[owner].set(key, entry); writing.delete(`${owner}:memory:${key}`); clone(event.phase, entry);
    } else if (event.op === "memory-delete") memory[owner].delete(key);
    else if (event.op === "memory-clear") memory[owner].clear();
    else if (event.op === "memory-get") {
      equal(event.value, memory[owner].get(key) ?? null, `${id}: memory event payload`);
      if (event.value !== null) clone(event.phase, event.value);
    } else if (["cache-result", "caller-result"].includes(event.op)) allowEntry(event.value);
    else if (event.op === "crypto-encrypt") { assert.equal(event.algorithm, "AES-GCM"); assert.ok([...allowedEntries].some((entry) => canonical(JSON.parse(entry).value) === canonical(event.value))); }
    else if (event.op === "crypto-decrypt") { assert.equal(event.algorithm, "AES-GCM"); assert.ok(event.bytes >= 16); }
    else if (event.op === "crypto-decrypted") { assert.equal(event.bytes, bytes(event.value)); assert.ok([...allowedEntries].some((entry) => canonical(JSON.parse(entry).value) === canonical(event.value))); }
    else if (event.op === "idb-get" || event.op === "idb-result") {
      assert.equal(row.backend, "indexeddb"); assert.ok(["objects", "keys"].includes(event.store));
      if (event.store === "keys") { assert.equal(key, "p21:device-cache-key"); if (event.op === "idb-result") assert.equal(event.value, null); }
      else {
        assert.ok(key.startsWith("p21:")); const logical = key.slice(4);
        assert.ok(ownerEntries(owner).some((entry) => entry.key === logical));
        if (event.op === "idb-result") {
          const entry = backing[owner].get(logical) ?? null;
          equal(event.value, entry === null ? null : {
            key: entry.key, etag: entry.etag, cachedAt: entry.cachedAt, checkedAt: entry.checkedAt,
            immutable: entry.immutable, cacheKey: `p21:${entry.key}`, namespace: "p21", ivBytes: 12, ciphertextBytes: bytes(entry.value) + 16,
          }, `${id}: native encrypted row metadata`);
        }
      }
    }
  }
  assert.equal(pendingReads.size, 0); assert.equal(writing.size, 0);
  for (const map of [...memory, ...backing]) assert.equal(map.size, 0, `${id}: cleanup emptiness`);
  if (arm === "candidate" && spec.shape !== "head" && ["overlapping-hit", "replacement-generation"].includes(spec.recipe)) {
    for (let count = 1; count < spec.fanout; count++) clone("exercise", spec.recipe === "replacement-generation" ? newer(entries[0]) : entries[0]);
  }
  for (const clone of row.clones) { assert.equal(clone.error, undefined); equal(clone.input, clone.output); }
  equal(row.clones.map(canonical).sort(), expectedClones.sort(), `${id}: every clone input/output and logical UTF-8 byte`);
  equal(row.events.filter((event) => event.op === "caller-result").map(({ caller, owner, round, value }) => ({ caller, owner, round, value, error: null })).sort((a, b) => a.round - b.round || a.caller - b.caller), expected);
  assert.equal(row.events.filter((event) => event.op === "caller-start").length, expected.length);
  assert.equal(row.events.filter((event) => event.op === "cache-get" && event.phase === "exercise").length, expected.length);
  assert.equal(row.events.filter((event) => event.op === "cache-get" && event.phase === "ownership").length, positive.length);
  assert.equal(row.events.filter((event) => event.op === "cache-result").length, expected.length + positive.length);
  assert.equal(row.events.filter((event) => event.op === "tracking").length, tracking.length);
  const recalculated = { all: work(row.events, row.clones), ...Object.fromEntries(phases.map((phase) => [phase, work(row.events, row.clones, phase)])) };
  equal(row.work, recalculated, `${id}: all phase counters`);
  assert.equal(row.work.exercise.persistentGets, expectedGets(spec, arm), `${id}: declared exercise get count`);
  const exerciseReads = row.events.filter((event) => event.op === "persistent-captured" && event.phase === "exercise");
  if (row.backend === "indexeddb") {
    assert.equal(row.work.exercise.objectStoreGets, expectedGets(spec, arm));
    assert.equal(row.work.exercise.decryptions, exerciseReads.filter((event) => event.value !== null).length);
    equal(row.events.filter((event) => event.op === "crypto-decrypted").map((event) => canonical(event.value)).sort(), row.events.filter((event) => event.op === "persistent-captured" && event.value !== null).map((event) => canonical(event.value.value)).sort());
    equal(row.events.filter((event) => event.op === "crypto-encrypt").map((event) => canonical(event.value)).sort(), row.events.filter((event) => event.op === "persistent-set").map((event) => canonical(event.entry.value)).sort());
    assert.equal(row.work.all.objectStoreGets, row.work.all.persistentGets);
    assert.equal(row.events.filter((event) => event.op === "crypto-decrypt").length, row.events.filter((event) => event.op === "crypto-decrypted").length);
    assert.equal(row.events.filter((event) => event.op === "crypto-encrypt").length, row.events.filter((event) => event.op === "crypto-encrypted").length);
    assert.equal(row.events.filter((event) => event.op === "idb-get").length, row.events.filter((event) => event.op === "idb-result").length);
    assert.equal(row.events.filter((event) => event.op === "idb-get" && event.store === "keys").length, spec.recipe === "overlapping-miss" ? 0 : cacheCount);
    assert.equal(row.events.filter((event) => event.op === "database-deleted").length, cacheCount);
  } else {
    assert.equal(row.work.all.objectStoreGets, 0); assert.equal(row.work.all.decryptions, 0); assert.equal(row.work.all.encryptions, 0);
  }
  return true;
}

async function buildApi(commit) {
  const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild"), loaded = new Map();
  const built = await esbuild.build({
    absWorkingDir: root, stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p21-public-entry.ts", loader: "ts" },
    bundle: true, platform: "browser", format: "esm", target: "es2022", write: false,
    plugins: [{ name: "independent-exact-git-api", setup(build) {
      build.onLoad({ filter: /\.ts$/ }, async ({ path: filename }) => {
        const relative = path.relative(root, filename).replaceAll("\\", "/"); assert.ok(relative.startsWith("src/"));
        const contents = normal(git("show", `${commit}:${relative}`)); loaded.set(relative, sha(contents));
        return { contents, loader: "ts" };
      });
    } }],
  });
  const code = built.outputFiles[0].text;
  return { api: await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`), executable: {
    sha256: sha(code), code, loaded: [...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })),
  } };
}
export function nativeGraph(observations) {
  const engines = ["chromium", "firefox", "webkit"], metrics = ["objectStoreGets", "decryptions"];
  const total = (engine, arm, metric) => observations.filter((item) => item.engine === engine && item.arm === arm).reduce((sum, item) => sum + item.observation.work.exercise[metric], 0);
  const maximum = Math.max(1, ...engines.flatMap((engine) => metrics.flatMap((metric) => ["baseline", "candidate"].map((arm) => total(engine, arm, metric)))));
  return ['<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="510" viewBox="0 0 1000 510" role="img">',
    '<title>Native encrypted persistent-read work</title><desc>All 72 paired cases per engine. Exercise counts, not timings.</desc>',
    '<rect width="1000" height="510" fill="white"/><g font-family="sans-serif" font-size="12" fill="#17212b">',
    '<text x="20" y="28" font-size="18">Native object-store gets and decryptions</text>',
    '<text x="350" y="53" fill="#4267a4">Baseline</text><text x="460" y="53" fill="#24834b">Candidate</text>',
    ...engines.flatMap((engine, index) => metrics.flatMap((metric, m) => {
      const y = 80 + index * 120 + m * 45;
      return [`<text x="20" y="${y + 13}">${engine}: ${metric}</text>`,
        ...["baseline", "candidate"].map((arm, n) => `<rect data-engine="${engine}" data-metric="${metric}" data-arm="${arm}" data-count="${total(engine, arm, metric)}" x="300" y="${y + n * 13}" width="${(total(engine, arm, metric) / maximum * 500).toFixed(2)}" height="10" fill="${n ? "#24834b" : "#4267a4"}"/>`),
        `<text x="830" y="${y + 13}">${total(engine, "baseline", metric)} / ${total(engine, "candidate", metric)}</text>`];
    })),
    '<text x="20" y="490">Real IndexedDB and WebCrypto; no latency or production-frequency measurement.</text></g></svg>\n'].join("\n");
}
async function main() {
  const [filename, nativeFilename, graphOutput] = process.argv.slice(2);
  assert.ok(filename, "Provide the scored JSON, optional original native JSON and unused native SVG output");
  const body = await readFile(filename), raw = JSON.parse(body);
  const protocolBody = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
  assert.equal(raw.complete, true); assert.equal(raw.fatal, null); assert.equal(raw.baseline, protocol.baseline);
  assert.equal(raw.protocolSha256, sha(protocolBody)); assert.equal(raw.protocolRevision, 2); assert.equal(raw.rows.length, 528);
  assert.ok(Object.values(raw.gates).every((value) => value === true));
  assert.equal(new Set(raw.source.map((entry) => entry.path)).size, raw.source.length);
  for (const input of raw.source) {
    assert.equal(sha(normal(git("show", `${raw.sourceCommit}:${input.path}`))), input.sha256);
    assert.equal(sha(normal(await readFile(path.join(root, ...input.path.split("/"))))), input.sha256);
  }
  const pairs = [];
  const { verifyPreparation } = await import("./preparation/replay.mjs");
  const preparation = await verifyPreparation();
  for (const spec of specifications()) {
    const pair = {};
    for (const arm of ["baseline", "candidate"]) {
      const selected = raw.rows.filter((row) => row.arm === arm && row.id === caseId(spec)); assert.equal(selected.length, 1);
      verifyObservation(selected[0], arm); pair[arm] = selected[0];
    }
    if (isControl(spec)) equal(normalised(pair.baseline), normalised(pair.candidate), `Complete control: ${caseId(spec)}`);
    pairs.push({ id: caseId(spec), control: isControl(spec), controlWorkEqual: isControl(spec) ? true : null });
  }
  equal(raw.pairs, pairs); assert.equal(pairs.filter((pair) => pair.control).length, 200);
  const fixture = await import("./fixtures.ts");
  for (const arm of ["baseline", "candidate"]) {
    const built = await buildApi(arm === "baseline" ? raw.baseline : raw.sourceCommit);
    equal(built.executable, raw.executables[arm]); assert.equal(built.executable.loaded.length, 19);
    for (const row of raw.rows.filter((row) => row.arm === arm)) {
      const replay = await fixture.runCase(built.api, row.spec); verifyObservation(replay, arm);
      equal(normalised(replay), normalised(row), `Complete replay: ${arm}/${row.id}`);
    }
  }
  const header = ["arm", "recipe", "policy", "shape", "payload", "fanout", "replicate",
    ...["exercise", "all"].flatMap((phase) => metricsKeys.map((key) => `${phase}.${key}`)),
    ...phases.flatMap((phase) => ["persistentGets", "clones", "cloneBytes", "events"].map((key) => `${phase}.${key}`))];
  const expectedCsv = [header, ...raw.rows.map((row) => [row.arm, row.spec.recipe, row.spec.policy, row.spec.shape, row.spec.payload, row.spec.fanout, row.spec.replicate,
    ...["exercise", "all"].flatMap((phase) => metricsKeys.map((key) => row.work[phase][key])),
    ...phases.flatMap((phase) => ["persistentGets", "clones", "cloneBytes", "events"].map((key) => row.work[phase][key]))])].map((cells) => cells.join(",")).join("\n") + "\n";
  const csvDerivative = raw.derivatives.find((entry) => entry.path.endsWith(".csv"));
  assert.ok(csvDerivative); equal((await readFile(path.join(path.dirname(filename), csvDerivative.path))).toString(), expectedCsv, "Every CSV cell");
  const summary = [...mainRecipes, ...safety].map((recipe) => ({ recipe, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const rows = raw.rows.filter((row) => row.spec.recipe === recipe && row.arm === arm);
    const sum = (phase) => Object.fromEntries(metricsKeys.map((key) => [key, rows.reduce((sum, row) => sum + row.work[phase][key], 0)]));
    return [arm, { trials: rows.length, all: sum("all"), phases: Object.fromEntries(phases.map((phase) => [phase, sum(phase)])) }];
  })) }));
  equal(raw.summary, summary);
  const graphDerivative = raw.derivatives.find((entry) => entry.path.endsWith("-persistent-gets.svg"));
  assert.ok(graphDerivative); const svg = (await readFile(path.join(path.dirname(filename), graphDerivative.path))).toString();
  const bars = [...svg.matchAll(/<rect data-recipe="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="300" y="(\d+)" width="([\d.]+)" height="10" fill="([^"]+)"\/>/g)];
  assert.equal(bars.length, 24);
  const maximum = Math.max(...summary.flatMap((item) => ["baseline", "candidate"].map((arm) => item[arm].phases.exercise.persistentGets)));
  for (const [index, item] of summary.entries()) for (const [n, arm] of ["baseline", "candidate"].entries()) {
    const bar = bars[index * 2 + n], count = item[arm].phases.exercise.persistentGets;
    equal(bar.slice(1), [item.recipe, arm, String(count), String(80 + index * 45 + n * 13), (count / maximum * 500).toFixed(2), n ? "#24834b" : "#4267a4"]);
  }
  for (const derivative of raw.derivatives) assert.equal(sha(await readFile(path.join(path.dirname(filename), derivative.path))), derivative.sha256);
  const nativeObservations = [], nativeAttachments = [], nativeSummary = [];
  if (nativeFilename) {
    const nativeBody = await readFile(nativeFilename), native = JSON.parse(nativeBody);
    assert.ok(nativeBody.length <= protocol.limits.maximumNativeBytes);
    assert.equal(native.stats.expected, 216); assert.equal(native.stats.unexpected, 0); assert.equal(native.stats.flaky, 0); assert.equal(native.stats.skipped, 0);
    function walk(suites) {
      for (const suite of suites) {
        for (const spec of suite.specs ?? []) for (const test of spec.tests) {
          assert.equal(test.results.length, 1); const result = test.results[0]; assert.equal(result.status, "passed"); assert.equal(result.retry, 0);
          for (const attachment of result.attachments.filter((entry) => entry.name.startsWith("persistent-read-"))) {
            assert.ok(attachment.body); const body = Buffer.from(attachment.body, "base64"), entry = JSON.parse(body);
            assert.ok(["baseline", "candidate"].includes(entry.arm)); const executable = raw.executables[entry.arm];
            assert.equal(entry.sourceCommit, entry.arm === "baseline" ? raw.baseline : raw.sourceCommit); assert.equal(entry.executableSha256, executable.sha256);
            assert.equal(entry.observation.backend, "indexeddb"); assert.equal(entry.webLocks, true); verifyObservation(entry.observation, entry.arm);
            assert.equal(spec.title, entry.observation.id);
            const node = raw.rows.find((row) => row.id === entry.observation.id && row.arm === entry.arm); assert.ok(node);
            equal(semantics(entry.observation), semantics(node), `${test.projectName}/${entry.observation.id}: Node semantic/state correspondence`);
            nativeObservations.push({ engine: test.projectName, ...entry });
            nativeAttachments.push({ engine: test.projectName, case: spec.title, arm: entry.arm, bytes: body.length, sha256: sha(body) });
          }
        }
        walk(suite.suites ?? []);
      }
    }
    walk(native.suites); assert.equal(nativeObservations.length, 432);
    const selected = specifications().filter((spec) => spec.payload === "multibyte" && spec.replicate === 0);
    for (const engine of ["chromium", "firefox", "webkit"]) {
      const versions = new Set(nativeObservations.filter((item) => item.engine === engine).map((item) => item.browserVersion)); assert.equal(versions.size, 1);
      for (const spec of selected) {
        const pair = {};
        for (const arm of ["baseline", "candidate"]) { const found = nativeObservations.filter((item) => item.engine === engine && item.arm === arm && item.observation.id === caseId(spec)); assert.equal(found.length, 1); pair[arm] = found[0].observation; }
        if (isControl(spec)) equal(normalised(pair.baseline), normalised(pair.candidate), `${engine}: complete native control`);
      }
      nativeSummary.push({ engine, version: [...versions][0], pairs: selected.length, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
        const rows = nativeObservations.filter((item) => item.engine === engine && item.arm === arm).map((item) => item.observation);
        return [arm, Object.fromEntries(["exercise", "all"].map((phase) => [phase, Object.fromEntries(metricsKeys.map((key) => [key, rows.reduce((sum, row) => sum + row.work[phase][key], 0)]))]))];
      })) });
    }
    if (graphOutput) {
      try { await access(graphOutput); throw new Error("Native graph already exists"); } catch (error) { if (error.code !== "ENOENT") throw error; }
      await writeFile(graphOutput, nativeGraph(nativeObservations), { flag: "wx" });
    }
    const graphFilename = graphOutput ?? nativeFilename.replace(/\.json$/, "-work.svg");
    const nativeSvg = (await readFile(graphFilename)).toString();
    const nativeBars = [...nativeSvg.matchAll(/<rect data-engine="([^"]+)" data-metric="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="300" y="(\d+)" width="([\d.]+)" height="10" fill="([^"]+)"\/>/g)];
    assert.equal(nativeBars.length, 12);
    const maximum = Math.max(...nativeSummary.flatMap((item) => ["objectStoreGets", "decryptions"].flatMap((key) => ["baseline", "candidate"].map((arm) => item[arm].exercise[key]))));
    for (const [e, item] of nativeSummary.entries()) for (const [m, metric] of ["objectStoreGets", "decryptions"].entries()) {
      for (const [a, arm] of ["baseline", "candidate"].entries()) {
        const count = item[arm].exercise[metric], bar = nativeBars[e * 4 + m * 2 + a];
        equal(bar.slice(1), [item.engine, metric, arm, String(count), String(80 + e * 120 + m * 45 + a * 13), (count / maximum * 500).toFixed(2), a ? "#24834b" : "#4267a4"], "Every native SVG bar");
      }
    }
    console.log(JSON.stringify({ nativeVerified: true, tests: 216, observations: 432, controls: 168, nativeSha256: sha(nativeBody), nativeSummary, nativeAttachments }));
  }
  console.log(JSON.stringify({ verified: true, rows: 528, completeReplays: 528, controls: 200, frozenInputs: raw.source.length, originalRawSha256: sha(body), clones: raw.rows.reduce((sum, row) => sum + row.clones.length, 0), preparation }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
