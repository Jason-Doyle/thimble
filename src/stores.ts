import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import {
  PreconditionFailedError,
  type CacheMetrics,
  type CachePolicy,
  type ObjectStore,
  type PutConditions,
  type StoredObject,
  type StoreMetrics,
} from "./core.js";
export { PrefixObjectStore } from "./prefix-store.js";
import { normalizeObjectKey } from "./store-utils.js";
import { sha256, sleep } from "./utils.js";

function emptyMetrics(): StoreMetrics {
  return {
    get: { count: 0, bytes: 0, durationMs: 0 },
    put: { count: 0, bytes: 0, durationMs: 0 },
    delete: { count: 0, bytes: 0, durationMs: 0 },
    list: { count: 0, bytes: 0, durationMs: 0 },
    preconditionFailures: 0,
  };
}

export class LocalObjectStore implements ObjectStore {
  private readonly root: string;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async get(key: string): Promise<StoredObject | null> {
    const normalized = normalizeObjectKey(key);
    return this.withKeyLock(normalized, () =>
      this.readUnlocked(normalized),
    );
  }

  private async readUnlocked(
    normalized: string,
  ): Promise<StoredObject | null> {
    const objectPath = this.resolveKey(normalized);
    try {
      const bytes = await readFile(objectPath);
      return { bytes, etag: sha256(bytes) };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  async put(
    key: string,
    bytes: Uint8Array,
    conditions: PutConditions = {},
  ): Promise<{ etag: string }> {
    const normalized = normalizeObjectKey(key);
    return this.withKeyLock(normalized, async () => {
      const current = await this.readUnlocked(normalized);
      if (conditions.ifNoneMatch && current !== null) {
        throw new PreconditionFailedError(
          `Object already exists: ${normalized}`,
        );
      }
      if (
        conditions.ifMatch !== undefined &&
        current?.etag !== conditions.ifMatch
      ) {
        throw new PreconditionFailedError(
          `ETag does not match for ${normalized}`,
        );
      }

      const objectPath = this.resolveKey(normalized);
      await mkdir(path.dirname(objectPath), { recursive: true });
      await replaceLocalObject(objectPath, bytes);
      return { etag: sha256(bytes) };
    });
  }

  async delete(key: string): Promise<void> {
    const normalized = normalizeObjectKey(key);
    await this.withKeyLock(normalized, async () => {
      await rm(this.resolveKey(normalized), { force: true });
    });
  }

  async list(prefix: string): Promise<string[]> {
    const normalizedPrefix = prefix
      ? normalizeObjectKey(prefix)
      : "";
    const relativeKey = (objectPath: string) =>
      path.relative(this.root, objectPath).split(path.sep).join("/");
    const keyPrefix = normalizedPrefix
      ? relativeKey(this.resolveKey(normalizedPrefix)) +
        (normalizedPrefix.endsWith("/") ? "/" : "")
      : "";
    const separator = keyPrefix.lastIndexOf("/");
    const parentPrefix = separator < 0 ? "" : keyPrefix.slice(0, separator);
    const startPath = parentPrefix
      ? this.resolveKey(parentPrefix)
      : this.root;
    const keys: string[] = [];

    try {
      await walkFiles(
        startPath,
        async (filePath) => {
          const key = relativeKey(filePath);
          if (key.startsWith(keyPrefix)) {
            keys.push(key);
          }
        },
        (directory) => {
          const key = relativeKey(directory);
          return key.startsWith(keyPrefix) || keyPrefix.startsWith(`${key}/`);
        },
      );
    } catch (error) {
      if (
        isNodeError(error) &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return [];
      }
      throw error;
    }

    return keys.sort();
  }

  private resolveKey(key: string): string {
    const normalized = normalizeObjectKey(key);
    if (normalized.split("/").some(isLocalStagingName)) {
      throw new Error(
        `Object key uses a reserved local staging name: ${key}`,
      );
    }
    const resolved = path.resolve(this.root, ...normalized.split("/"));
    const rootPrefix = `${this.root}${path.sep}`;
    if (!resolved.startsWith(rootPrefix)) {
      throw new Error(`Object key escapes storage root: ${key}`);
    }
    return resolved;
  }

  private async withKeyLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.queues.set(key, queued);

    await previous;
    try {
      return await operation();
    } finally {
      release?.();
      if (this.queues.get(key) === queued) {
        this.queues.delete(key);
      }
    }
  }
}


export class MeteredObjectStore implements ObjectStore {
  private metrics = emptyMetrics();

  constructor(
    private readonly delegate: ObjectStore,
    private readonly latencyMs = 0,
  ) {}

  async get(key: string): Promise<StoredObject | null> {
    const started = performance.now();
    await sleep(this.latencyMs);
    try {
      const result = await this.delegate.get(key);
      this.metrics.get.bytes += result?.bytes.byteLength ?? 0;
      return result;
    } finally {
      this.metrics.get.count += 1;
      this.metrics.get.durationMs += performance.now() - started;
    }
  }

