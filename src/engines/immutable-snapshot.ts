import {
  BoundedReadError,
  type DatabaseEngine,
  type DeletionPolicy,
  type EngineDiagnostics,
  type JsonDocument,
  type JsonValue,
  type ObjectStore,
  type StoredObject,
} from "../core.js";
import {
  createAsyncOperationLimiter,
  createDictionary,
  decodeJson,
  encodeJson,
  isPreconditionFailure,
  ownValue,
  type AsyncOperationLimiter,
  validateName,
} from "../shared-utils.js";
import type {
  MutationBatchBundle,
} from "../mutation-batch.js";
import type { RequestPhaseObserver } from "../request-diagnostics.js";
import { CasRetryController, validateCasRetryPolicy, type CasRetryPolicy } from "../cas-retry.js";
import {
  snapshotHeadKey,
  snapshotCollectionPrefix,
  snapshotIndexKey,
  snapshotPageKey,
  type SnapshotHead,
  type SnapshotPage,
} from "../snapshot-protocol.js";
import {
  isTrieTombstone,
  visibleTrieDocument,
  type TrieReadBundle,
  type ReadBundleLimits,
  type TrieStoredDocument,
  type TrieTombstone,
} from "../trie-protocol.js";
import {
  buildSecondaryIndexPage,
  encodeSecondaryIndexPage,
  secondaryIndexDefinitionsEqual,
  secondaryIndexPageFromJson,
  type CollectionIndexConfiguration,
  type SecondaryIndexReference,
  type SecondaryIndexReferences,
} from "../secondary-index.js";

type LoadedHead = {
  object: StoredObject | null;
  state: SnapshotHead;
};

type PreparedSecondaryIndex = {
  key: string;
  bytes: Uint8Array;
  name: string;
  reference: SecondaryIndexReference;
};

const MAX_IMMUTABLE_WRITE_CONCURRENCY = 3;

export class ImmutableSnapshotEngine implements DatabaseEngine {
  readonly name = "immutable-snapshot";
  private casRetries = 0;
  private snapshotsCreated = 0;
  private reusedSnapshots = 0;
  private garbageCollected = 0;
  private readonly casRetryPolicy: Readonly<Required<CasRetryPolicy>> | undefined;

  constructor(
    private readonly store: ObjectStore,
    private readonly maxRetries = 40,
    private readonly addressSnapshot: (
      bytes: Uint8Array,
    ) => Promise<string> | string = hashBytes,
    private readonly allowQuiescentGarbageCollection = false,
    private readonly indexConfiguration: CollectionIndexConfiguration = {},
    private readonly allowIndexConfigurationChange = false,
    private readonly requestDiagnostics?: RequestPhaseObserver,
    casRetryPolicy?: CasRetryPolicy,
  ) {
    this.casRetryPolicy = validateCasRetryPolicy(casRetryPolicy);
  }

  async get(
    collection: string,
    id: string,
  ): Promise<JsonDocument | null> {
    const normalized = validateName(collection, "Collection");
    const { page } = await this.loadCurrent(normalized);
    return visibleTrieDocument(ownValue(page.documents, id));
  }

