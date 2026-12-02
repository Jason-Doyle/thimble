import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CachePolicy, JsonValue } from "../src/core.js";
import { MemoryObjectCache, TieredObjectCache } from "../src/browser/cache.js";
import { ThimbleClient } from "../src/browser/client.js";
import { HttpObjectReadError, type RemoteJsonObject } from "../src/browser/remote-reader.js";
import { createHeadFixture } from "../benchmarks/monotonic-head-publication/fixtures.js";

type Fixture = Awaited<ReturnType<typeof createHeadFixture>>;
type Head = Fixture["versions"][number]["head"];

beforeEach(() => { vi.stubGlobal("navigator", {}); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe.each(["trie", "snapshot"] as const)("%s HEAD publication", (layout) => {
  it.each([200, 304])("does not roll a newer cached write backwards after a delayed %s", async (status) => {
    const fixture = await createHeadFixture(layout);
    const [old, latest] = fixture.versions;
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const response = held(status === 200 ? found(old!.head) :
      { status: "not-modified", key: old!.head.key, etag: old!.head.etag });
    const { client, cache, headCalls } = setup(fixture, response.get);
    if (status === 304) await client.applyBundle(old!.bundle);
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    try {
      await response.entered.promise;
      now = 2_000;
      await client.applyBundle(latest!.bundle);
      const retained = await cache.get(latest!.head.key);
      now = 3_000;
      response.release.resolve();
      expect(await read).toEqual(latest!.document);
      expect(await cache.get(latest!.head.key)).toEqual(retained);
      expect(headCalls).toEqual([status === 304 ? old!.head.etag : undefined]);
      expect(client.metrics().remoteReads).toBe(1);
      expect(client.metrics().notModified).toBe(status === 304 ? 1 : 0);
    } finally {
      response.release.resolve();
      await settled;
      client.close();
      await cache.destroy();
    }
  });

  it("does not restore or freshen a validator replaced during a pending 304", async () => {
    const fixture = await createHeadFixture(layout);
    const old = fixture.versions[0]!;
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const response = held({ status: "not-modified", key: old.head.key, etag: old.head.etag });
    const { client, cache } = setup(fixture, response.get);
    await client.applyBundle(old.bundle);
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    try {
      await response.entered.promise;
      const entry = (await cache.get(old.head.key))!;
      const replacement = { ...entry, etag: "replacement-validator", cachedAt: 2_000, checkedAt: 2_000 };
      await cache.set(replacement);
      now = 3_000;
      response.release.resolve();
      expect(await read).toEqual(old.document);
      expect(await cache.get(old.head.key)).toEqual(replacement);
    } finally {
      response.release.resolve(); await settled; client.close(); await cache.destroy();
    }
  });

  it.each(["equal", "newer"])("accepts an authoritative %s-revision 200 after a write", async (kind) => {
    const fixture = await createHeadFixture(layout);
    const [old, latest, newer] = fixture.versions;
    const selected = kind === "newer" ? newer! : latest!;
    const head = { ...selected.head, etag: `remote-${kind}` };
    const response = held(found(head));
    const { client, cache } = setup(fixture, response.get);
    await client.applyBundle(old!.bundle);
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    try {
      await response.entered.promise;
      await client.applyBundle(latest!.bundle);
      response.release.resolve();
      expect(await read).toEqual(selected.document);
      expect((await cache.get(head.key))?.etag).toBe(head.etag);
      expect((await cache.get(head.key))?.value).toEqual(head.value);
    } finally {
      response.release.resolve(); await settled; client.close(); await cache.destroy();
    }
  });

  it("rejects malformed incoming HEADs without poisoning a valid cached entry", async () => {
    const fixture = await createHeadFixture(layout);
    const latest = fixture.versions[1]!;
    const bad = invalidHead(latest.head, layout);
    let malformed = true;
    const { client, cache } = setup(fixture, async () => found(malformed ? bad : latest.head));
    await client.applyBundle(latest.bundle);
    const retained = await cache.get(latest.head.key);
    try {
      await expect(client.get("notes", "one")).rejects.toThrow(`Invalid ${layout} HEAD`);
      expect(await cache.get(latest.head.key)).toEqual(retained);
      malformed = false;
      expect(await client.get("notes", "one")).toEqual(latest.document);
    } finally { client.close(); await cache.destroy(); }
  });

  it("recovers a malformed cached HEAD from a valid response", async () => {
    const fixture = await createHeadFixture(layout);
    const latest = fixture.versions[1]!;
    const { client, cache } = setup(fixture, async () => found(latest.head));
    await cache.set({ ...invalidHead(latest.head, layout), cachedAt: 0, checkedAt: 0, immutable: false });
    try {
      expect(await client.get("notes", "one")).toEqual(latest.document);
      expect((await cache.get(latest.head.key))?.value).toEqual(latest.head.value);
    } finally { client.close(); await cache.destroy(); }
  });

  it.each([401, 403])("does not hide %s behind a newer cached write", async (status) => {
    const fixture = await createHeadFixture(layout);
    const [old, latest] = fixture.versions;
    const response = held(new HttpObjectReadError(status, old!.head.key));
    const { client, cache } = setup(fixture, response.get);
    await client.applyBundle(old!.bundle);
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    try {
      await response.entered.promise;
      await client.applyBundle(latest!.bundle);
      response.release.resolve();
      await expect(read).rejects.toMatchObject({ status });
      expect(await cache.get(latest!.head.key)).toBeNull();
      expect(client.metrics().offlineFallbacks).toBe(0);
    } finally {
      response.release.resolve(); await settled; client.close(); await cache.destroy();
    }
  });

  it("rejects a delayed HEAD after logout without repopulating cache", async () => {
    const fixture = await createHeadFixture(layout);
    const old = fixture.versions[0]!;
    const response = held(found(old.head));
    const { client, cache } = setup(fixture, response.get);
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    try {
      await response.entered.promise;
      await client.logout();
      response.release.resolve();
      await expect(read).rejects.toThrow("logged out");
      expect(await cache.get(old.head.key)).toBeNull();
    } finally {
      response.release.resolve(); await settled; client.close(); await cache.destroy();
    }
  });

  it("drains an in-flight HEAD cache write before logout cleanup", async () => {
    const fixture = await createHeadFixture(layout);
    const old = fixture.versions[0]!;
    const { client, cache } = setup(fixture, async () => found(old.head));
    const entered = deferred();
    const resume = deferred();
    const set = cache.set.bind(cache);
    vi.spyOn(cache, "set").mockImplementation(async (entry) => {
      if (entry.key === old.head.key) {
        entered.resolve();
        await resume.promise;
      }
      await set(entry);
    });
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    let logout: Promise<void> | undefined;
    try {
      await entered.promise;
      logout = client.logout();
      await setImmediate();
      resume.resolve();
      await expect(read).rejects.toThrow("logged out");
      await logout;
      expect(await cache.get(old.head.key)).toBeNull();
    } finally {
      resume.resolve(); await settled; await logout; client.close(); await cache.destroy();
    }
  });

  it.each(["missing", "offline"])("preserves the existing %s fallback boundary", async (kind) => {
    const fixture = await createHeadFixture(layout);
    const [old, latest] = fixture.versions;
    const response = held(kind === "missing" ? { status: "missing", key: old!.head.key } : new TypeError("Offline"));
    const { client, cache } = setup(fixture, response.get);
    await client.applyBundle(old!.bundle);
    const read = client.get("notes", "one");
    const settled = Promise.allSettled([read]);
    try {
      await response.entered.promise;
      await client.applyBundle(latest!.bundle);
      const retained = await cache.get(latest!.head.key);
      response.release.resolve();
      expect(await read).toEqual(kind === "missing" ? null : old!.document);
      expect(await cache.get(latest!.head.key)).toEqual(retained);
      expect(client.metrics().offlineFallbacks).toBe(kind === "offline" ? 1 : 0);
    } finally {
      response.release.resolve(); await settled; client.close(); await cache.destroy();
    }
  });
});

it("orders an interleaved bundle and HEAD publication without Web Locks", async () => {
  const fixture = await createHeadFixture("trie");
  const [old, latest] = fixture.versions;
  const response = held({ status: "not-modified", key: old!.head.key, etag: old!.head.etag });
  const { client, cache } = setup(fixture, response.get);
  await client.applyBundle(old!.bundle);
  const entered = deferred();
  const resume = deferred();
  const get = cache.get.bind(cache);
  let pause = false;
  vi.spyOn(cache, "get").mockImplementation(async (key) => {
    const value = await get(key);
    if (pause && key === old!.head.key) {
      pause = false;
      entered.resolve();
      await resume.promise;
    }
    return value;
  });
  const read = client.get("notes", "one");
  const settled = Promise.allSettled([read]);
  let write: Promise<void> | undefined;
  try {
    await response.entered.promise;
    pause = true;
    response.release.resolve();
    await vi.waitFor(() => expect(pause).toBe(false));
    await entered.promise;
    write = client.applyBundle(latest!.bundle);
    await setImmediate();
    resume.resolve();
    await Promise.all([read, write]);
    expect((await cache.get(latest!.head.key))?.value).toEqual(latest!.head.value);
  } finally {
    resume.resolve(); response.release.resolve(); await settled;
    await write; client.close(); await cache.destroy();
  }
});

it("does not poison the publication queue after a failed cache write", async () => {
  const fixture = await createHeadFixture("trie");
  const [old, latest] = fixture.versions;
  const { client, cache } = setup(fixture, async () => found(latest!.head));
  await client.applyBundle(old!.bundle);
  vi.spyOn(cache, "set").mockRejectedValueOnce(new Error("Injected publication failure"));
  try {
    await expect(client.get("notes", "one")).rejects.toThrow("Injected publication failure");
    expect(await client.get("notes", "one")).toEqual(latest!.document);
    await client.applyBundle(fixture.versions[2]!.bundle);
    expect((await cache.get(latest!.head.key))?.value).toEqual(fixture.versions[2]!.head.value);
  } finally { client.close(); await cache.destroy(); }
});

it("drains a failed bundle before allowing a newer HEAD publication", async () => {
  const fixture = await createHeadFixture("trie");
  const [old, latest, newer] = fixture.versions;
  const { client, cache } = setup(fixture, async () => found(newer!.head));
  await client.applyBundle(old!.bundle);
  const entered = deferred();
  const resume = deferred();
  const set = cache.set.bind(cache);
  let fail = true;
  vi.spyOn(cache, "set").mockImplementation(async (entry) => {
    if (entry.key === latest!.head.key &&
        (entry.value as Record<string, JsonValue>).revision === 2) {
      entered.resolve();
      await resume.promise;
    } else if (fail && entry.immutable) {
      fail = false;
      throw new Error("Injected bundle object failure");
    }
    await set(entry);
  });
  const write = client.applyBundle(latest!.bundle);
  const settledWrite = Promise.allSettled([write]);
  let read: ReturnType<ThimbleClient["get"]> | undefined;
  let settledRead: ReturnType<typeof Promise.allSettled> | undefined;
  try {
    await entered.promise;
    read = client.get("notes", "one");
    settledRead = Promise.allSettled([read]);
    await setImmediate();
    resume.resolve();
    await expect(write).rejects.toThrow("Injected bundle object failure");
    expect(await read).toEqual(newer!.document);
    expect((await cache.get(newer!.head.key))?.value).toEqual(newer!.head.value);
  } finally {
    resume.resolve(); await settledWrite; await settledRead; client.close(); await cache.destroy();
  }
});

it("does not introduce retained-HEAD visibility when caching is disabled", async () => {
  const fixture = await createHeadFixture("snapshot");
  const [old, latest] = fixture.versions;
  const response = held(found(old!.head));
  const { client, cache } = setup(fixture, response.get, "none");
  const read = client.get("notes", "one");
  const settled = Promise.allSettled([read]);
  try {
    await response.entered.promise;
    await client.applyBundle(latest!.bundle);
    response.release.resolve();
    expect(await read).toEqual(old!.document);
    expect(await cache.get(old!.head.key)).toBeNull();
  } finally {
    response.release.resolve(); await settled; client.close(); await cache.destroy();
  }
});

function setup(fixture: Fixture, reply: () => Promise<RemoteJsonObject>, policy: CachePolicy = "content") {
  const cache = new TieredObjectCache(new MemoryObjectCache(), false, policy);
  const headCalls: Array<string | undefined> = [];
  const client = new ThimbleClient({
    cache, headTtlMs: 0, collectionLayouts: { notes: fixture.layout },
    channelName: `head-publication-${crypto.randomUUID()}`,
    reader: { async get(key, ifNoneMatch) {
      if (key === fixture.versions[0]!.head.key) {
        headCalls.push(ifNoneMatch);
        return reply();
      }
      const object = fixture.store.objects.get(key);
      return object ? { status: "found", key, etag: object.etag,
        value: JSON.parse(new TextDecoder().decode(object.bytes)) as JsonValue,
        bytes: object.bytes.byteLength } : { status: "missing", key };
    } },
  });
  return { client, cache, headCalls };
}

function found(head: Head): RemoteJsonObject {
  return { status: "found", ...structuredClone(head), bytes: Buffer.byteLength(JSON.stringify(head.value)) };
}

function invalidHead(head: Head, layout: "trie" | "snapshot"): Head {
  return { ...head, etag: "invalid", value: { ...head.value as Record<string, JsonValue>,
    revision: 999, [layout === "trie" ? "rootHash" : "snapshotHash"]: 17 } };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function held(value: RemoteJsonObject | Error) {
  const entered = deferred();
  const release = deferred();
  return { entered, release, async get(): Promise<RemoteJsonObject> {
    entered.resolve();
    await release.promise;
    if (value instanceof Error) throw value;
    return structuredClone(value);
  } };
}
