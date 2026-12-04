import type {
  CachePolicy,
  JsonValue,
} from "../core.js";

export type CachedJsonObject = {
  key: string;
  etag: string;
  value: JsonValue;
  cachedAt: number;
  checkedAt: number;
  immutable: boolean;
};

type PersistedCacheEntry = Omit<CachedJsonObject, "value"> & {
  cacheKey: string;
  namespace: string;
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
};

type PersistedDeviceKey = {
  keyId: string;
  key: CryptoKey;
};

export type PersistentCacheLimits = {
  maxEntries: number;
  maxBytes: number;
};

export type PersistentCacheMetrics = {
  evictions: number;
  quotaRetries: number;
  quotaRecoveries: number;
  skippedWrites: number;
};

export type BrowserCacheMetrics = {
  policy: CachePolicy;
  memoryHits: number;
  indexedDbHits: number;
  misses: number;
  writes: number;
  memoryEntries: number;
  memoryBytes: number;
  evictions: number;
  persistentErrors: number;
  persistentAvailable: boolean;
  persistentEvictions: number;
  persistentQuotaRetries: number;
  persistentQuotaRecoveries: number;
  persistentSkippedWrites: number;
};

export interface PersistentObjectCache {
  get(key: string): Promise<CachedJsonObject | null>;
  set(entry: CachedJsonObject): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  destroy(): Promise<void>;
}

const memoryNamespaceClearers = new WeakMap<
  MemoryObjectCache,
  (prefix: string) => void
>();

export class MemoryObjectCache {
  private readonly entries = new Map<
    string,
    { entry: CachedJsonObject; bytes: number }
  >();
  private totalBytes = 0;
  private evictionCount = 0;

  constructor(
    private readonly maxEntries = 512,
    private readonly maxBytes = 16 * 1024 * 1024,
  ) {
    // Subclasses may replace storage without using this map.
    if (new.target === MemoryObjectCache) {
      memoryNamespaceClearers.set(this, (prefix) => {
        for (const key of [...this.entries.keys()]) {
          if (key.startsWith(prefix)) {
            this.delete(key);
          }
        }
      });
    }
  }

  get(key: string): CachedJsonObject | null {
    const cached = this.entries.get(key);
    if (!cached) {
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, cached);
    return structuredClone(cached.entry);
  }

  set(entry: CachedJsonObject): void {
    this.delete(entry.key);
    const bytes = estimateEntryBytes(entry);
    if (bytes > this.maxBytes) {
      return;
    }
    this.entries.set(entry.key, {
      entry: structuredClone(entry),
      bytes,
    });
    this.totalBytes += bytes;
    this.evictIfNeeded();
  }

  delete(key: string): void {
    const cached = this.entries.get(key);
    if (!cached) {
      return;
    }
    this.totalBytes -= cached.bytes;
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): {
    entries: number;
    bytes: number;
    evictions: number;
  } {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      evictions: this.evictionCount,
    };
  }

  private evictIfNeeded(): void {
    while (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxBytes
    ) {
      const oldest = this.entries.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) {
        return;
      }
      this.delete(oldest);
      this.evictionCount += 1;
    }
  }
}

export class NamespacedMemoryObjectCache extends MemoryObjectCache {
  private readonly keys: Set<string> | undefined;
  private readonly prefix: string;
  private readonly clearDelegate: ((prefix: string) => void) | undefined;

  constructor(
    namespace: string,
    private readonly delegate: MemoryObjectCache,
  ) {
    super();
    this.prefix = cacheNamespacePrefix(namespace);
    this.clearDelegate = memoryNamespaceClearers.get(delegate);
    this.keys = this.clearDelegate ? undefined : new Set<string>();
    if (new.target === NamespacedMemoryObjectCache) {
      memoryNamespaceClearers.set(this, (prefix) => this.clearPrefix(prefix));
    }
  }

  override get(key: string): CachedJsonObject | null {
    const namespacedKey = this.key(key);
    this.keys?.add(namespacedKey);
    const entry = this.delegate.get(namespacedKey);
    return entry ? { ...entry, key } : null;
  }

