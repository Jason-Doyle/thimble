import type { JsonDocument } from "../../src/core.js";
import {
  benchmarkDocument,
  BENCHMARK_INDEXES,
} from "../current-regional/scenario.js";
import type { CollectionIndexConfiguration } from "../../src/secondary-index.js";

export const REGIONS = ["eastus", "northeurope", "australiaeast"] as const;
export type Region = typeof REGIONS[number];
export type Arm = "A" | "B";
export type Layout = "snapshot" | "trie";
export type Cell = {
  collection: string;
  replicate: number;
  region: Region;
  layout: Layout;
  count: number;
  indexCount: number;
};
export const DATA_PREFIX = "p7-fixtures";
export const CONTROL_PREFIX = "p7-control/";
export const SHAKEDOWN_PREFIX = "p7-shakedown/";
export const ORIGIN = "https://p7.example.test";
export const ISSUER = "https://p7-identity.example.test";
export const AUDIENCE = "thimbledb-p7";
export const MUTATIONS = 35;
export const WARMUPS = 5;
export const REQUEST_LIMITS = {
  mutation: 32,
  verify: 12,
  final: 300,
  probe: 100,
  fixture: 32,
  control: 32,
  authentication: 32,
  cleanup: 501,
} as const;
export type NativeMetrics = {
  calls: number;
  gets: number;
  puts: number;
  deletes: number;
  lists: number;
  readBytes: number;
  offeredPutBytes: number;
  conditionalRejections: number;
  errors: number;
};

export function emptyMetrics(): NativeMetrics {
  return {
    calls: 0, gets: 0, puts: 0, deletes: 0, lists: 0,
    readBytes: 0, offeredPutBytes: 0, conditionalRejections: 0, errors: 0,
  };
}

export function cells(replicate?: number, region?: Region): Cell[] {
  const result: Cell[] = [];
  for (const r of replicate === undefined ? [1, 2, 3] : [replicate]) {
    for (const location of region ? [region] : REGIONS) {
      for (const layout of ["snapshot", "trie"] as const) {
        for (const count of [128, 5_000]) {
          for (const indexCount of [0, 2]) {
            result.push({
              collection: `r${r}-${location}-${layout}-${count}-i${indexCount}`,
              replicate: r, region: location, layout, count, indexCount,
            });
          }
        }
      }
    }
  }
  return result;
}

export function findCell(collection: unknown): Cell {
  const cell = cells().find((candidate) => candidate.collection === collection);
  if (!cell) throw new Error("Unrecognised fixture");
  return cell;
}

export function configuration(): {
  layouts: Record<string, Layout>;
  indexes: CollectionIndexConfiguration;
} {
  const layouts: Record<string, Layout> = {};
  const indexes: CollectionIndexConfiguration = {};
  for (const cell of cells()) {
    layouts[cell.collection] = cell.layout;
    if (cell.indexCount) indexes[cell.collection] = structuredClone(BENCHMARK_INDEXES.notes!);
  }
  return { layouts, indexes };
}

export function documentAt(count: number, index: number, step = -1): JsonDocument {
  const document = benchmarkDocument(index, count);
  return index !== 0 || step < 0 ? document : {
    ...document,
    title: `P7 mutation ${step}`,
    category: `p7-category-${step % 3}`,
    lastModified: 1_000_000 + step,
  };
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function digest(bytes: Uint8Array | string): Promise<string> {
  const input = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return Array.from(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new Uint8Array(input).buffer,
  )), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function scopeMaterial(master: string, scopeId: string) {
  const masterBytes = Uint8Array.from(atob(master), (character) => character.charCodeAt(0));
  const hkdf = await crypto.subtle.importKey("raw", masterBytes, "HKDF", false, ["deriveBits"]);
  const derive = async (label: string) => new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256",
    salt: new TextEncoder().encode("thimbledb-scope-v1"),
    info: new TextEncoder().encode(label),
  }, hkdf, 256));
  const rawKey = await derive(`encryption:${scopeId}:v1`);
  const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt", "decrypt"]);
  const addressKey = await crypto.subtle.importKey(
    "raw", await derive(`address:${scopeId}:v1`),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return {
    scopeId, encrypted: true, keyId: `${scopeId}:v1`, key,
    addressNode: async (bytes: Uint8Array) =>
      Array.from(new Uint8Array(await crypto.subtle.sign(
        "HMAC", addressKey, new Uint8Array(bytes).buffer,
      )), (byte) => byte.toString(16).padStart(2, "0")).join(""),
  };
}

export function assignment(replicate: number): Record<Arm, "off" | "on"> {
  if (![1, 2, 3].includes(replicate)) throw new Error("Invalid replicate");
  return replicate === 2 ? { A: "on", B: "off" } : { A: "off", B: "on" };
}

export class Budget {
  private reservedCalls = 0;
  private reservedBytes = 0;
  private reservedRequests = 0;
  readonly used = { requests: 0, mutations: 0, calls: 0, putBytes: 0 };

  constructor(readonly limits: {
    requests: number;
    mutations: number;
    calls: number;
    putBytes: number;
    deadline: number;
  }) {}

  get pending() {
    return { requests: this.reservedRequests, calls: this.reservedCalls, putBytes: this.reservedBytes };
  }

  accounted() {
    return {
      requests: this.used.requests + this.reservedRequests,
      mutations: this.used.mutations,
      calls: this.used.calls + this.reservedCalls,
      putBytes: this.used.putBytes + this.reservedBytes,
    };
  }

  reserve(calls: number, putBytes: number, mutation = false): (metrics?: NativeMetrics) => void {
    if (
      Date.now() >= this.limits.deadline ||
      this.used.requests + this.reservedRequests + 1 > this.limits.requests ||
      this.used.calls + this.reservedCalls + calls > this.limits.calls ||
      this.used.putBytes + this.reservedBytes + putBytes > this.limits.putBytes ||
      (mutation && this.used.mutations + 1 > this.limits.mutations)
    ) throw new Error("Execution budget exhausted");
    this.reservedCalls += calls;
    this.reservedBytes += putBytes;
    this.reservedRequests += 1;
    if (mutation) this.used.mutations += 1;
    let released = false;
    return (metrics) => {
      if (released) throw new Error("Budget reservation already settled");
      released = true;
      this.reservedCalls -= calls;
      this.reservedBytes -= putBytes;
      this.reservedRequests -= 1;
      this.used.requests += 1;
      this.used.calls += metrics?.calls ?? calls;
      this.used.putBytes += metrics?.offeredPutBytes ?? putBytes;
      if (metrics && (metrics.calls > calls || metrics.offeredPutBytes > putBytes)) {
        throw new Error("Worker exceeded its admitted budget");
      }
    };
  }
}
