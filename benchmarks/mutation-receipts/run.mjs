import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ThimbleClient } from "../../src/browser/client.ts";
import { MemoryObjectCache, TieredObjectCache } from "../../src/browser/cache.ts";
import {
  EnvelopeJsonObjectReader, HttpByteObjectReader, ScopedJsonObjectReader,
} from "../../src/browser/remote-reader.ts";
import { PreconditionFailedError } from "../../src/core.ts";
import { ContentAddressedTrieEngine } from "../../src/engines/content-trie.ts";
import { ImmutableSnapshotEngine } from "../../src/engines/immutable-snapshot.ts";
import { EnvelopeObjectStore } from "../../src/envelope-store.ts";
import { decodeEnvelope, encodeEnvelope, importAesGcmKey } from "../../src/envelope.ts";
import { createNodeAuthorityServer } from "../../src/server.ts";
import { snapshotHeadKey } from "../../src/snapshot-protocol.ts";
import { LocalObjectStore, MeteredObjectStore } from "../../src/stores.ts";
import { trieHeadKey } from "../../src/trie-protocol.ts";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const directory = path.dirname(fileURLToPath(import.meta.url));
const text = new TextEncoder();
const jsonBytes = (value) => text.encode(JSON.stringify(value));
const fromBytes = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
const digest = (value) => createHash("sha256").update(value).digest("hex");
const syntheticDigest = (value) =>
  createHmac("sha256", "p6-public-synthetic-fixture").update(value).digest("hex");
const protocol = JSON.parse(await readFile(path.join(directory, "protocol.json"), "utf8"));
const { values } = parseArgs({
  options: { output: { type: "string" }, "authority-child": { type: "boolean" } },
});
const output = values.output ? path.resolve(values.output) : null;

async function main() {
  const source = await sourceSnapshot();
  assert.equal(git(["merge-base", protocol.baselineCommit, "HEAD"]), protocol.baselineCommit);
  assert.equal(git(["diff", protocol.baselineCommit, "--", "src", "package.json", "package-lock.json"]), "");
  const workspace = await mkdtemp(path.join(os.tmpdir(), "thimble-receipts-"));
  const report = {
    schemaVersion: 1,
    measuredAt: new Date().toISOString(),
    baselineCommit: protocol.baselineCommit,
    gitHead: git(["rev-parse", "HEAD"]),
    protocolSha256: digest(await readFile(path.join(directory, "protocol.json"))),
    source,
    environment: {
      node: process.version, v8: process.versions.v8, openssl: process.versions.openssl,
      platform: process.platform, architecture: process.arch, sharedHost: true,
      nodeExecutableSha256: digest(await readFile(process.execPath)),
    },
    featureImplemented: false,
    method: {
      http: "Actual authority in a child Node process; browser client class in parent Node; encrypted local scopes; fresh memory-only reader caches.",
      loss: "Consume the authority's completed successful response, then throw before the browser client observes it.",
      storage: "Actual LocalObjectStore, EnvelopeObjectStore and both source engines; one process, owned temporary paths.",
      atomicProbe: "Capture an engine-prepared HEAD without publishing, stage a synthetic journal, then CAS a HEAD referencing both.",
      costs: "Actual encoder byte lengths and round trips; proposed metadata only, not an implemented receipt protocol.",
      timings: "Incidental diagnostics retained as raw observations; no latency or throughput inference.",
      identity: "Existing loopback-only development identity; no external identity provider.",
      sourceBytes: "Literal checkout bytes, including platform line endings; hashes are not cross-platform canonical hashes.",
    },
    observations: [],
    byteCosts: [],
    capacityModel: [],
    authorityDiagnostics: [],
    authorityProcesses: [],
    sourceUnchanged: false,
    workspaceRemoved: false,
    probePassed: false,
  };
  let failure;
  try {
    await httpObservations(workspace, report);
    for (const layout of protocol.layouts) {
      for (const operation of protocol.legacyHeadOperations) {
        await observe(report, "legacy-head", operation, layout,
          () => legacyHead(workspace, layout, operation));
      }
      for (const placement of protocol.nonAtomicSidecars) {
        await observe(report, "non-atomic-sidecar", placement, layout,
          () => nonAtomicSidecar(workspace, layout, placement));
      }
      for (const scenario of protocol.atomicPublicationScenarios) {
        await observe(report, "atomic-publication", scenario, layout,
          () => atomicPublication(workspace, layout, scenario));
      }
      await byteCosts(workspace, layout, report);
    }
    for (const capacity of protocol.costModel.capacityEntries) {
      for (const retentionSeconds of protocol.costModel.retentionSeconds) {
        for (const writesPerSecond of protocol.costModel.receiptWritesPerSecond) {
          const receiptsRequired = Math.ceil(writesPerSecond * retentionSeconds);
          report.capacityModel.push({
            capacity, retentionSeconds, writesPerSecond, receiptsRequired,
            fitsWithoutEarlyEviction: receiptsRequired <= capacity,
            maximumSustainedWritesPerSecond: capacity / retentionSeconds,
          });
        }
      }
    }
    assert.equal(report.observations.length, protocol.layouts.length * (
      protocol.httpScenarios.length + protocol.legacyHeadOperations.length +
      protocol.nonAtomicSidecars.length + protocol.atomicPublicationScenarios.length
    ));
    assert.equal(report.byteCosts.length, protocol.layouts.length * protocol.costModel.journalEntries.length);
    assert.equal(report.capacityModel.length, 18);
    assert.ok(report.observations.every((row) => row.status === "verified-observation"));
    assert.deepEqual(await sourceSnapshot(), source, "Source inputs changed during the probe");
    report.sourceUnchanged = true;
    report.probePassed = true;
  } catch (error) {
    failure = error;
    report.error = errorDetails(error, workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    report.workspaceRemoved = !(await exists(workspace));
  }
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({
    probePassed: report.probePassed, featureImplemented: false,
    observations: report.observations.length, byteRows: report.byteCosts.length,
    capacityRows: report.capacityModel.length, sourceUnchanged: report.sourceUnchanged,
    workspaceRemoved: report.workspaceRemoved, output: path.relative(root, output),
  }));
  if (failure) {
    console.error(JSON.stringify(report.error));
    process.exitCode = 1;
  }
}