  override set(entry: CachedJsonObject): void {
    const key = this.key(entry.key);
    this.keys?.add(key);
    this.delegate.set({ ...entry, key });
  }

  override delete(key: string): void {
    const namespacedKey = this.key(key);
    this.keys?.delete(namespacedKey);
    this.delegate.delete(namespacedKey);
  }

  override clear(): void {
    this.clearPrefix("");
  }

  override stats(): {
    entries: number;
    bytes: number;
    evictions: number;
  } {
    return this.delegate.stats();
  }

  private key(key: string): string {
    return `${this.prefix}${key}`;
  }

  private clearPrefix(suffix: string): void {
    const prefix = `${this.prefix}${suffix}`;
    if (this.clearDelegate) {
      this.clearDelegate(prefix);
      return;
    }
    const keys = this.keys;
    if (!keys) {
      return;
    }
    for (const key of keys) {
      if (!suffix || key.startsWith(prefix)) {
        this.delegate.delete(key);
      }
    }
    if (!suffix) {
      keys.clear();
    } else {
      for (const key of keys) {
        if (key.startsWith(prefix)) {
          keys.delete(key);
        }
      }
    }
  }
}

type PersistentNamespaceMutations = {
  pending: Map<string, Promise<void>>;
  barrier: Promise<void> | undefined;
  registry: Promise<void>;
  active: number;
};

export class NamespacedPersistentObjectCache
implements PersistentObjectCache {
  private static readonly mutations = new WeakMap<
    PersistentObjectCache,
    Map<string, PersistentNamespaceMutations>
  >();
  private readonly prefix: string;

  constructor(
    namespace: string,
    private readonly delegate: PersistentObjectCache,
  ) {
    if (delegate instanceof IndexedDbObjectCache && delegate.bounded) {
      throw new Error(
        "Use persistentCacheLimits instead of a bounded custom IndexedDB delegate",
      );
    }
    this.prefix = cacheNamespacePrefix(namespace);
  }

  async get(key: string): Promise<CachedJsonObject | null> {
    const entry = await this.delegate.get(this.key(key));
    return entry ? { ...entry, key } : null;
  }

  async set(entry: CachedJsonObject): Promise<void> {
    const key = entry.key;
    await this.mutate(key, async (state) => {
      await this.mutateRegistry(state, (keys) => keys.add(key));
      await this.delegate.set({
        ...entry,
        key: this.key(key),
      });
    });
  }

  async delete(key: string): Promise<void> {
    await this.mutate(key, async (state) => {
      await this.delegate.delete(this.key(key));
      await this.mutateRegistry(state, (keys) => keys.delete(key));
    });
  }

  clear(): Promise<void> {
    return this.clearNamespace();
  }

  destroy(): Promise<void> {
    return this.clearNamespace();
  }

  private async clearNamespace(): Promise<void> {
    await this.mutate(undefined, async () => {
      const keys = await this.registry();
      let failed = false;
      let reason: unknown;
      const recordFailure = (error: unknown) => {
        if (!failed) {
          failed = true;
          reason = error;
        }
      };
      const pending: Promise<void>[] = [];
      for (const key of keys) {
        try {
          pending.push(
            Promise.resolve(this.delegate.delete(this.key(key)))
              .catch(recordFailure),
          );
        } catch (error) {
          recordFailure(error);
          break;
        }
      }
      // Started deletes must settle before the namespace barrier releases.
      await Promise.all(pending);
      if (failed) throw reason;
      await this.delegate.delete(this.registryKey());
    });
  }

  private mutate(
    key: string | undefined,
    run: (state: PersistentNamespaceMutations) => Promise<void>,
  ): Promise<void> {
    const namespaces =
      NamespacedPersistentObjectCache.mutations.get(this.delegate)
      ?? new Map<string, PersistentNamespaceMutations>();
    const state: PersistentNamespaceMutations =
      namespaces.get(this.prefix) ?? {
        pending: new Map(),
        barrier: undefined,
        registry: Promise.resolve(),
        active: 0,
      };
    namespaces.set(this.prefix, state);
    NamespacedPersistentObjectCache.mutations.set(
      this.delegate, namespaces,
    );
    state.active++;
    const previous = key === undefined
      ? Promise.allSettled([...state.pending.values(), state.barrier])
      : state.pending.get(key) ?? state.barrier ?? Promise.resolve();
    const operation = previous.then(() => run(state), () => run(state));
    if (key === undefined) {
      state.pending.clear();
      state.barrier = operation;
    } else {
      state.pending.set(key, operation);
    }
    const release = () => {
      if (key === undefined) {
        if (state.barrier === operation) state.barrier = undefined;
      } else if (state.pending.get(key) === operation) {
        state.pending.delete(key);
      }
      state.active--;
      if (state.active === 0 && namespaces.get(this.prefix) === state) {
        namespaces.delete(this.prefix);
        if (namespaces.size === 0) {
          NamespacedPersistentObjectCache.mutations.delete(this.delegate);
        }
      }
    };
    void operation.then(release, release);
    return operation;
  }

  private mutateRegistry(
    state: PersistentNamespaceMutations,
    update: (keys: Set<string>) => void,
  ): Promise<void> {
    const operation = state.registry.then(async () => {
      const keys = await this.registry();
      update(keys);
      const now = Date.now();
      await this.delegate.set({
        key: this.registryKey(),
        etag: "",
        value: [...keys].sort(),
        cachedAt: now,
        checkedAt: now,
        immutable: false,
      });
    });
    state.registry = operation.catch(() => undefined);
    return operation;
  }

  private async registry(): Promise<Set<string>> {
    const entry = await this.delegate.get(this.registryKey());
    if (
      !entry ||
      !Array.isArray(entry.value) ||
      !entry.value.every((key) => typeof key === "string")
    ) {
      return new Set();
    }
    return new Set(entry.value);
  }

  private key(key: string): string {
    return `${this.prefix}${key}`;
  }

  private registryKey(): string {
    return `${this.prefix}__thimbledb_cache_keys__`;
  }
}

