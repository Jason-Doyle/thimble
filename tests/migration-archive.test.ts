import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createArchiveCollection,
  createArchiveManifest,
  parseArchiveCollection,
  parseArchiveManifest,
  serializeArchiveManifest,
} from "../src/migration/archive.js";

describe("logical migration archive", () => {
  it("serializes documents deterministically with checksums", async () => {
    const archive = await createArchiveCollection(
      "notes",
      "collections/public--notes.ndjson",
      [
        {
          id: "note-2",
          title: "Second",
        },
        {
          id: "note-1",
          title: "First",
        },
      ],
      false,
    );

    expect(archive.ndjson).toBe(
      '{"id":"note-1","title":"First"}\n' +
        '{"id":"note-2","title":"Second"}\n',
    );
    await expect(
      parseArchiveCollection(
        archive.manifest,
        archive.ndjson,
      ),
    ).resolves.toHaveLength(2);
    await expect(
      parseArchiveCollection(
        archive.manifest,
        `${archive.ndjson} `,
      ),
    ).rejects.toThrow("checksum");
  });

  it("round-trips a versioned manifest", () => {
    const manifest = createArchiveManifest({
      packageVersion: "2.1.0",
      createdAt: new Date("2026-09-24T00:00:00.000Z"),
      scopes: [
        {
          scopeId: "public",
          collections: [
            {
              name: "notes",
              file: "collections/public--notes.ndjson",
              records: 1,
              sha256:
                "a".repeat(64),
              includesDeleted: false,
            },
          ],
        },
      ],
    });

    expect(
      parseArchiveManifest(
        JSON.parse(serializeArchiveManifest(manifest)),
      ),
    ).toEqual(manifest);
  });

  it.each([
    "../notes.ndjson",
    "collections/../notes.ndjson",
    "collections\\notes.ndjson",
  ])("rejects unsafe archive path %s", (file) => {
    expect(() =>
      parseArchiveManifest({
        format: "thimbledb-logical-archive",
        version: 1,
        createdAt: new Date().toISOString(),
        encryption: "none",
        source: {
          type: "thimbledb",
          packageVersion: "2.1.0",
        },
        scopes: [
          {
            scopeId: "public",
            collections: [
              {
                name: "notes",
                file,
                records: 0,
                sha256: "0".repeat(64),
                includesDeleted: false,
              },
            ],
          },
        ],
      }),
    ).toThrow("Archive collection is malformed");
  });

  it("rejects malformed retained tombstones", async () => {
    const archive = await createArchiveCollection(
      "notes",
      "collections/public--notes.ndjson",
      [
        {
          id: "note-1",
          __thimbleTombstone: {
            deletedAt: "invalid",
            restoreUntil: "2026-09-25T00:00:00.000Z",
            purgeAfter: "2026-10-02T00:00:00.000Z",
          },
          document: {
            id: "note-1",
            title: "Deleted",
          },
        },
      ],
      true,
    );

    await expect(
      parseArchiveCollection(
        archive.manifest,
        archive.ndjson,
      ),
    ).rejects.toThrow("invalid retention dates");
  });

  it("rejects a tombstone whose retained payload is another tombstone", async () => {
    const dates = {
      deletedAt: "2026-09-24T00:00:00.000Z",
      restoreUntil: "2026-09-25T00:00:00.000Z",
      purgeAfter: "2026-10-02T00:00:00.000Z",
    };
    const archive = await createArchiveCollection(
      "notes", "collections/public--notes.ndjson",
      [{
        id: "note-1", __thimbleTombstone: dates,
        document: {
          id: "note-1", __thimbleTombstone: dates,
          document: { id: "note-1", title: "Hidden after restore" },
        },
      }], true,
    );
    await expect(parseArchiveCollection(archive.manifest, archive.ndjson))
      .rejects.toThrow("is malformed");
  });

  it("rejects overflowing archive numbers without rejecting finite values or numeric text", async () => {
    const archive = await createArchiveCollection(
      "notes", "collections/public--notes.ndjson",
      [{ id: "note-1", value: 1e300, text: "1e400" }], false,
    );
    const ndjson = '{"id":"note-1","value":{"nested":[1e400]}}\n';
    await expect(parseArchiveCollection({
      ...archive.manifest,
      sha256: createHash("sha256").update(ndjson).digest("hex"),
    }, ndjson)).rejects.toThrow("non-finite number");
    await expect(parseArchiveCollection(archive.manifest, archive.ndjson))
      .resolves.toEqual([{ id: "note-1", value: 1e300, text: "1e400" }]);
  });

  it("does not produce invalid NDJSON from a sparse payload array", async () => {
    await expect(createArchiveCollection(
      "notes", "collections/public--notes.ndjson",
      [{ id: "sparse", values: new Array(2) }], false,
    )).rejects.toThrow("Unsupported JSON value");
  });
});