  async scan(collection: string): Promise<JsonDocument[]> {
    const normalized = validateName(collection, "Collection");
    const { page } = await this.loadCurrent(normalized);
    return Object.values(page.documents)
      .map(visibleTrieDocument)
      .filter(
        (document): document is JsonDocument =>
          document !== null,
      )
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  put(
    collection: string,
    id: string,
    document: JsonDocument,
  ): Promise<void> {
    assertUserDocument(document);
    return this.putMany(collection, [{ ...document, id }]);
  }

  async putMany(
    collection: string,
    documents: JsonDocument[],
  ): Promise<void> {
    documents.forEach(assertUserDocument);
    await this.mutate(collection, (current) => {
      for (const document of documents) {
        current[document.id] = structuredClone(document);
      }
      return { changed: true, result: undefined };
    });
  }

  async delete(
    collection: string,
    id: string,
    policy: DeletionPolicy,
  ): Promise<boolean> {
    return this.mutate(collection, (current) => {
      const document = ownValue(current, id);
      if (!document || isTrieTombstone(document)) {
        return { changed: false, result: false };
      }
      const now = policy.now ?? new Date();
      const restoreUntil = new Date(
        now.getTime() + policy.restoreWindowMs,
      );
      current[id] = {
        id,
        __thimbleTombstone: {
          deletedAt: now.toISOString(),
          restoreUntil: restoreUntil.toISOString(),
          purgeAfter: new Date(
            restoreUntil.getTime() + policy.purgeGraceMs,
          ).toISOString(),
        },
        document: structuredClone(document),
      };
      return { changed: true, result: true };
    });
  }

  async restore(
    collection: string,
    id: string,
    now = new Date(),
  ): Promise<JsonDocument | null> {
    return this.mutate(collection, (current) => {
      const document = ownValue(current, id);
      if (
        !document ||
        !isTrieTombstone(document) ||
        document.__thimbleTombstone.restoreUntil <
          now.toISOString()
      ) {
        return { changed: false, result: null };
      }
      const restored = structuredClone(document.document);
      current[id] = restored;
      return { changed: true, result: restored };
    });
  }

  async eraseAll(
    collection: string,
    policy: DeletionPolicy,
  ): Promise<number> {
    return this.mutate(collection, (current) => {
      let erased = 0;
      const now = policy.now ?? new Date();
      const restoreUntil = new Date(
        now.getTime() + policy.restoreWindowMs,
      );
      for (const [id, document] of Object.entries(current)) {
        if (isTrieTombstone(document)) {
          continue;
        }
        current[id] = {
          id,
          __thimbleTombstone: {
            deletedAt: now.toISOString(),
            restoreUntil: restoreUntil.toISOString(),
            purgeAfter: new Date(
              restoreUntil.getTime() + policy.purgeGraceMs,
            ).toISOString(),
          },
          document: structuredClone(document),
        };
        erased += 1;
      }
      return {
        changed: erased > 0,
        result: erased,
      };
    });
  }

  async purgeDeleted(
    collection: string,
    now = new Date(),
  ): Promise<number> {
    return this.mutate(collection, (current) => {
      let purged = 0;
      for (const [id, document] of Object.entries(current)) {
        if (
          isTrieTombstone(document) &&
          document.__thimbleTombstone.purgeAfter <=
            now.toISOString()
        ) {
          delete current[id];
          purged += 1;
        }
      }
      return {
        changed: purged > 0,
        result: purged,
      };
    });
  }

  async retainedDeletionCount(
    collection: string,
  ): Promise<number> {
    const normalized = validateName(collection, "Collection");
    const { page } = await this.loadCurrent(normalized);
    return Object.values(page.documents).filter(isTrieTombstone)
      .length;
  }

  async exportStored(
    collection: string,
  ): Promise<TrieStoredDocument[]> {
    const normalized = validateName(collection, "Collection");
    const { page } = await this.loadCurrent(normalized);
    return Object.values(page.documents).sort((left, right) =>
      left.id.localeCompare(right.id),
    );
  }

  async exportStoredBounded(
    collection: string,
    maxRecords: number,
    maxBytes: number,
    maxTombstones?: number,
  ): Promise<TrieStoredDocument[]> {
    const normalized = validateName(collection, "Collection");
    const head = await this.loadHead(normalized);
    if (!head.state.snapshotHash) {
      return [];
    }
    if (
      typeof head.state.records !== "number" ||
      typeof head.state.tombstones !== "number" ||
      typeof head.state.decodedBytes !== "number"
    ) {
      throw new BoundedReadError(
        "Snapshot size metadata is unavailable; rewrite the collection before using bounded Studio export",
      );
    }
    if (head.state.records > maxRecords) {
      throw new BoundedReadError(
        `Bounded stored-document read exceeded ${maxRecords} records`,
      );
    }
    if (head.state.decodedBytes > maxBytes) {
      throw new BoundedReadError(
        `Bounded stored-document read exceeded ${maxBytes} bytes`,
      );
    }
    if (
      maxTombstones !== undefined &&
      head.state.tombstones > maxTombstones
    ) {
      throw new BoundedReadError(
        `Bounded stored-document read exceeded ${maxTombstones} tombstones`,
      );
    }
    const object = await this.store.get(
      snapshotPageKey(
        normalized,
        head.state.snapshotHash,
      ),
    );
    if (!object) {
      throw new Error(
        `Snapshot ${head.state.snapshotHash} is missing`,
      );
    }
    const page = decodeJson<SnapshotPage>(object.bytes);
    const documents = Object.values(page.documents);
    if (
      documents.length !== head.state.records ||
      documents.filter(isTrieTombstone).length !==
        head.state.tombstones ||
      object.bytes.byteLength !== head.state.decodedBytes
    ) {
      throw new Error("Snapshot size metadata does not match its page");
    }
    return documents.sort((left, right) =>
      left.id.localeCompare(right.id),
    );
  }

  async replaceStored(
    collection: string,
    documents: TrieStoredDocument[],
  ): Promise<void> {
    await this.mutate(collection, (current) => {
      for (const id of Object.keys(current)) {
        delete current[id];
      }
      for (const document of documents) {
        current[document.id] = structuredClone(document);
      }
      return { changed: true, result: undefined };
    });
  }

  async dropCollection(collection: string): Promise<number> {
    if (!this.allowQuiescentGarbageCollection) {
      throw new Error(
        "Dropping a snapshot collection requires quiescent garbage collection",
      );
    }
    const normalized = validateName(collection, "Collection");
    const keys = await this.store.list(
      `${snapshotCollectionPrefix(normalized)}/`,
    );
    await Promise.all(keys.map((key) => this.store.delete(key)));
    this.garbageCollected += keys.length;
    return keys.length;
  }

  async compact(collection: string): Promise<void> {
    if (!this.allowQuiescentGarbageCollection) {
      return;
    }
    const normalized = validateName(collection, "Collection");
    const head = await this.loadHead(normalized);
    const currentKey = head.state.snapshotHash
      ? snapshotPageKey(normalized, head.state.snapshotHash)
      : null;
    const prefix = `${snapshotCollectionPrefix(normalized)}/snapshots/`;
    const stale = (await this.store.list(prefix)).filter(
      (key) => key !== currentKey,
    );
    await Promise.all(stale.map((key) => this.store.delete(key)));
    const activeIndexes = new Set(
      Object.entries(head.state.indexes ?? {}).map(
        ([name, reference]) =>
          snapshotIndexKey(normalized, name, reference.hash),
      ),
    );
    const indexPrefix =
      `${snapshotCollectionPrefix(normalized)}/indexes/`;
    const staleIndexes = (
      await this.store.list(indexPrefix)
    ).filter((key) => !activeIndexes.has(key));
    await Promise.all(
      staleIndexes.map((key) => this.store.delete(key)),
    );
    this.garbageCollected += stale.length + staleIndexes.length;
  }

  diagnostics(): EngineDiagnostics {
    return {
      casRetries: this.casRetries,
      snapshotsCreated: this.snapshotsCreated,
      reusedSnapshots: this.reusedSnapshots,
      garbageCollected: this.garbageCollected,
    };
  }

  async readBundle(
    collection: string,
    id: string,
    limits?: ReadBundleLimits,
  ): Promise<TrieReadBundle> {
    const normalized = validateName(collection, "Collection");
    const head = await this.loadHead(normalized);
    const objects: TrieReadBundle["objects"] = [];
    let decodedBytes = 0;
    if (head.object) {
      decodedBytes = addBundleObject(
        objects,
        decodedBytes,
        {
        key: snapshotHeadKey(normalized),
        etag: head.object.etag,
        value: head.state as unknown as JsonValue,
        },
        head.object.bytes.byteLength,
        limits,
      );
    }
    if (!head.state.snapshotHash) {
      return {
        collection: normalized,
        id,
        revision: head.state.revision,
        document: null,
        objects,
        layout: "snapshot",
      };
    }

    if (limits) {
      if (typeof head.state.decodedBytes !== "number") {
        throw new BoundedReadError(
          "Snapshot size metadata is unavailable for a bounded read bundle",
        );
      }
      assertBundleCapacity(
        objects.length + 1,
        decodedBytes + head.state.decodedBytes,
        limits,
      );
    }
    const pageObject = await this.store.get(
      snapshotPageKey(
        normalized,
        head.state.snapshotHash,
      ),
    );
    if (!pageObject) {
      throw new Error(
        `Snapshot ${head.state.snapshotHash} is missing`,
      );
    }
    const page = decodeJson<SnapshotPage>(pageObject.bytes);
    addBundleObject(
      objects,
      decodedBytes,
      {
        key: snapshotPageKey(
          normalized,
          head.state.snapshotHash,
        ),
        etag: pageObject.etag,
        value: page as unknown as JsonValue,
      },
      pageObject.bytes.byteLength,
      limits,
    );
    return {
      collection: normalized,
      id,
      revision: head.state.revision,
      document: visibleTrieDocument(
        ownValue(page.documents, id),
      ),
      objects,
      layout: "snapshot",
    };
  }

  async readMutationBundle(
    collection: string,
    documents: JsonDocument[],
    limits: ReadBundleLimits,
  ): Promise<MutationBatchBundle> {
    const normalized = validateName(collection, "Collection");
    const head = await this.loadHead(normalized);
    const objects: MutationBatchBundle["objects"] = [];
    let decodedBytes = 0;
    if (head.object) {
      decodedBytes = addBundleObject(
        objects,
        decodedBytes,
        {
          key: snapshotHeadKey(normalized),
          etag: head.object.etag,
          value: head.state as unknown as JsonValue,
        },
        head.object.bytes.byteLength,
        limits,
      );
    }
    if (!head.state.snapshotHash) {
      return mutationBundle(
        normalized,
        head.state.revision,
        documents,
        objects,
        true,
      );
    }
    if (
      typeof head.state.decodedBytes !== "number" ||
      objects.length + 1 > limits.maxObjects ||
      decodedBytes + head.state.decodedBytes >
        limits.maxDecodedBytes
    ) {
      return mutationBundle(
        normalized,
        head.state.revision,
        documents,
        objects,
        false,
      );
    }
    const pageObject = await this.store.get(
      snapshotPageKey(
        normalized,
        head.state.snapshotHash,
      ),
    );
    if (!pageObject) {
      throw new Error(
        `Snapshot ${head.state.snapshotHash} is missing`,
      );
    }
    const page = decodeJson<SnapshotPage>(
      pageObject.bytes,
    );
    addBundleObject(
      objects,
      decodedBytes,
      {
        key: snapshotPageKey(
          normalized,
          head.state.snapshotHash,
        ),
        etag: pageObject.etag,
        value: page as unknown as JsonValue,
      },
      pageObject.bytes.byteLength,
      limits,
    );
    const storedDocuments = documents.map(
      (document) => {
        const stored = visibleTrieDocument(
          ownValue(
            page.documents,
            document.id,
          ),
        );
        if (!stored) {
          throw new Error(
            `Document ${document.id} is missing after mutation batch`,
          );
        }
        return stored;
      },
    );
    return mutationBundle(
      normalized,
      head.state.revision,
      storedDocuments,
      objects,
      true,
    );
  }

  private async mutate<T>(
    collection: string,
    update: (
      documents: Record<string, TrieStoredDocument>,
    ) => { changed: boolean; result: T },
  ): Promise<T> {
    const normalized = validateName(collection, "Collection");
    const retry = this.casRetryPolicy ? new CasRetryController(this.casRetryPolicy) : undefined;
    for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
      if (retry) await retry.beforeAttempt();
      if (attempt > 0) this.requestDiagnostics?.recordCasRetry();
      const loaded = await this.loadCurrent(normalized);
      await this.requireIndexConfiguration(
        normalized,
        loaded.head.state,
      );
      const documents = createDictionary(
        loaded.page.documents,
      );
      const updateResult = update(documents);
      if (!updateResult.changed) {
        return updateResult.result;
      }

      let pageBytes: Uint8Array;
      let preparedIndexes: PreparedSecondaryIndex[];
      let snapshotHash: string | null;
      const endPreparation = this.requestDiagnostics?.startPreparation();
      try {
        const page: SnapshotPage = { documents };
        pageBytes = encodeJson(page as unknown as JsonValue);
        preparedIndexes = await this.prepareIndexes(
          normalized,
          Object.values(documents),
        );
        snapshotHash =
          Object.keys(documents).length === 0
            ? null
            : await this.addressSnapshot(pageBytes);
      } finally {
        endPreparation?.();
      }
      const limitWrite = createAsyncOperationLimiter(
        MAX_IMMUTABLE_WRITE_CONCURRENCY,
      );
      const [snapshotCommit, indexCommit] =
        await Promise.allSettled([
          snapshotHash === null
            ? Promise.resolve()
            : this.commitSnapshot(
                normalized,
                snapshotHash,
                pageBytes,
                limitWrite,
              ),
          this.commitIndexes(
            preparedIndexes,
            limitWrite,
          ),
        ]);
      if (snapshotCommit.status === "rejected") {
        throw snapshotCommit.reason;
      }
      if (indexCommit.status === "rejected") {
        throw indexCommit.reason;
      }
      const indexes = indexCommit.value;
      const nextHead: SnapshotHead = {
        revision: loaded.head.state.revision + 1,
        snapshotHash,
        records: Object.keys(documents).length,
        tombstones:
          Object.values(documents).filter(isTrieTombstone).length,
        decodedBytes:
          snapshotHash === null ? 0 : pageBytes.byteLength,
        ...(Object.keys(indexes).length > 0
          ? { indexes }
          : {}),
      };
      try {
        await this.store.put(
          snapshotHeadKey(normalized),
          encodeJson(nextHead as unknown as JsonValue),
          loaded.head.object
            ? { ifMatch: loaded.head.object.etag }
            : { ifNoneMatch: true },
        );
        return updateResult.result;
      } catch (error) {
        if (!isPreconditionFailure(error)) {
          throw error;
        }
        this.casRetries += 1;
      }
    }
    throw retry?.exhausted() ?? new Error(
      `Immutable snapshot write exceeded ${this.maxRetries} retries`,
    );
  }

