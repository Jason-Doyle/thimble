import { expect, test } from "@playwright/test";

for (const id of [".", ".."]) {
  test(`preserves the dot-only ID ${JSON.stringify(id)} across browser HTTP operations`, async ({ page }) => {
    const records = new Map<string, { id: string; value: string }>();
    const deleted = new Map<string, { id: string; value: string }>();
    const requests: Array<{ operation: string; id: string }> = [];
    let revision = 0;
    await page.route("**/__sdk-routing", (route) => route.fulfill({
      contentType: "text/html", body: "<!doctype html><html><body></body></html>",
    }));
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const mutation = /^\/api\/collections\/notes\/documents(?:\/([^/]+)(?:\/(restore))?)?$/.exec(url.pathname);
      const read = /^\/api\/read-bundles\/user%3Aone\/notes(?:\/([^/]+))?$/.exec(url.pathname);
      const pathId = mutation?.[1] ?? read?.[1];
      const selectedId = pathId === undefined ? url.searchParams.get("id") : decodeURIComponent(pathId);
      if ((!mutation && !read) || selectedId === null) {
        await route.fulfill({ status: 404, json: { error: "not_found" } });
        return;
      }
      const operation = read ? "read" : request.method() === "DELETE" ? "delete"
        : mutation?.[2] === "restore" || url.searchParams.get("action") === "restore" ? "restore" : "write";
      requests.push({ operation, id: selectedId });
      if (operation === "write") {
        records.set(selectedId, { ...request.postDataJSON(), id: selectedId });
        revision++;
      } else if (operation === "delete") {
        const document = records.get(selectedId);
        if (document) deleted.set(selectedId, document);
        records.delete(selectedId);
        revision++;
      } else if (operation === "restore") {
        const document = deleted.get(selectedId);
        if (document) records.set(selectedId, document);
        deleted.delete(selectedId);
        revision++;
      }
      await route.fulfill({ json: {
        collection: "notes", id: selectedId, revision,
        document: records.get(selectedId) ?? null, objects: [], layout: "trie",
      } });
    });
    await page.goto("/__sdk-routing");
    const result = await page.evaluate(async (documentId) => {
      const modulePath = "/src/index.ts";
      const sdk = await import(modulePath);
      const cache = new sdk.TieredObjectCache(new sdk.MemoryObjectCache(), false);
      const client = new sdk.ThimbleClient({
        cache, reader: { async get() { throw new Error("Unexpected object read"); } },
        headTtlMs: 0, writeBaseUrl: location.origin, channelName: crypto.randomUUID(),
      });
      const bundles = new sdk.HttpPointReadBundleReader(`${location.origin}/api/read-bundles`, "user:one");
      try {
        const document = { id: documentId, value: "preserved" };
        const written = await client.write("notes", documentId, document);
        const read = await bundles.get("notes", documentId);
        const removed = await client.delete("notes", documentId);
        const restored = await client.restore("notes", documentId);
        return { written: written.document, read, removed: removed.document, restored: restored.document };
      } finally {
        client.close();
        await cache.destroy();
      }
    }, id);
    const document = { id, value: "preserved" };
    expect(result.written).toEqual(document);
    expect(result.read).toMatchObject({ status: "found", bundle: { id, document } });
    expect(result.removed).toBeNull();
    expect(result.restored).toEqual(document);
    expect(requests).toEqual(["write", "read", "delete", "restore"].map((operation) => ({ operation, id })));
  });
}
