import { describe, expect, it } from "vitest";
import * as caches from "../src/browser/cache.js";
import { createThimbleConnection } from "../src/browser/connect.js";
import {
  connectionConfig, entry, runLifecycle, runTrial, scenarios,
} from "../benchmarks/memory-namespace-bookkeeping/fixtures.js";

describe("memory namespace bookkeeping", () => {
  for (const scenario of scenarios) {
    it(`meets the namespace contract for ${scenario}`, async () => {
      const result = await runTrial(caches, scenario);
      expect(result.qualified, JSON.stringify(result)).toBe(true);
    });
  }

  it("snapshots keys before reentrant deletion hooks add another entry", () => {
    const root = new caches.MemoryObjectCache(4, 4096);
    const cache = new caches.NamespacedMemoryObjectCache("scope", root);
    cache.set(entry("first")); cache.set(entry("second"));
    const remove = root.delete.bind(root);
    let first = true;
    root.delete = (key) => {
      remove(key);
      if (first) { first = false; cache.set(entry("later")); }
    };
    cache.clear();
    expect(cache.get("first")).toBeNull();
    expect(cache.get("second")).toBeNull();
    expect(cache.get("later")).toEqual(entry("later"));
  });

  it("preserves nested custom deletion failures and retry isolation", () => {
    class CustomMemory extends caches.MemoryObjectCache {
      readonly backend = new Map<string, caches.CachedJsonObject>();
      failing = true;
      override get(key: string) { return structuredClone(this.backend.get(key) ?? null); }
      override set(value: caches.CachedJsonObject) { this.backend.set(value.key, structuredClone(value)); }
      override delete(key: string) {
        if (this.failing && key.endsWith("fail")) { this.failing = false; throw new Error("blocked"); }
        this.backend.delete(key);
      }
    }
    const root = new CustomMemory();
    const outer = new caches.NamespacedMemoryObjectCache("outer", root);
    const first = new caches.NamespacedMemoryObjectCache("first", outer);
    const second = new caches.NamespacedMemoryObjectCache("second", outer);
    first.set(entry("one")); first.set(entry("fail")); second.set(entry("one", "other"));
    expect(() => first.clear()).toThrow("blocked");
    first.clear();
    expect(first.get("one")).toBeNull();
    expect(first.get("fail")).toBeNull();
    expect(second.get("one")).toEqual(entry("one", "other"));
    expect(root.backend.size).toBe(1);
  });

  it("does not bypass an unknown namespaced subclass's own storage", () => {
    class CustomNamespace extends caches.NamespacedMemoryObjectCache {
      readonly backend = new Map<string, caches.CachedJsonObject>();
      constructor() { super("unused", new caches.MemoryObjectCache()); }
      override get(key: string) { return structuredClone(this.backend.get(key) ?? null); }
      override set(value: caches.CachedJsonObject) { this.backend.set(value.key, structuredClone(value)); }
      override delete(key: string) { this.backend.delete(key); }
    }
    const custom = new CustomNamespace();
    const cache = new caches.NamespacedMemoryObjectCache("scope", custom);
    cache.get("missing"); cache.set(entry("object")); cache.clear();
    expect(custom.backend.size).toBe(0);
  });

  it("retains normal cache reuse after clearing a built-in root", () => {
    const root = new caches.MemoryObjectCache();
    const cache = new caches.NamespacedMemoryObjectCache("scope", root);
    cache.set(entry("old")); root.clear(); cache.clear();
    cache.set(entry("new"));
    expect(cache.get("new")).toEqual(entry("new"));
  });

  it("clears only 512 residents after thousands of default-cache accesses", () => {
    const root = new caches.MemoryObjectCache();
    const cache = new caches.NamespacedMemoryObjectCache("scope", root);
    for (let index = 0; index < 2048; index += 1) cache.get(`missing-${index}`);
    for (let index = 0; index < 1024; index += 1) cache.set(entry(`object-${index}`));
    const remove = root.delete.bind(root);
    let deletes = 0;
    root.delete = (key) => { deletes += 1; remove(key); };
    cache.clear();
    expect(deletes).toBe(512);
    expect(root.stats().entries).toBe(0);
  });

  for (const policy of ["content", "locations"] as const) {
    for (const operation of ["clearMemory", "setPolicy", "clearAll", "destroy"] as const) {
      it(`preserves tiered ${operation}/${policy} lifecycle`, async () => {
        const result = await runLifecycle(caches, policy, operation);
        expect(result.after).toBeNull();
        expect(result.other).toEqual(entry("object/HEAD.json", "second"));
        expect(result.reused).toEqual(entry("replacement/HEAD.json"));
        expect(result.calls).toEqual({
          get: 0, set: 2, delete: 0,
          clear: operation === "clearAll" ? 1 : 0,
          destroy: operation === "destroy" ? 1 : 0,
        });
      });
    }
    for (const layout of ["trie", "snapshot"] as const) {
      it(`clears shared same-scope factory memory for ${layout}/${policy}`, async () => {
        const memoryCache = new caches.MemoryObjectCache(8, 4096);
        const connections = await Promise.all(["first", "first", "second"].map((scope) =>
          createThimbleConnection({
            configurationUrl: "https://app.example.test/api/config", memoryCache,
            persistentCache: false, channelName: `p13-${crypto.randomUUID()}`,
            fetchImplementation: async () => Response.json(connectionConfig(scope, policy, layout)),
          })));
        const [writer, fresh, other] = connections;
        if (!writer || !fresh || !other) throw new Error("Missing connection fixture");
        try {
          await writer.cache.set(entry("object/HEAD.json", "first"));
          await other.cache.set(entry("object/HEAD.json", "second"));
          fresh.cache.clearMemory();
          expect(await writer.cache.get("object/HEAD.json")).toBeNull();
          expect(await other.cache.get("object/HEAD.json")).toEqual(entry("object/HEAD.json", "second"));
        } finally { await Promise.all(connections.map(({ client }) => client.dispose())); }
      });
    }
  }
});
