import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import type { JsonDocument } from "../../src/core.js";
import type { IndexedDbObjectCache, TieredObjectCache } from "../../src/browser/cache.js";
import type { ThimbleClient } from "../../src/browser/client.js";
import { encodeEnvelope } from "../../src/envelope.js";
import {
  createOwnershipFixture, scanQuery, type NestedValue,
} from "../../benchmarks/caller-owned-read-results/fixtures.js";

type State = {
  client: ThimbleClient;
  cache: TieredObjectCache;
  persistent: IndexedDbObjectCache;
  ready: Promise<void>;
  pending: Promise<JsonDocument[][]>;
};
type WindowWithFixture = typeof globalThis & { p10?: State };

for (const layout of ["trie", "snapshot"] as const) {
  for (const policy of ["content", "locations"] as const) {
    for (const operation of ["get", "query"] as const) {
      test(`isolates concurrent ${layout} ${operation} results with ${policy} caching`, async ({ page }) => {
        const fixture = await createOwnershipFixture(layout);
        const frames = new Map<string, { bytes: Buffer; etag: string }>();
        for (const [key, object] of fixture.store.objects) {
          frames.set(key, {
            bytes: Buffer.from(await encodeEnvelope(object.bytes, { compression: "none" })),
            etag: `"${object.etag}"`,
          });
        }
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let targetRequests = 0;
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
          const key = decodeURIComponent(new URL(request.url!, "http://127.0.0.1").pathname.slice("/p10-objects/".length));
          if (key === fixture.targetKey) { targetRequests += 1; await gate; }
          const frame = frames.get(key);
          response.writeHead(frame ? 200 : 404, { ...headers, ...(frame ? { etag: frame.etag } : {}) });
          response.end(frame?.bytes);
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing local fixture address");
        const origin = `http://127.0.0.1:${address.port}`;
        try {
          expect((await fetch(`${origin}/health`)).status).toBe(200);
          await page.goto("/");
          const webLocks = await page.evaluate(async ({ layout, policy, operation, targetId, targetKey, queryJson, origin }) => {
            // @ts-expect-error Vite serves source modules during browser qualification.
            const { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } = await import("/src/browser/cache.ts");
            // @ts-expect-error Vite serves source modules during browser qualification.
            const { ThimbleClient } = await import("/src/browser/client.ts");
            // @ts-expect-error Vite serves source modules during browser qualification.
            const { EnvelopeJsonObjectReader, HttpByteObjectReader } = await import("/src/browser/remote-reader.ts");
            const persistent = new IndexedDbObjectCache("p10", `p10-${crypto.randomUUID()}`);
            const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, policy);
            let readyResolve!: () => void;
            const ready = new Promise<void>((resolve) => { readyResolve = resolve; });
            let arrivals = 0;
            const get = cache.get.bind(cache);
            cache.get = async (key: string) => {
              const entry = await get(key);
              if (!entry && key === targetKey) {
                if (++arrivals === 2) readyResolve();
                await ready;
              }
              return entry;
            };
            const client = new ThimbleClient({
              cache, headTtlMs: 10_000, collectionLayouts: { notes: layout },
              channelName: `p10-${crypto.randomUUID()}`,
              reader: new EnvelopeJsonObjectReader(new HttpByteObjectReader(`${origin}/p10-objects`)),
            });
            const invoke = async (): Promise<JsonDocument[]> => {
              if (operation === "get") {
                const document = await client.get("notes", targetId);
                return document ? [document] : [];
              }
              return (await client.queryDocuments("notes", JSON.parse(queryJson))).documents;
            };
            const pending = Promise.all([invoke(), invoke()]);
            void pending.catch(() => undefined);
            (globalThis as WindowWithFixture).p10 = { client, cache, persistent, ready, pending };
            return Boolean(navigator.locks);
          }, {
            layout, policy, operation, targetId: fixture.target.id,
            targetKey: fixture.targetKey, queryJson: JSON.stringify(scanQuery), origin,
          });
          await page.evaluate(async () => { await (globalThis as WindowWithFixture).p10!.ready; });
          await expect.poll(() => targetRequests).toBe(1);
          release();
          const result = JSON.parse(await page.evaluate(async (targetId) => {
            const state = (globalThis as WindowWithFixture).p10!;
            const [first, second] = await state.pending;
            const independent = first![0] !== second![0] && first![0]!.nested !== second![0]!.nested;
            first![0]!.title = "Local edit";
            const nested = first![0]!.nested as NestedValue;
            nested.preferences.theme = "Local theme";
            nested.preferences.flags.push(false);
            state.cache.clearMemory();
            const retained = await state.client.get("notes", targetId);
            return JSON.stringify({
              independent, second: second![0], retained, metrics: state.client.metrics(),
            });
          }, fixture.target.id));
          expect(webLocks).toBe(true);
          expect(result.independent).toBe(true);
          expect(result.second).toEqual(fixture.target);
          expect(result.retained).toEqual(fixture.target);
          expect(result.metrics.cache.persistentAvailable).toBe(true);
          expect(result.metrics.cache.indexedDbHits).toBeGreaterThan(0);
          expect(targetRequests).toBe(policy === "content" ? 1 : 2);
        } finally {
          release();
          try {
            if (!page.isClosed()) await page.evaluate(async () => {
              const state = (globalThis as WindowWithFixture).p10;
              if (!state) return;
              await state.pending.catch(() => undefined);
              state.client.close();
              await state.cache.destroy();
              state.persistent.close();
              delete (globalThis as WindowWithFixture).p10;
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
