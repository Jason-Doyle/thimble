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
const equal = (actual, expected, message = "JSON equality") => assert.equal(sha(canonical(actual)), sha(canonical(expected)), message);
const copy = (value) => JSON.parse(JSON.stringify(value));
const recipes = ["publication-gap", "remote-overlap", "sequential-cold", "warm-hit", "different-keys", "different-clients", "remote-failure-retry", "logout-during-fill"];
const paths = ["snapshot-point", "trie-point", "index-covered"];
const controls = new Set(["sequential-cold", "warm-hit", "different-keys", "different-clients", "remote-failure-retry"]);
const phases = ["setup", "exercise", "ownership", "cleanup"];
const caseId = (spec) => [spec.recipe, spec.path, spec.payload, spec.fanout, spec.replicate].join("/");
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const git = (...args) => execFileSync("git", ["--no-pager", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
function specifications() {
  const result = [];
  for (const recipe of recipes) for (const path of paths) for (const payload of ["ascii", "multibyte"]) {
    for (const fanout of [2, 8]) for (const replicate of [0, 1]) result.push({ recipe, path, payload, fanout, replicate });
  }
  return result;
}
function referenceFixtures(spec) {
  const count = ["different-keys", "different-clients"].includes(spec.recipe) ? spec.fanout : 1;
  return Array.from({ length: count }, (_, owner) => {
    const collection = spec.recipe === "different-keys" ? `notes${owner}` : "notes";
    const document = { id: "record", kind: "kept", label: { text: spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea", detail: { count: owner + 1 } } };
    const object = (key, value) => ({ key, etag: `p20:${key}`, value });
    const prefix = `${spec.path === "trie-point" ? "content-trie" : "content-snapshot"}/${collection}`;
    const headKey = `${prefix}/HEAD.json`;
    let targetKey, target, head, ancestors = [], targetEncoded;
    if (spec.path === "trie-point") {
      const digest = createHash("sha256").update("record").digest("hex");
      targetKey = `${prefix}/nodes/${"c".repeat(64)}.json`;
      target = { kind: "leaf", documents: { record: document } };
      head = { revision: 1, rootHash: "a".repeat(64) };
      ancestors = [
        object(`${prefix}/nodes/${"a".repeat(64)}.json`, { kind: "root", children: { [digest[0]]: "b".repeat(64) } }),
        object(`${prefix}/nodes/${"b".repeat(64)}.json`, { kind: "branch", children: { [digest[1]]: "c".repeat(64) } }),
      ];
    } else if (spec.path === "index-covered") {
      targetKey = `${prefix}/indexes/by-kind/${"e".repeat(64)}.json`;
      target = {
        version: 1, definition: { name: "by-kind", fields: ["kind"], mode: "equality", include: ["label"] },
        entries: [{ values: ["kept"], ids: ["record"] }], projections: { record: document },
      };
      targetEncoded = canonical(target);
      head = { revision: 1, snapshotHash: "d".repeat(64), indexes: { "by-kind": { hash: "e".repeat(64), entries: 1, decodedBytes: Buffer.byteLength(targetEncoded) } } };
    } else {
      targetKey = `${prefix}/snapshots/${"d".repeat(64)}.json`;
      target = { documents: { record: document } };
      head = { revision: 1, snapshotHash: "d".repeat(64) };
    }
    return { owner, collection, document, headKey, targetKey, targetEncoded: targetEncoded ?? JSON.stringify(target), objects: [object(headKey, head), ...ancestors, object(targetKey, target)] };
  });
}
const resultFor = (spec, fixture) => spec.path === "index-covered" ? {
  documents: [{ id: "record", label: fixture.document.label }], plan: "index", indexName: "by-kind", scannedDocuments: 1,
} : fixture.document;
export function expectedOutcomes(spec) {
  const fixtures = referenceFixtures(spec), result = [];
  for (let caller = 0; caller < spec.fanout; caller++) {
    const owner = fixtures.length === 1 ? 0 : caller, common = { caller, owner, round: 0 };
    result.push(spec.recipe === "logout-during-fill" ? {
      ...common, status: "rejected", error: { name: "Error", message: "ThimbleDB client is logged out", status: null },
    } : spec.recipe === "remote-failure-retry" ? {
      ...common, status: "rejected", error: { name: "HttpObjectReadError", message: `Object read failed with 503 for ${fixtures[0].targetKey}`, status: 503 },
    } : { ...common, status: "fulfilled", value: resultFor(spec, fixtures[owner]) });
  }
  if (spec.recipe === "remote-failure-retry") result.push({
    caller: spec.replicate ? spec.fanout - 1 : 0, owner: 0, round: 1, status: "fulfilled", value: resultFor(spec, fixtures[0]),
  });
  return result;
}
function primary(spec, arm) {
  const n = spec.fanout;
  return {
    "publication-gap": arm === "baseline" ? [n, n] : [1, 1],
    "remote-overlap": arm === "baseline" ? [1, n] : [1, 1],
    "sequential-cold": [n, n], "warm-hit": [0, 0],
    "different-keys": [n, n], "different-clients": [n, n],
    "remote-failure-retry": [2, 1], "logout-during-fill": arm === "baseline" ? [n, 0] : [1, 0],
  }[spec.recipe];
}
function counts(events) {
  return {
    remoteAttempts: events.filter((event) => event.op === "remote-request").length,
    publications: events.filter((event) => event.op === "cache-set-done").length,
    persistentSets: events.filter((event) => event.op === "persistent-set").length,
    delegateCalls: events.filter((event) => event.op.startsWith("persistent-")).length,
    cacheGets: events.filter((event) => event.op === "cache-get").length,
  };
}
export function normalised(row) {
  const { arm, expected, ...observation } = row;
  return {
    ...observation,
    events: row.events.map(({ sequence, ...event }) => event).map(canonical).sort(),
    clones: row.clones.map(canonical).sort(),
  };
}
export function verifyObservation(row, arm) {
  assert.ok(["baseline", "candidate"].includes(arm));
  const spec = row.spec, id = caseId(spec), fixtures = referenceFixtures(spec);
  assert.ok(specifications().some((candidate) => canonical(candidate) === canonical(spec)), `${id}: specification`);
  assert.equal(row.id, id);
  equal(row.fixtures, fixtures, `${id}: independently reconstructed pages and keys`);
  assert.equal(row.fatal, null, `${id}: fatal ${JSON.stringify(row.fatal)}`);
  assert.ok(["native", "model"].includes(row.lockProvider));
  equal(row.outcomes, expectedOutcomes(spec), `${id}: documents, plans and errors`);
  if (row.expected) equal(row.expected, expectedOutcomes(spec), `${id}: recorded reference`);
  assert.equal(row.inputsUnchanged, true);
  equal(row.cleanup, { empty: true, restored: true });
  const probes = expectedOutcomes(spec).filter((outcome) => outcome.status === "fulfilled").sort((a, b) => a.caller - b.caller).map((outcome) => {
    const mutated = copy(outcome.value);
    (spec.path === "index-covered" ? mutated.documents[0] : mutated).label.detail.count += 100;
    return { caller: outcome.caller, owner: outcome.owner, before: outcome.value, mutated, requery: outcome.value };
  });
  equal(row.ownership, { detached: true, probes }, `${id}: caller/cache ownership probes`);
  const clock = Date.UTC(2026, 11, 4) + spec.replicate;
  const clientCount = spec.recipe === "different-clients" ? spec.fanout : 1;
  const memory = Array.from({ length: clientCount }, () => new Map()), persistent = memory.map(() => new Map());
  const forOwner = (owner) => spec.recipe === "different-clients" ? [fixtures[owner]] : fixtures;
  const objectFor = (owner, key) => forOwner(owner).flatMap((fixture) => fixture.objects).find((object) => object.key === key);
  const cacheEntry = (owner, key) => {
    const object = objectFor(owner, key); assert.ok(object, `${id}: unexpected key ${key}`);
    return { ...object, cachedAt: clock, checkedAt: clock, immutable: !forOwner(owner).some((fixture) => fixture.headKey === key) };
  };
  const cloneInputs = new Set();
  function allow(value) {
    cloneInputs.add(canonical(value));
    if (value !== null && typeof value === "object") for (const child of Object.values(value)) allow(child);
  }
  for (const fixture of fixtures) {
    allow(fixture); allow(resultFor(spec, fixture));
    for (const object of fixture.objects) allow(cacheEntry(spec.recipe === "different-clients" ? fixture.owner : 0, object.key));
  }
  let lastPhase = 0;
  for (const clone of row.clones) {
    assert.ok(phases.includes(clone.phase));
    assert.equal(clone.input.type, "json");
    assert.ok(cloneInputs.has(canonical(clone.input.value)), `${id}: clone input is not fixture/cache/result data`);
    equal(clone.output, clone.input, `${id}: structuredClone payload`);
    assert.ok(!("error" in clone));
    equal(Object.keys(clone).sort(), ["input", "output", "phase"]);
  }
  const lockNames = new Set([
    ...Array.from({ length: clientCount }, (_, owner) => `thimbledb:lifecycle:p20:${id}:${owner}`),
    ...fixtures.map((fixture) => `thimbledb:${fixture.headKey}`),
  ]);
  const pendingLocks = new Map(), activeLocks = new Set(), driverLocks = new Set(), remotePending = new Map(), publicationPending = new Map();
  const schemas = {
    "lock-request": ["key"], "lock-enter": ["key"], "lock-exit": ["key"],
    "driver-lock-held": ["key"], "driver-lock-released": ["key"],
    "cache-get": ["owner", "key", "value"], "cache-set": ["owner", "entry"], "cache-set-done": ["owner", "key"],
    "cache-delete": ["owner", "key"], "cache-destroy": ["owner"],
    "persistent-get": ["owner", "key", "value"], "persistent-set": ["owner", "entry"],
    "persistent-delete": ["owner", "key"], "persistent-clear": ["owner"], "persistent-destroy": ["owner"],
    "remote-request": ["owner", "key", "ifNoneMatch"], "remote-result": ["owner", "key", "response"], "remote-error": ["owner", "key", "error"],
  };
  const change = (map, key, delta) => { const count = (map.get(key) ?? 0) + delta; assert.ok(count >= 0, `${id}: unbalanced ${key}`); map.set(key, count); };
  for (const [sequence, event] of row.events.entries()) {
    assert.equal(event.sequence, sequence);
    const phaseIndex = phases.indexOf(event.phase);
    assert.ok(phaseIndex >= lastPhase, `${id}: phase order`); lastPhase = phaseIndex;
    const schema = schemas[event.op]; assert.ok(schema, `${id}: unknown operation ${event.op}`);
    equal(Object.keys(event).sort(), ["sequence", "phase", "op", ...schema].sort(), `${id}: event schema`);
    if (schema.includes("owner")) assert.ok(Number.isInteger(event.owner) && event.owner >= 0 && event.owner < clientCount);
    const owner = event.owner, key = event.key, slot = `${owner}:${key}`;
    if (event.op.startsWith("lock-") || event.op.startsWith("driver-")) {
      assert.ok(lockNames.has(key));
      if (event.op === "lock-request") change(pendingLocks, key, 1);
      if (event.op === "lock-enter") {
        change(pendingLocks, key, -1); assert.ok(!activeLocks.has(key) && !driverLocks.has(key)); activeLocks.add(key);
      }
      if (event.op === "lock-exit") { assert.ok(activeLocks.delete(key)); }
      if (event.op === "driver-lock-held") {
        assert.ok(["publication-gap", "logout-during-fill"].includes(spec.recipe) && event.phase === "exercise");
        assert.ok(!activeLocks.has(key) && !driverLocks.has(key)); driverLocks.add(key);
      }
      if (event.op === "driver-lock-released") assert.ok(driverLocks.delete(key));
    } else if (event.op === "cache-set" || event.op === "persistent-set") {
      equal(event.entry, cacheEntry(owner, event.entry.key), `${id}: published entry and metadata`);
      assert.ok(["setup", "exercise"].includes(event.phase));
      if (event.phase === "exercise") assert.ok(forOwner(owner).some((fixture) => fixture.targetKey === event.entry.key));
      if (event.op === "cache-set") { memory[owner].set(event.entry.key, event.entry); change(publicationPending, `${owner}:${event.entry.key}`, 1); }
      else persistent[owner].set(event.entry.key, event.entry);
    } else if (event.op === "cache-set-done") {
      change(publicationPending, slot, -1); equal(memory[owner].get(key), cacheEntry(owner, key));
    } else if (event.op === "cache-get" || event.op === "persistent-get") {
      objectFor(owner, key) ?? assert.fail(`${id}: unknown lookup ${key}`);
      equal(event.value, (event.op === "cache-get" ? memory : persistent)[owner].get(key) ?? null, `${id}: lookup payload`);
    } else if (event.op === "cache-delete" || event.op === "persistent-delete") {
      assert.ok(spec.recipe === "sequential-cold" && event.phase === "exercise");
      assert.equal(key, fixtures[0].targetKey);
      (event.op === "cache-delete" ? memory : persistent)[owner].delete(key);
    } else if (event.op === "cache-destroy" || event.op === "persistent-destroy") {
      assert.ok(event.phase === "cleanup" || spec.recipe === "logout-during-fill" && event.phase === "exercise");
      (event.op === "cache-destroy" ? memory : persistent)[owner].clear();
    } else if (event.op.startsWith("remote-")) {
      assert.equal(event.phase, "exercise");
      assert.ok(forOwner(owner).some((fixture) => fixture.targetKey === key), `${id}: only the target may be fetched`);
      if (event.op === "remote-request") { assert.equal(event.ifNoneMatch, null); change(remotePending, slot, 1); }
      else {
        change(remotePending, slot, -1);
        if (event.op === "remote-result") {
          const object = objectFor(owner, key);
          equal(event.response, { status: "found", ...object, bytes: bytes(object.value) }, `${id}: remote payload`);
        } else {
          assert.equal(spec.recipe, "remote-failure-retry");
          equal(event.error, { name: "HttpObjectReadError", message: `Object read failed with 503 for ${key}`, status: 503 });
        }
      }
    } else assert.fail(`${id}: unexpected ${event.op}`);
  }
  assert.ok([...pendingLocks.values(), ...remotePending.values(), ...publicationPending.values()].every((count) => count === 0));
  assert.equal(activeLocks.size + driverLocks.size, 0);
  assert.ok(memory.every((store) => store.size === 0) && persistent.every((store) => store.size === 0));
  equal(row.work, { exercise: counts(row.events.filter((event) => event.phase === "exercise")), all: counts(row.events) });
  const [remoteAttempts, publications] = primary(spec, arm);
  equal([row.work.exercise.remoteAttempts, row.work.exercise.publications, row.work.exercise.persistentSets], [remoteAttempts, publications, publications], `${id}: ${arm} prospective work contract`);
  const seedCount = fixtures.reduce((sum, fixture) => sum + fixture.objects.length - (spec.recipe === "warm-hit" ? 0 : 1), 0);
  assert.equal(row.events.filter((event) => event.op === "cache-set" && event.phase === "setup").length, seedCount);
  assert.equal(row.events.filter((event) => event.op === "persistent-set" && event.phase === "setup").length, seedCount);
  assert.equal(row.events.filter((event) => event.op === "remote-error").length, spec.recipe === "remote-failure-retry" ? 1 : 0);
  assert.equal(row.events.filter((event) => event.op === "cache-delete").length, spec.recipe === "sequential-cold" ? spec.fanout : 0);
  assert.equal(row.metrics.length, clientCount);
  for (let owner = 0; owner < clientCount; owner++) {
    const events = row.events.filter((event) => event.owner === owner && event.phase !== "cleanup");
    const entries = new Map();
    for (const event of events) {
      if (event.op === "cache-set") entries.set(event.entry.key, event.entry);
      if (event.op === "cache-delete") entries.delete(event.key);
      if (event.op === "cache-destroy") entries.clear();
    }
    equal(row.metrics[owner], {
      remoteReads: events.filter((event) => event.op === "remote-request").length,
      remoteBytes: events.filter((event) => event.op === "remote-result").reduce((sum, event) => sum + event.response.bytes, 0),
      bundleReads: 0, bundleBytes: 0, bundleFallbacks: 0, notModified: 0, missing: 0, offlineFallbacks: 0,
      cache: {
        policy: "content", memoryHits: events.filter((event) => event.op === "cache-get" && event.value !== null).length,
        indexedDbHits: 0, misses: events.filter((event) => event.op === "cache-get" && event.value === null).length,
        writes: events.filter((event) => event.op === "cache-set").length,
        memoryEntries: entries.size, memoryBytes: [...entries.values()].reduce((sum, entry) => sum + bytes(entry.value) + entry.key.length + entry.etag.length + 48, 0),
        evictions: 0, persistentErrors: 0, persistentAvailable: true,
        persistentEvictions: 0, persistentQuotaRetries: 0, persistentQuotaRecoveries: 0, persistentSkippedWrites: 0,
      },
    }, `${id}: public metrics`);
  }
  return true;
}

function expectedSummary(rows) {
  const cost = (selected, phase) => {
    const events = selected.flatMap((row) => row.events.filter((event) => !phase || event.phase === phase));
    return { ...counts(events), events: events.length, clones: selected.reduce((sum, row) => sum + row.clones.filter((clone) => !phase || clone.phase === phase).length, 0) };
  };
  return recipes.map((recipe) => ({ recipe, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
    const selected = rows.filter((row) => row.arm === arm && row.spec.recipe === recipe);
    return [arm, { trials: selected.length, all: cost(selected), phases: Object.fromEntries(phases.map((phase) => [phase, cost(selected, phase)])) }];
  })) }));
}
export async function verifyCapture(filename) {
  const body = await readFile(filename), raw = JSON.parse(body);
  const protocolBody = normal(await readFile(path.join(here, "protocol.json"))), protocol = JSON.parse(protocolBody);
  assert.ok(body.byteLength <= protocol.limits.maximumRawBytes);
  assert.equal(raw.protocolSha256, sha(protocolBody));
  assert.equal(raw.baseline, protocol.baseline);
  assert.equal(raw.complete, true); assert.equal(raw.fatal, null);
  assert.ok(Object.values(raw.gates).every((value) => value === true));
  assert.match(raw.sourceCommit, /^[a-f0-9]{40}$/);
  equal(normal(git("diff", "--name-only", raw.baseline, raw.sourceCommit, "--", "src")).trim().split("\n"), ["src/browser/client.ts"]);
  const expectedInputs = [...new Set([
    ...normal(git("ls-tree", "-r", "--name-only", raw.sourceCommit, "--", "src", "package.json", "package-lock.json")).trim().split("\n"),
    ...["protocol.json", ".gitattributes", "fixtures.ts", "run.mjs", "verify.mjs", "baseline-vitest.config.ts", "tsconfig.json"].map((file) => `benchmarks/immutable-fill-coalescing/${file}`),
    ".gitattributes", "tests/browser-immutable-fills.test.ts", "tests/browser-read-ownership.test.ts", "tests/e2e/immutable-fills.spec.ts", "vitest.config.ts", "playwright.config.ts", "tsconfig.json",
  ])].sort();
  equal(raw.source.map((input) => input.path), expectedInputs);
  for (const input of raw.source) {
    assert.equal(sha(normal(git("show", `${raw.sourceCommit}:${input.path}`))), input.sha256, input.path);
    assert.equal(sha(normal(await readFile(path.join(root, ...input.path.split("/"))))), input.sha256, `Current frozen input: ${input.path}`);
  }
  const require = createRequire(path.join(root, "package.json")), esbuild = require("esbuild");
  assert.equal(esbuild.version, raw.environment.esbuild);
  const apis = {};
  for (const arm of ["baseline", "candidate"]) {
    const revision = arm === "baseline" ? raw.baseline : raw.sourceCommit, loaded = new Map();
    const rebuilt = await esbuild.build({
      absWorkingDir: root,
      stdin: { contents: 'export * from "./src/index.ts";', resolveDir: root, sourcefile: "p20-public-entry.ts", loader: "ts" },
      bundle: true, platform: "browser", format: "esm", target: "es2022", write: false,
      plugins: [{ name: "independent-exact-git-rebuild", setup(build) {
        build.onLoad({ filter: /\.ts$/ }, ({ path: filename }) => {
          const relative = path.relative(root, filename).replaceAll("\\", "/");
          assert.ok(relative.startsWith("src/"));
          const contents = normal(git("show", `${revision}:${relative}`)); loaded.set(relative, sha(contents));
          return { contents, loader: "ts" };
        });
      } }],
    });
    const retained = raw.executables[arm], code = rebuilt.outputFiles[0].text;
    assert.equal(sha(retained.code), retained.sha256);
    assert.equal(sha(code), retained.sha256, `${arm}: exact-Git executable rebuild`);
    equal(retained.loaded, [...loaded].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })));
    assert.equal(loaded.size, 19);
    apis[arm] = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  }
  const specs = specifications();
  assert.equal(raw.rows.length, 384); assert.equal(raw.pairs.length, 192);
  const { runCase } = await import("./fixtures.ts");
  let controlPairs = 0;
  for (const [index, spec] of specs.entries()) {
    const pair = raw.rows.slice(index * 2, index * 2 + 2);
    equal(pair.map((row) => row.arm), index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]);
    for (const row of pair) {
      equal(row.spec, spec);
      verifyObservation(row, row.arm);
      const replay = await runCase(apis[row.arm], spec);
      verifyObservation(replay, row.arm);
      equal(normalised(replay), normalised(row), `${row.arm}/${row.id}: complete normalised executable replay`);
    }
    const before = pair.find((row) => row.arm === "baseline"), after = pair.find((row) => row.arm === "candidate");
    const control = controls.has(spec.recipe);
    if (control) { equal(normalised(before), normalised(after), `${caseId(spec)}: complete control multiset`); controlPairs++; }
    equal(raw.pairs[index], { id: caseId(spec), control, controlWorkEqual: control ? true : null });
  }
  assert.equal(controlPairs, 120);
  equal(raw.summary, expectedSummary(raw.rows), "All phase and whole-fixture costs");
  const stem = filename.slice(0, -5);
  equal(raw.derivatives.map((item) => item.path), ["-trials.csv", "-remote-attempts.svg", "-publications.svg"].map((suffix) => path.basename(`${stem}${suffix}`)));
  for (const derivative of raw.derivatives) assert.equal(sha(await readFile(path.join(path.dirname(filename), derivative.path))), derivative.sha256);
  const csv = normal(await readFile(`${stem}-trials.csv`)).trimEnd().split("\n").map((line) => line.split(","));
  const header = ["arm", "recipe", "path", "payload", "fanout", "replicate",
    ...["exercise", "all"].flatMap((phase) => ["remoteAttempts", "publications", "persistentSets", "delegateCalls", "cacheGets"].map((key) => `${phase}.${key}`)),
    ...phases.flatMap((phase) => [`${phase}.events`, `${phase}.clones`])];
  equal(csv[0], header); assert.equal(csv.length, 385);
  for (const [index, row] of raw.rows.entries()) equal(csv[index + 1], [
    row.arm, row.spec.recipe, row.spec.path, row.spec.payload, row.spec.fanout, row.spec.replicate,
    ...["exercise", "all"].flatMap((phase) => ["remoteAttempts", "publications", "persistentSets", "delegateCalls", "cacheGets"].map((key) => row.work[phase][key])),
    ...phases.flatMap((phase) => [row.events.filter((event) => event.phase === phase).length, row.clones.filter((clone) => clone.phase === phase).length]),
  ].map(String));
  for (const [suffix, metric] of [["remote-attempts", "remoteAttempts"], ["publications", "publications"]]) {
    const svg = normal(await readFile(`${stem}-${suffix}.svg`));
    const bars = [...svg.matchAll(/<rect data-recipe="([^"]+)" data-arm="([^"]+)" data-count="(\d+)" x="300" y="(\d+)" width="([\d.]+)" height="10" fill="([^"]+)"\/>/g)];
    assert.equal(bars.length, 16);
    const maximum = Math.max(...raw.summary.flatMap((entry) => ["baseline", "candidate"].map((arm) => entry[arm].phases.exercise[metric])));
    for (const [index, bar] of bars.entries()) {
      const recipe = recipes[Math.floor(index / 2)], arm = index % 2 ? "candidate" : "baseline";
      const total = raw.rows.filter((row) => row.arm === arm && row.spec.recipe === recipe).reduce((sum, row) => sum + row.work.exercise[metric], 0);
      equal(bar.slice(1), [recipe, arm, total, 80 + Math.floor(index / 2) * 54 + index % 2 * 13, (total / maximum * 500).toFixed(2), index % 2 ? "#24834b" : "#4267a4"].map(String));
    }
  }
  return { verified: true, rows: 384, executableReplays: 384, controls: controlPairs, sourceInputs: raw.source.length, modulesPerArm: 19, rawBytes: body.byteLength, clones: raw.rows.reduce((sum, row) => sum + row.clones.length, 0) };
}

