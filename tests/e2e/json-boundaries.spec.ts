import { expect, test } from "@playwright/test";

type ExpiryFixture = {
  client: {
    get(collection: string, id: string): Promise<unknown>;
    close(): void;
    dispose(): Promise<void>;
    logout(): Promise<void>;
  };
  cache: { destroy(): Promise<void> };
  state: { authority: number; expired: number };
  peer?: BroadcastChannel;
  peerReceived?: Promise<void>;
};

test.beforeEach(async ({ page }) => {
  await page.route("**/__sdk-readiness", (route) => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><html><body></body></html>",
  }));
  await page.goto("/__sdk-readiness");
});

test("keeps JSON equality and invalid representations consistent in the browser", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    const value = { "\u00e9": 1, "e\u0301": 2 };
    const reverse = Object.fromEntries(Object.entries(value).reverse());
    const comparisons = (["eq", "ne", "in", "contains"] as const).map((operator) => {
      const documents = [{ id: "one", payload: operator === "contains" ? [value] : value }];
      const run = (expected: typeof reverse) => sdk.evaluateThimbleQuery(documents, {
        version: 1,
        where: { field: "payload", operator, value: operator === "in" ? [expected] : expected },
      }).documents.map((document: { id: string }) => document.id);
      return {
        operator, matching: run(reverse), different: run({ ...reverse, "e\u0301": 99 }),
      };
    });
    const errors: Array<{ operation: string; kind: string; message: string }> = [];
    let requests = 0;
    for (const operation of ["single", "batch"]) {
      for (const [kind, nested] of [
        ["non-finite", [Infinity]], ["sparse", new Array(2)], ["undefined", [undefined]],
      ] as const) {
        const cache = new sdk.TieredObjectCache(new sdk.MemoryObjectCache(), false);
        const client = new sdk.ThimbleClient({
          reader: { async get() { throw new Error("Unexpected read"); } },
          cache, headTtlMs: 1_000, mutationBatchBaseUrl: "/api/mutation-batches",
          channelName: crypto.randomUUID(),
          async fetchImplementation() {
            requests++;
            throw new Error("Unexpected mutation request");
          },
        });
        try {
          const document = { id: "invalid", nested };
          await (operation === "single"
            ? client.write("notes", document.id, document)
            : client.writeBatch("notes", [document]));
        } catch (error) {
          errors.push({ operation, kind, message: error instanceof Error ? error.message : String(error) });
        } finally {
          client.close();
          await cache.destroy();
        }
      }
    }
    return { comparisons, errors, requests };
  });
  for (const comparison of result.comparisons) {
    expect(comparison.matching).toEqual(comparison.operator === "ne" ? [] : ["one"]);
    expect(comparison.different).toEqual(comparison.operator === "ne" ? ["one"] : []);
  }
  expect(result.requests).toBe(0);
  expect(result.errors).toHaveLength(6);
  for (const error of result.errors) {
    expect(error.message).toContain(error.kind === "non-finite" ? "non-finite number"
      : error.kind === "sparse" ? "sparse array" : "undefined array value");
  }
});

test("owns write inputs across asynchronous configuration and response handling", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    const rows = [];
    for (const operation of ["single", "batch"]) {
      let enteredConfig!: () => void;
      let releaseConfig!: () => void;
      let enteredRequest!: () => void;
      let releaseResponse!: () => void;
      const configEntered = new Promise<void>((resolve) => { enteredConfig = resolve; });
      const configGate = new Promise<void>((resolve) => { releaseConfig = resolve; });
      const requestEntered = new Promise<void>((resolve) => { enteredRequest = resolve; });
      const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
      let sentBody: unknown;
      const cache = new sdk.TieredObjectCache(new sdk.MemoryObjectCache(), false);
      const client = new sdk.ThimbleClient({
        reader: { async get() { throw new Error("Unexpected read"); } },
        cache, headTtlMs: 1_000, layoutGeneration: "same", scopeKeyId: null,
        configurationUrl: `${location.origin}/api/config`,
        writeBaseUrl: location.origin,
        mutationBatchBaseUrl: `${location.origin}/api/mutation-batches`,
        channelName: crypto.randomUUID(),
        async fetchImplementation(input: RequestInfo | URL, init?: RequestInit) {
          if (new URL(String(input)).pathname === "/api/config") {
            enteredConfig();
            await configGate;
            return Response.json({ layoutGeneration: "same", scope: { keyId: null } });
          }
          const body = JSON.parse(String(init?.body));
          sentBody = body;
          enteredRequest();
          await responseGate;
          const common = {
            collection: "notes", revision: 1, layout: "trie", objects: [{
              key: "content-trie/notes/HEAD.json", etag: "head",
              value: { revision: 1, rootHash: null },
            }],
          };
          return Response.json(operation === "single"
            ? { ...common, id: body.id, document: body }
            : { ...common, version: 1, documents: body.documents, cacheComplete: false });
        },
      });
      const document = { id: "original", nested: { value: "before" } };
      const pending = operation === "single"
        ? client.write("notes", document.id, document)
        : client.writeBatch("notes", [document]);
      const settled = Promise.allSettled([pending]);
      try {
        await configEntered;
        document.id = "changed";
        document.nested.value = "after";
        releaseConfig();
        await requestEntered;
        document.id = "changed-again";
        releaseResponse();
        await pending;
        rows.push({ operation, body: sentBody, returned: true });
      } finally {
        releaseConfig();
        releaseResponse();
        await settled;
        client.close();
        await cache.destroy();
      }
    }
    return rows;
  });
  const document = { id: "original", nested: { value: "before" } };
  expect(result).toEqual([
    { operation: "single", body: document, returned: true },
    { operation: "batch", body: { version: 1, documents: [document] }, returned: true },
  ]);
});

