import type * as PublicApi from "../../src/index.js";
type Api = typeof PublicApi;
export const collections = ["notes", "constructor", "toString", "__proto__"] as const;
export const forms = ["empty", "own", "null-prototype"] as const;
export const paths = ["snapshot-engine", "trie-engine", "browser-query", "browser-explain", "browser-bundle"] as const;
export type Spec = { collection: typeof collections[number]; form: typeof forms[number]; path: typeof paths[number] };
const stringify = JSON.stringify.bind(JSON);
export const json = <T>(value: T): T => JSON.parse(stringify(value)) as T;
export const canonical = (v: unknown): string => v === null || typeof v !== "object" ? stringify(v) ?? "undefined" : Array.isArray(v)
  ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map(k => `${stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
export const caseId = (s: Spec) => [s.collection, s.form, s.path].join("/");
export const isControl = (s: Spec) => s.form !== "empty" || s.collection === "notes";
export const allSpecs = (): Spec[] => collections.flatMap(collection => forms.flatMap(form => paths.map(path => ({ collection, form, path }))));
export const definition = { name: "by-kind", fields: ["kind"], mode: "equality" as const, include: ["label"] };
export const document = (version: number) => ({ id: "record", kind: "kept", label: `v${version}` });
export async function hash(text: string) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map(v => v.toString(16).padStart(2, "0")).join("");
}
export function optionsFor(s: Spec) {
  const indexes: PublicApi.CollectionIndexConfiguration = s.form === "null-prototype" ? Object.create(null) : {};
  const layouts: Record<string, PublicApi.CollectionLayout> = s.form === "null-prototype" ? Object.create(null) : {};
  if (s.form !== "empty") {
    Object.defineProperty(indexes, s.collection, { enumerable: true, configurable: true, value: [json(definition)] });
    Object.defineProperty(layouts, s.collection, { enumerable: true, configurable: true, value: "snapshot" });
  }
  return { indexes, layouts };
}
export async function runCase(api: Api, spec: Spec) {
  let phase = "setup", failedStage: string | null = null, fatal: { name: string; message: string } | null = null;
  const events: Array<{ sequence: number; phase: string; op: string; [key: string]: unknown }> = [];
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const data = new Map<string, { text: string; etag: string }>();
  const store: PublicApi.ObjectStore = {
    async get(key) { const result = data.get(key) ?? null; record("get", { key, result }); return result ? { bytes: new TextEncoder().encode(result.text), etag: result.etag } : null; },
    async put(key, bytes, conditions) {
      const text = new TextDecoder().decode(bytes), current = data.get(key);
      record("put", { key, text, bytes: bytes.byteLength, conditions: conditions ?? null });
      if (conditions?.ifNoneMatch && current || conditions?.ifMatch !== undefined && current?.etag !== conditions.ifMatch) {
        const error = new Error("Synthetic precondition failed"); error.name = "PreconditionFailedError"; record("put-rejected", { key }); throw error;
      }
      const etag = await hash(text); data.set(key, { text, etag }); record("put-done", { key, etag }); return { etag };
    },
    async delete(key) { record("delete", { key }); data.delete(key); },
    async list(prefix) { const keys = [...data.keys()].filter(k => k.startsWith(prefix)).sort(); record("list", { prefix, keys }); return keys; },
  };
  const options = optionsFor(spec), before = stringify({ indexes: options.indexes, layouts: options.layouts });
  const originalNow = Date.now; Date.now = () => Date.UTC(2026, 11, 4);
  let client: InstanceType<Api["ThimbleClient"]> | undefined, cache: InstanceType<Api["TieredObjectCache"]> | undefined;
  let layoutChanges = 0, value: unknown = null, error: { name: string; message: string } | null = null;
  let cached: unknown = null, inputsUnchanged = false, cleaned = false;
  const makeEngine = (layout: "snapshot" | "trie", configuration = options.indexes) => layout === "snapshot"
    ? new api.ImmutableSnapshotEngine(store, 40, undefined, false, configuration)
    : new api.ContentAddressedTrieEngine(store, 40, undefined, false, configuration);
  try {
    if (spec.path.startsWith("browser") && spec.path !== "browser-explain") {
      const safe = Object.create(null) as PublicApi.CollectionIndexConfiguration;
      Object.defineProperty(safe, spec.collection, { enumerable: true, value: [json(definition)] });
      await makeEngine("trie", safe).replaceStored(spec.collection, [document(1)]);
      await makeEngine("snapshot", safe).replaceStored(spec.collection, [document(1)]);
    }
    if (spec.path.startsWith("browser")) {
      cache = new api.TieredObjectCache(new api.MemoryObjectCache(), false);
      client = new api.ThimbleClient({
        cache, collectionLayouts: options.layouts, collectionIndexes: options.indexes, headTtlMs: 60_000,
        channelName: `p23:${caseId(spec)}`, scopeId: `p23:${caseId(spec)}`, onLayoutChange: () => { layoutChanges++; },
        reader: { async get(key, ifNoneMatch) {
          record("reader-get", { key, ifNoneMatch: ifNoneMatch ?? null });
          const result = await store.get(key);
          if (!result) return { status: "missing" as const, key };
          return { status: "found" as const, key, etag: result.etag, value: JSON.parse(new TextDecoder().decode(result.bytes)), bytes: result.bytes.byteLength };
        } },
      });
    }
    phase = "exercise";
    try {
      if (spec.path.endsWith("engine")) {
        const layout = spec.path === "snapshot-engine" ? "snapshot" : "trie", engine = makeEngine(layout);
        failedStage = "replace"; await engine.replaceStored(spec.collection, [document(1)]);
        failedStage = "update"; await engine.putMany(spec.collection, [document(2)]);
        failedStage = "read"; const found = await engine.get(spec.collection, "record"), scanned = await engine.scan(spec.collection);
        const head = JSON.parse(data.get(layout === "snapshot" ? api.snapshotHeadKey(spec.collection) : api.trieHeadKey(spec.collection))!.text);
        value = { document: found, scan: scanned, revision: head.revision, indexNames: Object.keys(head.indexes ?? {}).sort() };
      } else {
        const query: PublicApi.ThimbleQuery<PublicApi.JsonDocument> = { version: 1, where: { field: "kind", operator: "eq", value: "kept" }, maxScanDocuments: 1 };
        if (spec.path === "browser-query") { failedStage = "query"; value = await client!.queryDocuments<PublicApi.JsonDocument>(spec.collection, query, ["label"]); }
        else if (spec.path === "browser-explain") { failedStage = "explain"; value = client!.explainQuery<PublicApi.JsonDocument>(spec.collection, query); }
        else {
          const layout = spec.form === "empty" ? "trie" : "snapshot", prefix = `content-${layout}/${spec.collection}/`;
          const objects = [...data.entries()].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
            .map(([key, object]) => ({ key, etag: object.etag, value: JSON.parse(object.text) }));
          failedStage = "bundle";
          await client!.applyBundle({ collection: spec.collection, layout, id: "record", revision: 1, document: document(1), objects });
          value = await client!.get(spec.collection, "record");
          cached = await cache!.get(layout === "snapshot" ? api.snapshotHeadKey(spec.collection) : api.trieHeadKey(spec.collection));
        }
      }
      failedStage = null;
    } catch (caught) { error = { name: caught instanceof Error ? caught.name : typeof caught, message: caught instanceof Error ? caught.message : String(caught) }; }
    inputsUnchanged = before === stringify({ indexes: options.indexes, layouts: options.layouts });
  } catch (caught) { fatal = { name: caught instanceof Error ? caught.name : typeof caught, message: caught instanceof Error ? caught.message : String(caught) }; }
  finally {
    phase = "cleanup";
    try { client?.close(); if (cache) await cache.destroy(); cleaned = !cache || cache.metrics().memoryEntries === 0; }
    catch (caught) { fatal = { name: "CleanupError", message: String(caught) }; }
    Date.now = originalNow;
  }
  const state = [...data].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, object]) => ({ key, ...object }));
  const cost = (scope?: string) => {
    const selected = events.filter(e => !scope || e.phase === scope);
    return { gets: selected.filter(e => e.op === "get").length, puts: selected.filter(e => e.op === "put").length,
      putBytes: selected.filter(e => e.op === "put").reduce((n, e) => n + Number(e.bytes), 0),
      readerGets: selected.filter(e => e.op === "reader-get").length, events: selected.length };
  };
  return { id: caseId(spec), spec, configuration: { indexes: json(options.indexes), layouts: json(options.layouts), ownIndexKeys: Object.keys(options.indexes), ownLayoutKeys: Object.keys(options.layouts), nullPrototype: spec.form === "null-prototype" },
    transportSentinel: JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'), outcome: { value: json(value), error, failedStage }, fatal, layoutChanges, cached: json(cached),
    inputsUnchanged, state, events, work: { all: cost(), setup: cost("setup"), exercise: cost("exercise"), cleanup: cost("cleanup") }, cleanup: { empty: cleaned, restored: Date.now === originalNow } };
}