export class IndexedDbObjectCache implements PersistentObjectCache {
  private databasePromise: Promise<IDBDatabase> | undefined;
  private deviceKeyPromise: Promise<CryptoKey> | undefined;
  private readonly limits: PersistentCacheLimits | undefined;
  private persistentMetrics = emptyPersistentMetrics();

  constructor(
    private readonly namespace: string,
    private readonly databaseName = "thimbledb-cache-v1",
    limits?: PersistentCacheLimits,
  ) {
    if (
      limits !== undefined &&
      (!limits ||
        !Number.isSafeInteger(limits.maxEntries) ||
        limits.maxEntries < 1 ||
        !Number.isSafeInteger(limits.maxBytes) ||
        limits.maxBytes < 1)
    ) {
      throw new RangeError(
        "Persistent cache limits must be positive safe integers",
      );
    }
    this.limits = limits ? { ...limits } : undefined;
  }

  get bounded(): boolean {
    return this.limits !== undefined;
  }

  metrics(): PersistentCacheMetrics {
    return { ...this.persistentMetrics };
  }

  resetMetrics(): void {
    this.persistentMetrics = emptyPersistentMetrics();
  }

  static async destroyNamespaces(
    namespacePrefix: string,
    databaseName = "thimbledb-cache-v1",
  ): Promise<void> {
    const database = await openCacheDatabase(databaseName);
    try {
      const transaction = database.transaction(
        ["objects", "keys"],
        "readwrite",
      );
      const objects = transaction.objectStore("objects");
      const objectRequest = objects.index("namespace").openCursor();
      objectRequest.onsuccess = () => {
        const cursor = objectRequest.result;
        if (!cursor) {
          return;
        }
        const entry = cursor.value as PersistedCacheEntry;
        if (entry.namespace.startsWith(namespacePrefix)) {
          objects.delete(cursor.primaryKey);
        }
        cursor.continue();
      };
      const keys = transaction.objectStore("keys");
      const keyRequest = keys.openKeyCursor();
      keyRequest.onsuccess = () => {
        const cursor = keyRequest.result;
        if (!cursor) {
          return;
        }
        if (
          typeof cursor.primaryKey === "string" &&
          cursor.primaryKey.startsWith(namespacePrefix)
        ) {
          keys.delete(cursor.primaryKey);
        }
        cursor.continue();
      };
      await transactionToPromise(transaction);
    } finally {
      database.close();
    }
  }

