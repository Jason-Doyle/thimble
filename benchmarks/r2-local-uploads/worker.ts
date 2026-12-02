import { createCloudflareAuthority, type CloudflareAuthorityEnv } from "../../src/authority/cloudflare.js";
import { createAuthorityScopeRuntime } from "../../src/authority/request-runtime.js";
import { R2ObjectStore, type R2BucketBinding } from "../../src/cloudflare/r2-object-store.js";
import { PrefixObjectStore } from "../../src/prefix-store.js";
import {
  buildSecondaryIndexPage, secondaryIndexPageFromJson,
  type SecondaryIndexReferences,
} from "../../src/secondary-index.js";
import { snapshotHeadKey, snapshotIndexKey } from "../../src/snapshot-protocol.js";
import { scopeStoragePrefix, trieHeadKey, trieIndexKey } from "../../src/trie-protocol.js";
import {
  canonical, configuration, CONTROL_PREFIX, DATA_PREFIX, digest, documentAt,
  emptyMetrics, findCell, REGIONS, REQUEST_LIMITS, scopeMaterial,
  SHAKEDOWN_PREFIX, type NativeMetrics,
} from "./scenario.js";

type Environment = CloudflareAuthorityEnv & {
  P7_TOKEN: string;
  P7_SCOPE_ID: string;
  P7_RUN_ID: string;
  P7_JWK: string;
  P7_DEADLINE: string;
  P7_CLEANUP_DEADLINE?: string;
};
type Context = Parameters<ReturnType<typeof createCloudflareAuthority>["fetch"]>[2];
type Slot = {
  metrics: NativeMetrics; maximumCalls: number; diagnostics?: unknown; busy: boolean;
  storageFailure?: { operation: string; name: string; code: number | null };
};
type Route = keyof typeof REQUEST_LIMITS;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const maximumPutBytes = 4 * 1024 * 1024;
const ownedPrefixes = [`${DATA_PREFIX}/`, "auth-v1/", CONTROL_PREFIX, SHAKEDOWN_PREFIX, "p7-probes/"];

function permitted(key: string): boolean {
  return !key.includes("..") && ownedPrefixes.some((prefix) => key.startsWith(prefix));
}

