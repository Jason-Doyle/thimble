import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonDocument } from "../src/core.js";
import {
  recordsFromFirestore,
  recordsToFirestore,
} from "../src/migration/adapters-node.js";

const state = vi.hoisted(() => ({
  records: new Map<string, Record<string, unknown>>(),
  events: [] as string[],
  created: 0,
  closed: 0,
  prepared: 0,
  rejectPreparationAt: 0,
  failure: new Error("SDK rejected the prepared write"),
  cleanupFailure: undefined as Error | undefined,
  beforeRead: undefined as (() => Promise<void>) | undefined,
  maxCommitBytes: 0,
  commitPayloads: [] as number[],
}));

vi.mock("@google-cloud/firestore", () => ({
  Firestore: class {
    constructor() { state.created++; }
    collection(name: string) {
      const snapshot = () => {
        const docs = [...state.records.entries()]
          .filter(([key]) => key.startsWith(`${name}/`) && key.split("/").length === 2)
          .map(([key, data]) => ({
            id: key.slice(name.length + 1),
            ref: { path: key },
            data: () => structuredClone(data),
          }));
        return { docs, empty: docs.length === 0 };
      };
      return {
        limit: () => ({ get: async () => { await state.beforeRead?.(); return snapshot(); } }),
        get: async () => { await state.beforeRead?.(); return snapshot(); },
        doc: (id: string) => ({ path: `${name}/${id}` }),
      };
    }
    batch() {
      const operations: Array<{ kind: string; path: string; data?: Record<string, unknown> }> = [];
      const write = (kind: string, reference: { path: string }, data: Record<string, unknown>) => {
        if (++state.prepared === state.rejectPreparationAt) throw state.failure;
        operations.push({ kind, path: reference.path, data });
      };
      return {
        create: (reference: { path: string }, data: Record<string, unknown>) => write("create", reference, data),
        set: (reference: { path: string }, data: Record<string, unknown>) => write("set", reference, data),
        delete: (reference: { path: string }) => operations.push({ kind: "delete", path: reference.path }),
        commit: async () => {
          const bytes = operations.reduce((total, operation) =>
            total + (operation.data ? Buffer.byteLength(JSON.stringify(operation.data)) : 0), 0);
          state.commitPayloads.push(bytes);
          if (state.maxCommitBytes && bytes > state.maxCommitBytes) {
            throw new Error("Provider request exceeds byte limit");
          }
          for (const operation of operations) {
            state.events.push(`${operation.kind}:${operation.path}`);
            if (operation.kind === "delete") state.records.delete(operation.path);
            else state.records.set(operation.path, structuredClone(operation.data!));
          }
        },
      };
    }
    async terminate() {
      state.closed++;
      if (state.cleanupFailure) throw state.cleanupFailure;
    }
  },
}));

beforeEach(() => {
  state.records.clear();
  state.records.set("target/existing", { value: "kept" });
  state.events.length = 0;
  state.created = state.closed = state.prepared = state.rejectPreparationAt = 0;
  state.beforeRead = undefined;
  state.cleanupFailure = undefined;
  state.maxCommitBytes = 0;
  state.commitPayloads.length = 0;
});

