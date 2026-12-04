import type * as PublicApi from "../../src/index.js";
import type { CachedJsonObject } from "../../src/browser/cache.js";
import type { JsonDocument, JsonValue } from "../../src/core.js";
import type { ThimbleQuery } from "../../src/query.js";

type Api = typeof PublicApi;
type Phase = "setup" | "exercise" | "ownership" | "cleanup";
export const profiles = ["latin-collision", "ring-collision", "ordinary-object", "ordered-array", "strict-scalar", "prototype-keys"] as const;
export const paths = ["evaluator", "trie-scan", "snapshot-scan", "trie-covered", "snapshot-covered"] as const;
export const operators = ["eq", "ne", "in", "contains"] as const;
export type Spec = { profile: typeof profiles[number]; path: typeof paths[number]; permutation: 0 | 1 };
type Document = {
  id: string; kind: string; payload: JsonValue; group: JsonValue[];
  label: { text: string; detail: { count: number } };
};
type Page = { key: string; etag: string; value: JsonValue; encoded: string; bytes: number; hash: string | null };
type Failure = { name: string; message: string };
type Event = { sequence: number; phase: Phase; op: string; [key: string]: unknown };
const stringify = JSON.stringify.bind(JSON);
export const json = <T>(value: T): T => JSON.parse(stringify(value)) as T;
export const canonical = (value: unknown): string => value === null || typeof value !== "object"
  ? stringify(value) ?? "undefined"
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${stringify(key)}:${canonical(item)}`).join(",")}}`;
export const caseId = (spec: Spec) => [spec.profile, spec.path, spec.permutation].join("/");
export const semanticControl = (spec: Spec) => !["latin-collision", "ring-collision"].includes(spec.profile);
export const completeControl = (spec: Spec) => spec.profile === "strict-scalar";
export function allSpecs(): Spec[] {
  const result: Spec[] = [];
  for (const profile of profiles) for (const path of paths) for (const permutation of [0, 1] as const) result.push({ profile, path, permutation });
  return result;
}
export const nativeSpecs = () => allSpecs().filter((spec) => spec.permutation === 0);
function permute(value: JsonValue, reverse: boolean): JsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => permute(item, reverse));
  const entries = Object.entries(value);
  if (reverse) entries.reverse();
  return Object.fromEntries(entries.map(([key, item]) => [key, permute(item, reverse)]));
}
export function dataFor(spec: Spec) {
  let target: JsonValue, different: JsonValue;
  const text = "caf\u00e9-\u96ea";
  if (spec.profile === "latin-collision") {
    target = Object.fromEntries([["\u00e9", 1], ["e\u0301", 2]]);
    different = Object.fromEntries([["\u00e9", 9], ["e\u0301", 2]]);
  } else if (spec.profile === "ring-collision") {
    target = { wrap: [Object.fromEntries(["\u00c5", "\u212b", "A\u030a"].map((key, index) => [key, { n: index + 1, text }]))], final: true };
    different = json(target);
    (((different as { wrap: Array<Record<string, { n: number }>> }).wrap[0]!)["\u00c5"]!).n = 9;
  } else if (spec.profile === "ordinary-object") {
    target = { first: { alpha: 1, beta: [text, false, null] }, second: { count: 2, text } };
    different = { first: { alpha: 9, beta: [text, false, null] }, second: { count: 2, text } };
  } else if (spec.profile === "ordered-array") {
    target = [1, { alpha: text, beta: [false, null] }]; different = [...json(target)].reverse();
  } else if (spec.profile === "strict-scalar") { target = 1; different = "1"; }
  else {
    target = Object.fromEntries([["__proto__", { kept: 1 }], ["constructor", [2, text]], ["toString", text]]);
    different = Object.fromEntries([["__proto__", { kept: 9 }], ["constructor", [2, text]], ["toString", text]]);
  }
  const make = (id: string, payload: JsonValue, count: number): Document => ({
    id, kind: "kept", payload, group: [payload], label: { text, detail: { count } },
  });
  const documents = [make("match", permute(target, spec.permutation === 1), 1), make("other", permute(different, spec.permutation === 1), 2)];
  if (spec.permutation) documents.reverse();
  return { documents, operand: permute(target, spec.permutation === 0) };
}
const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
async function digest(value: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function fixtureFor(api: Api, spec: Spec) {
  const { documents, operand } = dataFor(spec), objects: Page[] = [], collection = "notes";
  const layout: PublicApi.CollectionLayout = spec.path.startsWith("snapshot") ? "snapshot" : "trie";
  const covered = spec.path.endsWith("covered");
  const definition = { name: "by-kind", fields: ["kind"], mode: "equality" as const, include: ["payload", "group", "label"] };
  const add = async (value: JsonValue, type: "node" | "snapshot" | "index", encoded = stringify(value)) => {
    const hash = await digest(encoded);
    const key = type === "index"
      ? layout === "snapshot" ? api.snapshotIndexKey(collection, definition.name, hash) : api.trieIndexKey(collection, definition.name, hash)
      : type === "snapshot" ? api.snapshotPageKey(collection, hash) : api.trieNodeKey(collection, hash);
    const object = { key, hash, encoded, bytes: utf8Bytes(encoded), etag: `p22:${hash}`, value: JSON.parse(encoded) as JsonValue };
    objects.push(object); return object;
  };
  if (spec.path !== "evaluator") {
    let head: Record<string, JsonValue>;
    if (layout === "snapshot") {
      const page = await add({ documents: Object.fromEntries(documents.map((document) => [document.id, document])) }, "snapshot");
      head = { revision: 1, snapshotHash: page.hash, records: documents.length, tombstones: 0, decodedBytes: page.bytes };
    } else {
      const groups = new Map<string, Map<string, Document[]>>();
      for (const document of documents) {
        const [first, second] = api.triePathFromHash(await digest(document.id));
        const branch = groups.get(first!) ?? new Map<string, Document[]>(), leaf = branch.get(second!) ?? [];
        leaf.push(document); branch.set(second!, leaf); groups.set(first!, branch);
      }
      const branches: Array<[string, string]> = [];
      for (const [first, leaves] of groups) {
        const children: Array<[string, string]> = [], metadata: Array<[string, { records: number; tombstones: number; decodedBytes: number }]> = [];
        for (const [second, documents] of leaves) {
          const leaf = await add({ kind: "leaf", documents: Object.fromEntries(documents.map((document) => [document.id, document])) }, "node");
          children.push([second, leaf.hash!]); metadata.push([second, { records: documents.length, tombstones: 0, decodedBytes: leaf.bytes }]);
        }
        const branch = await add({ kind: "branch", children: Object.fromEntries(children), leafMetadata: Object.fromEntries(metadata) }, "node");
        branches.push([first, branch.hash!]);
      }
      const root = await add({ kind: "root", children: Object.fromEntries(branches) }, "node");
      head = { revision: 1, rootHash: root.hash };
    }
    if (covered) {
      const page = api.buildSecondaryIndexPage(json(definition), json(documents));
      const encoded = new TextDecoder().decode(api.encodeSecondaryIndexPage(page));
      const index = await add(page as unknown as JsonValue, "index", encoded);
      head.indexes = { [definition.name]: { hash: index.hash!, entries: page.entries.length, decodedBytes: index.bytes } };
    }
    const encoded = stringify(head), key = layout === "snapshot" ? api.snapshotHeadKey(collection) : api.trieHeadKey(collection);
    objects.push({ key, hash: null, encoded, bytes: utf8Bytes(encoded), etag: "p22:HEAD:1", value: json(head) });
  }
  const queries = operators.map((operator): ThimbleQuery<Document> => ({
    version: 1, maxScanDocuments: 2, limit: 2,
    where: covered ? { and: [{ field: "kind", operator: "eq", value: "kept" }, {
      field: operator === "contains" ? "group" : "payload", operator, value: operator === "in" ? [operand] : operand,
    }] } : { field: operator === "contains" ? "group" : "payload", operator, value: operator === "in" ? [operand] : operand },
  }));
  return { documents, operand, collection, layout, covered, definition, objects, queries };
}
const failure = (error: unknown): Failure => ({
  name: error instanceof Error ? error.name : typeof error,
  message: error instanceof Error ? error.message : String(error),
});
async function bounded<T>(promise: Promise<T>, name: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Driver barrier ${name} timed out`)), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function runCase(api: Api, spec: Spec) {
  const id = caseId(spec), clock = Date.UTC(2026, 11, 4) + spec.permutation;
  let phase: Phase = "setup", fatal: Failure | null = null, queryLabel: string | null = null;
  const events: Event[] = [], clones: Array<{ phase: Phase; input: unknown; output?: unknown; error?: Failure; bytes: number }> = [];
  const computations: Array<{ sequence: number; phase: Phase; kind: string; [key: string]: unknown }> = [];
  const originalClone = globalThis.structuredClone, originalNow = Date.now, originalStringify = JSON.stringify, originalCompare = String.prototype.localeCompare;
  const describe = (value: unknown) => value === undefined ? { type: "undefined" } : { type: "json", value: json(value) };
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const compute = (kind: string, detail: Record<string, unknown>) => computations.push({ sequence: computations.length, phase, query: queryLabel, kind, ...json(detail) });
  globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
    const entry: typeof clones[number] = { phase, input: describe(value), bytes: utf8Bytes(stringify(value) ?? "undefined") };
    clones.push(entry);
    try {
      const result = options === undefined ? originalClone(value) : originalClone(value, options);
      entry.output = describe(result); return result;
    } catch (error) { entry.error = failure(error); throw error; }
  }) as typeof structuredClone;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const result = originalStringify.apply(JSON, args);
    compute("stringify", { input: describe(args[0]), output: result ?? null, bytes: result === undefined ? 0 : utf8Bytes(result), arguments: args.length });
    return result;
  }) as typeof JSON.stringify;
  String.prototype.localeCompare = function (this: string, value: string, locales?: Intl.LocalesArgument, options?: Intl.CollatorOptions) {
    const result = originalCompare.call(this, value, locales, options), left = String(this), right = String(value);
    compute("localeCompare", { left, right, locales: locales ?? null, options: options ?? null, sign: result === 0 ? 0 : result < 0 ? -1 : 1, bytes: utf8Bytes(left) + utf8Bytes(right) });
    return result;
  };
  Date.now = () => clock;
  const locale = new Intl.Collator().resolvedOptions().locale;
  let fixture: Awaited<ReturnType<typeof fixtureFor>> | null = null;
  let client: InstanceType<Api["ThimbleClient"]> | undefined, cache: InstanceType<Api["TieredObjectCache"]> | undefined;
  let memory: InstanceType<Api["MemoryObjectCache"]> | undefined, inputBefore = "", inputsUnchanged = false, ownershipValid = true;
  let metrics: ReturnType<InstanceType<Api["ThimbleClient"]>["metrics"]> | null = null, cleanupEmpty = false;
  const outcomes: Array<{ operator: typeof operators[number]; result: JsonValue | null; error: Failure | null }> = [];
  const live: Array<{ operator: typeof operators[number]; index: number; document: JsonDocument }> = [];
  const ownership: Array<{ operator: string; index: number; before: JsonDocument; mutated: JsonDocument; others: Array<{ operator: string; index: number; document: JsonDocument }>; requery: JsonValue }> = [];
  const retained: Array<{ key: string; entry: CachedJsonObject | null }> = [];
  let budget: { query: ThimbleQuery<Document>; result: JsonValue | null; error: Failure | null } | null = null;
  const invoke = async (query: ThimbleQuery<Document>, label: string) => {
    queryLabel = label;
    record("query-start", { label, query });
    try {
      const result = spec.path === "evaluator" ? api.evaluateThimbleQuery(fixture!.documents, query)
        : await bounded(client!.queryDocuments(fixture!.collection, query, fixture!.covered ? ["label"] : undefined), "Public query");
      record("query-result", { label, result }); return result;
    } catch (error) { record("query-error", { label, error: failure(error) }); throw error; }
    finally { queryLabel = null; }
  };
  try {
    fixture = await fixtureFor(api, spec);
    inputBefore = stringify(fixture);
    if (spec.path !== "evaluator") {
      class RecordingMemory extends api.MemoryObjectCache {
        override get(key: string) { const entry = super.get(key); record("memory-get", { key, entry }); return entry; }
        override set(entry: CachedJsonObject) { record("memory-set", { entry }); super.set(entry); record("memory-set-done", { key: entry.key }); }
        override delete(key: string) { record("memory-delete", { key }); super.delete(key); }
        override clear() { record("memory-clear"); super.clear(); }
      }
      class RecordingCache extends api.TieredObjectCache {
        override async get(key: string) { record("cache-get", { key }); const entry = await super.get(key); record("cache-result", { key, entry }); return entry; }
        override async set(entry: CachedJsonObject) { record("cache-set", { entry }); await super.set(entry); record("cache-set-done", { key: entry.key }); }
        override async destroy() { record("cache-destroy"); await super.destroy(); record("cache-destroy-done"); }
      }
      const objects = new Map(fixture.objects.map((object) => [object.key, object]));
      memory = new RecordingMemory(); cache = new RecordingCache(memory, false);
      client = new api.ThimbleClient({
        cache, headTtlMs: 60_000, scopeId: `p22:${id}`, channelName: `p22:${id}`,
        collectionLayouts: { notes: fixture.layout },
        ...(fixture.covered ? { collectionIndexes: { notes: [fixture.definition] } } : {}),
        reader: { async get(key, ifNoneMatch) {
          record("reader-get", { key, ifNoneMatch: ifNoneMatch ?? null });
          const object = objects.get(key);
          if (!object) { record("reader-missing", { key }); return { status: "missing" as const, key }; }
          const result = { status: "found" as const, key, etag: object.etag, value: structuredClone(object.value), bytes: object.bytes };
          record("reader-found", result); return result;
        } },
      });
    }
    phase = "exercise";
    for (const [index, operator] of operators.entries()) {
      try {
        const result = await invoke(fixture.queries[index]!, operator);
        outcomes.push({ operator, result: json(result) as unknown as JsonValue, error: null });
        if (client) result.documents.forEach((document, index) => live.push({ operator, index, document }));
        else ownershipValid &&= result.documents.every((document) => fixture!.documents.includes(document as Document));
      } catch (error) { outcomes.push({ operator, result: null, error: failure(error) }); }
    }
    const query = { ...fixture.queries[0]!, maxScanDocuments: 1 };
    try { budget = { query, result: json(await invoke(query, "budget")) as unknown as JsonValue, error: null }; }
    catch (error) { budget = { query, result: null, error: failure(error) }; }
    metrics = client?.metrics() ?? null;
    phase = "ownership";
    const snapshots = new Map(live.map((item) => [`${item.operator}:${item.index}`, json(item.document)]));
    for (const [index, result] of live.entries()) {
      const before = json(result.document);
      (result.document.label as { detail: { count: number } }).detail.count += 100 + index;
      const mutated = json(result.document);
      snapshots.set(`${result.operator}:${result.index}`, mutated);
      const others = live.filter((item) => item !== result).map((item) => ({ operator: item.operator, index: item.index, document: json(item.document) }));
      ownershipValid &&= others.every((item) => canonical(item.document) === canonical(snapshots.get(`${item.operator}:${item.index}`)));
      const requery = await invoke(fixture.queries[operators.indexOf(result.operator)]!, `ownership:${result.operator}:${result.index}`);
      ownership.push({ operator: result.operator, index: result.index, before, mutated, others, requery: json(requery) as unknown as JsonValue });
    }
    if (memory) for (const object of fixture.objects) retained.push({ key: object.key, entry: memory.get(object.key) });
    inputsUnchanged = stringify(fixture) === inputBefore;
  } catch (error) { fatal = failure(error); }
  finally {
    phase = "cleanup";
    try { client?.close(); if (cache) await cache.destroy(); cleanupEmpty = !memory || memory.stats().entries === 0; }
    catch (error) { fatal ??= failure(error); }
    globalThis.structuredClone = originalClone; Date.now = originalNow; JSON.stringify = originalStringify; String.prototype.localeCompare = originalCompare;
  }
  const workFor = (phase?: Phase) => {
    const selected = events.filter((event) => !phase || event.phase === phase), copied = clones.filter((clone) => !phase || clone.phase === phase);
    const computed = computations.filter((entry) => !phase || entry.phase === phase);
    return {
      readerGets: selected.filter((event) => event.op === "reader-get").length,
      readerBytes: selected.filter((event) => event.op === "reader-found").reduce((sum, event) => sum + Number(event.bytes), 0),
      cacheGets: selected.filter((event) => event.op === "cache-get").length,
      cacheSets: selected.filter((event) => event.op === "cache-set").length,
      memoryOperations: selected.filter((event) => event.op.startsWith("memory-")).length,
      clones: copied.length, cloneBytes: copied.reduce((sum, clone) => sum + clone.bytes, 0),
      stringifyCalls: computed.filter((entry) => entry.kind === "stringify").length,
      stringifyBytes: computed.filter((entry) => entry.kind === "stringify").reduce((sum, entry) => sum + Number(entry.bytes), 0),
      localeCalls: computed.filter((entry) => entry.kind === "localeCompare").length,
      localeInputBytes: computed.filter((entry) => entry.kind === "localeCompare").reduce((sum, entry) => sum + Number(entry.bytes), 0),
      events: selected.length,
    };
  };
  return {
    id, spec, locale, fixture, fatal, inputsUnchanged, outcomes, budget,
    ownership: { mode: client ? "owned" : "borrowed", valid: ownershipValid, probes: ownership }, retained, metrics, events, clones, computations,
    work: { all: workFor(), setup: workFor("setup"), exercise: workFor("exercise"), ownership: workFor("ownership"), cleanup: workFor("cleanup") },
    cleanup: { empty: cleanupEmpty, restored: globalThis.structuredClone === originalClone && Date.now === originalNow
      && JSON.stringify === originalStringify && String.prototype.localeCompare === originalCompare },
  };
}