async function httpObservations(workspace, report) {
  for (const name of Object.keys(process.env)) {
    if (/^(THIMBLE_|OIDC_|ENTRA_)/.test(name)) delete process.env[name];
  }
  const origin = "http://127.0.0.1:5173";
  const dataRoot = path.join(workspace, "authority", "data");
  Object.assign(process.env, {
    NODE_ENV: "test", THIMBLE_DEV_IDENTITY: "true", THIMBLE_PROVIDER: "local",
    THIMBLE_HOST: "127.0.0.1", THIMBLE_ALLOWED_ORIGIN: origin,
    THIMBLE_PREFIX: "receipt-design", THIMBLE_HEAD_TTL_MS: "0",
    THIMBLE_LOCAL_DATA_ROOT: dataRoot,
    THIMBLE_LOCAL_AUTH_ROOT: path.join(workspace, "authority", "auth"),
    THIMBLE_LOCAL_SECRET_ROOT: path.join(workspace, "authority", "secrets"),
  });
  const collection = (layout, scenario) => `${layout}_${scenario.replaceAll("-", "_")}`;
  const layouts = Object.fromEntries(protocol.httpScenarios.map((scenario) => [
    collection("snapshot", scenario), "snapshot",
  ]));
  const diagnostics = [];
  let authority;
  let base;
  let cookie;
  let config;
  let keys;
  let clientNumber = 0;
  try {
    await start();
    const login = await request("/api/auth/dev/session", {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(login.status, 200);
    const userId = (await login.json()).user.id;
    cookie = login.headers.get("set-cookie").split(";")[0];
    config = await json("/api/config");
    assert.equal(config.scope.encrypted, true);
    assert.ok(config.csrfToken && config.layoutGeneration);
    const grant = await json(config.scope.keyEndpoint);
    keys = new Map(await Promise.all(grant.keys.map(async (item) => [
      item.keyId, await importAesGcmKey(Buffer.from(item.key, "base64"), ["decrypt"]),
    ])));
    for (const layout of protocol.layouts) {
      for (const scenario of protocol.httpScenarios) {
        if (scenario === "authority-restart-and-retry" || scenario === "revoked-access-replay") continue;
        const name = collection(layout, scenario);
        const document = { id: "one", value: "original" };
        const control = {};
        await observe(report, "http", scenario, layout, async () => {
          if (scenario === "lost-write-and-exact-retry") {
            control.drop = true;
            await assert.rejects(write(name, document, control), injectedLoss);
            assert.equal(control.requests, 1, "The client must not automatically retry");
            assert.deepEqual(await read(name), document);
            assert.equal((await head(name)).revision, 1);
            const retry = await write(name, document, control);
            assert.equal(retry.revision, 2);
            return { lostStatus: control.lost.status, committedAfterLoss: true, retryRevision: 2, requests: control.requests };
          }
          if (scenario === "intervening-write-and-stale-retry") {
            control.drop = true;
            await assert.rejects(write(name, document, control), injectedLoss);
            await write(name, { ...document, value: "intervening" }, {}, "another-intent");
            assert.equal((await read(name)).value, "intervening");
            await write(name, document, control);
            assert.deepEqual(await read(name), document);
            assert.equal((await head(name)).revision, 3);
            return { lostStatus: control.lost.status, revision: 3, interveningValueOverwritten: true };
          }
          if (scenario === "changed-payload-same-key") {
            await write(name, document, control);
            const changed = await write(name, { ...document, value: "changed" }, control);
            assert.equal(changed.revision, 2);
            assert.equal((await read(name)).value, "changed");
            return { requests: control.requests, changedPayloadAccepted: true, revision: 2 };
          }
          if (scenario === "concurrent-duplicate-writes") {
            const replies = await Promise.all(Array.from(
              { length: protocol.concurrentDuplicateRequests }, () => write(name, document, control),
            ));
            const state = await head(name);
            assert.equal(state.revision, protocol.concurrentDuplicateRequests);
            assert.deepEqual(await read(name), document);
            return {
              requests: control.requests, committedRevisions: state.revision,
              replyRevisions: replies.map((reply) => reply.revision),
            };
          }
          if (scenario === "lost-batch-and-stale-retry") {
            const documents = [document, { id: "two", value: "batch" }];
            control.drop = true;
            await assert.rejects(batch(name, documents, control), injectedLoss);
            assert.deepEqual(await read(name, "two"), documents[1]);
            await write(name, { ...document, value: "intervening" }, {}, "another-intent");
            const retry = await batch(name, documents, control);
            assert.equal(retry.revision, 3);
            assert.deepEqual(await read(name), document);
            return { lostStatus: control.lost.status, revision: 3, interveningValueOverwritten: true };
          }
          if (scenario === "lost-delete-then-restore-and-retry") {
            await write(name, document);
            control.drop = true;
            await assert.rejects(withClient(control, (client) => client.delete(name, "one")), injectedLoss);
            assert.equal(await read(name), null);
            await withClient({}, (client) => client.restore(name, "one"), "restore-intent");
            assert.deepEqual(await read(name), document);
            await withClient(control, (client) => client.delete(name, "one"));
            assert.equal(await read(name), null);
            assert.equal((await head(name)).revision, 4);
            return { lostStatus: control.lost.status, revision: 4, interveningRestoreDeleted: true };
          }
          if (scenario === "lost-restore-and-exact-retry") {
            await write(name, document);
            await withClient({}, (client) => client.delete(name, "one"));
            control.drop = true;
            await assert.rejects(withClient(control, (client) => client.restore(name, "one")), injectedLoss);
            assert.deepEqual(await read(name), document);
            await assert.rejects(
              withClient(control, (client) => client.restore(name, "one")),
              /Mutation failed with 404|404.*document_not_restorable/,
            );
            assert.equal((await head(name)).revision, 3);
            return { lostStatus: control.lost.status, retryStatus: 404, revision: 3, originalRestoreCommitted: true };
          }
          const before = await fileHashes(dataRoot);
          const headers = mutationHeaders();
          headers["idempotency-key"] = JSON.stringify(syntheticDigest(name));
          if (scenario === "unsupported-receipt-route") {
            const response = await request(`/api/mutation-receipts/v1/${name}`, {
              method: "POST", headers, body: JSON.stringify(document),
            });
            assert.equal(response.status, 404);
            await response.text();
            assert.deepEqual(await fileHashes(dataRoot), before);
            return { statusCode: 404, dataUnchanged: true };
          }
          assert.equal(scenario, "unauthorised-scope");
          headers["x-thimble-scope"] = "user:00000000-0000-4000-8000-000000000000";
          const response = await request(`/api/collections/${name}/documents/one`, {
            method: "POST", headers, body: JSON.stringify(document),
          });
          assert.equal(response.status, 403);
          await response.text();
          assert.deepEqual(await fileHashes(dataRoot), before);
          return { statusCode: 403, dataUnchanged: true };
        });
      }
    }
    const lostRestarts = new Map();
    for (const layout of protocol.layouts) {
      const name = collection(layout, "authority-restart-and-retry");
      const control = { drop: true };
      await assert.rejects(write(name, { id: "one", value: "before-restart" }, control), injectedLoss);
      lostRestarts.set(layout, control);
    }
    await stop();
    await start();
    const refreshed = await json("/api/config");
    assert.equal(refreshed.scope.id, config.scope.id);
    assert.equal(refreshed.layoutGeneration, config.layoutGeneration);
    for (const layout of protocol.layouts) {
      await observe(report, "http", "authority-restart-and-retry", layout, async () => {
        const name = collection(layout, "authority-restart-and-retry");
        const document = { id: "one", value: "before-restart" };
        assert.deepEqual(await read(name), document);
        assert.equal((await head(name)).revision, 1);
        const result = await write(name, document, lostRestarts.get(layout));
        assert.equal(result.revision, 2);
        return { originalCommitSurvivedRestart: true, oldSessionSurvivedRestart: true, retryRevision: 2 };
      });
    }
    for (const layout of protocol.layouts) {
      const name = collection(layout, "revoked-access-replay");
      await write(name, { id: "one", value: "before-revocation" });
    }
    await json(`/api/admin/users/${userId}`, {
      method: "POST", headers: mutationHeaders(), body: '{"status":"disabled"}',
    });
    for (const layout of protocol.layouts) {
      await observe(report, "http", "revoked-access-replay", layout, async () => {
        const name = collection(layout, "revoked-access-replay");
        const before = await fileHashes(dataRoot);
        await assert.rejects(write(name, { id: "one", value: "before-revocation" }), /401/);
        assert.deepEqual(await fileHashes(dataRoot), before);
        return { statusCode: 401, dataUnchanged: true, revocationKind: "user disabled, existing session reused" };
      });
    }
  } finally {
    await stop();
    report.authorityDiagnostics = diagnostics;
  }

  async function start() {
    const child = fork(fileURLToPath(import.meta.url), ["--authority-child"], {
      cwd: root, execPath: process.execPath, execArgv: process.execArgv,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const record = { pid: child.pid, node: null, ready: false, exitCode: null, signal: null };
    report.authorityProcesses.push(record);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const closed = new Promise((resolve) => child.once("close", (code, signal) => {
      record.exitCode = code;
      record.signal = signal;
      resolve();
    }));
    authority = { child, closed, record };
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Authority startup timed out; owned PID ${child.pid}`)), 30_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => {
        clearTimeout(timer);
        if (!record.ready) reject(new Error(`Authority exited before readiness: ${stderr}`));
      });
      child.on("message", (message) => {
        if (message.type === "diagnostic") diagnostics.push(message.event);
        if (message.type === "ready") {
          clearTimeout(timer);
          record.ready = true;
          record.node = message.node;
          resolve(message);
        }
      });
    });
    assert.equal(ready.node, process.version);
    assert.equal(ready.pid, child.pid);
    base = ready.base;
    assert.equal(new URL(base).hostname, "127.0.0.1");
    const health = await request("/healthz");
    assert.equal(health.status, 200);
    await health.text();
  }

  async function stop() {
    if (!authority) return;
    const current = authority;
    authority = undefined;
    if (current.child.connected) current.child.send({ type: "stop" });
    let timer;
    try {
      await Promise.race([
        current.closed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Authority stop timed out; owned PID ${current.child.pid}`)), 15_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    assert.equal(current.record.exitCode, 0);
  }

  function request(target, init) {
    return fetch(new URL(target, base), { headers: cookie ? { cookie } : {}, ...init });
  }

  async function json(target, init) {
    const response = await request(target, init);
    const body = await response.text();
    assert.equal(response.status, 200, `${target}: ${body}`);
    return JSON.parse(body);
  }

  function mutationHeaders() {
    return {
      cookie, origin, "content-type": "application/json",
      "x-thimble-csrf": config.csrfToken,
      "x-thimble-scope": config.scope.id,
      "x-thimble-layout-generation": config.layoutGeneration,
    };
  }

  function transport(control = {}, intent = "same-intent") {
    return async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookie);
      headers.set("origin", origin);
      const target = new URL(input instanceof Request ? input.url : String(input), base);
      headers.set("idempotency-key", JSON.stringify(syntheticDigest(JSON.stringify([
        intent, init?.method ?? "GET", target.pathname,
      ]))));
      const mutation = ["POST", "DELETE"].includes(init?.method);
      if (mutation) control.requests = (control.requests ?? 0) + 1;
      const response = await fetch(input, { ...init, headers });
      if (mutation && control.drop) {
        control.drop = false;
        const body = await response.json();
        assert.equal(response.status, 200);
        control.lost = { status: response.status, revision: body.revision };
        throw new TypeError("Injected response loss after completed authority response");
      }
      return response;
    };
  }

  function reader() {
    return new ScopedJsonObjectReader(
      new EnvelopeJsonObjectReader(
        new HttpByteObjectReader(`${base}/api/objects`, transport(), base),
        (id) => keys.get(id) ?? null,
      ),
      config.scope.id,
    );
  }

  async function withClient(control, operation, intent) {
    const client = new ThimbleClient({
      reader: reader(), cache: new TieredObjectCache(new MemoryObjectCache(), false, "content"),
      headTtlMs: 0, writeBaseUrl: base, mutationBatchBaseUrl: `${base}/api/mutation-batches`,
      collectionLayouts: layouts, scopeId: config.scope.id,
      csrfToken: config.csrfToken, layoutGeneration: config.layoutGeneration,
      channelName: `p6-design-${++clientNumber}`, fetchImplementation: transport(control, intent),
    });
    try {
      return await operation(client);
    } finally {
      client.close();
    }
  }

  function write(name, document, control = {}, intent) {
    return withClient(control, (client) => client.write(name, document.id, document), intent);
  }

  function batch(name, documents, control) {
    return withClient(control, (client) => client.writeBatch(name, documents));
  }

  function read(name, id = "one") {
    return withClient({}, (client) => client.get(name, id));
  }

  async function head(name) {
    const object = await reader().get(layouts[name] === "snapshot" ? snapshotHeadKey(name) : trieHeadKey(name));
    assert.equal(object.status, "found");
    return object.value;
  }
}

