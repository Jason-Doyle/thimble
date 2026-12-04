# Architecture

ThimbleDB is a client-read, server-write database for small web
applications. Cloudflare Workers and R2 are the reference deployment. Azure
Blob Storage, Amazon S3, and a local filesystem adapter implement the same
storage abstraction.

See [System diagrams](DIAGRAMS.md) for trust boundaries, request sequences,
scope separation, and provider layouts.
See [In-app and separate authority deployment](AUTHORITY-DEPLOYMENT.md) for
placement, scaling, secret-boundary, and same-origin choices.
See [Storage providers](STORAGE-PROVIDERS.md) for the provider contract and
conformance requirements.

## Reference path

```text
Browser
  authority-and-scope-namespaced memory LRU
  authority-and-scope-namespaced encrypted IndexedDB cache
  typed point, index, and bounded-scan queries
          |
          v
Private read broker
  session and scope validation
  encrypted binary envelopes from R2
  optional bounded HTTPS cache-value bundles for cold point reads

Browser mutations
          |
          v
Cloudflare Worker
  external OIDC authentication and identity mapping
  scope authorisation
  validation
  declared secondary-index maintenance
  gzip then AES-256-GCM
  conditional R2 writes
  cache-update bundle response
```

The browser never receives an R2 API token, AWS secret, Azure account key, or
write-capable storage credential.

The optional Studio frontend is built and versioned with the npm package. It
uses the same browser client, object broker, sessions, and explicit scope
grants as application code.

## Data scopes

Every collection tree belongs to one access scope:

```text
<application-prefix>/
  scopes/
    public/
      content-trie/ or content-snapshot/
    tenant-123/
      content-trie/ or content-snapshot/
    user-456/
      content-trie/ or content-snapshot/
```

A scope can represent public data, one tenant, one user, or a role. Pages from
different scopes are never mixed. This is required because possession of a
scope key permits decryption of every page encrypted by that key.

Public scopes use the same binary envelope and adaptive gzip but omit
encryption. Private scopes use a versioned AES-256-GCM data key.

## Read path