test("owns key deadlines and ignores retired-client cleanup side effects", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00.000Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00.000Z"));
  await page.evaluate(async () => {
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    const state = { authority: 0, expired: 0 };
    const cache = new sdk.TieredObjectCache(new sdk.MemoryObjectCache(), false);
    const client = new sdk.ThimbleClient({
      reader: { async get(key: string) { return { status: "missing", key }; } },
      cache, headTtlMs: 1_000, channelName: crypto.randomUUID(),
      sessionChannelName: crypto.randomUUID(),
      keyExpiresAt: new Date(Date.now() + 2_147_483_647 + 1_000).toISOString(),
      onAuthorityLogout() { state.authority++; },
      onLogout() { state.expired++; },
    });
    Object.assign(globalThis, { __sdkExpiryReadiness: { client, cache, state } });
  });
  await page.clock.fastForward(2_147_483_647);
  expect(await page.evaluate(async () => {
    const fixture = (globalThis as typeof globalThis & { __sdkExpiryReadiness: ExpiryFixture }).__sdkExpiryReadiness;
    return {
      active: await fixture.client.get("notes", "missing").then(() => true, () => false),
      ...fixture.state,
    };
  })).toEqual({ active: true, authority: 0, expired: 0 });
  await page.clock.fastForward(1_000);
  expect(await page.evaluate(async () => {
    const fixture = (globalThis as typeof globalThis & { __sdkExpiryReadiness: ExpiryFixture }).__sdkExpiryReadiness;
    return {
      active: await fixture.client.get("notes", "missing").then(() => true, () => false),
      ...fixture.state,
    };
  })).toEqual({ active: false, authority: 0, expired: 1 });
  expect(await page.evaluate(async () => {
    const previous = (globalThis as typeof globalThis & { __sdkExpiryReadiness: ExpiryFixture }).__sdkExpiryReadiness;
    previous.client.close();
    await previous.cache.destroy();
    const modulePath = "/src/index.ts";
    const sdk = await import(modulePath);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const state = { authority: 0, expired: 0 };
    const failure = new sdk.HttpObjectReadError(401, "notes");
    const sessionName = crypto.randomUUID();
    const peer = new BroadcastChannel(sessionName);
    const peerReceived = new Promise<void>((resolve) => {
      peer.onmessage = event => { if (event.data?.type === "logout") resolve(); };
    });
    const cache = new sdk.TieredObjectCache(new sdk.MemoryObjectCache(), false);
    const client = new sdk.ThimbleClient({
      reader: { async get() { entered(); await gate; throw failure; } },
      cache, headTtlMs: 1_000, channelName: crypto.randomUUID(),
      sessionChannelName: sessionName,
      keyExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      onAuthorityLogout() { state.authority++; },
      onLogout() { state.expired++; },
    });
    const pending = client.get("notes", "one");
    const settled = Promise.allSettled([pending]);
    try {
      await started;
      await client.dispose();
      release();
      const sameFailure = await pending.then(() => false, (error: unknown) => error === failure);
      Object.assign(globalThis, { __sdkExpiryReadiness: { client, cache, state, peer, peerReceived } });
      return { sameFailure, ...state };
    } finally {
      release();
      await settled;
    }
  })).toEqual({ sameFailure: true, authority: 0, expired: 0 });
  await page.clock.fastForward(60_001);
  expect(await page.evaluate(() => {
    const fixture = (globalThis as typeof globalThis & { __sdkExpiryReadiness: ExpiryFixture }).__sdkExpiryReadiness;
    return fixture.state;
  })).toEqual({ authority: 0, expired: 0 });
  expect(await page.evaluate(async () => {
    const fixture = (globalThis as typeof globalThis & { __sdkExpiryReadiness: ExpiryFixture }).__sdkExpiryReadiness;
    try {
      await fixture.client.logout();
      await fixture.peerReceived;
      return fixture.state.authority;
    } finally {
      fixture.peer?.close();
      fixture.client.close();
      await fixture.cache.destroy();
      delete (globalThis as typeof globalThis & { __sdkExpiryReadiness?: ExpiryFixture }).__sdkExpiryReadiness;
    }
  })).toBe(1);
});
