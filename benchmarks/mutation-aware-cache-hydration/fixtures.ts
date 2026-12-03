import {
  MemoryObjectCache,
  TieredObjectCache,
  type CachedJsonObject,
  type PersistentObjectCache,
} from "../../src/browser/cache.js";
import type { CachePolicy } from "../../src/core.js";

export const shapes = ["head", "branch", "index"] as const;
export type Shape = typeof shapes[number];
export const scenarios = [
  "set", "refresh", "miss-then-set", "delete", "clear-memory", "clear-all",
  "destroy", "policy-round-trip", "four-readers-set", "replacement-read",
  "split-readers-set", "unchanged-hit", "unchanged-miss", "unrelated-set",
  "unrelated-delete", "same-policy", "warm-hit", "disabled-policy",
] as const;
export type Scenario = typeof scenarios[number];
export type CacheClass = typeof TieredObjectCache;
const clone = globalThis.structuredClone.bind(globalThis);

export function entry(shape: Shape, version = 1): CachedJsonObject {
  const key = shape === "head" ? "content-trie/notes/HEAD.json"
    : shape === "branch" ? "content-trie/notes/branch.json"
    : "content-trie/notes/indexes/byStatus/page.json";
  return {
    key,
    etag: shape === "head" ? `revision-${version}` : "immutable-content",
    value: shape === "head" ? { revision: version, rootHash: `root-${version}` }
      : shape === "branch" ? { kind: "branch", children: { a: "immutable-child" } }
      : { version: 1, rows: [{ id: "note", values: ["active"] }] },
    cachedAt: version * 100,
    checkedAt: version * 100,
    immutable: shape !== "head",
  };
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} stalled`)), 3_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Operation = { operation: string; key?: string };
export class GatedPersistent implements PersistentObjectCache {
  readonly entries = new Map<string, CachedJsonObject>();
  readonly operations: Operation[] = [];
  readonly reads: Array<{ key: string; release: () => void }> = [];
  private arrival = deferred();
  private draining = false;
  onOperation?: () => void;

  async get(key: string): Promise<CachedJsonObject | null> {
    this.operations.push({ operation: "get", key });
    const snapshot = clone(this.entries.get(key) ?? null);
    const gate = deferred();
    this.reads.push({ key, release: () => gate.resolve() });
    this.onOperation?.();
    this.arrival.resolve();
    this.arrival = deferred();
    if (!this.draining) await gate.promise;
    return snapshot;
  }

  async waitForReads(count: number): Promise<void> {
    while (this.reads.length < count) {
      await bounded(this.arrival.promise, "Persistent arrival");
    }
  }

  release(index: number): void { this.reads[index]!.release(); }

  releaseAll(): void {
    this.draining = true;
    for (const read of this.reads) read.release();
  }

  async set(value: CachedJsonObject): Promise<void> {
    this.operations.push({ operation: "set", key: value.key });
    this.entries.set(value.key, clone(value));
    this.onOperation?.();
  }

  async delete(key: string): Promise<void> {
    this.operations.push({ operation: "delete", key });
    this.entries.delete(key);
    this.onOperation?.();
  }

  async clear(): Promise<void> {
    this.operations.push({ operation: "clear" });
    this.entries.clear();
    this.onOperation?.();
  }

  async destroy(): Promise<void> {
    this.operations.push({ operation: "destroy" });
    this.entries.clear();
    this.onOperation?.();
  }
}

class RecordingMemory extends MemoryObjectCache {
  readonly operations: Operation[] = [];
  onOperation?: () => void;
  override get(key: string) {
    this.operations.push({ operation: "get", key });
    this.onOperation?.();
    return super.get(key);
  }
  override set(value: CachedJsonObject) {
    this.operations.push({ operation: "set", key: value.key });
    this.onOperation?.();
    super.set(value);
  }
  override delete(key: string) {
    this.operations.push({ operation: "delete", key });
    this.onOperation?.();
    super.delete(key);
  }
  override clear() {
    this.operations.push({ operation: "clear" });
    this.onOperation?.();
    super.clear();
  }
}

export async function runScenario(
  Cache: CacheClass,
  scenario: Scenario,
  shape: Shape,
  policy: Exclude<CachePolicy, "none">,
) {
  const original = entry(shape);
  const newer = entry(shape, 2);
  if (scenario === "refresh") {
    Object.assign(newer, clone(original), { checkedAt: 200 });
  }
  const persistent = new GatedPersistent();
  if (scenario !== "miss-then-set" && scenario !== "unchanged-miss") {
    persistent.entries.set(original.key, clone(original));
  }
  const memory = new RecordingMemory();
  if (scenario === "warm-hit") memory.set(original);
  const cache = new Cache(memory, persistent, policy);
  if (scenario === "disabled-policy") cache.setPolicy("none");
  memory.operations.length = 0;
  const reads: Array<Promise<CachedJsonObject | null>> = [];
  const active = new Map<string, number>();
  const bookkeeping: Array<{ trackedKeys: number; activeKeys: number; trackedReaders: number; activeReaders: number }> = [];
  const tracking = () => (cache as unknown as {
    pendingReads?: Map<string, { readers: number }>;
  }).pendingReads;
  const observe = () => {
    const pending = tracking();
    bookkeeping.push({
      trackedKeys: pending?.size ?? 0,
      activeKeys: active.size,
      trackedReaders: pending ? [...pending.values()].reduce((sum, state) => sum + state.readers, 0) : 0,
      activeReaders: [...active.values()].reduce((sum, count) => sum + count, 0),
    });
  };
  memory.onOperation = persistent.onOperation = observe;
  const invoke = () => {
    active.set(original.key, (active.get(original.key) ?? 0) + 1);
    const reading = cache.get(original.key).finally(() => {
      const count = active.get(original.key)! - 1;
      if (count) active.set(original.key, count); else active.delete(original.key);
      observe();
    });
    void reading.catch(() => undefined);
    reads.push(reading);
    return reading;
  };
  let phase = "reading";
  const copies: Array<{ key: string; bytes: number; phase: string; oldInput: boolean }> = [];
  const previousClone = globalThis.structuredClone;
  globalThis.structuredClone = ((value: CachedJsonObject) => {
    const result = previousClone(value);
    copies.push({
      key: value.key, bytes: new TextEncoder().encode(JSON.stringify(value)).byteLength, phase,
      oldInput: value.key === original.key && value.etag === original.etag &&
        value.cachedAt === original.cachedAt && value.checkedAt === original.checkedAt,
    });
    return result;
  }) as typeof structuredClone;
  let expected: Array<CachedJsonObject | null> = [original];
  let expectedMemory: CachedJsonObject | null = original;
  let expectedPersistent: CachedJsonObject | null = original;
  let error: string | null = null;
  try {
    invoke();
    if (scenario === "warm-hit" || scenario === "disabled-policy") {
      if (scenario === "disabled-policy") expected = [null], expectedMemory = null;
      await bounded(Promise.all(reads), "Memory control");
    } else {
      await persistent.waitForReads(1);
      if (scenario === "four-readers-set" || scenario === "split-readers-set") {
        const count = scenario === "four-readers-set" ? 4 : 2;
        for (let index = 1; index < count; index += 1) invoke();
        await persistent.waitForReads(count);
        if (scenario === "split-readers-set") {
          persistent.release(0);
          await bounded(reads[0]!, "First split reader");
        }
        phase = "after-mutation";
        await cache.set(newer);
        expected = Array.from({ length: count }, () => newer);
        if (scenario === "split-readers-set") expected[0] = original;
        expectedMemory = expectedPersistent = newer;
      } else if (scenario === "set" || scenario === "refresh" || scenario === "miss-then-set") {
        phase = "after-mutation";
        await cache.set(newer);
        expected = [newer];
        expectedMemory = expectedPersistent = newer;
      } else if (scenario === "delete" || scenario === "replacement-read") {
        phase = "after-mutation";
        await cache.delete(original.key);
        expected = [null];
        expectedMemory = expectedPersistent = null;
        if (scenario === "replacement-read") {
          persistent.entries.set(original.key, clone(newer));
          invoke();
          await persistent.waitForReads(2);
          persistent.release(0);
          await bounded(reads[0]!, "Old generation");
          expected = [null, newer];
          expectedMemory = expectedPersistent = newer;
        }
      } else if (scenario === "clear-memory" || scenario === "clear-all" || scenario === "destroy" || scenario === "policy-round-trip") {
        phase = "after-mutation";
        if (scenario === "clear-memory") cache.clearMemory();
        if (scenario === "clear-all") await cache.clearAll();
        if (scenario === "destroy") await cache.destroy();
        if (scenario === "policy-round-trip") {
          cache.setPolicy("none");
          cache.setPolicy(policy);
        }
        expected = [null];
        expectedMemory = null;
        if (scenario === "clear-all" || scenario === "destroy") expectedPersistent = null;
      } else if (scenario === "unrelated-set" || scenario === "unrelated-delete") {
        phase = "after-mutation";
        const unrelated = { ...newer, key: "content-trie/other/HEAD.json" };
        if (scenario === "unrelated-set") await cache.set(unrelated);
        else await cache.delete(unrelated.key);
      } else if (scenario === "same-policy") {
        cache.setPolicy(policy);
      } else if (scenario === "unchanged-miss") {
        expected = [null];
        expectedMemory = expectedPersistent = null;
      }
      persistent.releaseAll();
      await bounded(Promise.all(reads), "Scenario completion");
    }
  } catch (failure) {
    error = String(failure);
  } finally {
    persistent.releaseAll();
    await Promise.allSettled(reads);
    globalThis.structuredClone = previousClone;
  }
  observe();
  const operations = clone(memory.operations);
  const retained = memory.get(original.key);
  const persisted = clone(persistent.entries.get(original.key) ?? null);
  const settled = await Promise.allSettled(reads);
  const returned = settled.map((result) => result.status === "fulfilled" ? result.value : null);
  const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const preferredMemory = scenario !== "miss-then-set" || equal(returned, [newer]);
  const valuesCorrect = equal(returned, expected) ||
    (scenario === "miss-then-set" && equal(returned, [null]));
  return {
    scenario, shape, policy, returned, retained, persisted,
    expected: { returned: expected, memory: expectedMemory, persistent: expectedPersistent },
    correct: error === null && valuesCorrect && equal(retained, expectedMemory) && equal(persisted, expectedPersistent),
    preferredMemory, error, persistentOperations: persistent.operations,
    memoryOperations: operations, copies,
    metrics: cache.metrics(), bookkeeping,
    bookkeepingBounded: bookkeeping.every((sample) =>
      sample.trackedKeys <= sample.activeKeys && sample.trackedReaders <= sample.activeReaders),
    finalTrackedKeys: tracking()?.size ?? 0,
    trackingPresent: tracking() instanceof Map,
  };
}