  private async loadCurrent(collection: string): Promise<{
    head: LoadedHead;
    page: SnapshotPage;
    pageObject: StoredObject | null;
  }> {
    const head = await this.loadHead(collection);
    if (!head.state.snapshotHash) {
      return {
        head,
        page: { documents: createDictionary() },
        pageObject: null,
      };
    }
    const pageObject = await this.store.get(
      snapshotPageKey(collection, head.state.snapshotHash),
    );
    if (!pageObject) {
      throw new Error(
        `Snapshot ${head.state.snapshotHash} is missing`,
      );
    }
    return {
      head,
      page: decodeJson<SnapshotPage>(pageObject.bytes),
      pageObject,
    };
  }

  private async loadHead(
    collection: string,
  ): Promise<LoadedHead> {
    const object = await this.store.get(snapshotHeadKey(collection));
    return object
      ? { object, state: decodeJson<SnapshotHead>(object.bytes) }
      : {
          object: null,
          state: { revision: 0, snapshotHash: null },
        };
  }

  private async commitSnapshot(
    collection: string,
    hash: string,
    bytes: Uint8Array,
    limitWrite: AsyncOperationLimiter,
  ): Promise<void> {
    await limitWrite(async () => {
      try {
        await this.store.put(
          snapshotPageKey(collection, hash),
          bytes,
          {
            ifNoneMatch: true,
          },
        );
        this.snapshotsCreated += 1;
      } catch (error) {
        if (!isPreconditionFailure(error)) {
          throw error;
        }
        this.reusedSnapshots += 1;
      }
    });
  }

