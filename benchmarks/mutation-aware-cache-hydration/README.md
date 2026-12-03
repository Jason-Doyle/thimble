# Mutation-aware browser cache hydration

Date: 3 December 2026.

Local assessment: 93/100 against the prospective 85-point threshold.
Recommend the scoped correctness change, subject to normal repository checks.
The score is an engineering judgement, not a probability of correctness.

## Defect and change

A persistent-cache read can finish after an intervening local cache mutation.
Previously, `TieredObjectCache.get` could then return its old snapshot and
install it in memory. Discovery reproduced revision 1 replacing a completed
revision-2 memory write while persistence still contained revision 2.
Delete, clearing and a policy round trip could also be undone by an old fill.

The candidate tracks only active persistent reads. An accepted same-key
`set` or `delete` invalidates that key's pending reads. Changed policy,
`clearMemory`, `clearAll` and `destroy` invalidate all pending reads.
An invalidated read uses the current eligible memory entry or returns a miss;
it never returns or installs its earlier persistent snapshot.

Concurrent readers share a validity token, not a response or storage request.
Reference counting and identity-checked cleanup preserve other readers and a
replacement generation. Settled keys leave no historical version map.
Unrelated-key operations, rejected writes and no-op policy assignments do not
invalidate otherwise valid reads.

This applies when the operation begins, within one `TieredObjectCache`
instance. It does not coordinate external delegate mutations or other cache
instances, cancel I/O, order pending persistent writes, or make clearing
linearizable. Reads begun during an unfinished adapter write are outside this
guarantee. It is not a durable-logout or authorisation mechanism.
Invalidation can produce a cache miss and an authorised remote refetch.

