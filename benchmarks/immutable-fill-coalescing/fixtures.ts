import type * as PublicApi from "../../src/index.js";
import type { CachedJsonObject, PersistentObjectCache } from "../../src/browser/cache.js";
import type { JsonValue } from "../../src/core.js";

type Api = typeof PublicApi;
type Phase = "setup" | "exercise" | "ownership" | "cleanup";
export type Arm = "baseline" | "candidate";
export const recipes = ["publication-gap", "remote-overlap", "sequential-cold", "warm-hit", "different-keys", "different-clients", "remote-failure-retry", "logout-during-fill"] as const;
export const paths = ["snapshot-point", "trie-point", "index-covered"] as const;
export const controlRecipes = ["sequential-cold", "warm-hit", "different-keys", "different-clients", "remote-failure-retry"] as const;
export type Spec = {
  recipe: typeof recipes[number]; path: typeof paths[number];
  payload: "ascii" | "multibyte"; fanout: 2 | 8; replicate: 0 | 1;
};
type Event = { sequence: number; phase: Phase; op: string; [key: string]: unknown };
type Failure = { name: string; message: string; status: number | null };
type Outcome = { caller: number; owner: number; round: number; status: "fulfilled"; value: JsonValue }
  | { caller: number; owner: number; round: number; status: "rejected"; error: Failure };
type FixtureDocument = { id: string; kind: string; label: { text: string; detail: { count: number } } };
type Fixture = {
  owner: number; collection: string; document: FixtureDocument; headKey: string; targetKey: string;
  targetEncoded: string; objects: Array<{ key: string; etag: string; value: JsonValue }>;
};
type Locks = { request<T>(name: string, operation: () => Promise<T>): Promise<T> };

export const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const canonical = (value: unknown): string => value === null || typeof value !== "object"
  ? JSON.stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