  async get(key: string): Promise<CachedJsonObject | null> {
    const database = await this.database();
    const value = await requestToPromise<PersistedCacheEntry | undefined>(
      database
        .transaction("objects", "readonly")
        .objectStore("objects")
        .get(this.cacheKey(key)),
    );
    if (!value) {
      return null;
    }
    const deviceKey = await this.deviceKey(database);
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: value.iv,
          tagLength: 128,
        },
        deviceKey,
        value.ciphertext,
      );
    } catch {
      if (
        Object.getPrototypeOf(this) === IndexedDbObjectCache.prototype &&
        this.delete === indexedDbObjectCacheDelete &&
        isCacheBinary(value.iv) &&
        isCacheBinary(value.ciphertext)
      ) {
        await this.deleteObserved(key, value);
      } else {
        await this.delete(key);
      }
      return null;
    }
    const {
      cacheKey: _cacheKey,
      namespace: _namespace,
      iv: _iv,
      ciphertext: _ciphertext,
      ...metadata
    } = value;
    return {
      ...metadata,
      value: JSON.parse(
        new TextDecoder().decode(plaintext),
      ) as JsonValue,
    };
  }

  async set(entry: CachedJsonObject): Promise<void> {
    const database = await this.database();
    const deviceKey = await this.deviceKey(database);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        tagLength: 128,
      },
      deviceKey,
      new TextEncoder().encode(JSON.stringify(entry.value)),
    );
    const persisted: PersistedCacheEntry = {
      key: entry.key,
      etag: entry.etag,
      cachedAt: entry.cachedAt,
      checkedAt: entry.checkedAt,
      immutable: entry.immutable,
      cacheKey: this.cacheKey(entry.key),
      namespace: this.namespace,
      iv: copyArrayBuffer(iv),
      ciphertext,
    };
    if (!this.limits) {
      const transaction = database.transaction("objects", "readwrite");
      transaction.objectStore("objects").put(persisted);
      await transactionToPromise(transaction);
      return;
    }
    try {
      await this.setBounded(database, persisted, this.limits);
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== "QuotaExceededError"
      ) {
        throw error;
      }
      // An aborted quota-limited write rolls back its own deletions.
      const evicted = await this.evictForQuota(database);
      if (evicted === 0) {
        throw error;
      }
      this.persistentMetrics.quotaRetries += 1;
      await this.setBounded(database, persisted, this.limits);
      this.persistentMetrics.quotaRecoveries += 1;
    }
  }

  private async setBounded(
    database: IDBDatabase,
    entry: PersistedCacheEntry,
    limits: PersistentCacheLimits,
  ): Promise<void> {
    const changes = await this.mutateNamespace(
      database,
      (entries, store) => {
        const entryBytes = estimatePersistedEntryBytes(entry);
        const skipped = entryBytes > limits.maxBytes;
        const candidates = entries
          .filter((cached) => cached.cacheKey !== entry.cacheKey)
          .map((cached) => ({
            cacheKey: cached.cacheKey,
            checkedAt: cached.checkedAt,
            bytes: estimatePersistedEntryBytes(cached),
          }))
          .sort(comparePersistentRecency);
        let count = candidates.length + (skipped ? 0 : 1);
        let bytes = candidates.reduce(
          (sum, candidate) => sum + candidate.bytes,
          skipped ? 0 : entryBytes,
        );
        let evictions = 0;
        for (const candidate of candidates) {
          if (count <= limits.maxEntries && bytes <= limits.maxBytes) {
            break;
          }
          store.delete(candidate.cacheKey);
          bytes -= candidate.bytes;
          count -= 1;
          evictions += 1;
        }
        if (skipped) {
          if (
            entries.some((cached) => cached.cacheKey === entry.cacheKey)
          ) {
            store.delete(entry.cacheKey);
            evictions += 1;
          }
        } else {
          store.put(entry);
        }
        return { evictions, skipped };
      },
    );
    this.persistentMetrics.evictions += changes.evictions;
    this.persistentMetrics.skippedWrites += Number(changes.skipped);
  }

  private async evictForQuota(database: IDBDatabase): Promise<number> {
    const evicted = await this.mutateNamespace(
      database,
      (entries, store) => {
        const count = Math.min(32, Math.ceil(entries.length / 4));
        const victims = entries
          .sort(comparePersistentRecency)
          .slice(0, count);
        for (const entry of victims) {
          store.delete(entry.cacheKey);
        }
        return victims.length;
      },
    );
    this.persistentMetrics.evictions += evicted;
    return evicted;
  }

  private async mutateNamespace<T>(
    database: IDBDatabase,
    mutate: (entries: PersistedCacheEntry[], store: IDBObjectStore) => T,
  ): Promise<T> {
    const transaction = database.transaction("objects", "readwrite");
    const completed = transactionToPromise(transaction);
    const store = transaction.objectStore("objects");
    const request = store.index("namespace").getAll(
      IDBKeyRange.only(this.namespace),
    );
    let result!: T;
    let failure: unknown;
    request.onsuccess = () => {
      try {
        result = mutate(request.result as PersistedCacheEntry[], store);
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    try {
      await completed;
    } catch (error) {
      throw failure ?? error;
    }
    return result;
  }

  async delete(key: string): Promise<void> {
    const database = await this.database();
    const transaction = database.transaction("objects", "readwrite");
    transaction.objectStore("objects").delete(this.cacheKey(key));
    await transactionToPromise(transaction);
  }

  private async deleteObserved(
    key: string,
    observed: PersistedCacheEntry,
  ): Promise<void> {
    const database = await this.database();
    const transaction = database.transaction("objects", "readwrite");
    const completed = transactionToPromise(transaction);
    const store = transaction.objectStore("objects");
    const cacheKey = this.cacheKey(key);
    const request = store.get(cacheKey);
    request.onsuccess = () => {
      const current = request.result as PersistedCacheEntry | undefined;
      // The comparison and delete must stay inside the same live transaction.
      if (
        current &&
        persistedCacheMetadataKeys.every((field) =>
          Object.is(current[field], observed[field])
        ) &&
        sameCacheBinary(current.iv, observed.iv) &&
        sameCacheBinary(current.ciphertext, observed.ciphertext)
      ) {
        store.delete(cacheKey);
      }
    };
    await completed;
  }

  async clear(): Promise<void> {
    const database = await this.database();
    const transaction = database.transaction("objects", "readwrite");
    const store = transaction.objectStore("objects");
    const index = store.index("namespace");
    const request = index.openKeyCursor(IDBKeyRange.only(this.namespace));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        return;
      }
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
    await transactionToPromise(transaction);
  }

  async destroy(): Promise<void> {
    const database = await this.database();
    const transaction = database.transaction(
      ["objects", "keys"],
      "readwrite",
    );
    const store = transaction.objectStore("objects");
    const index = store.index("namespace");
    const request = index.openKeyCursor(
      IDBKeyRange.only(this.namespace),
    );
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        return;
      }
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
    transaction.objectStore("keys").delete(this.deviceKeyId());
    await transactionToPromise(transaction);
    this.deviceKeyPromise = undefined;
  }

  close(): void {
    void this.databasePromise?.then((database) => database.close());
    this.databasePromise = undefined;
  }

  private cacheKey(key: string): string {
    return `${this.namespace}:${key}`;
  }

  private database(): Promise<IDBDatabase> {
    if (this.databasePromise) {
      return this.databasePromise;
    }
    const pending = openCacheDatabase(
      this.databaseName,
    ).catch((error: unknown) => {
      this.databasePromise = undefined;
      throw error;
    });
    this.databasePromise = pending;
    return pending;
  }

  private async deviceKey(database: IDBDatabase): Promise<CryptoKey> {
    this.deviceKeyPromise ??= withCacheKeyLock(
      `${this.databaseName}:${this.deviceKeyId()}`,
      () => this.loadOrCreateDeviceKey(database),
    ).catch((error) => {
      this.deviceKeyPromise = undefined;
      throw error;
    });
    return this.deviceKeyPromise;
  }

  private async loadOrCreateDeviceKey(
    database: IDBDatabase,
  ): Promise<CryptoKey> {
    const existing = await requestToPromise<
      PersistedDeviceKey | undefined
    >(
      database
        .transaction("keys", "readonly")
        .objectStore("keys")
        .get(this.deviceKeyId()),
    );
    if (existing) {
      return existing.key;
    }

    const key = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    const transaction = database.transaction("keys", "readwrite");
    const request = transaction.objectStore("keys").add({
      keyId: this.deviceKeyId(),
      key,
    } satisfies PersistedDeviceKey);
    try {
      await requestToPromise(request);
      await transactionToPromise(transaction);
      return key;
    } catch (error) {
      if (
        error instanceof DOMException &&
        error.name === "ConstraintError"
      ) {
        const winner = await requestToPromise<
          PersistedDeviceKey | undefined
        >(
          database
            .transaction("keys", "readonly")
            .objectStore("keys")
            .get(this.deviceKeyId()),
        );
        if (winner) {
          return winner.key;
        }
      }
      throw error;
    }
  }

  private deviceKeyId(): string {
    return `${this.namespace}:device-cache-key`;
  }
}

