import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import {
  bounded, deferred, fixtureEntries, json, nativeSpecs, runCase,
} from "../benchmarks/persistent-read-coalescing/fixtures.js";
import { verifyObservation } from "../benchmarks/persistent-read-coalescing/verify.mjs";

const original = () => fixtureEntries({ recipe: "overlapping-hit", policy: "content", shape: "branch", payload: "multibyte", fanout: 2, replicate: 0 })[0]!;
const tracked = (cache: api.TieredObjectCache) => (cache as unknown as { pendingReads: Map<string, { readers: number }> }).pendingReads;
function gated() {
  const gate = deferred();
  const entry = original();
  let gets = 0;
  const persistent: api.PersistentObjectCache = {
    async get() { gets++; const value = structuredClone(entry); await gate.promise; return value; },
    async set() {}, async delete() {}, async clear() {}, async destroy() {},
  };
  return { persistent, gate, entry, gets: () => gets };
}

describe("active persistent-read coalescing", () => {
  it.each(nativeSpecs().filter((spec) => spec.fanout === 8))(
    "$recipe/$policy/$shape",
    async (spec) => {
      const observed = await runCase(api, spec);
      expect(verifyObservation(observed, "candidate")).toBe(true);
    },
    30_000,
  );

  it.each([1, 2, 8])("owns each of %s immediately mutated results", async (count) => {
    const fixture = gated(), memory = new api.MemoryObjectCache();
    const cache = new api.TieredObjectCache(memory, fixture.persistent);
    const reading = Array.from({ length: count }, () => cache.get(fixture.entry.key).then((value) => {
      const before = json(value);
      (value!.value as { detail: { nested: { count: number } } }).detail.nested.count = 999;
      return before;
    }));
    try {
      expect(tracked(cache).get(fixture.entry.key)?.readers).toBe(count);
      fixture.gate.resolve();
      expect(await Promise.all(reading)).toEqual(Array.from({ length: count }, () => fixture.entry));
      expect(memory.get(fixture.entry.key)).toEqual(fixture.entry);
      expect(fixture.gets()).toBe(1);
      expect(tracked(cache).size).toBe(0);
    } finally { fixture.gate.resolve(); await Promise.allSettled(reading); }
  });

  it.each(["HEAD.json", "current.json"])("keeps %s publication reads independent", async (name) => {
    const fixture = gated();
    fixture.entry.key = `metadata/${name}`;
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), fixture.persistent);
    const reads = [cache.get(fixture.entry.key), cache.get(fixture.entry.key)];
    fixture.gate.resolve();
    const values = await Promise.all(reads);
    expect(values).toEqual([fixture.entry, fixture.entry]);
    expect(values[0]).not.toBe(values[1]);
    expect(fixture.gets()).toBe(2);
    expect(tracked(cache).size).toBe(0);
  });

  it("counts failed waiters independently and keeps memory-only fallback", async () => {
    const failure = deferred<api.CachedJsonObject | null>();
    let gets = 0;
    const persistent: api.PersistentObjectCache = {
      get: () => { gets++; return failure.promise; },
      async set() {}, async delete() {}, async clear() {}, async destroy() {},
    };
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), persistent);
    const reading = Array.from({ length: 8 }, () => cache.get("missing"));
    failure.promise.catch(() => undefined);
    failure.resolve(Promise.reject(new Error("unavailable")));
    expect(await Promise.all(reading)).toEqual(Array(8).fill(null));
    expect(gets).toBe(1);
    expect(cache.metrics()).toMatchObject({ persistentErrors: 8, persistentAvailable: false, misses: 8 });
    expect(await cache.get("missing")).toBeNull();
    expect(gets).toBe(1);
    await cache.set(original());
    expect(await cache.get(original().key)).toEqual(original());
    expect(tracked(cache).size).toBe(0);
  });

  it("handles synchronous custom-delegate throws without retaining a token", async () => {
    let gets = 0;
    const persistent: api.PersistentObjectCache = {
      get() { gets++; throw new Error("synchronous"); },
      async set() {}, async delete() {}, async clear() {}, async destroy() {},
    };
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), persistent);
    expect(await Promise.all([cache.get("key"), cache.get("key")])).toEqual([null, null]);
    expect(gets).toBe(1);
    expect(cache.metrics().persistentErrors).toBe(1);
    expect(tracked(cache).size).toBe(0);
  });

  it("shares filtered reads without admitting their content", async () => {
    const fixture = gated();
    fixture.entry.key = "content-trie/notes/nodes/leaf.json";
    fixture.entry.value = { kind: "leaf", documents: { record: { id: "record" } } };
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), fixture.persistent, "locations");
    const reads = [cache.get(fixture.entry.key), cache.get(fixture.entry.key)];
    fixture.gate.resolve();
    expect(await Promise.all(reads)).toEqual([null, null]);
    expect(fixture.gets()).toBe(1);
    expect(cache.metrics()).toMatchObject({ memoryEntries: 0, indexedDbHits: 0, misses: 2 });
  });

  it.each(["none", "no-persistent"] as const)("does not introduce reads under %s", async (mode) => {
    const fixture = gated();
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), mode === "no-persistent" ? false : fixture.persistent, mode === "none" ? "none" : "content");
    expect(await Promise.all([cache.get(fixture.entry.key), cache.get(fixture.entry.key)])).toEqual([null, null]);
    expect(fixture.gets()).toBe(0);
    expect(tracked(cache).size).toBe(0);
  });

  it("detaches rejected-admission results and refetches after settlement", async () => {
    const fixture = gated(), memory = new api.MemoryObjectCache(512, 0);
    const cache = new api.TieredObjectCache(memory, fixture.persistent);
    const reads = Array.from({ length: 8 }, () => cache.get(fixture.entry.key));
    fixture.gate.resolve();
    const values = await Promise.all(reads);
    expect(values).toEqual(Array.from({ length: 8 }, () => fixture.entry));
    (values[0]!.value as { detail: { nested: { count: number } } }).detail.nested.count = 999;
    expect(values.slice(1)).toEqual(Array.from({ length: 7 }, () => fixture.entry));
    expect(fixture.gets()).toBe(1);
    expect(memory.stats().entries).toBe(0);
    expect(await cache.get(fixture.entry.key)).toEqual(fixture.entry);
    expect(fixture.gets()).toBe(2);
    expect(tracked(cache).size).toBe(0);
  });

  it("does not block an unrelated key behind a shared pending read", async () => {
    const fixture = gated(), get = fixture.persistent.get;
    const other = { ...original(), key: "other/HEAD.json" };
    fixture.persistent.get = (key) => key === other.key ? Promise.resolve(structuredClone(other)) : get.call(fixture.persistent, key);
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), fixture.persistent);
    const held = [cache.get(fixture.entry.key), cache.get(fixture.entry.key)];
    try {
      expect(await bounded(cache.get(other.key), "Independent key")).toEqual(other);
      expect(tracked(cache).get(fixture.entry.key)?.readers).toBe(2);
      fixture.gate.resolve();
      expect(await Promise.all(held)).toEqual([fixture.entry, fixture.entry]);
      expect(fixture.gets()).toBe(1);
    } finally { fixture.gate.resolve(); await Promise.allSettled(held); }
  });
});
