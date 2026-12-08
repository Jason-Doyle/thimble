import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { JsonDocument, JsonValue } from "../src/core.js";
import {
  IndexedDbObjectCache,
  MemoryObjectCache,
  TieredObjectCache,
  type PersistentObjectCache,
} from "../src/browser/cache.js";
import { ThimbleClient } from "../src/browser/client.js";
import type {
  JsonObjectReader,
  PointReadBundleReader,
  RemoteJsonObject,
} from "../src/browser/remote-reader.js";
import { HttpObjectReadError } from "../src/browser/remote-reader.js";
import {
  snapshotHeadKey,
  snapshotPageKey,
} from "../src/snapshot-protocol.js";
import {
  trieHeadKey,
  trieNodeKey,
  triePathFromHash,
} from "../src/trie-protocol.js";

describe("ThimbleDB browser client", () => {
  it.each(["trie", "snapshot"] as const)(
    "coalesces overlapping cold %s bundles and returns independent documents",
    async (layout) => {
      const fixture = coldBundleFixture(layout);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const bundleReader = {
        get: vi.fn(async () => {
          await gate;
          return structuredClone(fixture.result);
        }),
      };
      const cache = new TieredObjectCache(new MemoryObjectCache(), false);
      const reader = new FakeReader(fixture.objects);
      const client = new ThimbleClient({
        cache, reader, bundleReader, headTtlMs: 10_000,
        collectionLayouts: { products: layout }, channelName: uniqueName(),
      });
      const reads = Array.from({ length: 8 }, () => client.get("products", fixture.id));
      try {
        await vi.waitFor(() => expect(bundleReader.get).toHaveBeenCalled());
        release();
        const documents = await Promise.all(reads);
        expect(bundleReader.get).toHaveBeenCalledTimes(1);
        expect(reader.calls).toBe(0);
        expect(documents).toEqual(Array.from({ length: 8 }, () => fixture.document));
        documents[0]!.name = "Changed by one caller";
        expect(documents[1]).toEqual(fixture.document);
        expect(await client.get("products", fixture.id)).toEqual(fixture.document);
        expect(client.metrics()).toMatchObject({
          remoteReads: 1, bundleReads: 1, bundleBytes: 512, remoteBytes: 512,
        });
        await cache.clearAll();
        expect(await client.get("products", fixture.id)).toEqual(fixture.document);
        expect(bundleReader.get).toHaveBeenCalledTimes(2);
      } finally {
        release();
        await Promise.allSettled(reads);
        client.close();
        await cache.destroy();
      }
    },
  );

  it("evicts a shared bundle failure so a later cold read can retry", async () => {
    const fixture = coldBundleFixture("trie");
    const bundleReader = { get: vi.fn()
      .mockRejectedValueOnce(new HttpObjectReadError(503, "bundle"))
      .mockImplementation(async () => structuredClone(fixture.result)) };
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader: new FakeReader(fixture.objects), bundleReader,
      headTtlMs: 10_000, channelName: uniqueName(),
    });
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => client.get("products", fixture.id)),
      );
      expect(results.every((result) => result.status === "rejected" && result.reason.status === 503)).toBe(true);
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
      expect(await client.get("products", fixture.id)).toEqual(fixture.document);
      expect(bundleReader.get).toHaveBeenCalledTimes(2);
    } finally { client.close(); await cache.destroy(); }
  });

  it("coalesces a missing-document bundle without treating it as a fallback", async () => {
    const fixture = coldBundleFixture("snapshot");
    const bundleReader = { get: vi.fn(async () => ({
      ...structuredClone(fixture.result),
      bundle: { ...structuredClone(fixture.result.bundle), id: "missing", document: null },
    })) };
    const reader = new FakeReader(fixture.objects);
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader, bundleReader, headTtlMs: 10_000,
      collectionLayouts: { products: "snapshot" }, channelName: uniqueName(),
    });
    try {
      expect(await Promise.all(Array.from({ length: 8 }, () => client.get("products", "missing"))))
        .toEqual(Array(8).fill(null));
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
      expect(reader.calls).toBe(0);
      expect(client.metrics().bundleFallbacks).toBe(0);
    } finally { client.close(); await cache.destroy(); }
  });

  it("uses a newer cached write instead of joining an older in-flight bundle", async () => {
    const fixture = coldBundleFixture("snapshot");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bundleReader = { get: vi.fn(async () => {
      await gate;
      return structuredClone(fixture.result);
    }) };
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader: new FakeReader(new Map()), bundleReader, headTtlMs: 10_000,
      collectionLayouts: { products: "snapshot" }, channelName: uniqueName(),
    });
    const oldRead = client.get("products", fixture.id);
    const latest = { ...fixture.document, name: "Latest committed product" };
    try {
      await vi.waitFor(() => expect(bundleReader.get).toHaveBeenCalledTimes(1));
      await client.applyBundle({
        collection: "products", id: fixture.id, revision: 2, layout: "snapshot",
        document: latest,
        objects: [
          { key: snapshotHeadKey("products"), etag: "head-two",
            value: { revision: 2, snapshotHash: "page-two" } },
          { key: snapshotPageKey("products", "page-two"), etag: "page-two",
            value: { documents: { [fixture.id]: latest } } },
        ],
      });
      expect(await client.get("products", fixture.id)).toEqual(latest);
      release();
      expect(await oldRead).toEqual(fixture.document);
      expect(await client.get("products", fixture.id)).toEqual(latest);
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
    } finally { release(); await Promise.allSettled([oldRead]); client.close(); await cache.destroy(); }
  });

  it("shares only the overlapping bundle fallback and preserves object reads", async () => {
    const fixture = coldBundleFixture("trie");
    const bundleReader = { get: vi.fn(async () => ({ status: "fallback" as const })) };
    const reader = new FakeReader(fixture.objects);
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader, bundleReader, headTtlMs: 10_000, channelName: uniqueName(),
    });
    try {
      expect(await Promise.all(Array.from({ length: 8 }, () => client.get("products", fixture.id))))
        .toEqual(Array.from({ length: 8 }, () => fixture.document));
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
      expect(client.metrics().bundleFallbacks).toBe(1);
      expect(reader.calls).toBeGreaterThanOrEqual(4);
      expect(client.metrics().remoteReads).toBe(reader.calls + 1);
      await cache.clearAll();
      await client.get("products", fixture.id);
      expect(bundleReader.get).toHaveBeenCalledTimes(2);
    } finally { client.close(); await cache.destroy(); }
  });

  it.each([401, 403])("retains %s rejection for every coalesced bundle waiter", async (status) => {
    const fixture = coldBundleFixture("trie");
    const bundleReader = { get: vi.fn(async () => { throw new HttpObjectReadError(status, "bundle"); }) };
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader: new FakeReader(fixture.objects), bundleReader,
      headTtlMs: 10_000, channelName: uniqueName(),
    });
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => client.get("products", fixture.id)),
      );
      expect(results.every((result) => result.status === "rejected" && result.reason.status === status)).toBe(true);
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
      expect(await cache.get(trieHeadKey("products"))).toBeNull();
      expect(client.metrics().offlineFallbacks).toBe(0);
      await expect(client.get("products", fixture.id)).rejects.toThrow("logged out");
    } finally { client.close(); await cache.destroy(); }
  });

  it("does not share bundle work across client scopes", async () => {
    const fixture = coldBundleFixture("trie");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bundleReader = { get: vi.fn(async () => { await gate; return structuredClone(fixture.result); }) };
    const caches = [0, 1].map(() => new TieredObjectCache(new MemoryObjectCache(), false));
    const clients = caches.map((cache, index) => new ThimbleClient({
      cache, reader: new FakeReader(fixture.objects), bundleReader,
      scopeId: `scope:${index}`, headTtlMs: 10_000, channelName: uniqueName(),
    }));
    const reads = clients.map((client) => client.get("products", fixture.id));
    try {
      await vi.waitFor(() => expect(bundleReader.get).toHaveBeenCalledTimes(2));
      release();
      expect(await Promise.all(reads)).toEqual([fixture.document, fixture.document]);
    } finally {
      release(); await Promise.allSettled(reads);
      clients.forEach((client) => client.close());
      await Promise.all(caches.map((cache) => cache.destroy()));
    }
  });

  it("does not combine the same document ID in different collections", async () => {
    const fixtures = new Map(["products", "settings"].map((collection) =>
      [collection, coldBundleFixture("trie", collection)]));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bundleReader = { get: vi.fn(async (collection: string) => {
      await gate;
      return structuredClone(fixtures.get(collection)!.result);
    }) };
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader: new FakeReader(new Map()), bundleReader,
      headTtlMs: 10_000, channelName: uniqueName(),
    });
    const reads = [...fixtures].map(([collection, fixture]) => client.get(collection, fixture.id));
    try {
      await vi.waitFor(() => expect(bundleReader.get).toHaveBeenCalledTimes(2));
      release();
      expect(await Promise.all(reads)).toEqual([...fixtures.values()].map((fixture) => fixture.document));
    } finally { release(); await Promise.allSettled(reads); client.close(); await cache.destroy(); }
  });

  it("rejects every shared bundle waiter when logout precedes its response", async () => {
    const fixture = coldBundleFixture("trie");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bundleReader = { get: vi.fn(async () => { await gate; return structuredClone(fixture.result); }) };
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      cache, reader: new FakeReader(fixture.objects), bundleReader,
      headTtlMs: 10_000, channelName: uniqueName(),
    });
    const reads = Array.from({ length: 8 }, () => client.get("products", fixture.id));
    const outcomes = Promise.allSettled(reads);
    try {
      await vi.waitFor(() => expect(bundleReader.get).toHaveBeenCalled());
      await client.logout();
      release();
      expect((await outcomes).every((result) =>
        result.status === "rejected" && /logged out/.test(result.reason.message))).toBe(true);
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
      expect(await cache.get(trieHeadKey("products"))).toBeNull();
    } finally { release(); await outcomes; client.close(); await cache.destroy(); }
  });

  it("uses one cold read bundle and reuses its cached objects", async () => {
    const fixture = trieFixture("products", "product-bundle");
    const bundleReader = new FakeBundleReader({
      status: "found",
      bytes: 512,
      bundle: {
        collection: "products",
        id: fixture.id,
        revision: 1,
        document: fixture.document,
        objects: [...fixture.objects].map(([key, object]) => ({
          key,
          etag: object.etag,
          value: structuredClone(object.value),
        })),
        layout: "trie",
      },
    });
    const objectReader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader: objectReader,
      bundleReader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
    });

    await expect(
      client.get("products", fixture.id),
    ).resolves.toEqual(fixture.document);
    await expect(
      client.get("products", fixture.id),
    ).resolves.toEqual(fixture.document);

    expect(bundleReader.calls).toBe(1);
    expect(objectReader.calls).toBe(0);
    expect(client.metrics()).toMatchObject({
      remoteReads: 1,
      remoteBytes: 512,
      bundleReads: 1,
      bundleBytes: 512,
      bundleFallbacks: 0,
    });
  });

  it("falls back to individual objects when a bundle is unavailable", async () => {
    const fixture = trieFixture("products", "product-fallback");
    const bundleReader = new FakeBundleReader({
      status: "fallback",
    });
    const objectReader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader: objectReader,
      bundleReader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
    });

    await expect(
      client.get("products", fixture.id),
    ).resolves.toEqual(fixture.document);

    expect(bundleReader.calls).toBe(1);
    expect(objectReader.calls).toBe(4);
    expect(client.metrics()).toMatchObject({
      remoteReads: 5,
      bundleReads: 1,
      bundleFallbacks: 1,
    });
  });

  it("serves warm content reads from memory and revalidates HEAD", async () => {
    const fixture = trieFixture("products", "product-00001");
    const reader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 0,
      channelName: uniqueName(),
    });

    try {
      expect(await client.get("products", fixture.id)).toEqual(
        fixture.document,
      );
      expect(reader.calls).toBe(4);

      expect(await client.get("products", fixture.id)).toEqual(
        fixture.document,
      );
      expect(reader.calls).toBe(5);
      expect(client.metrics().notModified).toBe(1);
      expect(client.metrics().cache.memoryHits).toBeGreaterThan(0);
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it.each(["trie", "snapshot"] as const)(
    "starts the refreshed %s HEAD TTL when a slow 304 completes",
    async (layout) => {
      let now = 0;
      const nowSpy = vi
        .spyOn(Date, "now")
        .mockImplementation(() => now);
      const fixture =
        layout === "trie"
          ? trieFixture("products", "product-slow-304")
          : snapshotFixture(
              "products",
              "product-slow-304",
            );
      const reader = new FakeReader(
        fixture.objects,
        (key) => {
          if (key.endsWith("/HEAD.json")) {
            now += 1_500;
          }
        },
      );
      const cache = cacheFor("content", uniqueName());
      const client = new ThimbleClient({
        reader,
        cache,
        headTtlMs: 1_000,
        collectionLayouts: {
          products: layout,
        },
        channelName: uniqueName(),
      });

      try {
        await client.get("products", fixture.id);
        now = 1_001;
        await client.get("products", fixture.id);
        const callsAfterRevalidation = reader.calls;

        await client.get("products", fixture.id);

        expect(reader.calls).toBe(callsAfterRevalidation);
        expect(client.metrics().notModified).toBe(1);
      } finally {
        nowSpy.mockRestore();
        client.close();
        await cache.clearAll();
      }
    },
  );

  it("reads immutable snapshot collections through the same cache", async () => {
    const collection = "settings";
    const headKey = snapshotHeadKey(collection);
    const pageKey = snapshotPageKey(collection, "snapshot-one");
    const reader = new FakeReader(
      new Map([
        [
          headKey,
          {
            etag: "head",
            value: {
              revision: 1,
              snapshotHash: "snapshot-one",
            },
          },
        ],
        [
          pageKey,
          {
            etag: "page",
            value: {
              documents: {
                one: { id: "one", value: "snapshot" },
              },
            },
          },
        ],
      ]),
    );
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
      collectionLayouts: { settings: "snapshot" },
    });

    try {
      await expect(
        client.get(collection, "one"),
      ).resolves.toMatchObject({ value: "snapshot" });
      await expect(client.scan(collection)).resolves.toHaveLength(1);
      expect(reader.calls).toBe(2);
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it("rejects oversized snapshot scans from HEAD metadata before page fetch", async () => {
    const collection = "settings";
    const reader = new FakeReader(
      new Map([
        [
          snapshotHeadKey(collection),
          {
            etag: "head",
            value: {
              revision: 1,
              snapshotHash: "snapshot-large",
              records: 2,
              tombstones: 0,
              decodedBytes: 100,
            },
          },
        ],
        [
          snapshotPageKey(collection, "snapshot-large"),
          {
            etag: "page",
            value: {
              documents: {
                one: { id: "one" },
                two: { id: "two" },
              },
            },
          },
        ],
      ]),
    );
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
      collectionLayouts: { settings: "snapshot" },
    });

    try {
      await expect(
        client.collection("settings").query({
          version: 1,
          maxScanDocuments: 1,
        }),
      ).rejects.toThrow("above the configured maximum");
      expect(reader.calls).toBe(1);
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it("validates snapshot tombstone metadata before bounded queries", async () => {
    const collection = "settings";
    const page = {
      documents: {
        one: { id: "one", value: "visible" },
        two: {
          id: "two",
          __thimbleTombstone: {
            deletedAt: "2026-09-24T00:00:00.000Z",
            restoreUntil: "2026-10-24T00:00:00.000Z",
            purgeAfter: "2026-10-31T00:00:00.000Z",
          },
          document: { id: "two", value: "deleted" },
        },
      },
    };
    const reader = new FakeReader(
      new Map([
        [
          snapshotHeadKey(collection),
          {
            etag: "head",
            value: {
              revision: 2,
              snapshotHash: "snapshot-deleted",
              records: 2,
              tombstones: 1,
              decodedBytes: Buffer.byteLength(
                JSON.stringify(page),
              ),
            },
          },
        ],
        [
          snapshotPageKey(collection, "snapshot-deleted"),
          {
            etag: "page",
            value: page,
          },
        ],
      ]),
    );
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
      collectionLayouts: { settings: "snapshot" },
    });

    try {
      await expect(
        client.collection("settings").query({
          version: 1,
          maxScanDocuments: 1,
        }),
      ).resolves.toMatchObject({
        documents: [{ id: "one", value: "visible" }],
        scannedDocuments: 1,
      });
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it.each([
    [
      "stored records",
      {
        records: 1_001,
        tombstones: 1_000,
        decodedBytes: 100,
        maximum: 1,
      },
    ],
    [
      "tombstones",
      {
        records: 1_002,
        tombstones: 1_001,
        decodedBytes: 100,
        maximum: 2_000,
      },
    ],
    [
      "decoded bytes",
      {
        records: 1,
        tombstones: 0,
        decodedBytes: 16 * 1024 * 1024 + 1,
        maximum: 1,
      },
    ],
  ])(
    "rejects snapshot %s bounds before page fetch",
    async (_label, metadata) => {
      const collection = "settings";
      const reader = new FakeReader(
        new Map([
          [
            snapshotHeadKey(collection),
            {
              etag: "head",
              value: {
                revision: 1,
                snapshotHash: "snapshot-oversized",
                records: metadata.records,
                tombstones: metadata.tombstones,
                decodedBytes: metadata.decodedBytes,
              },
            },
          ],
          [
            snapshotPageKey(collection, "snapshot-oversized"),
            {
              etag: "page",
              value: {
                documents: {
                  one: { id: "one" },
                },
              },
            },
          ],
        ]),
      );
      const cache = cacheFor("content", uniqueName());
      const client = new ThimbleClient({
        reader,
        cache,
        headTtlMs: 10_000,
        channelName: uniqueName(),
        collectionLayouts: { settings: "snapshot" },
      });

      try {
        await expect(
          client.collection("settings").query({
            version: 1,
            maxScanDocuments: metadata.maximum,
          }),
        ).rejects.toThrow(
          "stored-record, tombstone, or byte limits",
        );
        expect(reader.calls).toBe(1);
      } finally {
        client.close();
        await cache.clearAll();
      }
    },
  );

  it("caches only routing objects under the locations policy", async () => {
    const fixture = trieFixture("products", "product-00002");
    const reader = new FakeReader(fixture.objects);
    const cache = cacheFor("locations", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
    });

    try {
      await client.get("products", fixture.id);
      expect(reader.calls).toBe(4);

      await client.get("products", fixture.id);
      expect(reader.calls).toBe(5);
      expect(client.metrics().cache.memoryHits).toBe(3);
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it("restores cached content from IndexedDB after memory is cleared", async () => {
    const fixture = trieFixture("products", "product-00003");
    const reader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
    });

    try {
      await client.get("products", fixture.id);
      expect(reader.calls).toBe(4);

      client.clearMemory();
      await client.get("products", fixture.id);

      expect(reader.calls).toBe(4);
      expect(client.metrics().cache.indexedDbHits).toBe(4);
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it("uses a cached HEAD and immutable nodes when revalidation is offline", async () => {
    const fixture = trieFixture("products", "product-00004");
    const reader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 0,
      channelName: uniqueName(),
    });

    try {
      await client.get("products", fixture.id);
      reader.offline = true;

      expect(await client.get("products", fixture.id)).toEqual(
        fixture.document,
      );
      expect(client.metrics().offlineFallbacks).toBe(1);
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it.each([false, true])("rejects unauthorized cached reads (bounded=%s)", async (bounded) => {
    const firstFixture = trieFixture("products", "product-auth");
    const secondFixture = trieFixture("customers", "customer-auth");
    const reader = new FakeReader(
      new Map([
        ...firstFixture.objects,
        ...secondFixture.objects,
      ]),
    );
    const cache = cacheFor("content", uniqueName(), bounded);
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 0,
      channelName: uniqueName(),
    });

    try {
      await client.get("products", firstFixture.id);
      await client.get("customers", secondFixture.id);
      reader.error = new HttpObjectReadError(
        401,
        trieHeadKey("products"),
      );

      await expect(
        client.get("products", firstFixture.id),
      ).rejects.toMatchObject({
        status: 401,
      });
      expect(client.metrics().offlineFallbacks).toBe(0);
      await expect(
        client.get("customers", secondFixture.id),
      ).rejects.toThrow("logged out");
    } finally {
      client.close();
      await cache.clearAll();
    }
  });

  it("broadcasts logout across scope-specific clients", async () => {
    const sessionChannelName = uniqueName();
    const first = new ThimbleClient({
      reader: new FakeReader(new Map()),
      cache: cacheFor("content", uniqueName()),
      headTtlMs: 0,
      scopeId: "user:first",
      channelName: uniqueName(),
      sessionChannelName,
    });
    const second = new ThimbleClient({
      reader: new FakeReader(new Map()),
      cache: cacheFor("content", uniqueName()),
      headTtlMs: 0,
      scopeId: "tenant:second",
      channelName: uniqueName(),
      sessionChannelName,
    });

    await first.logout();
    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(
      second.get("products", "one"),
    ).rejects.toThrow("logged out");
  });

  it.each([false, true])("clearing objects preserves another tab's device key (bounded=%s)", async (bounded) => {
    const databaseName = uniqueName();
    const first = cacheFor("content", databaseName, bounded);
    const second = cacheFor("content", databaseName, bounded);
    const third = cacheFor("content", databaseName, bounded);
    const now = Date.now();

    await first.set({
      key: "objects/first",
      etag: "one",
      value: { id: "first" },
      cachedAt: now,
      checkedAt: now,
      immutable: true,
    });

    expect(await second.get("objects/first")).not.toBeNull();

    await first.clearAll();
    await second.set({
      key: "objects/second",
      etag: "two",
      value: { id: "second" },
      cachedAt: now,
      checkedAt: now,
      immutable: true,
    });

    expect(await third.get("objects/second")).toMatchObject({
      value: { id: "second" },
    });
    await third.clearAll();
  });

  it("uses one persisted device key during concurrent first use without Web Locks", async () => {
    const databaseName = uniqueName();
    const first = cacheFor("content", databaseName);
    const second = cacheFor("content", databaseName);
    const now = Date.now();
    await Promise.all([
      first.set({
        key: "objects/one",
        etag: "one",
        value: { id: "one" },
        cachedAt: now,
        checkedAt: now,
        immutable: true,
      }),
      second.set({
        key: "objects/two",
        etag: "two",
        value: { id: "two" },
        cachedAt: now,
        checkedAt: now,
        immutable: true,
      }),
    ]);

    const fresh = cacheFor("content", databaseName);
    expect(await fresh.get("objects/one")).toMatchObject({
      value: { id: "one" },
    });
    expect(await fresh.get("objects/two")).toMatchObject({
      value: { id: "two" },
    });
    await fresh.clearAll();
  });

  it.each([false, true])("destroys scope data and blocks reads after logout (bounded=%s)", async (bounded) => {
    const fixture = trieFixture("products", "product-00005");
    const reader = new FakeReader(fixture.objects);
    const databaseName = uniqueName();
    const cache = cacheFor("content", databaseName, bounded);
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      scopeId: "user:test",
      channelName: uniqueName(),
    });

    await client.get("products", fixture.id);
    await client.logout();

    await expect(
      client.get("products", fixture.id),
    ).rejects.toThrow("logged out");
    const fresh = cacheFor("content", databaseName);
    expect(
      await fresh.get(trieHeadKey("products")),
    ).toBeNull();
    await fresh.clearAll();
  });

  it("destroys dormant legacy cache namespaces for one authority", async () => {
    const databaseName = uniqueName();
    const authority =
      "local:https://authority.example.test:/api/objects";
    const legacy = new IndexedDbObjectCache(
      `${authority}:user:legacy`,
      databaseName,
    );
    const other = new IndexedDbObjectCache(
      "local:https://other.example.test:/api/objects:user:other",
      databaseName,
    );
    const now = Date.now();
    await legacy.set({
      key: "content-snapshot/notes/HEAD.json",
      etag: "legacy",
      value: { revision: 1, snapshotHash: null },
      cachedAt: now,
      checkedAt: now,
      immutable: false,
    });
    await other.set({
      key: "content-snapshot/notes/HEAD.json",
      etag: "other",
      value: { revision: 1, snapshotHash: null },
      cachedAt: now,
      checkedAt: now,
      immutable: false,
    });

    await IndexedDbObjectCache.destroyNamespaces(
      `${authority}:`,
      databaseName,
    );

    await expect(
      new IndexedDbObjectCache(
        `${authority}:user:legacy`,
        databaseName,
      ).get("content-snapshot/notes/HEAD.json"),
    ).resolves.toBeNull();
    await expect(
      new IndexedDbObjectCache(
        "local:https://other.example.test:/api/objects:user:other",
        databaseName,
      ).get("content-snapshot/notes/HEAD.json"),
    ).resolves.toMatchObject({
      etag: "other",
    });
    await other.destroy();
  });

  it("keeps read access after a denied write", async () => {
    const fixture = trieFixture("products", "product-read-only");
    const cache = cacheFor("content", uniqueName());
    let authorityCleanup = 0;
    const client = new ThimbleClient({
      reader: new FakeReader(fixture.objects),
      cache,
      headTtlMs: 10_000,
      scopeId: "tenant:read-only",
      channelName: uniqueName(),
      fetchImplementation: (async () =>
        Response.json(
          {
            error: "scope_denied",
            message: "Access was denied",
          },
          { status: 403 },
        )) as typeof fetch,
      onAuthorityLogout: () => {
        authorityCleanup += 1;
      },
    });

    await expect(
      client.get("products", fixture.id),
    ).resolves.toEqual(fixture.document);
    await expect(
      client.write("products", fixture.id, fixture.document),
    ).rejects.toThrow("Write failed with 403");
    await expect(
      client.get("products", fixture.id),
    ).resolves.toEqual(fixture.document);
    expect(authorityCleanup).toBe(0);

    await client.logout();
    expect(authorityCleanup).toBe(1);
  });

  it("still performs authority cleanup after a scope read denial", async () => {
    const fixture = trieFixture("products", "product-revoked");
    const reader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    let authorityCleanup = 0;
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 0,
      scopeId: "tenant:revoked",
      channelName: uniqueName(),
      sessionChannelName: uniqueName(),
      onAuthorityLogout: () => {
        authorityCleanup += 1;
      },
    });

    await client.get("products", fixture.id);
    reader.error = new HttpObjectReadError(
      403,
      trieHeadKey("products"),
    );
    await expect(
      client.get("products", fixture.id),
    ).rejects.toMatchObject({ status: 403 });
    expect(authorityCleanup).toBe(0);

    await client.logout();
    expect(authorityCleanup).toBe(1);
  });

  it.each(["close", "dispose", "logout", "layout"] as const)(
    "retires the expiry timer on %s and leaves later sessions alone",
    async (operation) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const cache = new TieredObjectCache(new MemoryObjectCache(), false);
      const cleanup = vi.fn(async () => {});
      const destroyed = vi.fn(async () => {});
      const client = new ThimbleClient({
        reader: new FakeReader(new Map()), cache, headTtlMs: 1_000,
        keyExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        channelName: uniqueName(), sessionChannelName: uniqueName(),
        onAuthorityLogout: cleanup, onCacheDestroyed: destroyed,
      });
      try {
        expect(vi.getTimerCount()).toBe(1);
        if (operation === "close") client.close();
        else if (operation === "dispose") await client.dispose();
        else if (operation === "logout") await client.logout();
        else await expect(client.applyBundle({
          collection: "notes", id: "one", revision: 1,
          document: null, objects: [], layout: "snapshot",
        })).rejects.toThrow("layout changed");
        expect(vi.getTimerCount()).toBe(0);
        const authorityCalls = cleanup.mock.calls.length;
        const cacheCalls = destroyed.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_001);
        await expect(client.get("notes", "one")).rejects.toThrow("logged out");
        await vi.advanceTimersByTimeAsync(0);
        expect(cleanup).toHaveBeenCalledTimes(authorityCalls);
        expect(destroyed).toHaveBeenCalledTimes(cacheCalls);
      } finally {
        client.close();
        await cache.destroy();
        vi.useRealTimers();
      }
    },
  );

  it("expires only its local key context, not a replacement authority session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const cleanup = vi.fn(async () => {});
    const expired = vi.fn();
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()), cache, headTtlMs: 1_000,
      keyExpiresAt: new Date(Date.now() + 1_000).toISOString(),
      channelName: uniqueName(), sessionChannelName: uniqueName(),
      onAuthorityLogout: cleanup, onLogout: expired,
    });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(client.get("notes", "one")).rejects.toThrow("logged out");
      await vi.advanceTimersByTimeAsync(0);
      expect(expired).toHaveBeenCalledTimes(1);
      expect(cleanup).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      client.close();
      await cache.destroy();
      vi.useRealTimers();
    }
  });

  it("reschedules long key deadlines rather than expiring at the timeout clamp", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const maximumDelay = 2_147_483_647;
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const cleanup = vi.fn(async () => {});
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()), cache, headTtlMs: 1_000,
      keyExpiresAt: new Date(Date.now() + maximumDelay + 1_000).toISOString(),
      channelName: uniqueName(), onAuthorityLogout: cleanup,
    });
    try {
      await vi.advanceTimersByTimeAsync(maximumDelay);
      await expect(client.get("notes", "one")).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(client.get("notes", "one")).rejects.toThrow("logged out");
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      client.close();
      await cache.destroy();
      vi.useRealTimers();
    }
  });

  it("fails closed for an invalid key deadline without leaving a timer", async () => {
    vi.useFakeTimers();
    const reader = new FakeReader(new Map());
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const cleanup = vi.fn(async () => {});
    const client = new ThimbleClient({
      reader, cache, headTtlMs: 1_000, keyExpiresAt: "invalid",
      channelName: uniqueName(), onAuthorityLogout: cleanup,
    });
    try {
      await expect(client.get("notes", "one")).rejects.toThrow("logged out");
      expect(reader.calls).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      client.close();
      await cache.destroy();
      vi.useRealTimers();
    }
  });

  it.each((["close", "dispose"] as const).flatMap((operation) =>
    ([401, 403] as const).map((status) => ({ operation, status })),
  ))("ignores late $status cleanup side effects after $operation", async ({ operation, status }) => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const failure = new HttpObjectReadError(status, trieHeadKey("notes"));
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const cleanup = vi.fn(async () => {});
    const destroyed = vi.fn(async () => {});
    const client = new ThimbleClient({
      reader: { async get() { entered(); await gate; throw failure; } },
      cache, headTtlMs: 1_000, channelName: uniqueName(), sessionChannelName: uniqueName(),
      onAuthorityLogout: cleanup, onCacheDestroyed: destroyed,
    });
    const pending = client.get("notes", "one");
    const settled = Promise.allSettled([pending]);
    try {
      await started;
      if (operation === "close") client.close();
      else await client.dispose();
      const cacheCalls = destroyed.mock.calls.length;
      release();
      await expect(pending).rejects.toBe(failure);
      expect(cleanup).not.toHaveBeenCalled();
      expect(destroyed).toHaveBeenCalledTimes(cacheCalls);
    } finally {
      release();
      await settled;
      client.close();
      await cache.destroy();
    }
  });

  it("can explicitly log out and notify peers after local disposal", async () => {
    const sessionName = uniqueName();
    const receiver = new BroadcastChannel(sessionName);
    let notified = false;
    receiver.onmessage = event => { if (event.data?.type === "logout") notified = true; };
    const cleanup = vi.fn(async () => {});
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()), cache, headTtlMs: 1_000,
      channelName: uniqueName(), sessionChannelName: sessionName, onAuthorityLogout: cleanup,
    });
    try {
      await client.dispose();
      await expect(client.logout()).resolves.toBeUndefined();
      await vi.waitFor(() => expect(notified).toBe(true));
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      receiver.close();
      client.close();
      await cache.destroy();
    }
  });

  it("does not roll cached HEAD backwards when bundles arrive out of order", async () => {
    const cache = cacheFor("content", uniqueName());
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()),
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
    });
    const headKey = trieHeadKey("products");

    await client.applyBundle({
      collection: "products",
      id: "one",
      revision: 2,
      document: null,
      objects: [
        {
          key: headKey,
          etag: "two",
          value: { revision: 2, rootHash: "root-two" },
        },
      ],
    });
    await client.applyBundle({
      collection: "products",
      id: "one",
      revision: 1,
      document: null,
      objects: [
        {
          key: headKey,
          etag: "one",
          value: { revision: 1, rootHash: "root-one" },
        },
      ],
    });

    expect(await cache.get(headKey)).toMatchObject({
      value: { revision: 2, rootHash: "root-two" },
    });
    client.close();
    await cache.clearAll();
  });

  it("does not repopulate cache when a write finishes after logout", async () => {
    const cache = cacheFor("content", uniqueName());
    let resolveFetch:
      | ((response: Response) => void)
      | undefined;
    const delayedFetch = () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()),
      cache,
      headTtlMs: 10_000,
      scopeId: "user:test",
      channelName: uniqueName(),
      fetchImplementation: delayedFetch as typeof fetch,
    });
    const write = client.write("products", "one", {
      id: "one",
      value: "late",
    });
    const rejection = expect(write).rejects.toThrow("logged out");
    await client.logout();
    resolveFetch?.(
      new Response(
        JSON.stringify({
          collection: "products",
          id: "one",
          revision: 1,
          document: { id: "one", value: "late" },
          objects: [
            {
              key: trieHeadKey("products"),
              etag: "one",
              value: { revision: 1, rootHash: "root" },
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    await rejection;
    expect(await cache.get(trieHeadKey("products"))).toBeNull();
  });

  it("does not return or cache a delayed read after logout", async () => {
    const fixture = trieFixture("products", "product-00006");
    let resolveRead:
      | ((value: RemoteJsonObject) => void)
      | undefined;
    const reader: JsonObjectReader = {
      get: async () =>
        new Promise<RemoteJsonObject>((resolve) => {
          resolveRead = resolve;
        }),
    };
    const databaseName = uniqueName();
    const cache = cacheFor("content", databaseName);
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 0,
      scopeId: "user:test",
      channelName: uniqueName(),
    });

    const read = client.get("products", fixture.id);
    const rejection = expect(read).rejects.toThrow("logged out");
    await client.logout();
    const head = fixture.objects.get(trieHeadKey("products"))!;
    resolveRead?.({
      status: "found",
      key: trieHeadKey("products"),
      etag: head.etag,
      value: structuredClone(head.value),
      bytes: 32,
    });

    await rejection;
    const fresh = cacheFor("content", databaseName);
    expect(
      await fresh.get(trieHeadKey("products")),
    ).toBeNull();
    await fresh.clearAll();
  });

  it("reports persistent cache purge failures during logout", async () => {
    const failure = new DOMException("blocked", "InvalidStateError");
    const persistent: PersistentObjectCache = {
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
      clear: async () => undefined,
      destroy: async () => {
        throw failure;
      },
    };
    const cache = new TieredObjectCache(
      new MemoryObjectCache(),
      persistent,
    );
    let logoutError: unknown;
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()),
      cache,
      headTtlMs: 1_000,
      channelName: uniqueName(),
      onLogout: (error) => {
        logoutError = error;
      },
    });

    await expect(client.logout()).rejects.toBe(failure);
    expect(logoutError).toBe(failure);
    await expect(
      client.get("products", "one"),
    ).rejects.toThrow("logged out");
  });

  it("retries failed non-broadcast disposal cleanup", async () => {
    const failure = new DOMException("blocked", "InvalidStateError");
    let attempts = 0;
    let logoutCallbacks = 0;
    const persistent: PersistentObjectCache = {
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
      clear: async () => undefined,
      destroy: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw failure;
        }
      },
    };
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()),
      cache: new TieredObjectCache(
        new MemoryObjectCache(),
        persistent,
      ),
      headTtlMs: 1_000,
      channelName: uniqueName(),
      onLogout: () => {
        logoutCallbacks += 1;
      },
    });

    await expect(client.dispose()).rejects.toBe(failure);
    await expect(client.dispose()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
    expect(logoutCallbacks).toBe(0);
  });

  it.each((["single", "batch"] as const).flatMap((operation) => [
    { operation, kind: "non-finite", value: () => [Infinity], error: "non-finite number" },
    { operation, kind: "sparse", value: () => new Array<JsonValue>(2), error: "sparse array" },
    { operation, kind: "undefined array", value: () => [undefined] as unknown as JsonValue[], error: "undefined array value" },
  ]))("rejects $kind $operation values before JSON can turn them into null", async ({ operation, value, error }) => {
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const fetchImplementation = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        id: string;
        documents: Array<{ id: string }>;
      };
      const common = {
        collection: "notes", revision: 1, layout: "trie", objects: [{
          key: trieHeadKey("notes"), etag: "head",
          value: { revision: 1, rootHash: null },
        }],
      };
      return Response.json(operation === "single"
        ? { ...common, id: body.id, document: body }
        : { ...common, version: 1, documents: body.documents, cacheComplete: false });
    });
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()), cache, headTtlMs: 1_000,
      mutationBatchBaseUrl: "/api/mutation-batches", channelName: uniqueName(),
      fetchImplementation,
    });
    try {
      const document = { id: "overflow", nested: value() };
      await expect(operation === "single"
        ? client.write("notes", document.id, document)
        : client.writeBatch("notes", [document])).rejects.toThrow(error);
      expect(fetchImplementation).not.toHaveBeenCalled();
    } finally {
      client.close();
      await cache.destroy();
    }
  });

  it.each(["single", "batch"] as const)("captures %s inputs before an asynchronous layout check", async (operation) => {
    let enterConfig!: () => void;
    let releaseConfig!: () => void;
    let enterRequest!: () => void;
    let releaseResponse!: () => void;
    const configEntered = new Promise<void>((resolve) => { enterConfig = resolve; });
    const configGate = new Promise<void>((resolve) => { releaseConfig = resolve; });
    const requestEntered = new Promise<void>((resolve) => { enterRequest = resolve; });
    const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
    let sentBody: unknown;
    const cache = new TieredObjectCache(new MemoryObjectCache(), false);
    const client = new ThimbleClient({
      reader: new FakeReader(new Map()), cache, headTtlMs: 1_000,
      layoutGeneration: "same", scopeKeyId: null,
      configurationUrl: "https://authority.example.test/api/config",
      writeBaseUrl: "https://authority.example.test",
      mutationBatchBaseUrl: "https://authority.example.test/api/mutation-batches",
      channelName: uniqueName(),
      fetchImplementation: async (input, init) => {
        if (new URL(String(input)).pathname === "/api/config") {
          enterConfig();
          await configGate;
          return Response.json({ layoutGeneration: "same", scope: { keyId: null } });
        }
        const body = JSON.parse(String(init?.body)) as JsonDocument & { documents: JsonDocument[] };
        sentBody = body;
        enterRequest();
        await responseGate;
        const common = {
          collection: "notes", revision: 1, layout: "trie", objects: [{
            key: trieHeadKey("notes"), etag: "head", value: { revision: 1, rootHash: null },
          }],
        };
        return Response.json(operation === "single"
          ? { ...common, id: body.id, document: body }
          : { ...common, version: 1, documents: body.documents, cacheComplete: false });
      },
    });
    const document = { id: "original", nested: { value: "before" } };
    const pending = operation === "single"
      ? client.write("notes", document.id, document)
      : client.writeBatch("notes", [document]);
    const settled = Promise.allSettled([pending]);
    try {
      await configEntered;
      document.id = "changed";
      document.nested.value = "after";
      releaseConfig();
      await requestEntered;
      const expected = { id: "original", nested: { value: "before" } };
      expect(sentBody).toEqual(operation === "single" ? expected : { version: 1, documents: [expected] });
      document.id = "changed-again";
      releaseResponse();
      await expect(pending).resolves.toMatchObject({ collection: "notes" });
    } finally {
      releaseConfig();
      releaseResponse();
      await settled;
      client.close();
      await cache.destroy();
    }
  });

  it.each(["ordinary", "folder/note", "folder/../victim"])(
    "keeps the complete document ID when deleting and restoring %s",
    async (id) => {
      const requests: Request[] = [];
      const cache = new TieredObjectCache(new MemoryObjectCache(), false);
      const client = new ThimbleClient({
        reader: new FakeReader(new Map()),
        cache,
        headTtlMs: 1_000,
        writeBaseUrl: "https://authority.example.test",
        channelName: uniqueName(),
        fetchImplementation: async (input, init) => {
          requests.push(new Request(input, init));
          return Response.json({
            collection: "notes", id, revision: 1,
            document: null, objects: [], layout: "trie",
          });
        },
      });
      try {
        await client.delete("notes", id);
        await client.restore("notes", id);
        expect(requests.map((request) => {
          const route = /^\/api\/collections\/notes\/documents\/([^/]+)(\/restore)?$/.exec(
            new URL(request.url).pathname,
          );
          return {
            method: request.method,
            id: route ? decodeURIComponent(route[1]!) : null,
            action: route?.[2] ?? "",
          };
        })).toEqual([
          { method: "DELETE", id, action: "" },
          { method: "POST", id, action: "/restore" },
        ]);
      } finally {
        client.close();
        await cache.destroy();
      }
    },
  );

  it("rejects stale layout clients before reading retired data", async () => {
    const fixture = trieFixture("products", "product-layout");
    const reader = new FakeReader(fixture.objects);
    const cache = cacheFor("content", uniqueName());
    let changed = false;
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
      layoutGeneration: "old",
      configurationUrl: "/api/config",
      collectionLayouts: { products: "trie" },
      fetchImplementation: (async () =>
        new Response(
          JSON.stringify({ layoutGeneration: "new" }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        )) as typeof fetch,
      onLayoutChange: () => {
        changed = true;
      },
    });

    await expect(
      client.get("products", fixture.id),
    ).rejects.toThrow("configuration changed");
    expect(reader.calls).toBe(0);
    expect(changed).toBe(true);
  });

  it("rejects clients after the active scope key changes", async () => {
    const reader = new FakeReader(new Map());
    const cache = cacheFor("content", uniqueName());
    let changed = false;
    const client = new ThimbleClient({
      reader,
      cache,
      headTtlMs: 10_000,
      channelName: uniqueName(),
      layoutGeneration: "same",
      configurationUrl: "/api/config",
      scopeKeyId: "user:u:v1",
      collectionLayouts: { products: "trie" },
      fetchImplementation: (async () =>
        Response.json({
          layoutGeneration: "same",
          scope: {
            keyId: "user:u:v2",
          },
        })) as typeof fetch,
      onLayoutChange: () => {
        changed = true;
      },
    });

    await expect(
      client.get("products", "one"),
    ).rejects.toThrow("configuration changed");
    expect(reader.calls).toBe(0);
    expect(changed).toBe(true);
  });
});