const indexedDbObjectCacheDelete = IndexedDbObjectCache.prototype.delete;
const persistedCacheMetadataKeys = [
  "cacheKey", "namespace", "key", "etag", "cachedAt", "checkedAt", "immutable",
] as const;

function isCacheBinary(value: unknown): value is BufferSource {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function sameCacheBinary(first: unknown, second: unknown): boolean {
  if (!isCacheBinary(first) || !isCacheBinary(second)) {
    return false;
  }
  try {
    return indexedDB.cmp(first, second) === 0;
  } catch {
    return false;
  }
}

function openCacheDatabase(
  databaseName: string,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("objects")) {
        const store = database.createObjectStore("objects", {
          keyPath: "cacheKey",
        });
        store.createIndex("namespace", "namespace", {
          unique: false,
        });
      }
      if (!database.objectStoreNames.contains("keys")) {
        database.createObjectStore("keys", {
          keyPath: "keyId",
        });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        request.error ??
          new Error("Failed to open IndexedDB"),
      );
  });
}

export class TieredObjectCache {
  private policy: CachePolicy;
  private memoryHits = 0;
  private indexedDbHits = 0;
  private misses = 0;
  private writes = 0;
  private persistentErrors = 0;
  private persistentAvailable = true;
  private readonly pendingReads = new Map<string, {
    readers: number;
    value: Promise<CachedJsonObject | null> | undefined;
  }>();
  private readonly pendingMutations = new Map<string, Promise<void>>();
  private persistentBarrier: Promise<void> | undefined;

