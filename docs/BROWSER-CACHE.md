# Browser cache budgets

Use an optional persistent-cache budget when an application should retain a
bounded working set of encrypted browser objects. Object storage remains the
durable source of truth. Eviction reduces offline coverage and can increase
subsequent network reads.

## Enable a namespace budget

```ts
import { createThimbleClient } from "thimbledb";

const db = await createThimbleClient({
  persistentCacheLimits: {
    maxEntries: 128,
    maxBytes: 4 * 1024 * 1024,
  },
});
```

Both limits must be positive safe integers. They apply together to the
built-in IndexedDB namespace for one authority and scope, across that scope's
collections in the selected database. Entries are protocol objects, such as a
HEAD, trie node, or snapshot page; they are not individual document counts.

Omitting `persistentCacheLimits` preserves the existing unbounded persistent
cache and quota-error fallback. Memory keeps its separate existing LRU limits.
The option does not change stored database objects, encryption, key grants,
HEAD freshness, or the IndexedDB schema version.

Do not combine `persistentCacheLimits` with `persistentCache: false` or a
custom `persistentCache`; the factory rejects these combinations. Where
IndexedDB is unavailable, the factory continues with memory only.

## Memory admission

The memory cache retains its existing default limits of 512 objects and 16 MiB
of accounted entry data. An object larger than the entire byte budget is not
cloned or inserted. Unrelated resident entries and their LRU order remain
unchanged. An oversized replacement still removes the previous same-key value
so it cannot leave stale data behind.

Exactly fitting entries remain eligible, and ordinary byte- or entry-pressure
eviction is unchanged. Memory rejection does not reject the application result
or skip normal persistence. Repeated oversized reads can still require
persistent or authorised remote work. A fitting large object can still evict
smaller hot objects.

Memory accounting uses UTF-8 JSON value bytes, JavaScript string lengths for
the stored key and ETag, and a 48-byte allowance. Stored namespaced keys include
their authority-and-scope prefix. This is not a physical heap cap and excludes
temporary serialization and auxiliary namespace-key bookkeeping.

The [admission qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/oversized-memory-admission/README.md)
records retained working sets, storage calls and logical copy work. It does
not establish production hit rates, heap savings or latency improvements.

## Empty-key memory eviction

The exported memory cache accepts an empty raw string key. Hits promote it
normally, and capacity pressure can evict it like any other eldest entry.
An empty key does not stop entry- or byte-budget enforcement.

Factory-generated memory keys have nonempty encoded namespace prefixes.
This input boundary affects direct raw-cache use and shared roots containing
an unrelated raw empty key. An empty logical key inside an encoded namespace
already has a nonempty root key.

Correct eviction can replace a former over-budget memory hit with persistent
or authorised remote work. Empty keys are not pinned sentinels. The
[empty-key qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/empty-key-memory-eviction/README.md)
records exact LRU states, deletion/copy work and native factory controls.
It does not establish production frequency, physical heap or latency benefits.
Public options, accounting, default limits and persistence policy are unchanged.

## Memory namespace bookkeeping and clearing

The built-in memory namespace path keeps no separate per-key access or write
history. Misses, oversized rejections, eviction and direct root clearing
therefore leave no historical-key index to grow beyond resident limits.
Namespace metadata uses a private weak association with recognised concrete
built-in cache instances.

Clearing snapshots the shared root's resident key names once, then deletes
matching encoded namespace keys. This includes objects written by another
wrapper in the same namespace, even if the clearing wrapper is new. Other
namespaces, unrelated raw keys and nested siblings remain untouched. Reuse
after clear is supported.

The snapshot and prefix checks cost work proportional to the whole root's
resident count, including other scopes. Clearing an empty namespace can cost
more than the previous empty-wrapper cleanup. New key names introduced by
deletion hooks after capture are not visited; replacements at captured keys
can still be deleted. Pending fills in other tiered instances can restore
values later. This does not provide cross-instance fencing or durable logout.

Unrecognised delegates, including `MemoryObjectCache` or
`NamespacedMemoryObjectCache` subclasses and instances from another module
copy, retain delegated tracked-key cleanup. Their history can remain
unbounded. This avoids scanning unused base storage when custom methods use
another backing store. Failed custom deletion retains tracking for retry.

