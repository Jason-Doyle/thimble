# Cached HEAD publication qualification

## Decision

Recommended for merge review: 92/100 against the prospective 85/100 threshold.
All local mandatory gates passed. Normal required pull-request checks remain
a merge precondition.

The candidate prevents delayed individual HEAD responses from replacing a
valid newer HEAD already visible in the client's retained cache. It also
prevents an obsolete 304 from restoring or freshening a replaced validator.
Both Trie and Snapshot layouts are covered. This is a cache-correctness fix,
with no new option, TTL policy, dependency, API export or stored format.

The score is an engineering judgement under the published rubric, not a
reliability probability or a production performance measurement.

## Prospective protocol and source

| Input | Commit |
| --- | --- |
| Exact merged-main baseline | `2c190e2d8a010c9606e04762c4d224f19149cb4c` |
| Published prospective protocol | `486da0ffc7738fa5e59f79caa793adbf8efe1eff` |
| Frozen implementation, fixtures, tests and runner | `32b743d139563901734183d25ebaf3eede3d7321` |

The [protocol](protocol.json) was committed and pushed before production changes.
The tested implementation and runner were committed and pushed before the
comparative capture. Only `src/browser/client.ts` differs from the baseline
inside `src/`. The raw capture records normalised hashes for the complete
source tree, package manifests and experiment inputs; those inputs were
unchanged at capture completion.

The exact baseline client uses the same unchanged dependencies as the
candidate. Its relative imports are resolved to shared modules, preserving
error-class identity rather than bundling duplicate reader classes.

## Why this change

Bundle application already rejected an older cached application revision.
Individual HEAD revalidation did not: an old 200 could replace a newer write,
and a 304 could republish the entry captured before its request started.
Validation also followed cache insertion, allowing a malformed HEAD response
to poison an otherwise valid cached entry before the read failed.

[RFC 9111 section 4.3.4](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.3.4)
describes validator-aware selection of stored HTTP responses for 304 updates.
[RFC 9110 section 13.1.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.2)
defines `If-None-Match`. These are established standards, not new 2026 features.
ThimbleDB's numeric revision guard is a separate application-cache rule, not
an ordering inferred from ETags or a general HTTP-cache conformance claim.
All object requests here use `GET`; `HEAD.json` is an application object.

## Controlled comparison

The capture contains 144 trials: 72 per arm, comprising two layouts, two
cache policies, six response/write schedules and three replicates. Arm order
alternates between pairs. Every trial uses a fresh memory-only cache and client,
without Web Locks, and forces HEAD revalidation with `headTtlMs: 0`.

Both production engines generate revisions 1, 2 and 3 of one synthetic
document. Production HTTP byte and TDB1 envelope readers fetch real loopback
responses. The fixture uses public, unencrypted TDB1 envelopes; encrypted
IndexedDB and native Web Locks are qualified separately below.

Request/response gates control ordering without latency sleeps. Applying the
revision-2 authority bundle models a completed local cache update while the
revision-1 response is pending. The validator-only schedule directly replaces
the cached ETag while retaining the same valid HEAD value. It isolates validator
identity; ordinary bundle application ignores equal revisions.

Cache times are logical 1,000/2,000/3,000 ms values, not measured network delays.
The fixture precomputes real engine objects; this is not concurrent backend
write-load testing. No warm-up or timing inference is needed for these
deterministic correctness cases.

### Results

Each row contains 12 trials per arm: two layouts x two policies x three
replicates. A correct trial must return the expected full document and retain
the expected HEAD value, ETag, `cachedAt` and `checkedAt`, with matching actual
transport metrics.

| Controlled schedule | Baseline correct | Candidate correct | Baseline GETs | Candidate GETs |
| --- | ---: | ---: | ---: | ---: |
| Cold 200 completes before the write, control | 12/12 | 12/12 | 36 | 36 |
| Cold old 200 completes after the write | 0/12 | 12/12 | 36 | 18 |
| Cached old 304 completes after the write | 0/12 | 12/12 | 18 | 18 |
| Old 304 follows same-revision validator replacement | 0/12 | 12/12 | 18 | 18 |
| Newer authoritative 200 follows the write, control | 12/12 | 12/12 | 36 | 36 |
| Equal-revision 200 with a new ETag follows the write, control | 12/12 | 12/12 | 18 | 18 |
| Total | 36/72 | 72/72 | 162 | 144 |

