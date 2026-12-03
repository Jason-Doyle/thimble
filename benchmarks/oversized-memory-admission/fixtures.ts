import type {
  CachedJsonObject, PersistentObjectCache,
} from "../../src/browser/cache.js";

export type CacheModule = Pick<typeof import("../../src/browser/cache.js"),
  "MemoryObjectCache" | "NamespacedMemoryObjectCache" | "TieredObjectCache">;
export const scenarios = [
  "oversized-new", "oversized-replacement", "repeated-oversized",
  "oversized-after-hit", "oversized-key", "oversized-etag", "one-byte-over",
  "persistent-hydration", "persistent-failure", "shared-namespaces",
  "exact-byte-fit", "ordinary-byte-pressure", "ordinary-entry-pressure",
  "warm-hit-copy", "replacement-only", "disabled-policy",
] as const;
export type Scenario = typeof scenarios[number];
export type Payload = "ascii" | "multibyte";
export type Policy = "content" | "locations";
const copy = globalThis.structuredClone.bind(globalThis);
const encoder = new TextEncoder();
const equal = (first: unknown, second: unknown) =>
  JSON.stringify(first) === JSON.stringify(second);

export function entry(
  key: string, payload = "kept", revision = 1,
): CachedJsonObject {
  return {
    key, etag: `v${revision}`, value: { kind: "branch", revision, payload },
    cachedAt: revision, checkedAt: revision, immutable: true,
  };
}

export function accountedBytes(value: CachedJsonObject): number {
  return encoder.encode(JSON.stringify(value.value)).byteLength +
    value.key.length + value.etag.length + 48;
}

export function sizedEntry(
  key: string, bytes: number, payload: Payload = "ascii",
): CachedJsonObject {
  const result = entry(key, "", 2);
  const remaining = bytes - accountedBytes(result);
  if (remaining < 0) throw new Error("Requested size is smaller than metadata");
  const character = payload === "ascii" ? "x" : "\ud83d\udca1";
  const width = encoder.encode(character).byteLength;
  (result.value as { payload: string }).payload =
    character.repeat(Math.floor(remaining / width)) + "x".repeat(remaining % width);
  if (accountedBytes(result) !== bytes) throw new Error("Inexact fixture size");
  return result;
}

export class CountingPersistent implements PersistentObjectCache {
  readonly entries = new Map<string, CachedJsonObject>();
  readonly operations: Array<{ operation: string; key?: string; bytes?: number }> = [];
  failWrites = false;
  async get(key: string) {
    this.operations.push({ operation: "get", key });
    return copy(this.entries.get(key) ?? null);
  }
  async set(value: CachedJsonObject) {
    this.operations.push({ operation: "set", key: value.key, bytes: accountedBytes(value) });
    if (this.failWrites) throw new Error("Injected persistent write failure");
    this.entries.set(value.key, copy(value));
  }
  async delete(key: string) {
    this.operations.push({ operation: "delete", key });
    this.entries.delete(key);
  }
  async clear() { this.operations.push({ operation: "clear" }); this.entries.clear(); }
  async destroy() { this.operations.push({ operation: "destroy" }); this.entries.clear(); }
}

function residentEntries(memory: InstanceType<CacheModule["MemoryObjectCache"]>) {
  const internal = memory as unknown as {
    entries: Map<string, { entry: CachedJsonObject; bytes: number }>;
  };
  return copy([...internal.entries.values()].map(({ entry }) => entry));
}

async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function describeEntries(values: CachedJsonObject[]) {
  return Promise.all(values.map(async (value) => ({
    key: value.key, etag: value.etag, cachedAt: value.cachedAt,
    checkedAt: value.checkedAt, immutable: value.immutable,
    bytes: accountedBytes(value), valueSha256: await digest(value.value),
  })));
}

