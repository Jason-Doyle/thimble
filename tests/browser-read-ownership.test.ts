import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CachePolicy, JsonDocument } from "../src/core.js";
import { MemoryObjectCache, TieredObjectCache } from "../src/browser/cache.js";
import { ThimbleClient } from "../src/browser/client.js";
import { HttpObjectReadError } from "../src/browser/remote-reader.js";
import type { ThimbleQuery } from "../src/query.js";
import {
  collectionIndexes, createOwnershipFixture, indexQuery, scanQuery,
  type NestedValue,
} from "../benchmarks/caller-owned-read-results/fixtures.js";

type Fixture = Awaited<ReturnType<typeof createOwnershipFixture>>;
type Operation = "get" | "scan" | "query" | "point-query" | "index-query" |
  "projected-query" | "covering-query" | "projected-point-query";
const pairs: Array<[Operation, Operation]> = [
  ["get", "get"], ["get", "scan"], ["scan", "scan"],
  ["query", "query"], ["get", "point-query"], ["index-query", "index-query"],
];
beforeEach(() => { vi.stubGlobal("navigator", {}); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe.each(["trie", "snapshot"] as const)("%s public read ownership", (layout) => {
  let fixture: Fixture;
  beforeAll(async () => { fixture = await createOwnershipFixture(layout); });

  it.each(["query", "index-query", "projected-query", "covering-query", "projected-point-query"] as const)(
    "captures %s inputs before an asynchronous read",
    async (operation) => {
      const point = operation === "projected-point-query";
      const indexed = operation === "index-query" || operation === "covering-query";
      const projected = operation.startsWith("projected-") || operation === "covering-query";
      const state = setup(fixture, "content", 1, operation === "covering-query" ? fixture.indexKey : fixture.targetKey);
      const query: ThimbleQuery<JsonDocument> = structuredClone(point
        ? { version: 1, where: { field: "id", operator: "eq", value: fixture.target.id } }
        : indexed ? indexQuery : scanQuery);
      const fields = projected ? ["nested"] : undefined;
      const pending = state.client.queryDocuments("notes", query, fields);
      const settled = Promise.allSettled([pending]);
      try {
        await state.entered.promise;
        query.where = { field: "id", operator: "eq", value: fixture.missingId };
        if (fields) fields[0] = "title";
        state.release.resolve();
        const result = await pending;
        expect(result.documents).toEqual([projected
          ? { id: fixture.target.id, nested: fixture.target.nested }
          : fixture.target]);
      } finally { state.release.resolve(); await settled; await state.close(); }
    },
  );

  describe.each(["content", "locations", "none"] as const)("%s policy", (policy) => {
    it.each(pairs)("isolates concurrent %s and %s results", async (left, right) => {
      const state = setup(fixture, policy, left === "index-query" ? 4 : 2);
      const pending = [invoke(state.client, left, fixture), invoke(state.client, right, fixture)];
      const settled = Promise.allSettled(pending);
      try {
        await state.entered.promise;
        state.release.resolve();
        const results = await Promise.all(pending);
        const first = results[0]!.find((document) => document.id === fixture.target.id)!;
        const second = results[1]!.find((document) => document.id === fixture.target.id)!;
        expect(first).toEqual(fixture.target);
        expect(second).toEqual(fixture.target);
        mutate(first);
        expect(second).toEqual(fixture.target);
        expect(first).not.toBe(second);
        expect(first.nested).not.toBe(second.nested);
        expect(await state.client.get("notes", fixture.target.id)).toEqual(fixture.target);
        expect(state.requests.filter((key) => key === fixture.targetKey)).toHaveLength(policy === "content" ? 1 : 2);
      } finally { state.release.resolve(); await settled; await state.close(); }
    });

    it("waits for one delayed immutable fill before returning isolated results", async () => {
      const state = setup(fixture, policy, 2);
      const writeEntered = deferred();
      const writeRelease = deferred();
      const set = state.cache.set.bind(state.cache);
      let writes = 0;
      state.cache.set = async (entry) => {
        if (entry.key === fixture.targetKey && ++writes === 1) {
          writeEntered.resolve();
          await writeRelease.promise;
        }
        return set(entry);
      };
      let returned = 0;
      const pending = [state.client.get("notes", fixture.target.id), state.client.get("notes", fixture.target.id)]
        .map(async (read) => { const document = await read; returned++; return document; });
      const settled = Promise.allSettled(pending);
      try {
        await state.entered.promise;
        state.release.resolve();
        await writeEntered.promise;
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writes).toBe(1);
        expect(returned).toBe(0);
        writeRelease.resolve();
        const [first, second] = await Promise.all(pending);
        expect(first).toEqual(fixture.target);
        expect(second).toEqual(fixture.target);
        mutate(first!);
        expect(second).toEqual(fixture.target);
        expect(await state.client.get("notes", fixture.target.id)).toEqual(fixture.target);
      } finally {
        state.release.resolve(); writeRelease.resolve(); await settled; await state.close();
      }
    });
  });

  it.each(["query", "index-query"] as const)(
    "copies only selected %s documents, excluding the large sibling",
    async (operation) => {
      const state = setup(fixture, "content", operation === "index-query" ? 4 : 2);
      const copy = vi.spyOn(globalThis, "structuredClone");
      const pending = [invoke(state.client, operation, fixture), invoke(state.client, operation, fixture)];
      const settled = Promise.allSettled(pending);
      try {
        await state.entered.promise;
        state.release.resolve();
        expect(await Promise.all(pending)).toEqual([[fixture.target], [fixture.target]]);
        const copied = copy.mock.calls.map(([value]) => value).filter(isFullDocument);
        expect(copied.map((document) => document.id)).toEqual([fixture.target.id, fixture.target.id]);
        expect(copy.mock.calls.some(([value]) => isRecord(value) && "documents" in value)).toBe(false);
      } finally { state.release.resolve(); await settled; await state.close(); }
    },
  );

  it.each(["projected-query", "covering-query", "projected-point-query"] as const)(
    "keeps %s fields independent without copying full documents",
    async (operation) => {
      const state = setup(fixture, "content", 2, operation === "covering-query" ? fixture.indexKey : fixture.targetKey);
      const copy = vi.spyOn(globalThis, "structuredClone");
      const pending = [invoke(state.client, operation, fixture), invoke(state.client, operation, fixture)];
      const settled = Promise.allSettled(pending);
      try {
        await state.entered.promise;
        state.release.resolve();
        const [first, second] = await Promise.all(pending);
        const expected = { id: fixture.target.id, nested: fixture.target.nested };
        expect(first).toEqual([expected]);
        expect(second).toEqual([expected]);
        mutate(first![0]!);
        expect(second).toEqual([expected]);
        expect(copy.mock.calls.map(([value]) => value).filter(isFullDocument)).toHaveLength(0);
      } finally { state.release.resolve(); await settled; await state.close(); }
    },
  );

  it.each(["get", "point-query", "projected-point-query"] as const)("preserves bundle %s isolation without redundant document copies", async (operation) => {
    const state = setup(fixture, "content", 2);
    const entered = deferred();
    const release = deferred();
    const bundleReader = {
      get: vi.fn(async () => {
        entered.resolve(); await release.promise;
        return { status: "found" as const, bundle: JSON.parse(JSON.stringify(fixture.bundle)), bytes: 512 };
      }),
    };
    const client = new ThimbleClient({
      cache: state.cache, reader: state.reader, bundleReader, headTtlMs: 10_000,
      collectionLayouts: { notes: layout }, channelName: crypto.randomUUID(),
    });
    const copy = vi.spyOn(globalThis, "structuredClone");
    const pending = [invoke(client, operation, fixture), invoke(client, operation, fixture)];
    const settled = Promise.allSettled(pending);
    try {
      await entered.promise;
      release.resolve();
      const [first, second] = await Promise.all(pending);
      const expected = operation === "projected-point-query"
        ? { id: fixture.target.id, nested: fixture.target.nested } : fixture.target;
      expect(first).toEqual([expected]);
      mutate(first![0]!);
      expect(second).toEqual([expected]);
      expect(bundleReader.get).toHaveBeenCalledTimes(1);
      expect(state.requests).toHaveLength(0);
      expect(copy.mock.calls.map(([value]) => value).filter(isFullDocument))
        .toHaveLength(operation === "projected-point-query" ? 0 : 2);
    } finally { release.resolve(); await settled; client.close(); await state.close(); }
  });

  it("retains warm-cache isolation without transport", async () => {
    const state = setup(fixture, "content", 2);
    try {
      await state.client.applyBundle(fixture.bundle);
      const [first, second] = await Promise.all([
        state.client.get("notes", fixture.target.id), state.client.get("notes", fixture.target.id),
      ]);
      mutate(first!);
      expect(second).toEqual(fixture.target);
      expect(await state.client.get("notes", fixture.target.id)).toEqual(fixture.target);
      expect(state.requests).toHaveLength(0);
    } finally { await state.close(); }
  });

  it("does not copy missing documents, tombstones or filtered-out query candidates", async () => {
    const state = setup(fixture, "content", 1);
    state.release.resolve();
    const copy = vi.spyOn(globalThis, "structuredClone");
    try {
      expect(await state.client.get("notes", fixture.deletedId)).toBeNull();
      expect(await state.client.get("notes", fixture.missingId)).toBeNull();
      const result = await state.client.queryDocuments<JsonDocument>("notes", {
        version: 1, where: { field: "rank", operator: "lt", value: 0 },
      });
      expect(result.documents).toEqual([]);
      expect(copy.mock.calls.map(([value]) => value).filter(isFullDocument)).toHaveLength(0);
      expect(await state.client.scan("notes")).toEqual(
        [...fixture.documents].sort((a, b) => a.id.localeCompare(b.id)),
      );
    } finally { await state.close(); }
  });

  it.each([401, 403])("retains query authorization rejection on %s", async (status) => {
    const state = setup(fixture, "content", 1);
    state.release.resolve();
    const get = state.reader.get;
    state.reader.get = async (key) => {
      if (key === fixture.targetKey) throw new HttpObjectReadError(status, key);
      return get(key);
    };
    try {
      await expect(invoke(state.client, "point-query", fixture)).rejects.toMatchObject({ status });
      expect(state.cache.metrics().memoryEntries).toBe(0);
    } finally { await state.close(); }
  });

  it.each(["get", "scan", "query"] as const)("rejects an in-flight %s after logout", async (operation) => {
    const state = setup(fixture, "content", 1);
    const pending = invoke(state.client, operation, fixture);
    const settled = Promise.allSettled([pending]);
    try {
      await state.entered.promise;
      await state.client.logout();
      state.release.resolve();
      await expect(pending).rejects.toThrow();
      expect(state.cache.metrics().memoryEntries).toBe(0);
    } finally { state.release.resolve(); await settled; await state.close(); }
  });
});

async function invoke(client: ThimbleClient, operation: Operation, fixture: Fixture): Promise<JsonDocument[]> {
  if (operation === "get") {
    const document = await client.get("notes", fixture.target.id);
    return document ? [document] : [];
  }
  if (operation === "scan") return client.scan("notes");
  const point = operation === "point-query" || operation === "projected-point-query";
  const indexed = operation === "index-query" || operation === "covering-query";
  const projected = operation.startsWith("projected-") || operation === "covering-query";
  const result = await client.queryDocuments("notes", point
    ? { version: 1, where: { field: "id", operator: "eq", value: fixture.target.id } }
    : indexed ? indexQuery : scanQuery, projected ? ["nested"] : undefined);
  expect(result.plan).toBe(point ? "point" : indexed ? "index" : "scan");
  expect(result.scannedDocuments).toBe(point ? 1 : 2);
  return result.documents;
}

function setup(fixture: Fixture, policy: CachePolicy, arrivals: number, heldKey = fixture.targetKey) {
  const cache = new TieredObjectCache(new MemoryObjectCache(), false, policy);
  const barriers = new Map<string, { count: number; ready: ReturnType<typeof deferred> }>();
  const get = cache.get.bind(cache);
  cache.get = async (key) => {
    const entry = await get(key);
    if (entry || key === fixture.head.key) return entry;
    let barrier = barriers.get(key);
    if (!barrier) { barrier = { count: 0, ready: deferred() }; barriers.set(key, barrier); }
    const expected = key === fixture.indexKey ? Math.min(arrivals, 2) : arrivals;
    if (++barrier.count === expected) barrier.ready.resolve();
    await barrier.ready.promise;
    return entry;
  };
  const entered = deferred();
  const release = deferred();
  const requests: string[] = [];
  const reader = {
    async get(key: string) {
      requests.push(key);
      if (key === heldKey) { entered.resolve(); await release.promise; }
      const object = fixture.store.objects.get(key);
      return object
        ? { status: "found" as const, key, etag: object.etag,
          value: JSON.parse(new TextDecoder().decode(object.bytes)), bytes: object.bytes.byteLength }
        : { status: "missing" as const, key };
    },
  };
  const client = new ThimbleClient({
    cache, reader, headTtlMs: 10_000, collectionIndexes,
    collectionLayouts: { notes: fixture.layout }, channelName: crypto.randomUUID(),
  });
  return {
    client, cache, reader, requests, entered, release,
    async close() { client.close(); await cache.destroy(); },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}
function mutate(document: JsonDocument) {
  document.title = "Local edit";
  document.localOnly = true;
  const nested = document.nested as NestedValue;
  nested.preferences.theme = "Local theme";
  nested.preferences.flags.push(false);
  if (Array.isArray(document.tags)) document.tags.push("Local tag");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isFullDocument(value: unknown): value is JsonDocument {
  return isRecord(value) && typeof value.id === "string" && typeof value.body === "string";
}