The established research basis is [TanStack Query's optimistic-update guide](https://tanstack.com/query/latest/docs/framework/react/guides/optimistic-updates),
which cancels outgoing refetches to prevent overwriting an update. This change
uses validity fences, not that library or a new dependency. [IndexedDB get](https://developer.mozilla.org/en-US/docs/Web/API/IDBObjectStore/get)
returns a structured snapshot; asynchronous decryption can complete after
later cache operations. These are existing concurrency patterns, not new
browser features.

## Protocol and provenance

[protocol.json](protocol.json) was committed and pushed in
`685913ad5acec75e4755313bfd37b1c1174e2905` before production edits. Its
threshold, weights, cases and gates were unchanged.

| Input | Revision or SHA-256 |
| --- | --- |
| Merged-main baseline | `78de91f319ec27af0709db7b225cb6c6c4fa40aa` |
| Initial source and collector freeze, pushed before first capture | `8932cf5f95faee9d92ae44917cb9722f85fa83e1` |
| Replay-compatible collector freeze, pushed before detached capture | `8b4a78a6504a495cb0553367284b31c4b3f16088` |
| Protocol, LF-normalised | `754ad08f156754e63ab4a721a951700c3b8b4554f21e8ca5f75a28bcb56309f5` |
| Baseline cache source, LF-normalised | `9ef8419e6ab04a7f3113eddbe9fc47a9226296733b436c85d7ce7154ee07dd95` |
| Candidate cache source, LF-normalised | `032aedb99fa6e9419216c2c2b42ad7b17b73522e78a0858f9a95482dbc7b8d8b` |

Eighteen schedules, three entry shapes, two policies and three replicates
produce 324 trials per arm. Every trial has a fresh cache, memory tier and
snapshotting persistent adapter. Baseline/candidate order alternates.
The exact historical cache module is transpiled with the installed TypeScript
version. Both arms use the unchanged production memory-cache implementation.

The shapes are a mutable HEAD, an immutable branch and an immutable index.
The latter two keep identical content and ETags when cache timestamps change.
All shapes are cacheable under both `content` and `locations`. The disabled
control explicitly switches to `none`.

Completion gates establish ordering without sleeps. Four-reader cases require
four storage reads to arrive before mutation. The replacement-read case holds
old and new generations concurrently. Every started read is released and
drained before the next trial, including failure cleanup.

The matrix uses no trial network traffic or browser storage. Native encrypted
IndexedDB and client integration are qualified separately. The recorded host
is Windows x64, Node 22.22.2. No shared-host runtime upgrade, dependency,
infrastructure, CI workflow, public option, TTL or stored-format change is
included.

## Correctness results

The [qualified detached replay](results/local-2026-12-03-replay.json) is the
source of truth.
The [trial CSV](results/local-2026-12-03-replay-trials.csv) and graph are derived from
all 648 retained rows. All recorded input hashes remain unchanged.

| Schedule | Baseline correct | Candidate correct |
| --- | ---: | ---: |
| set | 0/18 | 18/18 |
| refresh | 0/18 | 18/18 |
| miss-then-set | 18/18 | 18/18 |
| delete | 0/18 | 18/18 |
| clear-memory | 0/18 | 18/18 |
| clear-all | 0/18 | 18/18 |
| destroy | 0/18 | 18/18 |
| policy-round-trip | 0/18 | 18/18 |
| four-readers-set | 0/18 | 18/18 |
| replacement-read | 0/18 | 18/18 |
| split-readers-set | 0/18 | 18/18 |
| unchanged-hit | 18/18 | 18/18 |
| unchanged-miss | 18/18 | 18/18 |
| unrelated-set | 18/18 | 18/18 |
| unrelated-delete | 18/18 | 18/18 |
| same-policy | 18/18 | 18/18 |
| warm-hit | 18/18 | 18/18 |
| disabled-policy | 18/18 | 18/18 |
| Total | 144/324 | 324/324 |

All 180 failing baseline trials pass with the candidate. All 144 safety
controls pass both arms. A stale persistent miss is safe in the baseline
because it does not overwrite memory; the candidate additionally returns the
newer available memory value. There are no runtime errors or incomplete
trials. The detached replay reproduces every row of the first capture; details
are recorded below.

![Incorrect cache-hydration trials by schedule](results/local-2026-12-03-replay-failures.svg)

## Structural work and cost

Every matched pair has identical persistent calls. Counts below cover each
entire arm, including the scheduled mutations but excluding fixture seeding
and direct-memory verification.

| Persistent operation | Baseline | Candidate |
| --- | ---: | ---: |
| get | 378 | 378 |
| set | 108 | 108 |
| delete | 54 | 54 |
| clear | 18 | 18 |
| destroy | 18 | 18 |
| Total | 576 | 576 |

This is 1,152 adapter calls altogether, not provider billing or native
IndexedDB transaction counts. Read guards add no adapter retries,
deduplication or serialisation.

| Local memory work | Baseline | Candidate |
| --- | ---: | ---: |
| Memory get calls | 396 | 648 |
| Memory set calls | 450 | 216 |
| Memory delete calls, including internal replacement | 504 | 270 |
| Memory clear calls | 90 | 90 |
| Successful instrumented cache-entry clone calls | 468 | 378 |
| Logical clone-input JSON bytes | 81,162 | 65,532 |

There are 252 additional memory lookups: exactly one for each invalidated
pending read, including the eighteen stale misses. Incorrect late fills no
longer install entries. There are 90 fewer instrumented clone calls and
15,630 fewer logical input bytes in this synthetic comparison. That includes
eighteen additional copies when a stale miss uses a current memory value.

Clone counters cover production memory-cache `structuredClone` calls.
Adapter-fixture snapshots and observation copies bypass the counter.
Bytes are UTF-8 JSON input lengths, including cache-entry metadata, not
allocated heap bytes. Comparing against incorrect fills does not establish a
general memory or speed improvement.

All seven ordinary unchanged/unrelated/no-op/warm/disabled controls preserve
memory operations and copy calls/bytes exactly. Their primary storage calls
also match. These controls cover 126 trials per arm; the stale-miss safety
control is separate because its candidate result can use memory.

The observed candidate maximum is one tracked key and four tracked readers;
every trial finishes with zero tracked keys. A separate 1,000-key sequential
miss case retains no key history. The lookup map scales with active distinct
keys. Invalidated token objects remain attached to their pending reads until
those reads settle; total bookkeeping also depends on active read generations.
A hung adapter can keep its pending call alive; this does not add cancellation.

Ordinary persistent reads add map/reference-count work, and mutations
invalidate relevant tokens. Invalidated reads add a memory lookup and may
copy its current entry. CPU, heap use, latency, throughput, production race
frequency and cloud cost were not measured.

## Other qualification

[Qualification observations](results/qualification-2026-12-03.json) record
test-runner counts and digests, not another raw matrix. The final focused
suite has 12 passing and 19 failing cases against the exact baseline.
The candidate passes all 31 cases plus 190 existing related cases across six
other files. Controls include eviction after replacement, rejected location
writes, failed reads/cleanup, cache reuse, result ownership and existing
client lifecycle/authorisation behaviour.

All 36 native cases pass in Chromium, Firefox and WebKit. Twenty-four gate a
real AES-GCM decryption result from encrypted IndexedDB across set, clearAll,
destroy or a policy round trip, under both cache policies. Twelve client cases
hold an older persisted HEAD while applying a newer bundle, across both
layouts and policies with Web Locks present. Their immutable data and bundles
come from production engines; an in-page JSON reader supplies immutable
objects. These are not HTTP or provider-transport measurements.

Type, collector-type, package build and isolated consumer/export checks pass
locally. Normal repository CI remains required, including the public-site
build on its supported Node runtime. No host upgrade was attempted.
Windows Playwright WebKit does not qualify Safari on Apple hardware.

The initial focused suite contained thirty cases: baseline 12 pass/18 fail,
candidate 30 pass. One additional replacement-result ownership case expanded
the final suite to 31 before source freeze. Earlier reports remain retained;
there was no fixture-setup failure.

The [first complete capture](results/local-2026-12-03.json) passed its data
gates, but report review found that its collector preflight required a live
branch tip equal to the frozen commit. That prevents detached replay after
the branch advances. The collector-only correction removes that restriction;
committed-input and before/after inventory checks remain.

The corrected collector was committed and pushed before a full detached
replay. All 648 rows, summaries and pair gates match the first capture.
Production cache and protocol digests are unchanged. The first
[CSV](results/local-2026-12-03-trials.csv) and
[graph](results/local-2026-12-03-failures.svg) are retained unchanged, not
silently replaced by the replay.

## Merge assessment

| Criterion | Awarded / maximum | Basis and remaining limit |
| --- | ---: | --- |
| Correctness and invalidation | 34/35 | All reproduced unsafe fills removed; scope is one instance and reads pending when mutation begins |
| Bounded storage and local work | 18/20 | Storage calls unchanged and bookkeeping drains; extra lookups/map work and CPU/heap costs remain |
| Reproducible evidence | 18/20 | Prospective gates, pushed freezes, detached replay and all rows retained; one collector preflight correction and one paired synthetic host |
| Compatibility and scope | 14/15 | Interfaces/policies/formats unchanged and three native engines pass; intended overlapping-read misses change behaviour |
| Operational simplicity | 9/10 | One production file and no dependency; generation identity/reference counting require care |
| Total | 93/100 | Above 85 with every local mandatory gate passing |

Reject any candidate that admits stale fills, invalidates unrelated keys,
retains historical key state, serialises storage, adds adapter work or changes
the stated policy/failure contracts. Reject this as a solution for cross-tab
consistency, concurrent persistent-write ordering, linearizable clearing or
durable logout. Those require separate designs and qualification.

## Reproduce

Use an isolated checkout at
`8b4a78a6504a495cb0553367284b31c4b3f16088` with locked dependencies and
history containing the baseline:

```powershell
npx tsc -p .\benchmarks\mutation-aware-cache-hydration\tsconfig.json
npx tsx .\benchmarks\mutation-aware-cache-hydration\run.ts --output .\benchmarks\mutation-aware-cache-hydration\results\reproduction.json
```

The collector requires committed inputs, checks its recorded source inventory
before/after, refuses existing evidence names, and caps the matrix at 10,000
adapter calls and five minutes. Detached checkouts do not need a matching
live branch tip or repository write permission.
Native cases are in `tests/e2e/cache-hydration.spec.ts`.

| Raw capture | SHA-256 |
| --- | --- |
| Qualified detached replay | `a62b60b6acaa20b202fa96db29315d4d2175f90542a2d1e922be0e3f2009c32c` |
| First complete capture, superseded for replay qualification | `aef478620e6f1d3b6433d1c327e19133b4bc2d2779c62ddb75745a4d8357bba5` |
