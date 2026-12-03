import { describe, expect, it } from "vitest";
import * as caches from "../src/browser/cache.js";
import { createThimbleConnection } from "../src/browser/connect.js";
import {
  connectionConfig, entry, runTrial, scenarios, sizedEntry,
} from "../benchmarks/oversized-memory-admission/fixtures.js";

describe("oversized memory admission", () => {
  for (const scenario of scenarios) {
    it(`preserves the working set for ${scenario}`, async () => {
      const result = await runTrial(caches, scenario);
      expect(result.correct, JSON.stringify(result)).toBe(true);
    });
  }

  it("does not clone or count an oversized rejection as an eviction", async () => {
    const result = await runTrial(caches, "repeated-oversized", 512, "multibyte");
    expect(result.copies).toHaveLength(0);
    expect(result.admissionStats.evictions).toBe(result.beforeStats.evictions);
    expect(result.retained).toEqual(result.before);
  });

  for (const layout of ["trie", "snapshot"] as const) {
    for (const policy of ["content", "locations"] as const) {
      it(`preserves shared connection caches for ${layout}/${policy}`, async () => {
        const memoryCache = new caches.MemoryObjectCache(8, 1024);
        const connections = await Promise.all(["first", "second"].map((scope) =>
          createThimbleConnection({
            configurationUrl: "https://app.example.test/api/config",
            memoryCache, persistentCache: false, channelName: `p12-${crypto.randomUUID()}`,
            fetchImplementation: async () => Response.json(connectionConfig(scope, policy, layout)),
          })));
        const [first, second] = connections;
        if (!first || !second) throw new Error("Missing connection fixture");
        try {
          await first.cache.set(entry("hot/HEAD.json", "first"));
          await second.cache.set(entry("hot/HEAD.json", "second"));
          await first.cache.set(sizedEntry("incoming/HEAD.json", 2048));
          expect((await first.cache.get("hot/HEAD.json"))?.value).toEqual(entry("", "first").value);
          expect((await second.cache.get("hot/HEAD.json"))?.value).toEqual(entry("", "second").value);
          expect(await first.cache.get("incoming/HEAD.json")).toBeNull();
          first.cache.clearMemory();
          expect((await second.cache.get("hot/HEAD.json"))?.value).toEqual(entry("", "second").value);
        } finally {
          await Promise.all(connections.map(({ client }) => client.dispose()));
        }
      });
    }
  }
});
