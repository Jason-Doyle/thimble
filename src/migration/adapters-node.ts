import type { JsonDocument } from "../core.js";
import { isDenseArray } from "../shared-utils.js";
import { documentFromRecord } from "./adapters.js";

export type ExternalWriteMode = "create" | "replace" | "merge";

const utf8Encoder = new TextEncoder();
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

export async function recordsFromSqlite(options: {
  database: string;
  query: string;
  idField?: string;
}): Promise<JsonDocument[]> {
  const { database: filename, query, idField = "id" } = options;
  const { DatabaseSync } = await loadSqlite();
  const database = new DatabaseSync(filename, {
    open: true,
    readOnly: true,
  });
  try {
    return database
      .prepare(query)
      .all()
      .map((row, index) =>
        documentFromRecord(
          row,
          idField,
          `SQLite row ${index + 1}`,
        ),
      );
  } finally {
    database.close();
  }
}

export async function recordsToSqlite(options: {
  database: string;
  table: string;
  records: JsonDocument[];
  scopeId: string;
  collection: string;
  mode?: ExternalWriteMode;
}): Promise<void> {
  const { database: filename, table: tableName, scopeId, collection } = options;
  const mode = externalWriteMode(options.mode);
  assertUtf8(scopeId, "SQLite scope ID");
  assertUtf8(collection, "SQLite collection");
  const records = ownedExportRecords(options.records, "SQLite");
  const table = sqlIdentifier(tableName);
  const { DatabaseSync } = await loadSqlite();
  const database = new DatabaseSync(filename);
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS "${table}" (
        scope_id TEXT NOT NULL,
        collection_name TEXT NOT NULL,
        document_id TEXT NOT NULL,
        document_json TEXT NOT NULL,
        PRIMARY KEY (scope_id, collection_name, document_id)
      )
    `);
    database.exec("BEGIN IMMEDIATE");
    try {
      const count = database
        .prepare(
          `SELECT COUNT(*) AS count FROM "${table}" WHERE scope_id = ? AND collection_name = ?`,
        )
        .get(scopeId, collection);
      if (
        mode === "create" &&
        Number(count?.count ?? 0) > 0
      ) {
        throw new Error(
          "SQLite create export requires an empty target",
        );
      }
      if (mode === "replace") {
        database
          .prepare(
            `DELETE FROM "${table}" WHERE scope_id = ? AND collection_name = ?`,
          )
          .run(scopeId, collection);
      }
      const write = database.prepare(
        mode === "create"
          ? `
              INSERT INTO "${table}" (
                scope_id,
                collection_name,
                document_id,
                document_json
              ) VALUES (?, ?, ?, ?)
            `
          : `
              INSERT INTO "${table}" (
                scope_id,
                collection_name,
                document_id,
                document_json
              ) VALUES (?, ?, ?, ?)
              ON CONFLICT(scope_id, collection_name, document_id)
              DO UPDATE SET document_json = excluded.document_json
            `,
      );
      for (const record of records) {
        write.run(
          scopeId,
          collection,
          record.id,
          JSON.stringify(record),
        );
      }
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
      }
      throw error;
    }
  } finally {
    database.close();
  }
}

export async function recordsFromPostgres(options: {
  connectionString: string;
  query: string;
  idField?: string;
}): Promise<JsonDocument[]> {
  const { connectionString, query, idField = "id" } = options;
  return withPostgres(connectionString, async (client) => {
    const result = await client.query(query);
    return result.rows.map((row, index) =>
      documentFromRecord(
        row,
        idField,
        `PostgreSQL row ${index + 1}`,
      ),
    );
  });
}

export async function recordsToPostgres(options: {
  connectionString: string;
  table: string;
  records: JsonDocument[];
  scopeId: string;
  collection: string;
  mode?: ExternalWriteMode;
}): Promise<void> {
  const { connectionString, table: tableName, scopeId, collection } = options;
  const mode = externalWriteMode(options.mode);
  assertUtf8(scopeId, "PostgreSQL scope ID");
  assertUtf8(collection, "PostgreSQL collection");
  const records = ownedExportRecords(options.records, "PostgreSQL");
  const table = sqlIdentifier(tableName);
  await withPostgres(connectionString, async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${table}" (
        scope_id TEXT NOT NULL,
        collection_name TEXT NOT NULL,
        document_id TEXT NOT NULL,
        document_json JSONB NOT NULL,
        PRIMARY KEY (scope_id, collection_name, document_id)
      )
    `);
    await client.query("BEGIN");
    try {
      await client.query(
        `LOCK TABLE "${table}" IN SHARE ROW EXCLUSIVE MODE`,
      );
      const existing = await client.query(
        `SELECT COUNT(*)::int AS count FROM "${table}" WHERE scope_id = $1 AND collection_name = $2`,
        [scopeId, collection],
      );
      if (
        mode === "create" &&
        Number(existing.rows[0]?.count ?? 0) > 0
      ) {
        throw new Error(
          "PostgreSQL create export requires an empty target",
        );
      }
      if (mode === "replace") {
        await client.query(
          `DELETE FROM "${table}" WHERE scope_id = $1 AND collection_name = $2`,
          [scopeId, collection],
        );
      }
      for (const record of records) {
        await client.query(
          mode === "create"
            ? `
                INSERT INTO "${table}" (
                  scope_id,
                  collection_name,
                  document_id,
                  document_json
                ) VALUES ($1, $2, $3, $4::jsonb)
              `
            : `
                INSERT INTO "${table}" (
                  scope_id,
                  collection_name,
                  document_id,
                  document_json
                ) VALUES ($1, $2, $3, $4::jsonb)
                ON CONFLICT(scope_id, collection_name, document_id)
                DO UPDATE SET document_json = excluded.document_json
              `,
          [
            scopeId,
            collection,
            record.id,
            JSON.stringify(record),
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
      }
      throw error;
    }
  });
}

