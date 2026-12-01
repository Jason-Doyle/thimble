import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IndexedDbObjectCache,
  MemoryObjectCache,
  TieredObjectCache,
  type CachedJsonObject,
  type PersistentCacheLimits,
} from "../src/browser/cache.js";

const caches: IndexedDbObjectCache[] = [];
const databases = new Set<string>();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cache of caches.splice(0)) {
    cache.close();
  }
  for (const database of databases) {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(database);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
  databases.clear();
});

describe("bounded IndexedDB caching", () => {
  it("evicts by checked recency rather than object-key order", async () => {
    const { persistent, databaseName } = fixture({
      maxEntries: 2,
      maxBytes: 1024 * 1024,
    });
    await persistent.set(entry("z-old", 1));
    await persistent.set(entry("a-newer", 2));
    await persistent.set(entry("m-newest", 3));

    await expect(persistent.get("z-old")).resolves.toBeNull();
    await expect(persistent.get("a-newer")).resolves.toEqual(
      entry("a-newer", 2),
    );
    expect((await state(databaseName)).objects).toHaveLength(2);
    expect(persistent.metrics().evictions).toBe(1);
  });

  it("enforces the byte budget independently of the entry budget", async () => {
    const { persistent, databaseName } = fixture({
      maxEntries: 10,
      maxBytes: 650,
    });
    await persistent.set(entry("first", 1, "x".repeat(300)));
    await persistent.set(entry("second", 2, "x".repeat(300)));

    await expect(persistent.get("first")).resolves.toBeNull();
    await expect(persistent.get("second")).resolves.toEqual(
      entry("second", 2, "x".repeat(300)),
    );
    expect((await state(databaseName)).objects).toHaveLength(1);
  });

  it("does not evict other entries for an oversized value", async () => {
    const { persistent, cache } = fixture({
      maxEntries: 10,
      maxBytes: 650,
    });
    await cache.set(entry("kept", 1));
    const oversized = entry("large", 2, "x".repeat(1000));

    await cache.set(oversized);

    await expect(cache.get("large")).resolves.toEqual(oversized);
    await expect(persistent.get("large")).resolves.toBeNull();
    await expect(persistent.get("kept")).resolves.not.toBeNull();
    expect(cache.metrics()).toMatchObject({
      persistentAvailable: true,
      persistentSkippedWrites: 1,
      persistentEvictions: 0,
      persistentErrors: 0,
    });
  });

  it("charges UTF-8 metadata and encrypted value bytes", async () => {
    const { persistent } = fixture({
      maxEntries: 10,
      maxBytes: 650,
    });
    await persistent.set(entry("ascii", 1, "x".repeat(300)));
    await persistent.set(entry("unicode", 2, "\u03bb".repeat(300)));
    await persistent.set(entry("\u03bb".repeat(300), 3));

    await expect(persistent.get("ascii")).resolves.not.toBeNull();
    await expect(persistent.get("unicode")).resolves.toBeNull();
    await expect(
      persistent.get("\u03bb".repeat(300)),
    ).resolves.toBeNull();
    expect(persistent.metrics().skippedWrites).toBe(2);
  });

  it("removes a stale persisted value when its replacement cannot fit", async () => {
    const { persistent, cache } = fixture({
      maxEntries: 10,
      maxBytes: 650,
    });
    await cache.set(entry("same", 1));
    await cache.set(entry("other", 2));
    const oversized = entry("same", 3, "x".repeat(1000));

    await cache.set(oversized);

    await expect(cache.get("same")).resolves.toEqual(oversized);
    await expect(persistent.get("same")).resolves.toBeNull();
    await expect(persistent.get("other")).resolves.not.toBeNull();
    expect(cache.metrics().persistentSkippedWrites).toBe(1);
  });

  it("accounts for replacement bytes without counting a second entry", async () => {
    const { persistent, databaseName } = fixture({
      maxEntries: 2,
      maxBytes: 700,
    });
    await persistent.set(entry("same", 1, "x".repeat(100)));
    await persistent.set(entry("other", 2, "x".repeat(100)));
    await persistent.set(entry("same", 3, "x".repeat(500)));

    await expect(persistent.get("other")).resolves.toBeNull();
    await expect(persistent.get("same")).resolves.toEqual(
      entry("same", 3, "x".repeat(500)),
    );
    expect((await state(databaseName)).objects).toHaveLength(1);
  });

  it("trims legacy entries without a database-version change", async () => {
    const { persistent: legacy, databaseName } = fixture();
    for (let index = 0; index < 6; index += 1) {
      await legacy.set(entry(`old-${index}`, index));
    }
    const bounded = openCache("scope", databaseName, {
      maxEntries: 2,
      maxBytes: 1024 * 1024,
    });

    await bounded.set(entry("new", 10));

    const persisted = await state(databaseName);
    expect(persisted.version).toBe(2);
    expect(persisted.objects.map((object) => object.key).sort())
      .toEqual(["new", "old-5"]);
    await expect(legacy.get("new")).resolves.toEqual(entry("new", 10));
    expect(bounded.metrics().evictions).toBe(5);
  });

  it("preserves other namespaces and their device keys", async () => {
    const { persistent, databaseName } = fixture({
      maxEntries: 1,
      maxBytes: 1024 * 1024,
    });
    const other = openCache("scope:other", databaseName);
    await other.set(entry("foreign", 1));
    await persistent.set(entry("old", 2));
    await persistent.set(entry("new", 3));
    await persistent.clear();

    const fresh = openCache("scope:other", databaseName);
    await expect(fresh.get("foreign")).resolves.toEqual(
      entry("foreign", 1),
    );
    expect((await state(databaseName)).keys).toHaveLength(2);
    await persistent.destroy();
    expect((await state(databaseName)).keys).toHaveLength(1);
    await expect(fresh.get("foreign")).resolves.not.toBeNull();
  });

  it("serialises concurrent writers without evicting their shared key", async () => {
    const limits = { maxEntries: 3, maxBytes: 1024 * 1024 };
    const { persistent, databaseName } = fixture(limits);
    const second = openCache("scope", databaseName, limits);

    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        (index % 2 ? persistent : second).set(
          entry(`object-${index}`, index),
        ),
      ),
    );

    const persisted = await state(databaseName);
    expect(persisted.objects).toHaveLength(3);
    expect(persisted.keys).toHaveLength(1);
    const fresh = openCache("scope", databaseName, limits);
    for (const object of persisted.objects) {
      await expect(fresh.get(object.key)).resolves.not.toBeNull();
    }
    expect(
      persistent.metrics().evictions + second.metrics().evictions,
    ).toBe(9);
  });

  it("does not add write transactions for memory or IndexedDB hits", async () => {
    const { cache } = fixture({
      maxEntries: 2,
      maxBytes: 1024 * 1024,
    });
    await cache.set(entry("object", 1));
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");

    await cache.get("object");
    cache.clearMemory();
    await cache.get("object");
    await cache.get("object");

    expect(transaction.mock.calls.every((call) =>
      call[1] === "readonly",
    )).toBe(true);
    expect(cache.metrics()).toMatchObject({
      memoryHits: 2,
      indexedDbHits: 1,
    });
  });

  it("leaves persistence unbounded when limits are omitted", async () => {
    const { persistent, databaseName } = fixture();
    for (let index = 0; index < 8; index += 1) {
      await persistent.set(entry(`object-${index}`, index));
    }

    expect((await state(databaseName)).objects).toHaveLength(8);
    expect(persistent.metrics().evictions).toBe(0);
  });

  it("does not scan or add transactions to the default write path", async () => {
    const { persistent } = fixture();
    await persistent.set(entry("first", 1));
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
    const scan = vi.spyOn(IDBIndex.prototype, "getAll");

    await persistent.set(entry("second", 2));

    expect(transaction.mock.calls).toEqual([["objects", "readwrite"]]);
    expect(scan).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid limits: %s",
    (invalid) => {
      expect(() => fixture({
        maxEntries: invalid,
        maxBytes: 1024,
      })).toThrow("positive safe integers");
      expect(() => fixture({
        maxEntries: 10,
        maxBytes: invalid,
      })).toThrow("positive safe integers");
    },
  );
});

