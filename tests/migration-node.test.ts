import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EnvelopeObjectStore } from "../src/envelope-store.js";
import { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../src/engines/immutable-snapshot.js";
import { runMigrationCommand } from "../src/migration/node.js";
import { PrefixObjectStore } from "../src/prefix-store.js";
import { LocalObjectStore } from "../src/providers/local.js";
import { scopeStoragePrefix, trieHeadKey } from "../src/trie-protocol.js";
import { snapshotHeadKey } from "../src/snapshot-protocol.js";
import type { CollectionIndexConfiguration } from "../src/secondary-index.js";

describe("logical migration commands", () => {
  it.each(["notes", "notes..v2"])("exports, validates, dry-runs, and imports %s", async (collection) => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "thimbledb-migration-"),
    );
    const archive = path.join(root, "archive");
    const previous = captureEnvironment([
      "THIMBLE_PROVIDER",
      "THIMBLE_LOCAL_DATA_ROOT",
      "THIMBLE_PREFIX",
      "THIMBLE_COLLECTION_LAYOUTS",
      "THIMBLE_MIGRATION_QUIESCENT",
    ]);
    try {
      process.env.THIMBLE_PROVIDER = "local";
      process.env.THIMBLE_LOCAL_DATA_ROOT =
        path.join(root, "objects");
      process.env.THIMBLE_PREFIX = "source";
      process.env.THIMBLE_COLLECTION_LAYOUTS =
        `${collection}=snapshot`;

      const source = await publicSnapshot(
        process.env.THIMBLE_LOCAL_DATA_ROOT,
        "source",
      );
      await source.putMany(collection, [
        {
          id: "note-1",
          title: "First",
        },
        {
          id: "note-2",
          title: "Second",
        },
      ]);

      const exported = await runMigrationCommand(
        "export",
        [
          "--scope",
          "public",
          "--collections",
          collection,
          "--out",
          archive,
        ],
        "2.1.0",
      );
      expect(exported.records).toBe(2);
      await expect(
        runMigrationCommand(
          "validate",
          ["--archive", archive],
          "2.1.0",
        ),
      ).resolves.toMatchObject({
        command: "validate",
        records: 2,
      });

      process.env.THIMBLE_PREFIX = "target";
      await expect(
        runMigrationCommand(
          "import",
          ["--archive", archive, "--dry-run"],
          "2.1.0",
        ),
      ).resolves.toMatchObject({
        dryRun: true,
        mode: "create",
      });

      process.env.THIMBLE_MIGRATION_QUIESCENT = "true";
      await runMigrationCommand(
        "import",
        ["--archive", archive],
        "2.1.0",
      );
      const target = await publicSnapshot(
        process.env.THIMBLE_LOCAL_DATA_ROOT,
        "target",
      );
      await expect(target.scan(collection)).resolves.toEqual([
        {
          id: "note-1",
          title: "First",
        },
        {
          id: "note-2",
          title: "Second",
        },
      ]);
    } finally {
      restoreEnvironment(previous);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preflights every create target before writing", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "thimbledb-migration-preflight-"),
    );
    const archive = path.join(root, "archive");
    const previous = captureEnvironment([
      "THIMBLE_PROVIDER",
      "THIMBLE_LOCAL_DATA_ROOT",
      "THIMBLE_PREFIX",
      "THIMBLE_COLLECTION_LAYOUTS",
      "THIMBLE_MIGRATION_QUIESCENT",
    ]);
    try {
      process.env.THIMBLE_PROVIDER = "local";
      process.env.THIMBLE_LOCAL_DATA_ROOT =
        path.join(root, "objects");
      process.env.THIMBLE_PREFIX = "source";
      process.env.THIMBLE_COLLECTION_LAYOUTS =
        "notes=snapshot,settings=snapshot";

      const source = await publicSnapshot(
        process.env.THIMBLE_LOCAL_DATA_ROOT,
        "source",
      );
      await source.put("notes", "note-1", {
        id: "note-1",
        title: "First",
      });
      await source.put("settings", "settings-1", {
        id: "settings-1",
        theme: "dark",
      });
      await runMigrationCommand(
        "export",
        [
          "--scope",
          "public",
          "--collections",
          "notes,settings",
          "--out",
          archive,
        ],
        "2.1.0",
      );

      process.env.THIMBLE_PREFIX = "target";
      process.env.THIMBLE_MIGRATION_QUIESCENT = "true";
      const target = await publicSnapshot(
        process.env.THIMBLE_LOCAL_DATA_ROOT,
        "target",
      );
      await target.put("settings", "existing", {
        id: "existing",
        theme: "light",
      });

      await expect(
        runMigrationCommand(
          "import",
          ["--archive", archive, "--mode", "create"],
          "2.1.0",
        ),
      ).rejects.toThrow("requires an empty target collection");
      await expect(target.scan("notes")).resolves.toEqual([]);
      await expect(target.scan("settings")).resolves.toEqual([
        {
          id: "existing",
          theme: "light",
        },
      ]);
    } finally {
      restoreEnvironment(previous);
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each((["trie", "snapshot"] as const).flatMap((layout) =>
    (["missing", "mismatched"] as const).map((configuration) => ({ layout, configuration })),
  ))("preflights $configuration $layout indexes before replacing any target", async ({ layout, configuration }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "thimble-import-index-preflight-"));
    const archive = path.join(root, "archive");
    const previous = captureEnvironment([
      "THIMBLE_PROVIDER", "THIMBLE_LOCAL_DATA_ROOT", "THIMBLE_PREFIX",
      "THIMBLE_COLLECTION_LAYOUTS", "THIMBLE_COLLECTION_INDEXES",
      "THIMBLE_MIGRATION_QUIESCENT",
    ]);
    try {
      process.env.THIMBLE_PROVIDER = "local";
      process.env.THIMBLE_LOCAL_DATA_ROOT = path.join(root, "objects");
      process.env.THIMBLE_PREFIX = "source";
      process.env.THIMBLE_COLLECTION_LAYOUTS = `alpha=${layout},zeta=${layout}`;
      process.env.THIMBLE_COLLECTION_INDEXES = "{}";
      process.env.THIMBLE_MIGRATION_QUIESCENT = "true";
      const create = (store: EnvelopeObjectStore, indexes: CollectionIndexConfiguration = {}) =>
        layout === "trie"
          ? new ContentAddressedTrieEngine(store, 40, undefined, false, indexes)
          : new ImmutableSnapshotEngine(store, 40, undefined, false, indexes);
      const source = create(publicStore(process.env.THIMBLE_LOCAL_DATA_ROOT, "source"));
      for (const collection of ["alpha", "zeta"]) {
        await source.put(collection, "incoming", { id: "incoming", title: "Replacement" });
      }
      await runMigrationCommand("export", [
        "--scope", "public", "--collections", "alpha,zeta", "--out", archive,
      ], "4.0.0");
      const indexes: CollectionIndexConfiguration = {
        zeta: [{ name: "by-title", fields: ["title"], mode: "equality" }],
      };
      const store = publicStore(process.env.THIMBLE_LOCAL_DATA_ROOT, "target");
      const target = create(store, indexes);
      for (const collection of ["alpha", "zeta"]) {
        await target.put(collection, "existing", { id: "existing", title: "Original" });
      }
      const firstHeadKey = layout === "trie" ? trieHeadKey("alpha") : snapshotHeadKey("alpha");
      const before = await store.get(firstHeadKey);
      process.env.THIMBLE_PREFIX = "target";
      process.env.THIMBLE_COLLECTION_INDEXES = JSON.stringify(configuration === "missing" ? {} : {
        zeta: [{ name: "by-title", fields: ["other"], mode: "equality" }],
      });
      const args = ["--archive", archive, "--mode", "replace"];
      await expect(runMigrationCommand("import", args, "4.0.0")).rejects.toThrow("secondary index");
      expect(await store.get(firstHeadKey)).toEqual(before);
      for (const collection of ["alpha", "zeta"]) {
        await expect(target.scan(collection)).resolves.toEqual([
          { id: "existing", title: "Original" },
        ]);
      }
      await expect(runMigrationCommand("import", [...args, "--dry-run"], "4.0.0")).rejects.toThrow("secondary index");
      expect(await store.get(firstHeadKey)).toEqual(before);

      process.env.THIMBLE_COLLECTION_INDEXES = JSON.stringify(indexes);
      await runMigrationCommand("import", args, "4.0.0");
      for (const collection of ["alpha", "zeta"]) {
        await expect(target.scan(collection)).resolves.toEqual([
          { id: "incoming", title: "Replacement" },
        ]);
      }
    } finally {
      restoreEnvironment(previous);
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function publicSnapshot(
  root: string,
  prefix: string,
): Promise<ImmutableSnapshotEngine> {
  return new ImmutableSnapshotEngine(publicStore(root, prefix));
}

function publicStore(root: string, prefix: string): EnvelopeObjectStore {
  const scopePrefix = scopeStoragePrefix("public");
  return new EnvelopeObjectStore(
    new PrefixObjectStore(
      new PrefixObjectStore(
        new LocalObjectStore(root),
        prefix,
      ),
      scopePrefix,
    ),
    {
      compression: "gzip",
      objectKeyPrefix: scopePrefix,
    },
  );
}

function captureEnvironment(names: string[]) {
  return new Map(names.map((name) => [name, process.env[name]]));
}

function restoreEnvironment(
  previous: Map<string, string | undefined>,
) {
  for (const [name, value] of previous) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}
