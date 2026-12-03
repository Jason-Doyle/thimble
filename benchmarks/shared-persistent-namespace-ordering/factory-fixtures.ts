import { createThimbleConnection } from "../../src/browser/connect.js";
import type { CachedJsonObject, PersistentObjectCache } from "../../src/browser/cache.js";
import { entry, equal, MapBackend, type Backend, type Policy } from "./fixtures.js";

export async function runFactoryCase(policy: Policy, backend: Backend = new MapBackend()) {
  const calls: Array<{ phase: string; kind: string; key: string }> = [];
  let phase = "seed", clones = 0;
  const previousClone = globalThis.structuredClone;
  const shared: PersistentObjectCache = {
    get(key) { calls.push({ phase, kind: "get", key }); return Promise.resolve(backend.read(key)); },
    set(value) { calls.push({ phase, kind: "set", key: value.key }); return Promise.resolve(backend.write(value)); },
    delete(key) { calls.push({ phase, kind: "delete", key }); return Promise.resolve(backend.remove(key)); },
    async clear() { throw new Error("Factory must not clear the whole custom delegate"); },
    async destroy() { throw new Error("Factory must not destroy the whole custom delegate"); },
  };
  const connections: Awaited<ReturnType<typeof createThimbleConnection>>[] = [];
  const channel = `p16-factory-${crypto.randomUUID()}`;
  const open = async (scope = "p16-owner") => {
    const connection = await createThimbleConnection({
      configurationUrl: "https://p16.example.test/api/config",
      persistentCache: shared,
      channelName: channel,
      fetchImplementation: () => Promise.resolve(Response.json({
        name: "ThimbleDB", provider: "local", readBaseUrl: "/api/objects",
        headTtlMs: 10_000, cachePolicy: policy, collectionLayouts: { notes: "snapshot" },
        layoutGeneration: "generation-1", csrfToken: "fixture",
        user: { id: "fixture", provider: "dev", roles: [], tenants: [], identities: [] },
        scope: { id: scope, encrypted: false, keyId: null, keyEndpoint: null },
      })),
    });
    connections.push(connection);
    return connection;
  };
  try {
    const first = await open(), second = await open(), foreign = await open("p16-owner:other");
    const foreignEntry = entry("head", 90, "foreign/HEAD.json");
    await foreign.cache.set(foreignEntry);
    globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
      const result = previousClone(value, options);
      if (phase === "sequential") clones++;
      return result;
    }) as typeof structuredClone;
    phase = "sequential";
    const sequentialEntry = entry("head", 1, "sequential/HEAD.json");
    await first.cache.set(sequentialEntry);
    first.cache.clearMemory();
    const sequentialReturn = await first.cache.get(sequentialEntry.key);
    await first.cache.delete(sequentialEntry.key);
    const sequential = {
      counts: Object.fromEntries(["get", "set", "delete"].map(kind => [kind,
        calls.filter(call => call.phase === "sequential" && call.kind === kind).length])),
      clones, returned: sequentialReturn, expected: sequentialEntry,
      correct: equal(sequentialReturn, sequentialEntry),
    };
    phase = "reset"; await first.cache.clearAll();
    phase = "concurrent";
    const values: CachedJsonObject[] = [entry("head", 2, "first/HEAD.json"), entry("head", 3, "second/HEAD.json")];
    await Promise.all([first.cache.set(values[0]!), second.cache.set(values[1]!)]);
    const afterSets = await backend.snapshot();
    phase = "clear"; await first.cache.clearAll();
    const afterClear = await backend.snapshot();
    phase = "cold";
    const cold = await open();
    const returned = await Promise.all(values.map(value => cold.cache.get(value.key)));
    foreign.cache.clearMemory();
    const foreignReturned = await foreign.cache.get(foreignEntry.key);
    const correct = sequential.correct && afterSets.length === 5 && afterClear.length === 2 &&
      returned.every(value => value === null) && equal(foreignReturned, foreignEntry) &&
      connections.every(connection => connection.cache.metrics().persistentErrors === 0);
    return { policy, correct, sequential, calls, afterSets, afterClear, returned, foreignReturned, foreignExpected: foreignEntry };
  } finally {
    globalThis.structuredClone = previousClone;
    for (const connection of connections) connection.client.close();
  }
}