The baseline fails all 36 stale-response cases. The candidate fails none.
All 36 ordinary before-write/equal/newer controls pass in both arms. Every
layout/policy cell has the same result: baseline 9/18, candidate 18/18.

![Incorrect controlled trials by stale-response schedule](results/local-2026-12-02-failures.svg)

There are 306 captured object GETs: 258 responses with status 200 and 48 with
status 304. A separate readiness probe is excluded. Transport counters and
successful body-byte counters match the HTTP observations in every trial.
No pair adds remote requests. The reduced requests in the cold race come from
selecting already-applied cache values rather than fetching the old tree;
this is not evidence of ordinary-workload, cloud-latency or provider-cost savings.

The candidate adds exactly one HEAD cache lookup in every pair: 252 total
versus 180, including identical bundle revision checks. This is real extra
local work. Cache hit/miss counters include that internal lookup. A cold or
evicted HEAD can require another IndexedDB read, and current HEAD metadata is
parsed again. Neither that latency nor large-metadata CPU cost was measured.

## Publication and failure controls

The implementation re-reads and validates the currently visible HEAD inside
a publication section shared with bundle application. It prefers a higher
valid cached revision; for 304, it also preserves a valid entry whose stored
ETag differs from the request's captured validator. Discarded results do not
grant the retained entry new freshness. Valid equal/newer 200 responses remain
authoritative when no higher cached revision exists.

A per-client promise queue supplies ordering without Web Locks. Existing named
Web Locks remain in place. Invalidation joins this ordering, and bundle
application waits for all its cache writes to settle before propagating a
failure. Otherwise a rejected immutable write could release ordering while
its older HEAD write was still pending. Rejections do not poison later queue work.
Immutable object loading and network requests are not added to this queue.

The checked-in qualification observations retain the following outcomes:

| Qualification | Result |
| --- | --- |
| New focused suite on exact baseline | 18 pass, 12 expected failures |
| New focused suite on candidate | 30 pass |
| Related client/cache/connection/reader/bundle suites, including focused cases | 127 pass |
| Additional query and mutation controls | 9 pass |
| Chromium, Firefox and WebKit with real HTTP, native locks and encrypted IndexedDB | 24 pass |
| Root, Studio, regional and experiment TypeScript checks | Pass |
| Package generation, consumer imports and browser isolation | Pass |

Eleven baseline failures are behavioural assertions: delayed 200/304 rollback,
validator freshness, malformed response insertion, in-flight logout cleanup
and failed-bundle draining. One interleaving test uses a publication re-read
probe absent from the baseline; its baseline failure is not independent
evidence of an observed rollback. The HTTP comparison supplies separate
behavioural reproduction.

Matching-validator 304 completion-time TTL behaviour remains covered by the
existing client suite. Controls also preserve 401/403 rejection and cleanup,
layout/key-generation rejection, missing-HEAD behaviour, offline fallback,
cache-disabled behaviour, and recovery from a valid response when the
currently cached HEAD is malformed.

An initial browser fixture using Playwright interception passed 20 cases and
failed four WebKit cases because `route.fulfill` rejects status 304. The final
fixture uses actual loopback HTTP in all engines and passes all 24 cases.
The production client was unchanged between those attempts. Both sets of
observations are retained; the failed interception cases are not counted as
successful client qualifications. In the final cases, memory is cleared after
the newer write, requiring the production encrypted IndexedDB path.

## Limits and rejection criteria

This protects parser-valid newer HEADs visible through this client's retained
cache at publication time. It does not establish cross-client or cross-tab
linearizability, provider consistency, general read-your-writes, protection
when caching is disabled, or freshness beyond the existing TTL policy.