describe("Firestore migration preflight", () => {
  it.each([
    { label: "slash", id: "folder/note" },
    { label: "nested document path", id: "folder/child/note" },
    { label: "single dot", id: "." },
    { label: "double dot", id: ".." },
    { label: "reserved name", id: "__name__" },
    { label: "empty", id: "" },
    { label: "overlong UTF-8", id: "\u00e9".repeat(751) },
    { label: "unpaired surrogate", id: "\ud800" },
  ])("rejects a $label ID before opening or modifying the target", async ({ id }) => {
    await expect(recordsToFirestore({
      projectId: "test-project", collection: "target", mode: "replace",
      records: [{ id: "valid", value: 1 }, { id, value: 2 }],
    })).rejects.toThrow(/Firestore document ID/);
    expect(state.created).toBe(0);
    expect(state.events).toEqual([]);
    expect([...state.records]).toEqual([["target/existing", { value: "kept" }]]);
  });

  it.each(["create", "merge", "replace"] as const)("preserves valid %s exports and closes its own client", async (mode) => {
    if (mode === "create") state.records.clear();
    const id = "\u00e9".repeat(750);
    await recordsToFirestore({
      projectId: "test-project", collection: "target", mode,
      records: [{ id, value: "written" }],
    });
    expect(state.records.get(`target/${id}`)).toEqual({ value: "written" });
    expect(state.records.has("target/existing")).toBe(mode === "merge");
    expect(state.closed).toBe(1);
  });

  it("prepares every SDK write before deleting any existing target document", async () => {
    state.rejectPreparationAt = 2;
    await expect(recordsToFirestore({
      collection: "target", mode: "replace", records: [{ id: "one" }, { id: "two" }],
    })).rejects.toBe(state.failure);
    expect(state.events).toEqual([]);
    expect([...state.records]).toEqual([["target/existing", { value: "kept" }]]);
    expect(state.closed).toBe(1);
  });

  it("rejects an unknown export mode before opening the client", async () => {
    await expect(recordsToFirestore({
      collection: "target", mode: "creat" as "create", records: [{ id: "existing", value: "wrong" }],
    })).rejects.toThrow("write mode");
    expect(state.created).toBe(0);
    expect([...state.records]).toEqual([["target/existing", { value: "kept" }]]);
  });

  it("preserves an SDK operation failure if client cleanup also fails", async () => {
    state.rejectPreparationAt = 1;
    state.cleanupFailure = new Error("Cleanup failure");
    await expect(recordsToFirestore({
      collection: "target", mode: "replace", records: [{ id: "one" }],
    })).rejects.toBe(state.failure);
    expect(state.closed).toBe(1);
    expect(state.events).toEqual([]);
  });

  it("preserves well-formed supplementary and leading-BOM document IDs", async () => {
    const records = [{ id: "\ud83d\ude00", value: 1 }, { id: "\ufeffname", value: 2 }];
    await recordsToFirestore({ collection: "target", mode: "replace", records });
    expect([...state.records]).toEqual(records.map(({ id, ...data }) => [`target/${id}`, data]));
  });

  it("rejects nested host objects before a snapshot can turn them into plain maps", async () => {
    class NativeValue { seconds = 1; }
    await expect(recordsToFirestore({
      collection: "target", mode: "replace",
      records: [{ id: "one", value: new NativeValue() } as unknown as JsonDocument],
    })).rejects.toThrow("plain JSON object");
    expect(state.created).toBe(0);
    expect(state.events).toEqual([]);
  });

  it.each([
    { label: "string value", record: { id: "one", value: "\ud800" } },
    { label: "field name", record: { id: "one", ["\ud800"]: "value" } },
  ])("rejects an unpaired surrogate in a $label before opening the client", async ({ record }) => {
    await expect(recordsToFirestore({
      collection: "target", mode: "replace", records: [record],
    })).rejects.toThrow("valid UTF-8");
    expect(state.created).toBe(0);
    expect([...state.records]).toEqual([["target/existing", { value: "kept" }]]);
  });

  it.each([
    { label: "empty", field: "" },
    { label: "reserved", field: "__name__" },
    { label: "overlong UTF-8", field: "\u00e9".repeat(751) },
  ])("rejects a $label field name before opening the client", async ({ field }) => {
    await expect(recordsToFirestore({
      collection: "target", mode: "replace", records: [{ id: "one", nested: { [field]: "value" } }],
    })).rejects.toThrow("Firestore field name");
    expect(state.created).toBe(0);
    expect(state.events).toEqual([]);
  });

  it.each([
    { label: "directly nested arrays", value: [[1]], error: "Firestore array" },
    { label: "overlong string value", value: "x".repeat(1024 * 1024 - 88), error: "Firestore string" },
  ])("rejects $label before opening the client", async ({ value, error }) => {
    await expect(recordsToFirestore({
      collection: "target", mode: "replace", records: [{ id: "one", value }],
    })).rejects.toThrow(error);
    expect(state.created).toBe(0);
    expect(state.events).toEqual([]);
  });

  it("splits valid large documents before the provider's request byte limit", async () => {
    state.maxCommitBytes = 10 * 1024 * 1024;
    const records = Array.from({ length: 22 }, (_, index) => ({
      id: `record-${index}`, value: "x".repeat(512 * 1024),
    }));
    await recordsToFirestore({ collection: "target", mode: "replace", records });
    expect(state.records.size).toBe(records.length);
    expect(state.commitPayloads.filter((bytes) => bytes > 0).length).toBeGreaterThan(1);
    expect(state.commitPayloads.every((bytes) => bytes <= state.maxCommitBytes)).toBe(true);
    expect(state.records.get("target/record-21")).toEqual({ value: records[21]!.value });
  });

  it("owns admitted records while the target read is pending", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    state.beforeRead = async () => { enter(); await gate; };
    const document = { id: "one", nested: { value: "before" } };
    const records: JsonDocument[] = [document];
    const pending = recordsToFirestore({ collection: "target", mode: "replace", records });
    const settled = Promise.allSettled([pending]);
    try {
      await entered;
      document.id = "folder/child/note";
      document.nested.value = "after";
      records.push({ id: "later" });
      release();
      await pending;
      expect([...state.records]).toEqual([["target/one", { nested: { value: "before" } }]]);
    } finally { release(); await settled; }
  });

  it("closes the importer after successful conversion", async () => {
    await expect(recordsFromFirestore({ collection: "target" })).resolves.toEqual([
      { id: "existing", value: "kept" },
    ]);
    expect(state.closed).toBe(1);
  });

  it("closes the importer when a document cannot be converted to JSON", async () => {
    state.records.set("target/existing", { value: new Date() });
    await expect(recordsFromFirestore({ collection: "target" })).rejects.toThrow("plain JSON object");
    expect(state.closed).toBe(1);
  });
});
