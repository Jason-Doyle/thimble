import type {
  JsonDocument,
  JsonValue,
  SecondaryIndexPage,
  ThimbleClient,
  ThimbleQuery,
} from "../../src/index.js";
import type { QueryComparison, QueryExpression } from "../../src/query.js";

export type PublicApi = typeof import("../../src/index.js");
export const recipes = [
  "numeric-gt", "numeric-gte", "numeric-lt", "numeric-lte",
  "string-gt", "string-gte", "string-lt", "string-lte",
  "literal-nfc", "literal-nfd", "contradictory-types", "bounded-range",
  "same-type-numbers", "same-type-strings", "equality-index",
  "null-eq", "true-eq", "false-eq", "zero-eq", "residual-budget",
] as const;
export const paths = ["ids", "snapshot-full", "snapshot-covered"] as const;
export const controlRecipes: readonly string[] = [
  "same-type-numbers", "same-type-strings", "equality-index",
  "null-eq", "true-eq", "false-eq", "zero-eq", "residual-budget",
];
const nativeRecipes: readonly string[] = [
  "numeric-gt", "string-gt", "literal-nfc", "contradictory-types",
  "same-type-strings", "equality-index", "null-eq", "residual-budget",
];
export type Spec = {
  recipe: typeof recipes[number];
  path: typeof paths[number];
  budget: "tight" | "wide";
  payload: "ascii" | "multibyte";
  replicate: number;
};

export function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export function caseId(spec: Spec): string {
  return [spec.recipe, spec.path, spec.budget, spec.payload, spec.replicate].join("/");
}

export function allSpecs(): Spec[] {
  const result: Spec[] = [];
  for (const recipe of recipes) for (const path of paths) {
    for (const budget of ["tight", "wide"] as const) for (const payload of ["ascii", "multibyte"] as const) {
      for (let replicate = 0; replicate < 3; replicate += 1) result.push({ recipe, path, budget, payload, replicate });
    }
  }
  return result;
}

export function nativeSpecs(): Spec[] {
  return allSpecs().filter((spec) => nativeRecipes.includes(spec.recipe) && spec.payload === "multibyte" && spec.replicate === 0);
}

export function inputDocuments(spec: Spec): JsonDocument[] {
  let values: Array<[string, JsonValue?]> = [
    ["n-low", -2], ["n-zero", 0], ["n-high", 2], ["s-low", "a"], ["s-high", "z"],
    ["b-false", false], ["b-true", true], ["v-null", null], ["v-missing"],
    ["v-array", [0]], ["v-object", { tag: "nested" }],
  ];
  if (["literal-nfc", "literal-nfd", "equality-index"].includes(spec.recipe)) {
    values = [["nfc", "\u00e9"], ["nfd", "e\u0301"], ["a", "a"], ["z", "z"], ["boolean", false], ["null", null], ["number", 2]];
  } else if (spec.recipe === "same-type-numbers") {
    values = [["n-low", -2], ["n-zero", 0], ["n-high", 2]];
  } else if (spec.recipe === "same-type-strings") {
    values = [["a", "a"], ["z", "z"], ["nfc", "\u00e9"], ["nfd", "e\u0301"]];
  } else if (spec.recipe === "residual-budget") {
    values = [["one", 1], ["two", 2], ["three", 3]];
  }
  const text = spec.payload === "ascii" ? "cargo" : "caf\u00e9-\u96ea";
  const documents = copy(values.map(([id, value], index) => ({
    id, label: { text, detail: { count: 1 } }, marker: index === 0 ? "keep" : "skip",
    ...(value === undefined ? {} : { value }),
  }))) as JsonDocument[];
  return spec.replicate === 1 ? documents.reverse()
    : spec.replicate === 2 ? [...documents.slice(1), documents[0]!] : documents;
}

function comparison(operator: QueryComparison<JsonDocument>["operator"], value: JsonValue, field = "value"): QueryComparison<JsonDocument> {
  return { field, operator, value };
}