export async function recordsFromFirestore(options: {
  projectId?: string;
  collection: string;
  idField?: string;
}): Promise<JsonDocument[]> {
  const { projectId, collection, idField = "id" } = options;
  return withFirestore(projectId, async (firestore) => {
    const snapshot = await firestore.collection(collection).get();
    return snapshot.docs.map((document, index) =>
      documentFromRecord(
        { ...document.data(), [idField]: document.id },
        idField,
        `Firestore document ${index + 1}`,
      ),
    );
  });
}

export async function recordsToFirestore(options: {
  projectId?: string;
  collection: string;
  records: JsonDocument[];
  mode?: ExternalWriteMode;
}): Promise<void> {
  const { projectId, collection: name } = options;
  const mode = externalWriteMode(options.mode);
  const records = ownedExportRecords(options.records, "Firestore");
  const sizes: number[] = [];
  for (const record of records) {
    const { id } = record;
    if (
      id.length > 1_500 || unpairedSurrogate.test(id) ||
      id.includes("/") || id === "." || id === ".." ||
      /^__.*__$/.test(id) || utf8Encoder.encode(id).byteLength > 1_500
    ) {
      throw new Error("Firestore document ID must be a valid UTF-8 name of at most 1500 bytes, without slashes, dot-only or reserved names");
    }
    sizes.push(firestoreWriteSizeBound(record));
  }
  await withFirestore(projectId, async (firestore) => {
    const collection = firestore.collection(name);
    const writes: FirestoreBatch[] = [];
    let batch = firestore.batch();
    let count = 0;
    let bytes = 0;
    for (const [index, record] of records.entries()) {
      const size = sizes[index]!;
      // Leave headroom below the 10 MiB API request limit.
      if (count > 0 && (count === 500 || bytes + size > 8 * 1024 * 1024)) {
        writes.push(batch);
        batch = firestore.batch();
        count = bytes = 0;
      }
      const { id, ...data } = record;
      const reference = collection.doc(id);
      if (mode === "create") batch.create(reference, data);
      else batch.set(reference, data);
      count++;
      bytes += size;
    }
    if (count > 0) {
      writes.push(batch);
    }
    const existing = await collection.limit(1).get();
    if (mode === "create" && !existing.empty) {
      throw new Error("Firestore create export requires an empty target collection");
    }
    if (mode === "replace") {
      const snapshot = await collection.get();
      for (let offset = 0; offset < snapshot.docs.length; offset += 500) {
        const deletion = firestore.batch();
        snapshot.docs.slice(offset, offset + 500)
          .forEach((document) => deletion.delete(document.ref));
        await deletion.commit();
      }
    }
    for (const batch of writes) await batch.commit();
  });
}

function firestoreWriteSizeBound(record: JsonDocument): number {
  const pending: unknown[] = [record];
  let nodes = 0;
  while (pending.length > 0) {
    const value = pending.pop();
    nodes++;
    if (typeof value === "string") {
      if (unpairedSurrogate.test(value)) {
        throw new Error("Firestore strings must contain valid UTF-8");
      }
      if (utf8Encoder.encode(value).byteLength > 1024 * 1024 - 89) {
        throw new Error("Firestore string exceeds the maximum UTF-8 field value size");
      }
    } else if (Array.isArray(value)) {
      for (const child of value) {
        if (Array.isArray(child)) {
          throw new Error("Firestore arrays cannot directly contain arrays");
        }
        pending.push(child);
      }
    } else if (typeof value === "object" && value !== null) {
      for (const [field, child] of Object.entries(value)) {
        if (unpairedSurrogate.test(field)) {
          throw new Error("Firestore field names must contain valid UTF-8");
        }
        if (
          field.length === 0 || field.length > 1_500 || /^__.*__$/.test(field) ||
          utf8Encoder.encode(field).byteLength > 1_500
        ) {
          throw new Error("Firestore field names must be non-empty, at most 1500 UTF-8 bytes and must not be reserved names");
        }
        pending.push(child);
      }
    }
  }
  // Cover protobuf value/field framing plus a maximum 6 KiB document name.
  // Oversized single estimates get their own batch; backend document limits still apply.
  return utf8Encoder.encode(JSON.stringify(record)).byteLength + nodes * 32 + 6 * 1024 + 128;
}

