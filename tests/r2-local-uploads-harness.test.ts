import { afterEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAuthorityScopeRuntime } from "../src/authority/request-runtime.js";
import { R2ObjectStore, type R2BucketBinding } from "../src/cloudflare/r2-object-store.js";
import { PrefixObjectStore } from "../src/prefix-store.js";
import { ThimbleClient } from "../src/browser/client.js";
import { MemoryObjectCache, TieredObjectCache } from "../src/browser/cache.js";
import { snapshotHeadKey, snapshotIndexKey } from "../src/snapshot-protocol.js";
import { trieHeadKey, trieIndexKey } from "../src/trie-protocol.js";
import { createHarness, meteredBucket } from "../benchmarks/r2-local-uploads/worker.js";
import { measureMutation } from "../benchmarks/r2-local-uploads/caller.js";
import { collectMirrored, paired, settleAll } from "../benchmarks/r2-local-uploads/control.js";
import {
  AUDIENCE, Budget, cells, configuration, DATA_PREFIX, documentAt, emptyMetrics,
  ISSUER, ORIGIN, scopeMaterial, type Cell,
} from "../benchmarks/r2-local-uploads/scenario.js";

afterEach(() => { vi.unstubAllGlobals(); });

function memoryBucket() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  const calls = { get: 0, put: 0, delete: 0, list: 0 };
  let serial = 0;
  const bucket: R2BucketBinding = {
    async get(key) {
      calls.get += 1;
      const object = objects.get(key);
      return object ? {
        etag: object.etag,
        arrayBuffer: async () => new Uint8Array(object.bytes).buffer,
      } : null;
    },
    async put(key, value, options) {
      calls.put += 1;
      const current = objects.get(key);
      if ((options?.onlyIf?.etagDoesNotMatch === "*" && current) ||
          (options?.onlyIf?.etagMatches !== undefined && options.onlyIf.etagMatches !== current?.etag)) return null;
      const bytes = ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value);
      const etag = String(++serial);
      objects.set(key, { bytes: new Uint8Array(bytes), etag });
      return { etag };
    },
    async delete(input) {
      calls.delete += typeof input === "string" ? 1 : input.length;
      for (const key of typeof input === "string" ? [input] : input) objects.delete(key);
    },
    async list(options) {
      calls.list += 1;
      const keys = [...objects.keys()].filter((key) => key.startsWith(options?.prefix ?? "")).sort();
      const start = options?.cursor ? Number(options.cursor) : 0;
      const limit = options?.limit ?? 1000;
      const next = start + limit;
      return {
        objects: keys.slice(start, next).map((key) => ({ key })),
        truncated: keys.length > next,
        ...(keys.length > next ? { cursor: String(next) } : {}),
      };
    },
  };
  return { bucket, objects, calls };
}

