import { MemoryObjectCache } from "../../src/browser/cache.js";
import { createThimbleConnection } from "../../src/browser/connect.js";
import { equal, LruReference, prefix, sizedEntry, snapshot } from "./fixtures.js";

export async function runFactoryCase(policy: "content" | "locations", rawEmptySeed: boolean) {
  const root = new MemoryObjectCache(2, 8192), model = new LruReference({ maxEntries: 2, maxBytes: 8192 });
  const connections: Awaited<ReturnType<typeof createThimbleConnection>>[] = [];
  const configurationRequests: string[] = [], channel = `p17-factory-${crypto.randomUUID()}`;
  const namespace = (scope: string) => `local:https://p17.example.test:/api/objects:${scope}`;
  const scopes = ["p17-one", "p17-two"];
  try {
    for (const scope of scopes) {
      connections.push(await createThimbleConnection({
        configurationUrl: "https://p17.example.test/api/config",
        memoryCache: root, persistentCache: false, channelName: channel,
        fetchImplementation: async input => {
          const url = String(input); configurationRequests.push(url);
          if (url !== "https://p17.example.test/api/config") throw new Error("Unexpected factory fetch");
          return Response.json({
            name: "ThimbleDB", provider: "local", readBaseUrl: "/api/objects",
            headTtlMs: 10_000, cachePolicy: policy, collectionLayouts: { notes: "snapshot" },
            layoutGeneration: "generation-1", csrfToken: "fixture",
            user: { id: "fixture", provider: "dev", roles: [], tenants: [], identities: [] },
            scope: { id: scope, encrypted: false, keyId: null, keyEndpoint: null },
          });
        },
      }));
    }
    const seed = rawEmptySeed ? sizedEntry("", 256, "multibyte") : null;
    if (seed) { root.set(seed); model.apply({ kind: "set", target: "root", entry: seed }); }
    const initial = { actual: snapshot(root), expected: model.snapshot() };
    const values = Array.from({ length: 6 }, (_, index) => ({
      connection: index % 2, entry: sizedEntry(`item-${index}/HEAD.json`, 256, "multibyte", index + 1),
    }));
    const steps = [];
    for (const value of values) {
      await connections[value.connection]!.cache.set(value.entry);
      const key = `${prefix(namespace(scopes[value.connection]!))}${value.entry.key}`;
      const expected = model.apply({ kind: "set", target: "root", entry: { ...value.entry, key } }).snapshot;
      const actual = snapshot(root);
      steps.push({ ...value, actual, expected, correct: equal(actual, expected) });
    }
    const verification = [];
    for (const value of values) {
      const key = `${prefix(namespace(scopes[value.connection]!))}${value.entry.key}`;
      const expectedResult = model.apply({ kind: "get", target: "root", key });
      const expectedReturned = expectedResult.returned ? { ...expectedResult.returned, key: value.entry.key } : null;
      const returned = await connections[value.connection]!.cache.get(value.entry.key), actual = snapshot(root);
      verification.push({ ...value, returned, expectedReturned, actual, expected: expectedResult.snapshot,
        correct: equal(returned, expectedReturned) && equal(actual, expectedResult.snapshot) });
    }
    const metrics = connections.map(connection => connection.cache.metrics());
    const correct = equal(initial.actual, initial.expected) && steps.every(step => step.correct) &&
      verification.every(step => step.correct) && configurationRequests.length === 2 &&
      metrics.every(value => !value.persistentAvailable && value.persistentErrors === 0 && value.writes === 3);
    return { policy, rawEmptySeed, seed, initial, configurationRequests, steps, verification, metrics, correct };
  } finally { for (const connection of connections) connection.client.close(); }
}
