import { beforeAll, describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import { caseId, nativeSpecs, runCase, type Observation } from "../benchmarks/immutable-fill-coalescing/fixtures.js";
import { faults, faultSpec, mutate } from "../benchmarks/current-sdk-regression/cases.js";
import { assertImmutableFillContract } from "./helpers/immutable-fill-contract.js";

describe("immutable fill publication", () => {
  const observations = new Map<string, Observation>();
  beforeAll(async () => {
    for (const spec of nativeSpecs()) observations.set(caseId(spec), await runCase(api, spec));
  }, 60_000);
  it.each(nativeSpecs())("$recipe/$path/$fanout", (spec) => {
    expect(() => assertImmutableFillContract(observations.get(caseId(spec))!, spec)).not.toThrow();
  });
  it.each(faults)("rejects an invalid current observation: %s", (fault) => {
    const spec = faultSpec(fault), row = mutate(observations.get(caseId(spec))!, fault);
    expect(() => assertImmutableFillContract(row, spec)).toThrow();
  });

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
