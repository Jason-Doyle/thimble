import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ObjectStore } from "../src/core.js";
import { ContentAddressedTrieEngine } from "../src/engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../src/engines/immutable-snapshot.js";
import {
  createArchiveCollection,
  parseArchiveCollection,
} from "../src/migration/archive.js";
import { LocalObjectStore, PrefixObjectStore } from "../src/stores.js";

const day = 24 * 60 * 60 * 1_000;
const policy = {
  restoreWindowMs: 30 * day,
  purgeGraceMs: 7 * day,
  now: new Date("2026-01-01T00:00:00.000Z"),
};

describe("content trie deletion retention", () => {
  it("hides a tombstoned document and restores it within retention", async () => {
    const fixture = await engineFixture("restore");
    try {
      await fixture.engine.put("products", "one", {
        id: "one",
        value: "visible",
      });

      await expect(
        fixture.engine.delete("products", "one", policy),
      ).resolves.toBe(true);
      await expect(
        fixture.engine.get("products", "one"),
      ).resolves.toBeNull();
      await expect(
        fixture.engine.scan("products"),
      ).resolves.toEqual([]);

      await expect(
        fixture.engine.restore(
          "products",
          "one",
          new Date("2026-01-15T00:00:00.000Z"),
        ),
      ).resolves.toMatchObject({ value: "visible" });
      await expect(
        fixture.engine.get("products", "one"),
      ).resolves.toMatchObject({ value: "visible" });
    } finally {
      await fixture.cleanup();
    }
  });

  it("purges expired tombstones from the live tree", async () => {
    const fixture = await engineFixture("purge");
    try {
      await fixture.engine.put("products", "one", {
        id: "one",
        value: "deleted",
      });
      await fixture.engine.delete("products", "one", policy);

      await expect(
        fixture.engine.purgeDeleted(
          "products",
          new Date("2026-02-08T00:00:00.000Z"),
        ),
      ).resolves.toBe(1);
      await expect(
        fixture.engine.restore(
          "products",
          "one",
          new Date("2026-02-08T00:00:00.000Z"),
        ),
      ).resolves.toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not overwrite a concurrent update with stale deleted content", async () => {
    const fixture = await engineFixture("race");
    try {
      await fixture.engine.put("products", "one", {
        id: "one",
        value: "before",
      });
      await Promise.all([
        fixture.engine.delete("products", "one", policy),
        fixture.engine.put("products", "one", {
          id: "one",
          value: "concurrent",
        }),
      ]);

      const visible = await fixture.engine.get("products", "one");
      if (visible) {
        expect(visible.value).toBe("concurrent");
      } else {
        await expect(
          fixture.engine.restore(
            "products",
            "one",
            new Date("2026-01-02T00:00:00.000Z"),
          ),
        ).resolves.toMatchObject({ value: "concurrent" });
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("tombstones an entire collection for scope erasure", async () => {
    const fixture = await engineFixture("erase");
    try {
      await fixture.engine.putMany("products", [
        { id: "one", value: 1 },
        { id: "two", value: 2 },
      ]);
      await expect(
        fixture.engine.eraseAll("products", policy),
      ).resolves.toBe(2);
      await expect(
        fixture.engine.scan("products"),
      ).resolves.toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("immutable snapshot deletion retention", () => {
  it("uses the same tombstone and restore policy", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "thimbledb-snapshot-delete-"),
    );
    try {
      const engine = new ImmutableSnapshotEngine(
        new PrefixObjectStore(
          new LocalObjectStore(directory),
          "scope",
        ),
      );
      await engine.put("products", "one", {
        id: "one",
        value: "snapshot",
      });
      await expect(
        engine.delete("products", "one", policy),
      ).resolves.toBe(true);
      await expect(
        engine.get("products", "one"),
      ).resolves.toBeNull();
      await expect(
        engine.restore(
          "products",
          "one",
          new Date("2026-01-02T00:00:00.000Z"),
        ),
      ).resolves.toMatchObject({ value: "snapshot" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

const retentionEngines = [
  {
    layout: "trie",
    create: (store: ObjectStore) =>
      new ContentAddressedTrieEngine(store, 40, undefined, true),
  },
  {
    layout: "snapshot",
    create: (store: ObjectStore) =>
      new ImmutableSnapshotEngine(store, 40, undefined, true),
  },
];

const retentionDates = [
  {
    format: "negative offset",
    restoreUntil: "2026-12-01T00:00:00-10:00",
    purgeAfter: "2026-12-01T01:00:00-10:00",
  },
  {
    format: "positive offset",
    restoreUntil: "2026-12-01T20:00:00+10:00",
    purgeAfter: "2026-12-01T21:00:00+10:00",
  },
  {
    format: "UTC without fractional seconds",
    restoreUntil: "2026-12-01T10:00:00Z",
    purgeAfter: "2026-12-01T11:00:00Z",
  },
  {
    format: "canonical UTC",
    restoreUntil: "2026-12-01T10:00:00.000Z",
    purgeAfter: "2026-12-01T11:00:00.000Z",
  },
];

describe.each(retentionEngines)(
  "$layout imported retention instants",
  ({ layout, create }) => {
    it.each(retentionDates)(
      "honours $format deadlines without rewriting stored dates",
      async ({ restoreUntil, purgeAfter }) => {
        const directory = await mkdtemp(
          path.join(os.tmpdir(), `thimbledb-retention-instants-${layout}-`),
        );
        try {
          const engine = create(new LocalObjectStore(directory));
          const document = { id: "one", value: "retained" };
          const archive = await createArchiveCollection(
            "products",
            "collections/public--products.ndjson",
            [
              {
                id: document.id,
                __thimbleTombstone: {
                  deletedAt: "2026-11-01T10:00:00.000Z",
                  restoreUntil,
                  purgeAfter,
                },
                document,
              },
            ],
            true,
          );
          const records = await parseArchiveCollection(
            archive.manifest,
            archive.ndjson,
          );
          await engine.replaceStored("products", records);
          await expect(
            engine.purgeDeleted(
              "products",
              new Date("2026-12-01T02:00:00.000Z"),
            ),
          ).resolves.toBe(0);
          await engine.compact("products");
          await expect(engine.exportStored("products")).resolves.toEqual(records);
          await expect(
            engine.restore(
              "products",
              "one",
              new Date("2026-12-01T10:00:00.001Z"),
            ),
          ).resolves.toBeNull();
          await expect(
            engine.restore(
              "products",
              "one",
              new Date("2026-12-01T10:00:00.000Z"),
            ),
          ).resolves.toEqual(document);
          await engine.replaceStored("products", records);
          await expect(
            engine.purgeDeleted(
              "products",
              new Date("2026-12-01T10:59:59.999Z"),
            ),
          ).resolves.toBe(0);
          await expect(
            engine.purgeDeleted(
              "products",
              new Date("2026-12-01T11:00:00.000Z"),
            ),
          ).resolves.toBe(1);
          await engine.compact("products");
          await expect(engine.exportStored("products")).resolves.toEqual([]);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    it("does not restore or purge records with an unreadable stored deadline", async () => {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), `thimbledb-retention-invalid-${layout}-`),
      );
      try {
        const engine = create(new LocalObjectStore(directory));
        const records = [
          {
            id: "one",
            __thimbleTombstone: {
              deletedAt: "2026-11-01T10:00:00.000Z",
              restoreUntil: "invalid",
              purgeAfter: "invalid",
            },
            document: { id: "one", value: "retained" },
          },
        ];
        await engine.replaceStored("products", records);
        await expect(
          engine.restore(
            "products",
            "one",
            new Date("2026-12-01T02:00:00.000Z"),
          ),
        ).resolves.toBeNull();
        await expect(
          engine.purgeDeleted(
            "products",
            new Date("2026-12-01T02:00:00.000Z"),
          ),
        ).resolves.toBe(0);
        await engine.compact("products");
        await expect(engine.exportStored("products")).resolves.toEqual(records);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  },
);

async function engineFixture(label: string): Promise<{
  engine: ContentAddressedTrieEngine;
  cleanup(): Promise<void>;
}> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), `thimbledb-delete-${label}-`),
  );
  return {
    engine: new ContentAddressedTrieEngine(
      new PrefixObjectStore(
        new LocalObjectStore(directory),
        "scope",
      ),
    ),
    cleanup: () =>
      rm(directory, { recursive: true, force: true }),
  };
}
