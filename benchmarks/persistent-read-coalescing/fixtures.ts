import type * as PublicApi from "../../src/index.js";
import type { CachedJsonObject, PersistentObjectCache } from "../../src/browser/cache.js";
import type { CachePolicy, JsonValue } from "../../src/core.js";

type Api = typeof PublicApi;
type Phase = "setup" | "exercise" | "ownership" | "cleanup";
export const recipes = ["overlapping-hit", "overlapping-miss", "sequential-cold", "warm-hit", "different-keys", "different-instances", "invalidated-set", "replacement-generation"] as const;
export const safetyRecipes = ["invalidated-delete", "invalidated-clear", "invalidated-destroy", "invalidated-policy"] as const;
export const controlRecipes = ["sequential-cold", "warm-hit", "different-keys", "different-instances"] as const;
export type Spec = {
  recipe: typeof recipes[number] | typeof safetyRecipes[number];
  policy: Exclude<CachePolicy, "none">; shape: "head" | "branch";
  payload: "ascii" | "multibyte"; fanout: 2 | 8; replicate: 0 | 1;
};
export const isControl = (spec: Spec) => spec.shape === "head" || (controlRecipes as readonly string[]).includes(spec.recipe);
type Event = { sequence: number; phase: Phase; op: string; [key: string]: unknown };
type Failure = { name: string; message: string };
type Outcome = { caller: number; owner: number; round: number; value: CachedJsonObject | null; error: Failure | null };
export const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const canonical = (value: unknown): string => value === null || typeof value !== "object"
  ? JSON.stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
