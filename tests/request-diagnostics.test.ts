import { describe, expect, it, vi } from "vitest";
import {
  PreconditionFailedError,
  type ObjectStore,
  type StoredObject,
} from "../src/core.js";
import { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../src/engines/immutable-snapshot.js";
import {
  RequestDiagnosticsRecorder,
  type AuthorityRequestDiagnostics,
} from "../src/request-diagnostics.js";
import { rebuildStudioIndexes } from "../src/studio-api.js";

describe("request diagnostic accounting", () => {
  it("counts attempted bytes, returned bytes and conditional failures without changing store calls", async () => {
    const store = fakeStore();
    store.get.mockResolvedValueOnce({ bytes: new Uint8Array(3), etag: "private-etag" });
    store.list.mockResolvedValue(["\u00e9", "ab"]);
    store.put
      .mockRejectedValueOnce(new PreconditionFailedError("private-immutable-error"))
      .mockRejectedValueOnce(new PreconditionFailedError("private-head-error"));
    const sink = vi.fn();
    const recorder = new RequestDiagnosticsRecorder("POST", "/api/collections/private", sink);
    const observed = recorder.observeStore(store, "data");
    const bytes = new Uint8Array(3);
    const condition = { ifNoneMatch: true };
    await observed.get("private-get");
    await observed.get("private-missing");
    await observed.list("private-prefix");
    await expect(observed.put("private/page.json", bytes, condition)).rejects.toThrow("private-immutable-error");
    await expect(observed.put("private/HEAD.json", bytes, condition)).rejects.toThrow("private-head-error");
    await observed.put("private/HEAD.json", bytes, condition);
    await observed.delete("private-delete");
    const event = recorder.finish(200)!;
    await Promise.resolve();
    expect(store.put).toHaveBeenCalledTimes(3);
    expect(store.put).toHaveBeenNthCalledWith(1, "private/page.json", bytes, condition);
    expect(store.get.mock.calls).toEqual([["private-get"], ["private-missing"]]);
    expect(store.list).toHaveBeenCalledExactlyOnceWith("private-prefix");
    expect(store.delete).toHaveBeenCalledExactlyOnceWith("private-delete");
    expect(event.stores.data).toMatchObject({
      get: { count: 2, bytes: 3, errors: 0 },
      put: { count: 3, bytes: 9, errors: 2 },
      list: { count: 1, bytes: 4, errors: 0 },
      delete: { count: 1, bytes: 0, errors: 0 },
      preconditionFailures: 2,
      inFlight: 0,
    });
    expect(event.commit).toEqual({ casAttempts: 2, casConflicts: 1, casRetries: 0 });
    expect(sink).toHaveBeenCalledExactlyOnceWith(event);
    expect(JSON.stringify(event)).not.toContain("private");
  });

  it("separates parallel operation sums from elapsed phase and request time", async () => {
    let now = 0;
    const first = deferred<Awaited<ReturnType<ObjectStore["get"]>>>();
    const second = deferred<Awaited<ReturnType<ObjectStore["get"]>>>();
    const store = fakeStore();
    store.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const recorder = new RequestDiagnosticsRecorder("GET", "/api/objects/secret", () => {}, () => now);
    const observed = recorder.observeStore(store, "data");
    const a = observed.get("a");
    const b = observed.get("b");
    now = 5;
    first.resolve({ etag: "a", bytes: new Uint8Array(2) });
    await a;
    now = 10;
    second.resolve({ etag: "b", bytes: new Uint8Array(3) });
    await b;
    const event = recorder.finish(200)!;
    expect(event.durationMs).toBe(10);
    expect(event.stores.data.get.durationMs).toBe(15);
    expect(event.phases.stateLoad.durationMs).toBe(10);
    expect(event.stores.data.get.bytes).toBe(5);
  });

  it("freezes an in-flight error snapshot without later mutation or duplicate delivery", async () => {
    let now = 0;
    const pending = deferred<Awaited<ReturnType<ObjectStore["get"]>>>();
    const store = fakeStore();
    store.get.mockReturnValue(pending.promise);
    const sink = vi.fn();
    const recorder = new RequestDiagnosticsRecorder("GET", "/api/read-bundles/private", sink, () => now);
    const reading = recorder.observeStore(store, "data").get("private-key");
    now = 3;
    const event = recorder.finish(500)!;
    expect(event.stores.data.inFlight).toBe(1);
    expect(event.phases.stateLoad).toEqual({ count: 1, durationMs: 3, inFlight: 1 });
    expect(event.stores.data.get).toMatchObject({ count: 1, bytes: 0, durationMs: 0 });
    const serialized = JSON.stringify(event);
    now = 20;
    pending.resolve({ etag: "private-etag", bytes: new Uint8Array(99) });
    await reading;
    expect(recorder.finish(200)).toBeUndefined();
    expect(JSON.stringify(event)).toBe(serialized);
    expect(sink).toHaveBeenCalledExactlyOnceWith(event);
    expect(() => Object.assign(event.stores.data.get, { count: 999 })).toThrow(TypeError);
  });

  it("uses elapsed unions for nested preparation spans and always ends response preparation", () => {
    let now = 0;
    const recorder = new RequestDiagnosticsRecorder("POST", "/", () => {}, () => now);
    const outer = recorder.startPreparation();
    now = 2;
    const inner = recorder.startPreparation();
    now = 4;
    outer();
    now = 6;
    inner();
    outer();
    expect(() => recorder.prepareResponse(() => {
      now = 9;
      throw new Error("private-serialization-error");
    })).toThrow("private-serialization-error");
    const event = recorder.finish(500)!;
    expect(event.phases.objectPreparation).toEqual({ count: 2, durationMs: 6, inFlight: 0 });
    expect(event.phases.responsePreparation).toEqual({ count: 1, durationMs: 3, inFlight: 0 });
  });

  it("supports frozen Worker clocks and keeps authentication out of data phases and CAS counts", async () => {
    const recorder = new RequestDiagnosticsRecorder("POST", "/api/auth/private", () => {}, () => 0);
    const store = recorder.observeStore(fakeStore(), "auth");
    await store.get("private");
    await store.put("private/HEAD.json", new Uint8Array(5), { ifNoneMatch: true });
    const event = recorder.finish(200)!;
    expect(event.stores.auth).toMatchObject({
      get: { count: 1, durationMs: 0 },
      put: { count: 1, bytes: 5, durationMs: 0 },
    });
    expect(event.stores.data.get.count).toBe(0);
    expect(event.phases.headPublication.count).toBe(0);
    expect(event.commit.casAttempts).toBe(0);
    expect(event.durationMs).toBe(0);
  });

  it("never exposes unknown methods, raw paths, queries or error messages", async () => {
    for (const [target, route] of [
      ["/api/configuration/private?token=private", "other"],
      ["http://private:private@host.invalid/api/objects/private?token=private", "objects"],
      ["http://[invalid/private", "other"],
    ] as const) {
      const store = fakeStore();
      store.get.mockRejectedValue(new Error("private-provider-error"));
      const recorder = new RequestDiagnosticsRecorder("PRIVATE", target, () => {});
      await expect(recorder.observeStore(store, "data").get("private")).rejects.toThrow();
      const event = recorder.finish(503)!;
      expect(event).toMatchObject({ method: "_OTHER", route, errorCategory: "storage" });
      expect(JSON.stringify(event)).not.toContain("private");
    }
  });

  it("delivers without a recorder this-binding and registers a handled promise with waitUntil", async () => {
    const promises: Promise<unknown>[] = [];
    let received: AuthorityRequestDiagnostics | undefined;
    const recorder = new RequestDiagnosticsRecorder("GET", "/healthz", function (this: unknown, event) {
      expect(this).toBeUndefined();
      received = event;
      return Promise.reject(new Error("private-sink-error"));
    });
    const event = recorder.finish(200, {
      waitUntil(promise) { promises.push(promise); },
    });
    expect(promises).toHaveLength(1);
    await expect(promises[0]).resolves.toBeUndefined();
    expect(received).toBe(event);
  });

  it("ignores synchronous delivery and waitUntil failures", async () => {
    const sink = vi.fn(() => { throw new Error("private-sink-error"); });
    const recorder = new RequestDiagnosticsRecorder("GET", "/readyz", sink);
    expect(() => recorder.finish(200, {
      waitUntil() { throw new Error("private-context-error"); },
    })).not.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sink).toHaveBeenCalledOnce();
  });

  it("bounds Worker keepalive for a never-resolving sink and clears completed timers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let background!: Promise<unknown>;
      const context = { waitUntil(promise: Promise<unknown>) { background = promise; } };
      const recorder = new RequestDiagnosticsRecorder("GET", "/healthz", () => new Promise<void>(() => {}));
      recorder.finish(200, context);
      let completed = false;
      void background.then(() => { completed = true; });
      await vi.advanceTimersByTimeAsync(999);
      expect(completed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(background).resolves.toBeUndefined();
      expect(completed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      new RequestDiagnosticsRecorder("GET", "/", () => {}).finish(200, context);
      await background;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores Worker keepalive allocation failures without dropping sink error handling", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(() => {
      throw new Error("timer capacity exhausted");
    });
    try {
      let background!: Promise<unknown>;
      const sink = vi.fn(() => Promise.reject(new Error("sink failed")));
      const recorder = new RequestDiagnosticsRecorder("GET", "/healthz", sink);
      expect(() => recorder.finish(200, {
        waitUntil(promise) { background = promise; },
      })).not.toThrow();
      await expect(background).resolves.toBeUndefined();
      await Promise.resolve();
      expect(sink).toHaveBeenCalledOnce();
    } finally {
      timer.mockRestore();
    }
  });

  it.each(["trie", "snapshot"] as const)("counts restarted %s attempts, not the terminal conflict", async (layout) => {
    const recorder = new RequestDiagnosticsRecorder("POST", "/api/collections/private", () => {});
    const backing = fakeStore();
    backing.put.mockImplementation(async (key) => {
      if (key.endsWith("/HEAD.json")) throw new PreconditionFailedError("private-conflict");
      return { etag: "immutable" };
    });
    const Engine = layout === "trie" ? ContentAddressedTrieEngine : ImmutableSnapshotEngine;
    const engine = new Engine(
      recorder.observeStore(backing, "data"), 3, undefined, false, {}, false, recorder,
    );
    await expect(engine.put("notes", "a", { id: "a" })).rejects.toThrow("exceeded");
    const event = recorder.finish(500)!;
    expect(event.commit).toEqual({ casAttempts: 3, casConflicts: 3, casRetries: 2 });
    expect(event.errorCategory).toBe("conflict");
    expect(engine.diagnostics().casRetries).toBe(3);
  });

  it.each(["trie", "snapshot"] as const)("ends %s preparation when content addressing fails", async (layout) => {
    const recorder = new RequestDiagnosticsRecorder("POST", "/api/collections/private", () => {});
    const Engine = layout === "trie" ? ContentAddressedTrieEngine : ImmutableSnapshotEngine;
    const engine = new Engine(
      recorder.observeStore(fakeStore(), "data"), 3,
      () => { throw new Error("private-address-error"); },
      false, {}, false, recorder,
    );
    await expect(engine.put("notes", "a", { id: "a" })).rejects.toThrow("private-address-error");
    const event = recorder.finish(500)!;
    expect(event.phases.objectPreparation.count).toBeGreaterThan(0);
    expect(event.phases.objectPreparation.inFlight).toBe(0);
    expect(event.stores.data.put.count).toBe(0);
  });

  it.each(["trie", "snapshot"] as const)("includes %s Studio rewriter retries and preparation", async (layout) => {
    const objects = new Map<string, StoredObject>();
    let revision = 0;
    let failHead = false;
    const backing: ObjectStore = {
      async get(key) { return objects.get(key) ?? null; },
      async put(key, bytes, conditions) {
        const current = objects.get(key);
        if (
          (failHead && key.endsWith("/HEAD.json")) ||
          (conditions?.ifNoneMatch && current) ||
          (conditions?.ifMatch !== undefined && conditions.ifMatch !== current?.etag)
        ) {
          if (key.endsWith("/HEAD.json")) failHead = false;
          throw new PreconditionFailedError("private-conflict");
        }
        const etag = String(++revision);
        objects.set(key, { etag, bytes: bytes.slice() });
        return { etag };
      },
      async delete(key) { objects.delete(key); },
      async list(prefix) { return [...objects.keys()].filter((key) => key.startsWith(prefix)); },
    };
    const Seed = layout === "trie" ? ContentAddressedTrieEngine : ImmutableSnapshotEngine;
    await new Seed(backing).put("notes", "a", { id: "a", value: 1 });
    const recorder = new RequestDiagnosticsRecorder("POST", "/api/studio/private", () => {});
    const store = recorder.observeStore(backing, "data");
    failHead = true;
    await rebuildStudioIndexes({
      runtime: {
        store,
        trie: new ContentAddressedTrieEngine(store),
        snapshot: new ImmutableSnapshotEngine(store),
        requestDiagnostics: recorder,
      },
      collection: "notes",
      layout,
      collectionIndexes: {},
      addressNode: async (bytes) => {
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
        return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      },
    });
    const event = recorder.finish(200)!;
    expect(event.commit).toEqual({ casAttempts: 2, casConflicts: 1, casRetries: 1 });
    expect(event.phases.objectPreparation.count).toBeGreaterThan(0);
    expect(event.phases.objectPreparation.inFlight).toBe(0);
  });
});

function fakeStore() {
  return {
    get: vi.fn<ObjectStore["get"]>().mockResolvedValue(null),
    put: vi.fn<ObjectStore["put"]>().mockResolvedValue({ etag: "etag" }),
    delete: vi.fn<ObjectStore["delete"]>().mockResolvedValue(undefined),
    list: vi.fn<ObjectStore["list"]>().mockResolvedValue([]),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settled) => { resolve = settled; });
  return { promise, resolve };
}
