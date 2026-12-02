import {
  PreconditionFailedError,
  type JsonDocument,
  type ObjectStore,
  type PutConditions,
  type StoredObject,
} from "../../src/core.js";
import { ContentAddressedTrieEngine } from "../../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../../src/engines/immutable-snapshot.js";

export class FixtureStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  reads = 0;
  private version = 0;

  async get(key: string) {
    this.reads += 1;
    const object = this.objects.get(key);
    return object ? { etag: object.etag, bytes: object.bytes.slice() } : null;
  }

  async put(key: string, bytes: Uint8Array, conditions: PutConditions = {}) {
    const current = this.objects.get(key);
    if ((conditions.ifNoneMatch && current) ||
        (conditions.ifMatch !== undefined && current?.etag !== conditions.ifMatch)) {
      throw new PreconditionFailedError("Fixture condition failed");
    }
    const etag = String(++this.version);
    this.objects.set(key, { etag, bytes: bytes.slice() });
    return { etag };
  }

  async delete(key: string) { this.objects.delete(key); }
  async list(prefix: string) { return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort(); }
}

export async function createFixtures(layout: "trie" | "snapshot") {
  const store = new FixtureStore();
  const engine = layout === "trie"
    ? new ContentAddressedTrieEngine(store)
    : new ImmutableSnapshotEngine(store);
  const documents = new Map<string, JsonDocument>();
  for (let index = 0; index < 32; index += 1) {
    const document = { id: `document-${index}`, title: `Document ${index}`, body: "x".repeat(256) };
    documents.set(document.id, document);
    await engine.put("notes", document.id, document);
  }
  return { store, engine, documents };
}
