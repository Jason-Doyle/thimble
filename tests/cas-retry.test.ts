import { afterEach, describe, expect, it, vi } from "vitest";
import { PreconditionFailedError, type ObjectStore, type PutConditions, type StoredObject } from "../src/core.js";
import { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../src/engines/immutable-snapshot.js";
import { CasRetryController, CasRetryExhaustedError, validateCasRetryPolicy, type CasRetryPolicy } from "../src/cas-retry.js";

afterEach(() => vi.restoreAllMocks());

describe.each([
  { name: "Trie", Engine: ContentAddressedTrieEngine },
  { name: "Snapshot", Engine: ImmutableSnapshotEngine },
])("$name CAS retry budget", ({ Engine }) => {
  it("does not start another attempt after a failed HEAD call spends the budget", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const store = new TestStore();
    store.beforeHead = () => {
      now += 20;
      throw new PreconditionFailedError("fixture conflict");
    };
    const engine = new Engine(store, 40, undefined, false, {}, false, undefined, {
      maxElapsedMs: 10,
    });
    const error = await engine.put("items", "one", { id: "one", value: 1 }).catch((failure) => failure);
    expect(store.headPuts).toBe(1);
    expect(error).toMatchObject({
      name: "CasRetryExhaustedError", reason: "elapsed_budget", attempts: 1,
    });
    expect(await engine.scan("items")).toEqual([]);
  });

  it("uses capped full jitter and keeps the independent attempt limit", async () => {
    const clock = controlledClock();
    const store = new TestStore();
    store.beforeHead = () => { throw new PreconditionFailedError("fixture conflict"); };
    const engine = new Engine(store, 4, undefined, false, {}, false, undefined, {
      maxElapsedMs: 1_000, baseDelayMs: 10, maxDelayMs: 25,
    });
    const error = await engine.put("items", "one", { id: "one" }).catch((failure) => failure);
    expect(clock.delays).toEqual([5, 10, 12.5]);
    expect(error).toBeInstanceOf(CasRetryExhaustedError);
    expect(error).toMatchObject({ reason: "attempt_limit", attempts: 4, elapsedMs: 27.5 });
    expect(engine.diagnostics().casRetries).toBe(4);
  });

  it("checks the budget again after a delayed timer wakes up", async () => {
    const clock = controlledClock(20);
    const store = new TestStore();
    store.beforeHead = () => { throw new PreconditionFailedError("fixture conflict"); };
    const engine = new Engine(store, 40, undefined, false, {}, false, undefined, { maxElapsedMs: 10 });
    await expect(engine.put("items", "one", { id: "one" })).rejects.toMatchObject({
      reason: "elapsed_budget", attempts: 1,
    });
    expect(clock.delays).toEqual([5]);
    expect(store.headPuts).toBe(1);
  });

  it("does not cancel or reject a successful publication that finishes beyond the budget", async () => {
    const clock = controlledClock();
    const store = new TestStore();
    store.beforeHead = () => { clock.advance(100); };
    const engine = new Engine(store, 40, undefined, false, {}, false, undefined, { maxElapsedMs: 10 });
    await engine.put("items", "one", { id: "one", value: 1 });
    expect(await engine.get("items", "one")).toEqual({ id: "one", value: 1 });
    expect(clock.delays).toEqual([]);
    expect(store.headPuts).toBe(1);
  });

  it("propagates unknown provider failures without retrying", async () => {
    const clock = controlledClock();
    const store = new TestStore();
    const failure = new Error("transport outcome is unknown");
    store.beforeHead = () => { throw failure; };
    const engine = new Engine(store, 40, undefined, false, {}, false, undefined, { maxElapsedMs: 10 });
    await expect(engine.put("items", "one", { id: "one" })).rejects.toBe(failure);
    expect(store.headPuts).toBe(1);
    expect(clock.delays).toEqual([]);
  });

  it("propagates timer allocation failures without starting another attempt", async () => {
    controlledClock();
    const failure = new Error("timer capacity");
    vi.spyOn(globalThis, "setTimeout").mockImplementation(() => { throw failure; });
    const store = new TestStore();
    store.beforeHead = () => { throw new PreconditionFailedError("fixture conflict"); };
    const engine = new Engine(store, 40, undefined, false, {}, false, undefined, { maxElapsedMs: 10 });
    await expect(engine.put("items", "one", { id: "one" })).rejects.toBe(failure);
    expect(store.headPuts).toBe(1);
  });

  it("copies policy settings and starts a fresh budget for every operation", async () => {
    const clock = controlledClock();
    const store = new TestStore();
    const supplied = { maxElapsedMs: 10, baseDelayMs: 2, maxDelayMs: 2 };
    const engine = new Engine(store, 40, undefined, false, {}, false, undefined, supplied);
    supplied.maxElapsedMs = 1_000;
    store.beforeHead = () => { clock.advance(100); };
    await engine.put("items", "one", { id: "one" });
    let remainingConflicts = 1;
    store.beforeHead = () => {
      if (remainingConflicts-- > 0) throw new PreconditionFailedError("fixture conflict");
    };
    await engine.put("items", "two", { id: "two" });
    expect(clock.delays).toEqual([1]);
    store.beforeHead = () => {
      clock.advance(20);
      throw new PreconditionFailedError("fixture conflict");
    };
    await expect(engine.put("items", "three", { id: "three" })).rejects.toMatchObject({
      reason: "elapsed_budget", attempts: 1,
    });
  });

  it("preserves immediate retries and generic exhaustion when omitted", async () => {
    const clock = controlledClock();
    const store = new TestStore();
    store.beforeHead = () => { throw new PreconditionFailedError("fixture conflict"); };
    const engine = new Engine(store, 3);
    const error = await engine.put("items", "one", { id: "one" }).catch((failure) => failure);
    expect(error.name).toBe("Error");
    expect(error.message).toContain("exceeded 3 retries");
    expect(store.headPuts).toBe(3);
    expect(clock.delays).toEqual([]);
    expect(performance.now).not.toHaveBeenCalled();
  });

  it.each(["delete", "restore", "eraseAll", "purgeDeleted", "replaceStored", "rebuild"] as const)(
    "applies one budget to %s without a nested expected-HEAD retry loop",
    async (operation) => {
      const store = new TestStore();
      const seed = new Engine(store);
      const instant = new Date("2026-01-01T00:00:00.000Z");
      await seed.putMany("items", [{ id: "visible", value: 1 }, { id: "deleted", value: 2 }]);
      await seed.delete("items", "deleted", { now: instant, restoreWindowMs: 1_000, purgeGraceMs: 1_000 });
      const before = await seed.scan("items");
      const clock = controlledClock();
      store.headPuts = 0;
      store.beforeHead = () => {
        clock.advance(20);
        throw new PreconditionFailedError("fixture conflict");
      };
      const engine = new Engine(store, 40, undefined, false, {}, true, undefined, { maxElapsedMs: 10 });
      const result = operation === "delete"
        ? engine.delete("items", "visible", { now: instant, restoreWindowMs: 1_000, purgeGraceMs: 1_000 })
        : operation === "restore"
          ? engine.restore("items", "deleted", new Date(instant.getTime() + 500))
          : operation === "eraseAll"
            ? engine.eraseAll("items", { now: instant, restoreWindowMs: 1_000, purgeGraceMs: 1_000 })
            : operation === "purgeDeleted"
              ? engine.purgeDeleted("items", new Date(instant.getTime() + 2_000))
              : operation === "rebuild" && engine instanceof ContentAddressedTrieEngine
                ? engine.rebuildIndexesFromStored("items", before)
                : engine.replaceStored("items", [{ id: "replacement" }]);
      await expect(result).rejects.toMatchObject({ reason: "elapsed_budget", attempts: 1 });
      expect(store.headPuts).toBe(1);
      expect(await seed.scan("items")).toEqual(before);
      expect(clock.delays).toEqual([]);
    },
  );
});