Missing HEAD and offline fallback behaviour are unchanged. In particular,
offline fallback can return the version captured when a request started even
if a newer bundle arrived meanwhile. An administrative restore that lowers
revisions requires authority/scope cache invalidation or a configuration-
generation change. A TTL alone does not remove a higher cached revision.

One shared Windows host, one small synthetic document per layout and forced
schedules do not establish production frequency, long-session behaviour,
large-metadata overhead or throughput. A cache operation that never settles
can hold publication ordering; no new timeout/watchdog is introduced.
Workloads requiring globally linearizable reads or automatic reconciliation
of independently reset revision histories remain outside this change.

Reject promotion if any candidate schedule returns the wrong document, rolls
back the retained HEAD, restores an obsolete validator, grants unearned
freshness, suppresses authorization rejection, repopulates invalidated HEAD
state, poisons subsequent publication, adds remote requests in the controls,
or fails existing required checks.

## Merge-worthiness assessment

The weights and threshold were fixed in the prospective protocol.

| Criterion | Score | Basis and remaining limit |
| --- | ---: | --- |
| Correctness | 34/35 | All reproduced cases fixed and controls pass; finite schedule coverage, not a formal proof |
| Freshness and failure semantics | 19/20 | Completion TTL, validators, rejection and draining covered; existing fallback/reset boundaries remain |
| Reproducible evidence | 18/20 | Exact baseline, frozen inputs, all HTTP trials and browser observations; one host and small fixtures |
| Compatibility and scope | 14/15 | No option/default/format/export change; revision-reset operations require explicit invalidation |
| Operational simplicity | 7/10 | One shared helper/queue, no dependencies; added lookup, parsing and publication coordination |
| Total | 92/100 | Above 85/100 with every local mandatory gate met |

## Artifacts and reproduction

- [Raw HTTP trials and source-input hashes](results/local-2026-12-02.json).
- [Paired per-trial CSV](results/local-2026-12-02-trials.csv).
- [Failure-count graph](results/local-2026-12-02-failures.svg).
- [Derived qualification observations, including the superseded browser fixture](results/qualification-2026-12-02.json).

Raw capture SHA-256:
`92d9648f59025a48fa28b5f3b9779e14725f67ffa52f3d3cd7392f638edf8828`.
Protocol SHA-256, with CRLF normalised to LF:
`3a78920ca8825950f26cdad0d9ec2decf383778485c8a6305f40fa814fd91f73`.

Use the frozen source commit with its lockfile dependencies and Node 22 to
exercise the no-Web-Locks lane. Installed native browser binaries are needed
for Playwright. Run from the repository root in an otherwise idle local test
environment; the existing e2e server uses ports 5173, 8787 and 8790.

```powershell
npm run check
npx tsc -p benchmarks\monotonic-head-publication\tsconfig.json --noEmit
npx vitest run tests\browser-head-publication.test.ts tests\browser-client.test.ts tests\browser-connect.test.ts tests\browser-cache-limits.test.ts tests\browser-cache-failure.test.ts tests\remote-reader.test.ts tests\read-bundle.test.ts tests\query.test.ts tests\mutation-batch.test.ts
npx vitest run --config benchmarks\monotonic-head-publication\baseline-vitest.config.ts
npx playwright test 'head-publication\.spec\.ts'
npm run build:package
npm run verify:package
npm run verify:docs
npx tsx benchmarks\monotonic-head-publication\run.ts --output benchmarks\monotonic-head-publication\results\local-rerun.json
```

The exact-baseline command intentionally exits nonzero with the 12 failures
described above. The capture refuses uncommitted inputs, non-local transport
and existing output filenames; its limits are 5,000 object requests and ten
minutes of capture time. Every comparative trial, including baseline failures,
is retained. Diagnostic durations are not latency claims. Qualification
observations extract case names, statuses and first lines of errors from
test-runner JSON, omitting local paths, stack frames and diagnostic timings;
they are labelled derived data rather than raw HTTP evidence.