The byte budget does not account for weak capabilities, live wrapper count,
temporary snapshots or custom history. The
[namespace qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/memory-namespace-bookkeeping/README.md)
records logical key retention, bounded visits, compatibility controls and the
intentional same-namespace clearing change. It does not measure physical
heap, garbage-collection timing or production latency.

## Eviction and byte accounting

After a successful bounded write, that namespace's persisted objects satisfy
both limits. Eviction and insertion share one IndexedDB read-write transaction,
so cooperating tabs cannot each retain a separate full budget. All writers
must use the same limits. An older or unbounded writer can grow the namespace
again; the next bounded write trims it.

Existing objects are trimmed on the next bounded write, rather than when a
client connects or reads. Objects with the oldest `checkedAt` are removed
first, with cache-key ordering to break ties. The incoming object is retained
if it fits. This is coarse check recency, not exact access-order LRU.
Successful memory and IndexedDB hits do not write recency metadata.

The charged size is:

- AES-GCM ciphertext bytes, including the authentication tag
- IV bytes
- UTF-8 bytes for the object key, ETag, stored cache key, and namespace
- a fixed 48-byte metadata allowance per entry

This is an accounting budget. It excludes the shared device key, browser
indexes, database allocation, and implementation-specific storage overhead.
It does not cap physical disk usage or reserve any part of the browser's
origin-wide quota.

An object that cannot fit is not persisted. Any older persisted copy of the
same key is removed, and the value follows the normal memory policy.
`persistentSkippedWrites` records the skip. Other objects are only evicted if
the namespace itself needs trimming.

The implementation reads the namespace's encrypted rows on each bounded
write. Large legacy caches can therefore make the first trim expensive, and
large configured budgets increase scan time and transient memory use.
Read-write transactions serialise on the shared `objects` store, so other
namespaces in that IndexedDB database can wait for the scan even though their
rows are not read or evicted.
Choose limits from the application's protocol-object working set and test
representative devices.

## Quota recovery and cleanup

A recognised `QuotaExceededError` during a bounded encrypted-object write
allows one recovery cycle:

1. Abort the failed transaction, including any staged eviction.
2. Commit eviction of the oldest quarter of that namespace, rounded up and
   limited to 32 entries.
3. Retry the object write once, with the normal budget enforcement.

There is no retry if the namespace has nothing to evict. A failed eviction,
second quota failure, or another storage error retains the existing
memory-only fallback for that `TieredObjectCache` instance. Database-open and
device-key-initialisation failures also fall back to memory. Recovery is
limited to this namespace; it never clears the origin or another authority.

Budget and quota eviction retain the namespace's non-extractable device key.
Normal cache clearing also retains it so another tab can continue decrypting
its objects. Logout still destroys the scope cache and key, and cleanup
failures still surface.

ThimbleDB does not automatically call `navigator.storage.persist()`.
Applications control any persistence request and handle its denial. Browser
storage estimates are approximate, and even an available cache does not
guarantee that a complete document path is retained for offline use.

## Key expiry and client retirement

Expiry timers belong to an active client. `close()`, `dispose()`, explicit
logout and layout invalidation cancel them and close the client's channels.
Deadlines beyond one timer's maximum delay are rechecked rather than treated
as expired early. Invalid deadlines fail closed.

Automatic expiry destroys the local scope cache and notifies `onLogout`.
It does not request authority-wide cleanup or notify other sessions to log
out. Retired clients reject later work without escalating cleanup, and ignore
late authentication failures and queued channel effects. Explicit logout can
still perform authority-wide cache cleanup and notify peers after disposal.

`close()` is resource retirement, not cache erasure. Await `dispose()` before
replacing an authentication context. Revoke the HTTP session separately
through `POST /api/auth/logout` with the required Origin and CSRF protection.
Already-admitted mutations can still commit, and already-started cleanup can
finish after retirement; client teardown is not a storage cancellation or
durable mutation-receipt mechanism.

## Discarded HTTP response bodies

The HTTP byte reader, including its JSON-reader delegate path, initiates
best-effort cancellation when it discards a missing or failed response.
The point-read bundle reader does the same for fallback and error responses.
Existing missing/fallback/error policy, successful payload consumption,
ETags, conditional object reads and byte accounting are unchanged.