async function fixture(cell?: Cell) {
  const storage = memoryBucket();
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...await exportJWK(keys.publicKey), alg: "RS256", kid: "local-p7", use: "sig" };
  const background: Promise<unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    expect(url).toBe("https://peer.example.test/p7/jwks");
    return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
  }));
  const env = {
    DB: storage.bucket, AUTH_DB: storage.bucket,
    THIMBLE_MASTER_KEY: Buffer.alloc(32, 71).toString("base64"),
    THIMBLE_ALLOWED_ORIGIN: ORIGIN, THIMBLE_PREFIX: DATA_PREFIX, THIMBLE_HEAD_TTL_MS: "0",
    THIMBLE_AUTH_RATE_LIMIT: "100",
    OIDC_PROVIDER_ID: "p7", OIDC_ISSUER: ISSUER, OIDC_AUDIENCE: AUDIENCE,
    OIDC_JWKS_URI: "https://peer.example.test/p7/jwks", OIDC_REQUIRED_SCOPE: "thimble.access",
    P7_TOKEN: "synthetic-run-token", P7_SCOPE_ID: "tenant:p7-test",
    P7_RUN_ID: "p7-local", P7_JWK: JSON.stringify(jwk), P7_DEADLINE: String(Date.now() + 120_000),
  };
  const worker = createHarness();
  const call = (pathname: string, value?: unknown, authenticated = true) => worker.fetch(
    new Request(new URL(pathname, ORIGIN), {
      method: value === undefined ? "GET" : "POST",
      headers: {
        ...(authenticated ? { "x-p7-token": env.P7_TOKEN } : {}),
        ...(value === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    }),
    env, { waitUntil(promise) { background.push(promise); } },
  );
  const scope = () => scopeMaterial(env.THIMBLE_MASTER_KEY, env.P7_SCOPE_ID).then((material) =>
    createAuthorityScopeRuntime(
      new PrefixObjectStore(new R2ObjectStore(storage.bucket), DATA_PREFIX), [material], configuration().indexes,
    ));
  if (cell) {
    const seed = memoryBucket();
    const runtime = createAuthorityScopeRuntime(
      new PrefixObjectStore(new R2ObjectStore(seed.bucket), DATA_PREFIX),
      [await scopeMaterial(env.THIMBLE_MASTER_KEY, env.P7_SCOPE_ID)], configuration().indexes,
    );
    await (cell.layout === "trie" ? runtime.trie : runtime.snapshot).putMany(
      cell.collection, Array.from({ length: cell.count }, (_, index) => documentAt(cell.count, index)),
    );
    const objects = [...seed.objects.entries()].map(([key, object]) => ({
      key, bytes: Buffer.from(object.bytes).toString("base64"),
    }));
    for (let offset = 0; offset < objects.length; offset += 32) {
      const response = await call("/p7/fixtures", { objects: objects.slice(offset, offset + 32) });
      expect(response.status).toBe(200);
      expect((await response.json() as { objects: Array<{ created: boolean }> }).objects.every((object) => object.created)).toBe(true);
    }
  }
  async function client(delayBodyMs = 0, loseResponse = false) {
    const jwt = await new SignJWT({
      tid: "p7-test", roles: ["thimble.tenant.writer"], scp: "thimble.access",
    }).setProtectedHeader({ alg: "RS256", kid: "local-p7" })
      .setIssuer(ISSUER).setAudience(AUDIENCE).setSubject("synthetic-local-user")
      .setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
    const login = await worker.fetch(new Request(new URL("/api/auth/oidc/p7/session", ORIGIN), {
      method: "POST",
      headers: {
        "x-p7-token": env.P7_TOKEN, origin: ORIGIN,
        authorization: `Bearer ${jwt}`, "content-type": "application/json",
      }, body: "{}",
    }), env, { waitUntil(promise) { background.push(promise); } });
    expect(login.status, await login.text()).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    let writeRequests = 0;
    const diagnostics: unknown[] = [];
    const transport: typeof fetch = async (target, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookie);
      headers.set("origin", ORIGIN);
      headers.set("x-p7-token", env.P7_TOKEN);
      const request = new Request(target, { ...init, headers });
      let response = await worker.fetch(request, env, { waitUntil(promise) { background.push(promise); } });
      if (request.url.includes("/api/collections/")) {
        writeRequests += 1;
        diagnostics.push(JSON.parse(response.headers.get("x-p7-diagnostics") ?? "null"));
        if (loseResponse) {
          await response.arrayBuffer();
          throw new TypeError("Synthetic lost response");
        }
        if (delayBodyMs) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          response = new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, -1));
              setTimeout(() => { controller.enqueue(bytes.slice(-1)); controller.close(); }, delayBodyMs);
            },
          }), { status: response.status, headers: response.headers });
        }
      }
      return response;
    };
    const configUrl = new URL(`/api/config?scope=${encodeURIComponent(env.P7_SCOPE_ID)}`, ORIGIN).href;
    const config = await (await transport(configUrl)).json() as {
      csrfToken: string; layoutGeneration: string; scope: { keyId: string };
    };
    const value = new ThimbleClient({
      reader: { async get() { throw new Error("Unexpected object read"); } },
      cache: new TieredObjectCache(new MemoryObjectCache(), false),
      headTtlMs: 0, writeBaseUrl: ORIGIN, fetchImplementation: transport,
      csrfToken: config.csrfToken, layoutGeneration: config.layoutGeneration,
      configurationUrl: configUrl, scopeId: env.P7_SCOPE_ID, scopeKeyId: config.scope.keyId,
      collectionLayouts: configuration().layouts, collectionIndexes: configuration().indexes,
      channelName: `p7-test-${crypto.randomUUID()}`,
    });
    return { client: value, diagnostics, writeRequests: () => writeRequests };
  }
  return { ...storage, env, call, scope, client };
}

