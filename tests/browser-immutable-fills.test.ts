import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import { nativeSpecs, runCase } from "../benchmarks/immutable-fill-coalescing/fixtures.js";

describe("immutable fill publication", () => {
  it.each(nativeSpecs().filter((spec) => spec.fanout === 8))(
    "$recipe/$path",
    async (spec) => {
      const row = await runCase(api, spec);
      expect(row.fatal, JSON.stringify(row.fatal)).toBeNull();
      expect(row.cleanup).toEqual({ empty: true, restored: true });
      expect(row.inputsUnchanged).toBe(true);
      expect(row.ownership.detached).toBe(true);
      const expected = {
        "publication-gap": [1, 1], "remote-overlap": [1, 1],
        "sequential-cold": [8, 8], "warm-hit": [0, 0],
        "different-keys": [8, 8], "different-clients": [8, 8],
        "remote-failure-retry": [2, 1], "logout-during-fill": [1, 0],
      }[spec.recipe]!;
      expect([row.work.exercise.remoteAttempts, row.work.exercise.publications]).toEqual(expected);
      expect(row.work.exercise.persistentSets).toBe(expected[1]);
      const fulfilled = row.outcomes.filter((outcome) => outcome.status === "fulfilled");
      expect(fulfilled).toHaveLength(spec.recipe === "logout-during-fill" ? 0 : spec.recipe === "remote-failure-retry" ? 1 : 8);
      for (const outcome of fulfilled) {
        const document = row.fixtures[outcome.owner]!.document;
        expect(outcome.value).toEqual(spec.path === "index-covered" ? {
          documents: [{ id: document.id, label: document.label }],
          plan: "index", indexName: "by-kind", scannedDocuments: 1,
        } : document);
      }
    },
    30_000,
  );

  it.each(["none", "locations"] as const)("refetches settled snapshot fills under %s policy", async (policy) => {
    const collection = "notes", hash = "d".repeat(64), document = { id: "record", label: { count: 1 } };
    const headKey = api.snapshotHeadKey(collection), dataKey = api.snapshotPageKey(collection, hash);
    const objects = new Map<string, api.JsonValue>([[headKey, { revision: 1, snapshotHash: hash }], [dataKey, { documents: { record: document } }]]);
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), false, policy);
    let dataReads = 0;
    const reader: api.JsonObjectReader = { async get(key) {
      if (key === dataKey) dataReads++;
      const value = objects.get(key)!;
      return { status: "found", key, etag: key, value: structuredClone(value), bytes: new TextEncoder().encode(JSON.stringify(value)).byteLength };
    } };
    const client = new api.ThimbleClient({ cache, reader, headTtlMs: 60_000, collectionLayouts: { notes: "snapshot" }, channelName: `p20-policy-${policy}` });
    try {
      expect(await client.get(collection, document.id)).toEqual(document);
      expect(await client.get(collection, document.id)).toEqual(document);
      expect(dataReads).toBe(2);
      expect(await cache.get(dataKey)).toBeNull();
    } finally { client.close(); await cache.destroy(); }
  });

  it.each([401, 403])("retains %s cleanup for concurrent immutable waiters", async (status) => {
    const cache = new api.TieredObjectCache(new api.MemoryObjectCache(), false);
    const key = api.snapshotHeadKey("notes");
    await cache.set({ key, etag: "head", value: { revision: 1, snapshotHash: "d".repeat(64) }, cachedAt: Date.now(), checkedAt: Date.now(), immutable: false });
    const reader: api.JsonObjectReader = { async get(objectKey) { throw new api.HttpObjectReadError(status, objectKey); } };
    const client = new api.ThimbleClient({ cache, reader, headTtlMs: 60_000, collectionLayouts: { notes: "snapshot" }, channelName: `p20-auth-${status}` });
    try {
      const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => client.get("notes", "record")));
      expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true);
      expect(await cache.get(key)).toBeNull();
      expect(client.metrics().offlineFallbacks).toBe(0);
      await expect(client.get("notes", "record")).rejects.toThrow("logged out");
    } finally { client.close(); await cache.destroy(); }
  });
});