export function inputExpression(spec: Spec): QueryExpression<JsonDocument> {
  const recipe = spec.recipe;
  if (recipe.startsWith("numeric-")) return comparison(recipe.slice(8) as "gt" | "gte" | "lt" | "lte", 0);
  if (recipe.startsWith("string-")) return comparison(recipe.slice(7) as "gt" | "gte" | "lt" | "lte", recipe === "string-lt" ? "z" : "a");
  if (recipe === "literal-nfc" || recipe === "equality-index") return comparison("eq", "\u00e9");
  if (recipe === "literal-nfd") return comparison("eq", "e\u0301");
  if (recipe === "contradictory-types") return { and: [comparison("gt", 0), comparison("gt", "a")] };
  if (recipe === "bounded-range") return { and: [comparison("gte", -2), comparison("lt", 2)] };
  if (recipe === "same-type-numbers") return { and: [comparison("gte", 0), comparison("lte", 2)] };
  if (recipe === "same-type-strings") return { and: [comparison("gte", "\u00e9"), comparison("lte", "\u00e9")] };
  if (recipe === "null-eq") return comparison("eq", null);
  if (recipe === "true-eq") return comparison("eq", true);
  if (recipe === "false-eq") return comparison("eq", false);
  if (recipe === "zero-eq") return comparison("eq", 0);
  return { and: [comparison("gt", 0), comparison("eq", "keep", "marker")] };
}

function matches(document: JsonDocument, expression: QueryExpression<JsonDocument>): boolean {
  if ("and" in expression) return expression.and.every((child) => matches(document, child));
  if (!("field" in expression)) throw new Error("Unexpected reference expression");
  const actual = Object.getOwnPropertyDescriptor(document, expression.field)?.value as JsonValue | undefined;
  const expected = expression.value;
  if (expression.operator === "eq") return actual === expected;
  if (typeof actual !== typeof expected || (typeof actual !== "number" && typeof actual !== "string")) return false;
  const sign = typeof actual === "number" ? actual - (expected as number) : actual.localeCompare(expected as string);
  switch (expression.operator) {
    case "gt": return sign > 0;
    case "gte": return sign >= 0;
    case "lt": return sign < 0;
    case "lte": return sign <= 0;
    default: throw new Error("Unexpected reference operator");
  }
}

export function indexedComparisons(spec: Spec): QueryComparison<JsonDocument>[] {
  const expression = inputExpression(spec);
  const children = "and" in expression ? expression.and : [expression];
  return children.filter((child): child is QueryComparison<JsonDocument> => "field" in child && child.field === "value");
}

export function reference(spec: Spec, documents = inputDocuments(spec)) {
  const candidates = documents.filter((document) => {
    const value = document.value;
    return (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) &&
      indexedComparisons(spec).every((expression) => matches(document, expression));
  }).map((document) => document.id).sort();
  const maximum = spec.budget === "wide" ? 64 : spec.recipe === "residual-budget" ? 1 : Math.max(1, candidates.length);
  const query: ThimbleQuery<JsonDocument> = { version: 1, where: inputExpression(spec), maxScanDocuments: maximum, limit: spec.recipe === "residual-budget" ? 1 : 100 };
  const documentsOut = documents.filter((document) => matches(document, query.where!))
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, query.limit)
    .map((document) => spec.path === "snapshot-covered" ? { id: document.id, label: copy(document.label!) } : copy(document));
  return { candidates, query, documents: documentsOut, budgetReject: spec.path !== "ids" && candidates.length > maximum };
}

type ErrorRecord = { name: string; message: string };
type Outcome = { status: "returned"; value: { ids?: string[]; documents?: JsonDocument[]; plan?: string; indexName?: string | null; scannedDocuments?: number } } |
  { status: "threw"; error: ErrorRecord };
function errorRecord(error: unknown): ErrorRecord {
  return error instanceof Error ? { name: error.name, message: error.message } : { name: typeof error, message: String(error) };
}
function tagged(value: unknown): unknown {
  if (value === undefined) return { type: "undefined" };
  if (typeof value === "function") return { type: "function", name: value.name };
  return { type: "json", value: copy(value) };
}
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