export const caseId = (spec: Spec) => [spec.recipe, spec.policy, spec.shape, spec.payload, spec.fanout, spec.replicate].join("/");
export function allSpecs(): Spec[] {
  const result: Spec[] = [];
  for (const recipe of recipes) for (const policy of ["content", "locations"] as const) {
    for (const shape of ["head", "branch"] as const) for (const payload of ["ascii", "multibyte"] as const) {
      for (const fanout of [2, 8] as const) for (const replicate of [0, 1] as const) result.push({ recipe, policy, shape, payload, fanout, replicate });
    }
  }
  for (const recipe of safetyRecipes) for (const policy of ["content", "locations"] as const) {
    result.push({ recipe, policy, shape: "head", payload: "multibyte", fanout: 8, replicate: 0 });
  }
  return result;
}
export const nativeSpecs = () => allSpecs().filter((spec) => spec.payload === "multibyte" && spec.replicate === 0);
export function fixtureEntries(spec: Spec) {
  const count = ["different-keys", "different-instances"].includes(spec.recipe) ? spec.fanout : 1;
  return Array.from({ length: count }, (_, owner) => {
    const collection = spec.recipe === "different-keys" ? `notes${owner}` : "notes";
    const key = `content-trie/${collection}/${spec.shape === "head" ? "HEAD.json" : `nodes/${"b".repeat(64)}.json`}`;
    const detail = { text: spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea", nested: { count: owner + 1 } };
    const value = spec.shape === "head" ? { revision: 1, rootHash: "a".repeat(64), detail }
      : { kind: "branch", children: { a: "c".repeat(64) }, detail };
    const clock = Date.UTC(2026, 11, 4) + spec.replicate;
    return { key, etag: `p21:${owner}:1`, value: value as JsonValue, cachedAt: clock, checkedAt: clock, immutable: spec.shape !== "head" };
  });
}
export function replacement(entry: CachedJsonObject): CachedJsonObject {
  const newer = json(entry);
  newer.etag = newer.etag.replace(/:1$/, ":2");
  (newer.value as { detail: { nested: { count: number } } }).detail.nested.count += 10;
  if ("revision" in (newer.value as object)) (newer.value as { revision: number }).revision = 2;
  return newer;
}
export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((release) => { resolve = release; });
  return { promise, resolve };
}
export async function bounded<T>(promise: Promise<T>, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Driver barrier ${name} timed out`)), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}
const failure = (error: unknown): Failure => ({
  name: error instanceof Error ? error.name : typeof error,
  message: error instanceof Error ? error.message : String(error),
});

export async function runCase(api: Api, spec: Spec, backend: "recording" | "indexeddb" = "recording") {
  const id = caseId(spec), entries = fixtureEntries(spec), inputBefore = canonical(entries);
  const cacheCount = spec.recipe === "different-instances" ? spec.fanout : 1;
  const events: Event[] = [], clones: Array<{ phase: Phase; input: unknown; output?: unknown; error?: Failure; bytes: number }> = [];
  let phase: Phase = "setup", holding = false, wave = 0, fatal: Failure | null = null;
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const originalClone = globalThis.structuredClone, originalNow = Date.now;
  const originalGet = backend === "indexeddb" ? IDBObjectStore.prototype.get : undefined;
  const originalEncrypt = backend === "indexeddb" ? crypto.subtle.encrypt : undefined;
  const originalDecrypt = backend === "indexeddb" ? crypto.subtle.decrypt : undefined;
  const describe = (value: unknown) => value === undefined ? { type: "undefined" } : { type: "json", value: json(value) };
  globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
    const input = describe(value), entry: typeof clones[number] = { phase, input, bytes: new TextEncoder().encode(JSON.stringify(value) ?? "undefined").byteLength };
    clones.push(entry);
    try {
      const output = options === undefined ? originalClone(value) : originalClone(value, options);
      entry.output = describe(output); return output;
    } catch (error) { entry.error = failure(error); throw error; }
  }) as typeof structuredClone;
  Date.now = () => Date.UTC(2026, 11, 4) + spec.replicate;
  if (backend === "indexeddb") {
    IDBObjectStore.prototype.get = function (query) {
      const store = this.name, key = typeof query === "string" ? query : String(query);
      const owner = databases.indexOf(this.transaction.db.name);
      record("idb-get", { owner, store, key });
      const request = originalGet!.call(this, query);
      request.addEventListener("success", () => {
        const value = request.result as Record<string, unknown> | undefined;
        const observed = !value ? null : store === "objects" ? {
          key: value.key, etag: value.etag, cachedAt: value.cachedAt, checkedAt: value.checkedAt,
          immutable: value.immutable, cacheKey: value.cacheKey, namespace: value.namespace,
          ivBytes: (value.iv as ArrayBuffer).byteLength, ciphertextBytes: (value.ciphertext as ArrayBuffer).byteLength,
        } : { present: true };
        record("idb-result", { owner, store, key, value: observed });
      });
      request.addEventListener("error", () => record("idb-error", { owner, store, key, error: failure(request.error) }));
      return request;
    };
    crypto.subtle.encrypt = async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      const plaintext = JSON.parse(new TextDecoder().decode(args[2])) as JsonValue;
      record("crypto-encrypt", { algorithm: typeof args[0] === "string" ? args[0] : args[0].name, value: plaintext });
      const result = await originalEncrypt!.apply(crypto.subtle, args);
      record("crypto-encrypted", { bytes: result.byteLength }); return result;
    };
    crypto.subtle.decrypt = async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
      record("crypto-decrypt", { algorithm: typeof args[0] === "string" ? args[0] : args[0].name, bytes: args[2].byteLength });
      try {
        const result = await originalDecrypt!.apply(crypto.subtle, args);
        record("crypto-decrypted", { value: JSON.parse(new TextDecoder().decode(result)), bytes: result.byteLength });
        return result;
      } catch (error) { record("crypto-error", { error: failure(error) }); throw error; }
    };
  }
  const stores: Map<string, CachedJsonObject>[] = [], natives: InstanceType<Api["IndexedDbObjectCache"]>[] = [], databases: string[] = [];
  const persistent: PersistentObjectCache[] = [], memories: InstanceType<Api["MemoryObjectCache"]>[] = [], caches: InstanceType<Api["TieredObjectCache"]>[] = [];
  const requests: Array<{ wave: number; ready: ReturnType<typeof deferred<void>>; release: ReturnType<typeof deferred<void>> }> = [];
  const outcomes: Outcome[] = [], live: Array<{ caller: number; owner: number; round: number; value: CachedJsonObject }> = [];
  const jobs: Array<{ round: number; promise: Promise<void> }> = [];
  const tracking: Array<{ label: string; caches: Array<{ keys: number; readers: number }> }> = [];
  const ownership: Array<{ caller: number; owner: number; round: number; before: CachedJsonObject; mutated: CachedJsonObject; others: Array<{ caller: number; round: number; value: CachedJsonObject }>; requery: CachedJsonObject | null }> = [];
  const states: Array<{ owner: number; memory: Array<CachedJsonObject | null>; persistent: Array<CachedJsonObject | null> }> = [];
  let detached = true, replacementSurvived: boolean | null = null, cleanupEmpty = false;
  let metrics: ReturnType<InstanceType<Api["TieredObjectCache"]>["metrics"]>[] = [];
  const ownerFor = (caller: number) => ["different-keys", "different-instances"].includes(spec.recipe) ? caller : 0;
  const cacheFor = (owner: number) => spec.recipe === "different-instances" ? owner : 0;
  const keysFor = (owner: number) => spec.recipe === "different-instances" ? [entries[owner]!] : entries;
  const readState = (cache: InstanceType<Api["TieredObjectCache"]>) =>
    (cache as unknown as { pendingReads: Map<string, { readers: number }> }).pendingReads;
  const observe = (label: string) => {
    const sample = { label, caches: caches.map((cache) => ({ keys: readState(cache).size, readers: [...readState(cache).values()].reduce((sum, token) => sum + token.readers, 0) })) };
    tracking.push(sample); record("tracking", sample);
  };
  const cacheGet = async (owner: number, key: string) => {
    record("cache-get", { owner, key });
    const value = await caches[cacheFor(owner)]!.get(key);
    record("cache-result", { owner, key, value }); return value;
  };
  const order = Array.from({ length: spec.fanout }, (_, index) => index);
  if (spec.replicate) order.reverse();
  const invoke = (caller: number, round = 0) => {
    const owner = ownerFor(caller);
    record("caller-start", { caller, owner, round });
    const promise = (async () => {
      try {
        const value = await cacheGet(owner, entries[owner]!.key);
        outcomes.push({ caller, owner, round, value: json(value), error: null });
        if (value) live.push({ caller, owner, round, value });
        record("caller-result", { caller, owner, round, value });
      } catch (error) {
        outcomes.push({ caller, owner, round, value: null, error: failure(error) });
        record("caller-error", { caller, owner, round, error: failure(error) });
      }
    })();
    jobs.push({ round, promise }); return promise;
  };
  const launch = (round = 0) => { for (const caller of order) invoke(caller, round); observe(`launched-${round}`); };
  const captured = async (currentWave: number) => {
    const active = requests.filter((request) => request.wave === currentWave);
    if (!active.length) throw new Error("No persistent reads entered the held generation");
    await bounded(Promise.all(active.map((request) => request.ready.promise)), "Persistent snapshots");
  };
  const release = (currentWave: number) => { for (const request of requests) if (request.wave === currentWave) request.release.resolve(); };
  const finish = (round = 0) => bounded(Promise.all(jobs.filter((job) => job.round === round).map((job) => job.promise)), "Caller completion");
  try {
    for (let owner = 0; owner < cacheCount; owner++) {
      const store = new Map<string, CachedJsonObject>(); stores.push(store);
      let base: PersistentObjectCache;
      if (backend === "indexeddb") {
        const database = `p21-${crypto.randomUUID()}`; databases.push(database);
        const native = new api.IndexedDbObjectCache("p21", database); natives.push(native); base = native;
      } else base = {
        async get(key) { return structuredClone(store.get(key) ?? null); },
        async set(entry) { store.set(entry.key, structuredClone(entry)); },
        async delete(key) { store.delete(key); }, async clear() { store.clear(); }, async destroy() { store.clear(); },
      };
      const delegate: PersistentObjectCache = {
        async get(key) {
          record("persistent-get", { owner, key });
          const held = holding && phase === "exercise";
          const request = { wave, ready: deferred(), release: deferred() };
          if (held) requests.push(request);
          const value = await base.get(key);
          record("persistent-captured", { owner, key, value });
          request.ready.resolve();
          if (held) await request.release.promise;
          record("persistent-result", { owner, key, value }); return value;
        },
        async set(entry) { record("persistent-set", { owner, entry }); await base.set(entry); record("persistent-set-done", { owner, key: entry.key }); },
        async delete(key) { record("persistent-delete", { owner, key }); await base.delete(key); record("persistent-delete-done", { owner, key }); },
        async clear() { record("persistent-clear", { owner }); await base.clear(); record("persistent-clear-done", { owner }); },
        async destroy() { record("persistent-destroy", { owner }); await base.destroy(); record("persistent-destroy-done", { owner }); },
      };
      persistent.push(delegate);
      class RecordingMemory extends api.MemoryObjectCache {
        override get(key: string) { const value = super.get(key); record("memory-get", { owner, key, value }); return value; }
        override set(entry: CachedJsonObject) { record("memory-set", { owner, entry }); super.set(entry); record("memory-set-done", { owner, key: entry.key }); }
        override delete(key: string) { record("memory-delete", { owner, key }); super.delete(key); }
        override clear() { record("memory-clear", { owner }); super.clear(); }
      }
      const memory = new RecordingMemory(); memories.push(memory);
      caches.push(new api.TieredObjectCache(memory, delegate, spec.policy));
      for (const entry of keysFor(owner)) {
        if (spec.recipe !== "overlapping-miss") await delegate.set(entry);
        if (spec.recipe === "warm-hit") memory.set(entry);
      }
    }
    phase = "exercise";
    if (spec.recipe === "sequential-cold") {
      for (const caller of order) { caches[0]!.clearMemory(); await invoke(caller); }
    } else if (spec.recipe === "warm-hit") { launch(); await finish(); }
    else {
      holding = true; launch(); await captured(0);
      if (spec.recipe === "invalidated-set") await caches[0]!.set(replacement(entries[0]!));
      if (spec.recipe === "invalidated-delete") await caches[0]!.delete(entries[0]!.key);
      if (spec.recipe === "invalidated-clear") await caches[0]!.clearAll();
      if (spec.recipe === "invalidated-destroy") await caches[0]!.destroy();
      if (spec.recipe === "invalidated-policy") { caches[0]!.setPolicy("none"); caches[0]!.setPolicy(spec.policy); }
      if (spec.recipe === "replacement-generation") {
        caches[0]!.clearMemory();
        await persistent[0]!.set(replacement(entries[0]!));
        wave = 1; launch(1); await captured(1);
        const token = readState(caches[0]!).get(entries[0]!.key);
        release(0); await finish(0);
        replacementSurvived = token !== undefined && readState(caches[0]!).get(entries[0]!.key) === token;
        observe("old-finished-new-pending");
        release(1); await finish(1);
      } else { release(0); await finish(); }
      holding = false;
      if (spec.recipe === "overlapping-miss") await invoke(order[0]!, 1);
    }
    observe("exercise-settled");
    metrics = caches.map((cache) => cache.metrics());
    phase = "ownership";
    const snapshots = new Map(live.map((result) => [`${result.round}:${result.caller}`, json(result.value)]));
    for (const result of live.sort((a, b) => a.round - b.round || a.caller - b.caller)) {
      const before = json(result.value), detail = (result.value.value as { detail: { nested: { count: number } } }).detail;
      detail.nested.count += 100 + result.caller;
      const mutated = json(result.value);
      snapshots.set(`${result.round}:${result.caller}`, mutated);
      const others = live.filter((other) => other !== result).map((other) => ({ caller: other.caller, round: other.round, value: json(other.value) }));
      detached &&= others.every((other) => canonical(other.value) === canonical(snapshots.get(`${other.round}:${other.caller}`)));
      const requery = await cacheGet(result.owner, result.value.key);
      ownership.push({ caller: result.caller, owner: result.owner, round: result.round, before, mutated, others, requery });
    }
    for (let owner = 0; owner < cacheCount; owner++) {
      const memory = keysFor(owner).map((entry) => memories[owner]!.get(entry.key));
      const persisted = [];
      for (const entry of keysFor(owner)) persisted.push(await persistent[owner]!.get(entry.key));
      states.push({ owner, memory: json(memory), persistent: json(persisted) });
    }
    observe("ownership-settled");
  } catch (error) { fatal = failure(error); }
  finally {
    holding = false;
    for (const request of requests) request.release.resolve();
    await Promise.allSettled(jobs.map((job) => job.promise));
    phase = "cleanup";
    try {
      for (const cache of caches) await cache.destroy();
      cleanupEmpty = true;
      for (let owner = 0; owner < caches.length; owner++) {
        for (const entry of keysFor(owner)) {
          cleanupEmpty &&= memories[owner]!.get(entry.key) === null;
          cleanupEmpty &&= await persistent[owner]!.get(entry.key) === null;
        }
        cleanupEmpty &&= readState(caches[owner]!).size === 0;
      }
      for (const native of natives) native.close();
      for (let owner = 0; owner < databases.length; owner++) {
        await bounded(new Promise<void>((resolve, reject) => {
          const request = indexedDB.deleteDatabase(databases[owner]!);
          request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
        }), "Owned native database cleanup");
        record("database-deleted", { owner });
      }
      observe("cleanup-settled");
    } catch (error) { fatal ??= failure(error); }
    globalThis.structuredClone = originalClone; Date.now = originalNow;
    if (originalGet) IDBObjectStore.prototype.get = originalGet;
    if (originalEncrypt) crypto.subtle.encrypt = originalEncrypt;
    if (originalDecrypt) crypto.subtle.decrypt = originalDecrypt;
  }
  const workFor = (phase?: Phase) => {
    const selected = events.filter((event) => !phase || event.phase === phase), copied = clones.filter((clone) => !phase || clone.phase === phase);
    return {
      persistentGets: selected.filter((event) => event.op === "persistent-get").length,
      persistentCalls: selected.filter((event) => ["persistent-get", "persistent-set", "persistent-delete", "persistent-clear", "persistent-destroy"].includes(event.op)).length,
      cacheGets: selected.filter((event) => event.op === "cache-get").length,
      memoryOperations: selected.filter((event) => event.op.startsWith("memory-")).length,
      objectStoreGets: selected.filter((event) => event.op === "idb-get" && event.store === "objects").length,
      decryptions: selected.filter((event) => event.op === "crypto-decrypt").length,
      encryptions: selected.filter((event) => event.op === "crypto-encrypt").length,
      clones: copied.length, cloneBytes: copied.reduce((sum, clone) => sum + clone.bytes, 0), events: selected.length,
    };
  };
  return {
    id, spec, backend, entries, fatal, inputsUnchanged: canonical(entries) === inputBefore,
    outcomes: outcomes.sort((a, b) => a.round - b.round || a.caller - b.caller),
    ownership: { detached, probes: ownership }, states, tracking, replacementSurvived, metrics, events, clones,
    work: { all: workFor(), setup: workFor("setup"), exercise: workFor("exercise"), ownership: workFor("ownership"), cleanup: workFor("cleanup") },
    cleanup: { empty: cleanupEmpty, restored: globalThis.structuredClone === originalClone && Date.now === originalNow
      && (backend !== "indexeddb" || IDBObjectStore.prototype.get === originalGet && crypto.subtle.encrypt === originalEncrypt && crypto.subtle.decrypt === originalDecrypt) },
  };
}