class FakeReader implements JsonObjectReader {
  calls = 0;
  offline = false;
  error: Error | null = null;

  constructor(
    private readonly objects: Map<
      string,
      { etag: string; value: JsonValue }
    >,
    private readonly beforeNotModified?: (
      key: string,
    ) => void,
  ) {}

  async get(
    key: string,
    ifNoneMatch?: string,
  ): Promise<RemoteJsonObject> {
    this.calls += 1;
    if (this.offline) {
      throw new Error("offline");
    }

    if (this.error) {
      throw this.error;
    }
    const object = this.objects.get(key);
    if (!object) {
      return { status: "missing", key };
    }
    if (ifNoneMatch === object.etag) {
      this.beforeNotModified?.(key);
      return {
        status: "not-modified",
        key,
        etag: object.etag,
      };
    }
    return {
      status: "found",
      key,
      etag: object.etag,
      value: structuredClone(object.value),
      bytes: Buffer.byteLength(JSON.stringify(object.value)),
    };
  }
}

class FakeBundleReader implements PointReadBundleReader {
  calls = 0;

  constructor(
    private readonly result:
      | {
          status: "found";
          bundle: import("../src/trie-protocol.js").TrieReadBundle;
          bytes: number;
        }
      | { status: "fallback" },
  ) {}