  constructor(
    private readonly memory: MemoryObjectCache,
    private readonly persistent: PersistentObjectCache | false,
    policy: CachePolicy = "content",
  ) {
    this.policy = policy;
    this.persistentAvailable = persistent !== false;
  }

  setPolicy(policy: CachePolicy): void {
    if (policy === this.policy) {
      return;
    }
    this.policy = policy;
    this.pendingReads.clear();
    this.memory.clear();
  }

  async get(key: string): Promise<CachedJsonObject | null> {
    if (this.policy === "none") {
      this.misses += 1;
      return null;
    }

    const memoryEntry = this.memory.get(key);
    if (memoryEntry && this.isCacheable(memoryEntry)) {
      this.memoryHits += 1;
      return memoryEntry;
    }

    if (!this.persistentAvailable || !this.persistent) {
      this.misses += 1;
      return null;
    }

    const pending = this.pendingReads.get(key) ?? { readers: 0, value: undefined };
    pending.readers += 1;
    this.pendingReads.set(key, pending);
    // Publication must be able to read metadata independently of an older fill.
    const coalesce = !key.endsWith("/HEAD.json") && !key.endsWith("/current.json");
    try {
      let persisted: CachedJsonObject | null = null;
      try {
        persisted = await (coalesce
          ? pending.value ??= this.persistent.get(key)
          : this.persistent.get(key));
      } catch {
        this.disablePersistent();
      }
      if (this.pendingReads.get(key) !== pending) {
        const current = this.memory.get(key);
        if (current && this.isCacheable(current)) {
          this.memoryHits += 1;
          return current;
        }
      } else if (persisted && this.isCacheable(persisted)) {
        this.indexedDbHits += 1;
        this.memory.set(persisted);
        // Earlier waiters must not expose the shared entry to remaining readers.
        return coalesce && pending.readers > 1 ? structuredClone(persisted) : persisted;
      }

      this.misses += 1;
      return null;
    } finally {
      pending.readers -= 1;
      if (pending.readers === 0 && this.pendingReads.get(key) === pending) {
        this.pendingReads.delete(key);
      }
    }
  }