describe("CAS retry policy admission", () => {
  it.each([
    null, false, [], {}, { maxElapsedMs: 0 }, { maxElapsedMs: NaN },
    { maxElapsedMs: Infinity }, { maxElapsedMs: 1.5 }, { maxElapsedMs: 2_147_483_648 },
    { maxElapsedMs: 10, baseDelayMs: null }, { maxElapsedMs: 10, baseDelayMs: 0 },
    { maxElapsedMs: 10, maxDelayMs: "10" }, { maxElapsedMs: 10, baseDelayMs: 20, maxDelayMs: 10 },
  ])("rejects invalid settings %#", (policy) => {
    expect(() => validateCasRetryPolicy(policy as CasRetryPolicy)).toThrow(TypeError);
  });

  it("caps a retry timer to the remaining budget without admitting a late attempt", async () => {
    const clock = controlledClock();
    const retry = new CasRetryController(validateCasRetryPolicy({ maxElapsedMs: 3 })!);
    await retry.beforeAttempt();
    await expect(retry.beforeAttempt()).rejects.toMatchObject({ reason: "elapsed_budget", attempts: 1 });
    expect(clock.delays).toEqual([3]);
  });
});

function controlledClock(timerOverrun = 0) {
  let now = 0;
  const delays: number[] = [];
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay = 0) => {
    delays.push(delay);
    now += delay + timerOverrun;
    queueMicrotask(callback);
    return {} as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  return { delays, advance(amount: number) { now += amount; } };
}

class TestStore implements ObjectStore {
  objects = new Map<string, StoredObject>();
  headPuts = 0;
  beforeHead?: () => void | Promise<void>;
  private sequence = 0;

  async get(key: string) { return this.objects.get(key) ?? null; }
  async put(key: string, bytes: Uint8Array, conditions: PutConditions = {}) {
    if (key.endsWith("/HEAD.json")) {
      this.headPuts += 1;
      await this.beforeHead?.();
    }
    const current = this.objects.get(key);
    if ((conditions.ifMatch !== undefined && current?.etag !== conditions.ifMatch) ||
        (conditions.ifNoneMatch && current)) {
      throw new PreconditionFailedError("fixture conflict");
    }
    const etag = String(++this.sequence);
    this.objects.set(key, { etag, bytes: bytes.slice() });
    return { etag };
  }
  async delete(key: string) { this.objects.delete(key); }
  async list(prefix: string) { return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort(); }
}
