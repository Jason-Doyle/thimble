# Object protocol

ThimbleDB stores immutable pages and one mutable HEAD per collection and
access scope.

## Tree layout

Browser and immutable-engine collection-option maps use own properties.
Inherited members do not configure legal names such as `constructor` or
`__proto__`. Missing own entries keep existing trie/no-index defaults.
This changes no serialized page, address or envelope format. Programmatic
inherited settings need explicit own entries, and persisted indexes retain
their configuration-mismatch protection. See
[collection option ownership](CONFIGURATION.md#collection-option-ownership).

```text
scopes/<scope-id>/
  content-trie/<collection>/
    HEAD.json
    nodes/<opaque-address>.json
    indexes/<index-name>/<opaque-address>.json
  content-snapshot/<collection>/
    HEAD.json
    snapshots/<opaque-address>.json
    indexes/<index-name>/<opaque-address>.json
```

The `.json` suffix is retained for recognisable object names. The object body
is a binary ThimbleDB envelope, not plaintext JSON.

Normal authority and browser wrappers limit each decoded envelope to 16 MiB.
The limit is checked before writes and while gzip output is streamed during
reads, so a compressed object cannot expand without a bound. Direct package
users can set a different explicit `maximumDecodedBytes` value when they
construct an envelope wrapper or reader. The TDB1 wire format is unchanged.

Collection names contain 1 to 128 ASCII letters, numbers, `.`, `_`, or `-`.
The path segments `.` and `..` are rejected so provider adapters produce the
same object layout.

`HEAD.json` decodes to:

```json
{
  "revision": 42,
  "rootHash": "opaque-address",
  "indexes": {
    "by-title": {
      "hash": "opaque-address",
      "entries": 12
    }
  }
}
```

Root nodes map the first SHA-256 identifier nibble to branch addresses.
Branches retain the version 1 mapping from second nibble to leaf hash. New
branches may also contain an optional sibling `leafMetadata` map with stored
record count, retained tombstone count, and decoded byte length for each leaf.
Older readers ignore this sibling field and continue following the string
hashes.

Older branch objects without `leafMetadata` remain readable. Bounded query,
export, and deleted-document operations require the authenticated metadata and
fail closed until the collection is rewritten.

Snapshot HEAD objects contain a revision, one immutable snapshot address,
record count, retained tombstone count, and decoded page byte length. The
authenticated metadata lets bounded management operations reject oversized
snapshots before downloading and decompressing the page. Older snapshot HEADs
without this metadata remain readable but require a collection rewrite before
Studio export or deleted-item listing.

The optional `indexes` object maps each declared index name to one immutable
encrypted index page and its tuple count. Document and index references are
published together through the collection HEAD compare-and-swap.

An index page contains its complete definition and sorted scalar tuples.
Version 3.1 pages may also contain explicit covering projections:

```json
{
  "version": 1,
  "definition": {
    "name": "by-title",
    "fields": ["title"],
    "mode": "equality",
    "include": ["lastModified"]
  },
  "entries": [
    {
      "values": ["First note"],
      "ids": ["note-1"]
    }
  ],
  "projections": {
    "note-1": {
      "id": "note-1",
      "title": "First note",
      "lastModified": 1790300000000
    }
  }
}
```

Only string, finite number, boolean, and null values are indexed. Arrays and
objects remain available to bounded query evaluation. Covering projections
contain only `id`, index key fields, and up to eight explicitly declared
included fields. Each projection is limited to 64 KiB decoded. Ordinary
queries ignore projections and still load complete documents.

Comparison/order lookups and all projection paths use directly owned document
fields. Missing selected fields are omitted rather than copied from JavaScript
prototypes; genuine own shadowing values remain JSON data. Existing reserved
index/projection field rejections and the stored page format are unchanged.

Every complete index page is limited to 4 MiB decoded. The authority validates
the page before writing changed document objects, and browser clients use the
authenticated HEAD `decodedBytes` value to avoid downloading oversized or
legacy index pages.

Private node addresses use HMAC-SHA-256 with a scope-derived address key.
Public deployments still use stable opaque addresses, but confidentiality is
not expected for public content.

## Retained deletion

Both layouts store deleted documents as internal tombstones:

```json
{
  "id": "document-id",
  "__thimbleTombstone": {
    "deletedAt": "2026-01-01T00:00:00.000Z",
    "restoreUntil": "2026-01-31T00:00:00.000Z",
    "purgeAfter": "2026-02-07T00:00:00.000Z"
  },
  "document": {
    "id": "document-id"
  }
}
```

Normal reads hide tombstones. The original document remains encrypted until
restoration expires and quiescent retention maintenance removes unreachable
generations.

## Binary envelope version 1

| Offset | Size | Field |
| ---: | ---: | --- |
| 0 | 4 | ASCII magic `TDB1` |
| 4 | 1 | Flags |
| 5 | 2 | Big-endian key ID byte length |
| 7 | 1 | IV byte length |
| 8 | variable | UTF-8 key ID |
| next | variable | AES-GCM IV |
| next | remaining | Payload |

Flags:

| Bit | Meaning |
| ---: | --- |
| 0 | Payload was gzip-compressed |
| 1 | Payload was AES-256-GCM encrypted |

For encrypted envelopes, the complete header and canonical scoped object key
are supplied to AES-GCM as additional authenticated data. Copying a valid
encrypted object to another key therefore fails authentication. The ciphertext
includes the 128-bit GCM tag.

Public envelopes have no key ID or IV. They may still be gzip-compressed.

## Compression rule

Gzip is attempted by default. The encoder keeps compressed bytes only when
they save more than the configured minimum. Tiny values therefore remain
uncompressed instead of paying gzip header overhead.

This is measurable per object and does not require a collection-wide format
choice.

## Conditional writes

Immutable pages use create-if-absent.

HEAD uses compare-and-swap against its current ETag. A failed precondition
causes the writer to reload the new tree, apply its mutation again, and retry.

Provider mappings:

| Protocol operation | Azure Blob | S3 | R2 Worker binding |
| --- | --- | --- | --- |
| Create if absent | `If-None-Match: *` | `IfNoneMatch: *` | `etagDoesNotMatch: *` |
| Compare and swap | `If-Match: <etag>` | `IfMatch: <etag>` | `etagMatches: <etag>` |

The local adapter implements the same contract with an in-process per-key
lock. It is a development provider, not a cross-process coordination
mechanism.

## Object prefix listings

Object-store listings select relative keys by lexical prefix. A trailing
slash supplies a directory boundary; `records` can also match `records.json`
or `records-old/a.json`, while `records/` excludes those siblings.
The local adapter supports partial and exact-file prefixes, prunes unrelated
subtrees and retains reserved staging-name filtering and namespace boundaries.

Its existing path/case resolution limits remain. Parent enumeration can add
work, and listings are not transactional snapshots or cross-process
coordination. No write condition, key format or stored envelope changes.
See [local prefix listings](STORAGE-PROVIDERS.md#prefix-listings) and the
[qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/local-lexical-prefix-listing/README.md).

## Discarded read-response bodies

The HTTP object reader still treats 404 as missing and other unsuccessful
statuses as `HttpObjectReadError`. The bundle reader still falls back on
404, 409 and 413. Before returning or throwing those existing outcomes,
readers initiate best-effort cancellation of any discarded response body.
JSON object reads inherit the byte-reader behaviour.

Cancellation promises are not awaited and cleanup failures do not replace
the status outcome. This does not guarantee completed underlying cleanup or
cancellation of a locked stream. Successful consumption and conditional
object 304 handling are unchanged. No wire format, URL, header, credential,
size limit or retry policy changes. See
[discarded HTTP response bodies](BROWSER-CACHE.md#discarded-http-response-bodies)
and the [qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/discarded-response-bodies/README.md).

## Cache update bundle

A successful write response contains:

- new revision
- changed document
- HEAD
- root
- changed branch
- changed leaf
- changed snapshot and index pages when applicable

This removes a read-after-write round trip and lets other tabs update through
BroadcastChannel.

### Cached HEAD publication

Individual Trie and Snapshot HEAD responses are validated before cache insertion.
When publishing a 200/304 result, the client retains a valid cached HEAD with
a higher application revision. A valid equal-revision 200 can still replace
the validator. A 304 cannot replace or freshen a valid cached entry whose ETag
differs from the validator captured for that request.

Discarded responses leave the retained entry's value, ETag and freshness
timestamps unchanged. An accepted response uses the existing response-completion
TTL semantics. HEAD publication, bundle cache application and their invalidation
cleanup share client-local ordering even without Web Locks. Failed bundle
application drains outstanding cache writes before releasing that ordering.
Existing named Web Locks remain in use where available.

These are application-cache rules for `GET` of `HEAD.json`, not an ordering
inferred from opaque ETags. They protect newer valid HEADs visible to this
client's retained cache; they do not establish cross-client linearizability.
Missing-HEAD and offline fallback behaviour is unchanged. An offline fallback
can still return the version captured when its request started. Cache-disabled
clients have no retained-HEAD protection, and administrative revision resets
require cache invalidation; a TTL alone does not remove a higher cached revision.

The [local correctness qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/monotonic-head-publication/README.md)
records controlled response/write schedules, lifecycle controls and limitations.

### Persistent-cache hydration

Within one tiered cache instance, an accepted same-key set/delete fences
earlier pending persistent reads. Changed policy, memory/all-cache clearing
and destruction fence all earlier reads. An invalidated read uses a current
eligible memory value or misses; it cannot return or install the old
persistent snapshot. Unrelated-key operations and no-op policy assignments
do not invalidate it.

This read-invalidation rule starts when the cache operation begins. It does
not cover reads begun during unfinished persistent mutations or establish
cross-instance consistency or linearizable clearing. It leaves network HEAD
publication and offline fallback rules unchanged. The
[hydration qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/mutation-aware-cache-hydration/README.md)
records local schedules and storage/copy counts, not a latency benefit.

### Persistent-cache read coalescing

Overlapping same-key memory misses within one tiered cache share the active
persistent read, except keys ending in `/HEAD.json` or `/current.json`.
Metadata reads remain independent so publication can progress past an older
read. Each waiter retains policy/invalidation checks, separate mutable results
and per-caller metrics. Settled tokens are removed; misses are not negatively
cached. Different keys and instances remain independent.

Custom hooks outside those exclusions share a snapshot/failure and run per
generation rather than caller. Extra ownership copies, scheduling and retention
behind a slow or hung read are costs. This changes no stored/encrypted format,
API or pending-write rule and establishes no linearizability or latency claim.
See [persistent read coalescing](BROWSER-CACHE.md#persistent-read-coalescing) and
the [qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/persistent-read-coalescing/README.md).

### Persistent-cache mutation ordering

Admitted persistent sets/deletes within one tiered cache wait for earlier
same-key mutations to settle. An admitted `clearAll` or `destroy` waits for
all earlier admitted mutations, and later mutations wait for that cleanup.
Unrelated keys remain independently runnable before cleanup. Immediate
memory updates and read invalidation are unchanged; `clearMemory` and
changed policy do not become persistence barriers.

Already admitted work still attempts its adapter call after an earlier
failure disables persistence. Future admissions retain existing fallback;
destroy still attempts configured persistence and still rejects on failure.
Failed predecessors do not poison later admitted work.

This requires accurate adapter completion promises and stable set inputs
until settlement. A hung operation can block conflicting work; cleanup
dependency snapshots and caller concurrency can retain pending work beyond
resident-cache limits. This tiered rule alone provides no cross-instance or
direct-adapter ordering,
read linearizability during mutations, cancellation or durable-logout claim.
See [persistent mutation ordering](BROWSER-CACHE.md#persistent-mutation-ordering)
and the [local qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/ordered-persistent-cache-mutations/README.md).

### Shared custom-persistent namespaces

Wrappers from one loaded module sharing the same immediate custom delegate
object and encoded namespace serialise registry updates and complete
same-key mutations. Namespace clear/destruction waits for earlier mutations
and fences later ones; other payload keys and foreign namespaces can proceed
before a barrier. Failed cleanup drains started deletes, retains tracking
and preserves its first observed original rejection reason. A synchronous
throw stops further child starts.

This adds active-only promise bookkeeping, registry contention, queued input
references and possible cleanup-error delay. Inputs must remain stable until
settlement. Accurate delegate completion promises and non-reentrant mutation
behaviour are required. Other delegate identities/module copies, tabs,
direct writes, reads and shared-memory invalidation remain outside the
guarantee. No registry format, encoding, API or default IndexedDB path changes.
See [shared custom-persistent namespaces](BROWSER-CACHE.md#shared-custom-persistent-namespaces)
and the [qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/shared-persistent-namespace-ordering/README.md).

### Failed-decryption cleanup

The concrete built-in persistent cache, with its original delete method and
binary encrypted snapshot, conditionally removes a failed-decryption row.
One readwrite transaction compares all known metadata plus IV/ciphertext
bytes with that snapshot before any delete. An already committed changed row
survives; unchanged corrupt data is still removed. The persistent read misses
without retrying, while existing tiered memory-invalidation rules remain.

Subclasses, delete overrides and non-binary original crypto fields retain
unconditional delegated cleanup and its replacement races. Successful reads,
ordinary misses, public deletion and stored formats are unchanged. The extra
failed-read lookup, result copy, comparison and object-store lock time are
real costs; this does not establish read linearizability, arbitrary-record
repair or durable logout. See
[failed-decryption cleanup](BROWSER-CACHE.md#failed-decryption-cleanup) and the
[qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/conditional-corrupt-cache-cleanup/README.md).

### Immutable read fills

Within one browser client, a same-key immutable fill covers the remote read
and lifecycle-checked cache publication. Cache lookup occurs first, eligible
hits remain usable, and settled promises are forgotten on success or failure.
Snapshot, secondary-index and trie-node callers still receive independently
owned public results. Different keys, clients, HEAD and bundle paths retain
their separate behaviour. Pending values and waiters can outlive resident-cache
budgets while publication is slow or hung. See
[immutable read fills](BROWSER-CACHE.md#immutable-read-fills) and the
[qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/immutable-fill-coalescing/README.md).

### Memory-cache admission

An object larger than the memory cache's entire accounted byte budget is not
inserted into memory. This does not reject the application result or alter
normal persistent-cache policy. Rejection preserves unrelated resident entries
and their LRU order while removing any old value for the same key. Exactly
fitting entries and ordinary capacity eviction retain their existing
behaviour. This does not impose a protocol object-size limit. See
[memory admission](BROWSER-CACHE.md#memory-admission) for accounting and limits.

An empty raw string key remains eligible for normal LRU eviction and cannot
block entry- or byte-budget enforcement. Encoded factory memory keys are
nonempty, including an encoded empty logical key. Direct raw-cache/shared-root
use and possible extra reads after correct eviction are described in
[empty-key memory eviction](BROWSER-CACHE.md#empty-key-memory-eviction).

### Memory namespace clearing

Recognised concrete built-in memory namespaces keep no separate history of
accessed keys. Clear captures root resident key names and deletes those
matching the complete encoded namespace prefix, including objects written by
same-namespace peer or previous wrappers. Other scopes and unrelated raw keys
are preserved. The namespace encoding is unchanged.

New key names introduced after capture are outside that clear; replacements
at captured keys can still be removed. Other instances' pending fills are not
fenced. Unknown custom subclasses and other module instances retain delegated
tracked-key cleanup, which can remain unbounded. See
[memory namespace clearing](BROWSER-CACHE.md#memory-namespace-bookkeeping-and-clearing)
for scan costs, compatibility boundaries and qualification.

## Browser read result ownership

`ThimbleClient.get`, `scan` and `queryDocuments` return independently mutable
JSON documents. Changing one result's nested objects or arrays does not change
another caller's result or the client's shared read and cache values. This
also applies when one caller finishes before another caller's cache write.

Typed collection wrappers consume these owned values before application schema
parsing. Custom parsers and transformations remain responsible for objects
they create or return.

Private loaders can share immutable values. Full query documents are copied
after filtering, ordering and limits; projections copy selected fields.
Point-read bundles retain one document copy per returned document. This does
not add transport requests or a new response cache.

Copies add local allocation and CPU work proportional to the returned JSON.
They do not require new whole-page copies for individual document outputs;
existing cache-entry copies remain separate. Large full-document scans and
high caller concurrency still require application-level sizing.

Output ownership does not establish a newer authority revision, transactions
or cross-client isolation. Backend engine methods and the standalone query
evaluator retain their existing input/output ownership. The
[local qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/caller-owned-read-results/README.md)
records nested-mutation controls and logical copy volumes, without claiming
measured CPU, heap or latency improvements.

## Document HTTP targets

Ordinary document mutations retain the path forms
`/api/collections/<collection>/documents/<document-id>` and
`/api/collections/<collection>/documents/<document-id>/restore`.
Encode a complete ID as one path segment, including any embedded slash.

Whole IDs `.` and `..` cannot remain path segments through normal URL parsing.
The SDK uses query selectors instead:

```text
POST   /api/collections/<collection>/documents?id=.
DELETE /api/collections/<collection>/documents?id=.
POST   /api/collections/<collection>/documents?id=.&action=restore
GET    /api/read-bundles/<scope>/<collection>?id=.
```

Encode `id` as an ordinary query value. Do not JSON-encode or double-encode
it. Existing path IDs take precedence over query values. Unknown query-selector
actions are rejected without a write. Authentication, scope grants, mutation
origin/CSRF checks, layout generation and bundle limits are unchanged.

Upgrade the SDK and authority together. An earlier SDK can normalise
`restore(".")` into an ordinary write to the record named `restore`.
Previously overwritten records require a known-good backup or separately
qualified recovery; no automatic repair is performed.

The `/api` namespace, including its root, does not use a browser asset
fallback. Unknown API routes return JSON 404 responses.

## Mutation scope headers

`X-Thimble-Scope` selects an exact issued write grant. Ordinary header values
are unchanged. Values that would be rejected or trimmed by HTTP header
handling use `utf8:` followed by `encodeURIComponent(scopeId)`, for example:

```text
X-Thimble-Scope: utf8:tenant%3A%E6%97%A5%E6%9C%AC
```

The prefix is reserved at this transport boundary. A literal logical value
already beginning with `utf8:` must itself be escaped. Decode the marked form
once only; do not URI-decode ordinary header values or reinterpret literal
percent characters. This is not a new scope type, permission or cache identity.

Malformed percent/UTF-8 encodings return 400. A present but ungranted decoded
scope returns 403 rather than falling back to another grant. The shipped
authorities' existing user/tenant/role namespaces do not begin with this marker,
so older authorities reject escaped values as unknown scopes. Update the SDK
and authority together for these scopes. Existing ordinary requests, origin,
CSRF and layout-generation checks are unchanged.

## Bounded point-read bundle

Version 3.1 authorities with `readBundles: true` or
`THIMBLE_READ_BUNDLES=true` advertise `/api/read-bundles` through
`/api/config`. On a cold point read, the browser can request:

```text
GET /api/read-bundles/<scope>/<collection>/<document-id>
```

The authority:

1. authenticates the current session
2. requires an explicit read grant for the path scope
3. resolves the current snapshot or trie document path
4. rejects bundles above four decoded objects or 4 MiB
5. returns the same HEAD and immutable values used by browser caches

The response uses `cache-control: no-store`. It is a transport optimization,
not a new source of truth or storage layout.

Overlapping cold reads of the same collection and document within one browser
client lifecycle share the pending bundle request and cache application. Each
caller receives an independently mutable document. Settled requests are
forgotten; this is not an additional response cache. Different clients,
collections and documents are not combined. An existing cached HEAD still takes
precedence, including a newer locally applied write.

Bundle request and successful response-byte metrics count transport work, not
the number of waiting callers. The [local qualification report](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/read-bundle-coalescing/README.md)
records request/byte reductions and the limits of that evidence.

Clients automatically use the individual encrypted-object broker when the
endpoint is absent, the collection lacks authenticated size metadata, or the
bundle exceeds its limits. Older clients ignore the advertised endpoint.
An unavailable or disabled endpoint returns 404 rather than application HTML.

## Bounded mutation batch

Authorities with `mutationBatches: true` or
`THIMBLE_MUTATION_BATCHES=true` advertise `/api/mutation-batches` through
`/api/config`.

The browser sends:

```text
POST /api/mutation-batches/<collection>
Content-Type: application/json
X-Thimble-Scope: <scope>
X-Thimble-CSRF: <session token>
X-Thimble-Layout-Generation: <generation>

{
  "version": 1,
  "documents": [
    { "id": "note-1", "title": "First" },
    { "id": "note-2", "title": "Second" }
  ]
}
```

The request is limited to 20 unique document IDs and 1 MiB of JSON. The
authority:

1. authenticates the session, origin, CSRF token, scope write grant, and
   layout generation
2. validates the complete request before writing immutable objects
3. updates the active document layout and every configured index
4. awaits all immutable uploads
5. publishes one conditional HEAD revision
6. returns the changed documents and bounded cache objects

The response reports `cacheComplete: false` when the 42-object or 16 MiB
cache-response limit is exceeded. `cacheComplete` covers changed document
paths, not secondary-index pages. The write is still committed; missing cache
objects use the normal authenticated object path on the next read.

Batch failure is not reported as success. Validation failure publishes
nothing. A conditional HEAD conflict applies to the complete batch retry, not
to hidden per-document commits.

Clients do not silently convert `putMany()` into separate writes when the
capability is absent. Ordinary `put()` remains unchanged.

## Compatibility fixtures

The envelope magic and version are durable protocol fields. Before a public
1.0 release, compatibility fixtures must cover:

- public compressed and uncompressed objects
- encrypted compressed and uncompressed objects
- each supported key version
- corrupt header and authentication failures
- objects produced in browsers, Node, and Workers

Committed v1 fixtures live under `protocol-fixtures/v1`. Unit tests decode
them in Node, and Playwright decodes the same artifacts in Chromium, Firefox,
and WebKit. The Cloudflare Worker build consumes the same codec implementation.
