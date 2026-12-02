import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { OidcIdentityAdapter } from "../src/auth/oidc.js";
import { createCloudflareAuthority } from "../src/cloudflare-worker.js";
import type { R2BucketBinding } from "../src/cloudflare/r2-object-store.js";
import { PreconditionFailedError, type JsonDocument } from "../src/core.js";
import type {
  AuthorityRequestDiagnostics,
  RequestDiagnosticsHandler,
} from "../src/request-diagnostics.js";
import { createNodeAuthorityServer } from "../src/server.js";
import { LocalObjectStore } from "../src/stores.js";
import type { CasRetryPolicy } from "../src/cas-retry.js";

type Runtime = "Node" | "Worker";
type Session = {
  cookie: string;
  csrfToken: string;
  layoutGeneration: string;
};
type Hooks = {
  beforeGet?: (key: string) => Promise<void>;
  beforePut?: (key: string) => Promise<void>;
  afterPut?: (key: string) => Promise<void>;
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

  it.each([false, true])("preserves concurrent writers with retry policy enabled=%s", async (enabled) => {
    const fixture = await diagnosticsFixture(runtime, enabled ? {
      casRetryPolicy: { maxElapsedMs: 2_000 },
    } : {});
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

  it("rejects a non-function callback before constructing the authority", async () => {
    const options = { onRequestDiagnostics: null as unknown as RequestDiagnosticsHandler };
    await expect(Promise.resolve().then(async () => {
      if (runtime === "Node") await createNodeAuthorityServer(options);
      else createCloudflareAuthority(options);
    })).rejects.toThrow("onRequestDiagnostics must be a function");
  });

  it.each([
    ["sensitive-trie", true], ["sensitive-snapshot", true],
    ["sensitive-trie", false], ["sensitive-snapshot", false],
  ] as const)("returns opt-in budget exhaustion for %s with diagnostics=%s", async (collection, diagnostics) => {
    const fixture = await diagnosticsFixture(runtime, {
      casRetryPolicy: { maxElapsedMs: 1 }, diagnostics,
    });
    const session = await fixture.login();
    fixture.events.length = 0;
    let attempts = 0;
    fixture.hooks.beforePut = async (key) => {
      if (!key.includes(`/${collection}/`) || !key.endsWith("/HEAD.json")) return;
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new PreconditionFailedError("sensitive-conflict");
    };
    const response = await fixture.writeResponse(session, collection, { id: "one", value: 1 });
    expect(response.status).toBe(409);
    expect(response.headers.has("retry-after")).toBe(false);
    expect(await response.json()).toEqual({
      error: "cas_retry_exhausted",
      message: "CAS retry policy exhausted; read current state before retrying",
    });
    expect(attempts).toBe(1);
    if (diagnostics) {
      await vi.waitFor(() => expect(fixture.events).toHaveLength(1));
      expect(fixture.events[0]).toMatchObject({
        status: 409, errorCategory: "conflict",
        commit: { casAttempts: 1, casConflicts: 1, casRetries: 0 },
      });
    } else {
      expect(fixture.events).toEqual([]);
    }
  });

  it("preserves legacy exhaustion when the policy is omitted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fixture = await diagnosticsFixture(runtime);
    const session = await fixture.login();
    let attempts = 0;
    fixture.hooks.beforePut = async (key) => {
      if (!key.includes("/fast/") || !key.endsWith("/HEAD.json")) return;
      attempts += 1;
      throw new PreconditionFailedError("fixture conflict");
    };
    const exhausted = await fixture.writeResponse(session, "fast", { id: "one" });
    expect(exhausted.status).toBe(500);
    expect(await exhausted.json()).toEqual({ error: "internal_error", message: "Request failed" });
    expect(attempts).toBe(40);
  });

  it.each([
    ["fast", false], ["sensitive-snapshot", false],
    ["fast", true], ["sensitive-snapshot", true],
  ] as const)("does not claim no commit for %s with a mapped conflict=%s", async (collection, mappedConflict) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fixture = await diagnosticsFixture(runtime, { casRetryPolicy: { maxElapsedMs: 1 } });
    const session = await fixture.login();
    let attempts = 0;
    fixture.hooks.beforePut = async (key) => {
      if (key.includes(`/${collection}/`) && key.endsWith("/HEAD.json")) attempts += 1;
    };
    fixture.hooks.afterPut = async (key) => {
      if (key.includes(`/${collection}/`) && key.endsWith("/HEAD.json")) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (mappedConflict) throw new PreconditionFailedError("simulated SDK final conflict");
        throw new Error("lost acknowledgement after acceptance");
      }
    };
    const ambiguous = await fixture.writeResponse(session, collection, { id: "two", value: 2 });
    expect(ambiguous.status).toBe(mappedConflict ? 409 : 500);
    const body = await ambiguous.json();
    expect(body.error).toBe(mappedConflict ? "cas_retry_exhausted" : "internal_error");
    expect(body).not.toHaveProperty("committed");
    expect(body).not.toHaveProperty("retryable");
    expect(attempts).toBe(1);
    const read = await fixture.read(session, collection, "two");
    expect((await read.json()).document).toEqual({ id: "two", value: 2 });
  });

  it.each([null, { maxElapsedMs: 0 }])("rejects invalid retry settings before constructing the authority", async (casRetryPolicy) => {
    const options = { casRetryPolicy: casRetryPolicy as unknown as CasRetryPolicy };
    await expect(Promise.resolve().then(async () => {
      if (runtime === "Node") await createNodeAuthorityServer(options);
      else createCloudflareAuthority(options);
    })).rejects.toThrow(TypeError);
  });
});

async function diagnosticsFixture(runtime: Runtime, retry: { casRetryPolicy?: CasRetryPolicy; diagnostics?: boolean } = {}) {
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
    tenantId: "sensitive-diagnostics-tenant",
    roles: ["thimble.tenant.writer"],
    scopes: ["thimble.access"],
  });
  const environment = {
    THIMBLE_ALLOWED_ORIGIN: origin,
    THIMBLE_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    THIMBLE_PREFIX: "diagnostics",
    THIMBLE_HEAD_TTL_MS: "0",
    THIMBLE_AUTH_RATE_LIMIT: "100",
    OIDC_PROVIDER_ID: "diagnostics",
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "thimbledb",
    OIDC_JWKS_URI: "https://identity.example.test/jwks",
    OIDC_REQUIRED_SCOPE: "thimble.access",
  };
  const options = {
    ...(retry.diagnostics === false ? {} : { onRequestDiagnostics }),
    ...(retry.casRetryPolicy ? { casRetryPolicy: retry.casRetryPolicy } : {}),
    readBundles: true,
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
        const result = await originalPut.call(this, key, bytes, conditions);
        await hooks.afterPut?.(key);
        return result;
      },
    );
    server = (await createNodeAuthorityServer(options)).server;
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
    const bindings = {
      ...environment,
      DB: memoryBucket(hooks),
      AUTH_DB: memoryBucket(hooks),
    };
    request = (target, init) => authority.fetch(
      new Request(new URL(target, origin), init),
      bindings,
      { waitUntil(promise) { background.push(promise); } },
    );
  }
  const writeResponse = (session: Session, collection: string, document: JsonDocument) =>
    request(`/api/collections/${collection}/documents/${document.id}`, {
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
  return {
    events,
    background,
    hooks,
    request,
    writeResponse,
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
      const response = await writeResponse(session, collection, document);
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
      await hooks.afterPut?.(key);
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
