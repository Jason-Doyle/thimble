import { describe, expect, it } from "vitest";
import {
  NamespacedPersistentObjectCache, type PersistentObjectCache,
} from "../src/browser/cache.js";
import {
  bounded, currentRuntime, deferred, entry, flush, MapBackend, runTrial, scenarios,
} from "../benchmarks/shared-persistent-namespace-ordering/fixtures.js";
import { runFactoryCase } from "../benchmarks/shared-persistent-namespace-ordering/factory-fixtures.js";

function delegate(backend = new MapBackend()): PersistentObjectCache {
  return {
    get: key => Promise.resolve(backend.read(key)),
    set: value => { backend.write(value); return Promise.resolve(); },
    delete: key => { backend.remove(key); return Promise.resolve(); },
    clear: () => { backend.entries.clear(); return Promise.resolve(); },
    destroy: () => { backend.entries.clear(); return Promise.resolve(); },
  };
}
describe("shared custom-persistent namespace coordination", () => {
  for (const policy of ["content", "locations"] as const) {
    for (const scenario of scenarios) {
      for (const shape of ["head", "branch"] as const) for (const callers of [2, 4] as const) {
        it(`${scenario}/${policy}/${shape}/${callers}`, async () => {
          const result = await runTrial(currentRuntime, scenario, policy, shape, callers);
          expect(result.correct, JSON.stringify(result)).toBe(true);
        });
      }
    }
    it(`waits for the delegate promise after its payload commits/${policy}`, async () => {
      const result = await runTrial(currentRuntime, "late-set-delete", policy, "head", 2, { afterCommit: true });
      expect(result.correct, JSON.stringify(result)).toBe(true);
      expect(result.conflictingBlocked).toBe(true);
    });
    it(`coordinates connection-factory wrappers/${policy}`, async () => {
      const result = await runFactoryCase(policy);
      expect(result.sequential.counts).toEqual({ get: 3, set: 3, delete: 1 });
      expect(result.sequential.clones).toBe(2);
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }
  it("coordinates direct wrappers sharing the same delegate", async () => {
    const backend = new MapBackend(), shared = delegate(backend);
    const wrappers = Array.from({ length: 4 }, () => new NamespacedPersistentObjectCache("shared", shared));
    await Promise.all(wrappers.map((wrapper, index) => wrapper.set(entry("head", index, `item-${index}/HEAD.json`))));
    await new NamespacedPersistentObjectCache("shared", shared).clear();
    expect(backend.snapshot()).toEqual([]);
  });
  for (const key of ["", "colon:a/'quoted/HEAD.json", "\u03bb/\ud83e\uddf5/HEAD.json"]) {
    it(`coordinates the supported key ${JSON.stringify(key)}`, async () => {
      const result = await runTrial(currentRuntime, "late-set-clear", "content", "head", 2, { key });
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }
  it("drains earlier deletes before reporting a synchronous cleanup throw", async () => {
    const result = await runTrial(currentRuntime, "cleanup-failure", "content", "head", 2, { synchronousCleanupThrow: true });
    expect(result.correct, JSON.stringify(result)).toBe(true);
    expect(result.actions[0]!.originalReason).toBe(true);
  });
  for (const option of ["disabledPolicy", "memoryOnly", "malformedRegistry"] as const) {
    it(`preserves ${option} behaviour`, async () => {
      const result = await runTrial(currentRuntime, "sequential-reuse", "content", "head", 2, { [option]: true });
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }
  it("preserves the first observed rejection while draining later failures", async () => {
    const backend = new MapBackend(), shared = delegate(backend);
    const wrapper = new NamespacedPersistentObjectCache("shared", shared);
    await wrapper.set(entry("head", 1, "a/HEAD.json"));
    await wrapper.set(entry("head", 2, "b/HEAD.json"));
    const late = deferred(), first = new Error("first observed"), second = new Error("later observed");
    const original = shared.delete;
    shared.delete = key => key.endsWith("a/HEAD.json") ? late.promise.then(() => { throw second; })
      : key.endsWith("b/HEAD.json") ? Promise.reject(first) : original.call(shared, key);
    let settled = false, reason: unknown;
    const cleanup = wrapper.destroy().then(() => { settled = true; }, error => { settled = true; reason = error; });
    try { await flush(); expect(settled).toBe(false); }
    finally { late.resolve(); await bounded(cleanup, "Multiple cleanup failures"); }
    expect(reason).toBe(first);
  });
  it("releases idle bookkeeping across 1000 distinct namespace lifecycles", async () => {
    const backend = new MapBackend(), shared = delegate(backend);
    const states = (NamespacedPersistentObjectCache as unknown as {
      mutations?: WeakMap<PersistentObjectCache, Map<string, unknown>>;
    }).mutations;
    for (let index = 0; index < 1000; index++) {
      const wrapper = new NamespacedPersistentObjectCache(`lifecycle-${index}`, shared);
      await wrapper.set(entry("head", 1, "object/HEAD.json"));
      await wrapper.destroy();
      expect(states?.get(shared)?.size ?? 0).toBe(0);
    }
    expect(backend.snapshot()).toEqual([]);
  });
});