describe("bounded quota recovery", () => {
  it("rolls back a failed write and retries once after committed eviction", async () => {
    const { cache, databaseName } = await fullFixture();
    const attempts = failObjectWrites("QuotaExceededError", 1);

    await cache.set(entry("new", 4));

    expect(attempts()).toBe(2);
    expect(cache.metrics()).toMatchObject({
      persistentAvailable: true,
      persistentErrors: 0,
      persistentEvictions: 1,
      persistentQuotaRetries: 1,
      persistentQuotaRecoveries: 1,
    });
    expect((await state(databaseName)).objects.map((object) =>
      object.key,
    ).sort()).toEqual(["new", "old-2", "old-3"]);
    cache.clearMemory();
    await expect(cache.get("new")).resolves.toEqual(entry("new", 4));
  });

  it("falls back to memory after a second quota failure", async () => {
    const { cache, databaseName } = await fullFixture();
    const attempts = failObjectWrites("QuotaExceededError", 2);

    await expect(cache.set(entry("new", 4))).resolves.toBeUndefined();
    await cache.set(entry("memory-only", 5));

    expect(attempts()).toBe(2);
    expect(cache.metrics()).toMatchObject({
      persistentAvailable: false,
      persistentErrors: 1,
      persistentEvictions: 1,
      persistentQuotaRetries: 1,
      persistentQuotaRecoveries: 0,
    });
    await expect(cache.get("new")).resolves.toEqual(entry("new", 4));
    expect((await state(databaseName)).objects).toHaveLength(2);
  });

  it("handles quota errors reported asynchronously at transaction abort", async () => {
    const { cache } = await fullFixture();
    const original = IDBObjectStore.prototype.put;
    let injected = false;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
      function (this: IDBObjectStore, value, key) {
        const request = key === undefined
          ? original.call(this, value)
          : original.call(this, value, key);
        if (this.name === "objects" && !injected) {
          injected = true;
          const transaction = this.transaction;
          queueMicrotask(() => {
            transaction.abort();
            Object.defineProperty(transaction, "error", {
              configurable: true,
              value: new DOMException("quota", "QuotaExceededError"),
            });
          });
        }
        return request;
      },
    );

    await cache.set(entry("new", 4));

    expect(cache.metrics()).toMatchObject({
      persistentAvailable: true,
      persistentQuotaRetries: 1,
      persistentQuotaRecoveries: 1,
      persistentErrors: 0,
    });
  });

  it("deletes no more than 32 entries in one quota recovery", async () => {
    const { cache, databaseName } = fixture({
      maxEntries: 129,
      maxBytes: 1024 * 1024,
    });
    for (let index = 0; index < 129; index += 1) {
      await cache.set(entry(`old-${index}`, index));
    }
    failObjectWrites("QuotaExceededError", 1);

    await cache.set(entry("new", 130));

    expect(cache.metrics()).toMatchObject({
      persistentEvictions: 32,
      persistentQuotaRetries: 1,
      persistentQuotaRecoveries: 1,
    });
    expect((await state(databaseName)).objects).toHaveLength(98);
  });

  it("does not recover other errors or commit their staged eviction", async () => {
    const { cache, databaseName } = await fullFixture();
    const attempts = failObjectWrites("InvalidStateError", 1);

    await cache.set(entry("new", 4));

    expect(attempts()).toBe(1);
    expect(cache.metrics()).toMatchObject({
      persistentAvailable: false,
      persistentEvictions: 0,
      persistentQuotaRetries: 0,
      persistentErrors: 1,
    });
    expect((await state(databaseName)).objects).toHaveLength(3);
    await expect(cache.get("new")).resolves.toEqual(entry("new", 4));
  });

  it("does not retry a quota failure when its namespace has nothing to evict", async () => {
    const { cache } = fixture({
      maxEntries: 3,
      maxBytes: 1024 * 1024,
    });
    const attempts = failObjectWrites("QuotaExceededError", 1);

    await cache.set(entry("new", 1));

    expect(attempts()).toBe(1);
    expect(cache.metrics()).toMatchObject({
      persistentAvailable: false,
      persistentQuotaRetries: 0,
      persistentErrors: 1,
    });
  });

  it("leaves the default quota-failure policy unchanged", async () => {
    const { persistent, cache, databaseName } = fixture();
    await persistent.set(entry("kept", 1));
    const attempts = failObjectWrites("QuotaExceededError", 1);

    await cache.set(entry("new", 2));

    expect(attempts()).toBe(1);
    expect(cache.metrics()).toMatchObject({
      persistentAvailable: false,
      persistentQuotaRetries: 0,
      persistentEvictions: 0,
    });
    expect((await state(databaseName)).objects).toHaveLength(1);
  });

  it("resets diagnostics without re-enabling failed persistence", async () => {
    const { cache } = await fullFixture();
    failObjectWrites("QuotaExceededError", 2);
    await cache.set(entry("new", 4));

    cache.resetMetrics();

    expect(cache.metrics()).toMatchObject({
      persistentAvailable: false,
      persistentErrors: 0,
      persistentEvictions: 0,
      persistentQuotaRetries: 0,
      persistentQuotaRecoveries: 0,
      persistentSkippedWrites: 0,
    });
  });
});