  get() {
    this.calls += 1;
    return Promise.resolve(structuredClone(this.result));
  }
}

function cacheFor(
  policy: "content" | "locations",
  databaseName: string,
  bounded = false,
): TieredObjectCache {
  return new TieredObjectCache(
    new MemoryObjectCache(),
    new IndexedDbObjectCache(
      "test",
      databaseName,
      bounded
        ? { maxEntries: 16, maxBytes: 1024 * 1024 }
        : undefined,
    ),
    policy,
  );
}

function trieFixture(collection: string, id: string) {
  const hash = createHash("sha256").update(id).digest("hex");
  const [first, second] = triePathFromHash(hash);
  const document = {
    id,
    name: "Cached product",
    priceCents: 1_200,
  };
  const head = { revision: 1, rootHash: "root-hash" };
  const root = {
    kind: "root",
    children: { [first]: "branch-hash" },
  };
  const branch = {
    kind: "branch",
    children: { [second]: "leaf-hash" },
  };
  const leaf = {
    kind: "leaf",
    documents: { [id]: document },
  };
  return {
    id,
    document,
    objects: new Map<string, { etag: string; value: JsonValue }>([
      [
        trieHeadKey(collection),
        { etag: "head-etag", value: head },
      ],
      [
        trieNodeKey(collection, "root-hash"),
        { etag: "root-etag", value: root },
      ],
      [
        trieNodeKey(collection, "branch-hash"),
        { etag: "branch-etag", value: branch },
      ],
      [
        trieNodeKey(collection, "leaf-hash"),
        { etag: "leaf-etag", value: leaf },
      ],
    ]),
  };
}

