import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  recordsFromCsv,
  recordsFromJson,
  recordsFromLowdb,
  recordsToCsv,
  recordsToJson,
} from "../src/migration/adapters.js";
import {
  recordsFromFirestore,
  recordsFromPostgres,
  recordsFromSqlite,
  recordsToSqlite,
} from "../src/migration/adapters-node.js";
import { runMigrationCommand } from "../src/migration/node.js";

describe("migration adapters", () => {
  it("converts JSON, lowdb, and CSV records", () => {
    const records = recordsFromJson([
      { id: 1, title: "First" },
      { id: 2, title: "Second" },
    ]);
    expect(records.map((record) => record.id)).toEqual(["1", "2"]);
    expect(
      recordsFromLowdb({ data: { notes: records } }, "data.notes"),
    ).toEqual(records);

    const csv = recordsToCsv(records);
    expect(recordsFromCsv(csv)).toEqual(records);
    expect(JSON.parse(recordsToJson(records))).toEqual(records);
  });

  it.each(["constructor", "__proto__"])(
    "exports blank cells for a missing own %s field",
    (field) => {
      const records = JSON.parse(
        `[{"id":"one","${field}":"kept"},{"id":"two"}]`,
      );
      const roundTrip = recordsFromCsv(recordsToCsv(records));
      expect(roundTrip[0]![field]).toBe("kept");
      expect(roundTrip[1]![field]).toBe("");
    },
  );

  it.each(["\n", "\r\n", ""])(
    "preserves a quoted trailing carriage return with record ending %j",
    (ending) => {
      const csv = `id,text${ending || "\n"}row,"value\r"${ending}`;
      expect(recordsFromCsv(csv)).toEqual([
        { id: "row", text: "value\r" },
      ]);
    },
  );

  it("preserves carriage returns in document IDs through its own CSV writer", () => {
    const records = [{ id: "row\r" }];
    expect(recordsFromCsv(recordsToCsv(records))).toEqual(records);
  });

  it("does not include CRLF record delimiters in unquoted or quoted values", () => {
    expect(
      recordsFromCsv('id,title\r\none,plain\r\ntwo,"quoted"\r\n'),
    ).toEqual([
      { id: "one", title: "plain" },
      { id: "two", title: "quoted" },
    ]);
  });

  it("round-trips the lossless SQLite document table", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "thimbledb-sqlite-"),
    );
    const database = path.join(directory, "notes.sqlite");
    try {
      await recordsToSqlite({
        database,
        table: "documents",
        scopeId: "user:1",
        collection: "notes",
        records: [
          {
            id: "note-1",
            title: "SQLite",
          },
        ],
      });
      const records = await recordsFromSqlite({
        database,
        query: `
          SELECT
            document_id AS id,
            json_extract(document_json, '$.title') AS title
          FROM documents
        `,
      });
      expect(records).toEqual([
        {
          id: "note-1",
          title: "SQLite",
        },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("ingests JSON and emits lowdb through the archive", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "thimbledb-adapter-cli-"),
    );
    const input = path.join(directory, "notes.json");
    const archive = path.join(directory, "archive");
    const output = path.join(directory, "lowdb.json");
    try {
      await writeFile(
        input,
        JSON.stringify([
          { id: "note-1", title: "Imported" },
        ]),
      );
      await runMigrationCommand(
        "ingest",
        [
          "--from",
          "json",
          "--input",
          input,
          "--scope",
          "public",
          "--collection",
          "notes",
          "--out",
          archive,
        ],
        "2.1.0",
      );
      await runMigrationCommand(
        "emit",
        [
          "--to",
          "lowdb",
          "--archive",
          archive,
          "--scope",
          "public",
          "--collection",
          "notes",
          "--path",
          "data.notes",
          "--out",
          output,
        ],
        "2.1.0",
      );
      expect(
        JSON.parse(await readFile(output, "utf8")),
      ).toEqual({
        data: {
          notes: [
            {
              id: "note-1",
              title: "Imported",
            },
          ],
        },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports missing optional cloud adapters", async () => {
    await expect(
      recordsFromPostgres({
        connectionString: "postgres://unused",
        query: "SELECT 1",
      }),
    ).rejects.toThrow('npm install pg');
    await expect(
      recordsFromFirestore({
        collection: "notes",
      }),
    ).rejects.toThrow("npm install @google-cloud/firestore");
  });

  it("rejects values that cannot round-trip as JSON", () => {
    expect(() =>
      recordsFromJson([
        {
          id: "note-1",
          score: Number.POSITIVE_INFINITY,
        },
      ]),
    ).toThrow("non-finite number");

    expect(() =>
      recordsFromJson([
        {
          id: "note-1",
          createdAt: new Date(),
        },
      ]),
    ).toThrow("plain JSON object");

    expect(() =>
      recordsFromJson(
        [
          {
            sourceId: "source-1",
            id: "different",
          },
        ],
        { idField: "sourceId" },
      ),
    ).toThrow("conflicts with sourceId");
  });

  it.each([
    { label: "record list", value: () => new Array(1) },
    { label: "nested array", value: () => [{ id: "one", values: new Array(1) }] },
    { label: "inherited array element", value: () => {
      const values = new Array(1);
      Object.setPrototypeOf(values, Object.assign(Object.create(Array.prototype), { 0: "inherited" }));
      return [{ id: "one", values }];
    } },
  ])("rejects a sparse $label instead of exporting null or inherited values", ({ value }) => {
    expect(() => recordsFromJson(value())).toThrow("sparse array");
  });

  it("rejects an unknown SQLite write mode without changing the target", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-sqlite-mode-"));
    const database = path.join(directory, "data.sqlite");
    const options = { database, table: "documents", scopeId: "scope", collection: "notes" };
    try {
      await recordsToSqlite({ ...options, records: [{ id: "one", value: "kept" }] });
      const result = await Promise.allSettled([recordsToSqlite({
        ...options, mode: "creat" as "create", records: [{ id: "one", value: "wrong" }],
      })]);
      const current = await recordsFromSqlite({
        database, query: "SELECT document_id AS id, json_extract(document_json, '$.value') AS value FROM documents",
      });
      expect({ result, current }).toMatchObject({
        result: [{ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("write mode") }) }],
        current: [{ id: "one", value: "kept" }],
      });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("owns SQLite export records and target scope before loading the driver", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-sqlite-input-"));
    const database = path.join(directory, "data.sqlite");
    const common = { database, table: "documents", collection: "notes" };
    try {
      await recordsToSqlite({ ...common, scopeId: "target", records: [{ id: "old" }] });
      await recordsToSqlite({ ...common, scopeId: "other", records: [{ id: "kept" }] });
      const document = { id: "one", value: "before" };
      const options = { ...common, scopeId: "target", mode: "replace" as const, records: [document] };
      const pending = recordsToSqlite(options);
      options.scopeId = "other";
      document.value = "after";
      await pending;
      const current = await recordsFromSqlite({
        database,
        query: "SELECT scope_id || '/' || document_id AS id, json_extract(document_json, '$.value') AS value FROM documents ORDER BY id",
      });
      expect(current).toEqual([{ id: "other/kept", value: null }, { id: "target/one", value: "before" }]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("preserves the SQLite failure when a trigger already rolled back the transaction", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-sqlite-rollback-"));
    const database = path.join(directory, "data.sqlite");
    const options = { database, table: "documents", scopeId: "scope", collection: "notes" };
    try {
      await recordsToSqlite({ ...options, records: [{ id: "existing", value: "kept" }] });
      const moduleName = "node:sqlite";
      const { DatabaseSync } = await import(moduleName);
      const connection = new DatabaseSync(database);
      try {
        connection.exec(`CREATE TRIGGER reject_bad BEFORE INSERT ON documents
          WHEN NEW.document_id = 'bad' BEGIN SELECT RAISE(ROLLBACK, 'intentional rejection'); END;`);
      } finally { connection.close(); }
      await expect(recordsToSqlite({
        ...options, mode: "replace", records: [{ id: "bad" }],
      })).rejects.toThrow("intentional rejection");
      await expect(recordsFromSqlite({
        database, query: "SELECT document_id AS id FROM documents",
      })).resolves.toEqual([{ id: "existing" }]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("captures the SQLite import database before loading the driver", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-sqlite-read-input-"));
    const target = path.join(directory, "target.sqlite");
    const other = path.join(directory, "other.sqlite");
    try {
      for (const [database, id] of [[target, "target"], [other, "other"]]) {
        await recordsToSqlite({
          database: database!, table: "documents", scopeId: "scope", collection: "notes", records: [{ id: id! }],
        });
      }
      const options = { database: target, query: "SELECT document_id AS id FROM documents" };
      const pending = recordsFromSqlite(options);
      options.database = other;
      await expect(pending).resolves.toEqual([{ id: "target" }]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it.each(["record ID", "scope ID", "collection"] as const)(
    "rejects an unpaired surrogate in a SQLite %s before modifying the target",
    async (field) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-sqlite-utf8-"));
      const database = path.join(directory, "data.sqlite");
      try {
        const options = { database, table: "documents", scopeId: "scope", collection: "notes" };
        await recordsToSqlite({ ...options, records: [{ id: "existing" }] });
        const invalid = {
          ...options, mode: "replace" as const,
          scopeId: field === "scope ID" ? "\ud800" : options.scopeId,
          collection: field === "collection" ? "\ud800" : options.collection,
          records: [{ id: field === "record ID" ? "\ud800" : "one" }],
        };
        await expect(recordsToSqlite(invalid)).rejects.toThrow("UTF-8");
        await expect(recordsFromSqlite({
          database, query: "SELECT document_id AS id FROM documents",
        })).resolves.toEqual([{ id: "existing" }]);
      } finally { await rm(directory, { recursive: true, force: true }); }
    },
  );
});