  private async prepareIndexes(
    collection: string,
    documents: TrieStoredDocument[],
  ): Promise<PreparedSecondaryIndex[]> {
    const end = this.requestDiagnostics?.startPreparation();
    try {
      const definitions = this.indexConfiguration[collection] ?? [];
      const prepared: PreparedSecondaryIndex[] = [];
      for (const definition of definitions) {
        const page = buildSecondaryIndexPage(
          definition,
          documents,
        );
        const bytes = encodeSecondaryIndexPage(page);
        const hash = await this.addressSnapshot(bytes);
        prepared.push({
          key: snapshotIndexKey(
            collection,
            definition.name,
            hash,
          ),
          bytes,
          name: definition.name,
          reference: {
            hash,
            entries: page.entries.length,
            decodedBytes: bytes.byteLength,
          },
        });
      }
      return prepared;
    } finally {
      end?.();
    }
  }

  private async commitIndexes(
    prepared: PreparedSecondaryIndex[],
    limitWrite: AsyncOperationLimiter =
      createAsyncOperationLimiter(
        MAX_IMMUTABLE_WRITE_CONCURRENCY,
      ),
  ): Promise<SecondaryIndexReferences> {
    const references =
      createDictionary<SecondaryIndexReference>();
    const committed = await Promise.allSettled(
      prepared.map((index) =>
        limitWrite(async () => {
          try {
            await this.store.put(
              index.key,
              index.bytes,
              { ifNoneMatch: true },
            );
          } catch (error) {
            if (!isPreconditionFailure(error)) {
              throw error;
            }
          }
          return index;
        }),
      ),
    );
    const failure = committed.find(
      (
        result,
      ): result is PromiseRejectedResult =>
        result.status === "rejected",
    );
    if (failure) {
      throw failure.reason;
    }
    for (const result of committed) {
      if (result.status === "fulfilled") {
        const index = result.value;
        references[index.name] =
          index.reference;
      }
    }
    return references;
  }