function snapshotFixture(
  collection: string,
  id: string,
) {
  const document = {
    id,
    name: "Cached product",
    priceCents: 1_200,
  };
  return {
    id,
    document,
    objects: new Map<
      string,
      { etag: string; value: JsonValue }
    >([
      [
        snapshotHeadKey(collection),
        {
          etag: "snapshot-head-etag",
          value: {
            revision: 1,
            snapshotHash: "snapshot-hash",
          },
        },
      ],
      [
        snapshotPageKey(
          collection,
          "snapshot-hash",
        ),
        {
          etag: "snapshot-page-etag",
          value: {
            documents: { [id]: document },
          },
        },
      ],
    ]),
  };
}

function uniqueName(): string {
  return `thimbledb-test-${crypto.randomUUID()}`;
}

function coldBundleFixture(
  layout: "trie" | "snapshot",
  collection = "products",
) {
  const fixture = layout === "trie"
    ? trieFixture(collection, "product-coalesced")
    : snapshotFixture(collection, "product-coalesced");
  return {
    ...fixture,
    result: {
      status: "found" as const, bytes: 512,
      bundle: {
        collection, id: fixture.id, revision: 1,
        document: fixture.document, layout,
        objects: [...fixture.objects].map(([key, object]) => ({
          key, etag: object.etag, value: structuredClone(object.value),
        })),
      },
    },
  };
}