export async function runTrial(
  classes: CacheModule, scenario: Scenario, maxBytes = 512,
  payload: Payload = "ascii", policy: Policy = "content",
) {
  let phase: "setup" | "action" = "setup";
  const memoryOperations: Array<{
    phase: string; operation: string; key?: string; bytes?: number;
  }> = [];
  const copies: Array<{ phase: string; key: string; bytes: number; oversized: boolean }> = [];
  class RecordingMemory extends classes.MemoryObjectCache {
    override get(key: string) {
      memoryOperations.push({ phase, operation: "get", key });
      return super.get(key);
    }
    override set(value: CachedJsonObject) {
      memoryOperations.push({ phase, operation: "set", key: value.key, bytes: accountedBytes(value) });
      super.set(value);
    }
    override delete(key: string) {
      memoryOperations.push({ phase, operation: "delete", key });
      super.delete(key);
    }
  }
  const maxEntries = scenario === "ordinary-entry-pressure" ||
    scenario === "oversized-after-hit" ? 2 : 8;
  const memory = new RecordingMemory(maxEntries, maxBytes);
  const shared = scenario === "shared-namespaces";
  const primary = shared ? new classes.NamespacedMemoryObjectCache("first", memory) : memory;
  const other = shared ? new classes.NamespacedMemoryObjectCache("second", memory) : memory;
  const persistent = new CountingPersistent();
  const cache = new classes.TieredObjectCache(
    primary, persistent, scenario === "disabled-policy" ? "none" : policy,
  );
  const small = payload === "ascii" ? "xx" : "\ud83d\udca1\ud83d\udca1";
  const first = entry("hot-a/HEAD.json", small);
  const second = entry("hot-b/HEAD.json", small);
  const fitting = entry("fitting/HEAD.json", small, 2);
  let incoming = sizedEntry("incoming/HEAD.json", maxBytes + 256, payload);
  if (scenario === "oversized-replacement") incoming = sizedEntry(first.key, maxBytes + 256, payload);
  if (scenario === "oversized-key") incoming = entry(`${"k".repeat(maxBytes)}/HEAD.json`, small, 2);
  if (scenario === "oversized-etag") incoming = { ...entry(incoming.key, small, 2), etag: "e".repeat(maxBytes) };
  if (scenario === "one-byte-over") incoming = sizedEntry(incoming.key, maxBytes + 1, payload);
  if (scenario === "exact-byte-fit") incoming = sizedEntry(incoming.key, maxBytes, payload);
  if (scenario === "ordinary-byte-pressure") {
    incoming = sizedEntry(incoming.key, maxBytes - accountedBytes(second), payload);
  }
  if (scenario === "ordinary-entry-pressure") incoming = fitting;
  const attempts = scenario === "repeated-oversized"
    ? Array.from({ length: 4 }, (_, index) =>
      sizedEntry(`incoming-${index}/HEAD.json`, maxBytes + 256, payload))
    : [incoming];
  const previousClone = globalThis.structuredClone;
  globalThis.structuredClone = ((value: CachedJsonObject, options?: StructuredSerializeOptions) => {
    const result = copy(value, options);
    copies.push({
      phase, key: value.key, bytes: encoder.encode(JSON.stringify(value)).byteLength,
      oversized: accountedBytes(value) > maxBytes,
    });
    return result;
  }) as typeof structuredClone;
  try {
    if (scenario === "replacement-only") primary.set(entry(incoming.key, small));
    else { primary.set(first); other.set(second); }
    const before = residentEntries(memory);
    const beforeStats = memory.stats();
    let expectedAdmission = copy(before);
    let expectedFinal = copy(before);
    let expectedPersistent: CachedJsonObject[] = [];
    let readResult: CachedJsonObject | null = null;
    let expectedRead: CachedJsonObject | null = null;
    if (scenario === "persistent-hydration") persistent.entries.set(incoming.key, copy(incoming));
    persistent.failWrites = scenario === "persistent-failure";
    phase = "action";
    if (scenario === "warm-hit-copy" || scenario === "oversized-after-hit") {
      const returned = await cache.get(first.key);
      readResult = copy(returned);
      expectedRead = first;
      if (scenario === "warm-hit-copy" && returned) {
        (returned.value as { payload: string }).payload = "caller-mutated";
      }
      expectedAdmission = [second, first];
      expectedFinal = [second, first];
    }
    if (scenario === "persistent-hydration") {
      readResult = await cache.get(incoming.key);
      expectedRead = incoming;
      expectedPersistent = [incoming];
    } else if (scenario === "disabled-policy") {
      await cache.set(incoming);
      readResult = await cache.get(incoming.key);
    } else if (scenario !== "warm-hit-copy") {
      for (const attempt of attempts) await cache.set(attempt);
      if (!persistent.failWrites) expectedPersistent = attempts;
    }
    if (scenario === "oversized-replacement") expectedAdmission = [second];
    if (scenario === "replacement-only") expectedAdmission = [];
    if (scenario === "exact-byte-fit") expectedAdmission = [incoming];
    if (scenario === "ordinary-byte-pressure" || scenario === "ordinary-entry-pressure") {
      expectedAdmission = [second, incoming];
    }
    if (scenario !== "warm-hit-copy") expectedFinal = copy(expectedAdmission);
    const afterAdmission = residentEntries(memory);
    const admissionStats = memory.stats();
    if (scenario === "oversized-after-hit") {
      await cache.set(fitting);
      expectedPersistent.push(fitting);
      expectedFinal = [first, fitting];
    }
    const retained = residentEntries(memory);
    const persisted = copy([...persistent.entries.values()]);
    const stats = memory.stats();
    const metrics = cache.metrics();
    const correct = equal(afterAdmission, expectedAdmission) && equal(retained, expectedFinal) &&
      equal(persisted, expectedPersistent) && equal(readResult, expectedRead) &&
      stats.bytes <= maxBytes && stats.entries <= maxEntries;
    return {
      scenario, maxBytes, maxEntries, payload, policy, correct,
      before: await describeEntries(before), beforeStats,
      incoming: await describeEntries(attempts),
      afterAdmission: await describeEntries(afterAdmission), admissionStats,
      expectedAdmission: await describeEntries(expectedAdmission),
      retained: await describeEntries(retained), expectedFinal: await describeEntries(expectedFinal),
      persisted: await describeEntries(persisted),
      expectedPersistent: await describeEntries(expectedPersistent),
      readResult, expectedRead, stats, metrics,
      persistentOperations: copy(persistent.operations),
      memoryOperations: memoryOperations.filter((operation) => operation.phase === "action"),
      copies: copies.filter((operation) => operation.phase === "action"),
    };
  } finally {
    globalThis.structuredClone = previousClone;
  }
}

export function connectionConfig(scopeId: string, policy: Policy, layout: "trie" | "snapshot") {
  return {
    name: "Memory admission fixture", provider: "local", readBaseUrl: "/api/objects",
    headTtlMs: 60_000, cachePolicy: policy, collectionLayouts: { notes: layout },
    layoutGeneration: "generation-1", csrfToken: "fixture-token",
    user: { id: "fixture-user", provider: "dev", roles: [], tenants: [], identities: [] },
    scope: { id: scopeId, encrypted: false, keyId: null, keyEndpoint: null },
  };
}
