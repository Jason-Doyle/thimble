import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import {
  createThimbleConnection,
  createThimbleClient,
  IndexedDbObjectCache,
  MemoryObjectCache,
  ThimbleClient,
  type CachedJsonObject,
} from "../src/index.js";

describe("browser connection factory", () => {
  it("creates a ready client from authority configuration", async () => {
    const requests: string[] = [];
    const connection = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: false,
      fetchImplementation: async (input) => {
        requests.push(String(input));
        return Response.json(browserConfig(false));
      },
    });

    expect(connection.client).toBeInstanceOf(ThimbleClient);
    expect(connection.config.scope.id).toBe("user:user-1");
    expect(connection.cache.metrics().policy).toBe("content");
    expect(connection.cache.metrics().persistentAvailable).toBe(false);
    expect(requests).toEqual([
      "https://app.example.test/api/config",
    ]);
  });

  it("applies opt-in limits to the built-in persistent namespace", async () => {
    const connection = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      indexedDbName: `bounded-connection-${crypto.randomUUID()}`,
      persistentCacheLimits: {
        maxEntries: 1,
        maxBytes: 1024 * 1024,
      },
      fetchImplementation: () =>
        Promise.resolve(Response.json(browserConfig(false))),
    });
    const entry: CachedJsonObject = {
      key: "first",
      etag: "etag",
      value: "cached",
      cachedAt: 1,
      checkedAt: 1,
      immutable: true,
    };
    try {
      await connection.cache.set(entry);
      await connection.cache.set({
        ...entry,
        key: "second",
        checkedAt: 2,
      });
      connection.cache.clearMemory();

      await expect(connection.cache.get("first")).resolves.toBeNull();
      await expect(connection.cache.get("second")).resolves.toMatchObject({
        key: "second",
      });
      expect(connection.cache.metrics()).toMatchObject({
        persistentAvailable: true,
        persistentEvictions: 1,
      });
    } finally {
      await connection.cache.destroy();
      connection.client.close();
    }
  });

  it.each(["disabled", "custom"])(
    "rejects limits with %s persistence rather than silently ignoring them",
    async (kind) => {
      await expect(createThimbleConnection({
        persistentCache:
          kind === "disabled" ? false : new TestPersistentCache(),
        persistentCacheLimits: {
          maxEntries: 1,
          maxBytes: 1024,
        },
        fetchImplementation: () => {
          throw new Error("Configuration must not be fetched");
        },
      })).rejects.toThrow("requires the built-in IndexedDB cache");
    },
  );

  it("rejects a bounded custom delegate whose eviction could remove the cleanup registry", async () => {
    const persistent = new IndexedDbObjectCache(
      "custom",
      `bounded-custom-${crypto.randomUUID()}`,
      { maxEntries: 1, maxBytes: 1024 },
    );

    await expect(createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: persistent,
      fetchImplementation: () =>
        Promise.resolve(Response.json(browserConfig(false))),
    })).rejects.toThrow("Use persistentCacheLimits");
  });

  it("retains support for an unbounded custom IndexedDB delegate", async () => {
    const persistent = new IndexedDbObjectCache(
      "custom",
      `unbounded-custom-${crypto.randomUUID()}`,
    );
    const connection = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: persistent,
      fetchImplementation: () =>
        Promise.resolve(Response.json(browserConfig(false))),
    });
    const entry: CachedJsonObject = {
      key: "object",
      etag: "etag",
      value: "cached",
      cachedAt: 1,
      checkedAt: 1,
      immutable: true,
    };
    try {
      await connection.cache.set(entry);
      connection.cache.clearMemory();
      await expect(connection.cache.get("object")).resolves.toEqual(entry);
      await connection.cache.destroy();
      await expect(connection.cache.get("object")).resolves.toBeNull();
    } finally {
      connection.client.close();
      await persistent.destroy();
      persistent.close();
    }
  });

  it("imports encrypted scope grants", async () => {
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const requests: string[] = [];
    const client = await createThimbleClient({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: false,
      fetchImplementation: async (input) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith("/api/config")) {
          return Response.json(browserConfig(true));
        }
        if (url.endsWith("/api/keys/user%3Auser-1")) {
          return Response.json({
            scopeId: "user:user-1",
            writeKeyId: "scope-v1",
            algorithm: "A256GCM",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            keys: [
              {
                keyId: "scope-v1",
                key: Buffer.from(rawKey).toString("base64"),
              },
            ],
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    expect(client).toBeInstanceOf(ThimbleClient);
    expect(requests).toEqual([
      "https://app.example.test/api/config",
      "https://app.example.test/api/keys/user%3Auser-1",
    ]);
  });

  it("targets mutations at the configured authority origin", async () => {
    const requests: string[] = [];
    const client = await createThimbleClient({
      configurationUrl:
        "https://authority.example.test/custom/api/config",
      persistentCache: false,
      fetchImplementation: async (input) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith("/custom/api/config")) {
          return Response.json({
            ...browserConfig(false),
            collectionLayouts: {
              notes: "trie",
            },
          });
        }
        if (url.includes("/api/collections/notes/documents/note-1")) {
          return Response.json({
            collection: "notes",
            id: "note-1",
            revision: 1,
            document: {
              id: "note-1",
              title: "Authority",
            },
            objects: [],
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    await client.write("notes", "note-1", {
      id: "note-1",
      title: "Authority",
    });

    expect(requests.at(-1)).toBe(
      "https://authority.example.test/api/collections/notes/documents/note-1",
    );
    client.close();
  });

  it("uses an advertised mutation batch endpoint", async () => {
    const requests: Array<{
      url: string;
      body: unknown;
    }> = [];
    const client = await createThimbleClient({
      configurationUrl:
        "https://authority.example.test/custom/api/config",
      persistentCache: false,
      fetchImplementation: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/custom/api/config")) {
          return Response.json({
            ...browserConfig(false),
            mutationBatchBaseUrl:
              "/api/mutation-batches",
          });
        }
        requests.push({
          url,
          body:
            typeof init?.body === "string"
              ? JSON.parse(init.body)
              : null,
        });
        return Response.json({
          version: 1,
          collection: "notes",
          revision: 1,
          documents: [
            {
              id: "note-1",
              title: "First",
            },
            {
              id: "note-2",
              title: "Second",
            },
          ],
          objects: [
            {
              key:
                "content-snapshot/notes/HEAD.json",
              etag: "head",
              value: {
                revision: 1,
                snapshotHash: null,
              },
            },
          ],
          layout: "snapshot",
          cacheComplete: false,
        });
      },
    });

    await client.writeBatch("notes", [
      {
        id: "note-1",
        title: "First",
      },
      {
        id: "note-2",
        title: "Second",
      },
    ]);

    expect(requests).toEqual([
      {
        url:
          "https://authority.example.test/" +
          "api/mutation-batches/notes",
        body: {
          version: 1,
          documents: [
            {
              id: "note-1",
              title: "First",
            },
            {
              id: "note-2",
              title: "Second",
            },
          ],
        },
      },
    ]);
    client.close();
  });

  it("does not silently split a batch when the capability is absent", async () => {
    const requests: string[] = [];
    const client = await createThimbleClient({
      configurationUrl:
        "https://authority.example.test/api/config",
      persistentCache: false,
      fetchImplementation: async (input) => {
        requests.push(String(input));
        return Response.json(browserConfig(false));
      },
    });

    await expect(
      client.writeBatch("notes", [
        {
          id: "note-1",
          title: "First",
        },
        {
          id: "note-2",
          title: "Second",
        },
      ]),
    ).rejects.toThrow(
      "Mutation batching is not enabled by the authority",
    );
    expect(requests).toEqual([
      "https://authority.example.test/api/config",
    ]);
    client.close();
  });

  it("uses an advertised point-read bundle endpoint", async () => {
    const requests: string[] = [];
    const client = await createThimbleClient({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: false,
      fetchImplementation: async (input) => {
        const url = String(input);
        requests.push(url);
        if (url.endsWith("/api/config")) {
          return Response.json({
            ...browserConfig(false),
            readBundleBaseUrl: "/api/read-bundles",
          });
        }
        if (
          url.endsWith(
            "/api/read-bundles/user%3Auser-1/notes/note-1",
          )
        ) {
          return Response.json({
            collection: "notes",
            id: "note-1",
            revision: 1,
            document: {
              id: "note-1",
              title: "Bundled",
            },
            objects: [
              {
                key: "content-snapshot/notes/HEAD.json",
                etag: "head",
                value: {
                  revision: 1,
                  snapshotHash: "snapshot-one",
                },
              },
              {
                key:
                  "content-snapshot/notes/snapshots/" +
                  "snapshot-one.json",
                etag: "snapshot",
                value: {
                  documents: {
                    "note-1": {
                      id: "note-1",
                      title: "Bundled",
                    },
                  },
                },
              },
            ],
            layout: "snapshot",
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    await expect(
      client.get("notes", "note-1"),
    ).resolves.toEqual({
      id: "note-1",
      title: "Bundled",
    });
    expect(requests).toEqual([
      "https://app.example.test/api/config",
      "https://app.example.test/api/read-bundles/" +
        "user%3Auser-1/notes/note-1",
    ]);
  });

  it("rejects malformed authority configuration", async () => {
    await expect(
      createThimbleClient({
        configurationUrl: "https://app.example.test/api/config",
        persistentCache: false,
        fetchImplementation: () =>
          Promise.resolve(Response.json({ name: "invalid" })),
      }),
    ).rejects.toThrow("configuration is malformed");

    await expect(
      createThimbleClient({
        configurationUrl: "https://app.example.test/api/config",
        persistentCache: false,
        fetchImplementation: () =>
          Promise.resolve(
            Response.json({
              ...browserConfig(false),
              collectionLayouts: [],
            }),
          ),
      }),
    ).rejects.toThrow("configuration is malformed");
  });

  it("rejects duplicate scope keys", async () => {
    const key = Buffer.alloc(32).toString("base64");
    await expect(
      createThimbleClient({
        configurationUrl: "https://app.example.test/api/config",
        persistentCache: false,
        fetchImplementation: async (input) => {
          if (String(input).endsWith("/api/config")) {
            return Response.json(browserConfig(true));
          }
          return Response.json({
            scopeId: "user:user-1",
            writeKeyId: "scope-v1",
            algorithm: "A256GCM",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            keys: [
              {
                keyId: "scope-v1",
                key,
              },
              {
                keyId: "scope-v1",
                key,
              },
            ],
          });
        },
      }),
    ).rejects.toThrow("duplicate keys");
  });

  it("isolates reused custom memory caches by scope", async () => {
    const memoryCache = new MemoryObjectCache();
    const first = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: false,
      memoryCache,
      fetchImplementation: () =>
        Promise.resolve(
          Response.json(browserConfig(false, "user:first")),
        ),
    });
    const second = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache: false,
      memoryCache,
      fetchImplementation: () =>
        Promise.resolve(
          Response.json(browserConfig(false, "user:second")),
        ),
    });
    const entry = {
      key: "content-snapshot/notes/HEAD.json",
      etag: "etag",
      value: {
        revision: 1,
        snapshotHash: null,
      },
      cachedAt: Date.now(),
      checkedAt: Date.now(),
      immutable: false,
    };

    await first.cache.set(entry);

    await expect(
      second.cache.get(entry.key),
    ).resolves.toBeNull();
  });

  it("isolates reused custom persistent caches by scope", async () => {
    const persistentCache = new TestPersistentCache();
    const first = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache,
      fetchImplementation: () =>
        Promise.resolve(
          Response.json(browserConfig(false, "user:first")),
        ),
    });
    const second = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      persistentCache,
      fetchImplementation: () =>
        Promise.resolve(
          Response.json(browserConfig(false, "user:second")),
        ),
    });
    const entry = {
      key: "content-snapshot/notes/HEAD.json",
      etag: "etag",
      value: {
        revision: 1,
        snapshotHash: null,
      },
      cachedAt: Date.now(),
      checkedAt: Date.now(),
      immutable: false,
    };

    await first.cache.set(entry);
    first.cache.clearMemory();

    await expect(
      second.cache.get(entry.key),
    ).resolves.toBeNull();
  });

  it("purges dormant pre-registry caches on authority logout", async () => {
    const databaseName = `connection-${crypto.randomUUID()}`;
    const authority =
      "local:https://app.example.test:/api/objects";
    const legacy = new IndexedDbObjectCache(
      `${authority}:user:legacy`,
      databaseName,
    );
    await legacy.set({
      key: "content-snapshot/notes/HEAD.json",
      etag: "legacy",
      value: { revision: 1, snapshotHash: null },
      cachedAt: Date.now(),
      checkedAt: Date.now(),
      immutable: false,
    });
    const connection = await createThimbleConnection({
      configurationUrl: "https://app.example.test/api/config",
      indexedDbName: databaseName,
      fetchImplementation: () =>
        Promise.resolve(
          Response.json(browserConfig(false, "user:current")),
        ),
    });

    await connection.client.logout();

    await expect(
      new IndexedDbObjectCache(
        `${authority}:user:legacy`,
        databaseName,
      ).get("content-snapshot/notes/HEAD.json"),
    ).resolves.toBeNull();
  });
});

function browserConfig(
  encrypted: boolean,
  scopeId = "user:user-1",
) {
  return {
    name: "ThimbleDB",
    provider: "local",
    readBaseUrl: "/api/objects",
    headTtlMs: 10_000,
    cachePolicy: "content",
    collectionLayouts: {
      notes: "snapshot",
    },
    layoutGeneration: "generation-1",
    csrfToken: "csrf-token",
    user: {
      id: "user-1",
      provider: "dev",
      roles: [],
      tenants: [],
      identities: [],
    },
    scope: {
      id: scopeId,
      encrypted,
      keyId: encrypted ? "scope-v1" : null,
      keyEndpoint: encrypted
        ? "/api/keys/user%3Auser-1"
        : null,
    },
  };
}

class TestPersistentCache {
  private readonly entries = new Map<string, CachedJsonObject>();

  get(key: string) {
    return Promise.resolve(
      structuredClone(this.entries.get(key) ?? null),
    );
  }

  set(entry: CachedJsonObject) {
    this.entries.set(entry.key, structuredClone(entry));
    return Promise.resolve();
  }

  delete(key: string) {
    this.entries.delete(key);
    return Promise.resolve();
  }

  clear() {
    this.entries.clear();
    return Promise.resolve();
  }

  destroy() {
    this.entries.clear();
    return Promise.resolve();
  }
}