export function meteredBucket(bucket: R2BucketBinding, slot: Slot): R2BucketBinding {
  function failed(operation: string, error: unknown) {
    slot.metrics.errors += 1;
    const code = error instanceof Error
      ? error.message.match(/\((1\d{3,5})\)|\bcode[ :=]+(1\d{3,5})\b/i) : null;
    slot.storageFailure ??= {
      operation, name: error instanceof Error ? error.name : "unknown",
      code: code ? Number(code[1] ?? code[2]) : null,
    };
  }
  function admit(key: string, count = 1) {
    if (!permitted(key)) throw new Error("Object key is outside the owned prefixes");
    if (slot.metrics.calls + count > slot.maximumCalls) throw new Error("Request operation budget exhausted");
    slot.metrics.calls += count;
  }
  return {
    async get(key) {
      admit(key);
      slot.metrics.gets += 1;
      try {
        const object = await bucket.get(key);
        return object && {
          etag: object.etag,
          async arrayBuffer() {
            try {
              const bytes = await object.arrayBuffer();
              slot.metrics.readBytes += bytes.byteLength;
              return bytes;
            } catch (error) { failed("read-body", error); throw error; }
          },
        };
      } catch (error) { failed("get", error); throw error; }
    },
    async put(key, value, options) {
      admit(key);
      if (slot.metrics.offeredPutBytes + value.byteLength > maximumPutBytes) {
        throw new Error("Request byte budget exhausted");
      }
      slot.metrics.puts += 1;
      slot.metrics.offeredPutBytes += value.byteLength;
      try {
        const result = await bucket.put(key, value, options);
        if (!result) slot.metrics.conditionalRejections += 1;
        return result;
      } catch (error) { failed("put", error); throw error; }
    },
    async delete(input) {
      const keys = typeof input === "string" ? [input] : input;
      if (keys.some((key) => !permitted(key))) throw new Error("Deletion is outside the owned prefixes");
      admit(keys[0] ?? `${CONTROL_PREFIX}empty`, keys.length);
      slot.metrics.deletes += keys.length;
      try { await bucket.delete(input); }
      catch (error) { failed("delete", error); throw error; }
    },
    async list(options) {
      admit(options?.prefix || `${CONTROL_PREFIX}list`);
      slot.metrics.lists += 1;
      try { return await bucket.list(options); }
      catch (error) { failed("list", error); throw error; }
    },
  };
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("JSON body required");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.byteLength;
    if (length > maximumPutBytes) {
      await reader.cancel();
      throw new Error("Request body exceeds the benchmark limit");
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const value: unknown = JSON.parse(decoder.decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON object required");
  return value as Record<string, unknown>;
}

function authorised(request: Request, token: string | undefined) {
  const candidate = request.headers.get("x-p7-token") ?? "";
  if (!token || candidate.length !== token.length) return false;
  let difference = 0;
  for (let index = 0; index < token.length; index += 1) {
    difference |= candidate.charCodeAt(index) ^ token.charCodeAt(index);
  }
  return difference === 0;
}

function routeFor(pathname: string): Route {
  if (/^\/api\/collections\//.test(pathname)) return "mutation";
  if (pathname === "/p7/verify") return "verify";
  if (pathname === "/p7/final") return "final";
  if (pathname === "/p7/probe") return "probe";
  if (pathname === "/p7/fixtures") return "fixture";
  if (pathname === "/p7/cleanup") return "cleanup";
  if (pathname.startsWith("/api/")) return "authentication";
  return "control";
}

async function freshScope(env: Environment, bucket: R2BucketBinding) {
  return createAuthorityScopeRuntime(
    new PrefixObjectStore(new R2ObjectStore(bucket), DATA_PREFIX),
    [await scopeMaterial(env.THIMBLE_MASTER_KEY, env.P7_SCOPE_ID)],
    configuration().indexes,
  );
}

async function verify(
  env: Environment, bucket: R2BucketBinding, input: Record<string, unknown>, final: boolean,
) {
  const cell = findCell(input.collection);
  const step = Number(input.step);
  const revision = Number(input.revision);
  if (!Number.isInteger(step) || step < -1 || step >= 35 || !Number.isInteger(revision) || revision < 1) {
    throw new Error("Invalid verification expectation");
  }
  const scope = await freshScope(env, bucket);
  const engine = cell.layout === "trie" ? scope.trie : scope.snapshot;
  const documents = final ? await engine.scan(cell.collection) : [
    await engine.get(cell.collection, "note-000000"),
  ];
  const headKey = cell.layout === "trie" ? trieHeadKey : snapshotHeadKey;
  const headObject = await scope.store.get(headKey(cell.collection));
  const head = headObject ? JSON.parse(decoder.decode(headObject.bytes)) as {
    revision: number; indexes?: SecondaryIndexReferences;
  } : null;
  const expected = documentAt(cell.count, 0, step);
  const actual = documents.find((document) => document?.id === expected.id) ?? null;
  const documentMatches = canonical(actual) === canonical(expected);
  const indexes: Array<{ name: string; ok: boolean; hash: string }> = [];
  for (const definition of configuration().indexes[cell.collection] ?? []) {
    const reference = head?.indexes?.[definition.name];
    if (!reference) {
      indexes.push({ name: definition.name, ok: false, hash: "" });
      continue;
    }
    const key = (cell.layout === "trie" ? trieIndexKey : snapshotIndexKey)(
      cell.collection, definition.name, reference.hash,
    );
    const object = await scope.store.get(key);
    if (!object) {
      indexes.push({ name: definition.name, ok: false, hash: "" });
      continue;
    }
    const page = secondaryIndexPageFromJson(JSON.parse(decoder.decode(object.bytes)));
    const entries = page.entries.filter((entry) => entry.ids.includes(expected.id));
    const projection = Object.fromEntries([
      ...definition.fields, ...definition.include!,
    ].map((field) => [field, expected[field]]));
    let ok = canonical(page.definition) === canonical(definition) &&
      entries.length === 1 &&
      canonical(entries[0]!.values) === canonical(definition.fields.map((field) => expected[field])) &&
      canonical(page.projections?.[expected.id]) === canonical({ id: expected.id, ...projection });
    if (final) {
      const expectedDocuments = Array.from({ length: cell.count }, (_, index) =>
        documentAt(cell.count, index, step));
      ok = ok && canonical(page) === canonical(buildSecondaryIndexPage(definition, expectedDocuments));
    }
    indexes.push({ name: definition.name, ok, hash: await digest(canonical(page)) });
  }
  const allDocumentsMatch = !final || (
    documents.length === cell.count &&
    documents.every((document, index) =>
      canonical(document) === canonical(documentAt(cell.count, index, step)))
  );
  return {
    ok: documentMatches && head?.revision === revision &&
      indexes.every((index) => index.ok) && allDocumentsMatch,
    documentMatches, allDocumentsMatch,
    expectedRevision: revision, actualRevision: head?.revision ?? null,
    actualDocument: actual, indexes,
    ...(final ? {
      documentCount: documents.length,
      documentsSha256: await digest(canonical(documents)),
    } : {}),
    freshStore: true, httpCache: false, applicationCache: false,
  };
}

async function probe(env: Environment, bucket: R2BucketBinding, input: Record<string, unknown>) {
  const cell = findCell(input.collection);
  const key = `p7-probes/${cell.collection}/conditional`;
  const results = await Promise.all(["first", "second"].map((value) =>
    bucket.put(key, encoder.encode(value), { onlyIf: { etagDoesNotMatch: "*" } })));
  const winnerCount = results.filter(Boolean).length;
  const before = await bucket.get(key);
  if (!before) throw new Error("Conditional probe has no winner");
  const updated = await bucket.put(key, encoder.encode("updated"), { onlyIf: { etagMatches: before.etag } });
  const stale = await bucket.put(key, encoder.encode("stale"), { onlyIf: { etagMatches: before.etag } });
  const after = await bucket.get(key);
  const unchangedAfterStale = after ? decoder.decode(await after.arrayBuffer()) === "updated" : false;
  const collection = `probe-${cell.collection}`;
  const left = await freshScope(env, bucket);
  const right = await freshScope(env, bucket);
  const first = cell.layout === "trie" ? left.trie : left.snapshot;
  const second = cell.layout === "trie" ? right.trie : right.snapshot;
  const writes = await Promise.allSettled([
    first.put(collection, "left", { id: "left", value: 1 }),
    second.put(collection, "right", { id: "right", value: 2 }),
  ]);
  const fresh = await freshScope(env, bucket);
  const documents = await (cell.layout === "trie" ? fresh.trie : fresh.snapshot).scan(collection);
  const acknowledged = writes.filter((result) => result.status === "fulfilled").length;
  const retained = ["left", "right"].filter((id, index) =>
    writes[index]?.status === "fulfilled" && documents.some((document) => document.id === id)).length;
  return {
    ok: winnerCount === 1 && Boolean(updated) && stale === null && unchangedAfterStale &&
      acknowledged === 2 && retained === 2,
    winnerCount, staleRejected: stale === null, unchangedAfterStale,
    concurrentWrites: writes.map((result) => result.status),
    acknowledged, retained, documentCount: documents.length,
  };
}

export function createHarness() {
  const authorities = new Map<string, {
    slot: Slot; authority: ReturnType<typeof createCloudflareAuthority>; bucket: R2BucketBinding;
  }>();
  let instance: string | undefined;
  return {
    async fetch(request: Request, env: Environment, context: Context): Promise<Response> {
      instance ??= crypto.randomUUID();
      const url = new URL(request.url);
      if (url.pathname === "/p7/jwks" && request.method === "GET") return json({ keys: [JSON.parse(env.P7_JWK)] });
      if (!authorised(request, env.P7_TOKEN)) return json({ error: "unauthorised" }, 401);
      const route = routeFor(url.pathname);
      const collectionMatch = /^\/api\/collections\/([^/]+)\/documents\/note-000000$/.exec(url.pathname);
      if (route === "mutation" && (!collectionMatch || request.method !== "POST")) return json({ error: "route" }, 404);
      let lane: ReturnType<typeof authorities.get>;
      if (collectionMatch) {
        const cell = findCell(collectionMatch[1]);
        const key = `${env.P7_RUN_ID}:${cell.collection}`;
        lane = authorities.get(key);
        if (!lane) {
          const slot: Slot = { metrics: emptyMetrics(), maximumCalls: REQUEST_LIMITS.mutation, busy: false };
          const bucket = meteredBucket(env.DB, slot);
          const config = configuration();
          const authority = createCloudflareAuthority({
            collectionLayouts: config.layouts, collectionIndexes: config.indexes,
            readBundles: true,
            onRequestDiagnostics(record) { slot.diagnostics = record; },
          });
          lane = { slot, authority, bucket };
          authorities.set(key, lane);
        }
      }
      const slot = lane?.slot ?? { metrics: emptyMetrics(), maximumCalls: REQUEST_LIMITS[route], busy: false };
      if (slot.busy) return json({ error: "fixture-already-active" }, 409);
      slot.busy = true;
      slot.metrics = emptyMetrics();
      delete slot.diagnostics;
      delete slot.storageFailure;
      const bucket = lane?.bucket ?? meteredBucket(env.DB, slot);
      let response: Response;
      try {
        const cleanup = url.pathname === "/p7/cleanup";
        const deadline = Number(env.P7_CLEANUP_DEADLINE ?? env.P7_DEADLINE);
        if (!cleanup && Date.now() >= deadline) throw new Error("Execution deadline reached");
        if ((route === "mutation" || route === "probe" || url.pathname === "/p7/fixtures") &&
            Date.now() >= Number(env.P7_DEADLINE)) throw new Error("Trial admission deadline reached");
        if (url.pathname.startsWith("/api/")) {
          if (!collectionMatch && !(
            (request.method === "POST" && url.pathname === "/api/auth/oidc/p7/session") ||
            (request.method === "GET" && (url.pathname === "/api/config" || /^\/api\/keys\/[^/]+$/.test(url.pathname)))
          )) return json({ error: "route" }, 404);
          const config = configuration();
          const authority = lane?.authority ?? createCloudflareAuthority({
            collectionLayouts: config.layouts, collectionIndexes: config.indexes, readBundles: true,
          });
          response = await authority.fetch(request, { ...env, DB: bucket, AUTH_DB: bucket }, context);
        } else if (url.pathname === "/p7/health" && request.method === "GET") {
          response = json({ runId: env.P7_RUN_ID, authority: "production", smartPlacement: false, instance });
        } else if (url.pathname === "/p7/fixtures" && request.method === "POST") {
          const input = await body(request);
          if (!Array.isArray(input.objects) || input.objects.length > 32 || !input.objects.length) throw new Error("Invalid fixture batch");
          const prefix = `${DATA_PREFIX}/${scopeStoragePrefix(env.P7_SCOPE_ID)}/`;
          const objects = input.objects.map((item: unknown) => {
            if (!item || typeof item !== "object") throw new Error("Invalid fixture object");
            const { key, bytes } = item as { key: unknown; bytes: unknown };
            if (typeof key !== "string" || !key.startsWith(prefix) || !permitted(key) ||
                typeof bytes !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytes)) throw new Error("Invalid fixture object");
            return { key, bytes: Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0)) };
          });
          const results = [];
          for (let offset = 0; offset < objects.length; offset += 4) {
            results.push(...await Promise.all(objects.slice(offset, offset + 4).map(async (object) => ({
              key: object.key,
              created: Boolean(await bucket.put(object.key, object.bytes, { onlyIf: { etagDoesNotMatch: "*" } })),
            }))));
          }
          response = json({ objects: results });
        } else if ((url.pathname === "/p7/verify" || url.pathname === "/p7/final") && request.method === "POST") {
          response = json(await verify(env, bucket, await body(request), url.pathname === "/p7/final"));
        } else if (url.pathname === "/p7/probe" && request.method === "POST") {
          response = json(await probe(env, bucket, await body(request)));
        } else if (url.pathname === "/p7/claim" && request.method === "POST") {
          const input = await body(request);
          if (!REGIONS.includes(input.region as typeof REGIONS[number])) throw new Error("Invalid caller region");
          const result = await bucket.put(`${CONTROL_PREFIX}claims/${input.region}.json`, encoder.encode(JSON.stringify({
            region: input.region, runId: env.P7_RUN_ID,
            ...(input.runtime && typeof input.runtime === "object" ? {
              runtime: {
                node: String((input.runtime as Record<string, unknown>).node).slice(0, 32),
                architecture: String((input.runtime as Record<string, unknown>).architecture).slice(0, 16),
                platform: String((input.runtime as Record<string, unknown>).platform).slice(0, 16),
              },
            } : {}),
            ...(typeof input.runnerSha256 === "string" && /^[a-f0-9]{64}$/.test(input.runnerSha256) ? {
              runnerSha256: input.runnerSha256,
            } : {}),
          })), { onlyIf: { etagDoesNotMatch: "*" } });
          response = json({ claimed: Boolean(result) }, result ? 200 : 409);
        } else if (url.pathname === "/p7/command" && request.method === "GET") {
          const object = await bucket.get(`${CONTROL_PREFIX}command.json`);
          response = object ? new Response(await object.arrayBuffer(), { headers: { "content-type": "application/json" } }) : json({ kind: "wait" });
        } else if (url.pathname === "/p7/command" && request.method === "POST") {
          const input = await body(request);
          await bucket.put(`${CONTROL_PREFIX}command.json`, encoder.encode(JSON.stringify(input)));
          response = json({ stored: true });
        } else if (url.pathname === "/p7/begin-pair" && request.method === "POST") {
          const input = await body(request);
          const cell = findCell(input.collection);
          if (cell.region !== input.region || !Number.isInteger(input.step) ||
              Number(input.step) < 0 || Number(input.step) >= 35) throw new Error("Invalid pair intent");
          const commandObject = await bucket.get(`${CONTROL_PREFIX}command.json`);
          const command = commandObject ? JSON.parse(decoder.decode(await commandObject.arrayBuffer())) as {
            kind: string; replicate: number;
          } : null;
          if (Date.now() >= Number(env.P7_DEADLINE) ||
              command?.kind !== "run" || command.replicate !== cell.replicate) {
            response = json({ allowed: false });
          } else {
            const result = await bucket.put(
              `${CONTROL_PREFIX}intents/${cell.region}/${cell.collection}/step-${String(input.step).padStart(2, "0")}.json`,
              encoder.encode(JSON.stringify({ kind: "pair-intent", ...input })),
              { onlyIf: { etagDoesNotMatch: "*" } },
            );
            response = json({ allowed: Boolean(result) }, result ? 200 : 409);
          }
        } else if (url.pathname === "/p7/result" && request.method === "POST") {
          const input = await body(request);
          if (typeof input.key !== "string" || !/^(frames|done|fatal|drained|qualification)\/[a-z0-9_/-]+\.json$/.test(input.key)) throw new Error("Invalid result key");
          const result = await bucket.put(`${CONTROL_PREFIX}${input.key}`, encoder.encode(JSON.stringify(input.value)), {
            onlyIf: { etagDoesNotMatch: "*" },
          });
          response = json({ stored: Boolean(result) }, result ? 200 : 409);
        } else if (url.pathname === "/p7/results" && request.method === "GET") {
          const page = await bucket.list({
            prefix: url.searchParams.get("scope") === "shakedown" ? SHAKEDOWN_PREFIX : CONTROL_PREFIX,
            limit: 1000,
            ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
          });
          response = json({
            objects: page.objects.map((object) => ({ key: object.key })),
            truncated: page.truncated, ...(page.truncated ? { cursor: page.cursor } : {}),
          });
        } else if (url.pathname === "/p7/results" && request.method === "POST") {
          const input = await body(request);
          if (!Array.isArray(input.keys) || input.keys.length > 32 ||
              input.keys.some((key) => typeof key !== "string" ||
                !(key.startsWith(CONTROL_PREFIX) || key.startsWith(SHAKEDOWN_PREFIX)) || !permitted(key))) {
            throw new Error("Invalid result batch");
          }
          const values = [];
          let failure: PromiseRejectedResult | undefined;
          for (let offset = 0; offset < input.keys.length; offset += 4) {
            const outcomes = await Promise.allSettled((input.keys as string[]).slice(offset, offset + 4).map(async (key) => {
              const object = await bucket.get(key);
              return { key, value: object ? JSON.parse(decoder.decode(await object.arrayBuffer())) : null };
            }));
            failure ??= outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
            values.push(...outcomes.filter((outcome) => outcome.status === "fulfilled")
              .map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value));
          }
          if (failure) throw failure.reason;
          response = json({ values });
        } else if (url.pathname === "/p7/shakedown" && request.method === "POST") {
          const input = await body(request);
          if (input.cleanup === true) {
            const page = await bucket.list({ prefix: SHAKEDOWN_PREFIX, limit: 31 });
            if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
            response = json({ deleted: page.objects.length });
          } else {
            if (!Array.isArray(input.records) || input.records.length > 32 || !input.records.length) {
              throw new Error("Invalid shakedown batch");
            }
            for (const record of input.records as Array<{ key: string; value: unknown }>) {
              if (!/^p7-shakedown\/frames\/[a-z0-9/-]+\.json$/.test(record.key)) throw new Error("Invalid shakedown key");
            }
            for (const record of input.records as Array<{ key: string; value: unknown }>) {
              const created = await bucket.put(record.key, encoder.encode(JSON.stringify(record.value)), {
                onlyIf: { etagDoesNotMatch: "*" },
              });
              if (!created) throw new Error("Shakedown records cannot be replaced");
            }
            response = json({ stored: input.records.length });
          }
        } else if (url.pathname === "/p7/asset" && request.method === "POST") {
          const input = await body(request);
          if (typeof input.source !== "string" || encoder.encode(input.source).byteLength > 1024 * 1024) throw new Error("Invalid runner source");
          const result = await bucket.put(`${CONTROL_PREFIX}runner.mjs`, encoder.encode(input.source), {
            onlyIf: { etagDoesNotMatch: "*" },
          });
          response = json({ stored: Boolean(result), sha256: await digest(input.source) }, result ? 200 : 409);
        } else if (url.pathname === "/p7/runner.mjs" && request.method === "GET") {
          const object = await bucket.get(`${CONTROL_PREFIX}runner.mjs`);
          response = object ? new Response(await object.arrayBuffer(), { headers: { "content-type": "application/javascript" } }) : json({ error: "missing" }, 404);
        } else if (cleanup && request.method === "POST") {
          const page = await bucket.list({ limit: 500 });
          if (page.objects.some((object) => !permitted(object.key))) throw new Error("Unexpected object prevents allowlisted cleanup");
          if (page.objects.length) await bucket.delete(page.objects.map((object) => object.key));
          response = json({ deleted: page.objects.length, truncated: page.truncated });
        } else response = json({ error: "route" }, 404);
      } catch (error) {
        response = json({
          error: "benchmark-request-failed",
          category: error instanceof Error ? error.name : "unknown",
          classification: slot.storageFailure ? "storage" :
            error instanceof Error && /budget|deadline/.test(error.message) ? "budget" : "harness",
          ...(slot.storageFailure ? { storageFailure: slot.storageFailure } : {}),
          calls: slot.metrics.calls, maximumCalls: slot.maximumCalls,
        }, 500);
      } finally { slot.busy = false; }
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      headers.set("x-p7-metrics", JSON.stringify(slot.metrics));
      headers.set("x-p7-operation-limit", String(slot.maximumCalls));
      headers.set("x-p7-instance", instance);
      const cf = (request as Request & { cf?: { colo?: string } }).cf;
      headers.set("x-p7-ingress-colo", cf?.colo ?? "unknown");
      if (slot.diagnostics) headers.set("x-p7-diagnostics", JSON.stringify(slot.diagnostics));
      return new Response(response.body, { status: response.status, headers });
    },
  };
}

export default createHarness();