function snapshotClient(api: PublicApi, spec: Spec, documents: JsonDocument[], page: SecondaryIndexPage, calls: unknown[]): ThimbleClient {
  const hash = "d".repeat(64), indexHash = "e".repeat(64);
  const snapshot = { documents: Object.fromEntries(documents.map((document) => [document.id, document])) };
  const head = {
    revision: 1, snapshotHash: hash, records: documents.length, tombstones: 0, decodedBytes: jsonBytes(snapshot),
    indexes: { "by-value": { hash: indexHash, entries: page.entries.length, decodedBytes: api.encodeSecondaryIndexPage(page).byteLength } },
  };
  const dataKey = api.snapshotPageKey("notes", hash);
  const objects = new Map<string, unknown>([
    [api.snapshotHeadKey("notes"), head], [dataKey, snapshot], [api.snapshotIndexKey("notes", "by-value", indexHash), page],
  ]);
  return new api.ThimbleClient({
    reader: { async get(key, ifNoneMatch) {
      if (spec.path === "snapshot-covered" && key === dataKey) throw new Error("Covered query read the snapshot data page");
      if (!objects.has(key)) throw new Error(`Unexpected fixture read ${key}`);
      const value = copy(objects.get(key)) as JsonValue;
      const response = { status: "found" as const, key, etag: `p19:${key}`, value, bytes: jsonBytes(value) };
      calls.push({ kind: "remote", key, ifNoneMatch: ifNoneMatch ?? null, response: copy(response) });
      return response;
    } },
    cache: new api.TieredObjectCache(new api.MemoryObjectCache(), {
      async get(key) { calls.push({ kind: "persistent-get", key }); return null; },
      async set(entry) { calls.push({ kind: "persistent-set", entry: copy(entry) }); },
      async delete(key) { calls.push({ kind: "persistent-delete", key }); },
      async clear() { calls.push({ kind: "persistent-clear" }); },
      async destroy() { calls.push({ kind: "persistent-destroy" }); },
    }),
    headTtlMs: 30_000, collectionLayouts: { notes: "snapshot" }, collectionIndexes: { notes: [page.definition] },
    channelName: `p19:${caseId(spec)}`,
  });
}

export type Observation = {
  id: string; spec: Spec; documents: JsonDocument[]; expected: ReturnType<typeof reference>;
  page: { encoded: string; decoded: unknown }; plan: unknown; candidateIds: string[];
  falsePositiveIds: string[]; missingIds: string[]; outcome: Outcome; calls: unknown[];
  clones: Array<{ input: unknown; output?: unknown; error?: ErrorRecord }>;
  ownership: { probes: unknown[]; requery: Outcome | null; detached: boolean };
  candidateExact: boolean; semanticCorrect: boolean; reportedWorkCorrect: boolean;
  kind: "candidate-set" | "expected-results" | "legitimate-rejection" | "unnecessary-rejection" | "other";
  inputUnchanged: boolean; correct: boolean;
};

