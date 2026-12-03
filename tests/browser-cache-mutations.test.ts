import { describe, expect, it } from "vitest";
import { MemoryObjectCache, TieredObjectCache, type PersistentObjectCache } from "../src/browser/cache.js";
import { bounded, deferred, entry, flush, runTrial, scenarios } from "../benchmarks/ordered-persistent-cache-mutations/fixtures.js";

describe("persistent mutation ordering", () => {
  for (const scenario of scenarios) {
    for (const order of ["oldest-ready-first", "newest-ready-first"] as const) {
      it(`preserves ${scenario}/${order}`, async () => {
        const result = await runTrial(TieredObjectCache, scenario, "content", "head", order);
        expect(result.correct, JSON.stringify(result)).toBe(true);
      });
    }
  }

  it("waits for a same-key adapter promise after its data commit", async () => {
    const entered = deferred(), release = deferred(), entries = new Map();
    let secondStarted = false;
    const persistent: PersistentObjectCache = {
      get: async (key) => entries.get(key) ?? null,
      set: async (value) => {
        entries.set(value.key, value);
        if (value.checkedAt === 100) { entered.resolve(); await release.promise; }
        else secondStarted = true;
      },
      delete: async (key) => { entries.delete(key); },
      clear: async () => { entries.clear(); }, destroy: async () => { entries.clear(); },
    };
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    const first = cache.set(entry("head", 1));
    await bounded(entered.promise, "First commit");
    const second = cache.set(entry("head", 2));
    try {
      await flush();
      expect(secondStarted).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    expect(secondStarted).toBe(true);
  });

  for (const key of ["", "__proto__", "tenant:\ud83d\udca1/HEAD.json"]) {
    it(`orders the exact string key ${JSON.stringify(key)}`, async () => {
      const result = await runTrial(TieredObjectCache, "late-set-newer-set",
        "content", "head", "newest-ready-first", { key });
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }

  it("retains no queue history after 1000 distinct sequential writes", async () => {
    let calls = 0;
    const persistent: PersistentObjectCache = {
      get: async () => null, set: async () => { calls += 1; }, delete: async () => undefined,
      clear: async () => undefined, destroy: async () => undefined,
    };
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent);
    for (let index = 0; index < 1000; index += 1) await cache.set(entry("head", index, `object-${index}`));
    const state = cache as unknown as {
      pendingMutations?: Map<string, Promise<void>>; persistentBarrier?: Promise<void>;
    };
    expect(calls).toBe(1000);
    expect(state.pendingMutations?.size ?? 0).toBe(0);
    expect(state.persistentBarrier).toBeUndefined();
  });
});