describe("R2 Local Uploads benchmark safety", () => {
  it("does not generate random values while constructing a Worker in global scope", () => {
    const random = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      throw new Error("Random values are disallowed in Worker global scope");
    });
    try { expect(() => createHarness()).not.toThrow(); }
    finally { random.mockRestore(); }
  });

  it("fails closed while a deployment secret binding is unavailable", async () => {
    const test = await fixture();
    Reflect.deleteProperty(test.env, "P7_TOKEN");
    const response = await test.call("/p7/health", undefined, false);
    expect(response.status).toBe(401);
    expect(test.calls).toEqual({ get: 0, put: 0, delete: 0, list: 0 });
  });

  it("authenticates every fixture, application, verification, control and cleanup route before storage access", async () => {
    const test = await fixture();
    for (const route of [
      "/p7/fixtures", "/p7/verify", "/p7/final", "/p7/probe", "/p7/result",
      "/p7/command", "/p7/cleanup", "/p7/asset", "/p7/claim", "/p7/begin-pair",
      "/api/collections/notes/documents/note-000000",
    ]) expect((await test.call(route, {}, false)).status).toBe(401);
    expect(test.calls).toEqual({ get: 0, put: 0, delete: 0, list: 0 });
    expect((await test.call("/p7/jwks", undefined, false)).status).toBe(200);
  });

  it("makes regional execution claims single use and refuses foreign fixture keys atomically", async () => {
    const test = await fixture();
    expect((await test.call("/p7/claim", { region: "eastus" })).status).toBe(200);
    expect((await test.call("/p7/claim", { region: "eastus" })).status).toBe(409);
    const before = test.objects.size;
    expect((await test.call("/p7/fixtures", {
      objects: [{ key: "auth-v1/foreign", bytes: "eA==" }],
    })).status).toBe(500);
    expect(test.objects.size).toBe(before);
  });

  it("refuses cleanup when an unexpected prefix is present", async () => {
    const test = await fixture();
    await test.bucket.put("foreign/keep", new Uint8Array([1]));
    await test.bucket.put("p7-control/owned", new Uint8Array([2]));
    expect((await test.call("/p7/cleanup", {})).status).toBe(500);
    expect(test.objects.size).toBe(2);
    await test.bucket.delete("foreign/keep");
    expect((await test.call("/p7/cleanup", {})).status).toBe(200);
    expect(test.objects.size).toBe(0);
  });

  it("enforces native operation caps before issuing additional binding calls", async () => {
    const test = memoryBucket();
    const slot = { metrics: emptyMetrics(), maximumCalls: 2, busy: false };
    const bucket = meteredBucket(test.bucket, slot);
    await bucket.get("p7-control/one");
    await bucket.get("p7-control/two");
    await expect(bucket.get("p7-control/three")).rejects.toThrow("budget");
    expect(test.calls.get).toBe(2);
    expect(slot.metrics.calls).toBe(2);
  });

  it("persists one-shot pair intents and admits no further pairs after a stop command", async () => {
    const test = await fixture();
    const input = { collection: cells(1, "eastus")[0]!.collection, region: "eastus", step: 0 };
    expect(await (await test.call("/p7/begin-pair", input)).json()).toEqual({ allowed: false });
    await test.call("/p7/command", { kind: "run", replicate: 1 });
    expect(await (await test.call("/p7/begin-pair", input)).json()).toEqual({ allowed: true });
    expect((await test.call("/p7/begin-pair", input)).status).toBe(409);
    await test.call("/p7/command", { kind: "stop" });
    expect(await (await test.call("/p7/begin-pair", { ...input, step: 1 })).json()).toEqual({ allowed: false });
  });

  it("does not replay a transport-ambiguous committed mutation", async () => {
    const cell = cells(1, "eastus")[0]!;
    const test = await fixture(cell);
    const transport = await test.client(0, true);
    try {
      const sample = await measureMutation(transport.client, cell, 0, 2);
      expect(sample).toMatchObject({ acknowledged: false, error: "TypeError" });
      expect(transport.writeRequests()).toBe(1);
      expect(await (await test.call("/p7/verify", {
        collection: cell.collection, step: 0, revision: 2,
      })).json()).toMatchObject({ ok: true, actualRevision: 2 });
    } finally { await transport.client.dispose(); }
  });

  it("reserves concurrent work and charges unknown outcomes conservatively", () => {
    const budget = new Budget({ requests: 2, mutations: 1, calls: 5, putBytes: 20, deadline: Date.now() + 1000 });
    const first = budget.reserve(3, 10, true);
    expect(() => budget.reserve(3, 10)).toThrow("budget");
    first();
    expect(budget.used).toEqual({ requests: 1, mutations: 1, calls: 3, putBytes: 10 });
    const second = budget.reserve(2, 10);
    second({ ...emptyMetrics(), calls: 1, offeredPutBytes: 2 });
    expect(() => budget.reserve(1, 0)).toThrow("budget");
    expect(budget.used.calls).toBe(4);
    expect(() => second()).toThrow("already settled");
  });

  it("drains concurrent native reads before returning a classified collection failure", async () => {
    const test = await fixture();
    const nativeGet = test.bucket.get.bind(test.bucket);
    let unblock!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    test.bucket.get = async (key) => {
      calls += 1;
      if (key.endsWith("0.json")) throw new Error("synthetic-secret-provider-detail");
      if (key.endsWith("1.json")) { entered(); await blocked; }
      return nativeGet(key);
    };
    let completed = false;
    const pending = test.call("/p7/results", {
      keys: Array.from({ length: 8 }, (_, index) => `p7-control/frames/${index}.json`),
    }).then((response) => { completed = true; return response; });
    await started;
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(calls).toBe(4);
    unblock();
    const response = await pending;
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("synthetic-secret");
    expect(JSON.parse(text)).toMatchObject({
      classification: "storage", storageFailure: { operation: "get", name: "Error" }, calls: 8,
    });
    expect(JSON.parse(response.headers.get("x-p7-metrics")!)).toMatchObject({ calls: 8, gets: 8, errors: 1 });
  });

  it("collects and removes a mirrored multi-page journal with realistic value sizes", async () => {
    const tests = { A: await fixture(), B: await fixture() };
    const records = Array.from({ length: 1201 }, (_, index) => ({
      key: `p7-shakedown/frames/record-${String(index).padStart(4, "0")}.json`,
      value: { index, payload: "x".repeat(6144) },
    }));
    for (let offset = 0; offset < records.length; offset += 32) {
      await paired(async (arm) => {
        expect((await tests[arm].call("/p7/shakedown", { records: records.slice(offset, offset + 32) })).status).toBe(200);
      });
    }
    const maps = { A: new Map<string, unknown>(), B: new Map<string, unknown>() };
    const result = await collectMirrored(async (arm, route, value) => {
      const response = await tests[arm].call(route, value);
      expect(response.status).toBe(200);
      return response.json();
    }, maps, async () => {}, "p7-shakedown/");
    expect(result).toEqual({ observed: 1201, unmatched: [] });
    expect([...maps.A]).toEqual([...maps.B]);
    expect(maps.A.size).toBe(1201);
    expect(tests.A.calls.get).toBe(1201);
    expect(tests.A.calls.list).toBe(2);
    expect(tests.A.calls).toEqual(tests.B.calls);
    for (const test of Object.values(tests)) {
      while ((await (await test.call("/p7/shakedown", { cleanup: true })).json() as { deleted: number }).deleted) { /* Drain only the dedicated shakedown prefix. */ }
      expect(test.objects.size).toBe(0);
    }
  });

  it("does not publish a stopped budget while a failed cell has an active sibling", async () => {
    const budget = new Budget({ requests: 2, mutations: 0, calls: 4, putBytes: 0, deadline: Date.now() + 10_000 });
    const markers: Array<{ kind: string; pending?: unknown }> = [];
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    const work = (async () => {
      try {
        await settleAll([
          (async () => {
            const release = budget.reserve(2, 0);
            release({ ...emptyMetrics(), calls: 1 });
            throw new Error("synthetic cell failure");
          })(),
          (async () => {
            const release = budget.reserve(2, 0);
            await blocked;
            markers.push({ kind: "mutation-outcome" });
            release({ ...emptyMetrics(), calls: 2 });
          })(),
        ]);
      } finally { markers.push({ kind: "caller-stopped", pending: budget.pending }); }
    })();
    const rejected = expect(work).rejects.toThrow("synthetic cell failure");
    await Promise.resolve();
    await Promise.resolve();
    expect(markers).toEqual([]);
    expect(budget.accounted().calls).toBe(3);
    unblock();
    await rejected;
    expect(markers).toEqual([
      { kind: "mutation-outcome" },
      { kind: "caller-stopped", pending: { requests: 0, calls: 0, putBytes: 0 } },
    ]);
  });

  it("stops mutation admission at the trial deadline while preserving drain-time verification", async () => {
    const test = await fixture(cells(1, "eastus")[0]!);
    Object.assign(test.env, {
      P7_DEADLINE: String(Date.now() - 1), P7_CLEANUP_DEADLINE: String(Date.now() + 60_000),
    });
    const collection = cells(1, "eastus")[0]!.collection;
    expect((await test.call(`/api/collections/${collection}/documents/note-000000`, {})).status).toBe(500);
    expect(await (await test.call("/p7/verify", { collection, step: -1, revision: 1 })).json()).toMatchObject({ ok: true });
    expect(await (await test.call("/p7/begin-pair", { collection, region: "eastus", step: 0 })).json()).toEqual({ allowed: false });
  });

  it.each(["snapshot", "trie"] as const)("checks live conditional and concurrent-engine contracts for %s", async (layout) => {
    const test = await fixture();
    const cell = cells(1, "eastus").find((candidate) =>
      candidate.layout === layout && candidate.count === 128 && !candidate.indexCount)!;
    const response = await test.call("/p7/probe", { collection: cell.collection });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, winnerCount: 1, staleRejected: true, acknowledged: 2, retained: 2,
    });
  });
});

