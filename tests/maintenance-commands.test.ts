import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../src/engines/immutable-snapshot.js";
import { EnvelopeObjectStore } from "../src/envelope-store.js";
import { inspectEnvelope } from "../src/envelope.js";
import { PrefixObjectStore } from "../src/prefix-store.js";
import { loadScopeMaterial } from "../src/server-keys.js";
import { snapshotHeadKey, type CollectionLayout } from "../src/snapshot-protocol.js";
import { LocalObjectStore } from "../src/stores.js";
import { scopeStoragePrefix, trieHeadKey } from "../src/trie-protocol.js";

const masterKey = Buffer.alloc(32, 7).toString("base64");
const cases = (["trie", "snapshot"] as const).flatMap((layout) =>
  ["public", "user:maintenance-fixture"].flatMap((scopeId) =>
    (["layout", "retention", "keys"] as const).map((operation) => ({
      layout, scopeId, operation,
    })),
  ),
);

describe("maintenance command scope formats", () => {
  it.each(cases)(
    "$operation preserves readable $scopeId records from $layout",
    async ({ layout, scopeId, operation }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "thimble-maintenance-"));
      const previous = process.env.THIMBLE_MASTER_KEY;
      process.env.THIMBLE_MASTER_KEY = masterKey;
      try {
        const material = await loadScopeMaterial({
          scopeId, encrypted: scopeId !== "public", keyVersion: 1, local: false,
        });
        const prefix = scopeStoragePrefix(scopeId);
        const raw = new PrefixObjectStore(
          new PrefixObjectStore(new LocalObjectStore(path.join(root, "data")), "test"),
          prefix,
        );
        const create = (selected: CollectionLayout, selectedMaterial = material) => {
          const store = new EnvelopeObjectStore(raw, selectedMaterial.encrypted
            ? {
                key: selectedMaterial.key!, keyId: selectedMaterial.keyId!,
                compression: "gzip", objectKeyPrefix: prefix,
              }
            : { compression: "gzip", objectKeyPrefix: prefix });
          return selected === "trie"
            ? new ContentAddressedTrieEngine(store, 40, selectedMaterial.addressNode)
            : new ImmutableSnapshotEngine(store, 40, selectedMaterial.addressNode);
        };
        const source = create(layout);
        await source.putMany("notes", [
          { id: "keep", value: "retained" },
          { id: "other", value: "second" },
        ]);
        if (operation === "retention") {
          await source.delete("notes", "other", {
            restoreWindowMs: 0, purgeGraceMs: 0,
            now: new Date("2020-01-01T00:00:00.000Z"),
          });
        }
        const expected = await source.scan("notes");
        const before = await Promise.all((await raw.list("")).map(async (key) => ({
          key, object: await raw.get(key),
        })));
        const target = operation === "layout"
          ? layout === "trie" ? "snapshot" : "trie"
          : layout;
        const environment = Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("THIMBLE_")),
        );
        const result = spawnSync(process.execPath, [
          "--import", "tsx",
          path.resolve("src", operation === "layout" ? "layout-migrate.ts"
            : operation === "retention" ? "retention-maintain.ts" : "key-migrate.ts"),
        ], {
          encoding: "utf8",
          timeout: 20_000,
          env: {
            ...environment,
            THIMBLE_PROVIDER: "local",
            THIMBLE_LOCAL_DATA_ROOT: path.join(root, "data"),
            THIMBLE_LOCAL_SECRET_ROOT: path.join(root, "secrets"),
            ...(material.encrypted ? { THIMBLE_MASTER_KEY: masterKey } : {}),
            THIMBLE_PREFIX: "test",
            THIMBLE_SCOPE_ID: scopeId,
            THIMBLE_COLLECTION: "notes",
            THIMBLE_COLLECTIONS: "notes",
            THIMBLE_SOURCE_LAYOUT: layout,
            THIMBLE_TARGET_LAYOUT: target,
            THIMBLE_COLLECTION_LAYOUTS: `notes=${layout}`,
            THIMBLE_COLLECTION_INDEXES: "{}",
            THIMBLE_KEY_VERSION: operation === "keys" ? "2" : "1",
            THIMBLE_READ_KEY_VERSIONS: operation === "keys" ? "1" : "",
            THIMBLE_MIGRATION_QUIESCENT: "true",
            THIMBLE_MAINTENANCE_QUIESCENT: "true",
          },
        });
        expect(result.error).toBeUndefined();
        if (operation === "keys" && scopeId === "public") {
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain("Public scopes do not have encryption keys to rotate");
          expect(await Promise.all((await raw.list("")).map(async (key) => ({
            key, object: await raw.get(key),
          })))).toEqual(before);
          await expect(source.scan("notes")).resolves.toEqual(expected);
          return;
        }
        expect(result.status, result.stderr).toBe(0);
        const readMaterial = operation === "keys"
          ? await loadScopeMaterial({ scopeId, encrypted: true, keyVersion: 2, local: false })
          : material;
        await expect(create(target, readMaterial).scan("notes")).resolves.toEqual(expected);
        const head = await raw.get(target === "trie" ? trieHeadKey("notes") : snapshotHeadKey("notes"));
        expect(inspectEnvelope(head!.bytes).encrypted).toBe(material.encrypted);
        if (operation === "layout") {
          await expect(source.scan("notes")).resolves.toEqual(expected);
        } else if (operation === "retention") {
          await expect(source.retainedDeletionCount("notes")).resolves.toBe(0);
        }
        readMaterial.rawKey?.fill(0);
        material.rawKey?.fill(0);
      } finally {
        if (previous === undefined) delete process.env.THIMBLE_MASTER_KEY;
        else process.env.THIMBLE_MASTER_KEY = previous;
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
