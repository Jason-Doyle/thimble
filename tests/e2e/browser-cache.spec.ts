import { expect, test } from "@playwright/test";
import type {
  IndexedDbObjectCache,
  TieredObjectCache,
} from "../../src/browser/cache.js";
import type { JsonObjectReader } from "../../src/browser/remote-reader.js";
import type { JsonValue } from "../../src/core.js";

type QuotaTestWindow = typeof globalThis & {
  quotaCache: TieredObjectCache;
  quotaPersistent: IndexedDbObjectCache;
};

test("refetches evicted content and does not promise complete offline coverage", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    // @ts-expect-error Vite serves this source module during browser QA.
    const cacheModule = await import("/src/browser/cache.ts");
    // @ts-expect-error Vite serves this source module during browser QA.
    const { ThimbleClient } = await import("/src/browser/client.ts");
    // @ts-expect-error Vite serves this source module during browser QA.
    const { snapshotHeadKey, snapshotPageKey } = await import("/src/snapshot-protocol.ts");
    const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = cacheModule;
    const persistent = new IndexedDbObjectCache(
      "bounded-browser",
      `browser-cache-${crypto.randomUUID()}`,
      { maxEntries: 1, maxBytes: 1024 * 1024 },
    );
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    let revision = 1;
    let offline = false;
    let calls = 0;
    let permissionRequests = 0;
    const persist = navigator.storage.persist;
    navigator.storage.persist = async () => {
      permissionRequests += 1;
      return false;
    };
    const reader: JsonObjectReader = {
      async get(key) {
        calls += 1;
        if (offline) throw new TypeError("Offline test");
        const value: JsonValue = key === snapshotHeadKey("notes")
          ? { revision, snapshotHash: `page-${revision}` }
          : key === snapshotPageKey("notes", `page-${revision}`)
            ? { documents: { one: { id: "one", revision } } }
            : null;
        return value
          ? { status: "found", key, etag: `etag-${revision}`, value, bytes: 100 }
          : { status: "missing", key };
      },
    };
    const client = new ThimbleClient({
      cache,
      headTtlMs: 0,
      collectionLayouts: { notes: "snapshot" },
      channelName: `browser-cache-${crypto.randomUUID()}`,
      reader,
    });
    try {
      const first = await client.get("notes", "one");
      client.clearMemory();
      revision = 2;
      const refreshed = await client.get("notes", "one");
      const callsAfterRefetch = calls;
      const automaticPermissionRequests = permissionRequests;
      const permissionGranted = await navigator.storage.persist();
      const metrics = cache.metrics();
      client.clearMemory();
      offline = true;
      let incompleteOfflineCacheRejected = false;
      try {
        await client.get("notes", "one");
      } catch {
        incompleteOfflineCacheRejected = true;
      }
      return {
        first,
        refreshed,
        callsAfterRefetch,
        automaticPermissionRequests,
        permissionGranted,
        metrics,
        incompleteOfflineCacheRejected,
      };
    } finally {
      navigator.storage.persist = persist;
      client.close();
      await cache.destroy();
      persistent.close();
    }
  });

  expect(result).toMatchObject({
    first: { id: "one", revision: 1 },
    refreshed: { id: "one", revision: 2 },
    callsAfterRefetch: 4,
    automaticPermissionRequests: 0,
    permissionGranted: false,
    incompleteOfflineCacheRejected: true,
    metrics: {
      persistentAvailable: true,
      persistentEvictions: 3,
      persistentErrors: 0,
    },
  });
});

test("enforces one namespace budget during concurrent first use in two tabs", async ({
  page,
  context,
}) => {
  const second = await context.newPage();
  await Promise.all([page.goto("/"), second.goto("/")]);
  const databaseName = `two-tab-cache-${crypto.randomUUID()}`;
  const results = await Promise.all(
    [page, second].map((tab, tabIndex) => tab.evaluate(async ({
      databaseName,
      tabIndex,
    }) => {
      // @ts-expect-error Vite serves this source module during browser QA.
      const { IndexedDbObjectCache } = await import("/src/browser/cache.ts");
      const cache = new IndexedDbObjectCache("shared", databaseName, {
        maxEntries: 5,
        maxBytes: 1024 * 1024,
      });
      try {
        for (let index = 0; index < 32; index += 1) {
          await cache.set({
            key: `tab-${tabIndex}-${index}`,
            etag: `etag-${index}`,
            value: { tabIndex, index, text: "\u03bb".repeat(100) },
            cachedAt: index,
            checkedAt: index,
            immutable: true,
          });
        }
        return cache.metrics();
      } finally {
        cache.close();
      }
    }, { databaseName, tabIndex })),
  );
  const state = await page.evaluate(async (databaseName) => {
    // @ts-expect-error Vite serves this source module during browser QA.
    const { IndexedDbObjectCache } = await import("/src/browser/cache.ts");
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const cache = new IndexedDbObjectCache("shared", databaseName);
    try {
      const transaction = database.transaction(["objects", "keys"], "readonly");
      const objects = transaction.objectStore("objects").getAll();
      const keys = transaction.objectStore("keys").getAllKeys();
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
      });
      const decoded = await Promise.all(objects.result.map(
        (object: { key: string }) => cache.get(object.key),
      ));
      return {
        entries: objects.result.length,
        keys: keys.result.length,
        decoded: decoded.every((entry) => entry?.value.text === "\u03bb".repeat(100)),
        plaintextPersisted: objects.result.some((entry) => "value" in entry),
      };
    } finally {
      database.close();
      await cache.destroy();
      cache.close();
    }
  }, databaseName);

  expect(state).toEqual({
    entries: 5,
    keys: 1,
    decoded: true,
    plaintextPersisted: false,
  });
  expect(results.reduce((sum, metrics) => sum + metrics.evictions, 0)).toBe(59);
  await second.close();
});

