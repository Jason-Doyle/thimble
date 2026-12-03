import { ContentAddressedTrieEngine } from "../../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../../src/engines/immutable-snapshot.js";
import { readPointBundle } from "../../src/read-bundle.js";
import {
  collectionIndexes, createOwnershipFixture, type Layout,
} from "../caller-owned-read-results/fixtures.js";

export async function createClientFixture(layout: Layout) {
  const fixture = await createOwnershipFixture(layout);
  const updated = { ...fixture.target, title: "P11 accepted update" };
  const engine = layout === "trie"
    ? new ContentAddressedTrieEngine(fixture.store, 40, undefined, false, collectionIndexes)
    : new ImmutableSnapshotEngine(fixture.store, 40, undefined, false, collectionIndexes);
  await engine.put("notes", updated.id, updated);
  const bundle = await readPointBundle(engine, "notes", updated.id);
  const now = Date.now();
  const objects = [...fixture.store.objects].map(([key, object]) => ({
    key, etag: object.etag,
    value: JSON.parse(new TextDecoder().decode(object.bytes)),
    cachedAt: now, checkedAt: now, immutable: !key.endsWith("/HEAD.json"),
  }));
  const oldHead = {
    ...fixture.head, cachedAt: now, checkedAt: now, immutable: false,
  };
  return { layout, updated, oldHead, bundle, objects };
}
