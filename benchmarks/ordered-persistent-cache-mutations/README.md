# Ordered persistent cache mutations

Date: 3 December 2026 (UTC).

Recommendation: merge the per-instance mutation-ordering change after normal
CI and review. Score: 91/100 against the prospective 85/100 threshold.

An older persistent mutation must not undo newer admitted work after both
operations settle. The candidate orders same-key mutations and places
`clearAll` and `destroy` behind earlier admitted work. Unrelated keys remain
independently runnable. Memory updates and pending-read invalidation remain
immediate.

## Motivation and scope

The merged baseline starts persistent mutations independently. A held older
set can therefore finish after a newer set, delete or cleanup and restore
obsolete state. A held older delete or cleanup can instead remove newer
state. The existing read-invalidation guards address old read snapshots;
they do not solve these write-completion races.

IndexedDB transaction ordering does not order all asynchronous work before
transaction creation. The built-in cache awaits device-key access and
encryption before creating its object-write transaction.
[MDN's transaction guidance](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction)
describes transaction scheduling by creation order. It does not imply
caller-invocation ordering across those earlier awaits.

Only [`src/browser/cache.ts`](https://github.com/Jason-Doyle/thimble/blob/c727304a0e83bcefde722b321de6e0109ad674ee/src/browser/cache.ts)
changes in production: 46 insertions and eight deletions, all within
`TieredObjectCache`.

The implementation keeps one current promise per outstanding key and a
whole-cache cleanup barrier. A key mutation waits for its same-key predecessor
or the preceding barrier. Cleanup waits for all earlier admitted work; later
mutations wait for cleanup. Settled owners remove their bookkeeping only if
they still own that key or barrier. Failed predecessors do not poison admitted
successors.

Admission still happens at invocation. Already admitted operations attempt
their adapter calls even if an earlier operation subsequently disables
persistence. Future calls retain the existing fallback checks. Destroy still
attempts configured persistence after fallback and still rejects on failure.
There is no public option, dependency, retry, timeout, cancellation, input
snapshot, cache limit, policy, wire-format or IndexedDB schema change.

## Prospective method

The [protocol](protocol.json) was published at
[`1580926f163c0eb67ed4be0dfe20c04f7081812b`](https://github.com/Jason-Doyle/thimble/commit/1580926f163c0eb67ed4be0dfe20c04f7081812b)
before production edits. It fixes 16 recipes, two cache policies, two object
shapes, two ready-release orders and three replicates: 384 trials per arm.
The multikey recipes use four unrelated keys in addition to the main key.
Memory limits are 64 entries and 1 MiB.

The baseline is the complete cache module from merged main
`44e0442d3fd1e19da97175b6e8929c377410b29b`, transpiled without runtime
imports. Both arms share the same unchanged memory implementation, fixtures
and dependencies. Each trial starts with fresh caches. Arm order alternates
by recipe, policy, shape, release order and replicate.

The adapter records admissions, starts, commits or failures, finishes and
public settlements. The scheduler releases the oldest or newest currently
ready operation and awaits its completion before selecting the next one.
Expected persistent state applies admitted successful operations in
invocation order. Expected memory applies immediate invocation effects.
A cold read after all operations settle checks the persistent result or
declared fallback.

HEAD values change revision and root. Branch values and ETags remain
immutable; those trials distinguish presence and cache metadata rather than
inventing changing content under an immutable identity.

Source, collector and tests were committed and pushed at
`c727304a0e83bcefde722b321de6e0109ad674ee` before collection. The first and
only comparative capture ran from an actual detached checkout of that
commit, then restored the owning branch. All 79 inventoried source inputs
matched committed blobs and remained unchanged. No capture was overwritten
or replaced.

Raw rows retain operation descriptors, every adapter/lifecycle event, exact
metadata and value digests, expected and actual states, cold returns,
memory traces and digests, successful clone counts and logical input bytes,
public metrics, adapter counts, overlap and queue observations. All 384 pair
gates passed. Collection has a five-minute deadline and a 50,000-adapter-call
cap; the matrix made 2,784 calls including cold verification.

This is a deterministic correctness experiment without network or actual
persistence in the comparative matrix. Diagnostic deadlines and timestamps
are not latency measurements. Encrypted native-browser integration is
qualified separately.

## Results

Expected outcomes pass in 264/384 baseline trials and 384/384 candidate
trials. All 120 declared newest-ready-first conflicts reproduce in the
baseline. Immediate memory, metrics and failure outcomes are correct in both
arms. All baseline outcome failures concern persistent state and the
subsequent cold read.

Strict invocation ordering is a separate check: 72/384 baseline trials and
384/384 candidate trials pass. Some baseline schedules produce the expected
final state despite starting conflicting operations concurrently. A correct
final value alone does not establish ordering.

Each recipe has 24 trials per arm, including both release orders.

| Recipe | Baseline outcomes | Candidate outcomes | Baseline ordered | Candidate ordered |
| --- | ---: | ---: | ---: | ---: |
| late-set-newer-set | 12/24 | 24/24 | 0/24 | 24/24 |
| late-set-delete | 12/24 | 24/24 | 0/24 | 24/24 |
| late-set-clear | 12/24 | 24/24 | 0/24 | 24/24 |
| late-set-destroy | 12/24 | 24/24 | 0/24 | 24/24 |
| late-delete-set | 12/24 | 24/24 | 0/24 | 24/24 |
| late-clear-set | 12/24 | 24/24 | 0/24 | 24/24 |
| late-destroy-set | 12/24 | 24/24 | 0/24 | 24/24 |
| cascading-sets | 12/24 | 24/24 | 0/24 | 24/24 |
| multi-key-clear | 12/24 | 24/24 | 0/24 | 24/24 |
| barrier-chain | 12/24 | 24/24 | 0/24 | 24/24 |
| unrelated-overlap | 24/24 | 24/24 | 24/24 | 24/24 |
| sequential-lifecycle | 24/24 | 24/24 | 24/24 | 24/24 |
| disabled-policy | 24/24 | 24/24 | 0/24 | 24/24 |
| write-failure | 24/24 | 24/24 | 0/24 | 24/24 |
| destroy-failure | 24/24 | 24/24 | 0/24 | 24/24 |
| memory-only | 24/24 | 24/24 | 24/24 | 24/24 |
| Total | 264/384 | 384/384 | 72/384 | 384/384 |

![Expected memory, persistent and cold-read outcomes by recipe](results/local-2026-12-03-correctness.svg)

The graph shows outcomes, not the stricter adapter-ordering count.
The 24 trials for each recipe are selected schedules, not estimates of
production failure rates.

| Counter, per arm | Baseline | Candidate |
| --- | ---: | ---: |
| Work-phase memory get | 0 | 0 |
| Work-phase memory set | 768 | 768 |
| Work-phase memory delete, including set replacement | 888 | 888 |
| Work-phase memory clear | 336 | 336 |
| Successful work-phase entry clones | 768 | 768 |
| Logical clone-input JSON bytes | 115,584 | 115,584 |
| Persistent set attempts | 720 | 720 |
| Persistent delete attempts | 96 | 96 |
| Persistent clear attempts | 144 | 144 |
| Persistent destroy attempts | 144 | 144 |
| Cold verification persistent get | 288 | 288 |
| Total recorded adapter calls | 1,392 | 1,392 |
| Observed persistent errors | 48 | 48 |
| Trials with empty queue bookkeeping at quiescence | 384 | 384 |
| Maximum tracked key queues in these trials | 0 | 5 |

Every pair has identical action memory traces, sequence digests, copy work,
adapter-attempt counts, admission outcomes and action metrics. Outside the
120 declared conflicts, final persistent values and cold returns also match.
The two failure recipes retain the later admitted attempt; set failure
retains fallback and destroy failure retains rejection.

| Controlled overlap | Baseline maximum | Candidate maximum |
| --- | ---: | ---: |
| Unrelated keys, held before the final drain | 5 | 5 |
| Four earlier keys, whole-cache clear, later set | 6 | 4 |
| Three same-key sets | 3 | 1 |
| Alternating same-key work and cleanup barriers | 5 | 1 |

All 24 unrelated-overlap trials in each arm start five held operations.
The candidate does not globally serialise those keys. An underlying adapter
may still apply its own locks.

These counters cover root memory methods, matching persistent-adapter calls
and successful built-in `structuredClone` calls. Fixture snapshots, fake-store
copies and digest preparation use the held original clone and are excluded.
Promise allocation, callbacks, map operations and dependency arrays are not
counted as entry clones. Logical JSON input bytes are not allocation sizes.

## Qualification and retained attempts

| Check | Observation |
| --- | --- |
| Exact historical-cache focused suite | 23 passed, 14 expected failures, 37 total |
| Candidate focused suite | 37 passed |
| Existing cache, namespace, admission, hydration, ownership, client, connection and publication controls | 275 passed |
| Corrected Chromium / Firefox / WebKit qualification | 16 passed in each engine; 48 total; no failures, skips or flaky cases |
| Root, Studio, Worker and collector type checks | Passed |
| Package build, isolated consumer and export verification | Passed |
| Canonical documentation and website repository links | 50 Markdown files, 47 routes and two link tests passed |

The original historical-cache reproduction ran before production edits.
After a diagnostic field rename, the baseline and candidate suites were
recorded again with the same counts. Both were also rerun after the fixture
correction below. Exact digests and counts for all reports are retained in
the [qualification observations](results/qualification-2026-12-03.json).

The first native qualification attempt passed 42/48 cases. Both multikey
recipes incorrectly used lower-case `head.json` for their four unrelated
HEAD entries. The location-only policy correctly rejected these entries;
each engine reported the two resulting fixture failures. Changing those two
fixture key templates to `HEAD.json` fixed their eligibility. Runtime code,
protocol gates and matrix dimensions did not change.

The complete native suite then passed 48/48. Both attempt reports and all
12 failure attachments remain retained locally, with report digests in the
qualification observations. No comparative capture ran before the correction.

Native coverage comprises 36 gated actual encrypted-IndexedDB cases and
12 actual delayed-WebCrypto cases. Both policies run in each engine, with
24 bounded and 24 unbounded adapter cases overall. The gated cases verify
decrypted persistent state, encrypted row shape and device-key retention or
removal after cleanup. The late-WebCrypto cases hold the first encryption
and assert that a later same-key set or delete has not started its adapter
call; the post-settlement cold result must match invocation order.

Focused cases additionally hold an adapter promise after its data commit,
check empty, special and Unicode keys, and perform 1,000 sequential distinct
writes without retaining queue history. Existing controls cover read
invalidation, namespace isolation and the unchanged failure policies.

Local observations used Node 22.22.2 on a shared Windows x64 host without a
runtime upgrade. Native engines were Chromium 153.0.8010.12, Firefox 155.0
and Playwright WebKit 26.6. Windows WebKit does not qualify Safari on Apple
hardware. The existing loopback helper was stopped and its owned generated
fixture key removed. No provider campaign or infrastructure change ran.
Supported-Node website and full repository qualification remain normal CI
gates.

## Costs, limitations and rejection criteria

This orders persistent mutations admitted through one `TieredObjectCache`.
It does not coordinate another tiered cache, direct adapter use, another
tab or background storage work hidden behind an already resolved adapter
promise. Adapters must resolve only when their mutation has completed.

Reads begun during unfinished persistent mutations remain outside the
guarantee. Read invalidation still fences earlier pending reads, and memory
updates remain immediate, but this is not read linearizability or a
durable-logout guarantee. Other instances can write again after cleanup.

Each instance adds a key map and barrier slot; admitted mutations allocate
promise chains and callbacks. The first persistent call now starts through
a promise callback. Conflicting
work waits for the full predecessor promise, even after its data commit.
A hung same-key operation blocks later same-key work. A cleanup waits for all
earlier admitted mutations and blocks later admitted work, including
unrelated keys. No timeout or cancellation is added.

Pending promises, callbacks and set inputs remain referenced until their
dependencies settle. A cleanup can retain a dependency snapshot until its
slowest predecessor completes. Pending work can grow with caller concurrency;
neither the resident-memory limit nor this five-key fixture is a bound on
queued work. Caller-owned cache-entry objects must remain stable until
`set` settles; there is no new input snapshot guarantee.

Reject this change if an integration depends on concurrent completion of
same-key or cleanup-conflicting adapter calls, cannot provide accurate
completion promises, or cannot tolerate the necessary head-of-line blocking.
Requirements for cross-instance consistency, reads during unfinished writes,
bounded admission or cancellation need separate designs. This experiment
does not establish latency, throughput, heap, allocation-size, production
race frequency, provider-cost or durability benefits.

## Assessment

The score is an engineering judgement against the prospective weights,
not a measured probability of correctness.

| Criterion | Score | Basis |
| --- | ---: | --- |
| Mutation correctness | 38/40 | All 120 declared conflicts fixed; strict ordering and actual delayed-encryption paths qualified. Guarantee remains local to admitted work. |
| Concurrency and failure compatibility | 23/25 | Five-way unrelated overlap, immediate memory, call/copy counts, fallback and destroy rejection preserved. Necessary conflicting-work blocking remains. |
| Reproducible evidence | 18/20 | Prospective protocol, exact historical module, pushed frozen source, raw events/states, paired gates and three engines. Initial fixture failure and correction disclosed; synthetic shared-host observations have limited external validity. |
| Scope and simplicity | 12/15 | One production file and no public configuration or format change. Promise chains, identity checks and dependency-snapshot retention add real complexity. |
| Total | 91/100 | Above 85/100; every hard gate, including normal CI, remains required. |

## Evidence and reproduction

- [Prospective protocol](protocol.json)
- [Full raw matrix](results/local-2026-12-03.json)
- [Per-trial CSV](results/local-2026-12-03-trials.csv)
- [Outcome graph](results/local-2026-12-03-correctness.svg)
- [Derived local qualification observations](results/qualification-2026-12-03.json)

The raw matrix is 6,455,670 bytes. SHA-256:
`89ef192ab56c16bf0f1fef7f9adfc0bb265249f42acbb4a18ae3015a4fa43fbb`.

Use the frozen source with locked dependencies and an unused output name:

```powershell
git fetch origin 44e0442d3fd1e19da97175b6e8929c377410b29b c727304a0e83bcefde722b321de6e0109ad674ee
git switch --detach c727304a0e83bcefde722b321de6e0109ad674ee
npx --no-install tsx benchmarks\ordered-persistent-cache-mutations\run.ts --output benchmarks\ordered-persistent-cache-mutations\results\reproduction.json
npm test -- tests\browser-cache-mutations.test.ts
npm test -- --config benchmarks\ordered-persistent-cache-mutations\baseline-vitest.config.ts
```

The historical suite intentionally exits with 14 failures. Each raw capture
and its CSV/graph must use a new stem; the collector refuses overwrite.
The collector loads the exact baseline module from Git and checks source
blobs before and after the matrix.

Native qualification uses the existing helper and unused loopback ports
5173, 8787 and 8790:

```powershell
npm run test:e2e -- 'cache-mutations\.spec\.ts'
```

Use a disposable test checkout without pre-existing `.thimble-e2e` data.
The helper creates a development fixture key; remove only owned generated
fixtures after shutdown. Browser cases close and delete their uniquely
named `p14-` IndexedDB databases.