class HeadFaultStore {
  mode = null;
  captured = null;
  constructor(delegate) { this.delegate = delegate; }
  get(key) { return this.delegate.get(key); }
  delete(key) { return this.delegate.delete(key); }
  list(prefix) { return this.delegate.list(prefix); }
  async put(key, bytes, conditions) {
    const mode = key.endsWith("/HEAD.json") ? this.mode : null;
    if (mode) {
      this.mode = null;
      this.captured = { key, bytes: bytes.slice(), conditions: { ...conditions } };
      if (mode === "capture" || mode === "before") throw new Error(`Injected HEAD ${mode}`);
    }
    const result = await this.delegate.put(key, bytes, conditions);
    if (mode === "after") throw new Error("Injected HEAD acknowledgement loss after durable publication");
    return result;
  }
}

async function fixture(workspace, layout, label) {
  const storeRoot = path.join(workspace, "stores", layout, label);
  const key = await importAesGcmKey(new Uint8Array(32).fill(7), ["encrypt", "decrypt"]);
  const raw = new LocalObjectStore(storeRoot);
  const metered = new MeteredObjectStore(raw);
  const envelope = new EnvelopeObjectStore(metered, { key, keyId: "p6-fixture:v1", compression: "gzip" });
  const fault = new HeadFaultStore(envelope);
  const engine = makeEngine(layout, fault);
  const headKey = layout === "snapshot" ? snapshotHeadKey("notes") : trieHeadKey("notes");
  return {
    engine, raw, metered, envelope, fault, key, headKey,
    async head() {
      const value = await envelope.get(headKey);
      assert.ok(value);
      return { object: value, state: fromBytes(value.bytes) };
    },
    reconnect() {
      return makeEngine(layout, new EnvelopeObjectStore(new LocalObjectStore(storeRoot), {
        key, keyId: "p6-fixture:v1", compression: "gzip",
      }));
    },
  };
}

