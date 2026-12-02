import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import type { TieredObjectCache, IndexedDbObjectCache } from "../../src/browser/cache.js";
import type { ThimbleClient } from "../../src/browser/client.js";
import { encodeEnvelope } from "../../src/envelope.js";
import { createHeadFixture } from "../../benchmarks/monotonic-head-publication/fixtures.js";

type State = {
  client: ThimbleClient;
  cache: TieredObjectCache;
  persistent: IndexedDbObjectCache;
  pending: ReturnType<ThimbleClient["get"]>;
};
type WindowWithFixture = typeof globalThis & { p9?: State };

for (const layout of ["trie", "snapshot"] as const) {
  for (const policy of ["content", "locations"] as const) {
    for (const status of [200, 304]) {
      test(`retains a newer ${layout} write after ${status} with ${policy} caching`, async ({ page }) => {
        const fixture = await createHeadFixture(layout);
        const [old, latest] = fixture.versions;
        const frames = new Map<string, { bytes: Buffer; etag: string }>();
        for (const [key, object] of fixture.store.objects) {
          frames.set(key, {
            bytes: Buffer.from(await encodeEnvelope(object.bytes, { compression: "none" })),
            etag: `"${object.etag}"`,
          });
        }
        const oldFrame = Buffer.from(await encodeEnvelope(
          new TextEncoder().encode(JSON.stringify(old!.head.value)), { compression: "none" },
        ));
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const headRequests: Array<string | undefined> = [];
        const server = createServer(async (request, response) => {
          const headers = {
            "access-control-allow-origin": "http://127.0.0.1:5173",
            "access-control-allow-methods": "GET, OPTIONS",
            "access-control-allow-headers": "if-none-match",
            "access-control-expose-headers": "etag",
            "cache-control": "no-store",
          };
          if (request.method === "OPTIONS") {
            response.writeHead(204, headers); response.end(); return;
          }
          if (request.url === "/health") {
            response.writeHead(200, headers); response.end("ready"); return;
          }
          const key = decodeURIComponent(new URL(request.url!, "http://127.0.0.1").pathname.slice("/p9-objects/".length));
          if (key === old!.head.key) {
            headRequests.push(request.headers["if-none-match"]);
            await gate;
            response.writeHead(status, { ...headers, etag: `"${old!.head.etag}"` });
            response.end(status === 200 ? oldFrame : undefined);
          } else {
            const frame = frames.get(key);
            response.writeHead(frame ? 200 : 404, { ...headers, ...(frame ? { etag: frame.etag } : {}) });
            response.end(frame?.bytes);
          }
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing local fixture address");
        const origin = `http://127.0.0.1:${address.port}`;
        try {
          expect((await fetch(`${origin}/health`)).status).toBe(200);
          await page.goto("/");
          const webLocks = await page.evaluate(async ({ layout, policy, status, oldBundleJson, origin }) => {
            // @ts-expect-error Vite serves source modules during browser qualification.
            const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
            // @ts-expect-error Vite serves source modules during browser qualification.
            const { ThimbleClient } = await import("/src/browser/client.ts");
            // @ts-expect-error Vite serves source modules during browser qualification.
            const { EnvelopeJsonObjectReader, HttpByteObjectReader } = await import("/src/browser/remote-reader.ts");
            const persistent = new IndexedDbObjectCache("p9", `p9-${crypto.randomUUID()}`);
            const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, policy);
            const client = new ThimbleClient({
              cache, headTtlMs: 0, collectionLayouts: { notes: layout },
              channelName: `p9-${crypto.randomUUID()}`,
              reader: new EnvelopeJsonObjectReader(new HttpByteObjectReader(`${origin}/p9-objects`)),
            });
            if (status === 304) await client.applyBundle(JSON.parse(oldBundleJson));
            const pending = client.get("notes", "one");
            void pending.catch(() => undefined);
            (globalThis as WindowWithFixture).p9 = { client, cache, persistent, pending };
            return Boolean(navigator.locks);
          }, { layout, policy, status, oldBundleJson: JSON.stringify(old!.bundle), origin });
          await expect.poll(() => headRequests.length).toBe(1);
          const retained = JSON.parse(await page.evaluate(async ({ bundleJson, headKey }) => {
            const state = (globalThis as WindowWithFixture).p9!;
            await state.client.applyBundle(JSON.parse(bundleJson));
            const head = await state.cache.get(headKey);
            state.cache.clearMemory();
            return JSON.stringify(head);
          }, { bundleJson: JSON.stringify(latest!.bundle), headKey: latest!.head.key }));
          release();
          const result = JSON.parse(await page.evaluate(async (headKey) => {
            const state = (globalThis as WindowWithFixture).p9!;
            const document = await state.pending;
            return JSON.stringify({ document, head: await state.cache.get(headKey), metrics: state.client.metrics() });
          }, old!.head.key));
          expect(webLocks).toBe(true);
          expect(result.document).toEqual(latest!.document);
          expect(result.head).toEqual(retained);
          expect(result.metrics.cache.persistentAvailable).toBe(true);
          expect(result.metrics.cache.indexedDbHits).toBeGreaterThan(0);
          expect(result.metrics.notModified).toBe(status === 304 ? 1 : 0);
          expect(headRequests).toEqual([status === 304 ? `"${old!.head.etag}"` : undefined]);
        } finally {
          release();
          try {
            if (!page.isClosed()) await page.evaluate(async () => {
              const state = (globalThis as WindowWithFixture).p9;
              if (!state) return;
              await state.pending.catch(() => undefined);
              state.client.close();
              await state.cache.destroy();
              state.persistent.close();
              delete (globalThis as WindowWithFixture).p9;
            });
          } finally {
            server.closeIdleConnections();
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
          }
        }
      });
    }
  }
}
