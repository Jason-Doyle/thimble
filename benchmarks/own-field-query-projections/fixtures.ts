import type {
  CollectionClient,
  JsonDocument,
  JsonValue,
  SecondaryIndexPage,
  ThimbleClient,
  ThimbleQuery,
} from "../../src/index.js";

export type PublicApi = typeof import("../../src/index.js");
export type Spec = {
  family: "query" | "projection";
  recipe: string;
  field: string;
  availability: "absent" | "mixed" | "present";
  payload: "ascii" | "multibyte";
  replicate: number;
};

export const queryFields = ["__proto__", "constructor", "toString", "valueOf", "title", "_custom"];
export const projectionFields = ["toString", "valueOf", "hasOwnProperty", "toLocaleString", "title", "_custom"];
export const queryRecipes = ["eq-object", "ne-object", "in-object", "and-not", "order-asc", "order-desc"];
export const projectionRecipes = ["collection-projection", "browser-point-projection", "browser-scan-projection", "covering-build-roundtrip", "covering-update", "covered-browser-projection"];
export const availability = ["absent", "mixed", "present"] as const;
export const payloads = ["ascii", "multibyte"] as const;

export function caseId(spec: Spec): string {
  return [spec.family, spec.recipe, spec.field, spec.availability, spec.payload, spec.replicate].join("/");
}

export function allSpecs(): Spec[] {
  const result: Spec[] = [];
  for (const family of ["query", "projection"] as const) {
    for (const recipe of family === "query" ? queryRecipes : projectionRecipes) {
      for (const field of family === "query" ? queryFields : projectionFields) {
        for (const presence of availability) for (const payload of payloads) {
          for (let replicate = 0; replicate < 3; replicate += 1) {
            result.push({ family, recipe, field, availability: presence, payload, replicate });
          }
        }
      }
    }
  }
  return result;
}