test("recovers once from an injected quota error and then fails soft", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    // @ts-expect-error Vite serves this source module during browser QA.
    const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
    const persistent = new IndexedDbObjectCache(
      "quota-browser",
      `quota-browser-${crypto.randomUUID()}`,
      { maxEntries: 3, maxBytes: 1024 * 1024 },
    );
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    const entry = (key: string, checkedAt: number) => ({
      key,
      etag: key,
      value: { key },
      cachedAt: checkedAt,
      checkedAt,
      immutable: true,
    });
    const original = IDBObjectStore.prototype.put;
    try {
      for (let index = 0; index < 3; index += 1) {
        await cache.set(entry(`old-${index}`, index));
      }
      let attempts = 0;
      IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
        if (this.name === "objects") {
          attempts += 1;
          if (attempts === 1) throw new DOMException("quota", "QuotaExceededError");
        }
        return key === undefined
          ? original.call(this, value)
          : original.call(this, value, key);
      };
      await cache.set(entry("recovered", 3));
      cache.clearMemory();
      const recovered = await cache.get("recovered");
      const recoveredMetrics = cache.metrics();
      IDBObjectStore.prototype.put = function () {
        throw new DOMException("quota", "QuotaExceededError");
      };
      await cache.set(entry("memory-only", 4));
      const fallbackMetrics = cache.metrics();
      return {
        attempts,
        recovered,
        recoveredMetrics,
        fallbackMetrics,
        memoryOnly: await cache.get("memory-only"),
      };
    } finally {
      IDBObjectStore.prototype.put = original;
      await cache.destroy();
      persistent.close();
    }
  });

  expect(result).toMatchObject({
    attempts: 2,
    recovered: { value: { key: "recovered" } },
    recoveredMetrics: {
      persistentAvailable: true,
      persistentEvictions: 1,
      persistentQuotaRetries: 1,
      persistentQuotaRecoveries: 1,
      persistentErrors: 0,
    },
    fallbackMetrics: {
      persistentAvailable: false,
      persistentQuotaRetries: 2,
      persistentQuotaRecoveries: 1,
      persistentErrors: 1,
    },
    memoryOnly: { value: { key: "memory-only" } },
  });
});

test("recovers from Chromium's browser-enforced origin quota", async ({
  page,
  context,
  browserName,
}, testInfo) => {
  test.skip(browserName !== "chromium", "Browser quota override requires Chromium CDP");
  await page.goto("/");
  const origin = new URL(page.url()).origin;
  const session = await context.newCDPSession(page);
  try {
    const before = await session.send("Storage.getUsageAndQuota", { origin });
    await session.send("Storage.overrideQuotaForOrigin", {
      origin,
      quotaSize: 1024 * 1024,
    });
    const result = await page.evaluate(async () => {
      // @ts-expect-error Vite serves this source module during browser QA.
      const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
      const state = globalThis as QuotaTestWindow;
      state.quotaPersistent = new IndexedDbObjectCache(
        "native-quota",
        `native-quota-${crypto.randomUUID()}`,
        { maxEntries: 64, maxBytes: 16 * 1024 * 1024 },
      );
      state.quotaCache = new TieredObjectCache(
        new MemoryObjectCache(),
        state.quotaPersistent,
      );
      let written = 0;
      for (let index = 0; index < 32; index += 1) {
        await state.quotaCache.set({
          key: `object-${index}`,
          etag: "etag",
          value: "x".repeat(128 * 1024),
          cachedAt: index,
          checkedAt: index,
          immutable: true,
        });
        written = index + 1;
        if (state.quotaCache.metrics().persistentQuotaRetries > 0) break;
      }
      state.quotaCache.clearMemory();
      return {
        written,
        metrics: state.quotaCache.metrics(),
        recoveredFromDisk:
          (await state.quotaCache.get(`object-${written - 1}`))?.value === "x".repeat(128 * 1024),
      };
    });
    await testInfo.attach("browser-enforced-quota", {
      body: JSON.stringify({ before, result }, null, 2),
      contentType: "application/json",
    });
    expect(result).toMatchObject({
      recoveredFromDisk: true,
      metrics: {
        persistentAvailable: true,
        persistentQuotaRetries: 1,
        persistentQuotaRecoveries: 1,
        persistentErrors: 0,
      },
    });
  } finally {
    await session.send("Storage.overrideQuotaForOrigin", { origin });
    await page.evaluate(async () => {
      const state = globalThis as QuotaTestWindow;
      await state.quotaCache?.destroy();
      state.quotaPersistent?.close();
    });
    await session.detach();
  }
});