  async put(
    key: string,
    bytes: Uint8Array,
    conditions?: PutConditions,
  ): Promise<{ etag: string }> {
    const started = performance.now();
    await sleep(this.latencyMs);
    try {
      const result = await this.delegate.put(key, bytes, conditions);
      this.metrics.put.bytes += bytes.byteLength;
      return result;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "PreconditionFailedError"
      ) {
        this.metrics.preconditionFailures += 1;
      }
      throw error;
    } finally {
      this.metrics.put.count += 1;
      this.metrics.put.durationMs += performance.now() - started;
    }
  }

  async delete(key: string): Promise<void> {
    const started = performance.now();
    await sleep(this.latencyMs);
    try {
      await this.delegate.delete(key);
    } finally {
      this.metrics.delete.count += 1;
      this.metrics.delete.durationMs += performance.now() - started;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const started = performance.now();
    await sleep(this.latencyMs);
    try {
      const keys = await this.delegate.list(prefix);
      this.metrics.list.bytes += keys.reduce(
        (total, key) => total + Buffer.byteLength(key),
        0,
      );
      return keys;
    } finally {
      this.metrics.list.count += 1;
      this.metrics.list.durationMs += performance.now() - started;
    }
  }

  snapshot(reset = false): StoreMetrics {
    const snapshot = structuredClone(this.metrics);
    if (reset) {
      this.metrics = emptyMetrics();
    }
    return snapshot;
  }

  reset(): void {
    this.metrics = emptyMetrics();
  }
}

type CacheEntry = {
  object: StoredObject;
  expiresAt: number | null;
};

type CacheMutation = {
  active: number;
  contended: boolean;
};

export class CachedObjectStore implements ObjectStore {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pendingReads = new Map<string, Set<object>>();
  private readonly pendingMutations = new Map<string, CacheMutation>();
  private hits = 0;
  private misses = 0;
  private expired = 0;
  private evictions = 0;
  private bytes = 0;
  private policy: CachePolicy = "content";

  constructor(
    private readonly delegate: ObjectStore,
    private readonly options: {
      mutableTtlMs: number;
      maxBytes: number;
      maxEntries: number;
    },
  ) {}

  async get(key: string): Promise<StoredObject | null> {
    if (this.policy === "none") {
      this.misses += 1;
      return this.delegate.get(key);
    }

    const cached = this.cache.get(key);
    if (cached) {
      if (cached.expiresAt === null || cached.expiresAt > Date.now()) {
        this.hits += 1;
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cloneStoredObject(cached.object);
      }
      this.expired += 1;
      this.remove(key);
    }

    this.misses += 1;
    const token = {};
    let readers = this.pendingReads.get(key);
    if (!readers) {
      readers = new Set();
      this.pendingReads.set(key, readers);
    }
    readers.add(token);
    try {
      const object = await this.delegate.get(key);
      if (
        object !== null &&
        this.pendingReads.get(key) === readers &&
        !this.pendingMutations.has(key) &&
        this.isCacheable(key, object.bytes)
      ) {
        this.set(key, object);
      }
      return object;
    } finally {
      readers.delete(token);
      if (readers.size === 0 && this.pendingReads.get(key) === readers) {
        this.pendingReads.delete(key);
      }
    }
  }

  async put(
    key: string,
    bytes: Uint8Array,
    conditions?: PutConditions,
  ): Promise<{ etag: string }> {
    const mutation = this.beginMutation(key);
    try {
      const result = await this.delegate.put(key, bytes, conditions);
      if (!mutation.contended && this.isCacheable(key, bytes)) {
        this.set(key, { bytes, etag: result.etag });
      } else {
        this.remove(key);
      }
      return result;
    } catch (error) {
      this.remove(key);
      throw error;
    } finally {
      this.endMutation(key, mutation);
    }
  }

  async delete(key: string): Promise<void> {
    const mutation = this.beginMutation(key);
    try {
      await this.delegate.delete(key);
    } finally {
      this.remove(key);
      this.endMutation(key, mutation);
    }
  }

  list(prefix: string): Promise<string[]> {
    return this.delegate.list(prefix);
  }

  clear(): void {
    this.cache.clear();
    this.pendingReads.clear();
    this.bytes = 0;
  }

  setPolicy(policy: CachePolicy): void {
    if (this.policy === policy) {
      return;
    }
    this.policy = policy;
    this.clear();
  }

  resetMetrics(): void {
    this.hits = 0;
    this.misses = 0;
    this.expired = 0;
    this.evictions = 0;
  }

  snapshot(reset = false): CacheMetrics {
    const snapshot: CacheMetrics = {
      policy: this.policy,
      hits: this.hits,
      misses: this.misses,
      expired: this.expired,
      evictions: this.evictions,
      entries: this.cache.size,
      bytes: this.bytes,
    };
    if (reset) {
      this.resetMetrics();
    }
    return snapshot;
  }