Cancellation is not awaited. Rejected promises and synchronous custom-hook
failures do not replace the original status outcome. An underlying hook can
still run synchronously, reject or remain pending; a locked stream cannot be
forcibly cancelled. Pending cleanup can retain promise references. This is
not a completed-cleanup or latency guarantee.

HTTP readers own the responses supplied by their fetch implementations.
Custom implementations must not rely on a discarded body remaining readable
or on cancellation hooks staying unused. Bodyless responses need no stream
cancellation. No new option, body-size limit, timeout or retry is introduced.

The [discarded-body qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/discarded-response-bodies/README.md)
records native Response/ReadableStream work, complete controls, pending/failed
cleanup and preserved status outcomes. It does not measure HTTP/TCP effects,
connection reuse, memory, CPU, production incidence or performance.

## Failed-decryption cleanup

A failed decrypt in the concrete built-in persistent cache returns a miss.
With its original public delete method and a binary encrypted snapshot,
cleanup looks up the same scoped key once in an `objects` readwrite
transaction. It deletes only if all known metadata, IV bytes and ciphertext
bytes still match the failed snapshot. The lookup and possible delete share
one live transaction, so an already committed changed row is preserved.

An unchanged corrupt row is still removed. A missing or changed row is left
alone, without retrying the read. Successful reads, ordinary misses and
public `delete` are unchanged. Existing tiered invalidation can still return
current eligible memory instead of the persistent miss.

Subclasses, overridden instance/prototype delete methods and original
snapshots with non-binary crypto fields retain delegated unconditional
cleanup. These compatibility exceptions remain unprotected against
replacement races. Arbitrarily damaged metadata is outside this guarantee;
a preserved changed corrupt row can fail and be removed by its own later read.

Eligible failure cleanup adds one stored-row lookup, result copying,
comparison work and temporary snapshot retention inside the existing cleanup
transaction. It can extend shared object-store lock occupancy and delay other
namespaces.
It does not establish read linearizability, cross-instance mutation ordering,
durable logout or a latency/heap benefit. See the
[failed-decryption qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/conditional-corrupt-cache-cleanup/README.md)
for exact outcomes, costs, native-browser coverage and retained attempts.

## Immutable read fills

Within one `ThimbleClient`, a pending immutable-key fill covers its remote read
and lifecycle-checked cache publication. Followers that still miss the cache
share that work for snapshot pages, secondary-index pages and trie nodes.
This suppresses duplicate fetches in the publication gap and duplicate writes
after an overlapping fetch. Waiters share the fill's publication outcome,
including rejection from a custom cache hook.

Cache lookup happens before joining the fill. An eligible memory or persistent
hit can return while publication finishes. Public document values remain
independently mutable. Different keys and client instances are not combined;
mutable HEAD and point-read bundle paths retain their separate coordination.

Promises are forgotten on settlement, including failure, so this is not a
second retained-value or negative cache. Normal policy and admission still
apply. A later cold read can fetch again when the target was not retained.
Logout generation checks reject queued publication after cancellation.

The pending promise retains its remote value and waiters until publication
settles. A slow or hung cache adapter can retain that work indefinitely;
resident-cache budgets do not bound pending calls. This adds promise scheduling
with unmeasured CPU and latency cost. It does not coordinate clients, tabs or
authorities, and already warm or sequential workloads have no demonstrated
work reduction. The
[fill qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/immutable-fill-coalescing/README.md)
records complete controlled work and native observations, without measuring
production frequency, encrypted IndexedDB cost or network performance.

## Persistent read coalescing

Within one `TieredObjectCache`, overlapping memory misses for the same key
share one pending persistent read. Keys ending in `/HEAD.json` or
`/current.json` keep independent reads: publication must be able to pass an
older metadata read. Different keys and tiered instances remain independent.

Each caller still checks policy and invalidation, hydrates memory and updates
its own metrics. Returned entries remain independently mutable. Earlier
waiters copy a successful shared entry before the final waiter receives it;
memory retains its own copy. Singleton and metadata reads add no ownership
clone. Rejected memory admission does not permit shared mutable results.

The token disappears after its final waiter settles. Misses are not negatively
cached, and a later cold read reaches persistence again. Local mutation fences
below still apply; an old generation cannot remove its replacement.