  async set(entry: CachedJsonObject): Promise<void> {
    if (!this.isCacheable(entry)) {
      return;
    }
    this.pendingReads.delete(entry.key);
    this.writes += 1;
    this.memory.set(entry);
    const persistent = this.persistent;
    if (this.persistentAvailable && persistent) {
      try {
        await this.mutatePersistent(entry.key, () => persistent.set(entry));
      } catch {
        this.disablePersistent();
      }
    }
  }

  async delete(key: string): Promise<void> {
    this.pendingReads.delete(key);
    this.memory.delete(key);
    const persistent = this.persistent;
    if (this.persistentAvailable && persistent) {
      try {
        await this.mutatePersistent(key, () => persistent.delete(key));
      } catch {
        this.disablePersistent();
      }
    }
  }

  clearMemory(): void {
    this.pendingReads.clear();
    this.memory.clear();
  }

  async clearAll(): Promise<void> {
    this.pendingReads.clear();
    this.memory.clear();
    const persistent = this.persistent;
    if (this.persistentAvailable && persistent) {
      try {
        await this.mutatePersistent(undefined, () => persistent.clear());
      } catch {
        this.disablePersistent();
      }
    }
  }

  async destroy(): Promise<void> {
    this.pendingReads.clear();
    this.memory.clear();
    const persistent = this.persistent;
    try {
      if (persistent) {
        await this.mutatePersistent(undefined, () => persistent.destroy());
      }
    } catch (error) {
      this.disablePersistent();
      throw error;
    }
  }

  resetMetrics(): void {
    this.memoryHits = 0;
    this.indexedDbHits = 0;
    this.misses = 0;
    this.writes = 0;
    this.persistentErrors = 0;
    if (this.persistent instanceof IndexedDbObjectCache) {
      this.persistent.resetMetrics();
    }
  }

  metrics(): BrowserCacheMetrics {
    const memory = this.memory.stats();
    const persistent = this.persistent instanceof IndexedDbObjectCache
      ? this.persistent.metrics()
      : undefined;
    return {
      policy: this.policy,
      memoryHits: this.memoryHits,
      indexedDbHits: this.indexedDbHits,
      misses: this.misses,
      writes: this.writes,
      memoryEntries: memory.entries,
      memoryBytes: memory.bytes,
      evictions: memory.evictions,
      persistentErrors: this.persistentErrors,
      persistentAvailable: this.persistentAvailable,
      persistentEvictions: persistent?.evictions ?? 0,
      persistentQuotaRetries: persistent?.quotaRetries ?? 0,
      persistentQuotaRecoveries: persistent?.quotaRecoveries ?? 0,
      persistentSkippedWrites: persistent?.skippedWrites ?? 0,
    };
  }

