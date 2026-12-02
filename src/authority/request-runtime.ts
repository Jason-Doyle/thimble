import type { ObjectStore } from "../core.js";
import type { CasRetryPolicy } from "../cas-retry.js";
import { ContentAddressedTrieEngine } from "../engines/content-trie.js";
import { ImmutableSnapshotEngine } from "../engines/immutable-snapshot.js";
import { EnvelopeObjectStore } from "../envelope-store.js";
import { PrefixObjectStore } from "../prefix-store.js";
import type { RequestDiagnosticsRecorder } from "../request-diagnostics.js";
import type { CollectionIndexConfiguration } from "../secondary-index.js";
import { scopeStoragePrefix } from "../trie-protocol.js";

type ScopeMaterial = {
  scopeId: string;
  encrypted: boolean;
  keyId: string | null;
  key: CryptoKey | null | undefined;
  addressNode(bytes: Uint8Array): Promise<string> | string;
};

type ScopeRuntime<T extends ScopeMaterial> = {
  material: T;
  materials: T[];
  store: ObjectStore;
  trie: ContentAddressedTrieEngine;
  snapshot: ImmutableSnapshotEngine;
  requestDiagnostics?: RequestDiagnosticsRecorder;
  casRetryPolicy?: CasRetryPolicy;
};

export function createAuthorityScopeRuntime<T extends ScopeMaterial>(
  dataRootStore: ObjectStore,
  materials: T[],
  collectionIndexes: CollectionIndexConfiguration,
  diagnostics?: RequestDiagnosticsRecorder,
  casRetryPolicy?: CasRetryPolicy,
): ScopeRuntime<T> {
  const material = materials[0]!;
  const decryptionKeys = new Map(
    materials.flatMap((candidate) =>
      candidate.keyId && candidate.key
        ? [[candidate.keyId, candidate.key] as const] : [],
    ),
  );
  const prefix = scopeStoragePrefix(material.scopeId);
  const store = new EnvelopeObjectStore(
    new PrefixObjectStore(dataRootStore, prefix),
    material.encrypted
      ? {
          key: material.key!, keyId: material.keyId!,
          compression: "gzip", objectKeyPrefix: prefix, decryptionKeys,
        }
      : { compression: "gzip", objectKeyPrefix: prefix },
    diagnostics,
  );
  const trie = new ContentAddressedTrieEngine(
    store, 40, material.addressNode, false, collectionIndexes, false, diagnostics, casRetryPolicy,
  );
  const snapshot = new ImmutableSnapshotEngine(
    store, 40, material.addressNode, false, collectionIndexes, false, diagnostics, casRetryPolicy,
  );
  return {
    material, materials, store, trie, snapshot,
    ...(diagnostics ? { requestDiagnostics: diagnostics } : {}),
    ...(casRetryPolicy ? { casRetryPolicy } : {}),
  };
}

export function requestDataRuntime<T extends ScopeMaterial>(
  runtime: {
    dataRootStore: ObjectStore;
    collectionIndexes: CollectionIndexConfiguration;
    casRetryPolicy?: CasRetryPolicy | undefined;
    scope(scopeId: string): Promise<ScopeRuntime<T>>;
  },
  diagnostics: RequestDiagnosticsRecorder,
) {
  const dataRootStore = diagnostics.observeStore(runtime.dataRootStore, "data");
  return {
    dataRootStore,
    scope(scopeId: string): Promise<ScopeRuntime<T>> {
      return runtime.scope(scopeId).then((cached) =>
        createAuthorityScopeRuntime(
          dataRootStore, cached.materials, runtime.collectionIndexes, diagnostics, runtime.casRetryPolicy,
        ),
      );
    },
  };
}