function assertUtf8(value: string, label: string): void {
  if (typeof value !== "string" || unpairedSurrogate.test(value)) {
    throw new Error(`${label} must be a valid UTF-8 string`);
  }
}

function externalWriteMode(value: ExternalWriteMode | undefined): ExternalWriteMode {
  const mode = value === undefined ? "create" : value;
  if (mode !== "create" && mode !== "replace" && mode !== "merge") {
    throw new Error("External write mode must be create, replace or merge");
  }
  return mode;
}

function ownedExportRecords(records: JsonDocument[], adapter: string): JsonDocument[] {
  if (!isDenseArray(records)) {
    throw new Error(`${adapter} export requires a dense records array`);
  }
  for (let index = 0; index < records.length; index += 1) {
    validateExportRecord(records[index], adapter, index);
  }
  const owned = structuredClone(records);
  if (!isDenseArray(owned)) {
    throw new Error(`${adapter} export requires a dense records array`);
  }
  for (const [index, record] of owned.entries()) {
    validateExportRecord(record, adapter, index);
  }
  return owned;
}

function validateExportRecord(record: unknown, adapter: string, index: number): void {
  const id = typeof record === "object" && record !== null && !Array.isArray(record) && Object.hasOwn(record, "id")
    ? (record as { id?: unknown }).id : undefined;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`${adapter} document ID must be an own non-empty string`);
  }
  assertUtf8(id, `${adapter} document ID`);
  documentFromRecord(record, "id", `${adapter} record ${index + 1}`);
}

async function withPostgres<T>(
  connectionString: string,
  operation: (client: PostgresClient) => Promise<T>,
): Promise<T> {
  const { Client } = await loadPostgres();
  const client = new Client({ connectionString });
  let result: T;
  try {
    await client.connect();
    result = await operation(client);
  } catch (error) {
    try {
      await client.end();
    } catch {
    }
    throw error;
  }
  await client.end();
  return result;
}

async function withFirestore<T>(
  projectId: string | undefined,
  operation: (firestore: FirestoreClient) => Promise<T>,
): Promise<T> {
  const { Firestore } = await loadFirestore();
  const firestore = new Firestore(projectId ? { projectId } : {});
  let result: T;
  try {
    result = await operation(firestore);
  } catch (error) {
    try {
      await firestore.terminate();
    } catch {
    }
    throw error;
  }
  await firestore.terminate();
  return result;
}

async function loadPostgres(): Promise<{
  Client: new (options: {
    connectionString: string;
  }) => PostgresClient;
}> {
  try {
    const moduleName = "pg";
    return await import(moduleName);
  } catch (error) {
    if (isMissingPackage(error, "pg")) {
      throw new Error(
        'PostgreSQL migrations require "npm install pg"',
        { cause: error },
      );
    }
    throw error;
  }
}

async function loadSqlite(): Promise<{
  DatabaseSync: new (
    database: string,
    options?: {
      open?: boolean;
      readOnly?: boolean;
    },
  ) => {
    close(): void;
    exec(sql: string): void;
    prepare(sql: string): {
      all(...values: unknown[]): Array<Record<string, unknown>>;
      get(...values: unknown[]): Record<string, unknown> | undefined;
      run(...values: unknown[]): unknown;
    };
  };
}> {
  const moduleName = "node:sqlite";
  return import(moduleName);
}

async function loadFirestore(): Promise<{
  Firestore: new (options: { projectId?: string }) => FirestoreClient;
}> {
  try {
    const moduleName = "@google-cloud/firestore";
    return await import(moduleName);
  } catch (error) {
    if (isMissingPackage(error, "@google-cloud/firestore")) {
      throw new Error(
        'Firestore migrations require "npm install @google-cloud/firestore"',
        { cause: error },
      );
    }
    throw error;
  }
}

function isMissingPackage(
  error: unknown,
  packageName: string,
): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code =
    "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  return (
    ((code === "ERR_MODULE_NOT_FOUND" ||
      code === "MODULE_NOT_FOUND") &&
      error.message.includes(packageName)) ||
    error.message.includes(
      `Could not resolve "${packageName}" imported by`,
    )
  );
}

type FirestoreDocument = {
  id: string;
  ref: unknown;
  data(): Record<string, unknown>;
};

type PostgresClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
};

type FirestoreClient = {
  collection(name: string): FirestoreCollection;
  batch(): FirestoreBatch;
  terminate(): Promise<void>;
};

type FirestoreSnapshot = {
  docs: FirestoreDocument[];
  empty: boolean;
};

type FirestoreCollection = {
  get(): Promise<FirestoreSnapshot>;
  limit(count: number): {
    get(): Promise<FirestoreSnapshot>;
  };
  doc(id: string): unknown;
};

type FirestoreBatch = {
  create(
    reference: unknown,
    data: Record<string, unknown>,
  ): void;
  delete(reference: unknown): void;
  set(
    reference: unknown,
    data: Record<string, unknown>,
  ): void;
  commit(): Promise<unknown>;
};

function sqlIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) {
    throw new Error(`Invalid SQL identifier: ${value}`);
  }
  return value;
}