export const caseId = (spec: Spec) => [spec.recipe, spec.path, spec.payload, spec.fanout, spec.replicate].join("/");
export function allSpecs(): Spec[] {
  const result: Spec[] = [];
  for (const recipe of recipes) for (const path of paths) for (const payload of ["ascii", "multibyte"] as const) {
    for (const fanout of [2, 8] as const) for (const replicate of [0, 1] as const) result.push({ recipe, path, payload, fanout, replicate });
  }
  return result;
}
export const nativeSpecs = () => allSpecs().filter((spec) => spec.payload === "multibyte" && spec.replicate === 0);
const failure = (error: unknown): Failure => ({
  name: error instanceof Error ? error.name : typeof error,
  message: error instanceof Error ? error.message : String(error),
  status: typeof (error as { status?: unknown } | null)?.status === "number" ? (error as { status: number }).status : null,
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Driver barrier ${name} timed out`)), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}
const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function modelLocks(): Locks {
  const pending = new Map<string, Promise<void>>();
  return { request<T>(name: string, operation: () => Promise<T>) {
    const result = (pending.get(name) ?? Promise.resolve()).then(operation);
    const done = result.then(() => undefined, () => undefined);
    pending.set(name, done);
    void done.then(() => { if (pending.get(name) === done) pending.delete(name); });
    return result;
  } };
}
async function fixtureFor(api: Api, spec: Spec, owner: number): Promise<Fixture> {
  const collection = spec.recipe === "different-keys" ? `notes${owner}` : "notes";
  const document = { id: "record", kind: "kept", label: { text: spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea", detail: { count: owner + 1 } } };
  const object = (key: string, value: unknown) => ({ key, etag: `p20:${key}`, value: value as JsonValue });
  if (spec.path === "trie-point") {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(document.id)));
    const hash = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const [first, second] = api.triePathFromHash(hash);
    const headKey = api.trieHeadKey(collection), targetKey = api.trieNodeKey(collection, "c".repeat(64));
    const leaf = { kind: "leaf", documents: { record: document } };
    return {
      owner, collection, document, headKey, targetKey, targetEncoded: JSON.stringify(leaf),
      objects: [
        object(headKey, { revision: 1, rootHash: "a".repeat(64) }),
        object(api.trieNodeKey(collection, "a".repeat(64)), { kind: "root", children: { [first!]: "b".repeat(64) } }),
        object(api.trieNodeKey(collection, "b".repeat(64)), { kind: "branch", children: { [second!]: "c".repeat(64) } }),
        object(targetKey, leaf),
      ],
    };
  }
  const headKey = api.snapshotHeadKey(collection);
  if (spec.path === "index-covered") {
    const definition = { name: "by-kind", fields: ["kind"], mode: "equality" as const, include: ["label"] };
    const page = api.buildSecondaryIndexPage(definition, [document]);
    const encoded = api.encodeSecondaryIndexPage(page);
    const targetKey = api.snapshotIndexKey(collection, definition.name, "e".repeat(64));
    return {
      owner, collection, document, headKey, targetKey, targetEncoded: new TextDecoder().decode(encoded),
      objects: [
        object(headKey, { revision: 1, snapshotHash: "d".repeat(64), indexes: { "by-kind": { hash: "e".repeat(64), entries: 1, decodedBytes: encoded.byteLength } } }),
        object(targetKey, page),
      ],
    };
  }
  const targetKey = api.snapshotPageKey(collection, "d".repeat(64)), page = { documents: { record: document } };
  return {
    owner, collection, document, headKey, targetKey, targetEncoded: JSON.stringify(page),
    objects: [object(headKey, { revision: 1, snapshotHash: "d".repeat(64) }), object(targetKey, page)],
  };
}

export async function runCase(api: Api, spec: Spec) {
  const id = caseId(spec), clock = Date.UTC(2026, 11, 4) + spec.replicate;
  let phase: Phase = "setup", misses = 0, fatal: Failure | null = null;
  const events: Event[] = [], clones: Array<{ phase: Phase; input: unknown; output?: unknown; error?: Failure }> = [];
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const originalClone = globalThis.structuredClone, originalNow = Date.now;
  const describe = (value: unknown) => value === undefined ? { type: "undefined" } : { type: "json", value: json(value) };
  globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
    const entry: typeof clones[number] = { phase, input: describe(value) };
    clones.push(entry);
    try {
      const result = options === undefined ? originalClone(value) : originalClone(value, options);
      entry.output = describe(result); return result;
    } catch (error) { entry.error = failure(error); throw error; }
  }) as typeof structuredClone;
  Date.now = () => clock;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  if (typeof navigator === "undefined") Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  const locksDescriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
  const native = navigator.locks;
  const provider: Locks = native ? {
    async request<T>(name: string, operation: () => Promise<T>): Promise<T> {
      return await native.request(name, operation);
    },
  } : modelLocks();
  const firstPublication = deferred(), allMisses = deferred(), releaseRemote = deferred(), releasePublication = deferred(), acquiredPublication = deferred();
  const scope = (owner: number) => `p20:${id}:${owner}`;
  const lifecycleKey = `thimbledb:lifecycle:${scope(0)}`;
  const observedLocks: Locks = { request(name, operation) {
    record("lock-request", { key: name });
    if (phase === "exercise" && name === lifecycleKey) firstPublication.resolve();
    return provider.request(name, async () => {
      record("lock-enter", { key: name });
      try { return await operation(); } finally { record("lock-exit", { key: name }); }
    });
  } };
  Object.defineProperty(navigator, "locks", { configurable: true, value: observedLocks });
  const fixtures: Fixture[] = [], clients: InstanceType<Api["ThimbleClient"]>[] = [];
  const caches: InstanceType<Api["TieredObjectCache"]>[] = [];
  const stores: Map<string, CachedJsonObject>[] = [];
  const outcomes: Outcome[] = [], live: Array<{ caller: number; owner: number; value: unknown }> = [];
  const jobs: Promise<void>[] = [];
  let heldPublication: Promise<unknown> | undefined, logout: Promise<void> | undefined;
  let inputBefore = "", inputsUnchanged = false, detached = true, cleanupEmpty = false;
  let metrics: ReturnType<InstanceType<Api["ThimbleClient"]>["metrics"]>[] = [];
  const ownership: Array<{ caller: number; owner: number; before: unknown; mutated: unknown; requery: unknown }> = [];
  const ownerFor = (caller: number) => ["different-keys", "different-clients"].includes(spec.recipe) ? caller : 0;
  const clientFor = (owner: number) => spec.recipe === "different-clients" ? owner : 0;
  const order = Array.from({ length: spec.fanout }, (_, index) => index);
  if (spec.replicate === 1) order.reverse();
  try {
    const fixtureCount = ["different-keys", "different-clients"].includes(spec.recipe) ? spec.fanout : 1;
    for (let owner = 0; owner < fixtureCount; owner++) fixtures.push(await fixtureFor(api, spec, owner));
    inputBefore = canonical(fixtures);
    const clientCount = spec.recipe === "different-clients" ? spec.fanout : 1;
    for (let owner = 0; owner < clientCount; owner++) {
      const store = new Map<string, CachedJsonObject>(); stores.push(store);
      const persistent: PersistentObjectCache = {
        async get(key) {
          const entry = store.get(key);
          record("persistent-get", { owner, key, value: entry ?? null });
          return entry ? structuredClone(entry) : null;
        },
        async set(entry) { record("persistent-set", { owner, entry }); store.set(entry.key, structuredClone(entry)); },
        async delete(key) { record("persistent-delete", { owner, key }); store.delete(key); },
        async clear() { record("persistent-clear", { owner }); store.clear(); },
        async destroy() { record("persistent-destroy", { owner }); store.clear(); },
      };
      class RecordingCache extends api.TieredObjectCache {
        override async get(key: string) {
          const value = await super.get(key);
          record("cache-get", { owner, key, value });
          if (phase === "exercise" && value === null && fixtures.some((fixture) => fixture.targetKey === key)) {
            misses++; if (misses >= spec.fanout) allMisses.resolve();
          }
          return value;
        }
        override async set(entry: CachedJsonObject) {
          record("cache-set", { owner, entry }); await super.set(entry);
          record("cache-set-done", { owner, key: entry.key });
        }
        override async delete(key: string) { record("cache-delete", { owner, key }); await super.delete(key); }
        override async destroy() { record("cache-destroy", { owner }); await super.destroy(); }
      }
      const cache = new RecordingCache(new api.MemoryObjectCache(), persistent); caches.push(cache);
      const ownedFixtures = spec.recipe === "different-clients" ? [fixtures[owner]!] : fixtures;
      const objects = new Map(ownedFixtures.flatMap((fixture) => fixture.objects.map((object) => [object.key, object] as const)));
      let failed = false;
      const reader: PublicApi.JsonObjectReader = { async get(key, ifNoneMatch) {
        record("remote-request", { owner, key, ifNoneMatch: ifNoneMatch ?? null });
        if (["remote-overlap", "different-clients", "remote-failure-retry"].includes(spec.recipe)) await releaseRemote.promise;
        if (spec.recipe === "remote-failure-retry" && !failed) {
          failed = true;
          const error = new api.HttpObjectReadError(503, key);
          record("remote-error", { owner, key, error: failure(error) }); throw error;
        }
        const object = objects.get(key);
        const response: PublicApi.RemoteJsonObject = object ? {
          status: "found", key, etag: object.etag, value: structuredClone(object.value),
          bytes: new TextEncoder().encode(JSON.stringify(object.value)).byteLength,
        } : { status: "missing", key };
        record("remote-result", { owner, key, response }); return response;
      } };
      const layouts = Object.fromEntries(ownedFixtures.map((fixture) => [fixture.collection, spec.path === "trie-point" ? "trie" as const : "snapshot" as const]));
      const indexes = spec.path === "index-covered" ? Object.fromEntries(ownedFixtures.map((fixture) => [
        fixture.collection, [{ name: "by-kind", fields: ["kind"], mode: "equality" as const, include: ["label"] }],
      ])) : {};
      clients.push(new api.ThimbleClient({ cache, reader, scopeId: scope(owner), channelName: `p20:${id}:${owner}`, headTtlMs: 60_000, collectionLayouts: layouts, collectionIndexes: indexes }));
    }
    for (const fixture of fixtures) for (const object of fixture.objects) {
      if (object.key !== fixture.targetKey || spec.recipe === "warm-hit") await caches[clientFor(fixture.owner)]!.set({
        ...object, cachedAt: clock, checkedAt: clock, immutable: object.key !== fixture.headKey,
      });
    }
    const read = async (owner: number) => {
      const fixture = fixtures[owner]!, client = clients[clientFor(owner)]!;
      return spec.path === "index-covered"
        ? client.queryDocuments<FixtureDocument>(fixture.collection, { version: 1, where: { field: "kind", operator: "eq", value: "kept" }, maxScanDocuments: 1 }, ["label"])
        : client.get(fixture.collection, fixture.document.id);
    };
    const launch = (caller: number, round = 0) => {
      const owner = ownerFor(caller);
      const job = read(owner).then((value) => {
        outcomes.push({ caller, owner, round, status: "fulfilled", value: json(value) as JsonValue });
        live.push({ caller, owner, value });
      }, (error: unknown) => { outcomes.push({ caller, owner, round, status: "rejected", error: failure(error) }); });
      jobs.push(job); return job;
    };
    phase = "exercise";
    if (["publication-gap", "logout-during-fill"].includes(spec.recipe)) {
      heldPublication = provider.request(lifecycleKey, async () => {
        record("driver-lock-held", { key: lifecycleKey }); acquiredPublication.resolve();
        await releasePublication.promise; record("driver-lock-released", { key: lifecycleKey });
      });
      await bounded(acquiredPublication.promise, "publication holder");
      launch(order[0]!);
      await bounded(firstPublication.promise, "first publication request");
      for (const caller of order.slice(1)) launch(caller);
      await bounded(allMisses.promise, "late target misses"); await task();
      if (spec.recipe === "logout-during-fill") logout = clients[0]!.logout();
      releasePublication.resolve();
    } else if (spec.recipe === "sequential-cold") {
      for (const caller of order) {
        await caches[0]!.delete(fixtures[0]!.targetKey);
        await bounded(launch(caller), "sequential cold read");
      }
    } else {
      for (const caller of order) launch(caller);
      if (["remote-overlap", "different-clients", "remote-failure-retry"].includes(spec.recipe)) {
        await bounded(allMisses.promise, "overlapping target misses"); await task(); releaseRemote.resolve();
      }
    }
    await bounded(Promise.all(jobs), "read outcomes");
    if (logout) await bounded(logout, "logout cleanup");
    if (spec.recipe === "remote-failure-retry") await bounded(launch(order[0]!, 1), "failure retry");
    phase = "ownership";
    const documentOf = (value: unknown) => spec.path === "index-covered"
      ? (value as { documents: FixtureDocument[] }).documents[0]!
      : value as FixtureDocument;
    for (const returned of [...live].sort((a, b) => a.caller - b.caller)) {
      const before = json(returned.value);
      documentOf(returned.value).label.detail.count += 100;
      const requery = await read(returned.owner);
      const fixture = fixtures[returned.owner]!;
      const expected = spec.path === "index-covered"
        ? { documents: [{ id: fixture.document.id, label: fixture.document.label }], plan: "index", indexName: "by-kind", scannedDocuments: 1 }
        : fixture.document;
      if (canonical(requery) !== canonical(expected)) detached = false;
      for (const peer of live.filter((item) => item !== returned && !ownership.some((probe) => probe.caller === item.caller))) {
        if (documentOf(peer.value).label.detail.count !== fixtures[peer.owner]!.document.label.detail.count) detached = false;
      }
      ownership.push({ caller: returned.caller, owner: returned.owner, before, mutated: json(returned.value), requery: json(requery) });
    }
    inputsUnchanged = canonical(fixtures) === inputBefore;
    metrics = clients.map((client) => client.metrics());
  } catch (error) { fatal = failure(error); }
  finally {
    releaseRemote.resolve(); releasePublication.resolve();
    await Promise.allSettled(jobs);
    if (heldPublication) await heldPublication.catch(() => undefined);
    if (logout) await logout.catch(() => undefined);
    phase = "cleanup";
    for (const client of clients) client.close();
    for (const cache of caches) {
      try { await cache.destroy(); } catch (error) { fatal ??= failure(error); }
    }
    cleanupEmpty = caches.every((cache) => cache.metrics().memoryEntries === 0) && stores.every((store) => store.size === 0);
    if (locksDescriptor) Object.defineProperty(navigator, "locks", locksDescriptor);
    else Reflect.deleteProperty(navigator, "locks");
    if (!navigatorDescriptor) Reflect.deleteProperty(globalThis, "navigator");
    globalThis.structuredClone = originalClone; Date.now = originalNow;
  }
  outcomes.sort((a, b) => a.round - b.round || a.caller - b.caller);
  const counts = (selected: Event[]) => ({
    remoteAttempts: selected.filter((event) => event.op === "remote-request").length,
    publications: selected.filter((event) => event.op === "cache-set-done").length,
    persistentSets: selected.filter((event) => event.op === "persistent-set").length,
    delegateCalls: selected.filter((event) => event.op.startsWith("persistent-")).length,
    cacheGets: selected.filter((event) => event.op === "cache-get").length,
  });
  return {
    id, spec, fixtures, fatal, lockProvider: native ? "native" : "model",
    outcomes, ownership: { detached, probes: ownership }, inputsUnchanged,
    metrics, work: { exercise: counts(events.filter((event) => event.phase === "exercise")), all: counts(events) },
    events, clones, cleanup: { empty: cleanupEmpty, restored: Date.now === originalNow && globalThis.structuredClone === originalClone },
  };
}

export type Observation = Awaited<ReturnType<typeof runCase>>;
