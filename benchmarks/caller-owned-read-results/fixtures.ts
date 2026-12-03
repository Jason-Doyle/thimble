import { createHash } from "node:crypto";
import type { JsonDocument } from "../../src/core.js";
import { ContentAddressedTrieEngine } from "../../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../../src/engines/immutable-snapshot.js";
import { readPointBundle } from "../../src/read-bundle.js";
import { snapshotIndexKey } from "../../src/snapshot-protocol.js";
import { trieIndexKey } from "../../src/trie-protocol.js";
import type { ThimbleQuery } from "../../src/query.js";
import { FixtureStore } from "../read-bundle-coalescing/fixtures.js";

export type Layout = "trie" | "snapshot";
export type NestedValue = {
  marker: string;
  preferences: { theme: string; flags: boolean[] };
};
export const collectionIndexes = {
  notes: [{
    name: "byStatus",
    fields: ["status"],
    mode: "equality" as const,
    include: ["rank", "nested"],
  }],
};
export const scanQuery: ThimbleQuery<JsonDocument> = {
  version: 1,
  where: { field: "rank", operator: "gte", value: 0 },
  orderBy: [{ field: "rank" }],
  limit: 1,
};
export const indexQuery: ThimbleQuery<JsonDocument> = {
  ...scanQuery,
  where: { field: "status", operator: "eq", value: "active" },
};

export async function createOwnershipFixture(layout: Layout) {
  const ids = collidingIds();
  const store = new FixtureStore();
  const engine = layout === "trie"
    ? new ContentAddressedTrieEngine(store, 40, undefined, false, collectionIndexes)
    : new ImmutableSnapshotEngine(store, 40, undefined, false, collectionIndexes);
  const documents = [0, 1].map((index): JsonDocument => ({
    id: ids[index]!,
    title: `Document ${index}`,
    status: "active",
    rank: index,
    body: "x".repeat(index === 0 ? 256 : 64 * 1024),
    tags: ["original", "retained"],
    nested: {
      marker: "p10-nested",
      preferences: { theme: "original", flags: [true, false] },
    },
  }));
  for (const document of documents) await engine.put("notes", document.id, document);
  const deletedId = ids[2]!;
  await engine.put("notes", deletedId, { ...documents[0]!, id: deletedId });
  await engine.delete("notes", deletedId, {
    now: new Date("2026-12-02T00:00:00.000Z"),
    restoreWindowMs: 86_400_000,
    purgeGraceMs: 86_400_000,
  });
  const target = documents[0]!;
  const bundle = await readPointBundle(engine, "notes", target.id);
  const head = bundle.objects.find((object) => object.key.endsWith("/HEAD.json"))!;
  const targetKey = bundle.objects.find((object) =>
    object.value !== null && typeof object.value === "object" &&
    !Array.isArray(object.value) && "documents" in object.value)!.key;
  const references = (head.value as { indexes: Record<string, { hash: string }> }).indexes;
  const indexKey = (layout === "trie" ? trieIndexKey : snapshotIndexKey)(
    "notes", "byStatus", references.byStatus!.hash,
  );
  return {
    layout, store, documents, target, sibling: documents[1]!, deletedId,
    missingId: ids[3]!, bundle, head, targetKey, indexKey,
    pageBytes: store.objects.get(targetKey)!.bytes.byteLength,
  };
}

function collidingIds(): string[] {
  const prefixes = new Map<string, string[]>();
  for (let index = 0; index < 10_000; index += 1) {
    const id = `ownership-${index}`;
    const prefix = createHash("sha256").update(id).digest("hex").slice(0, 2);
    const ids = prefixes.get(prefix) ?? [];
    ids.push(id);
    if (ids.length === 4) return ids;
    prefixes.set(prefix, ids);
  }
  throw new Error("Missing deterministic Trie-prefix collision");
}
