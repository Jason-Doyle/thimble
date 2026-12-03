# Bounded memory namespace bookkeeping

Date: 3 December 2026 (UTC).

Recommendation: merge the scoped built-in namespace change after normal CI and
review. Score: 91/100 against the prospective 85/100 threshold, using the
published assessment weights.

Concrete built-in namespace chains no longer retain every missed, rejected or
evicted key. Clearing captures the root cache's resident keys once and deletes
matching encoded namespace keys. This intentionally clears resident objects
written by another wrapper in the same namespace, including when the clearing
wrapper is new. Unknown custom subclasses retain delegated tracked-key cleanup
and its potentially unbounded history.

## Motivation and scope

The merged baseline bounded resident objects, but each namespace wrapper also
kept a separate `Set` of every key passed to `get` or `set`. Misses, oversized
rejections, capacity eviction and direct root clearing did not remove that
history. Discovery retained 1,000 missed keys and performed 1,000 deletes
during clear while the root held no objects. A fresh same-namespace wrapper
also could not clear an object written through an earlier wrapper.

The candidate uses established JavaScript lifetime association.
[MDN's WeakMap guidance](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/WeakMap)
describes associating private metadata without strongly retaining its object
keys, including when a value references its own key. This motivates the
module-private capability registry; it does not establish measured garbage
collection or heap savings.

Only [`src/browser/cache.ts`](https://github.com/Jason-Doyle/thimble/blob/f755744322f0cdf979a01bd93f08dd163808bd11/src/browser/cache.ts)
changes in production: 54 insertions and nine deletions. Exact built-in
constructors register private prefix-clear capabilities. Namespace wrappers
compose encoded prefixes through known built-in delegates. The concrete root
snapshots resident keys, then invokes its normal delete method for matches.

Subclasses are deliberately not registered: they can override methods and use
different storage while leaving the base map empty. Unknown delegates use
the existing tracked-key forwarding path. This includes subclasses that
currently inherit storage and objects from another loaded module copy.
There is no new public method, option, dependency, cache limit, byte formula,
policy, persistence operation, wire format or stored schema.

## Prospective method

The [protocol](protocol.json) was published at
[`5429bdf901d1f67c76d777165425bb3c8f6053c1`](https://github.com/Jason-Doyle/thimble/commit/5429bdf901d1f67c76d777165425bb3c8f6053c1)
before production edits. It fixes 16 schedules, entry limits of 4 and 16,
history lengths of 128 and 512, ASCII and delimiter/Unicode namespaces, and
three replicates: 384 trials per arm. Byte limits are the entry limit times
256. These deliberately selected schedules test resource and cleanup
contracts, rather than production request frequencies.

The baseline cache module is transpiled directly from merged main
`fee8add0b7f55befbc0f0e92cf009b5514c47f73`. Other source and dependencies are
shared between arms. Every trial starts with fresh caches. Arm order alternates
by schedule, capacity, history length, encoding and replicate.

Source, collector and tests were committed and pushed at
`f755744322f0cdf979a01bd93f08dd163808bd11` before collection. The first and
only comparative capture ran from an actual detached checkout of that commit,
then restored the owning branch. All 768 rows and 384 pair gates passed. No
capture was overwritten or replaced.

Rows retain exact resident keys, value digests and LRU order; expected states;
returned-value and operation-sequence digests; before/after historical-key
counts; root and legacy iterator visits; memory calls; copy work; accounting;
and failure/retry observations. Long operation sequences use exact counts
and digests. Source inputs must match committed blobs before collection and
remain unchanged afterwards. The collector refuses overwrite and caps the
matrix at five minutes and two million root-memory calls.

The matrix performs no network or persistent operation. Separate lifecycle
and native-browser controls qualify integration. Capture timestamps are
diagnostic and do not measure operation latency.

## Results

The combined resource/cleanup contract passes 168/384 baseline trials and
384/384 candidate trials. This is not a count of corrupted reads: all 168
baseline history trials return the expected data but fail the bounded-history
contract. Another 48 baseline trials retain same-namespace objects that the
new cleanup contract requires removing. Data-state/return checks therefore
pass 336/384 baseline trials and 384/384 candidate trials.

Each table row represents 24 trials per arm. Key counts sum tracking across
all fixture wrappers before clear; visit counts sum the clear phase. Totals
are across independent caches, not one working set. Ordinary hot/LRU controls
do not clear.

| Schedule | Baseline qualified | Candidate qualified | Baseline tracked keys | Candidate tracked keys | Baseline clear visits | Candidate clear visits |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| miss-history | 0/24 | 24/24 | 7,680 | 0 | 7,680 | 0 |
| churn-history | 0/24 | 24/24 | 7,680 | 0 | 7,680 | 240 |
| oversized-history | 0/24 | 24/24 | 7,680 | 0 | 7,680 | 0 |
| other-scope-eviction | 0/24 | 24/24 | 7,920 | 0 | 7,680 | 240 |
| root-clear-history | 0/24 | 24/24 | 7,680 | 0 | 7,680 | 0 |
| nested-misses | 0/24 | 24/24 | 15,360 | 0 | 7,680 | 0 |
| nested-churn | 0/24 | 24/24 | 15,360 | 0 | 7,680 | 240 |
| same-namespace-peer | 0/24 | 24/24 | 240 | 0 | 0 | 240 |
| recreated-wrapper | 0/24 | 24/24 | 240 | 0 | 0 | 240 |
| ordinary-hot | 24/24 | 24/24 | 240 | 0 | 0 | 0 |
| ordinary-lru | 24/24 | 24/24 | 264 | 0 | 0 | 0 |
| scope-isolation | 24/24 | 24/24 | 48 | 0 | 24 | 48 |
| prefix-collision | 24/24 | 24/24 | 48 | 0 | 24 | 72 |
| explicit-delete | 24/24 | 24/24 | 24 | 0 | 0 | 24 |
| custom-delegate | 24/24 | 24/24 | 7,920 | 7,920 | 7,920 | 7,920 |
| custom-delete-failure | 24/24 | 24/24 | 7,920 | 7,920 | 15,648 | 15,648 |
| Total | 168/384 | 384/384 | 86,304 | 15,840 | 77,376 | 24,912 |

![Mean historical namespace keys before clear, with the custom fallback shown explicitly](results/local-2026-12-03-history.svg)

All 336 concrete built-in candidate trials retain zero historical keys before
and after clear or the ordinary-work phase. The 48 custom-subclass trials
intentionally retain legacy history and match baseline forwarding and retry
observations. In the failure schedule, the first deletion pass throws after
deleting one resident object. Tracking remains available for a successful
retry.

| Counter, per arm | Baseline | Candidate |
| --- | ---: | ---: |
| Work-phase root get | 38,520 | 38,520 |
| Work-phase root set | 40,272 | 40,272 |
| Work-phase root delete, including internal eviction | 69,840 | 69,840 |
| Work-phase direct root clear | 24 | 24 |
| Instrumented built-in entry clones | 39,912 | 39,912 |
| Logical clone-input JSON bytes | 6,254,484 | 6,254,484 |
| Built-in-path historical keys before clear, summed | 70,464 | 0 |
| Built-in-path clear key visits | 53,808 | 1,344 |
| Built-in-path forwarded clear deletes | 53,808 | 1,008 |
| Custom-path clear key visits | 23,568 | 23,568 |
| Clear-phase get / set / clone | 0 / 0 / 0 | 0 / 0 / 0 |

Work-phase root operation counts, sequence digests and copy work match in every
pair, including all 48 ordinary hot/LRU pairs. Outside the two declared
same-namespace cleanup schedules, returned values and final resident
values/order match. Byte accounting and eviction metrics are checked against
the declared states.

Counters cover root methods and successful built-in `structuredClone` calls.
Fixture snapshots, custom-backend copying and digest preparation use the held
original clone and are excluded. WeakMap operations, prefix checks, legacy
Set management and temporary snapshot allocation are not included in these
root-method counters. Logical JSON copy bytes are not allocation sizes.

The snapshot trade-off is visible: scope isolation visits two resident keys
instead of one historical key; the collision control visits three instead of
one; explicit-delete visits one instead of zero. Fresh same-namespace clearing
also does more work because it now removes resident objects. The bound is the
whole shared root's resident count, rather than the clearing scope's count.

## Qualification

| Check | Observation |
| --- | --- |
| Exact historical-cache focused suite | 18 passed, 15 expected failures, 33 total |
| Candidate focused suite | 33 passed |
| Existing cache, admission, hydration, ownership, client, connection and publication controls | 242 passed |
| Chromium / Firefox / WebKit | 18 passed in each engine; 54 total; no failures, skips or flaky cases |
| Root, Studio, Worker and collector type checks | Passed |
| Package build, isolated consumer and export verification | Passed |
| Canonical documentation and website repository links | 50 Markdown files, 47 routes and two link tests passed |

Before production edits, the original 32-case historical suite reproduced
14 failures. Its report is retained separately. The expanded 33-case suite
adds a default-limit case: after 2,048 distinct misses and 1,024 fitting
writes, clear forwards 512 resident deletes instead of the baseline's 3,072
historical deletes. Both baseline observations and the candidate reports have
recorded counts and digests in the
[qualification observations](results/qualification-2026-12-03.json).

Focused cases also cover new keys added by reentrant deletion hooks, nested
custom failure/retry isolation, a custom namespaced subclass with independent
storage, and reuse after direct root clearing.

Native coverage comprises 18 direct history/namespace/custom cases, 24 tiered
lifecycle/policy cases, and 12 connection-factory cases. Tiered `clearMemory`,
changed policy, `clearAll` and `destroy` preserve another namespace, subsequent
reuse and expected persistent calls under both policies. Each lifecycle case
makes two persistent set attempts and no get/delete; only `clearAll` calls
persistent clear and only `destroy` calls persistent destroy.

Factory cases configure both layouts and policies, then clear memory through
a fresh same-scope connection while preserving another scope. They qualify
cache wiring, not end-to-end queries or database throughput. Lifecycle
persistence is a counting fixture, not encrypted IndexedDB qualification.

Local observations used Node 22.22.2 on a shared Windows x64 host without a
runtime upgrade. Native tests used the existing loopback helper. No provider
campaign or infrastructure change ran. Windows WebKit does not qualify Safari
on Apple hardware. Supported-Node website and full repository qualification
remain the normal CI gate.

## Cost, limitations and rejection criteria

Each recognised built-in instance adds a weak capability registration and
callback. Namespace construction resolves the delegate capability, and
get/set/delete retain a conditional tracking check. Each built-in clear
allocates a temporary array of root resident keys and checks their full
prefixes. Clearing an empty scope in a large shared root can cost more than
the old empty-wrapper clear. Large explicitly configured roots increase that
scan and transient snapshot size.

Clearing is now namespace-wide for recognised built-in chains, including
peer-created resident values. Applications that depended on wrapper-local
cleanup should reject this semantic change or use separate root caches.
Other namespaces, unrelated raw keys and nested siblings remain isolated.
The existing length-prefixed namespace encoding is unchanged.

A snapshot bounds visited key names. New key names added by deletion hooks
after capture are not visited; replacements under an already captured key
can still be deleted. This is not versioned or linearizable clearing.
Existing local tiered invalidation is unchanged. Pending reads in other
instances can refill shared memory later; there is no cross-tab, durable
logout or persistent-write ordering guarantee.

Unknown subclasses and unrecognised module instances keep delegated
tracked-key cleanup. Their history can still grow with accesses, including
misses and eviction. Nested custom cleanup filters the tracked keys at that
boundary and preserves failed-delete retry tracking. This exception is
necessary to avoid bypassing overridden methods and independent storage.
The candidate does not qualify arbitrary custom-adapter resource use.

The 16 MiB default remains an entry-accounting budget. Weak capabilities,
live wrapper count, transient serialization and snapshots, custom history,
and browser implementation overhead are outside it. The registry alone does
not strongly root its keys, but no garbage-collection schedule or physical
heap measurement is established.

Reject the candidate if same-namespace peer cleanup is inappropriate, the
resident scan is unacceptable for a configured root, custom method forwarding
or retry is bypassed, unrelated keys or LRU/accounting change, candidate
history grows, or native/repository qualification fails. All local mandatory
gates pass. No latency, throughput, heap, allocation-size, production-frequency,
network-saving or provider-cost benefit is claimed.

## Merge-worthiness assessment

| Category | Score | Basis |
| --- | ---: | --- |
| Bounded bookkeeping and clear work | 34/35 | All 336 built-in trials retain zero history; clear visits are resident-bounded; custom history and transient arrays remain |
| Correctness and compatibility | 23/25 | All 384 candidate contracts and native/focused controls pass; peer cleanup intentionally changes semantics and custom implementations cannot be exhaustively qualified |
| Reproducible evidence | 18/20 | Prospective protocol, published frozen source, detached capture, all rows and digests; one observed host |
| Scope and simplicity | 16/20 | One production file, unchanged public surface and formats; private capability dispatch, constructor guards and custom fallback add complexity |
| Total | 91/100 | Above 85/100, with all local mandatory gates passing |

## Evidence and reproduction

The raw artifact is authoritative:

- [Raw paired rows and source inventory](results/local-2026-12-03.json)
- [Derived trial CSV](results/local-2026-12-03-trials.csv)
- [Derived historical-key graph](results/local-2026-12-03-history.svg)
- [Derived qualification observations](results/qualification-2026-12-03.json)
- [Collector](run.ts), [fixtures](fixtures.ts) and [prospective protocol](protocol.json)

| Provenance item | SHA256 |
| --- | --- |
| Raw JSON, 3,520,396 bytes | `7fbc3f89f30a24278b8b5f344bb0da2c9a3722d43a09f7b2a0342ec5cf589594` |
| Protocol, LF-normalised | `95847bdab25d67928ac8cbc46fc025d85133ab33200d9a7a8d3dfce1743fd43f` |
| Baseline cache source, LF-normalised | `bae973215a9789cb05b7132bb21e16527313d8e4517592b03d2cbc32a299d082` |
| Candidate cache source, LF-normalised | `4e2f0244442a9ea78fecaaf8dd3afb3e4a7c811fde9c3f8ae09247d5d6a3fa2c` |

Capture ran from `2026-12-03T05:26:13.774Z` to
`2026-12-03T05:26:14.579Z`. All 78 recorded inputs matched committed source
and remained unchanged.

Use the repository's locked dependencies and installed Playwright browsers.
Start from the frozen source, with the baseline commit available locally:

```powershell
git switch --detach f755744322f0cdf979a01bd93f08dd163808bd11
npm ci
npm test -- --config benchmarks\memory-namespace-bookkeeping\baseline-vitest.config.ts
npm test -- tests\browser-memory-namespace.test.ts tests\browser-memory-admission.test.ts tests\browser-cache-hydration.test.ts tests\browser-cache-limits.test.ts tests\browser-cache-failure.test.ts tests\browser-client.test.ts tests\browser-connect.test.ts tests\browser-head-publication.test.ts tests\browser-read-ownership.test.ts
npm run check
npx tsc -p benchmarks\memory-namespace-bookkeeping\tsconfig.json --noEmit
npm run test:e2e -- 'memory-namespace\.spec\.ts'
node --import tsx benchmarks\memory-namespace-bookkeeping\run.ts --output benchmarks\memory-namespace-bookkeeping\results\local-reproduction.json
```

The historical-cache command is expected to exit non-zero with the 15 declared
failures. The final collector command requires a new output filename and
creates JSON, CSV and SVG without changing branches or refs. It does not
require a live remote branch tip. Reproduced timestamps and environment
metadata can differ; compare states, counts, pair gates and source digests.
Package qualification uses `npm run build:package` followed by
`npm run verify:package`; canonical documentation uses `npm run verify:docs`.