export async function runCase(api: PublicApi, spec: Spec): Promise<Observation> {
  const documents = inputDocuments(spec), before = JSON.stringify(documents);
  const expected = reference(spec, documents), queryBefore = JSON.stringify(expected.query);
  const calls: unknown[] = [], clones: Observation["clones"] = [];
  const ownership: Observation["ownership"] = { probes: [], requery: null, detached: true };
  const clone = globalThis.structuredClone, now = Date.now;
  let client: ThimbleClient | undefined, outcome: Outcome;
  let encoded = "", decoded: SecondaryIndexPage | null = null, pageBefore = "", plan: unknown = null;
  let candidateIds: string[] = [];
  globalThis.structuredClone = function<T>(value: T, options?: StructuredSerializeOptions): T {
    const event: Observation["clones"][number] = { input: tagged(value) };
    clones.push(event);
    try { const result = clone(value, options); event.output = tagged(result); return result; }
    catch (error) { event.error = errorRecord(error); throw error; }
  };
  Date.now = () => Date.UTC(2026, 11, 4) + spec.replicate;
  try {
    const definition = api.defineIndex<JsonDocument>("by-value", ["value"], spec.recipe === "equality-index" ? "equality" : "range", { include: ["label", "marker"] });
    const page = api.buildSecondaryIndexPage(definition, documents);
    encoded = new TextDecoder().decode(api.encodeSecondaryIndexPage(page));
    decoded = api.secondaryIndexPageFromJson(JSON.parse(encoded) as JsonValue);
    pageBefore = JSON.stringify(decoded);
    const selected = api.planSecondaryIndex([definition], expected.query);
    if (!selected) throw new Error("Expected an index plan");
    plan = copy(selected);
    candidateIds = [...api.idsFromSecondaryIndex(decoded, selected)];
    if (spec.path === "ids") {
      outcome = { status: "returned", value: { ids: [...candidateIds] } };
    } else {
      client = snapshotClient(api, spec, documents, decoded, calls);
      const value = await client.queryDocuments<JsonDocument>("notes", expected.query, spec.path === "snapshot-covered" ? ["label"] : undefined);
      outcome = { status: "returned", value: copy(value) };
      for (const document of value.documents) {
        const label = document.label as Record<string, JsonValue>;
        const prior = copy(label);
        (label.detail as Record<string, JsonValue>).count = 99;
        ownership.probes.push({ id: document.id, before: prior, after: copy(label) });
      }
      if (value.documents.length) {
        try { ownership.requery = { status: "returned", value: copy(await client.queryDocuments<JsonDocument>("notes", expected.query, spec.path === "snapshot-covered" ? ["label"] : undefined)) }; }
        catch (error) { ownership.requery = { status: "threw", error: errorRecord(error) }; }
        ownership.detached = canonical(ownership.requery) === canonical(outcome);
      }
    }
  } catch (error) { outcome = { status: "threw", error: errorRecord(error) }; }
  finally { client?.close(); globalThis.structuredClone = clone; Date.now = now; }
  const falsePositiveIds = candidateIds.filter((id) => !expected.candidates.includes(id));
  const missingIds = expected.candidates.filter((id) => !candidateIds.includes(id));
  const candidateExact = falsePositiveIds.length === 0 && missingIds.length === 0 && candidateIds.length === expected.candidates.length;
  const budgetError = outcome.status === "threw" && outcome.error.name === "Error" &&
    outcome.error.message === `Secondary index by-value matched ${candidateIds.length} documents, above the configured maximum of ${expected.query.maxScanDocuments}`;
  let kind: Observation["kind"] = "other", semanticCorrect = false;
  if (spec.path === "ids") {
    kind = "candidate-set";
    semanticCorrect = outcome.status === "returned" && canonical([...(outcome.value.ids ?? [])].sort()) === canonical(expected.candidates);
  } else if (outcome.status === "threw") {
    kind = budgetError ? expected.budgetReject ? "legitimate-rejection" : "unnecessary-rejection" : "other";
    semanticCorrect = kind === "legitimate-rejection";
  } else if (!expected.budgetReject && canonical(outcome.value.documents) === canonical(expected.documents)) {
    kind = "expected-results"; semanticCorrect = true;
  }
  const reportedWorkCorrect = spec.path === "ids"
    ? outcome.status === "returned" && canonical(outcome.value.ids) === canonical(candidateIds)
    : outcome.status === "returned"
      ? outcome.value.plan === "index" && outcome.value.indexName === "by-value" && outcome.value.scannedDocuments === candidateIds.length
      : budgetError;
  const inputUnchanged = before === JSON.stringify(documents) && queryBefore === JSON.stringify(expected.query) && pageBefore === JSON.stringify(decoded);
  const correct = candidateExact && semanticCorrect && reportedWorkCorrect && inputUnchanged && ownership.detached;
  return {
    id: caseId(spec), spec, documents: JSON.parse(before) as JsonDocument[], expected,
    page: { encoded, decoded: copy(decoded) }, plan, candidateIds, falsePositiveIds, missingIds, outcome, calls, clones, ownership,
    candidateExact, semanticCorrect, reportedWorkCorrect, kind, inputUnchanged, correct,
  };
}