export async function verifyNative(rawFilename, nativeFilename) {
  const raw = JSON.parse(await readFile(rawFilename)), report = JSON.parse(await readFile(nativeFilename));
  const specs = specifications().filter((spec) => spec.payload === "multibyte" && spec.replicate === 0);
  equal(report.errors, []);
  equal([report.stats.expected, report.stats.unexpected, report.stats.flaky, report.stats.skipped], [144, 0, 0, 0]);
  function collect(suites) { return suites.flatMap((suite) => [...(suite.specs ?? []).flatMap((spec) => spec.tests.map((test) => ({ spec, test }))), ...collect(suite.suites ?? [])]); }
  const tests = collect(report.suites);
  assert.equal(tests.length, 144);
  const seen = new Set(), observations = [], versions = {};
  for (const { spec, test } of tests) {
    const engine = test.projectName;
    assert.ok(["chromium", "firefox", "webkit"].includes(engine));
    assert.equal(test.expectedStatus, "passed"); assert.equal(test.status, "expected");
    assert.equal(test.results.length, 1);
    const result = test.results[0];
    assert.equal(result.retry, 0); assert.equal(result.status, "passed");
    const index = specs.findIndex((candidate) => caseId(candidate) === spec.title);
    assert.ok(index >= 0); assert.ok(!seen.has(`${engine}:${spec.title}`)); seen.add(`${engine}:${spec.title}`);
    const attachments = result.attachments.filter((attachment) => attachment.name.startsWith("immutable-fill-"));
    equal(attachments.map((attachment) => attachment.name), (index % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]).map((arm) => `immutable-fill-${arm}`));
    for (const attachment of attachments) {
      assert.equal(attachment.contentType, "application/json");
      const body = attachment.body ? Buffer.from(attachment.body, "base64") : await readFile(attachment.path);
      const entry = JSON.parse(body), arm = attachment.name.slice("immutable-fill-".length), row = entry.observation;
      assert.equal(entry.arm, arm);
      assert.equal(entry.sourceCommit, arm === "baseline" ? raw.baseline : raw.sourceCommit);
      assert.equal(entry.executableSha256, raw.executables[arm].sha256);
      assert.equal(typeof entry.browserVersion, "string"); assert.ok(entry.browserVersion.length > 0);
      if (versions[engine]) assert.equal(versions[engine], entry.browserVersion);
      versions[engine] = entry.browserVersion;
      equal(row.spec, specs[index]); assert.equal(row.lockProvider, "native");
      verifyObservation(row, arm);
      const corresponding = raw.rows.find((candidate) => candidate.arm === arm && candidate.id === row.id);
      equal([row.fixtures, row.outcomes, row.ownership, row.inputsUnchanged, row.cleanup, row.metrics, row.work],
        [corresponding.fixtures, corresponding.outcomes, corresponding.ownership, corresponding.inputsUnchanged, corresponding.cleanup, corresponding.metrics, corresponding.work], `${engine}/${arm}/${row.id}: Node semantic/state correspondence`);
      observations.push({ engine, arm, ...row });
    }
  }
  assert.equal(observations.length, 288);
  let controlPairs = 0;
  for (const engine of ["chromium", "firefox", "webkit"]) for (const spec of specs.filter((spec) => controls.has(spec.recipe))) {
    const pair = observations.filter((row) => row.engine === engine && row.id === caseId(spec));
    equal(normalised(pair.find((row) => row.arm === "baseline")), normalised(pair.find((row) => row.arm === "candidate")), `${engine}/${caseId(spec)}: native complete control multiset`);
    controlPairs++;
  }
  return { verified: true, tests: 144, observations: 288, controls: controlPairs, versions, engines: ["chromium", "firefox", "webkit"].map((engine) => ({
    engine, ...Object.fromEntries(["baseline", "candidate"].map((arm) => {
      const selected = observations.filter((row) => row.engine === engine && row.arm === arm);
      return [arm, { trials: selected.length, exercise: counts(selected.flatMap((row) => row.events.filter((event) => event.phase === "exercise"))) }];
    })),
  })) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2], "Provide the raw capture filename");
  console.log(JSON.stringify(await verifyCapture(path.resolve(process.argv[2]))));
  if (process.argv[3]) console.log(JSON.stringify(await verifyNative(path.resolve(process.argv[2]), path.resolve(process.argv[3]))));
}
