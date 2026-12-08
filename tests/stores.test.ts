import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PreconditionFailedError } from "../src/core.js";
import type {
  ObjectStore,
  PutConditions,
  StoredObject,
} from "../src/core.js";
import {
  CachedObjectStore,
  LocalObjectStore,
  MeteredObjectStore,
  PrefixObjectStore,
} from "../src/providers/local.js";

describe("local object store", () => {
  it("models conditional object writes", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "object-store-poc-"),
    );
    try {
      const store = new LocalObjectStore(temporaryDirectory);
      const first = await store.put(
        "records/item.json",
        Buffer.from('{"value":1}'),
        { ifNoneMatch: true },
      );

      await expect(
        store.put(
          "records/item.json",
          Buffer.from('{"value":2}'),
          { ifNoneMatch: true },
        ),
      ).rejects.toBeInstanceOf(PreconditionFailedError);

      await expect(
        store.put(
          "records/item.json",
          Buffer.from('{"value":2}'),
          { ifMatch: "wrong-etag" },
        ),
      ).rejects.toBeInstanceOf(PreconditionFailedError);

      await store.put(
        "records/item.json",
        Buffer.from('{"value":2}'),
        { ifMatch: first.etag },
      );

      const stored = await store.get("records/item.json");
      expect(Buffer.from(stored!.bytes).toString("utf8")).toBe(
        '{"value":2}',
      );
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("distinguishes location and content cache policies", async () => {
    const temporaryDirectory = await mkdtemp(
      path.join(os.tmpdir(), "object-cache-poc-"),
    );
    try {
      const metered = new MeteredObjectStore(
        new LocalObjectStore(temporaryDirectory),
      );
      const cache = new CachedObjectStore(metered, {
        mutableTtlMs: 1_000,
        maxBytes: 1024 * 1024,
        maxEntries: 100,
      });

      await metered.put(
        "content-trie/products/HEAD.json",
        Buffer.from('{"revision":1,"rootHash":"root"}'),
      );
      await metered.put(
        "content-trie/products/nodes/root.json",
        Buffer.from('{"kind":"root","children":{"a":"branch"}}'),
      );
      await metered.put(
        "content-trie/products/nodes/leaf.json",
        Buffer.from('{"kind":"leaf","documents":{"p":{"id":"p"}}}'),
      );

      metered.reset();
      cache.setPolicy("locations");
      await cache.get("content-trie/products/HEAD.json");
      await cache.get("content-trie/products/HEAD.json");
      await cache.get("content-trie/products/nodes/root.json");
      await cache.get("content-trie/products/nodes/root.json");
      await cache.get("content-trie/products/nodes/leaf.json");
      await cache.get("content-trie/products/nodes/leaf.json");

      expect(metered.snapshot().get.count).toBe(4);
      expect(cache.snapshot().hits).toBe(2);

      metered.reset();
      cache.resetMetrics();
      cache.setPolicy("content");
      await cache.get("content-trie/products/nodes/leaf.json");
      await cache.get("content-trie/products/nodes/leaf.json");

      expect(metered.snapshot().get.count).toBe(1);
      expect(cache.snapshot().hits).toBe(1);
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("keeps empty-prefix listings inside their configured namespace", async () => {
    const delegate = new PrefixMatchingStore([
      "app/one.json",
      "app/nested/two.json",
      "app-other/private.json",
    ]);
    const store = new PrefixObjectStore(delegate, "app");

    await expect(store.list("")).resolves.toEqual([
      "nested/two.json",
      "one.json",
    ]);
    expect(delegate.lastPrefix).toBe("app/");
  });

  it.each(["/app", "///app///"])(
    "lists the same normalised namespace used by writes for %s",
    async (prefix) => {
      const delegate = new MemoryStore();
      const store = new PrefixObjectStore(delegate, prefix);
      await store.put("one.json", Buffer.from("one"));
      await store.put("nested/two.json", Buffer.from("two"));
      await delegate.put("app-other/private.json", Buffer.from("outside"));
      expect(await store.get("one.json")).not.toBeNull();
      await expect(store.list("")).resolves.toEqual(["nested/two.json", "one.json"]);
      await expect(store.list("nested/")).resolves.toEqual(["nested/two.json"]);
      await store.delete("one.json");
      await expect(store.list("")).resolves.toEqual(["nested/two.json"]);
    },
  );
});

describe("object-store cache consistency", () => {
  const options = { mutableTtlMs: 60_000, maxBytes: 65_536, maxEntries: 10 };
  const text = (object: StoredObject | null) =>
    object ? new TextDecoder().decode(object.bytes) : null;

  it.each(["put", "delete", "clear", "policy"] as const)(
    "fences every admitted late read after %s",
    async (operation) => {
      const store = new MemoryStore();
      const key = operation === "delete" ? "notes/nodes/leaf.json" : "notes/HEAD.json";
      await store.put(key, Buffer.from("old"));
      const cache = new CachedObjectStore(store, options);
      const entered = deferred();
      const release = deferred();
      let arrivals = 0;
      store.afterGet = async () => {
        if (++arrivals <= 3) {
          if (arrivals === 3) entered.resolve();
          await release.promise;
        }
      };
      const pending = Array.from({ length: 3 }, () => cache.get(key));
      try {
        await entered.promise;
        if (operation === "put") await cache.put(key, Buffer.from("new"));
        else if (operation === "delete") await cache.delete(key);
        else {
          await store.put(key, Buffer.from("new"));
          if (operation === "clear") cache.clear();
          else {
            cache.setPolicy("none");
            cache.setPolicy("content");
          }
        }
        release.resolve();
        expect((await Promise.all(pending)).map(text)).toEqual(["old", "old", "old"]);
        expect(text(await cache.get(key))).toBe(operation === "delete" ? null : "new");
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
      }
    },
  );

  it("keeps an unrelated in-flight fill eligible", async () => {
    const store = new MemoryStore();
    await store.put("a/HEAD.json", Buffer.from("old-a"));
    await store.put("b/HEAD.json", Buffer.from("old-b"));
    const cache = new CachedObjectStore(store, options);
    const entered = deferred();
    const release = deferred();
    let arrivals = 0;
    store.afterGet = async () => {
      if (++arrivals <= 2) {
        if (arrivals === 2) entered.resolve();
        await release.promise;
      }
    };
    const pending = [cache.get("a/HEAD.json"), cache.get("b/HEAD.json")];
    try {
      await entered.promise;
      await cache.put("a/HEAD.json", Buffer.from("new-a"));
      release.resolve();
      expect((await Promise.all(pending)).map(text)).toEqual(["old-a", "old-b"]);
      expect(text(await cache.get("a/HEAD.json"))).toBe("new-a");
      expect(text(await cache.get("b/HEAD.json"))).toBe("old-b");
      expect(store.getCalls).toBe(2);
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
    }
  });

  it.each(["conflict", "uncertain"] as const)(
    "does not refill old state after a %s write failure",
    async (mode) => {
      const store = new MemoryStore();
      const key = "notes/HEAD.json";
      await store.put(key, Buffer.from("old"));
      const cache = new CachedObjectStore(store, options);
      const entered = deferred();
      const release = deferred();
      let held = false;
      store.afterGet = async () => {
        if (!held) { held = true; entered.resolve(); await release.promise; }
      };
      const pending = cache.get(key);
      const failure = mode === "conflict" ? new PreconditionFailedError("stale") : new Error("receipt lost");
      try {
        await entered.promise;
        if (mode === "conflict") {
          await store.put(key, Buffer.from("new"));
          store.beforePut = async () => { throw failure; };
        } else store.afterPut = async () => { throw failure; };
        await expect(cache.put(key, Buffer.from("new"))).rejects.toBe(failure);
        release.resolve();
        expect(text(await pending)).toBe("old");
        expect(text(await cache.get(key))).toBe("new");
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    },
  );

  it("invalidates cache fills after an uncertain delete outcome", async () => {
    const store = new MemoryStore();
    const key = "notes/nodes/leaf.json";
    await store.put(key, Buffer.from("old"));
    const cache = new CachedObjectStore(store, options);
    const entered = deferred();
    const release = deferred();
    let held = false;
    store.afterGet = async () => {
      if (!held) { held = true; entered.resolve(); await release.promise; }
    };
    const pending = cache.get(key);
    const failure = new Error("delete receipt lost");
    try {
      await entered.promise;
      store.afterDelete = async () => { throw failure; };
      await expect(cache.delete(key)).rejects.toBe(failure);
      release.resolve();
      expect(text(await pending)).toBe("old");
      expect(await cache.get(key)).toBeNull();
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
  });

  it.each(["put-put", "put-delete", "delete-put"] as const)(
    "does not downgrade cache state when %s responses finish out of order",
    async (order) => {
      const store = new MemoryStore();
      const key = "notes/HEAD.json";
      await store.put(key, Buffer.from("old"));
      const cache = new CachedObjectStore(store, options);
      const entered = deferred();
      const release = deferred();
      let held = false;
      const hold = async () => {
        if (!held) { held = true; entered.resolve(); await release.promise; }
      };
      if (order.startsWith("put")) store.afterPut = hold;
      else store.afterDelete = hold;
      const first = order.startsWith("put")
        ? cache.put(key, Buffer.from("first"))
        : cache.delete(key);
      try {
        await entered.promise;
        if (order.endsWith("put")) await cache.put(key, Buffer.from("second"));
        else await cache.delete(key);
        release.resolve();
        await first;
        expect(text(await cache.get(key))).toBe(order.endsWith("put") ? "second" : null);
      } finally {
        release.resolve();
        await Promise.allSettled([first]);
      }
    },
  );

  it.each([
    { maxEntries: 1, maxBytes: 1_024 },
    { maxEntries: 10, maxBytes: 3 },
  ])("enforces budgets when the oldest key is empty: %j", async (limits) => {
    const cache = new CachedObjectStore(new MemoryStore(), { ...options, ...limits });
    await cache.put("", Buffer.from("aaa"));
    await cache.put("next", Buffer.from("b"));
    expect(cache.snapshot().entries).toBeLessThanOrEqual(limits.maxEntries);
    expect(cache.snapshot().bytes).toBeLessThanOrEqual(limits.maxBytes);
  });

  it.each(["Uint8Array", "Buffer"] as const)("owns cached bytes independently of caller %s buffers", async (kind) => {
    const store = new MemoryStore();
    const cache = new CachedObjectStore(store, options);
    const input = kind === "Buffer" ? Buffer.from("value") : new TextEncoder().encode("value");
    const committed = await cache.put("notes/HEAD.json", input);
    input.fill(0);
    const hit = await cache.get("notes/HEAD.json");
    expect(text(hit)).toBe("value");
    hit!.bytes.fill(0);
    hit!.etag = "caller-change";
    const again = await cache.get("notes/HEAD.json");
    expect(text(again)).toBe("value");
    expect(again!.etag).toBe(committed.etag);
    cache.clear();
    const miss = await cache.get("notes/HEAD.json");
    miss!.bytes.fill(0);
    expect(text(await cache.get("notes/HEAD.json"))).toBe("value");
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

class MemoryStore implements ObjectStore {
  private readonly objects = new Map<string, StoredObject>();
  private revision = 0;
  getCalls = 0;
  afterGet?: (key: string) => Promise<void>;
  beforePut?: (key: string) => Promise<void>;
  afterPut?: (key: string) => Promise<void>;
  afterDelete?: (key: string) => Promise<void>;

  async get(key: string): Promise<StoredObject | null> {
    this.getCalls++;
    const current = this.objects.get(key);
    const snapshot = current ? { bytes: new Uint8Array(current.bytes), etag: current.etag } : null;
    await this.afterGet?.(key);
    return snapshot;
  }

  async put(key: string, bytes: Uint8Array, conditions: PutConditions = {}): Promise<{ etag: string }> {
    await this.beforePut?.(key);
    const current = this.objects.get(key);
    if (conditions.ifNoneMatch && current ||
        conditions.ifMatch !== undefined && conditions.ifMatch !== current?.etag) {
      throw new PreconditionFailedError(key);
    }
    const etag = String(++this.revision);
    this.objects.set(key, { bytes: new Uint8Array(bytes), etag });
    await this.afterPut?.(key);
    return { etag };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
    await this.afterDelete?.(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

class PrefixMatchingStore implements ObjectStore {
  lastPrefix = "";

  constructor(private readonly keys: string[]) {}

  get(_key: string): Promise<StoredObject | null> {
    return Promise.resolve(null);
  }

  put(
    _key: string,
    _bytes: Uint8Array,
    _conditions?: PutConditions,
  ): Promise<{ etag: string }> {
    return Promise.resolve({ etag: "unused" });
  }

  delete(_key: string): Promise<void> {
    return Promise.resolve();
  }

  list(prefix: string): Promise<string[]> {
    this.lastPrefix = prefix;
    return Promise.resolve(
      this.keys.filter((key) => key.startsWith(prefix)).sort(),
    );
  }
}
