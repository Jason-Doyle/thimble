# Lifecycle-aware logout regression assertions

Date: 7 December 2026 UTC.

Merge-worthiness: 83/100. Defer. Local and native qualification pass, but
the new ordinary unit fixture cannot load in the normal shallow checkout.
The earlier conditional 91/100 score is not a completed qualification.
No feature PR is proposed. There is no production source, public API,
package, dependency, runtime or workflow change.

The normal immutable-fill regression test previously required every
historical caller to initiate a remote request before logout. A caller can
instead reject at its post-cache-lookup lifecycle check without issuing that
request. P29 accepts that bounded cancellation outcome while requiring every
caller to reject with the logout error and prohibiting cache publication.
The retained qualified-P20 client must still issue exactly one remote read.
All non-logout counts and common assertions are preserved.

## Scope and evidence

The [prospective protocol](protocol.json) was published at
[`66d5c80`](https://github.com/Jason-Doyle/thimble/commit/66d5c80f716ee13121ea79db275bcf8bd6a1732b)
before test edits. Baseline main is
[`43255db`](https://github.com/Jason-Doyle/thimble/commit/43255db4bd0db64744ab86f99bea9f87a3e24632),
whose own CI and CodeQL passed. Frozen tests, assertion, driver, collector and
verifier were published at
[`a572cfe`](https://github.com/Jason-Doyle/thimble/commit/a572cfece4d74455cfc7fc07336ee5ed14a19f06)
before the sole scored local comparison and sole scored native invocation.

The [original local JSON](results/local-2026-12-07.json) and
[original native JSON](results/native-2026-12-07.json) are the source of truth.
The [per-oracle CSV](results/local-2026-12-07-trials.csv), graphs and
[qualification manifest](results/qualification-2026-12-07.json) retain the
derived counts, original attachments, source identities and preparation-log
identities. That manifest is the original local/native record, including
its conditional score and document identities at publication `b59ee69`.
The [checkout qualification outcome](results/checkout-qualification-2026-12-07.json)
records the subsequent compatibility blocker and final defer decision.
No frozen input was repaired and no scored capture was repeated.

The original P20 fixture, protocol, raw data, executables and fixed-count
qualification remain byte-identical to main. P29 does not rescore that
experiment. P28 remains parked at its 83/100 negative outcome with closed
PR #79, and P26/P24/P22/P19/P7 remain unchanged. A passing P29 result does
not retrospectively qualify or unpark P28.

P28's two normal CI attempts observed seven and three remote requests instead
of eight in the same historical WebKit logout case. Read-only Windows WebKit
discovery for P29 produced twenty complete observations, all with eight
historical requests or one qualified-P20 request. It did not reproduce or
explain the Linux variation. The underlying scheduling cause remains
unestablished; this experiment qualifies the observable cancellation contract.

## Controlled schedule

The driver uses the two unchanged archived P20 executable graphs: historical
source `257ed4a` and qualified-P20 source `299a298`, each with nineteen verified
source-module hashes. Both oracles evaluate the same recorded outcome.
There is no P29 runtime or product-performance A/B comparison.

Thirty-six actual cases combine snapshot, trie and covering-index reads;
fanout two/eight; selected admission counts one/two and one/three/seven/eight;
and both archived product variants. All data is controlled opaque JSON.

The driver holds the real lifecycle publication lock, admits the leader and
waits for its publication request. It admits additional historical callers
sequentially until their remote work has completed and publication is queued.
Remaining target-cache misses wait at an explicit promise gate. After every
caller reaches its target miss, logout starts, the cache gates and publication
lock are released, and every caller and logout is awaited. Qualified-P20
followers continue sharing the leader's fill.

There are no arbitrary scheduling sleeps. `Date.now` is fixed solely for
metadata; saved real timers bound owned barriers at ten seconds. Cleanup
settles callers/locks/logout, clears owned cache state and restores globals.
The new fixture does not modify the archived P20 fixture.

## Local oracle results

| Input category | Inputs | Legacy correct | Lifecycle-aware correct |
| --- | --- | --- | --- |
| Actual valid cancellation | 36 | 24 | 36 |
| Labelled synthetic invalid observations | 54 | 30 | 54 |
| Total | 90 | 54 | 90 |

![Oracle classification accuracy](results/local-2026-12-07-decisions.svg)

The twelve valid historical partial-admission cases establish that fewer
requests can coexist with complete logout rejection and zero publication.
They deliberately exercise admission counts; they do not measure naturally
occurring cancellation frequency.

The synthetic faults mutate six complete actual observations, one per path
and archived product variant at fanout eight. They are oracle tests, not
claims that a product produced those faults.

| Synthetic fault | Inputs | Legacy rejected | Lifecycle-aware rejected |
| --- | --- | --- | --- |
| Fulfilled caller | 6 | 0 | 6 |
| Wrong rejection error | 6 | 0 | 6 |
| Missing caller | 6 | 0 | 6 |
| Duplicate caller | 6 | 0 | 6 |
| Zero requests | 6 | 6 | 6 |
| Excess requests | 6 | 6 | 6 |
| Fractional request count | 6 | 6 | 6 |
| Cache publication | 6 | 6 | 6 |
| Persistent set | 6 | 6 | 6 |

Twenty-four complete accepted controls retain the same full observation,
ledger and successful oracle outcome. Thirty already-rejected faults retain
the rejection decision only; diagnostic strings differ and are not described
as complete-work controls.

The new assertion requires exactly the expected unique callers, owner and
round, the source-defined logout error for each, no publications/persistent
sets, and integral historical request counts from one through fanout.
Qualified-P20 requests remain exactly one. Existing fatal, cleanup,
input-preservation and ownership checks remain.

## Native observations

| Runtime | Actual cases | Legacy accepted valid cases | Lifecycle-aware accepted valid cases | Rejected callers | Remote requests |
| --- | --- | --- | --- | --- | --- |
| Chromium 153.0.8010.12 | 36 | 24 | 36 | 216 | 84 |
| Firefox 155.0 | 36 | 24 | 36 | 216 | 84 |
| Windows WebKit 26.6 | 36 | 24 | 36 | 216 | 84 |
| Total | 108 | 72 | 108 | 648 | 252 |

All 108 tests pass with three workers, no retries, skips or flakes. All use
native Web Locks on a routed secure localhost origin, without a server or
real network. Every observation passes exact gate/outcome/read-count,
input-preservation, zero-publication and cleanup contracts. JSON is encoded
inside `page.evaluate`, then parsed once; each envelope preserves an own
`__proto__` JSON-data sentinel. Windows WebKit is not a Safari qualification.

## Recorded interface work

| Fanout | Archived product | Actual Node cases | Remote requests |
| --- | --- | --- | --- |
| 2 | historical-p20 | 6 | 9 |
| 2 | qualified-p20 | 6 | 6 |
| 8 | historical-p20 | 12 | 57 |
| 8 | qualified-p20 | 12 | 12 |

![Scheduled remote calls](results/local-2026-12-07-admissions.svg)

These are requests in deliberately controlled schedules and unchanged old
product variants. They are not work saved by P29. Both oracles consume the
same observations and introduce no product requests. The 36 actual Node
cases retain 216 caller rejections and 84 remote requests; the 54 synthetic
faults are excluded from physical-work totals.

CPU, allocations, heap, GC, latency, throughput, storage/network efficiency,
production incidence and production benefits are unmeasured. This does not
prove that every future CI run will be stable.

## Verification and limits

The frozen independent entry point reconciles all 180 source inputs,
both nineteen-module archived graphs, the two-module fixture graph,
all 36 exact Node replays with only global event interleaving removed,
every mutation and all 180 oracle rows. It checks all 3,240 CSV data cells,
all eight SVG bars/labels/geometry, every original native attachment and
all 216 native oracle evaluations.

The focused suite passes 90 cases; exact legacy-oracle substitution passes
54 and fails the 36 changed expectations. Related regressions pass 634 cases
in fourteen files with no skips. Repository, Studio, Worker and explicit
experiment types pass. The initial DOM LockManager return-type and query
generic diagnostics are retained and were corrected before source freeze.
The authoritative protocol/cohort/formats preflight, twelve non-scoring
native preparation cases and staged source-scope guard passed before freeze.

The normal test still uses the archived P20 executables. P29 adds no new
current-production coverage claim; existing current-client/cache regressions
remain in the related and normal suites. The broader runtime/build/package/
browser/site/container/Kubernetes checks must pass on the exact publication
head before recommending a merge. Local Node remains 22.22.2; the supported
site build would be required through normal CI, without a shared runtime upgrade.

### Shallow-checkout blocker

The new unit suite calls `freshApi`, which imports the qualification
verifier's `products()` loader. That loader reads the archived asset through
Git at baseline `43255db`, then verifies historical source at `257ed4a`
and `299a298`. A normal depth-one checkout does not contain those commits.
The existing workflow uses `actions/checkout@v5` without a depth override;
its original main-run log records `fetch-depth: 1` and `git fetch --depth=1`.

An isolated depth-one checkout of the exact publication reproduces failure
in that loader before any ordinary unit case can start. The archived asset
is present on disk, but Git cannot resolve the requested historical object:

```text
fatal: path 'benchmarks/immutable-fill-coalescing/results/local-2026-12-04.json' exists on disk, but not in '43255db4bd0db64744ab86f99bea9f87a3e24632'
```

The loader exits with Node status 1 and Git status 128. All three required
historical commits are absent. Checked-out source differs only by Windows
line endings, which are normalised for source identity; those endings do
not supply missing Git objects. The initial diagnostic matcher assumed a
different Git error wording, and its first byte check encountered CRLF.
Both observations and the original loader failure are retained. Reconciliation
does not rerun or alter the scored candidate.

Full-history local/native success therefore does not qualify normal CI.
No hosted CI run or feature PR is started after this blocker is established.
The frozen unit fixture/verifier is not repaired, history is not fetched to
bypass the normal checkout contract, and no workflow change or recapture is
made. Canonical documentation promotion is removed. A separate qualification
would need an ordinary test-loading path that does not require historical
Git objects.

## Score and rejection criteria

| Component | Score | Basis |
| --- | --- | --- |
| Correctness and fit | 37/40 | Correct valid cancellation classification and stronger rejection/publication checks; test-only scope. |
| Compatibility and work | 15/25 | No production or archived changes; the new ordinary unit loader requires history absent from normal CI. |
| Reproduction | 18/20 | Prospective freeze, exact identities/replays and three native engines; original Linux scheduling cause remains unknown. |
| Simplicity | 13/15 | Small shared assertion and five-line CI integration, with a larger isolated qualification driver. |
| Total | 83/100 | Below the 85 threshold; shallow-checkout compatibility and the full normal-CI gate remain unqualified. |

Reject promotion if valid/invalid classification, complete accepted controls,
declared reject controls, gate/ledger/cleanup, original/source identities,
native cohort or required normal CI checks fail. Do not waive a failed
frozen gate, tune the cohort, alter an archived expectation or recapture
to obtain a passing result.

## Reproduce

From a publication checkout with the frozen source commit available:

```powershell
npm ci
node --import tsx benchmarks\lifecycle-logout-regression\verify.mjs benchmarks\lifecycle-logout-regression\results\local-2026-12-07.json benchmarks\lifecycle-logout-regression\results\native-2026-12-07.json
npx vitest run tests\lifecycle-logout-regression.test.ts
npx tsc -p benchmarks\lifecycle-logout-regression\tsconfig.json --noEmit
```

For a separate comparison, use an isolated clean checkout of frozen source
`a572cfece4d74455cfc7fc07336ee5ed14a19f06`, detached HEAD and new output
filenames. Never overwrite the original artifacts. The collector accepts
`--output`; the native configuration requires `P29_SOURCE_COMMIT` and a
detached matching source, with `P29_PREPARATION` unset or zero.

## Industry references

- [Playwright: test user-visible behaviour](https://playwright.dev/docs/best-practices#test-user-visible-behavior)
  and [web-first assertions](https://playwright.dev/docs/best-practices#use-web-first-assertions)
  support isolated tests and explicit behavioural contracts.
- [MDN: job queue and event loop](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Execution_model#job_queue_and_event_loop)
  distinguishes asynchronous host completion from elapsed event-loop tasks.

These references were checked on 7 December 2026. They motivate the
test methodology and establish no specific WebKit root cause.