function makeEngine(layout, store) {
  return layout === "snapshot" ? new ImmutableSnapshotEngine(store) : new ContentAddressedTrieEngine(store);
}

function receipt(index = 0) {
  return {
    keyDigest: syntheticDigest(`key:${index}`),
    fingerprint: syntheticDigest(`payload:${index}`),
    revision: index + 1,
    committedAt: protocol.costModel.fixtureCommittedAt,
    expiresAt: protocol.costModel.fixtureExpiresAt,
    result: "committed",
  };
}

async function legacyHead(workspace, layout, operation) {
  const f = await fixture(workspace, layout, `legacy-${operation}`);
  const document = { id: "one", value: "original" };
  await f.engine.put("notes", "one", document);
  if (operation === "restore") {
    await f.engine.delete("notes", "one", { restoreWindowMs: 60_000, purgeGraceMs: 60_000 });
  }
  const before = await f.head();
  const additions = {
    mutationReceipts: { version: 1, entries: [receipt()] },
    mutationReceiptJournalHash: syntheticDigest("journal"),
    mutationProtocolVersion: 2,
  };
  await f.envelope.put(f.headKey, jsonBytes({ ...before.state, ...additions }), { ifMatch: before.object.etag });
  if (operation === "put") await f.engine.put("notes", "one", { ...document, value: "changed" });
  if (operation === "putMany") await f.engine.putMany("notes", [{ ...document, value: "changed" }]);
  if (operation === "delete") await f.engine.delete("notes", "one", { restoreWindowMs: 60_000, purgeGraceMs: 60_000 });
  if (operation === "restore") await f.engine.restore("notes", "one");
  const after = await f.head();
  assert.equal(after.state.revision, before.state.revision + 1);
  const preserved = Object.fromEntries(Object.keys(additions).map((field) => [field, Object.hasOwn(after.state, field)]));
  assert.ok(Object.values(preserved).every((value) => value === false));
  return { beforeRevision: before.state.revision, afterRevision: after.state.revision, fieldsPreserved: preserved };
}

