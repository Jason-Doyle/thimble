import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.route("**/__sdk-validation", (route) => route.fulfill({
    contentType: "text/html", body: "<!doctype html><html><body></body></html>",
  }));
  await page.goto("/__sdk-validation");
});

test("rejects sparse declarations before reading projection data", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    const errors: string[] = [];
    for (const operation of [
      () => sdk.validateProjectionFields(new Array(1)),
      () => sdk.defineIndex("by-value", new Array(1)),
      () => sdk.defineIndex("by-value", ["value"], "equality", { include: new Array(1) }),
      () => sdk.validateIndexConfiguration({ notes: new Array(1) }),
    ]) {
      try { operation(); }
      catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
    let reads = 0;
    const collection = new sdk.ThimbleCollection({
      async scan() { reads++; return [{ id: "one", title: "intended", undefined: "unrequested" }]; },
    }, sdk.defineCollection("notes"));
    try {
      await collection.queryProjection({ version: 1 }, new Array(1), { parse: (value: unknown) => value });
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    const readsBeforeControl = reads;
    const control = await collection.queryProjection({ version: 1 }, ["title"], { parse: (value: unknown) => value });
    return { errors, readsBeforeControl, readsAfterControl: reads, control: control.documents };
  });
  expect(result.errors).toHaveLength(5);
  expect(result.readsBeforeControl).toBe(0);
  expect(result.readsAfterControl).toBe(1);
  expect(result.control).toEqual([{ id: "one", title: "intended" }]);
});

test("keeps Unicode ID ordering and limited results independent of the query plan", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    const documents = [{ id: "\u00e9", rank: 1 }, { id: "e\u0301", rank: 1 }];
    const definition = sdk.defineIndex("by-rank", ["rank"]);
    const index = sdk.buildSecondaryIndexPage(definition, documents);
    const rows = [];
    for (const mode of ["default", "ascending", "descending", "rank"]) {
      const orderBy = mode === "rank" ? [{ field: "rank" }]
        : mode === "default" ? undefined : [{ field: "id", direction: mode === "descending" ? "desc" : "asc" }];
      const query = {
        version: 1, where: { field: "rank", operator: "eq", value: 1 },
        ...(orderBy ? { orderBy } : {}), limit: 1,
      };
      const plan = sdk.planSecondaryIndex([definition], query);
      const ids = sdk.idsFromSecondaryIndex(index, plan);
      const candidates = ids.map((id: string) => documents.find((document) => document.id === id));
      rows.push({
        mode,
        scan: sdk.evaluateThimbleQuery(documents, query).documents.map((document: { id: string }) => document.id),
        reversed: sdk.evaluateThimbleQuery([...documents].reverse(), query).documents.map((document: { id: string }) => document.id),
        indexed: sdk.evaluateThimbleQuery(candidates, query).documents.map((document: { id: string }) => document.id),
      });
    }
    return rows;
  });
  for (const row of results) {
    const expected = [row.mode === "descending" ? "\u00e9" : "e\u0301"];
    expect(row.scan).toEqual(expected);
    expect(row.reversed).toEqual(expected);
    expect(row.indexed).toEqual(expected);
  }
});

test("preserves tenant scope values through native request headers for every mutation", async ({ page }) => {
  const rows = await page.evaluate(async () => {
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    const rows = [];
    for (const scopeId of ["tenant:\u65e5\u672c", "tenant:trailing ", "tenant:\u00e9", "tenant:literal%20"]) {
      const cache = new sdk.TieredObjectCache(new sdk.MemoryObjectCache(), false);
      const selected: string[] = [];
      const client = new sdk.ThimbleClient({
        cache, reader: { async get() { throw new Error("Unexpected read"); } },
        headTtlMs: 0, scopeId, writeBaseUrl: location.origin,
        mutationBatchBaseUrl: `${location.origin}/api/mutation-batches`,
        channelName: crypto.randomUUID(),
        async fetchImplementation(input: RequestInfo | URL, init?: RequestInit) {
          const request = new Request(input, init);
          const header = request.headers.get("x-thimble-scope")!;
          selected.push(header.startsWith("utf8:") ? decodeURIComponent(header.slice(5)) : header);
          const body = JSON.parse(String(init?.body));
          const common = { collection: "notes", revision: 1, objects: [], layout: "trie" };
          return Response.json(new URL(request.url).pathname.includes("mutation-batches")
            ? {
              ...common, version: 1, documents: body.documents, cacheComplete: false,
              objects: [{ key: sdk.trieHeadKey("notes"), etag: "head", value: { revision: 1, rootHash: "a".repeat(64) } }],
            }
            : { ...common, id: "one", document: request.method === "DELETE" ? null : { id: "one" } });
        },
      });
      try {
        await client.write("notes", "one", { id: "one" });
        await client.writeBatch("notes", [{ id: "one" }]);
        await client.delete("notes", "one");
        await client.restore("notes", "one");
        rows.push({ scopeId, selected });
      } finally { client.close(); await cache.destroy(); }
    }
    return rows;
  });
  for (const row of rows) expect(row.selected).toEqual(Array(4).fill(row.scopeId));
});