  async assertIndexConfiguration(collection: string): Promise<void> {
    const normalized = validateName(collection, "Collection");
    const head = await this.loadHead(normalized);
    await this.requireIndexConfiguration(normalized, head.state);
  }

  private async requireIndexConfiguration(
    collection: string,
    head: SnapshotHead,
  ): Promise<void> {
    const active = Object.entries(head.indexes ?? {});
    if (this.allowIndexConfigurationChange) {
      return;
    }
    const configured = new Map(
      (this.indexConfiguration[collection] ?? []).map(
        (definition) => [definition.name, definition],
      ),
    );
    if (head.revision === 0 && active.length === 0) {
      return;
    }
    if (active.length !== configured.size) {
      throw new Error(
        `Collection ${collection} active secondary indexes do not exactly match the supplied configuration`,
      );
    }
    for (const [name, reference] of active) {
      const definition = configured.get(name);
      if (!definition) {
        throw new Error(
          `Collection ${collection} has active secondary index ${name} that is missing from the supplied configuration`,
        );
      }
      const object = await this.store.get(
        snapshotIndexKey(collection, name, reference.hash),
      );
      if (!object) {
        throw new Error(`Secondary index ${name} is missing`);
      }
      const page = secondaryIndexPageFromJson(
        decodeJson<JsonValue>(object.bytes),
      );
      if (
        !secondaryIndexDefinitionsEqual(
          page.definition,
          definition,
        )
      ) {
        throw new Error(
          `Collection ${collection} secondary index ${name} does not match the supplied configuration`,
        );
      }
    }
  }
}

