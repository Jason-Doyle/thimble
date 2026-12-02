# Cold point-read bundle coalescing

This local experiment measures duplicate transport work when one browser client
starts overlapping cold reads of the same document. It does not measure cloud
latency, provider billing, or the frequency of this workload in applications.

The candidate shares the pending bundle request and cache application within
one client lifecycle, collection and document. Each caller receives an
independently mutable document. Settled successes, errors and fallbacks are
forgotten. Existing cached HEADs take precedence, including a newer locally
applied write while an older bundle remains pending.

Read bundles remain opt-in. There is no new configuration option, public export,
wire format, storage format, dependency, infrastructure or deployment change.

## Revisions and evidence

| Input | Revision or artifact |
| --- | --- |
| Exact main baseline | `def9d1c1b34288770df80b42a01b320a9f984564` |
| Prospective protocol, published before implementation | `42911106fa4188c06a92b8b11c40260788745612` |
| Client, fixtures and runner, published before capture | `ce331a05b80ecb0804822b1049742b7b8d22b246` |
| Fixed matrix, gates and scoring rubric | [protocol.json](protocol.json) |
| All 1,008 warm-up and measured arm-waves | [Raw JSON](results/local-windows-2026-12-02.json) |
| All 360 measured baseline/candidate pairs | [Derived CSV](results/local-windows-2026-12-02-cells.csv) |
| Test outcomes and source fingerprints | [Qualification summary](results/qualification.json) |

Raw capture SHA-256:

```text
9514aba411e59a239fb31babc4f2ffbb75f9c02d87253c099bafbbc0da0a9813
```

Protocol SHA-256, with CRLF normalised to LF:

```text
dc5af86afe6bb88231fd0e02179197853383cf1eb3a05245ebbcb183411b10b5
```

The raw capture records source hashes before and after measurement, the baseline
bundle hash, individual wave results, request counts, response-body bytes,
fixture-store reads, correctness, metrics agreement and failures. No capture
failures occurred. Source inputs remained unchanged.

## Method

The capture used Node 22.22.2 on Windows x64 on 2 December 2026. A loopback-only
HTTP server used production Snapshot and Trie engines over a synthetic in-memory
object store. Each layout contained 32 documents with a fixed 256-character body.
Both arms used the production `HttpPointReadBundleReader`.

The baseline client was bundled from its exact Git object using unchanged
current dependencies. The runner rejects other source differences against that
baseline. Candidate and baseline order alternates by case, replicate and wave.
Every arm-wave starts with a fresh memory-only cache and client.

The matrix covers both layouts, `content` and `locations` cache policies,
1/8/32 callers, identical and distinct documents, three replicates, two warm-up
waves and five measured waves per case and arm. It retained 720 measured and
288 warm-up arm-waves, making 10,584 bundle HTTP requests plus one readiness
request. Limits were 20,000 HTTP requests and ten minutes.

The HTTP route exercises production bundle assembly and parsing. It does not
run a production authority, identity provider, encrypted store or cloud provider.
Fixture-store `get()` counts are local observations, not billed provider
operations. Bytes exclude HTTP headers and transport encryption.

Elapsed times are retained as diagnostics only. The shared host also ran a
package build during capture. No latency comparison is supported.

## Results

Each row below applies to both cache policies. Every one of the 15 measured
waves per arm, layout, policy and workload cell had the stated result.

| Layout | Identical callers | Baseline requests | Candidate requests | Baseline body bytes | Candidate body bytes | Request/byte reduction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Trie | 8 | 8 | 1 | 19,776 | 2,472 | 87.5% |
| Trie | 32 | 32 | 1 | 79,104 | 2,472 | 96.875% |
| Snapshot | 8 | 8 | 1 | 88,552 | 11,069 | 87.5% |
| Snapshot | 32 | 32 | 1 | 354,208 | 11,069 | 96.875% |

![Measured identical-document request counts](results/local-windows-2026-12-02-requests.svg)

Single-caller work remained one request, with identical body bytes. Distinct
documents retained 1/8/32 requests and identical body bytes in every paired
case. There were no object fallbacks. All documents matched their expected
values, same-document callers received different object instances, and client
request/byte metrics matched the observed successful HTTP traffic.

