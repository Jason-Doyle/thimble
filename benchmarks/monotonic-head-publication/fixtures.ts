import { ContentAddressedTrieEngine } from "../../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../../src/engines/immutable-snapshot.js";
import { readPointBundle } from "../../src/read-bundle.js";
import { FixtureStore } from "../read-bundle-coalescing/fixtures.js";

export async function createHeadFixture(layout: "trie" | "snapshot") {
  const store = new FixtureStore();
  const engine = layout === "trie"
    ? new ContentAddressedTrieEngine(store)
    : new ImmutableSnapshotEngine(store);
  const versions = [];
  for (let revision = 1; revision <= 3; revision += 1) {
    const document = { id: "one", title: `Revision ${revision}`, body: "x".repeat(256) };
    await engine.put("notes", document.id, document);
    const bundle = await readPointBundle(engine, "notes", document.id);
    const head = bundle.objects.find((object) => object.key.endsWith("/HEAD.json"))!;
    versions.push({ document, bundle, head });
  }
  return { layout, store, versions };
}