Browser collection layouts/indexes and immutable-engine index configurations
use own dictionary entries. Missing own entries keep the existing defaults;
inherited JavaScript members are not settings for otherwise legal collection
names. Existing stored-index mismatches still require explicit configuration
or maintenance. See [collection option ownership](CONFIGURATION.md#collection-option-ownership).

1. The browser first checks the authority-and-scope cache namespace.
2. On a cold point read, a version 3.1 authority can return a bounded HEAD and
   immutable-object bundle in one browser request.
3. Older authorities, legacy metadata, oversized bundles, and cache hits use
   the individual encrypted-object path.
4. Each individual object is decoded with a 16 MiB default safety limit before
   JSON parsing or cache insertion.
5. If a cached HEAD TTL expired, the browser revalidates it with
   `If-None-Match`.
6. An accepted HEAD response starts the next TTL interval when the response
   completes. Delayed 200/304 responses cannot replace a valid higher revision
   visible in this client's cache. A 304 cannot replace or freshen a different
   cached validator; retained entries keep their existing freshness.
7. ID equality resolves directly to one document path.
8. A matching declared index resolves a bounded set of candidate IDs.
9. An explicit `.select(...)` can use declared covering fields without
   loading full documents.
10. Queries without a usable index use an explicitly bounded scan.
11. Trie HEAD points to an immutable root, branch, and leaf path.
12. Snapshot HEAD points to one immutable collection snapshot.
13. The browser coalesces a same-key immutable remote read through its
    lifecycle-checked cache publication within one client. Overlapping cold
    point-read bundles for the same document also share their complete fill.
    Public point reads, scans and queries return independently mutable
    document values, including nested objects and arrays.
14. It re-evaluates the complete predicate, orders, limits, and returns the
    query plan with the documents. Full documents are copied after selection;
    explicit projections copy their selected fields instead.

Immutable pages do not need revalidation. Their object key identifies their
content within the scope and key version.

Cache lookup precedes joining an immutable fill; an eligible hit can return
while persistence finishes. Settled fill promises are forgotten, and different
keys or clients remain independent. Slow or hung publication can retain pending
values and waiters beyond resident-cache limits. See
[immutable read fills](BROWSER-CACHE.md#immutable-read-fills) for scope and costs.

Within one tiered cache, overlapping same-key memory misses also share their
pending persistent read outside `/HEAD.json` and `/current.json` metadata.
Those metadata reads remain independent so publication can pass an older read.
Waiters retain separate mutable entries and per-caller metrics; extra copies
can replace duplicate IndexedDB reads/decryptions. Settled reads are forgotten,
and different keys/instances remain independent. See
[persistent read coalescing](BROWSER-CACHE.md#persistent-read-coalescing) for
custom-adapter compatibility, pending-work retention and measured copy costs.

Pending persistent reads cannot undo an intervening mutation made through the
same tiered cache instance. Invalidated reads use current eligible memory or
miss instead of installing an old snapshot. This does not coordinate
different instances or cover reads begun during unfinished mutations. See
[browser cache concurrency](BROWSER-CACHE.md#concurrent-reads-and-local-invalidation).

The same tiered cache orders admitted persistent mutations by key and uses
whole-cache cleanup barriers. Unrelated keys can proceed independently;
immediate memory updates are unchanged. Conflicting work waits for complete
adapter promises, including failures. Hung operations and caller concurrency
can retain pending work beyond resident-cache limits. That tiered rule alone
does not provide cross-instance ordering or read linearizability. See
[persistent mutation ordering](BROWSER-CACHE.md#persistent-mutation-ordering).

Custom-persistent wrappers from one loaded module also coordinate when they
share the exact immediate delegate object and encoded namespace. Registry
updates are serialised; complete same-key work and namespace cleanup barriers
preserve mutation order. Failed cleanup drains started deletes before releasing
its barrier. Idle coordination state is removed. Registry contention, pending
references and error-drain delay are real costs. Different delegate identities,
module copies, tabs, direct writes, reads and shared memory remain outside
this rule; the default IndexedDB path is unchanged. See
[shared custom-persistent namespaces](BROWSER-CACHE.md#shared-custom-persistent-namespaces).

Public result copies add local work proportional to the JSON returned.
Individual point results do not require new whole-page copies, and queries
do not copy unreturned candidate documents as outputs. Existing cache-entry
copies remain separate. The [read ownership qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/caller-owned-read-results/README.md)
records copy counts and limitations; it does not measure CPU time or heap use.

Individual object reads remain TDB1 envelopes that the browser decrypts.
Bounded read bundles are assembled by the trusted authority and carry decoded
cache values over HTTPS with `no-store`; object storage remains encrypted and
private.

## Write path

1. The browser sends one mutation or an explicitly enabled bounded mutation
   batch to the authority.
2. The authority authenticates the session and resolves allowed scopes.
3. Application validation and the decoded-object limit run before storage
   publication.
4. Changed trie pages or the next immutable snapshot are serialised,
   gzip-compressed when useful, and encrypted.
5. Every configured secondary index and declared covering projection is
   updated or rebuilt.
6. New immutable document and index objects are created. Secondary-index
   uploads use a concurrency bound of three and overlap independent Snapshot
   or Trie object writes.
7. After every immutable upload completes, HEAD publishes the document root
   and all active index references with one ETag compare-and-swap.
8. The response includes the new HEAD, bounded changed immutable objects, and
   changed document or documents.
9. The writing tab updates its cache and broadcasts the bundle to other tabs.

Conditional HEAD writes are the transaction boundary for one collection and
scope. Cross-collection transactions are not supported.

## Cache layers

| Layer | Contents | Lifetime |
| --- | --- | --- |
| Memory | Decoded hot objects | Current tab, bounded LRU |
| IndexedDB | Device-key-encrypted cached objects | Persistent browser cache |
| Object storage | Gzip-compressed public envelopes or gzip plus AES-GCM private envelopes | Durable source of truth |

The scope data key remains memory-only. IndexedDB has a separate
non-extractable device key. Clearing cached objects retains that shared key so
another tab cannot create entries that a newly generated key cannot decrypt.
Logout-time key rotation requires cross-tab coordination.

Failed-decryption cleanup in the concrete built-in cache compares the current
known metadata and encrypted bytes with the failed snapshot inside the same
readwrite transaction as any delete. Changed committed rows survive, without
retrying the read. This adds a failure-path lookup, storage-result copy and
potentially longer object-store lock. Subclasses, delete overrides and
non-binary original snapshots retain unconditional cleanup and remain unprotected. See
[failed-decryption cleanup](BROWSER-CACHE.md#failed-decryption-cleanup)
for eligibility and consistency limits.

Every cache key is namespaced by authority URL and scope ID, including custom
cache implementations. Reusing one cache object across users or tenants
cannot return another scope's decoded values.

Memory admission skips an object larger than its entire accounted byte
budget without evicting unrelated residents. An oversized replacement removes
the old same-key value. Returned values and normal persistence are unchanged;
exact-fit and ordinary LRU eviction still apply. The limit covers accounted
entry data, not physical heap or auxiliary key bookkeeping. See
[memory admission](BROWSER-CACHE.md#memory-admission).

An empty raw memory key participates in normal LRU eviction and cannot stop
budget enforcement. Factory keys have nonempty namespace prefixes; this
boundary concerns direct raw-cache use or a shared root with a raw empty
resident. Correct eviction can add misses and fallback reads. See
[empty-key memory eviction](BROWSER-CACHE.md#empty-key-memory-eviction).

Recognised concrete built-in memory namespace chains retain no per-key
access/write history. Scoped clear snapshots the shared root's resident keys
and removes all matching namespace entries, including values created by peer
or earlier wrappers. The scan covers other scopes' resident keys without
deleting them. Unknown subclasses and other module instances retain
potentially unbounded delegated key tracking. See
[memory namespace bookkeeping](BROWSER-CACHE.md#memory-namespace-bookkeeping-and-clearing)
for snapshot costs and the limits of same-scope cleanup.

Applications can opt into [persistent namespace budgets](BROWSER-CACHE.md).
Budget eviction and insertion share one IndexedDB transaction, retain the
device key, and do not update recency on successful cache hits. Quota recovery
has one bounded eviction-and-retry cycle before memory-only fallback. Limits
do not reserve browser quota or guarantee offline coverage; the default
persistent policy is unchanged.

## Provider model

The database engine depends on an ObjectStore interface rather than a cloud
SDK. Provider adapters supply bytes, ETags, conditional writes, deletion, and
prefix listing.

| Provider | Write authority | Durable storage | Browser read pattern |
| --- | --- | --- | --- |
| Cloudflare | Worker | R2 | Authenticated Worker broker |
| Local | Node process | Local filesystem | Same-origin authenticated broker |
| Azure | Container App or Node service | Blob Storage | Authenticated authority broker |
| AWS | Lambda or another Node host | S3 | Authenticated authority broker |

The stored envelope, trie, and snapshot protocols do not change between providers.
Cloudflare is preferred, not required.

## Boundaries

- One HEAD serialises writes within a collection and scope.
- Document roots and declared secondary indexes become visible through the
  same HEAD update.
- Equality indexes contain scalar tuples; range indexes contain one scalar
  field. Non-scalar predicates use bounded scans.
- Production engines retain old generations. Destructive garbage collection is
  available only in an explicitly enabled, quiescent maintenance mode.
- Every deployment uses an external OIDC identity provider. ThimbleDB stores
  only the stable provider-to-internal-user mapping and revocable sessions.
- Revoking a user cannot erase plaintext they already downloaded.
- Full-text search, joins, analytics, and cross-scope queries require derived
  indexes or another system.
