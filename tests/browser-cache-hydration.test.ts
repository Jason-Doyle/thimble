import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MemoryObjectCache, TieredObjectCache,
  type CachedJsonObject, type PersistentObjectCache,
} from "../src/browser/cache.js";
import { ThimbleClient } from "../src/browser/client.js";
import {
  bounded, deferred, entry, GatedPersistent, runScenario, scenarios,
} from "../benchmarks/mutation-aware-cache-hydration/fixtures.js";
import { createClientFixture } from "../benchmarks/mutation-aware-cache-hydration/client-fixtures.js";

afterEach(() => vi.unstubAllGlobals());

describe("persistent read hydration", () => {
  for (const scenario of scenarios) {
    it(`preserves cache state for ${scenario}`, async () => {
      const result = await runScenario(TieredObjectCache, scenario, "head", "content");
      expect(result.error).toBeNull();
      expect(result.correct, JSON.stringify(result)).toBe(true);
      expect(result.finalTrackedKeys).toBe(0);
    });
  }

  it("uses a newer memory value instead of an obsolete persistent miss", async () => {
    const result = await runScenario(TieredObjectCache, "miss-then-set", "head", "content");
    expect(result.preferredMemory).toBe(true);
  });

  it("does not restore an old value after its replacement was evicted", async () => {
    const persistent = new GatedPersistent();
    const old = entry("head");
    persistent.entries.set(old.key, old);
    const cache = new TieredObjectCache(new MemoryObjectCache(1), persistent);
    const reading = cache.get(old.key);
    await persistent.waitForReads(1);
    await cache.set(entry("head", 2));
    await cache.set({ ...entry("head", 3), key: "other/HEAD.json" });
    persistent.releaseAll();
    expect(await reading).toBeNull();
  });

  it("returns an independently mutable copy of a replacement memory value", async () => {
    const persistent = new GatedPersistent();
    const old = entry("head");
    persistent.entries.set(old.key, old);
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    const reading = cache.get(old.key);
    await persistent.waitForReads(1);
    await cache.set(entry("head", 2));
    persistent.releaseAll();
    const returned = await reading;
    (returned!.value as { revision: number }).revision = 999;
    expect(await cache.get(old.key)).toEqual(entry("head", 2));
  });

  it("does not invalidate a location read for a rejected content write", async () => {
    const persistent = new GatedPersistent();
    const old = entry("branch");
    persistent.entries.set(old.key, old);
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, "locations");
    const reading = cache.get(old.key);
    await persistent.waitForReads(1);
    await cache.set({ ...old, key: old.key, immutable: true, value: { documents: {} } });
    persistent.releaseAll();
    expect(await reading).toEqual(old);
  });

  for (const operation of ["clearAll", "destroy"] as const) {
    it(`does not refill memory when persistent ${operation} fails`, async () => {
      const persistent = new GatedPersistent();
      const old = entry("head");
      persistent.entries.set(old.key, old);
      persistent[operation === "clearAll" ? "clear" : "destroy"] = async () => { throw new Error("blocked"); };
      const memory = new MemoryObjectCache();
      const cache = new TieredObjectCache(memory, persistent);
      const reading = cache.get(old.key);
      await persistent.waitForReads(1);
      const cleanup = cache[operation]();
      if (operation === "destroy") await expect(cleanup).rejects.toThrow("blocked");
      else await cleanup;
      persistent.releaseAll();
      expect(await reading).toBeNull();
      expect(memory.get(old.key)).toBeNull();
      expect(cache.metrics().persistentErrors).toBe(1);
    });
  }

  it("drains failed reads and retains memory-only fallback", async () => {
    const failure = deferred<CachedJsonObject | null>();
    const persistent: PersistentObjectCache = {
      get: () => failure.promise,
      set: async () => undefined, delete: async () => undefined,
      clear: async () => undefined, destroy: async () => undefined,
    };
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    const reading = cache.get("object");
    failure.resolve(null);
    expect(await reading).toBeNull();
    expect((cache as unknown as { pendingReads?: Map<string, unknown> }).pendingReads?.size ?? 0).toBe(0);
    persistent.get = async () => { throw new Error("unavailable"); };
    expect(await cache.get("another")).toBeNull();
    expect(cache.metrics().persistentErrors).toBe(1);
    await cache.set(entry("head"));
    expect(await cache.get(entry("head").key)).toEqual(entry("head"));
    expect((cache as unknown as { pendingReads?: Map<string, unknown> }).pendingReads?.size ?? 0).toBe(0);
  });

  it("retains no history after sequential misses on many different keys", async () => {
    const persistent: PersistentObjectCache = {
      get: async () => null, set: async () => undefined,
      delete: async () => undefined, clear: async () => undefined, destroy: async () => undefined,
    };
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    for (let index = 0; index < 1_000; index += 1) await cache.get(`missing-${index}`);
    expect((cache as unknown as { pendingReads?: Map<string, unknown> }).pendingReads?.size ?? 0).toBe(0);
  });

  it("permits cache reuse after destruction and policy changes", async () => {
    const persistent = new GatedPersistent();
    persistent.releaseAll();
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    await cache.destroy();
    await cache.set(entry("head", 2));
    cache.clearMemory();
    expect(await cache.get(entry("head").key)).toEqual(entry("head", 2));
    cache.setPolicy("none");
    cache.setPolicy("content");
    expect(await cache.get(entry("head").key)).toEqual(entry("head", 2));
  });
});

describe("client HEAD hydration", () => {
  for (const layout of ["trie", "snapshot"] as const) {
    for (const policy of ["content", "locations"] as const) {
      it(`retains an accepted ${layout} bundle with ${policy} caching`, async () => {
        vi.stubGlobal("navigator", {});
        const fixture = await createClientFixture(layout);
        const objects = new Map(fixture.objects.map((object) => [object.key, object]));
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>((resolve) => { enter = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const persistentEntries = new Map(objects);
        persistentEntries.set(fixture.oldHead.key, fixture.oldHead);
        let first = true;
        const persistent: PersistentObjectCache = {
          get: async (key) => {
            const value = structuredClone(persistentEntries.get(key) ?? null);
            if (first && key === fixture.oldHead.key) {
              first = false; enter(); await gate;
            }
            return value;
          },
          set: async (value) => { persistentEntries.set(value.key, value); },
          delete: async (key) => { persistentEntries.delete(key); },
          clear: async () => persistentEntries.clear(),
          destroy: async () => persistentEntries.clear(),
        };
        const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, policy);
        const client = new ThimbleClient({
          cache, headTtlMs: 60_000, channelName: `p11-${crypto.randomUUID()}`,
          collectionLayouts: { notes: layout },
          reader: {
            get: async (key) => {
              const object = objects.get(key);
              return object ? {
                status: "found" as const, key, etag: object.etag,
                value: object.value, bytes: JSON.stringify(object.value).length,
              } : { status: "missing" as const, key };
            },
          },
        });
        const reading = client.get("notes", fixture.updated.id);
        void reading.catch(() => undefined);
        try {
          await bounded(entered, "HEAD read");
          await client.applyBundle(fixture.bundle);
          release();
          expect(await bounded(reading, "Client result")).toEqual(fixture.updated);
        } finally {
          release();
          await Promise.allSettled([reading]);
          await client.dispose();
        }
      });
    }
  }
});
