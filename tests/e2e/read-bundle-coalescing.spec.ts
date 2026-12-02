import { expect, test } from "@playwright/test";
import { createFixtures } from "../../benchmarks/read-bundle-coalescing/fixtures.js";
import { readPointBundle } from "../../src/read-bundle.js";

for (const layout of ["trie", "snapshot"] as const) {
  for (const policy of ["content", "locations"] as const) {
    test(`coalesces cold ${layout} bundles with ${policy} caching`, async ({ page }) => {
      const fixture = await createFixtures(layout);
      let requests = 0;
      await page.route("**/p8-bundle/**", async (route) => {
        requests += 1;
        const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!);
        const bundle = await readPointBundle(fixture.engine, "notes", id);
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(bundle) });
      });
      await page.goto("/");
      const objects = [...fixture.store.objects].map(([key, object]) => ({
        key, etag: object.etag, value: JSON.parse(new TextDecoder().decode(object.bytes)),
      }));
      const result = await page.evaluate(async ({ layout, policy, objects }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { ThimbleClient } = await import("/src/browser/client.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { HttpPointReadBundleReader } = await import("/src/browser/remote-reader.ts");
        const results = [];
        for (const workload of ["same", "distinct"]) {
          const persistent = new IndexedDbObjectCache("p8", `p8-${crypto.randomUUID()}`);
          const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, policy);
          const client = new ThimbleClient({
            cache, headTtlMs: 60_000, collectionLayouts: { notes: layout },
            channelName: `p8-${crypto.randomUUID()}`,
            bundleReader: new HttpPointReadBundleReader("/p8-bundle", "scope-p8"),
            reader: { async get(key: string) {
              const object = objects.find((object) => object.key === key);
              return object ? { status: "found", key, etag: object.etag,
                value: structuredClone(object.value), bytes: 100 } : { status: "missing", key };
            } },
          });
          try {
            const count = workload === "same" ? 32 : 8;
            const documents = await Promise.all(Array.from({ length: count }, (_, index) =>
              client.get("notes", `document-${workload === "same" ? 0 : index}`)));
            const correct = documents.every((document, index) =>
              document?.id === `document-${workload === "same" ? 0 : index}`);
            documents[0]!.title = "Caller-owned mutation";
            results.push({ workload, correct, independent: documents[1]!.title ===
              `Document ${workload === "same" ? 0 : 1}`, metrics: client.metrics(),
              persistentAvailable: cache.metrics().persistentAvailable });
          } finally { client.close(); await cache.destroy(); persistent.close(); }
        }
        return results;
      }, { layout, policy, objects });
      expect(result[0]).toMatchObject({ workload: "same", correct: true, independent: true, persistentAvailable: true,
        metrics: { bundleReads: 1, bundleFallbacks: 0 } });
      expect(result[1]).toMatchObject({ workload: "distinct", correct: true, independent: true, persistentAvailable: true,
        metrics: { bundleFallbacks: 0 } });
      expect(result[1]!.metrics.bundleReads).toBeGreaterThan(0);
      expect(result[1]!.metrics.bundleReads).toBeLessThanOrEqual(8);
      expect(requests).toBe(result.reduce((sum, item) => sum + item.metrics.bundleReads, 0));
    });
  }
}
