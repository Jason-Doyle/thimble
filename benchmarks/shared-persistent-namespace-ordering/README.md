# Shared custom-persistent namespace coordination

Date: 3 December 2026 (UTC).

Recommendation: merge after normal CI and review. Score: 92/100 against
the prospective 85/100 threshold.

Cooperating custom-persistent wrappers must not lose registry membership
after their writes have settled. The candidate shares active-only registry
and mutation coordination by immediate delegate identity and encoded
namespace. A later scoped clear can then remove all tracked completed writes.

## Motivation and scope

The connection factory creates a new `NamespacedPersistentObjectCache` for
each connection, even when applications supply the same custom delegate
object. The baseline serialises registry updates within each wrapper only.
Concurrent distinct-key writes through different wrappers can read the same
old registry and overwrite each other's membership. All payload writes can
succeed, with no error or fallback, while a later fresh-wrapper clear leaves
readable orphan data.

The candidate changes only
[`src/browser/cache.ts`](https://github.com/Jason-Doyle/thimble/blob/403d027b79913b9f949f5b58259a3d4d447f4ae6/src/browser/cache.ts)
in production: 98 insertions and 14 deletions. A private weak association
contains active namespace state for each exact immediate delegate object.
Every admission looks up the current state; wrappers do not retain an idle
coordinator that could split later work into separate queues.

Registry read-modify-write work is serialised. Complete same-key operations
wait for predecessors, and clear/destruction acts as a namespace barrier.
Unrelated payload keys and foreign namespaces can still finish while a
payload is held. Active counts, keys, barriers and empty delegate
associations are released after settlement.

Cleanup must also drain its started child deletes before releasing a barrier
after failure. Otherwise a rejected cleanup can let a later replacement
commit, then delete it when an older pending child finally completes.
The candidate retains the registry on failure and preserves the first
observed original reason, including `undefined`. A synchronous throw stops
further child starts while earlier starts still drain.

[MDN's WeakMap documentation](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/WeakMap)
describes identity-based weak association. It supplies no cross-context
coordination. [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)
has a different cross-context scope; this change adds no Web Lock or fallback
lock protocol.

No dependency, API, input clone, retry, timeout, registry format, namespace
encoding or database version changes. The default built-in IndexedDB path
and rejection of bounded custom IndexedDB delegates are unchanged.

## Prospective method

The [protocol](protocol.json) was published at
[`881970c11949b35d937f08dd473db5191372ab4f`](https://github.com/Jason-Doyle/thimble/commit/881970c11949b35d937f08dd473db5191372ab4f)
before production edits. It fixes 16 recipes, two cache policies, HEAD and
immutable-branch shapes, two/four callers and three replicates: 384 trials
per arm. Memory uses 64 entries and 1 MiB.

The baseline is the complete cache module from merged main
`e615fda1ef8c091070e9c2970fa86ffe7b32e887`, transpiled without runtime
imports. Both arms use the same clone-owning asynchronous map delegate,
fixtures, unchanged memory implementation and locked dependencies.
There is no network or actual persistence in this comparative matrix.
Arm order alternates by every dimension.

Each trial starts with fresh wrappers and delegates, a retained same-scope
entry, a similar foreign namespace and an unrelated raw entry. Selected
payload operations are held before commit. Later mutations are admitted,
128 promise turns are drained, and the held operation is released.
Independence controls must actually finish their unrelated work before
release. Focused controls also delay promise completion after commit.

A separate admission-order logical model includes existing partial tracking
after registry, payload and cleanup failures. Post-settlement cold reads
use fresh memory. Primary and split-identity trials additionally use a fresh
wrapper to clear the namespace and read it cold again.

The split-delegate control deliberately supplies different immediate
delegate objects over one backing store. It expects lost membership and
readable orphans in both arms. Passing that control does not mean those
writes are protected.

Source, collector, verifier and tests were committed and pushed at
[`403d027b79913b9f949f5b58259a3d4d447f4ae6`](https://github.com/Jason-Doyle/thimble/commit/403d027b79913b9f949f5b58259a3d4d447f4ae6)
before the actual detached capture. All 81 inventoried inputs matched their
committed blobs and stayed unchanged. The owning branch was restored.
The sole comparative capture qualifies; no capture, CSV or graph was
overwritten.

Raw rows retain logical admissions/outcomes, every primitive start, snapshot
read, commit, failure and finish, gates, memory traces, copy work, metrics,
actual/expected stores, cold returns and coordination observations.
[Independent replay](verify.mjs) imports neither the collector nor its
fixtures. It reconstructs recipes and seeds, replays all 9,552 primitives,
4,800 reads, 4,608 commits and 144 failures, and checks logical models,
memory/copy accounting, metrics, resource bounds, all 384 pairs, CSV and
graph bytes.

Five minutes, 50,000 primitive calls and five-second operation deadlines are
diagnostic limits. Microtask turns describe controlled schedules. This is
not a latency, throughput, heap or production-frequency benchmark.

## Outcomes

Each recipe has 24 trials per arm. Every candidate trial satisfies its
declared contract.

| Recipe | Baseline contract passes | Candidate contract passes | Baseline final-state passes |
| --- | ---: | ---: | ---: |
| Concurrent distinct sets | 0/24 | 24/24 | 0/24 |
| Concurrent distinct deletes | 0/24 | 24/24 | 0/24 |
| Held set, later delete | 0/24 | 24/24 | 0/24 |
| Held delete, later set | 0/24 | 24/24 | 0/24 |
| Held set, later clear | 0/24 | 24/24 | 0/24 |
| Held set, later destroy | 0/24 | 24/24 | 0/24 |
| Held clear, later set | 0/24 | 24/24 | 0/24 |
| Held destroy, later set | 0/24 | 24/24 | 0/24 |
| Cross-wrapper barrier chain | 0/24 | 24/24 | 24/24 |
| Independent-key progress | 24/24 | 24/24 | 24/24 |
| Foreign-namespace progress | 24/24 | 24/24 | 24/24 |
| Sequential reuse | 24/24 | 24/24 | 24/24 |
| Registry failure | 24/24 | 24/24 | 24/24 |
| Payload failure | 0/24 | 24/24 | 0/24 |
| Cleanup failure | 0/24 | 24/24 | 0/24 |
| Split-delegate scope control | 24/24 | 24/24 | 24/24 |
| Total | 120/384 | 384/384 | 144/384 |

Candidate final-state passes are 384/384. Correct declared cold results rise
from 192/384 to 384/384. The historical barrier-chain recipe already reaches
the expected final state in all 24 trials, but starts conflicting work
before the held operation is released. Its improvement is the declared
ordering contract, not a measured final-state repair.

Every historical concurrent-set trial loses membership after all writes
settle, without persistent errors. Fresh-wrapper clearing leaves one
readable orphan with two callers and three with four: 48 orphan payloads
across 24 trials. The candidate leaves none in those trials. The
split-identity control still leaves 48 per arm, as explicitly expected.

![Declared contract outcomes by recipe](results/local-2026-12-03-contracts.svg)

## Work and costs

| Structural work across 384 trials per arm | Baseline | Candidate |
| --- | ---: | ---: |
| Work-phase registry reads | 1,056 | 1,056 |
| Work-phase registry write attempts | 840 | 840 |
| Work-phase payload write attempts | 672 | 672 |
| Work-phase registry delete attempts | 192 | 192 |
| Work-phase payload delete attempts | 504 | 504 |
| Work-phase failed primitive attempts | 72 | 72 |
| Work-phase committed mutations | 2,136 | 2,136 |
| All work-phase primitive attempts | 3,264 | 3,264 |
| Memory-tier successful clones | 696 | 696 |
| Logical clone-input bytes | 104,700 | 104,700 |
| All primitives, including verification | 4,752 | 4,800 |

All 384 pairs retain identical memory traces, copy work, metrics and logical
operation fulfilment/rejection outcomes. The 24 sequential-reuse pairs retain
exactly the same complete primitive tape, including inspection reads. Each sequential recipe uses
17 work-phase calls. Factory CRUD controls use three gets, three sets,
one delete and two memory-tier clones under both policies in the historical
and candidate focused suites; native factory controls confirm those counts.

The additional 48 verification-phase calls are required payload deletions
during the primary fresh-wrapper purge. Correctly retaining all membership
causes clear to delete more entries than the historical incomplete registry.
They must not be hidden as unchanged cleanup work. Total calls across both
arms are 9,552, below the fixed cap.

Candidate coordination peaks at four active operations, four tracked key
queues and one tracked barrier. Bounds hold at every recorded event,
including fresh-wrapper purge, and no association remains at quiescence.
The focused suite additionally runs 1,000 distinct namespace lifecycles
without idle history. These are logical bookkeeping observations, not
physical heap or garbage-collection measurements.

Shared registry work introduces head-of-line blocking, including between
different payload keys. Payload operations on different keys remain
independently runnable after registry work. Same-key and namespace barriers
can wait indefinitely behind a hung delegate. Pending entries and dependency
snapshots are not bounded by resident-cache budgets. Failure reporting can
now wait for the slowest started delete. None of these costs is timed here.

## Qualification and retained attempts

| Qualification | Observed outcome |
| --- | --- |
| Exact historical focused suite | 44 pass, 98 expected failures, 142 total |
| Candidate focused suite | 142/142 pass |
| Existing cache, client, factory and publication controls | 354/354 pass |
| Encrypted native schedules | 48/48 pass |
| Native connection-factory integration | 6/6 pass |
| Additional packed-module cleanup probes | 2/2 pass |
| Independent comparative replay | 768 rows and 384 pairs pass |

Native coverage is 18 cases per engine: eight selected schedules under both
policies, plus both-policy factory integration. Each uses an unbounded
custom encrypted IndexedDB delegate, two callers and HEAD entries. Physical
row observations confirm binary IV/ciphertext without plaintext values and
a non-extractable AES-GCM device key; no key is exported. There are no native
failures, skips or flaky cases.

The unchanged Windows x64 host used Node 22.22.2, Chromium 153.0.8010.12,
Firefox 155.0 and Playwright WebKit 26.6. Windows WebKit does not qualify
Safari on Apple hardware.

The initial focused suite had 44 cases: historical 14 pass/30 expected
failures; candidate 44 pass. Coverage was then expanded to all shape/caller
combinations and factory controls. An intermediate 496-case invocation had
two incorrect factory clone expectations: it expected three but observed
the existing two copies. Correcting those assertions required no production
change; the final invocation passes 496/496.

The first fixture type check also caught an overly narrow instrumentation
argument type. It was corrected before the source freeze. The first native
CLI invocation used filesystem backslashes as a Playwright regular-expression
selector and executed zero tests. Its report/log are retained. The corrected
basename selector executed all 54 cases without a source change.

Two packed-module probes cover a held delete followed by a synchronously
throwing delete and an untouched later key. Both drain the held work, stop
further child starts, preserve the original error or `undefined` rejection,
retain registry tracking, release bookkeeping and preserve the queued peer
replacement.

Root, collector and native-spec types, package build/exports and isolated
consumer checks pass. Canonical documentation feeds the website and discovery
output; no API/export or starter-example change is needed. Normal exact-head
CI and CodeQL remain mandatory before merging.

All seven local runner reports and accompanying logs are retained with exact
digests in the qualification observations. Both native helpers began with
absent data and free ports. Only their three verified generated entries were
removed after timestamp, reparse-point and stopped-listener checks; generated
keys were not read. No cloud campaign, infrastructure, runtime, CI
configuration, release or deployment change was made.

## Evidence and reproduction

| Artifact | Purpose |
| --- | --- |
| [Raw comparison](results/local-2026-12-03.json) | All primitive/event/state rows, input hashes, gates and pairs |
| [Trial CSV](results/local-2026-12-03-trials.csv) | One row per arm/trial |
| [Contract graph](results/local-2026-12-03-contracts.svg) | Exact counts from raw summary |
| [Native observations](results/native-2026-12-03.json) | All 54 browser observations and retained runner digest |
| [Qualification observations](results/qualification-2026-12-03.json) | Runner/log digests, counts, environment and packed probes |

The raw comparison is 23,427,381 bytes. SHA256:
`bf44d97e73b4476830fcce24503112152994e1ac5d80cb0f0ec85023af3d154a`.

Replay the published capture without executing either cache:

```powershell
node benchmarks\shared-persistent-namespace-ordering\verify.mjs `
  benchmarks\shared-persistent-namespace-ordering\results\local-2026-12-03.json
```

For a new capture, use an exclusively owned checkout with the installed locked
dependencies, detach at the source commit, and supply unused evidence names:

```powershell
git switch --detach 403d027b79913b9f949f5b58259a3d4d447f4ae6
npx --no-install tsx benchmarks\shared-persistent-namespace-ordering\run.ts `
  --output benchmarks\shared-persistent-namespace-ordering\results\new-run.json
```

Restore the owning branch after capture. Do not overwrite published evidence.
Focused candidate and historical suites use:

```powershell
npx --no-install vitest run tests\browser-persistent-namespace.test.ts
npx --no-install vitest run `
  --config benchmarks\shared-persistent-namespace-ordering\baseline-vitest.config.ts
npx --no-install playwright test 'cache-shared-namespace\.spec\.ts'
```

The historical command is expected to exit non-zero with the recorded
regressions. Native qualification requires installed browsers, free loopback
ports 5173/8787/8790 and absent helper data. Its existing server helper creates
local generated key material; remove only invocation-owned generated paths
after stopping the helper.

## Decision and rejection boundaries

| Criterion | Score | Basis |
| --- | ---: | --- |
| Namespace correctness | 40/40 | Settled-write membership, ordered state and failure-drain gates pass |
| Concurrency and failure compatibility | 23/25 | Independent progress and existing controls pass; delegate requirements and shared-registry contention remain |
| Reproducible evidence | 19/20 | Prospective protocol, exact historical module, raw independent replay and three native engines; synthetic schedules and Windows coverage only |
| Scope and simplicity | 10/15 | One production class and no API/schema change, with additional queue, barrier, registry-tail and release logic |
| Total | 92/100 | Above 85/100, subject to all hard gates and review |

This is an engineering judgement, not a probability.

Reject promotion if membership, state, first-reason failure draining, scoped
cleanup, ordinary call/copy counts, independent-key progress or released
bookkeeping regresses, or if normal exact-head CI fails.

Use the change only for cooperating wrappers from one loaded module sharing
the exact same immediate delegate object and encoded namespace. Distinct
delegate objects over one store, module copies, tabs, direct writes and
recursive awaited same-domain mutations are poor fits. Inputs must remain
stable until `set` settles and delegate promises must reflect completion.

Reads and shared memory are not fenced. A peer can retain stale memory or
fill it after cleanup. This provides no durable logout, arbitrary malformed
registry repair, reserved-key collision fix, cancellation, production race
frequency, provider-cost, latency, throughput, heap or GC benefit.