function addBundleObject(
  objects: TrieReadBundle["objects"],
  decodedBytes: number,
  object: TrieReadBundle["objects"][number],
  objectBytes: number,
  limits?: ReadBundleLimits,
): number {
  const nextBytes = decodedBytes + objectBytes;
  if (limits) {
    assertBundleCapacity(
      objects.length + 1,
      nextBytes,
      limits,
    );
  }
  objects.push(object);
  return nextBytes;
}

function assertBundleCapacity(
  objects: number,
  decodedBytes: number,
  limits: ReadBundleLimits,
): void {
  if (
    objects > limits.maxObjects ||
    decodedBytes > limits.maxDecodedBytes
  ) {
    throw new BoundedReadError(
      `Read bundle exceeds ${limits.maxObjects} objects or ${limits.maxDecodedBytes} decoded bytes`,
    );
  }
}

function assertUserDocument(document: JsonDocument): void {
  if ("__thimbleTombstone" in document) {
    throw new Error(
      'Document field "__thimbleTombstone" is reserved',
    );
  }
}

function mutationBundle(
  collection: string,
  revision: number,
  documents: JsonDocument[],
  objects: MutationBatchBundle["objects"],
  cacheComplete: boolean,
): MutationBatchBundle {
  return {
    version: 1,
    collection,
    revision,
    documents: documents.map((document) =>
      structuredClone(document),
    ),
    objects,
    layout: "snapshot",
    cacheComplete,
  };
}

async function hashBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