Trie fixture-store reads fell from 32/128 to four for identical 8/32-caller
waves. Snapshot fixture-store reads fell from 16/64 to two. These observations
do not establish reductions in a deployed authority's total provider calls.

## Correctness qualification

The nine selected regression suites passed 131 tests. They cover browser
connection, bundles, fallback, cache failures and limits, object readers,
queries, mutation batches and indexes. The client suite includes independent
document ownership, missing documents, retry after failure, success/fallback
eviction, 401/403 rejection, logout races, client/collection isolation and
newer-write precedence.

The same 43 client tests against the exact baseline passed 35 and failed the
eight coalescing-specific expectations. The baseline loader substitutes only
the client source before Vite loads it; shared imports retain their identity.
This is an expected negative control, not a passing baseline test run.

Native Chromium, Firefox and WebKit qualification passed all 12 new bundle
cases across both layouts and cache policies using actual IndexedDB and
browser fetch with intercepted fixture responses. Together with the existing
cache cases, 22 passed and two were skipped. The skips are the existing
Chromium-only browser-enforced quota case on Firefox and WebKit. Distinct
document correctness was also checked in each browser; exact cold-wave
distinct-document request counts are established by the memory-only matrix.

Root TypeScript checks, the typed runner check, package build and packed-consumer
export/browser-isolation verification passed.

## Promotion assessment

The protocol requires at least 85/100 and every mandatory gate. The candidate
met the gates, including the minimum 75% request/byte reduction in every
identical-document 8/32-caller case.

| Criterion | Score | Basis and remaining limit |
| --- | ---: | --- |
| Bounded workload benefit | 24/30 | Large, repeatable reduction; limited to overlapping cold reads of one document |
| Correctness and lifecycle | 25/25 | Passing lifecycle, ownership, failure, revision and isolation controls |
| Reproducible evidence | 18/20 | Frozen source, exact baseline, all waves, negative controls and three browsers; no deployed-authority comparison |
| Compatibility and scope | 15/15 | Existing opt-in path; unchanged configuration, exports, formats and defaults |
| Operational simplicity | 9/10 | One per-client pending map; successful callers add a document clone |
| Total | 91/100 | Meets the predeclared promotion threshold |

This is a scoped engineering judgement, not a statistical confidence score.
The result supports integrating this client-only optimisation. It does not
justify enabling read bundles by default or changing their trust boundary.

Do not expect a transport reduction for sequential reads, warm-cache reads,
different documents or separate client instances. Coalesced callers share a
pending operation's delay or error. Document cloning adds CPU and allocation
work; this capture does not establish its cost for large documents. Reject a
broader performance or cost claim without representative application evidence.

## Reproduce

Use the existing project development dependencies. The commands below do not
provision cloud resources or upgrade the host runtime.

```powershell
npm run check
npx tsc --noEmit -p benchmarks\read-bundle-coalescing\tsconfig.json
npx vitest run tests\browser-client.test.ts tests\read-bundle.test.ts tests\browser-connect.test.ts tests\browser-cache-limits.test.ts tests\browser-cache-failure.test.ts tests\remote-reader.test.ts tests\query.test.ts tests\mutation-batch.test.ts tests\secondary-index.test.ts
npx playwright test 'read-bundle-coalescing\.spec\.ts|browser-cache\.spec\.ts'
npm run build:package
npm run verify:package
```

For the expected failing baseline control:

```powershell
npx vitest run --config benchmarks\read-bundle-coalescing\baseline-vitest.config.ts
```

Commit experiment inputs before a new measurement. Choose a new output filename;
existing raw, CSV and graph artifacts are not overwritten.

```powershell
npx tsx benchmarks\read-bundle-coalescing\run.ts --output benchmarks\read-bundle-coalescing\results\local-rerun.json
```

The runner writes raw JSON and a paired CSV, then derives the request graph from
the measured rows only if capture gates pass. Keep rejected captures as well.

The research basis is the established
[singleflight pattern](https://pkg.go.dev/golang.org/x/sync/singleflight) and
[data-specific query keys](https://tanstack.com/query/latest/docs/framework/react/guides/query-keys).
Neither reference establishes ThimbleDB performance.