Custom `get` hooks outside the explicit metadata exclusions run per shared
generation rather than caller. Waiters share a snapshot or failure. Adapters
requiring per-caller side effects or progressive snapshots are a poor fit;
arbitrary custom-key immutability is not inferred. A hung read can hold all its
waiters indefinitely. Resident budgets do not bound pending work, and CPU or
latency costs of scheduling and copies are unmeasured.

The [persistent-read qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/persistent-read-coalescing/README.md)
records fewer controlled encrypted IndexedDB gets/decryptions alongside extra
explicit ownership copies. It includes the rejected broad HEAD-sharing
prototype. It establishes no production incidence, total-allocation, heap,
device-storage or latency benefit. Warm, sequential, unrelated-key/instance
and metadata workloads show no work reduction.

## Concurrent reads and local invalidation

Within one `TieredObjectCache`, accepted same-key writes and deletes invalidate
persistent reads already pending when the operation begins. A changed policy,
`clearMemory`, `clearAll` or `destroy` invalidates all such reads. Even a policy
round trip cannot restore an old read's eligibility.

An invalidated read returns the current eligible memory entry, or a cache miss
if none remains. It never returns or installs its earlier persistent snapshot.
Unrelated-key operations, rejected writes and assigning the same policy do not
invalidate a valid read. Guards track active reads only. The separate
coalescing rule above shares eligible same-key delegate work; it does not
cancel requests or serialise unrelated keys.

This adds local bookkeeping and at most one memory lookup for an invalidated
read, without extra persistent calls. A resulting miss can require the normal
authorised remote read. It does not coordinate other cache instances or direct
adapter mutations or make clearing linearizable. Reads begun during an
unfinished persistent mutation are outside this guarantee. It is not a
durable-logout mechanism. Admitted mutation ordering is a separate rule below.

The [hydration qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/mutation-aware-cache-hydration/README.md)
records deterministic schedules, exact work counts, raw evidence and encrypted
native-browser coverage. It does not measure CPU time, heap or latency.

## Persistent mutation ordering

Within one `TieredObjectCache`, admitted persistent sets and deletes for the
same key start after earlier same-key mutations settle. An admitted `clearAll`
or `destroy` waits for all earlier admitted mutations, and later mutations
wait for that cleanup. Unrelated keys remain independently runnable before
a cleanup barrier. Memory updates and pending-read invalidation remain
immediate; `clearMemory` and changed policy are not persistent barriers.

Admission keeps the existing policy and fallback checks. Already admitted
work still attempts its adapter call after an earlier operation disables
persistence; future operations follow the existing fallback. Set, delete
and clear failures retain memory-only fallback. Destroy still attempts
configured persistence after fallback and still rejects on failure.
Failed predecessors do not poison admitted successors.

This adds promise scheduling and active-key bookkeeping, which is removed
after settlement. Conflicting work can wait indefinitely behind a hung
operation. Cleanup can retain a dependency snapshot until its slowest
predecessor settles, and pending work can grow with caller concurrency.
Resident cache limits do not bound that backlog. Cache-entry objects passed
to `set` must remain stable until it settles; no new input copy is made.

Adapters must report accurate completion promises. Other tiered instances,
direct adapter calls, cross-tab writes, reads begun during unfinished
mutations and durable logout remain outside this per-tiered-instance guarantee.
Shared custom-persistent wrappers also follow the separate rule below. See the
[mutation-ordering qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/ordered-persistent-cache-mutations/README.md)
for controlled outcomes, unchanged call/copy counts, native encryption cases
and rejection criteria. It establishes no latency or heap benefit.

## Shared custom-persistent namespaces

Connections using the same custom `persistentCache` object and encoded
authority-and-scope namespace coordinate mutations through
`NamespacedPersistentObjectCache` from one loaded module. Registry
read-modify-write work is serialised across those wrappers, so settled
distinct-key writes do not overwrite each other's cleanup membership.

Complete same-key sets and deletes wait for predecessors. Namespace `clear`
and `destroy` wait for earlier mutations, and later mutations wait for the
cleanup. Different payload keys and foreign namespaces remain independently
runnable before a cleanup barrier. Reads and each connection's memory remain
outside this shared ordering rule.

