import {
  IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache,
  type CachedJsonObject, type PersistentCacheLimits,
} from "../../src/browser/cache.js";

export const scenarios = [
  "replaced-set", "same-metadata-replacement", "new-iv-same-ciphertext",
  "same-iv-new-ciphertext", "metadata-only-change", "destroy-recreate",
  "peer-replacement", "two-failed-readers", "unchanged-corrupt",
  "already-deleted", "cleared", "destroyed", "subclass-delete-control",
  "malformed-binary-control", "successful-read", "cache-miss",
] as const;
export type Scenario = typeof scenarios[number];
export type Policy = "content" | "locations";
export type Limit = "bounded" | "unbounded";
export type Shape = "head" | "branch";
export type CacheClass = typeof IndexedDbObjectCache;
type Phase = "seed" | "work" | "fixture" | "inspection" | "verification" | "cleanup";
type Raw = Omit<CachedJsonObject, "value"> & {
  cacheKey: string; namespace: string; iv: unknown; ciphertext: unknown;
};
type Options = {
  atomic?: boolean; abortCleanup?: boolean; incomparableCurrent?: boolean; closeDuringRead?: boolean;
  view?: "iv" | "ciphertext"; deleteOverride?: "instance" | "prototype"; key?: string;
};
type Event = {
  phase: string; event: string; transaction?: number; mode?: string; stores?: string[];
  store?: string; method?: string; key?: string; id?: number; error?: string; result?: number;
};
const copy = globalThis.structuredClone.bind(globalThis);
const encoder = new TextEncoder();
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]),
  );
  return value;
}
const equal = (first: unknown, second: unknown) => JSON.stringify(canonical(first)) === JSON.stringify(canonical(second));
const globalRequest = <T>(value: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  value.onsuccess = () => resolve(value.result);
  value.onerror = () => reject(value.error);
});
const transactionDone = (transaction: IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  transaction.addEventListener("complete", () => resolve(), { once: true });
  transaction.addEventListener("abort", () => reject(transaction.error ?? new Error("Transaction aborted")), { once: true });
});
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
export async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} stalled`)), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
export function entry(shape: Shape, version: number, key?: string): CachedJsonObject {
  return {
    key: key ?? (shape === "head" ? "notes/HEAD.json" : "notes/branch.json"),
    etag: shape === "head" ? `version-${version}` : "immutable-content",
    value: shape === "head" ? { revision: version, rootHash: `root-${version}` }
      : { kind: "branch", children: { a: "immutable-child" } },
    cachedAt: version * 100, checkedAt: version * 100, immutable: shape === "branch",
  };
}
function binary(value: unknown): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}
function describeBinary(value: unknown) {
  const bytes = binary(value);
  return bytes ? { kind: "binary", hex: [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("") }
    : { kind: "other", value: copy(value) };
}
function describeRaw(value: Raw) {
  return {
    cacheKey: value.cacheKey, namespace: value.namespace, key: value.key, etag: value.etag,
    cachedAt: value.cachedAt, checkedAt: value.checkedAt, immutable: value.immutable,
    iv: describeBinary(value.iv), ciphertext: describeBinary(value.ciphertext),
  };
}
type Observed = ReturnType<typeof describeRaw>;
async function digest(value: unknown) {
  const result = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return [...new Uint8Array(result)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function inspect(database: IDBDatabase) {
  const transaction = database.transaction(["objects", "keys"], "readonly"), done = transactionDone(transaction);
  const objects = globalRequest(transaction.objectStore("objects").getAll()) as Promise<Raw[]>;
  const keys = globalRequest(transaction.objectStore("keys").getAllKeys());
  const [values, keyNames] = await Promise.all([objects, keys]);
  await done;
  return {
    objects: values.sort((a, b) => a.cacheKey < b.cacheKey ? -1 : a.cacheKey > b.cacheKey ? 1 : 0).map(describeRaw),
    keys: keyNames.map(String).sort(),
  };
}
async function rawGet(database: IDBDatabase, key: string): Promise<Raw | undefined> {
  const transaction = database.transaction("objects", "readonly"), done = transactionDone(transaction);
  const result = await globalRequest(transaction.objectStore("objects").get(key)) as Raw | undefined;
  await done;
  return result;
}
async function rawPut(database: IDBDatabase, value: Raw) {
  const transaction = database.transaction("objects", "readwrite"), done = transactionDone(transaction);
  transaction.objectStore("objects").put(value);
  await done;
}

class Trace {
  phase: Phase = "seed";
  readonly events: Event[] = [];
  readonly memory: Array<{ phase: string; kind: string; key?: string }> = [];
  readonly clones: Array<{ phase: string; bytes: number }> = [];
  readonly gates: Array<{ id: number; release: ReturnType<typeof deferred> }> = [];
  readonly entered = deferred();
  readonly transactions: Promise<void>[] = [];
  readonly restorers: Array<() => void> = [];
  readonly transactionIds = new WeakMap<IDBTransaction, { id: number; phase: Phase }>();
  memoryDepth = 0;
  decryptFailed = false;
  atomicQueued = false;
  aborted = false;
  delegatedDeletes = 0;
  atomicLookupTransaction: number | undefined;
  atomicWrite: Promise<void> | undefined;
  private nextTransaction = 0;
  private nextCrypto = 0;
  constructor(
    readonly name: string, readonly readers: number, readonly options: Options,
    readonly cacheKey: string, readonly database: IDBDatabase, readonly replacement: Raw | undefined,
  ) {}
  measured() { return this.phase === "work" || this.phase === "verification"; }
  wrap(target: object, key: string, replacement: (original: (...args: never[]) => unknown) => unknown) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    const original = Reflect.get(target, key) as (...args: never[]) => unknown;
    Object.defineProperty(target, key, {
      ...(descriptor ?? { configurable: true, writable: true }), value: replacement(original),
    });
    this.restorers.push(() => {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    });
  }
  install() {
    const trace = this;
    this.wrap(IDBDatabase.prototype, "transaction", (original) => function (this: IDBDatabase, ...args: unknown[]) {
      const transaction = Reflect.apply(original, this, args) as IDBTransaction;
      if (this.name === trace.name && trace.measured()) {
        const phase = trace.phase, id = ++trace.nextTransaction;
        trace.transactionIds.set(transaction, { id, phase });
        trace.events.push({ phase, event: "transaction", transaction: id, mode: transaction.mode, stores: [...transaction.objectStoreNames] });
        const done = transactionDone(transaction);
        trace.transactions.push(done.catch(() => undefined));
        transaction.addEventListener("complete", () => trace.events.push({ phase, event: "complete", transaction: id }), { once: true });
        transaction.addEventListener("abort", () => trace.events.push({ phase, event: "abort", transaction: id, error: transaction.error?.name ?? "AbortError" }), { once: true });
      }
      return transaction;
    });
    for (const [prototype, methods] of [
      [IDBObjectStore.prototype, ["get", "put", "add", "delete"]],
      [IDBIndex.prototype, ["getAll", "openKeyCursor"]],
    ] as const) {
      for (const method of methods) this.wrap(prototype, method, (original) => function (
        this: IDBObjectStore | IDBIndex, ...args: unknown[]
      ) {
        const store = "objectStore" in this ? this.objectStore : this;
        const transaction = store.transaction, owner = trace.transactionIds.get(transaction);
        const value = args[0] as Partial<Raw> & { keyId?: string };
        const key = typeof args[0] === "string" ? args[0]
          : args[0] instanceof IDBKeyRange ? String(args[0].lower)
          : value?.cacheKey ?? value?.keyId;
        if (owner) trace.events.push({
          phase: owner.phase, event: "request", transaction: owner.id, store: store.name,
          method, ...(key === undefined ? {} : { key }),
        });
        const request = Reflect.apply(original, this, args) as IDBRequest;
        if (owner?.phase === "work" && method === "get" && store.name === "objects" &&
          key === trace.cacheKey && trace.decryptFailed && trace.options.atomic && !trace.atomicQueued) {
          request.addEventListener("success", () => {
            if (trace.atomicQueued || !trace.replacement) return;
            trace.atomicQueued = true; trace.atomicLookupTransaction = owner.id;
            trace.events.push({ phase: "work", event: "atomic-peer-queued", transaction: owner.id });
            const previous = trace.phase; trace.phase = "fixture";
            try {
              const next = trace.database.transaction("objects", "readwrite");
              trace.atomicWrite = transactionDone(next);
              next.objectStore("objects").put(trace.replacement);
            } finally { trace.phase = previous; }
          }, { once: true });
        }
        if (owner?.phase === "work" && method === "delete" && store.name === "objects" &&
          key === trace.cacheKey && trace.decryptFailed && trace.options.abortCleanup && !trace.aborted) {
          trace.aborted = true; transaction.abort();
        }
        return request;
      });
    }
    this.wrap(indexedDB, "cmp", (original) => function (this: IDBFactory, ...args: unknown[]) {
      const result = Reflect.apply(original, this, args) as number;
      if (trace.measured()) trace.events.push({ phase: trace.phase, event: "compare", result });
      return result;
    });
    this.wrap(crypto.subtle, "encrypt", (original) => async function (this: SubtleCrypto, ...args: unknown[]) {
      const phase = trace.phase, id = trace.nextCrypto++;
      if (trace.measured()) trace.events.push({ phase, event: "encrypt", id });
      return Reflect.apply(original, this, args) as Promise<ArrayBuffer>;
    });
    this.wrap(crypto.subtle, "decrypt", (original) => async function (this: SubtleCrypto, ...args: unknown[]) {
      const phase = trace.phase, id = trace.nextCrypto++;
      if (trace.measured()) trace.events.push({ phase, event: "decrypt", id });
      if (phase === "work" && trace.gates.length < trace.readers) {
        const gate = { id: trace.gates.length, release: deferred() };
        trace.gates.push(gate);
        if (trace.gates.length === trace.readers) trace.entered.resolve();
        await gate.release.promise;
      }
      try {
        const result = await Reflect.apply(original, this, args) as ArrayBuffer;
        if (phase === "work" || phase === "verification") trace.events.push({ phase, event: "decrypted", id });
        return result;
      } catch (error) {
        if (phase === "work") trace.decryptFailed = true;
        if (phase === "work" || phase === "verification") trace.events.push({
          phase, event: "decrypt-failed", id, error: (error as Error).name,
        });
        throw error;
      }
    });
    this.wrap(globalThis, "structuredClone", (original) => function (...args: unknown[]) {
      const result = Reflect.apply(original, globalThis, args);
      if (trace.memoryDepth && trace.measured()) trace.clones.push({
        phase: trace.phase, bytes: encoder.encode(JSON.stringify(args[0])).byteLength,
      });
      return result;
    });
  }
  restore() { for (const restore of this.restorers.reverse()) restore(); }
}

class RecordingMemory extends MemoryObjectCache {
  constructor(private readonly trace: Trace) { super(64, 1048576); }
  override get(key: string) {
    this.trace.memory.push({ phase: this.trace.phase, kind: "get", key }); this.trace.memoryDepth++;
    try { return super.get(key); } finally { this.trace.memoryDepth--; }
  }
  override set(value: CachedJsonObject) {
    this.trace.memory.push({ phase: this.trace.phase, kind: "set", key: value.key }); this.trace.memoryDepth++;
    try { super.set(value); } finally { this.trace.memoryDepth--; }
  }
  override delete(key: string) {
    this.trace.memory.push({ phase: this.trace.phase, kind: "delete", key }); super.delete(key);
  }
  override clear() { this.trace.memory.push({ phase: this.trace.phase, kind: "clear" }); super.clear(); }
  values() {
    return [...(this as unknown as { entries: Map<string, { entry: CachedJsonObject }> }).entries.values()]
      .map(({ entry }) => copy(entry));
  }
}

export async function runTrial(
  Cache: CacheClass, scenario: Scenario, policy: Policy = "content", limit: Limit = "unbounded",
  shape: Shape = "head", options: Options = {},
) {
  const namespace = "p15", otherNamespace = "p15:other", name = `p15-${crypto.randomUUID()}`;
  const main = entry(shape, 1, options.key), key = `${namespace}:${main.key}`;
  const kept = entry(shape, 3, shape === "head" ? "kept/HEAD.json" : "kept/branch.json");
  const foreign = entry(shape, 9, main.key);
  const limits: PersistentCacheLimits | undefined = limit === "bounded" ? { maxEntries: 64, maxBytes: 1048576 } : undefined;
  const Runtime = scenario === "subclass-delete-control" ? class extends Cache {
    override async delete(value: string) { trace.delegatedDeletes++; await super.delete(value); }
  } : Cache;
  const persistent = new Runtime(namespace, name, limits), other = new Cache(otherNamespace, name, limits);
  let peer: IndexedDbObjectCache | undefined, database: IDBDatabase | undefined, trace!: Trace;
  const pending: Array<{ settled: boolean; promise: Promise<CachedJsonObject | null> }> = [];
  try {
    await persistent.set(kept); await other.set(foreign);
    if (scenario !== "cache-miss") await persistent.set(main);
    database = await globalRequest(indexedDB.open(name, 2));
    let atomicReplacement: Raw | undefined;
    const initial = await rawGet(database, key);
    if (options.atomic) {
      await persistent.set(entry(shape, 2, main.key));
      atomicReplacement = await rawGet(database, key);
    }
    if (initial) {
      if (scenario !== "successful-read") binary(initial.ciphertext)![0]! ^= 1;
      if (scenario === "malformed-binary-control") initial.iv = { invalid: true };
      if (options.view) {
        const bytes = binary(initial[options.view])!, padded = new Uint8Array(bytes.byteLength + 7);
        padded.set(bytes, 3);
        initial[options.view] = options.view === "iv" ? new DataView(padded.buffer, 3, bytes.byteLength)
          : new Uint8Array(padded.buffer, 3, bytes.byteLength);
      }
      await rawPut(database, initial);
    }
    persistent.resetMetrics();
    trace = new Trace(name, scenario === "cache-miss" ? 0 : scenario === "two-failed-readers" ? 2 : 1,
      options, key, database, atomicReplacement);
    trace.install();
    if (options.deleteOverride) {
      const target = options.deleteOverride === "instance" ? persistent : Cache.prototype;
      trace.wrap(target, "delete", (original) => async function (this: IndexedDbObjectCache, value: string) {
        trace.delegatedDeletes++; await Reflect.apply(original, this, [value]);
      });
    }
    const memory = new RecordingMemory(trace), cache = new TieredObjectCache(memory, persistent, policy);
    trace.phase = "inspection"; const seeded = await inspect(database);
    trace.phase = "work";
    for (let index = 0; index < Math.max(1, trace.readers); index++) {
      const state = { settled: false, promise: Promise.resolve<CachedJsonObject | null>(null) };
      state.promise = cache.get(main.key).finally(() => { state.settled = true; });
      pending.push(state);
    }
    if (trace.readers) await bounded(trace.entered.promise, "Held decryption");
    else await bounded(Promise.all(pending.map((read) => read.promise)), "Initial cache miss");
    if (options.closeDuringRead) persistent.close();
    const next = scenario === "same-metadata-replacement"
      ? { ...entry(shape, 2, main.key), etag: main.etag, cachedAt: main.cachedAt, checkedAt: main.checkedAt }
      : entry(shape, 2, main.key);
    if (["replaced-set", "same-metadata-replacement", "two-failed-readers", "subclass-delete-control", "malformed-binary-control"].includes(scenario)) {
      await cache.set(next);
    } else if (scenario === "destroy-recreate") {
      await cache.destroy(); await cache.set(next);
    } else if (scenario === "peer-replacement") {
      peer = new Cache(namespace, name, limits); await peer.set(next);
    } else if (scenario === "already-deleted") await cache.delete(main.key);
    else if (scenario === "cleared") await cache.clearAll();
    else if (scenario === "destroyed") await cache.destroy();
    else if (["new-iv-same-ciphertext", "same-iv-new-ciphertext", "metadata-only-change"].includes(scenario)) {
      trace.phase = "fixture";
      const changed = (await rawGet(database, key))!;
      if (scenario === "metadata-only-change") changed.checkedAt++;
      else if (options.incomparableCurrent) changed.ciphertext = { invalid: true };
      else binary(changed[scenario === "new-iv-same-ciphertext" ? "iv" : "ciphertext"])![0]! ^= 2;
      await rawPut(database, changed); trace.phase = "work";
    }
    trace.phase = "inspection"; const beforeCleanup = await inspect(database);
    trace.phase = "work";
    for (const gate of [...trace.gates].reverse()) {
      trace.events.push({ phase: "work", event: "release", id: gate.id });
      const unfinished = pending.filter((read) => !read.settled).map((read) => read.promise);
      gate.release.resolve();
      await bounded(Promise.race(unfinished), "Released reader settlement");
    }
    const returned = await bounded(Promise.all(pending.map((read) => read.promise)), "Reader settlement");
    await trace.atomicWrite;
    await Promise.all(trace.transactions);
    const metrics = cache.metrics(), actualMemory = memory.values();
    trace.phase = "inspection"; const afterRead = await inspect(database);
    const localSet = ["replaced-set", "same-metadata-replacement", "destroy-recreate",
      "two-failed-readers", "subclass-delete-control", "malformed-binary-control"].includes(scenario);
    const expectedMemory = localSet ? [next] : scenario === "successful-read" ? [main] : [];
    const expectedReturned = Array.from({ length: Math.max(1, trace.readers) }, () =>
      localSet ? next : scenario === "successful-read" ? main : null);
    const compatible = ["subclass-delete-control", "malformed-binary-control"].includes(scenario) || Boolean(options.deleteOverride);
    const unchanged = equal(seeded.objects.find((row) => row.cacheKey === key),
      beforeCleanup.objects.find((row) => row.cacheKey === key));
    const remove = scenario !== "successful-read" && (compatible || unchanged) && !options.abortCleanup;
    let expectedObjects = beforeCleanup.objects.filter((row) => !remove || row.cacheKey !== key);
    if (options.atomic && atomicReplacement) expectedObjects = [
      ...expectedObjects.filter((row) => row.cacheKey !== key), describeRaw(atomicReplacement),
    ].sort((a, b) => a.cacheKey < b.cacheKey ? -1 : a.cacheKey > b.cacheKey ? 1 : 0);
    const expectedAfterRead = { objects: expectedObjects, keys: beforeCleanup.keys };
    const expectedCurrent = expectedObjects.find((row) => row.cacheKey === key);
    const coldHasValue = !["new-iv-same-ciphertext", "same-iv-new-ciphertext", "metadata-only-change",
      "unchanged-corrupt", "already-deleted", "cleared", "destroyed", "cache-miss"].includes(scenario) &&
      !compatible && !options.abortCleanup;
    const expectedCold = coldHasValue || options.atomic ? scenario === "successful-read" ? main : next : null;
    const expectedWrites = localSet ? 1 : 0;
    const hits = localSet ? Math.max(1, trace.readers) : 0;
    const indexedHits = scenario === "successful-read" ? 1 : 0;
    const expectedMetrics = {
      policy, memoryHits: hits, indexedDbHits: indexedHits, misses: Math.max(1, trace.readers) - hits - indexedHits,
      writes: expectedWrites, memoryEntries: expectedMemory.length,
      memoryBytes: expectedMemory.reduce((total, value) => total + encoder.encode(JSON.stringify(value.value)).byteLength + value.key.length + value.etag.length + 48, 0),
      evictions: 0, persistentErrors: options.abortCleanup ? 1 : 0, persistentAvailable: !options.abortCleanup,
      persistentEvictions: 0, persistentQuotaRetries: 0, persistentQuotaRecoveries: 0, persistentSkippedWrites: 0,
    };
    const action = {
      memory: trace.memory.filter((event) => event.phase === "work").map(({ phase: _phase, ...event }) => event),
      cloneCalls: trace.clones.filter((sample) => sample.phase === "work").length,
      cloneInputBytes: trace.clones.filter((sample) => sample.phase === "work").reduce((total, sample) => total + sample.bytes, 0),
      metrics,
    };
    trace.phase = "verification";
    cache.clearMemory();
    const cold = await cache.get(main.key);
    await Promise.all(trace.transactions);
    trace.phase = "inspection"; const afterVerification = await inspect(database);
    const workEvents = trace.events.filter((event) => event.phase === "work");
    const lookup = workEvents.find((event) => event.event === "request" && event.method === "get" &&
      event.transaction === trace.atomicLookupTransaction);
    const atomic = !options.atomic || trace.atomicQueued && Boolean(lookup) &&
      workEvents.some((event) => event.event === "transaction" && event.transaction === lookup!.transaction && event.mode === "readwrite") &&
      workEvents.some((event) => event.event === "request" && event.method === "delete" && event.transaction === lookup!.transaction);
    const stateCorrect = equal(afterRead, expectedAfterRead);
    const memoryCorrect = equal(actualMemory, expectedMemory);
    const returnCorrect = equal(returned, expectedReturned);
    const metricsCorrect = equal(metrics, expectedMetrics);
    const coldCorrect = equal(cold, expectedCold);
    return {
      scenario, policy, limit, shape, key: main.key, options,
      correct: stateCorrect && memoryCorrect && returnCorrect && metricsCorrect && coldCorrect && atomic,
      stateCorrect, memoryCorrect, returnCorrect, metricsCorrect, coldCorrect, atomic,
      seeded, beforeCleanup, afterRead, expectedAfterRead, afterVerification,
      returned, expectedReturned, actualMemory, expectedMemory, cold, expectedCold, expectedMetrics,
      expectedInterveningEntry: localSet || scenario === "peer-replacement" ? next : null,
      expectedUnreadableCurrent: Boolean(expectedCurrent) && !coldHasValue && !options.atomic,
      action: { ...action, memoryTraceSha256: await digest(action.memory) },
      events: copy(trace.events), delegatedDeletes: trace.delegatedDeletes,
      atomicQueued: trace.atomicQueued, cleanupAborted: trace.aborted,
      verification: {
        memory: trace.memory.filter((event) => event.phase === "verification").map(({ phase: _phase, ...event }) => event),
        cloneCalls: trace.clones.filter((sample) => sample.phase === "verification").length,
      },
    };
  } finally {
    if (trace) {
      for (const gate of trace.gates) gate.release.resolve();
      await bounded(Promise.allSettled(pending.map((read) => read.promise)), "Fixture reader cleanup");
      await trace.atomicWrite?.catch(() => undefined);
      trace.phase = "cleanup"; trace.restore();
    }
    database?.close(); peer?.close(); persistent.close(); other.close();
    await bounded(globalRequest(indexedDB.deleteDatabase(name)), "Fixture database cleanup");
  }
}