describe.each(["snapshot", "trie"] as const)("R2 Local Uploads real authority/client path: %s", (layout) => {
  it.each([0, 2])("qualifies fixture encryption, full-body timing, fresh reads and final indexes with %i indexes", async (indexCount) => {
    const cell = cells(1, "eastus").find((candidate) =>
      candidate.layout === layout && candidate.count === 128 && candidate.indexCount === indexCount)!;
    const test = await fixture(cell);
    const transport = await test.client(45);
    try {
      const sample = await measureMutation(transport.client, cell, 0, 2);
      expect(sample.acknowledged).toBe(true);
      expect(sample.elapsedMs).toBeGreaterThanOrEqual(40);
      expect(transport.writeRequests()).toBe(1);
      expect(transport.diagnostics).toHaveLength(1);
      expect(transport.diagnostics[0]).not.toBeNull();
      const verify = await test.call("/p7/verify", { collection: cell.collection, step: 0, revision: 2 });
      expect(await verify.json()).toMatchObject({ ok: true, freshStore: true, actualRevision: 2 });
      const final = await test.call("/p7/final", { collection: cell.collection, step: 0, revision: 2 });
      expect(await final.json()).toMatchObject({ ok: true, allDocumentsMatch: true, documentCount: 128 });

      if (indexCount) {
        const scope = await test.scope();
        const head = await scope.store.get((layout === "trie" ? trieHeadKey : snapshotHeadKey)(cell.collection));
        const parsed = JSON.parse(new TextDecoder().decode(head!.bytes)) as {
          indexes: Record<string, { hash: string }>;
        };
        const key = (layout === "trie" ? trieIndexKey : snapshotIndexKey)(
          cell.collection, "by-category", parsed.indexes["by-category"]!.hash,
        );
        const index = await scope.store.get(key);
        const page = JSON.parse(new TextDecoder().decode(index!.bytes)) as {
          projections: Record<string, { title: string }>;
        };
        page.projections["note-000001"]!.title = "corrupted non-target covering projection";
        await scope.store.put(key, new TextEncoder().encode(JSON.stringify(page)));
        const immediate = await test.call("/p7/verify", { collection: cell.collection, step: 0, revision: 2 });
        expect((await immediate.json() as { ok: boolean }).ok).toBe(true);
        const corrupted = await test.call("/p7/final", { collection: cell.collection, step: 0, revision: 2 });
        expect((await corrupted.json() as { ok: boolean }).ok).toBe(false);
        page.projections["note-000000"]!.title = "corrupted target covering projection";
        await scope.store.put(key, new TextEncoder().encode(JSON.stringify(page)));
        const corruptPoint = await test.call("/p7/verify", { collection: cell.collection, step: 0, revision: 2 });
        expect((await corruptPoint.json() as { ok: boolean }).ok).toBe(false);
      }
      const stale = await test.call("/p7/verify", { collection: cell.collection, step: 1, revision: 3 });
      expect((await stale.json() as { ok: boolean }).ok).toBe(false);
    } finally { await transport.client.dispose(); }
  });
});
