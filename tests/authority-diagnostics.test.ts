import { mkdtemp, rm } from "node:fs/promises";
import { createHmac, hkdfSync } from "node:crypto";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { OidcIdentityAdapter } from "../src/auth/oidc.js";
import { MemoryObjectCache, TieredObjectCache } from "../src/browser/cache.js";
import { ThimbleClient } from "../src/browser/client.js";
import { HttpPointReadBundleReader } from "../src/browser/remote-reader.js";
import { createCloudflareAuthority } from "../src/cloudflare-worker.js";
import { R2ObjectStore, type R2BucketBinding } from "../src/cloudflare/r2-object-store.js";
import { PreconditionFailedError, type JsonDocument, type ObjectStore } from "../src/core.js";
import { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../src/engines/immutable-snapshot.js";
import { EnvelopeObjectStore } from "../src/envelope-store.js";
import { inspectEnvelope } from "../src/envelope.js";
import { PrefixObjectStore } from "../src/prefix-store.js";
import { snapshotHeadKey, snapshotPageKey } from "../src/snapshot-protocol.js";
import { scopeStoragePrefix } from "../src/trie-protocol.js";
import type {
  AuthorityRequestDiagnostics,
  RequestDiagnosticsHandler,
} from "../src/request-diagnostics.js";
import { createNodeAuthorityServer } from "../src/server.js";
import { LocalObjectStore } from "../src/stores.js";

type Runtime = "Node" | "Worker";
type Session = {
  cookie: string;
  csrfToken: string;
  layoutGeneration: string;
};
type Hooks = {
  beforeGet?: (key: string) => Promise<void>;
  beforePut?: (key: string) => Promise<void>;
};

const origin = "https://app.example.test";
const scopeId = "tenant:sensitive-diagnostics-tenant";
const privateValue = "sensitive-document-value";

describe.each<Runtime>(["Node", "Worker"])("%s request diagnostics", (runtime) => {
  it("reports bounded, private read and commit diagnostics for both layouts", async () => {
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    fixture.events.length = 0;
    fixture.background.length = 0;
    for (const collection of ["sensitive-trie", "sensitive-snapshot"]) {
      await fixture.write(session, collection, {
        id: "sensitive-document-id",
        value: privateValue,
      });
      const read = await fixture.read(session, collection, "sensitive-document-id");
      expect(read.status).toBe(200);
      expect(read.headers.get("cache-control")).toBe("no-store");
      await read.text();
    }
    await vi.waitFor(() => expect(fixture.events).toHaveLength(4));
    if (runtime === "Worker") {
      expect(fixture.background).toHaveLength(4);
      await Promise.all(fixture.background);
    }
    const [trieWrite, trieRead, snapshotWrite, snapshotRead] = fixture.events;
    for (const event of [trieWrite!, snapshotWrite!]) {
      expect(event).toMatchObject({
        schemaVersion: 1,
        method: "POST",
        route: "collections",
        status: 200,
        errorCategory: "none",
        commit: { casAttempts: 1, casConflicts: 0, casRetries: 0 },
      });
      expect(event.stores.auth.get.count).toBeGreaterThan(0);
      expect(event.stores.data.put.count).toBeGreaterThan(1);
      expect(event.stores.data.put.bytes).toBeGreaterThan(0);
      expect(event.phases.objectPreparation.count).toBeGreaterThan(0);
      expect(event.phases.immutableUpload.count).toBeGreaterThan(0);
      expect(event.phases.headPublication.count).toBe(1);
      expect(event.phases.responsePreparation.count).toBe(1);
      expect(Object.isFrozen(event.stores.data.get)).toBe(true);
    }
    for (const event of [trieRead!, snapshotRead!]) {
      expect(event).toMatchObject({
        method: "GET",
        route: "read-bundles",
        status: 200,
        commit: { casAttempts: 0, casConflicts: 0, casRetries: 0 },
      });
      expect(event.stores.data.get.count).toBeGreaterThan(1);
      expect(event.stores.data.put.count).toBe(0);
      expect(event.phases.stateLoad.count).toBeGreaterThan(0);
    }
    const serialized = JSON.stringify(fixture.events);
    for (const secret of [
      scopeId, "sensitive-trie", "sensitive-snapshot", privateValue,
      "sensitive-document-id", "sensitive-writer-token", session.cookie,
      session.csrfToken, "sensitive-query-value", origin,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it.each(["throw", "reject", "pending"] as const)(
    "does not await or propagate a %s diagnostic sink",
    async (mode) => {
      const fixture = await diagnosticsFixture(runtime);
      const session = await fixture.login();
      fixture.setSink(() => {
        if (mode === "throw") {
          throw new Error("sensitive-sink-error");
        }
        return mode === "reject"
          ? Promise.reject(new Error("sensitive-sink-error"))
          : new Promise<void>(() => {});
      });
      await fixture.write(session, "sensitive-snapshot", {
        id: "committed",
        value: privateValue,
      });
      const response = await fixture.request(
        `/api/studio/scopes/${encodeURIComponent(scopeId)}/collections/sensitive-snapshot/export`,
        { headers: { cookie: session.cookie }, signal: AbortSignal.timeout(3_000) },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(privateValue);
    },
  );

  it("isolates overlapping reads and writes, including HEAD conflicts and retries", async () => {
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    await fixture.write(session, "slow", { id: "existing", value: 1 });
    fixture.events.length = 0;
    let unblock!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    onTestFinished(unblock);
    fixture.hooks.beforeGet = async (key) => {
      if (key.includes("/slow/") && key.endsWith("/HEAD.json")) {
        entered();
        await blocked;
      }
    };
    let conflicts = 1;
    fixture.hooks.beforePut = async (key) => {
      if (key.includes("/fast/") && key.endsWith("/HEAD.json") && conflicts-- > 0) {
        throw new PreconditionFailedError("sensitive-conflict-message");
      }
    };
    const slow = fixture.read(session, "slow", "existing");
    await started;
    await fixture.write(session, "fast", { id: "new", value: 2 });
    await vi.waitFor(() => expect(fixture.events).toHaveLength(1));
    const write = fixture.events[0]!;
    expect(write.commit).toEqual({ casAttempts: 2, casConflicts: 1, casRetries: 1 });
    unblock();
    expect((await slow).status).toBe(200);
    await (await slow).text();
    await vi.waitFor(() => expect(fixture.events).toHaveLength(2));
    const read = fixture.events[1]!;
    expect(read.commit).toEqual({ casAttempts: 0, casConflicts: 0, casRetries: 0 });
    expect(read.stores.data.put.count).toBe(0);
    expect(read.stores.data.inFlight).toBe(0);
    expect(write.commit.casRetries).toBe(1);
    await fixture.write(session, "fast", { id: "next", value: 3 });
    await vi.waitFor(() => expect(fixture.events).toHaveLength(3));
    expect(fixture.events[2]!.commit.casRetries).toBe(0);
  });

  it("records bounded authentication and storage errors without error messages", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    fixture.events.length = 0;
    const unauthorized = await fixture.read(undefined, "sensitive-trie", "missing");
    expect(unauthorized.status).toBe(401);
    await unauthorized.text();
    fixture.hooks.beforeGet = async (key) => {
      if (key.includes("/scopes/")) {
        throw new Error("sensitive-provider-error-message");
      }
    };
    const failed = await fixture.read(session, "sensitive-trie", "missing");
    expect(failed.status).toBe(500);
    await failed.text();
    await vi.waitFor(() => expect(fixture.events).toHaveLength(2));
    expect(fixture.events[0]).toMatchObject({
      status: 401, errorCategory: "authentication",
      stores: { data: { get: { count: 0 } } },
    });
    expect(fixture.events[1]).toMatchObject({
      status: 500, errorCategory: "storage",
      stores: { data: { get: { count: 1, errors: 1 } } },
    });
    expect(JSON.stringify(fixture.events)).not.toContain("sensitive-provider-error-message");
  });

  it("preserves concurrent writers and attributes their real HEAD race separately", async () => {
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    fixture.events.length = 0;
    let arrivals = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    fixture.hooks.beforePut = async (key) => {
      if (!key.includes("/fast/") || !key.endsWith("/HEAD.json")) return;
      arrivals += 1;
      if (arrivals === 2) release();
      if (arrivals <= 2) await ready;
    };
    try {
      await Promise.all([
        fixture.write(session, "fast", { id: "writer-a", value: 1 }),
        fixture.write(session, "fast", { id: "writer-b", value: 2 }),
      ]);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(fixture.events).toHaveLength(2));
    const commits = fixture.events.map((event) => event.commit);
    expect(commits.map((commit) => commit.casAttempts).sort()).toEqual([1, 2]);
    expect(commits.map((commit) => commit.casConflicts).sort()).toEqual([0, 1]);
    expect(commits.map((commit) => commit.casRetries).sort()).toEqual([0, 1]);
    for (const [id, value] of [["writer-a", 1], ["writer-b", 2]] as const) {
      const read = await fixture.read(session, "fast", id);
      expect(read.status).toBe(200);
      expect((await read.json()).document).toEqual({ id, value });
    }
  });

  it.each([false, true])(
    "keeps current and historical key grants valid through scope eviction (diagnostics=%s)",
    async (diagnostics) => {
      const roles = Array.from({ length: 100 }, (_, index) => `key-fixture-${index}`);
      const fixture = await diagnosticsFixture(runtime, {
        diagnostics, roles: ["thimble.tenant.writer", ...roles],
        scopeCacheMax: 1, keyVersion: 2, readKeyVersions: "1",
      });
      const session = await fixture.login();
      const headers = { cookie: session.cookie };
      const configure = async (role: string) => {
        const response = await fixture.request(
          `/api/config?scope=${encodeURIComponent(`role:${role}`)}`, { headers },
        );
        expect(response.status).toBe(200);
        await response.text();
      };
      for (const role of roles.slice(0, runtime === "Node" ? 2 : 100)) await configure(role);
      const expected = (version: number) => Buffer.from(hkdfSync(
        "sha256", Buffer.alloc(32, 9), Buffer.from("thimbledb-scope-v1"),
        Buffer.from(`encryption:${scopeId}:v${version}`), 32,
      ));
      const originalImport = crypto.subtle.importKey;
      let entered = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(crypto.subtle, "importKey").mockImplementation(async (...args) => {
        const [format, value, algorithm] = args;
        const bytes = value instanceof ArrayBuffer ? new Uint8Array(value)
          : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : null;
        const name = typeof algorithm === "string" ? algorithm : algorithm.name;
        if (!entered && format === "raw" && name === "AES-GCM" &&
            bytes && Buffer.from(bytes).equals(expected(2))) {
          entered = true;
          await gate;
        }
        return Reflect.apply(originalImport, crypto.subtle, args);
      });
      const pending = fixture.request(`/api/keys/${encodeURIComponent(scopeId)}`, { headers });
      try {
        await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
        for (const role of roles.slice(0, runtime === "Node" ? 1 : 100)) await configure(role);
        release();
        const response = await pending;
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const grant = await response.json() as {
          writeKeyId: string;
          keys: Array<{ keyId: string; key: string }>;
        };
        expect(grant.writeKeyId).toBe(`${scopeId}:v2`);
        expect(grant.keys.map((key) => key.keyId)).toEqual([`${scopeId}:v2`, `${scopeId}:v1`]);
        for (const [index, version] of [2, 1].entries()) {
          expect(Buffer.from(grant.keys[index]!.key, "base64")).toEqual(expected(version));
        }
      } finally {
        release();
        await Promise.allSettled([pending]);
      }
    },
    30_000,
  );

  it("preserves the public envelope and address format during administrator layout migration", async () => {
    const fixture = await diagnosticsFixture(runtime, {
      maintenance: true, roles: ["thimble.admin"],
    });
    const prefix = scopeStoragePrefix("public");
    const raw = new PrefixObjectStore(fixture.dataStore, prefix);
    const store = new EnvelopeObjectStore(raw, { compression: "gzip", objectKeyPrefix: prefix });
    const address = (bytes: Uint8Array) =>
      createHmac("sha256", "thimbledb-public-address-v1").update(bytes).digest("hex");
    const source = new ContentAddressedTrieEngine(store, 40, address);
    const document = { id: "public-one", value: "retained" };
    await source.put("public-notes", document.id, document);
    const session = await fixture.login();
    const response = await fixture.request("/api/admin/scopes/public/migrate-layout", {
      method: "POST",
      headers: {
        cookie: session.cookie, origin, "content-type": "application/json",
        "x-thimble-csrf": session.csrfToken,
        "x-thimble-layout-generation": session.layoutGeneration,
      },
      body: JSON.stringify({ collection: "public-notes", targetLayout: "snapshot" }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ migrated: 1 });
    const key = snapshotHeadKey("public-notes");
    expect(inspectEnvelope((await raw.get(key))!.bytes).encrypted).toBe(false);
    const head = JSON.parse(new TextDecoder().decode((await store.get(key))!.bytes)) as { snapshotHash: string };
    const page = await store.get(snapshotPageKey("public-notes", head.snapshotHash));
    expect(head.snapshotHash).toBe(address(page!.bytes));
    await expect(new ImmutableSnapshotEngine(store).scan("public-notes")).resolves.toEqual([document]);
    await expect(source.scan("public-notes")).resolves.toEqual([document]);
  });

  it.each(["single", "batch"] as const)(
    "rejects overflowing %s JSON numbers before uploading any data",
    async (operation) => {
      const fixture = await diagnosticsFixture(runtime, { mutationBatches: true });
      const session = await fixture.login();
      let writes = 0;
      fixture.hooks.beforePut = async (key) => { if (key.includes("/scopes/")) writes++; };
      const body = operation === "single"
        ? '{"id":"overflow","value":{"nested":[1e400]}}'
        : '{"version":1,"documents":[{"id":"otherwise-valid"},{"id":"overflow","value":1e400}]}';
      const response = await fixture.request(operation === "single"
        ? "/api/collections/sensitive-trie/documents/overflow"
        : "/api/mutation-batches/sensitive-trie", {
        method: "POST",
        headers: {
          cookie: session.cookie, origin, "content-type": "application/json",
          "x-thimble-csrf": session.csrfToken,
          "x-thimble-scope": scopeId,
          "x-thimble-layout-generation": session.layoutGeneration,
        },
        body,
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: operation === "single" ? "invalid_document" : "invalid_mutation_batch",
      });
      expect(writes).toBe(0);
    },
  );

  it.each(["sensitive-trie", "sensitive-snapshot"].flatMap((collection) =>
    [".", ".."].map((id) => ({ collection, id }))))(
    "round-trips the dot-segment ID $id through SDK mutations in $collection",
    async ({ collection, id }) => {
      const fixture = await diagnosticsFixture(runtime);
      const session = await fixture.login();
      const { client } = browserFixture(fixture, session);
      const document = { id, value: "preserved" };
      expect((await client.write(collection, id, document)).document).toEqual(document);
      expect((await client.delete(collection, id)).document).toBeNull();
      expect((await client.restore(collection, id)).document).toEqual(document);
    },
  );

  it.each(["sensitive-trie", "sensitive-snapshot"].flatMap((collection) =>
    [".", ".."].map((id) => ({ collection, id }))))(
    "reads the exact dot-segment ID $id through a point bundle in $collection",
    async ({ collection, id }) => {
      const fixture = await diagnosticsFixture(runtime, { mutationBatches: true });
      const session = await fixture.login();
      const { client, bundles } = browserFixture(fixture, session);
      const document = { id, value: "preserved" };
      await client.writeBatch(collection, [document]);
      await expect(bundles.get(collection, id)).resolves.toMatchObject({
        status: "found", bundle: { collection, id, document },
      });
    },
  );

  it.each(["sensitive-trie", "sensitive-snapshot"])(
    "does not overwrite a document named restore when restoring a missing dot ID in %s",
    async (collection) => {
      const fixture = await diagnosticsFixture(runtime);
      const session = await fixture.login();
      const { client, bundles } = browserFixture(fixture, session);
      const document = { id: "restore", value: "must survive" };
      await client.write(collection, document.id, document);
      const result = await Promise.allSettled([client.restore(collection, ".")]);
      const current = await bundles.get(collection, document.id);
      expect({ result, current }).toMatchObject({
        result: [{ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("404") }) }],
        current: { status: "found", bundle: { document } },
      });
    },
  );

  it.each(["/api", "/api/unavailable"].flatMap((target) =>
    ["GET", "HEAD"].map((method) => ({ target, method }))))(
    "keeps $method $target out of the browser asset fallback",
    async ({ target, method }) => {
      const fixture = await diagnosticsFixture(runtime, { assets: true });
      const response = await fixture.request(target, { method });
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      await response.text();
    },
  );

  it("falls back to object reads when point bundles are disabled", async () => {
    const fixture = await diagnosticsFixture(runtime, { readBundles: false, assets: true });
    const session = await fixture.login();
    const { bundles } = browserFixture(fixture, session);
    await expect(bundles.get("sensitive-trie", "missing")).resolves.toEqual({ status: "fallback" });
  });

  it("does not turn an unknown query-selector action into a write", async () => {
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    let writes = 0;
    fixture.hooks.beforePut = async (key) => { if (key.includes("/scopes/")) writes++; };
    const response = await fixture.request("/api/collections/sensitive-trie/documents?id=.&action=unknown", {
      method: "POST",
      headers: {
        cookie: session.cookie, origin, "content-type": "application/json",
        "x-thimble-csrf": session.csrfToken, "x-thimble-scope": scopeId,
        "x-thimble-layout-generation": session.layoutGeneration,
      },
      body: JSON.stringify({ id: ".", value: "must not be written" }),
    });
    expect({ status: response.status, writes }).toEqual({ status: 404, writes: 0 });
    await response.text();
  });

  it.each([
    { label: "Unicode", tenantId: "\u65e5\u672c" },
    { label: "trailing space", tenantId: "trailing " },
    { label: "Latin-1", tenantId: "\u00e9" },
    { label: "literal percent", tenantId: "literal%20" },
  ])("preserves the selected $label tenant across every SDK mutation", async ({ tenantId }) => {
    const fixture = await diagnosticsFixture(runtime, { tenantId, mutationBatches: true });
    const session = await fixture.login();
    const { client, bundles } = browserFixture(fixture, session, fixture.scopeId);
    const document = { id: "one", value: "kept" };
    expect((await client.write("sensitive-snapshot", document.id, document)).document).toEqual(document);
    expect((await client.writeBatch("sensitive-snapshot", [{ id: "batch", value: "batched" }])).documents)
      .toEqual([{ id: "batch", value: "batched" }]);
    expect((await client.delete("sensitive-snapshot", document.id)).document).toBeNull();
    expect((await client.restore("sensitive-snapshot", document.id)).document).toEqual(document);
    await expect(bundles.get("sensitive-snapshot", document.id)).resolves.toMatchObject({
      status: "found", bundle: { document },
    });
  });

  it.each([
    { header: "utf8:%ff", status: 400 },
    { header: "utf8:tenant%3Aungranted", status: 403 },
  ])("rejects the scope header $header without falling back to another grant", async ({ header, status }) => {
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    let writes = 0;
    fixture.hooks.beforePut = async (key) => { if (key.includes("/scopes/")) writes++; };
    const response = await fixture.request("/api/collections/sensitive-trie/documents/one", {
      method: "POST",
      headers: {
        cookie: session.cookie, origin, "content-type": "application/json",
        "x-thimble-csrf": session.csrfToken, "x-thimble-scope": header,
        "x-thimble-layout-generation": session.layoutGeneration,
      },
      body: JSON.stringify({ id: "one" }),
    });
    expect({ status: response.status, writes }).toEqual({ status, writes: 0 });
    await response.text();
  });

  it("accepts an explicitly escaped scope without selecting the default write grant", async () => {
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    const document = { id: "escaped", value: "selected" };
    const response = await fixture.request("/api/collections/sensitive-trie/documents/escaped", {
      method: "POST",
      headers: {
        cookie: session.cookie, origin, "content-type": "application/json",
        "x-thimble-csrf": session.csrfToken,
        "x-thimble-scope": `utf8:${encodeURIComponent(scopeId)}`,
        "x-thimble-layout-generation": session.layoutGeneration,
      },
      body: JSON.stringify(document),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).document).toEqual(document);
    expect((await (await fixture.read(session, "sensitive-trie", document.id)).json()).document).toEqual(document);
  });

  it("rejects a non-function callback before constructing the authority", async () => {
    const options = { onRequestDiagnostics: null as unknown as RequestDiagnosticsHandler };
    await expect(Promise.resolve().then(async () => {
      if (runtime === "Node") await createNodeAuthorityServer(options);
      else createCloudflareAuthority(options);
    })).rejects.toThrow("onRequestDiagnostics must be a function");
  });
});

function browserFixture(
  fixture: Awaited<ReturnType<typeof diagnosticsFixture>>,
  session: Session,
  selectedScopeId = scopeId,
) {
  const fetchImplementation: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    const headers = new Headers(init?.headers);
    headers.set("cookie", session.cookie);
    headers.set("origin", origin);
    return fixture.request(`${url.pathname}${url.search}`, { ...init, headers });
  };
  const cache = new TieredObjectCache(new MemoryObjectCache(), false);
  const client = new ThimbleClient({
    cache, reader: { async get(key) { return { status: "missing", key }; } },
    scopeId: selectedScopeId, csrfToken: session.csrfToken, layoutGeneration: session.layoutGeneration,
    collectionLayouts: { "sensitive-snapshot": "snapshot" },
    writeBaseUrl: origin, mutationBatchBaseUrl: `${origin}/api/mutation-batches`,
    headTtlMs: 0, channelName: `routing-${crypto.randomUUID()}`, fetchImplementation,
  });
  onTestFinished(async () => { client.close(); await cache.destroy(); });
  return {
    client,
    bundles: new HttpPointReadBundleReader(`${origin}/api/read-bundles`, selectedScopeId, fetchImplementation),
  };
}

async function diagnosticsFixture(runtime: Runtime, settings: {
  diagnostics?: boolean;
  roles?: string[];
  scopeCacheMax?: number;
  keyVersion?: number;
  readKeyVersions?: string;
  maintenance?: boolean;
  mutationBatches?: boolean;
  readBundles?: boolean;
  assets?: boolean;
  tenantId?: string;
} = {}) {
  const tenantId = settings.tenantId ?? "sensitive-diagnostics-tenant";
  const scopeId = `tenant:${tenantId}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-diagnostics-"));
  const hooks: Hooks = {};
  const events: AuthorityRequestDiagnostics[] = [];
  const background: Promise<unknown>[] = [];
  let sink: RequestDiagnosticsHandler = () => {};
  const onRequestDiagnostics: RequestDiagnosticsHandler = (event) => {
    events.push(event);
    return sink(event);
  };
  let server: Server | undefined;
  let dataStore: ObjectStore;
  onTestFinished(async () => {
    try {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server!.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
  vi.spyOn(OidcIdentityAdapter.prototype, "authenticate").mockResolvedValue({
    provider: "oidc",
    issuer: "https://identity.example.test",
    subject: "sensitive-subject",
    tenantId,
    roles: settings.roles ?? ["thimble.tenant.writer"],
    scopes: ["thimble.access"],
  });
  const environment = {
    THIMBLE_ALLOWED_ORIGIN: origin,
    THIMBLE_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    THIMBLE_PREFIX: "diagnostics",
    THIMBLE_HEAD_TTL_MS: "0",
    THIMBLE_AUTH_RATE_LIMIT: "100",
    ...(settings.maintenance ? { THIMBLE_MAINTENANCE_MODE: "true" } : {}),
    ...(settings.scopeCacheMax === undefined ? {} : {
      THIMBLE_SCOPE_CACHE_MAX: String(settings.scopeCacheMax),
    }),
    ...(settings.keyVersion === undefined ? {} : {
      THIMBLE_KEY_VERSION: String(settings.keyVersion),
      THIMBLE_READ_KEY_VERSIONS: settings.readKeyVersions ?? "",
    }),
    OIDC_PROVIDER_ID: "diagnostics",
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "thimbledb",
    OIDC_JWKS_URI: "https://identity.example.test/jwks",
    OIDC_REQUIRED_SCOPE: "thimble.access",
  };
  const options = {
    ...(settings.diagnostics === false ? {} : { onRequestDiagnostics }),
    readBundles: settings.readBundles ?? true,
    mutationBatches: settings.mutationBatches ?? false,
    studio: true,
    studioOrigin: origin,
    collections: ["sensitive-trie", "sensitive-snapshot", "slow", "fast"],
    collectionLayouts: { "sensitive-snapshot": "snapshot" as const },
  };
  let request: (target: string, init?: RequestInit) => Promise<Response>;
  if (runtime === "Node") {
    for (const name of Object.keys(process.env)) {
      if (/^(THIMBLE_|OIDC_|ENTRA_)/.test(name)) {
        vi.stubEnv(name, undefined);
      }
    }
    for (const [name, value] of Object.entries({
      ...environment,
      THIMBLE_PROVIDER: "local",
      THIMBLE_HOST: "127.0.0.1",
      THIMBLE_LOCAL_DATA_ROOT: path.join(directory, "data"),
      THIMBLE_LOCAL_AUTH_ROOT: path.join(directory, "auth"),
      THIMBLE_LOCAL_SECRET_ROOT: path.join(directory, "secrets"),
    })) {
      vi.stubEnv(name, value);
    }
    const originalGet = LocalObjectStore.prototype.get;
    const originalPut = LocalObjectStore.prototype.put;
    vi.spyOn(LocalObjectStore.prototype, "get").mockImplementation(
      async function (this: LocalObjectStore, key) {
        await hooks.beforeGet?.(key);
        return originalGet.call(this, key);
      },
    );
    vi.spyOn(LocalObjectStore.prototype, "put").mockImplementation(
      async function (this: LocalObjectStore, key, bytes, conditions) {
        await hooks.beforePut?.(key);
        return originalPut.call(this, key, bytes, conditions);
      },
    );
    server = (await createNodeAuthorityServer(options)).server;
    dataStore = new PrefixObjectStore(
      new LocalObjectStore(path.join(directory, "data")), "diagnostics",
    );
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected an ephemeral HTTP port");
    }
    const base = `http://127.0.0.1:${address.port}`;
    request = (target, init) => fetch(new URL(target, base), init);
  } else {
    const authority = createCloudflareAuthority(options);
    const dataBucket = memoryBucket(hooks);
    const bindings = {
      ...environment,
      DB: dataBucket,
      AUTH_DB: memoryBucket(hooks),
      ...(settings.assets ? {
        ASSETS: { async fetch() { return new Response("<!doctype html><title>Application</title>", {
          headers: { "content-type": "text/html" },
        }); } },
      } : {}),
    };
    dataStore = new PrefixObjectStore(new R2ObjectStore(dataBucket), "diagnostics");
    request = (target, init) => authority.fetch(
      new Request(new URL(target, origin), init),
      bindings,
      { waitUntil(promise) { background.push(promise); } },
    );
  }
  return {
    scopeId,
    events,
    background,
    hooks,
    dataStore,
    request,
    setSink(value: RequestDiagnosticsHandler) { sink = value; },
    async login(): Promise<Session> {
      const response = await request("/api/auth/oidc/diagnostics/session", {
        method: "POST",
        headers: {
          origin, "content-type": "application/json",
          authorization: "Bearer sensitive-writer-token",
        },
        body: "{}",
      });
      expect(response.status).toBe(200);
      await response.text();
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      const configuration = await request(`/api/config?scope=${encodeURIComponent(scopeId)}`, {
        headers: { cookie },
      });
      expect(configuration.status).toBe(200);
      const config = await configuration.json() as Session;
      return { cookie, csrfToken: config.csrfToken, layoutGeneration: config.layoutGeneration };
    },
    async write(session: Session, collection: string, document: JsonDocument) {
      const response = await request(`/api/collections/${collection}/documents/${document.id}`, {
        method: "POST",
        headers: {
          cookie: session.cookie, origin, "content-type": "application/json",
          "x-thimble-csrf": session.csrfToken,
          "x-thimble-layout-generation": session.layoutGeneration,
          "x-thimble-scope": scopeId,
        },
        body: JSON.stringify(document),
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.status, await response.text()).toBe(200);
    },
    read(session: Session | undefined, collection: string, id: string) {
      return request(
        `/api/read-bundles/${encodeURIComponent(scopeId)}/${collection}/${id}?ignored=sensitive-query-value`,
        { headers: session ? { cookie: session.cookie } : {}, signal: AbortSignal.timeout(3_000) },
      );
    },
  };
}

function memoryBucket(hooks: Hooks): R2BucketBinding {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let revision = 0;
  return {
    async get(key) {
      await hooks.beforeGet?.(key);
      const object = objects.get(key);
      return object ? {
        etag: object.etag,
        arrayBuffer: async () => new Uint8Array(object.bytes).buffer,
      } : null;
    },
    async put(key, value, options) {
      await hooks.beforePut?.(key);
      const current = objects.get(key);
      const condition = options?.onlyIf;
      if (
        (condition?.etagMatches !== undefined && condition.etagMatches !== current?.etag) ||
        (condition?.etagDoesNotMatch === "*" && current)
      ) {
        return null;
      }
      const source = value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const etag = String(++revision);
      objects.set(key, { bytes: new Uint8Array(source), etag });
      return { etag };
    },
    async delete(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) objects.delete(key);
    },
    async list(options) {
      return {
        objects: [...objects.keys()]
          .filter((key) => key.startsWith(options?.prefix ?? ""))
          .sort().map((key) => ({ key })),
        truncated: false,
      };
    },
  };
}
