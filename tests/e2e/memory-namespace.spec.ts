import { expect, test } from "@playwright/test";
import {
  connectionConfig, entry,
} from "../../benchmarks/memory-namespace-bookkeeping/fixtures.js";

for (const scenario of [
  "miss-history", "churn-history", "nested-churn", "same-namespace-peer",
  "prefix-collision", "custom-delete-failure",
] as const) {
  test(`qualifies native namespace ${scenario}`, async ({ page }) => {
    await page.goto("/");
    const observed = JSON.parse(await page.evaluate(async ({ scenario }) => {
      // @ts-expect-error Vite serves source modules during browser qualification.
      const caches = await import("/src/browser/cache.ts");
      // @ts-expect-error Vite serves source modules during browser qualification.
      const { runTrial } = await import("/benchmarks/memory-namespace-bookkeeping/fixtures.ts");
      return JSON.stringify(await runTrial(caches, scenario, 4, 128, "delimiter-unicode"));
    }, { scenario }));
    expect(observed.qualified, JSON.stringify(observed)).toBe(true);
    expect(observed.boundedClear).toBe(true);
    if (!observed.custom) expect(observed.zeroHistory).toBe(true);
  });
}

for (const policy of ["content", "locations"] as const) {
  for (const operation of ["clearMemory", "setPolicy", "clearAll", "destroy"] as const) {
    test(`preserves native namespace ${operation}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ policy, operation }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const caches = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { runLifecycle } = await import("/benchmarks/memory-namespace-bookkeeping/fixtures.ts");
        return JSON.stringify(await runLifecycle(caches, policy, operation));
      }, { policy, operation }));
      expect(observed.after).toBeNull();
      expect(observed.other).toEqual(entry("object/HEAD.json", "second"));
      expect(observed.reused).toEqual(entry("replacement/HEAD.json"));
      expect(observed.tracked).toBe(0);
      expect(observed.calls).toEqual({
        get: 0, set: 2, delete: 0,
        clear: operation === "clearAll" ? 1 : 0,
        destroy: operation === "destroy" ? 1 : 0,
      });
    });
  }
  for (const layout of ["trie", "snapshot"] as const) {
    test(`clears native shared same-scope factory memory for ${layout}/${policy}`, async ({ page }) => {
      await page.goto("/");
      const configurations = ["first", "first", "second"].map((scope) => connectionConfig(scope, policy, layout));
      const observed = JSON.parse(await page.evaluate(async ({ configurationsJson }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { MemoryObjectCache } = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { createThimbleConnection } = await import("/src/browser/connect.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { entry } = await import("/benchmarks/memory-namespace-bookkeeping/fixtures.ts");
        const memoryCache = new MemoryObjectCache(8, 4096);
        const configurations = JSON.parse(configurationsJson);
        const connections = await Promise.all(configurations.map((config: object) =>
          createThimbleConnection({
            configurationUrl: "https://app.example.test/api/config", memoryCache,
            persistentCache: false, channelName: `p13-${crypto.randomUUID()}`,
            fetchImplementation: async () => Response.json(config),
          })));
        const [writer, fresh, other] = connections;
        try {
          await writer.cache.set(entry("object/HEAD.json", "first"));
          await other.cache.set(entry("object/HEAD.json", "second"));
          fresh.cache.clearMemory();
          return JSON.stringify({
            sameScope: await writer.cache.get("object/HEAD.json"),
            otherScope: await other.cache.get("object/HEAD.json"),
          });
        } finally {
          await Promise.all(connections.map(({ client }: { client: { dispose(): Promise<void> } }) => client.dispose()));
        }
      }, { configurationsJson: JSON.stringify(configurations) }));
      expect(observed.sameScope).toBeNull();
      expect(observed.otherScope).toEqual(entry("object/HEAD.json", "second"));
    });
  }
}
