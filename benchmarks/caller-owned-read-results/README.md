# Caller-owned browser read results

Date: 3 December 2026.

Local assessment: 92/100 against the prospective 85-point threshold. Recommend
the browser-client correctness change, subject to normal repository checks.
This is a weighted engineering judgement, not a probability of correctness.

## Defect and change

Concurrent immutable-object reads share a pending response value. Previously,
point reads, scans and unprojected queries could return references into that
value. Mutating one caller's nested document could change another caller's
result. If another cache write was still pending, the mutation could also
become cached content. Cloning cache entries alone did not protect that
still-shared response.

The change separates private document loading from public output ownership.
`ThimbleClient.get`, `scan` and `queryDocuments` deep-copy returned documents.
Queries filter, order and limit before copying full documents. Projections
retain selected-field copies. Bundle copying moves to the public boundary
without adding a second document copy.

Typed collection methods consume these owned client values. Application schema
parsers and transformations remain responsible for objects they create or
return. Backend engines and the standalone query evaluator are unchanged.
Output ownership does not imply fresher authority data or transactions.

The platform basis is the existing [structured-clone deep-copy contract](https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone)
and [HTML specification](https://html.spec.whatwg.org/multipage/structured-data.html#dom-structuredclone).
This does not depend on a new browser feature.

## Protocol and provenance

[protocol.json](protocol.json) was published in `e045c19` before production
edits. Its threshold, weights, scenarios and mandatory gates were unchanged.

| Input | Revision or SHA-256 |
| --- | --- |
| Merged-main baseline | `243aa545bb8bed7d77dc2851eb018628c4671850` |
| First source and runner freeze | `da97a462ca609f38b0a573217e490b3ccd31768a` |
| Corrected collector freeze, pushed before qualified capture | `6332e5ee19655275038ecad58e7a13a355259b56` |
| Protocol, LF-normalised | `333c111a08b73b57f7a1ec35513e62f9b4735fe98e2b074a39ece9625b2490db` |
| Candidate client, identical in both captures | `7ef11506e8126ad651e7296bdf66200357070795c6fbb8839750984365a0fe6d` |

The paired matrix uses two layouts, three cache policies, thirteen scenarios
and three replicates: 234 trials per arm. Every trial has a fresh memory-only
client/cache. Baseline/candidate order alternates. Actual loopback HTTP serves
production-engine-generated objects through production TDB1 envelope and bundle
readers. The exact baseline client shares unchanged dependency modules with the
candidate, preserving error-class identity.

The fixture has two live nested documents and a tombstone sharing a Trie leaf.
The selected document is 455 JSON bytes. Its live sibling is 65,735 bytes,
including a 64 KiB body. The Trie leaf is 66,899 bytes and Snapshot page 66,885
bytes. Queries return only the selected document. Scans return both live
documents.

Cache-miss arrival barriers hold overlapping reads. A separate late-write
schedule lets the first caller mutate its result before releasing the second
cache write. Ordering uses gates rather than sleeps. The collector tags trial
requests, disables arrival barriers for single-caller verification, and drains
verification work before advancing.

The recorded host is Windows x64, Node 22.22.2, without Web Locks. Separate
native-browser cases use Web Locks and encrypted IndexedDB. No shared-host
runtime upgrade, dependency, infrastructure, public configuration, TTL, wire or
stored-format change was made.

## Qualified correctness results

The [qualified raw capture](results/local-2026-12-03.json) is the source of
truth. The [trial CSV](results/local-2026-12-03-trials.csv) and graph are derived
from its rows.

| Scenario | Baseline correct | Candidate correct |
| --- | ---: | ---: |
| get/get | 0/18 | 18/18 |
| get/scan | 0/18 | 18/18 |
| scan/scan | 0/18 | 18/18 |
| bounded query/query | 0/18 | 18/18 |
| get/point-query | 0/18 | 18/18 |
| index-query/index-query | 0/18 | 18/18 |
| get/get, delayed second cache write | 0/18 | 18/18 |
| projected query/query | 18/18 | 18/18 |
| covering query/query | 18/18 | 18/18 |
| bundle get/get | 18/18 | 18/18 |
| distinct-document get/get | 18/18 | 18/18 |
| tombstone/missing get/get | 18/18 | 18/18 |
| single get | 18/18 | 18/18 |
| Total | 108/234 | 234/234 |

All 126 reproduced shared-value failures disappear. All 108 positive controls
pass both arms. The late-write schedule corrupts the retained content cache in
six baseline trials and none of the six matching candidate trials. There are
no runtime errors or trial-attribution violations in the qualified capture.

![Incorrect trials by scenario](results/local-2026-12-03-failures.svg)

## Transport and copying cost

All 234 matched pairs have identical primary request/response-body signatures.
Transport metrics match captured work in every row.

| Trial transport | Baseline | Candidate |
| --- | ---: | ---: |
| Primary object GETs, including HEAD | 870 | 870 |
| Primary bundle GETs | 18 | 18 |
| Primary GETs, total | 888 | 888 |
| Primary response-body bytes | 14,631,864 | 14,631,864 |
| GETs including post-mutation verification | 1,206 | 1,206 |

There are 2,412 trial GETs altogether. The separate readiness probe is not part
of these counts. These are loopback observations, not provider billing counts.

Successful `structuredClone` calls are classified by fixture input shape.
Bytes below are UTF-8 JSON input lengths, not allocated heap bytes. Measurement
serialisation, hashing and other allocations are outside this counter.

| Copy input category | Baseline calls | Candidate calls | Baseline JSON bytes | Candidate JSON bytes |
| --- | ---: | ---: | ---: | ---: |
| Full document | 36 | 396 | 16,380 | 4,880,340 |
| Cache entry | 948 | 948 | 9,970,356 | 9,970,128 |
| Index projection | 216 | 216 | 29,592 | 29,592 |
| Selected field | 72 | 72 | 5,688 | 5,688 |
| Raw page outside cache entries | 0 | 0 | 0 | 0 |

The candidate gives every full-document result occurrence exactly one copy.
The 360 added document-copy calls have 4,863,960 logical input bytes. Existing
cache-entry copies can still contain complete pages and unreturned siblings.
The 228-byte cache-input difference comes from six corrupted baseline late
publications, each 38 bytes larger; cache-copy counts do not decrease.

Per-trial full-document copies and bytes below are identical across the tested
layouts, policies and replicates.

| Scenario | Baseline copies/bytes | Candidate copies/bytes |
| --- | ---: | ---: |
| get/get | 0 / 0 | 2 / 910 |
| get/scan | 0 / 0 | 3 / 66,645 |
| scan/scan | 0 / 0 | 4 / 132,380 |
| bounded query/query | 0 / 0 | 2 / 910 |
| get/point-query | 0 / 0 | 2 / 910 |
| index-query/index-query | 0 / 0 | 2 / 910 |
| get/get, delayed second cache write | 0 / 0 | 2 / 910 |
| projected query/query | 0 / 0 | 0 / 0 |
| covering query/query | 0 / 0 | 0 / 0 |
| bundle get/get | 2 / 910 | 2 / 910 |
| distinct-document get/get | 0 / 0 | 2 / 66,190 |
| tombstone/missing get/get | 0 / 0 | 0 / 0 |
| single get | 0 / 0 | 1 / 455 |

The bounded and index queries do not copy the large unreturned sibling as a
full result document. Projected and covering query copy volumes are unchanged.
Index-projection copies include existing parsing/materialisation work.

Copies add CPU and allocation work, including on warm cache hits. This capture
does not measure heap use, CPU time, latency, throughput or cloud cost.
Large full-document scans and high caller concurrency need representative
browser measurements. Limits and projections reduce output-copy work without
necessarily reducing immutable-page reads or existing cache copies.

## Qualification and rejected evidence

[Qualification observations](results/qualification-2026-12-03.json) summarise
test-runner counts and digests. The focused exact-baseline suite has 24 passing
and 48 failing cases; the candidate passes all 72. Another 200 existing cases
cover clients, connections, caches, queries, indexes, collections/exports,
read bundles and mutation batches.

All 24 actual-HTTP native cases pass across Chromium, Firefox and WebKit:
point and bounded-query ownership, both layouts, content/locations policies,
Web Locks and encrypted IndexedDB. Type checks, collector type checks, package
build/consumer verification and canonical documentation verification pass.
Use repository checks for the full static-site and deployment qualification;
the shared host was not upgraded to satisfy the website's higher Node floor.

The initial focused-suite fixture omitted its required deletion policy and
did not execute its registered cases. Type checking also identified a missing
explicit query document type. Both were corrected before production edits.
The corrected 68-case baseline had 22 passes and 46 failures. Additional bundle
query controls expanded the final suite to 72 cases.

The [first comparative capture](results/local-2026-12-02.json) completed all
468 scheduled rows but failed qualification and is rejected in its entirety.
Its collector incorrectly applied multi-caller arrival barriers during
single-caller follow-up verification. Timed-out verification was not fully
drained, allowing late requests to affect later metrics. Each arm had 24
verification timeouts and three additional metric-only control failures.
Its 81/234 baseline and 207/234 candidate totals are not the qualified results.
The [original CSV](results/local-2026-12-02-trials.csv) and
[original graph](results/local-2026-12-02-failures.svg) are retained unchanged.

Only the collector changed before the full rerun. Production client and
protocol digests are identical between captures. No failed rows were removed
or evidence files overwritten.

| Raw capture | SHA-256 |
| --- | --- |
| Qualified, 3 December | `638b33ba0977c1f5b502a4e8d31ff3ff2f9874aca21f35cd6acc463db2a80c1d` |
| Rejected, 2 December | `aa19dbca4e3210e48941a11bba75b73a459d290247a60d8d3bf58d2a3009a469` |

## Merge assessment

| Criterion | Awarded / maximum | Basis and remaining limit |
| --- | ---: | --- |
| Correctness and ownership | 34/35 | All reproduced failures removed; synthetic local cases are not a proof over all application values |
| Bounded copy and transport cost | 17/20 | No added transport; selected-output copy bounds pass; CPU and heap costs remain unmeasured |
| Reproducible evidence | 18/20 | Prospective gates, pushed freezes, complete raw rows and retained rejected capture; one collector repair and one paired host |
| Compatibility and scope | 14/15 | Existing controls and three native engines pass; no historical-browser or application-parser guarantee |
| Operational simplicity | 9/10 | One production file; existing deep-copy primitive; warm reads still pay a selected-document copy |
| Total | 92/100 | Above 85, with every local mandatory gate passing |

Reject a candidate that fails any mandatory gate, freezes mutable outputs,
adds whole-page copies per caller outside existing cache work, copies
unreturned full query documents, or changes authentication, freshness or stored
format contracts. This result does not justify raising result limits or
claiming general performance improvements.

## Reproduce

Use a separate checkout at
`6332e5ee19655275038ecad58e7a13a355259b56` with locked dependencies and
Node 22 without Web Locks, as recorded above:

```powershell
npx tsc -p .\benchmarks\caller-owned-read-results\tsconfig.json
npx tsx .\benchmarks\caller-owned-read-results\run.ts --output .\benchmarks\caller-owned-read-results\results\reproduction.json
```

The collector refuses uncommitted inputs and existing output names, uses
loopback HTTP only, and caps trial requests at 5,000 and matrix execution at
ten minutes. The raw source inventory records the input digests. Native
browser qualification is in `tests/e2e/read-ownership.spec.ts`.