async function nonAtomicSidecar(workspace, layout, placement) {
  const f = await fixture(workspace, layout, placement);
  const receiptKey = "receipts/one.json";
  const document = { id: "one", value: "original" };
  if (placement === "receipt-before-head") {
    await f.envelope.put(receiptKey, jsonBytes(receipt()), { ifNoneMatch: true });
    f.fault.mode = "before";
    await assert.rejects(f.engine.put("notes", "one", document), /Injected HEAD before/);
    assert.equal(await f.reconnect().get("notes", "one"), null);
    assert.ok(await f.envelope.get(receiptKey));
    return { receiptClaimsCommitted: true, businessMutationVisible: false, falseSuccessPossible: true };
  }
  await f.engine.put("notes", "one", document);
  await assert.rejects(async () => { throw new Error("Injected stop before sidecar write"); }, /Injected stop/);
  assert.equal(await f.envelope.get(receiptKey), null);
  assert.deepEqual(await f.reconnect().get("notes", "one"), document);
  await f.reconnect().put("notes", "one", document);
  assert.equal((await f.head()).state.revision, 2);
  return { receiptMissingAfterCommit: true, businessMutationVisible: true, retryRevision: 2 };
}

async function atomicPublication(workspace, layout, scenario) {
  const f = await fixture(workspace, layout, `atomic-${scenario}`);
  const original = { id: "one", value: "original" };
  const changed = { id: "one", value: "candidate" };
  await f.engine.put("notes", "one", original);
  f.fault.mode = "capture";
  await assert.rejects(f.engine.put("notes", "one", changed), /Injected HEAD capture/);
  const prepared = f.fault.captured;
  const candidate = fromBytes(prepared.bytes);
  assert.equal(candidate.revision, 2);
  assert.deepEqual(await f.reconnect().get("notes", "one"), original);
  const journal = { version: 1, entries: [{ ...receipt(), revision: candidate.revision }] };
  const journalHash = syntheticDigest(JSON.stringify(journal));
  const journalKey = `receipt-experiment/${journalHash}.json`;
  await f.envelope.put(journalKey, jsonBytes(journal), { ifNoneMatch: true });
  const publication = {
    ...candidate, mutationReceiptJournal: { version: 1, hash: journalHash },
  };
  f.metered.reset();
  if (scenario === "stale-head") {
    const intervening = { id: "one", value: "intervening" };
    await f.engine.put("notes", "one", intervening);
    await assert.rejects(
      f.fault.put(f.headKey, jsonBytes(publication), prepared.conditions), PreconditionFailedError,
    );
    assert.deepEqual(await f.reconnect().get("notes", "one"), intervening);
    assert.equal((await f.head()).state.mutationReceiptJournal, undefined);
    return { stalePublicationRejected: true, interveningMutationPreserved: true, receiptPublished: false };
  }
  if (scenario === "failure-before-head") {
    f.fault.mode = "before";
    await assert.rejects(f.fault.put(f.headKey, jsonBytes(publication), prepared.conditions), /Injected HEAD before/);
  } else if (scenario === "failure-after-head") {
    f.fault.mode = "after";
    await assert.rejects(f.fault.put(f.headKey, jsonBytes(publication), prepared.conditions), /acknowledgement loss/);
  } else {
    assert.equal(scenario, "commit");
    await f.fault.put(f.headKey, jsonBytes(publication), prepared.conditions);
  }
  const published = scenario !== "failure-before-head";
  const state = (await f.head()).state;
  assert.deepEqual(await f.reconnect().get("notes", "one"), published ? changed : original);
  assert.equal(state.revision, published ? 2 : 1);
  assert.equal(state.mutationReceiptJournal?.hash, published ? journalHash : undefined);
  assert.deepEqual(fromBytes((await f.envelope.get(journalKey)).bytes), journal);
  return {
    businessMutationVisible: published, receiptPublished: published,
    stagedJournalExists: true, revision: state.revision, rawStoreMetrics: f.metered.snapshot(),
    primitiveOnly: true,
  };
}