function fixture(limits?: PersistentCacheLimits) {
  const databaseName = `cache-limits-${crypto.randomUUID()}`;
  const persistent = openCache("scope", databaseName, limits);
  const cache = new TieredObjectCache(
    new MemoryObjectCache(),
    persistent,
  );
  return { persistent, cache, databaseName };
}

function openCache(
  namespace: string,
  databaseName: string,
  limits?: PersistentCacheLimits,
) {
  databases.add(databaseName);
  const cache = new IndexedDbObjectCache(
    namespace,
    databaseName,
    limits,
  );
  caches.push(cache);
  return cache;
}

function entry(
  key: string,
  checkedAt: number,
  value = "small",
): CachedJsonObject {
  return {
    key,
    etag: `etag-${checkedAt}`,
    value,
    cachedAt: 0,
    checkedAt,
    immutable: true,
  };
}

async function fullFixture() {
  const result = fixture({
    maxEntries: 3,
    maxBytes: 1024 * 1024,
  });
  for (let index = 1; index <= 3; index += 1) {
    await result.cache.set(entry(`old-${index}`, index));
  }
  result.cache.resetMetrics();
  return result;
}

function failObjectWrites(name: string, failures: number) {
  const original = IDBObjectStore.prototype.put;
  let attempts = 0;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
    function (this: IDBObjectStore, value, key) {
      if (this.name === "objects") {
        attempts += 1;
        if (attempts <= failures) {
          throw new DOMException("Injected storage failure", name);
        }
      }
      return key === undefined
        ? original.call(this, value)
        : original.call(this, value, key);
    },
  );
  return () => attempts;
}

async function state(databaseName: string) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 2);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const transaction = database.transaction(
      ["objects", "keys"],
      "readonly",
    );
    const objects = transaction.objectStore("objects").getAll();
    const keys = transaction.objectStore("keys").getAllKeys();
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    return {
      version: database.version,
      objects: objects.result as Array<{
        key: string;
        namespace: string;
        ciphertext: ArrayBuffer;
      }>,
      keys: keys.result,
    };
  } finally {
    database.close();
  }
}
