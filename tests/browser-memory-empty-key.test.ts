import { describe, expect, it } from "vitest";
import {
  MemoryObjectCache, TieredObjectCache, type CachedJsonObject, type PersistentObjectCache,
} from "../src/browser/cache.js";
import {
  accountedBytes, currentRuntime, runTrial, scenarios, sizedEntry,
} from "../benchmarks/empty-key-memory-eviction/fixtures.js";
import { runFactoryCase } from "../benchmarks/empty-key-memory-eviction/factory-fixtures.js";

describe("memory eviction with an empty key", () => {
  for (const scenario of scenarios) for (const pressure of ["entries", "bytes"] as const) {
    for (const payload of ["ascii", "multibyte"] as const) for (const capacity of [1, 8]) {
      it(`${scenario}/${pressure}/${payload}/${capacity}`, () => {
        const observed = runTrial(currentRuntime, scenario, pressure, payload, capacity);
        expect(observed.work.correct, JSON.stringify(observed.work)).toBe(true);
        expect(observed.verification.correct, JSON.stringify(observed.verification)).toBe(true);
        expect(observed.work.budgetPass).toBe(true);
      });
    }
  }
  it("keeps a thousand fitting admissions bounded after an empty seed", () => {
    const memory = new MemoryObjectCache(8, 8 * 256);
    memory.set(sizedEntry(""));
    for (let index = 0; index < 1000; index++) {
      memory.set(sizedEntry(`object-${index}`, 256, "multibyte", index));
      expect(memory.stats().entries).toBeLessThanOrEqual(8);
      expect(memory.stats().bytes).toBeLessThanOrEqual(8 * 256);
    }
    expect(memory.get("")).toBeNull();
    expect(memory.get("object-999")).not.toBeNull();
    expect(memory.stats().evictions).toBe(993);
  });
  it("uses virtual deletion for an empty eviction candidate", () => {
    class ObservedMemory extends MemoryObjectCache {
      readonly deleted: string[] = [];
      override delete(key: string) { this.deleted.push(key); super.delete(key); }
    }
    const memory = new ObservedMemory(1, 1024);
    memory.set(sizedEntry("")); memory.deleted.length = 0;
    memory.set(sizedEntry("next"));
    expect(memory.deleted).toEqual(["next", ""]);
    expect(memory.stats()).toEqual({ entries: 1, bytes: 256, evictions: 1 });
  });
  for (const payload of ["ascii", "multibyte"] as const) {
    it(`continues byte eviction after removing the empty eldest/${payload}`, () => {
      const memory = new MemoryObjectCache(16, 8 * 256);
      memory.set(sizedEntry("", 256, payload));
      for (let index = 0; index < 7; index++) memory.set(sizedEntry(`seed-${index}`, 256, payload));
      const incoming = sizedEntry("whole-budget", 8 * 256, payload, 9);
      memory.set(incoming);
      expect(memory.stats()).toEqual({ entries: 1, bytes: 8 * 256, evictions: 8 });
      expect(memory.get("")).toBeNull();
      expect(memory.get("whole-budget")).toEqual(incoming);
    });
  }
  for (const key of ["0", " ", "__proto__", "\u0000", "\u03bb"]) {
    it(`preserves ordinary string-key eviction for ${JSON.stringify(key)}`, () => {
      const memory = new MemoryObjectCache(1, 1024);
      memory.set(sizedEntry(key)); memory.set(sizedEntry("next"));
      expect(memory.get(key)).toBeNull();
      expect(memory.stats().evictions).toBe(1);
    });
  }
  it("retains input/return ownership while an empty key is resident", () => {
    const memory = new MemoryObjectCache(2, 1024), value = sizedEntry("");
    memory.set(value);
    (value.value as { payload: string }).payload = "caller-input";
    const returned = memory.get("")!;
    (returned.value as { payload: string }).payload = "caller-return";
    expect(memory.get("")).toEqual(sizedEntry(""));
    memory.set(sizedEntry("next")); memory.set(sizedEntry("last"));
    expect(memory.get("")).toBeNull();
    expect(memory.stats().bytes).toBe(512);
  });
  for (const policy of ["content", "locations"] as const) for (const failRead of [false, true]) {
    it(`preserves persistence and post-eviction fallback/${policy}/${failRead}`, async () => {
      const rows = new Map<string, CachedJsonObject>(), calls: string[] = [];
      const persistent: PersistentObjectCache = {
        async get(key) {
          calls.push(`get:${key}`);
          if (failRead) throw new Error("Injected read failure");
          return structuredClone(rows.get(key) ?? null);
        },
        async set(entry) { calls.push(`set:${entry.key}`); rows.set(entry.key, structuredClone(entry)); },
        async delete(key) { calls.push(`delete:${key}`); rows.delete(key); },
        async clear() { rows.clear(); }, async destroy() { rows.clear(); },
      };
      const memory = new MemoryObjectCache(2, 1024), cache = new TieredObjectCache(memory, persistent, policy);
      for (const key of ["", "one", "two"]) await cache.set(sizedEntry(key));
      expect(memory.get("")).toBeNull();
      expect(calls).toEqual(["set:", "set:one", "set:two"]);
      expect(rows.size).toBe(3);
      expect(await cache.get("")).toEqual(failRead ? null : sizedEntry(""));
      expect(calls).toEqual(["set:", "set:one", "set:two", "get:"]);
      expect(cache.metrics().persistentErrors).toBe(failRead ? 1 : 0);
      expect(cache.metrics().persistentAvailable).toBe(!failRead);
      expect(memory.stats().entries).toBeLessThanOrEqual(2);
      expect(memory.stats().bytes).toBeLessThanOrEqual(1024);
      expect(accountedBytes(rows.get("")!)).toBe(256);
    });
  }
  for (const policy of ["content", "locations", "none"] as const) {
    it(`preserves memory-only/disabled policy/${policy}`, async () => {
      const memory = new MemoryObjectCache(1, 1024), cache = new TieredObjectCache(memory, false, policy);
      await cache.set(sizedEntry("")); await cache.set(sizedEntry("next"));
      expect(await cache.get("")).toBeNull();
      expect(await cache.get("next")).toEqual(policy === "none" ? null : sizedEntry("next"));
      expect(memory.stats().entries).toBe(policy === "none" ? 0 : 1);
      expect(cache.metrics().persistentErrors).toBe(0);
    });
  }
  for (const policy of ["content", "locations"] as const) for (const rawEmptySeed of [true, false]) {
    it(`bounds a connection-factory shared root/${policy}/${rawEmptySeed}`, async () => {
      const observed = await runFactoryCase(policy, rawEmptySeed);
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
    });
  }
});