  private set(key: string, object: StoredObject): void {
    this.remove(key);
    const immutable = isImmutableObjectKey(key);
    this.cache.set(key, {
      object: cloneStoredObject(object),
      expiresAt: immutable
        ? null
        : Date.now() + this.options.mutableTtlMs,
    });
    this.bytes += object.bytes.byteLength;
    this.evictIfNeeded();
  }

  private beginMutation(key: string): CacheMutation {
    this.pendingReads.delete(key);
    this.remove(key);
    const current = this.pendingMutations.get(key);
    if (current) {
      current.active += 1;
      current.contended = true;
      return current;
    }
    const mutation = { active: 1, contended: false };
    this.pendingMutations.set(key, mutation);
    return mutation;
  }

  private endMutation(key: string, mutation: CacheMutation): void {
    this.pendingReads.delete(key);
    mutation.active -= 1;
    if (mutation.active === 0 && this.pendingMutations.get(key) === mutation) {
      this.pendingMutations.delete(key);
    }
  }

  private isCacheable(key: string, bytes: Uint8Array): boolean {
    if (this.policy === "none") {
      return false;
    }
    if (this.policy === "content") {
      return true;
    }
    return isLocationObject(key, bytes);
  }

  private remove(key: string): void {
    const existing = this.cache.get(key);
    if (!existing) {
      return;
    }
    this.bytes -= existing.object.bytes.byteLength;
    this.cache.delete(key);
  }

  private evictIfNeeded(): void {
    while (
      this.cache.size > this.options.maxEntries ||
      this.bytes > this.options.maxBytes
    ) {
      const oldestKey = this.cache.keys().next().value as
        | string
        | undefined;
      if (oldestKey === undefined) {
        return;
      }
      this.remove(oldestKey);
      this.evictions += 1;
    }
  }
}

function cloneStoredObject(object: StoredObject): StoredObject {
  return { bytes: new Uint8Array(object.bytes), etag: object.etag };
}

async function replaceLocalObject(
  objectPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const existing = await open(objectPath, "r+").catch((error: unknown) => {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  let mode: number | undefined;
  if (existing !== undefined) {
    try {
      mode = (await existing.stat()).mode & 0o7777;
      await existing.close();
    } catch (error) {
      try {
        await existing.close();
      } catch {}
      throw error;
    }
  }

  const stagingPath = path.join(
    path.dirname(objectPath),
    `.thimbledb-write-${randomUUID()}.tmp`,
  );
  const staging = await open(stagingPath, "wx", mode ?? 0o666);
  let closed = false;
  try {
    await staging.writeFile(bytes);
    if (mode !== undefined) {
      await staging.chmod(mode);
    }
    await staging.sync();
    await staging.close();
    closed = true;
    await renameLocalObject(stagingPath, objectPath);
  } catch (error) {
    try {
      if (!closed) {
        await staging.close();
      }
    } catch {}
    try {
      await rm(stagingPath, { force: true });
    } catch {}
    throw error;
  }
}

async function renameLocalObject(
  stagingPath: string,
  objectPath: string,
): Promise<void> {
  let originalError: NodeJS.ErrnoException | undefined;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(stagingPath, objectPath);
      return;
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !isNodeError(error) ||
        !["EPERM", "EACCES", "EBUSY"].includes(error.code ?? "")
      ) {
        throw error;
      }
      originalError ??= error;
      if (attempt === 4) {
        throw originalError;
      }
      await sleep(10 * 2 ** attempt);
    }
  }
}

function isLocalStagingName(name: string): boolean {
  return /^\.thimbledb-write-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i.test(
    name,
  );
}

async function walkFiles(
  directory: string,
  visit: (filePath: string) => Promise<void>,
  descend: (directory: string) => boolean,
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      if (isLocalStagingName(entry.name)) {
        return;
      }
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (descend(entryPath)) {
          await walkFiles(entryPath, visit, descend);
        }
      } else if (entry.isFile()) {
        await visit(entryPath);
      }
    }),
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isImmutableObjectKey(key: string): boolean {
  return (
    key.includes("/nodes/") ||
    key.includes("/log/") ||
    key.includes("/snapshots/")
  );
}

function isLocationObject(key: string, bytes: Uint8Array): boolean {
  if (
    key.endsWith("/HEAD.json") ||
    key.endsWith("/current.json") ||
    key.includes("/indexes/")
  ) {
    return true;
  }
  if (!key.includes("/nodes/")) {
    return false;
  }

  try {
    const node = JSON.parse(Buffer.from(bytes).toString("utf8")) as {
      kind?: string;
    };
    return node.kind === "root" || node.kind === "branch";
  } catch {
    return false;
  }
}