async function byteCosts(workspace, layout, report) {
  const f = await fixture(workspace, layout, "byte-costs");
  await f.engine.putMany("notes", Array.from({ length: protocol.costModel.businessDocuments }, (_, index) => ({
    id: `note-${index}`, value: "x".repeat(protocol.costModel.businessTextBytes),
  })));
  const baseline = (await f.head()).state;
  const baselineEnvelopeBytes = await roundTripBytes(baseline, f.key);
  for (const entries of protocol.costModel.journalEntries) {
    const journal = { version: 1, entries: Array.from({ length: entries }, (_, index) => receipt(index)) };
    const inline = entries ? { ...baseline, mutationReceipts: journal } : baseline;
    const pointer = entries ? {
      ...baseline, mutationReceiptJournal: { version: 1, hash: syntheticDigest(JSON.stringify(journal)) },
    } : baseline;
    const inlineEncodedBytes = await roundTripBytes(inline, f.key);
    const pointerEncodedBytes = await roundTripBytes(pointer, f.key);
    report.byteCosts.push({
      layout, entries, baselineDecodedBytes: jsonBytes(baseline).byteLength,
      baselineEncodedBytes: baselineEnvelopeBytes, inlineDecodedBytes: jsonBytes(inline).byteLength,
      inlineEncodedBytes, inlineExtraEncodedBytes: inlineEncodedBytes - baselineEnvelopeBytes,
      inlineEncodedHeadRatio: inlineEncodedBytes / baselineEnvelopeBytes,
      pointerDecodedBytes: jsonBytes(pointer).byteLength, pointerEncodedBytes,
      pointerExtraEncodedBytes: pointerEncodedBytes - baselineEnvelopeBytes,
      journalDecodedBytes: entries ? jsonBytes(journal).byteLength : 0,
      journalEncodedBytes: entries ? await roundTripBytes(journal, f.key) : 0,
      hypotheticalAdditionalWriteOperations: {
        inline: 0, immutableWholeJournalPointer: entries ? 1 : 0,
      },
    });
  }
}