After a child deletion fails, cleanup drains every already-started delete,
retains the registry for retry and rejects with the first observed original
reason. A synchronous throw stops further child starts but still drains
earlier ones. This prevents a pending old cleanup from deleting a later
cooperating replacement after reporting failure. Tiered fallback and destroy
rejection behaviour remain unchanged.

Coordination retains active work only and removes idle namespace/key/barrier
state. Shared registry work adds contention; conflicting keys and cleanup can
wait behind a slow or hung delegate. Queued entry references and dependency
snapshots can exceed resident cache budgets, and cleanup errors now wait for
started deletes to settle. Inputs must remain stable until `set` settles.
Delegates must return accurate completion promises and must not await
recursive mutations into the same coordination domain.

Distinct delegate objects over one backing store, other module copies,
cross-tab writes and direct delegate mutations are uncoordinated. This is
unsuitable as shared-memory invalidation, read linearizability or durable
logout. It does not repair malformed registries or change the existing
reserved registry-key collision boundary. The built-in default IndexedDB
path, bounded-custom-delegate rejection, stored formats and public options
are unchanged. See the
[shared-namespace qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/shared-persistent-namespace-ordering/README.md)
for exact outcomes, unchanged ordinary call/copy work, native coverage and
costs. No latency, throughput, heap or production-frequency benefit is
established.

## Diagnostics

Read `db.metrics().cache` or `connection.cache.metrics()`:

| Field | Meaning |
| --- | --- |
| `indexedDbHits` | Eligible persistent results returned to callers, including each waiter on a shared read; this is not a physical IndexedDB request count. |
| `evictions` | Memory entries removed by capacity eviction. Oversized objects rejected before insertion do not count as evictions; accepted tiered write attempts still count in `writes`. |
| `persistentAvailable` | Persistence is configured and has not been disabled by a cache failure. This does not confirm a browser persistence grant or complete offline coverage. |
| `persistentEvictions` | Objects removed by committed budget or quota eviction in this built-in adapter instance, including an old copy removed for an oversized replacement. |
| `persistentQuotaRetries` | Recovery retries attempted after committed quota eviction. |
| `persistentQuotaRecoveries` | Recovery retries that completed successfully. |
| `persistentSkippedWrites` | Incoming objects excluded because they exceed the byte budget. |
| `persistentErrors` | Persistent-operation failures observed by callers in the tiered cache; a shared read failure can increment it for each waiter. |

Built-in adapter counters are per instance, not aggregated across tabs.
Discarded persistent results do not count as IndexedDB hits. A replacement
memory value counts as a memory hit; otherwise the invalidated read is a miss.
`resetMetrics()` resets the new counters but does not re-enable persistence
after a failure. A new connection creates a new cache instance.

Custom adapters keep the existing `PersistentObjectCache` interface and
control their own policy. The built-in eviction, retry, and skip counters are
zero for custom delegates; their unrelated diagnostic methods are not called.

Manual integrations can pass limits as the third
`IndexedDbObjectCache(namespace, databaseName, limits)` argument and use that
cache directly in `TieredObjectCache`. `TieredObjectCache` also accepts `false`
as its persistent tier. A bounded built-in cache cannot be used as a shared
custom delegate in `NamespacedPersistentObjectCache` or the connection
factory: eviction could remove the custom-adapter cleanup registry. Use the
factory's `persistentCacheLimits` option instead.

## Measured browser cost

The [raw Windows experiment](../evidence/browser-cache-windows-2026-12-01.json)
retains every timed sample and warmup, browser versions, environment, operation
counts, and LF-normalised source hashes. Its `gitHead` identifies the 4.0.0
baseline parent; the source hashes identify the working-tree candidate that
was actually measured.

The run used Node 22.22.2 on a shared Windows 11 x64 host with an Intel
i5-14600K, Chromium 153.0.8010.12, Firefox 155.0, and Playwright WebKit 26.6.
WebKit on Windows does not qualify Safari on Apple hardware.

Both policies used the same candidate source and began each round with 128 or
512 persisted entries. The baseline omitted the opt-in limits; it was not a
second installed package release. New keys were inserted after 16 warmups,
with 96 measured writes per round and three rounds with alternating policy
order. Bounded cases used the initial entry count as their entry limit and a
16 MiB byte budget. Each value contained 2 KiB of text plus its JSON wrapper.