  private isCacheable(entry: CachedJsonObject): boolean {
    if (this.policy === "none") {
      return false;
    }
    if (this.policy === "content") {
      return true;
    }
    return isLocationEntry(entry);
  }

  private mutatePersistent(
    key: string | undefined,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previous = key === undefined
      ? Promise.allSettled([
        ...this.pendingMutations.values(),
        ...(this.persistentBarrier ? [this.persistentBarrier] : []),
      ])
      : this.pendingMutations.get(key) ??
        this.persistentBarrier ?? Promise.resolve();
    // Admission is checked by callers; a failed predecessor must not skip it.
    const pending = previous.then(operation, operation);
    if (key === undefined) {
      this.pendingMutations.clear();
      this.persistentBarrier = pending;
    } else {
      this.pendingMutations.set(key, pending);
    }
    const release = () => {
      if (key === undefined) {
        if (this.persistentBarrier === pending) {
          this.persistentBarrier = undefined;
        }
      } else if (this.pendingMutations.get(key) === pending) {
        this.pendingMutations.delete(key);
      }
    };
    void pending.then(release, release);
    return pending;
  }

  private disablePersistent(): void {
    this.persistentErrors += 1;
    this.persistentAvailable = false;
  }
}

function isLocationEntry(entry: CachedJsonObject): boolean {
  if (
    entry.key.endsWith("/HEAD.json") ||
    entry.key.endsWith("/current.json") ||
    entry.key.includes("/indexes/")
  ) {
    return true;
  }
  if (
    typeof entry.value !== "object" ||
    entry.value === null ||
    Array.isArray(entry.value) ||
    !("kind" in entry.value)
  ) {
    return false;
  }
  return (
    entry.value.kind === "root" ||
    entry.value.kind === "branch"
  );
}

function estimateEntryBytes(entry: CachedJsonObject): number {
  return (
    new TextEncoder().encode(JSON.stringify(entry.value)).byteLength +
    entry.key.length +
    entry.etag.length +
    48
  );
}

function emptyPersistentMetrics(): PersistentCacheMetrics {
  return {
    evictions: 0,
    quotaRetries: 0,
    quotaRecoveries: 0,
    skippedWrites: 0,
  };
}

function estimatePersistedEntryBytes(entry: PersistedCacheEntry): number {
  const encoder = new TextEncoder();
  return (
    entry.ciphertext.byteLength +
    entry.iv.byteLength +
    48 +
    [entry.key, entry.etag, entry.cacheKey, entry.namespace].reduce(
      (bytes, value) => bytes + encoder.encode(value).byteLength,
      0,
    )
  );
}

function comparePersistentRecency(
  first: { checkedAt: number; cacheKey: string },
  second: { checkedAt: number; cacheKey: string },
): number {
  return (
    first.checkedAt - second.checkedAt ||
    (first.cacheKey < second.cacheKey
      ? -1
      : first.cacheKey > second.cacheKey
        ? 1
        : 0)
  );
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionToPromise(
  transaction: IDBTransaction,
): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    // Request errors can fire before transaction.error contains the cause.
    transaction.onabort = () =>
      reject(
        transaction.error ?? new Error("IndexedDB transaction aborted"),
      );
  });
}

function copyArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

function cacheNamespacePrefix(namespace: string): string {
  return `${namespace.length}:${namespace}:`;
}

async function withCacheKeyLock<T>(
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (
    typeof navigator !== "undefined" &&
    navigator.locks
  ) {
    return navigator.locks.request(
      `thimbledb-cache-key:${name}`,
      operation,
    );
  }
  return operation();
}