export function nativeSpecs(): Spec[] {
  return allSpecs().filter((spec) =>
    spec.availability === "mixed" && spec.payload === "multibyte" && spec.replicate === 0 &&
    (spec.family === "query"
      ? ["__proto__", "toString", "title"]
      : ["toString", "hasOwnProperty", "title"]).includes(spec.field),
  );
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export function inputDocuments(spec: Spec): JsonDocument[] {
  const label = spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea";
  const ids = [["c", "a", "d", "b"], ["d", "c", "b", "a"], ["b", "d", "a", "c"]][spec.replicate]!;
  return ids.map((id) => {
    const present = spec.availability === "present" ||
      (spec.availability === "mixed" && (id === "a" || id === "c"));
    return copy(Object.fromEntries([
      ["id", id], ["status", "ready"],
      ...(present ? [[spec.field, id === "a" || id === "d" ? {} : { label }]] : []),
    ])) as JsonDocument;
  });
}

export function inputQuery(spec: Spec): ThimbleQuery<JsonDocument> {
  const label = spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea";
  if (spec.recipe === "browser-point-projection") {
    return { version: 1, where: { field: "id", operator: "eq", value: "b" } };
  }
  if (spec.family === "projection") {
    return { version: 1, where: { field: "status", operator: "eq", value: "ready" } };
  }
  if (spec.recipe.startsWith("order-")) {
    return { version: 1, orderBy: [{ field: spec.field, direction: spec.recipe === "order-asc" ? "asc" : "desc" }] };
  }
  const comparison = { field: spec.field, operator: "eq", value: {} } as const;
  if (spec.recipe === "and-not") {
    return { version: 1, where: { and: [{ field: "status", operator: "eq", value: "ready" }, { not: comparison }] } };
  }
  return {
    version: 1,
    where: spec.recipe === "in-object"
      ? { field: spec.field, operator: "in", value: [{}, { label }] }
      : { ...comparison, operator: spec.recipe === "ne-object" ? "ne" : "eq" },
  };
}

function fieldValue(document: JsonDocument, field: string): JsonValue | undefined {
  return Object.getOwnPropertyDescriptor(document, field)?.value as JsonValue | undefined;
}

export function reference(spec: Spec, documents = inputDocuments(spec)): unknown {
  let selected = [...documents];
  if (spec.family === "query") {
    if (spec.recipe.startsWith("order-")) {
      const direction = spec.recipe === "order-asc" ? 1 : -1;
      selected.sort((left, right) => {
        const a = fieldValue(left, spec.field);
        const b = fieldValue(right, spec.field);
        const comparison = a === undefined
          ? (b === undefined ? 0 : 1)
          : b === undefined ? -1 : JSON.stringify(a).localeCompare(JSON.stringify(b));
        return direction * comparison || left.id.localeCompare(right.id);
      });
    } else {
      selected = selected.filter((document) => {
        const value = fieldValue(document, spec.field);
        const empty = value !== undefined && JSON.stringify(value) === "{}";
        if (spec.recipe === "eq-object") return empty;
        if (spec.recipe === "in-object") return value !== undefined;
        return !empty;
      }).sort((a, b) => a.id.localeCompare(b.id));
    }
    return { documents: copy(selected), plan: "scan", indexName: null, scannedDocuments: 4 };
  }
  selected.sort((a, b) => a.id.localeCompare(b.id));
  if (spec.recipe === "browser-point-projection") selected = selected.filter((document) => document.id === "b");
  const covering = ["covering-build-roundtrip", "covering-update"].includes(spec.recipe);
  const projected = selected.map((document) => Object.fromEntries([
    ["id", document.id],
    ...(covering ? [["status", "ready"]] : []),
    ...(fieldValue(document, spec.field) === undefined ? [] : [[spec.field, copy(fieldValue(document, spec.field))]]),
  ]));
  if (covering) {
    const page = {
      version: 1,
      definition: { name: "by-status", fields: ["status"], mode: "equality", include: [spec.field] },
      entries: [{ values: ["ready"], ids: ["a", "b", "c", "d"] }],
      projections: Object.fromEntries(projected.map((document) => [document.id, document])),
    };
    return { documents: projected, page };
  }
  const point = spec.recipe === "browser-point-projection";
  const indexed = spec.recipe === "covered-browser-projection";
  return { documents: projected, plan: point ? "point" : indexed ? "index" : "scan", indexName: indexed ? "by-status" : null, scannedDocuments: point ? 1 : 4 };
}

type ErrorRecord = { name: string; message: string };
function errorRecord(error: unknown): ErrorRecord {
  return error instanceof Error || error instanceof DOMException
    ? { name: error.name, message: error.message }
    : { name: typeof error, message: String(error) };
}

function tagged(value: unknown): unknown {
  if (typeof value === "function") return { type: "function", name: value.name };
  if (value === undefined) return { type: "undefined" };
  return { type: "json", value: copy(value) };
}

function snapshotClient(
  api: PublicApi,
  spec: Spec,
  documents: JsonDocument[],
  calls: unknown[],
  index?: SecondaryIndexPage,
): ThimbleClient {
  const hash = "d".repeat(64);
  const indexHash = "e".repeat(64);
  const snapshot = { documents: Object.fromEntries(documents.map((document) => [document.id, document])) };
  const indexBytes = index ? api.encodeSecondaryIndexPage(index).byteLength : 0;
  const head = {
    revision: 1, snapshotHash: hash, records: documents.length, tombstones: 0,
    decodedBytes: new TextEncoder().encode(JSON.stringify(snapshot)).byteLength,
    ...(index ? { indexes: { "by-status": { hash: indexHash, entries: index.entries.length, decodedBytes: indexBytes } } } : {}),
  };
  const objects = new Map<string, JsonValue>([
    [api.snapshotHeadKey("notes"), head],
    [api.snapshotPageKey("notes", hash), snapshot as unknown as JsonValue],
    ...(index ? [[api.snapshotIndexKey("notes", "by-status", indexHash), index as unknown as JsonValue] as [string, JsonValue]] : []),
  ]);
  return new api.ThimbleClient({
    reader: { async get(key, ifNoneMatch) {
      if (index && key === api.snapshotPageKey("notes", hash)) throw new Error("Covered query read the snapshot data page");
      const value = objects.get(key);
      if (!value) throw new Error(`Unexpected fixture read: ${key}`);
      const response = { status: "found" as const, key, etag: `p18:${key}`, value: copy(value), bytes: new TextEncoder().encode(JSON.stringify(value)).byteLength };
      calls.push({ kind: "remote", key, ifNoneMatch: ifNoneMatch ?? null, response: copy(response) });
      return response;
    } },
    cache: new api.TieredObjectCache(new api.MemoryObjectCache(), {
      async get() { return null; }, async set() {}, async delete() {}, async clear() {}, async destroy() {},
    }),
    headTtlMs: 30_000,
    collectionLayouts: { notes: "snapshot" },
    collectionIndexes: index ? { notes: [index.definition] } : {},
    channelName: `p18:${caseId(spec)}`,
  });
}

export type Observation = {
  id: string;
  spec: Spec;
  documents: JsonDocument[];
  query: ThimbleQuery<JsonDocument>;
  expected: unknown;
  outcome: { status: "returned"; value: unknown } | { status: "threw"; error: ErrorRecord };
  calls: unknown[];
  clones: Array<{ input: unknown; output?: unknown; error?: ErrorRecord }>;
  ownership: { applicable: boolean; probes: unknown[]; inputUnchanged: boolean; detached: boolean };
  correct: boolean;
};

export async function runCase(api: PublicApi, spec: Spec): Promise<Observation> {
  const documents = inputDocuments(spec);
  const before = JSON.stringify(documents);
  const query = inputQuery(spec);
  const expected = reference(spec, documents);
  const calls: unknown[] = [];
  const clones: Observation["clones"] = [];
  const originalClone = globalThis.structuredClone;
  const originalNow = Date.now;
  let client: ThimbleClient | undefined;
  let outcome: Observation["outcome"];
  const ownership: Observation["ownership"] = { applicable: spec.family === "projection", probes: [], inputUnchanged: true, detached: true };
  globalThis.structuredClone = function<T>(value: T, options?: StructuredSerializeOptions): T {
    const event: Observation["clones"][number] = { input: tagged(value) };
    clones.push(event);
    try {
      const result = originalClone(value, options);
      event.output = tagged(result);
      return result;
    } catch (error) {
      event.error = errorRecord(error);
      throw error;
    }
  };
  Date.now = () => Date.UTC(2026, 11, 3) + spec.replicate;
  try {
    let value: unknown;
    if (spec.family === "query") {
      value = api.evaluateThimbleQuery(documents, query);
    } else if (spec.recipe === "collection-projection") {
      const unexpected = async (): Promise<never> => { throw new Error("Unexpected collection operation"); };
      const delegate: CollectionClient = {
        async get() { calls.push({ kind: "get" }); return copy(documents.find((document) => document.id === "b")!); },
        async scan() { calls.push({ kind: "scan" }); return documents; },
        write: unexpected, delete: unexpected, restore: unexpected,
      };
      value = await new api.ThimbleCollection(delegate, api.defineCollection<JsonDocument>("notes"))
        .queryProjection(query, [spec.field], { parse: (document: unknown) => document as JsonDocument });
    } else if (["covering-build-roundtrip", "covering-update", "covered-browser-projection"].includes(spec.recipe)) {
      const definition = api.defineIndex<JsonDocument>("by-status", ["status"], "equality", { include: [spec.field] });
      const page = spec.recipe === "covering-update"
        ? api.updateSecondaryIndexPage(
            api.buildSecondaryIndexPage(definition, inputDocuments({ ...spec, availability: "present" })),
            definition, documents.map((document) => ({ id: document.id, document })),
          )
        : api.buildSecondaryIndexPage(definition, documents);
      const roundtrip = api.secondaryIndexPageFromJson(JSON.parse(new TextDecoder().decode(api.encodeSecondaryIndexPage(page))));
      if (spec.recipe === "covered-browser-projection") {
        client = snapshotClient(api, spec, documents, calls, roundtrip);
        value = await client.queryDocuments("notes", query, [spec.field]);
      } else {
        const plan = api.planSecondaryIndex([definition], query)!;
        value = { documents: api.documentsFromCoveringIndex(roundtrip, plan, ["status", spec.field]), page: roundtrip };
      }
    } else {
      client = snapshotClient(api, spec, documents, calls);
      value = await client.queryDocuments("notes", query, [spec.field]);
    }
    outcome = { status: "returned", value: copy(value) };
    if (spec.family === "projection") {
      const result = value as { documents: JsonDocument[]; page?: SecondaryIndexPage };
      const pageBefore = result.page ? JSON.stringify(result.page) : undefined;
      for (const document of result.documents) {
        const selected = fieldValue(document, spec.field);
        if (selected !== null && typeof selected === "object") {
          const prior = copy(selected);
          (selected as Record<string, JsonValue>)._p18_probe = true;
          ownership.probes.push({ id: document.id, field: spec.field, before: prior, after: copy(selected) });
        }
      }
      ownership.detached = before === JSON.stringify(documents) &&
        (pageBefore === undefined || pageBefore === JSON.stringify(result.page));
    }
  } catch (error) {
    outcome = { status: "threw", error: errorRecord(error) };
  } finally {
    client?.close();
    globalThis.structuredClone = originalClone;
    Date.now = originalNow;
  }
  ownership.inputUnchanged = before === JSON.stringify(documents);
  const correct = outcome.status === "returned" &&
    canonical(outcome.value) === canonical(expected) &&
    ownership.inputUnchanged && ownership.detached;
  return { id: caseId(spec), spec, documents: JSON.parse(before) as JsonDocument[], query, expected, outcome, calls, clones, ownership, correct };
}