The baseline grows by 112 objects per round; the bounded case stays at its
entry limit. Timings include encryption, IndexedDB completion, and any budget
eviction. Percentiles use the nearest rank across 288 successful writes per
table row. All 3,456 measured writes and 576 warmups succeeded.

| Browser | Initial entries | Default p50 ms | Default p95 ms | Bounded p50 ms | Bounded p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 128 | 0.1000 | 0.3000 | 1.9000 | 2.3000 |
| Chromium | 512 | 0.1000 | 0.2000 | 8.0000 | 12.1000 |
| Firefox | 128 | 0.0000 | 1.0000 | 2.0000 | 3.0000 |
| Firefox | 512 | 0.0000 | 1.0000 | 9.0000 | 10.0000 |
| WebKit | 128 | 16.0000 | 18.0000 | 31.0000 | 32.0000 |
| WebKit | 512 | 16.0000 | 18.0000 | 31.0000 | 32.0000 |

Values are rounded to four decimal places; raw samples are authoritative.
Browser clock quantisation affects these small measurements, including the
zero-duration Firefox samples. Each policy used one read-write transaction
and one object put per measured write. At capacity, the bounded policy also
used one namespace scan and one deletion.

The experiment's predeclared gate required bounded-write p95 at 512 resident
entries to remain at or below 50 ms in every tested engine. The run passed.
This shared-host result does not establish a general latency bound.

![Persistent browser-cache write p95 from 512 initial entries](../site/public/benchmarks/browser-cache-write-p95.svg)

A separate growth case inserted 128 objects with 8 KiB text values. The
bounded policy used 64 entries and 128 KiB as simultaneous limits. The byte
limit bound first. All 768 writes across both policies and three engines
succeeded, with the same retained counts in each engine:

| Policy | Inserted objects | Retained objects | Accounted bytes | Ciphertext bytes |
| --- | ---: | ---: | ---: | ---: |
| Default | 128 | 128 | 1,064,630 | 1,052,032 |
| Bounded | 128 | 15 | 124,800 | 123,285 |

The difference is eviction, not compression. The bounded cache deliberately
retains fewer objects. This experiment does not measure end-to-end application
latency, network savings, physical disk consumption, battery cost, production
quota frequency, mobile browsers, or persistent real-user profiles.

## Reproduce and qualify

After installing the repository's locked dependencies and Playwright browsers:

```powershell
npm run check
npm test -- tests/browser-cache-limits.test.ts tests/browser-cache-failure.test.ts tests/browser-client.test.ts tests/browser-connect.test.ts
npm run test:e2e -- tests/e2e/browser-cache.spec.ts tests/e2e/authenticated-store.spec.ts
npm run benchmark:browser-cache -- --output evidence\browser-cache-run.json --chart site\public\benchmarks\browser-cache-run.svg
```

The [benchmark harness](../benchmarks/browser-cache.mjs) starts a loopback-only
Vite helper, uses isolated browser databases, and closes its helper and
browsers on completion. It does not deploy services or change cloud resources.

[Unit cases](../tests/browser-cache-limits.test.ts) cover byte and entry
limits, replacements, oversized values, legacy rows, concurrent writers,
namespace/key retention, rollback, bounded retries, and default-path
transaction counts. The
[browser cases](../tests/e2e/browser-cache.spec.ts) cover concurrent tabs,
online refetch, incomplete offline coverage, injected quota failures, and a
denied persistence result without an automatic permission request.

Chromium additionally uses a browser-enforced 1 MiB origin quota configured
before opening the cache. Firefox and WebKit use injected quota exceptions;
their browser-managed origin quota is not exhausted by this test. Physical
disk exhaustion and power-loss durability are not qualified.

## Fit and rejection criteria

Use these limits when losing some cached objects is acceptable and the
application benefits from controlling a small persisted working set. Retain
the opt-in policy until measurements on the intended browsers and devices
support a broader default.

Reject this setup for guaranteed offline datasets, unsynchronised local write
queues, strict physical-disk caps, or workloads that cannot tolerate namespace
scans on cache writes. Do not promise offline availability after eviction or
quota fallback. A cache miss requires the normal authorised remote read and
fails clearly if the network is unavailable.

Platform references:
[browser storage quotas and eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
and [IndexedDB transactions](https://w3c.github.io/IndexedDB/#transaction-scheduling).
