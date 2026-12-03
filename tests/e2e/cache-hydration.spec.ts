import { expect, test } from "@playwright/test";
import { entry } from "../../benchmarks/mutation-aware-cache-hydration/fixtures.js";
import { createClientFixture } from "../../benchmarks/mutation-aware-cache-hydration/client-fixtures.js";
import type { ThimbleClient } from "../../src/browser/client.js";

for (const policy of ["content", "locations"] as const) {
  for (const operation of ["set", "clearAll", "destroy", "policy-round-trip"] as const) {
    test(`fences decrypted reads across ${operation} with ${policy} caching`, async ({ page }) => {
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ policy, operation, oldJson, newJson }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { bounded, deferred } = await import("/benchmarks/mutation-aware-cache-hydration/fixtures.ts");
        const database = `p11-${crypto.randomUUID()}`;
        const persistent = new IndexedDbObjectCache("p11", database);
        const memory = new MemoryObjectCache();
        const cache = new TieredObjectCache(memory, persistent, policy);
        const old = JSON.parse(oldJson), newer = JSON.parse(newJson);
        await persistent.set(old);
        const entered = deferred(), gate = deferred();
        const originalDecrypt = crypto.subtle.decrypt;
        const decrypt = originalDecrypt.bind(crypto.subtle);
        let first = true;
        crypto.subtle.decrypt = async (...arguments_: Parameters<SubtleCrypto["decrypt"]>) => {
          const plaintext = await decrypt(...arguments_);
          if (first) { first = false; entered.resolve(); await gate.promise; }
          return plaintext;
        };
        const reading = cache.get(old.key);
        void reading.catch(() => undefined);
        try {
          await bounded(entered.promise, "Native decryption");
          if (operation === "set") await cache.set(newer);
          else if (operation === "policy-round-trip") {
            cache.setPolicy("none"); cache.setPolicy(policy);
          } else await cache[operation]();
          gate.resolve();
          const returned = await bounded(reading, "Native cache result");
          return JSON.stringify({
            returned, retained: memory.get(old.key),
            persisted: await persistent.get(old.key),
            tracked: cache.pendingReads.size, webLocks: Boolean(navigator.locks),
            available: cache.metrics().persistentAvailable,
          });
        } finally {
          gate.resolve();
          await Promise.allSettled([reading]);
          crypto.subtle.decrypt = originalDecrypt;
          await persistent.destroy();
          persistent.close();
          await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(database);
            request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
          });
        }
      }, { policy, operation, oldJson: JSON.stringify(entry("head")), newJson: JSON.stringify(entry("head", 2)) }));
      expect(observed.returned).toEqual(operation === "set" ? entry("head", 2) : null);
      expect(observed.retained).toEqual(operation === "set" ? entry("head", 2) : null);
      expect(observed.persisted).toEqual(operation === "set" ? entry("head", 2)
        : operation === "policy-round-trip" ? entry("head") : null);
      expect(observed.tracked).toBe(0);
      expect(observed.webLocks).toBe(true);
      expect(observed.available).toBe(true);
    });
  }

  for (const layout of ["trie", "snapshot"] as const) {
    test(`retains an accepted ${layout} bundle during native ${policy} hydration`, async ({ page }) => {
      const fixture = await createClientFixture(layout);
      await page.goto("/");
      const observed = JSON.parse(await page.evaluate(async ({ fixtureJson, policy }) => {
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { ThimbleClient } = await import("/src/browser/client.ts");
        // @ts-expect-error Vite serves source modules during browser qualification.
        const { bounded, deferred } = await import("/benchmarks/mutation-aware-cache-hydration/fixtures.ts");
        const fixture = JSON.parse(fixtureJson) as Awaited<ReturnType<typeof createClientFixture>>;
        const database = `p11-client-${crypto.randomUUID()}`;
        const persistent = new IndexedDbObjectCache("p11", database);
        for (const object of fixture.objects) await persistent.set(object);
        await persistent.set(fixture.oldHead);
        const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, policy);
        const objects = new Map(fixture.objects.map((object) => [object.key, object]));
        const client: ThimbleClient = new ThimbleClient({
          cache, headTtlMs: 60_000, channelName: `p11-${crypto.randomUUID()}`,
          collectionLayouts: { notes: fixture.layout },
          reader: {
            get: async (key: string) => {
              const object = objects.get(key);
              return object ? {
                status: "found" as const, key, etag: object.etag,
                value: object.value, bytes: JSON.stringify(object.value).length,
              } : { status: "missing" as const, key };
            },
          },
        });
        const entered = deferred(), gate = deferred();
        const originalDecrypt = crypto.subtle.decrypt;
        const decrypt = originalDecrypt.bind(crypto.subtle);
        let first = true;
        crypto.subtle.decrypt = async (...arguments_: Parameters<SubtleCrypto["decrypt"]>) => {
          const plaintext = await decrypt(...arguments_);
          if (first) { first = false; entered.resolve(); await gate.promise; }
          return plaintext;
        };
        const reading = client.get("notes", fixture.updated.id);
        void reading.catch(() => undefined);
        try {
          await bounded(entered.promise, "Native HEAD decryption");
          await client.applyBundle(fixture.bundle);
          gate.resolve();
          return JSON.stringify({
            document: await bounded(reading, "Native client result"),
            tracked: cache.pendingReads.size, webLocks: Boolean(navigator.locks),
            available: cache.metrics().persistentAvailable,
          });
        } finally {
          gate.resolve();
          await Promise.allSettled([reading]);
          crypto.subtle.decrypt = originalDecrypt;
          await client.dispose();
          persistent.close();
          await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(database);
            request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
          });
        }
      }, { fixtureJson: JSON.stringify(fixture), policy }));
      expect(observed.document).toEqual(fixture.updated);
      expect(observed.tracked).toBe(0);
      expect(observed.webLocks).toBe(true);
      expect(observed.available).toBe(true);
    });
  }
}
