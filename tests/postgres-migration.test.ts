import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordsFromPostgres,
  recordsToPostgres,
} from "../src/migration/adapters-node.js";

const state = vi.hoisted(() => ({
  records: new Map<string, Record<string, unknown>>(),
  connections: [] as string[],
  closed: 0,
  connectFailure: undefined as Error | undefined,
  closeFailure: undefined as Error | undefined,
  insertFailure: undefined as Error | undefined,
  rollbackFailure: undefined as Error | undefined,
}));

vi.mock("pg", () => ({
  Client: class {
    constructor(options: { connectionString: string }) { state.connections.push(options.connectionString); }
    async connect() { if (state.connectFailure) throw state.connectFailure; }
    async end() {
      state.closed++;
      if (state.closeFailure) throw state.closeFailure;
    }
    async query(sql: string, values: unknown[] = []) {
      if (sql === "ROLLBACK" && state.rollbackFailure) throw state.rollbackFailure;
      if (/^\s*INSERT/.test(sql) && state.insertFailure) throw state.insertFailure;
      const [scope, collection, id, json] = values;
      const prefix = `${scope}/${collection}/`;
      if (/SELECT COUNT/.test(sql)) {
        return { rows: [{ count: [...state.records.keys()].filter((key) => key.startsWith(prefix)).length }] };
      }
      if (/^\s*DELETE/.test(sql)) {
        for (const key of state.records.keys()) if (key.startsWith(prefix)) state.records.delete(key);
      } else if (/^\s*INSERT/.test(sql)) {
        state.records.set(`${prefix}${id}`, JSON.parse(String(json)));
      }
      return { rows: [] };
    }
  },
}));

beforeEach(() => {
  state.records.clear();
  state.records.set("target/notes/old", { id: "old" });
  state.records.set("other/notes/kept", { id: "kept" });
  state.connections.length = 0;
  state.closed = 0;
  state.connectFailure = state.closeFailure = undefined;
  state.insertFailure = state.rollbackFailure = undefined;
});

describe("PostgreSQL migration boundaries", () => {
  it("rejects unknown export modes before opening a client", async () => {
    await expect(recordsToPostgres({
      connectionString: "postgres://test", table: "documents", scopeId: "target", collection: "notes",
      mode: "creat" as "create", records: [{ id: "one" }],
    })).rejects.toThrow("write mode");
    expect(state.connections).toEqual([]);
  });

  it.each(["read", "write"] as const)("closes an owned client after %s connection failure", async (operation) => {
    const failure = new Error("Connection failed");
    state.connectFailure = failure;
    const pending = operation === "read"
      ? recordsFromPostgres({ connectionString: "postgres://test", query: "SELECT 1" })
      : recordsToPostgres({
        connectionString: "postgres://test", table: "documents", scopeId: "target",
        collection: "notes", records: [{ id: "one" }],
      });
    await expect(pending).rejects.toBe(failure);
    expect(state.closed).toBe(1);
  });

  it("owns export records, connection and scope before asynchronous driver loading", async () => {
    const document = { id: "one", value: "before" };
    const options = {
      connectionString: "postgres://original", table: "documents", scopeId: "target",
      collection: "notes", mode: "replace" as const, records: [document],
    };
    const pending = recordsToPostgres(options);
    options.scopeId = "other";
    options.connectionString = "postgres://changed";
    document.value = "after";
    await pending;
    expect(state.connections).toEqual(["postgres://original"]);
    expect([...state.records]).toEqual([
      ["other/notes/kept", { id: "kept" }],
      ["target/notes/one", { id: "one", value: "before" }],
    ]);
  });

  it("keeps the connection failure if cleanup also fails", async () => {
    state.connectFailure = new Error("Connection failed");
    state.closeFailure = new Error("Close failed");
    await expect(recordsFromPostgres({
      connectionString: "postgres://test", query: "SELECT 1",
    })).rejects.toBe(state.connectFailure);
    expect(state.closed).toBe(1);
  });

  it("preserves the write failure when rollback also fails", async () => {
    state.insertFailure = new Error("Write failed");
    state.rollbackFailure = new Error("Rollback failed");
    await expect(recordsToPostgres({
      connectionString: "postgres://test", table: "documents", scopeId: "target",
      collection: "notes", records: [{ id: "one" }], mode: "merge",
    })).rejects.toBe(state.insertFailure);
    expect(state.closed).toBe(1);
  });
});