async function roundTripBytes(value, key) {
  const plaintext = jsonBytes(value);
  const additionalData = text.encode("p6-byte-model");
  const encoded = await encodeEnvelope(plaintext, { key, keyId: "p6-fixture:v1", compression: "gzip", additionalData });
  const decoded = await decodeEnvelope(encoded, () => key, additionalData);
  assert.deepEqual(decoded, plaintext);
  return encoded.byteLength;
}

async function observe(report, category, scenario, layout, operation) {
  const row = { category, scenario, layout };
  try {
    Object.assign(row, await operation(), { status: "verified-observation" });
  } catch (error) {
    row.status = "probe-failed";
    row.error = { name: error.name, message: error.message };
    report.observations.push(row);
    throw error;
  }
  report.observations.push(row);
}

function injectedLoss(error) {
  return error instanceof TypeError && /Injected response loss/.test(error.message);
}

async function sourceSnapshot() {
  const files = new Set(git(["ls-files", "--", "src", "package.json", "package-lock.json"]).split("\n").filter(Boolean));
  for (const file of ["protocol.json", "run.mjs", "render.mjs"]) {
    const relative = path.relative(root, path.join(directory, file)).split(path.sep).join("/");
    if (await exists(path.join(root, relative))) files.add(relative);
  }
  const hashes = {};
  for (const file of [...files].sort()) hashes[file] = digest(await readFile(path.resolve(root, file)));
  return { sha256: digest(JSON.stringify(hashes)), files: hashes };
}

