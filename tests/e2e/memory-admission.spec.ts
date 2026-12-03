import { expect, test } from "@playwright/test";
import {
  connectionConfig, entry, sizedEntry,
} from "../../benchmarks/oversized-memory-admission/fixtures.js";

for (const policy of ["content", "locations"] as const) {
  for (const scenario of [
    "oversized-new", "oversized-replacement", "exact-byte-fit", "shared-namespaces",
  ] as const) {
    test(`preserves native memory admission for ${scenario}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ scenario, policy }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const caches = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runTrial } = await import("/benchmarks/oversized-memory-admission/fixtures.ts");
        return JSON.stringify(await runTrial(caches, scenario, 512, "multibyte", policy));
      }, { scenario, policy }));
      expect(observed.correct, JSON.stringify(observed)).toBe(true);
      expect(observed.copies.every((copy: { oversized: boolean }) => !copy.oversized)).toBe(true);
    });
  }

  test(`returns oversized encrypted persistence without flushing ${policy} memory`, async ({ page }) => {
    await page.goto("/");
    const incoming = sizedEntry("incoming/HEAD.json", 2048, "multibyte");
    const observed = JSON.parse(await page.evaluate(async ({ policy, incomingJson }) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { MemoryObjectCache, IndexedDbObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { entry } = await import("/benchmarks/oversized-memory-admission/fixtures.ts");
      const database = `p12-${crypto.randomUUID()}`;
      const persistent = new IndexedDbObjectCache("p12", database);
      const memory = new MemoryObjectCache(8, 1024);
      const cache = new TieredObjectCache(memory, persistent, policy);
      const incoming = JSON.parse(incomingJson);
      try {
        memory.set(entry("hot-a/HEAD.json"));
        memory.set(entry("hot-b/HEAD.json"));
        await persistent.set(incoming);
        const returned = await cache.get(incoming.key);
        return JSON.stringify({
          returned, incomingResident: memory.get(incoming.key),
          first: memory.get("hot-a/HEAD.json"), second: memory.get("hot-b/HEAD.json"),
          persisted: await persistent.get(incoming.key), metrics: cache.metrics(),
        });
      } finally {
        await persistent.destroy();
        persistent.close();
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.deleteDatabase(database);
          request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
        });
      }
    }, { policy, incomingJson: JSON.stringify(incoming) }));
    expect(observed.returned).toEqual(incoming);
    expect(observed.persisted).toEqual(incoming);
    expect(observed.incomingResident).toBeNull();
    expect(observed.first).toEqual(entry("hot-a/HEAD.json"));
    expect(observed.second).toEqual(entry("hot-b/HEAD.json"));
    expect(observed.metrics).toMatchObject({
      indexedDbHits: 1, memoryEntries: 2, evictions: 0, persistentAvailable: true,
    });
  });

  for (const layout of ["trie", "snapshot"] as const) {
    test(`preserves shared connection memory for ${layout}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const configurations = ["first", "second"].map((scope) => connectionConfig(scope, policy, layout));
      const observed = JSON.parse(await page.evaluate(async ({ configurationsJson }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { MemoryObjectCache } = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { createThimbleConnection } = await import("/src/browser/connect.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { entry, sizedEntry } = await import("/benchmarks/oversized-memory-admission/fixtures.ts");
        const memoryCache = new MemoryObjectCache(8, 1024);
        const configurations = JSON.parse(configurationsJson);
        const connections = await Promise.all(configurations.map((config: object) =>
          createThimbleConnection({
            configurationUrl: "https://app.example.test/api/config",
            memoryCache, persistentCache: false, channelName: `p12-${crypto.randomUUID()}`,
            fetchImplementation: async () => Response.json(config),
          })));
        const [first, second] = connections;
        try {
          await first.cache.set(entry("hot/HEAD.json", "first"));
          await second.cache.set(entry("hot/HEAD.json", "second"));
          await first.cache.set(sizedEntry("incoming/HEAD.json", 2048));
          const firstValue = await first.cache.get("hot/HEAD.json");
          const secondValue = await second.cache.get("hot/HEAD.json");
          const skipped = await first.cache.get("incoming/HEAD.json");
          first.cache.clearMemory();
          return JSON.stringify({
            first: firstValue, second: secondValue, skipped,
            secondAfterClear: await second.cache.get("hot/HEAD.json"),
          });
        } finally {
          await Promise.all(connections.map(({ client }: { client: { dispose(): Promise<void> } }) => client.dispose()));
        }
      }, { configurationsJson: JSON.stringify(configurations) }));
      expect(observed.first).toEqual(entry("hot/HEAD.json", "first"));
      expect(observed.second).toEqual(entry("hot/HEAD.json", "second"));
      expect(observed.skipped).toBeNull();
      expect(observed.secondAfterClear).toEqual(entry("hot/HEAD.json", "second"));
    });
  }
}
