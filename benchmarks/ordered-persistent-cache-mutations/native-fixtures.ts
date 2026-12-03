import { IndexedDbObjectCache, MemoryObjectCache, TieredObjectCache } from "../../src/browser/cache.js";
import {
  bounded, deferred, describe, entry, flush, runTrial, type Policy,
} from "./fixtures.js";

export const encryptedScenarios = [
  "late-set-newer-set", "late-set-destroy", "late-clear-set",
  "late-destroy-set", "multi-key-clear", "unrelated-overlap",
] as const;
async function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error);
  });
}
async function inspect(databaseName: string, persistent: IndexedDbObjectCache) {
  const database = await request(indexedDB.open(databaseName, 2));
  try {
    const rows = await request(database.transaction("objects").objectStore("objects")
      .index("namespace").getAll(IDBKeyRange.only("p14"))) as Array<{
        key: string; iv: ArrayBuffer; ciphertext: ArrayBuffer; value?: unknown;
      }>;
    const values = await Promise.all(rows.map((row) => persistent.get(row.key)));
    const deviceKey = await request(database.transaction("keys").objectStore("keys")
      .get("p14:device-cache-key"));
    return {
      rows: rows.length, decrypted: await describe(values.filter((value) => value !== null)),
      missing: values.filter((value) => value === null).length,
      encrypted: rows.every((row) => row.iv.byteLength === 12 &&
        row.ciphertext.byteLength >= 16 && !("value" in row)),
      deviceKeyPresent: Boolean(deviceKey),
    };
  } finally { database.close(); }
}
async function close(databaseName: string, persistent: IndexedDbObjectCache) {
  persistent.close();
  await bounded(new Promise<void>((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase(databaseName);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error);
  }), "Native database cleanup");
}
export async function runEncryptedScenario(
  scenario: typeof encryptedScenarios[number], policy: Policy,
) {
  const databaseName = `p14-${crypto.randomUUID()}`;
  const boundedAdapter = encryptedScenarios.indexOf(scenario) % 2 === 0;
  const persistent = new IndexedDbObjectCache("p14", databaseName,
    boundedAdapter ? { maxEntries: 64, maxBytes: 1048576 } : undefined);
  try {
    const result = await runTrial(TieredObjectCache, scenario, policy, "head", "newest-ready-first", { delegate: persistent });
    const stored = await inspect(databaseName, persistent);
    return {
      result, stored, boundedAdapter,
      correct: result.correct && result.ordered && stored.encrypted && stored.missing === 0 &&
        JSON.stringify(stored.decrypted) === JSON.stringify(result.expectedPersistent) &&
        stored.deviceKeyPresent === (scenario !== "late-set-destroy"),
    };
  } finally { await close(databaseName, persistent); }
}
export async function runLateCrypto(later: "set" | "delete", policy: Policy) {
  const databaseName = `p14-crypto-${crypto.randomUUID()}`;
  const boundedAdapter = later === "set";
  const persistent = new IndexedDbObjectCache("p14", databaseName,
    boundedAdapter ? { maxEntries: 64, maxBytes: 1048576 } : undefined);
  const entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt;
  const pending: Promise<void>[] = [];
  let first = true, laterStarted = false, encryptCalls = 0;
  try {
    await persistent.set(entry("head", 0));
    await persistent.delete(entry("head", 0).key);
    const set = persistent.set.bind(persistent), remove = persistent.delete.bind(persistent);
    persistent.set = (value) => {
      if (value.checkedAt === 200) laterStarted = true;
      return set(value);
    };
    persistent.delete = (key) => { laterStarted = true; return remove(key); };
    crypto.subtle.encrypt = async (...parameters: Parameters<SubtleCrypto["encrypt"]>) => {
      encryptCalls += 1;
      if (first) { first = false; entered.resolve(); await release.promise; }
      return encrypt.apply(crypto.subtle, parameters);
    };
    const cache = new TieredObjectCache(new MemoryObjectCache(), persistent, policy);
    pending.push(cache.set(entry("head", 1)));
    await bounded(entered.promise, "First encryption");
    pending.push(later === "set" ? cache.set(entry("head", 2)) : cache.delete(entry("head", 1).key));
    await flush();
    const laterStartedWhileHeld = laterStarted;
    release.resolve();
    await bounded(Promise.all(pending), "Late encryption mutations");
    crypto.subtle.encrypt = encrypt;
    cache.clearMemory();
    const returned = await cache.get(entry("head", 1).key);
    const actual = returned ? await describe([returned]) : [];
    const expected = later === "set" ? await describe([entry("head", 2)]) : [];
    const stored = await inspect(databaseName, persistent);
    return {
      later, policy, boundedAdapter, laterStartedWhileHeld, encryptCalls, actual, expected, stored,
      correct: !laterStartedWhileHeld && JSON.stringify(actual) === JSON.stringify(expected) &&
        JSON.stringify(stored.decrypted) === JSON.stringify(expected) && stored.missing === 0 &&
        stored.encrypted && stored.deviceKeyPresent && encryptCalls === (later === "set" ? 2 : 1),
    };
  } finally {
    release.resolve(); crypto.subtle.encrypt = encrypt;
    await bounded(Promise.all(pending), "Crypto fixture cleanup");
    await close(databaseName, persistent);
  }
}
