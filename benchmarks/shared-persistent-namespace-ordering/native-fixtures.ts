import { IndexedDbObjectCache, type CachedJsonObject } from "../../src/browser/cache.js";
import { bounded, currentRuntime, runTrial, type Backend, type Policy } from "./fixtures.js";
import { runFactoryCase } from "./factory-fixtures.js";

export const encryptedScenarios = [
  "concurrent-distinct-sets", "late-set-delete", "late-delete-set", "late-set-clear",
  "late-clear-set", "independent-key-progress", "foreign-namespace-progress", "cleanup-failure",
] as const;

class EncryptedBackend implements Backend {
  private readonly name = `p16-native-${crypto.randomUUID()}`;
  private readonly namespace = "p16-encrypted-delegate";
  private readonly raw = new IndexedDbObjectCache(this.namespace, this.name);
  readonly evidence = { snapshots: 0, rowsChecked: 0, encryptedRowsOnly: true, nonExtractableAesKey: true };
  read(key: string) { return this.raw.get(key); }
  write(value: CachedJsonObject) { return this.raw.set(value); }
  remove(key: string) { return this.raw.delete(key); }
  async snapshot() {
    const inspectable = this.raw as unknown as {
      database(): Promise<IDBDatabase>; deviceKey(database: IDBDatabase): Promise<CryptoKey>;
    };
    const database = await inspectable.database();
    const rows = await new Promise<Array<{ key: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }>>((resolve, reject) => {
      const request = database.transaction("objects", "readonly").objectStore("objects")
        .index("namespace").getAll(IDBKeyRange.only(this.namespace));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const key = await inspectable.deviceKey(database);
    this.evidence.snapshots++;
    this.evidence.rowsChecked += rows.length;
    this.evidence.encryptedRowsOnly &&= rows.every(row => row.iv instanceof ArrayBuffer && row.iv.byteLength === 12 &&
      row.ciphertext instanceof ArrayBuffer && row.ciphertext.byteLength > 16 && !Object.hasOwn(row, "value"));
    this.evidence.nonExtractableAesKey &&= !key.extractable && key.algorithm.name === "AES-GCM";
    return (await Promise.all(rows.map(row => this.raw.get(row.key)))).filter((value): value is CachedJsonObject => value !== null);
  }
  async dispose() {
    try { await this.raw.destroy(); }
    finally { this.raw.close(); }
    await bounded(new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(this.name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Native fixture database remained open"));
    }), "Native fixture database deletion");
  }
}
export async function runEncryptedScenario(scenario: typeof encryptedScenarios[number], policy: Policy) {
  const backend = new EncryptedBackend();
  try {
    const result = await runTrial(currentRuntime, scenario, policy, "head", 2, { backend });
    return { ...result, encryption: backend.evidence };
  } finally { await backend.dispose(); }
}
export async function runEncryptedFactory(policy: Policy) {
  const backend = new EncryptedBackend();
  try { return { ...await runFactoryCase(policy, backend), encryption: backend.evidence }; }
  finally { await backend.dispose(); }
}