async function fileHashes(directory) {
  const result = {};
  async function visit(current) {
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(target);
      else result[path.relative(directory, target).split(path.sep).join("/")] = digest(await readFile(target));
    }
  }
  await visit(directory);
  return result;
}

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
}

async function exists(file) {
  try { await access(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function errorDetails(error, workspace) {
  return {
    name: error.name,
    message: error.message.replaceAll(workspace, "<temporary-workspace>").replaceAll(root, "<checkout>"),
  };
}

async function authorityChild() {
  assert.equal(process.env.THIMBLE_PROVIDER, "local");
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.THIMBLE_DEV_IDENTITY, "true");
  const collectionLayouts = Object.fromEntries(protocol.httpScenarios.map((scenario) => [
    `snapshot_${scenario.replaceAll("-", "_")}`, "snapshot",
  ]));
  const { server } = await createNodeAuthorityServer({
    collectionLayouts, mutationBatches: true,
    onRequestDiagnostics: (event) => {
      if (process.connected) process.send({ type: "diagnostic", event });
    },
  });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (process.connected) process.disconnect();
  };
  process.on("message", (message) => { if (message.type === "stop") void stop(); });
  process.on("disconnect", () => { void stop(); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  process.send({
    type: "ready", base: `http://127.0.0.1:${server.address().port}`,
    node: process.version, pid: process.pid,
  });
}

if (values["authority-child"]) {
  await authorityChild();
} else {
  assert.ok(output, "Pass --output with a new JSON filename");
  assert.equal(path.extname(output), ".json");
  assert.equal(await exists(output), false, "Refusing to overwrite an existing output");
  await main();
}
