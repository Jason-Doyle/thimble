# Budgeted CAS retry experiment

Date: 2 December 2026.

Result: reject this candidate for merge. Full-jitter backoff reduced CAS
conflicts and scoped data calls, but failed all eight predeclared burst p95
latency gates. Keeping the option disabled preserved the tested default
contract. These observations do not establish that a different policy or a
remote object store would produce the same result.

This branch preserves a prototype, not a supported release feature.
`casRetryPolicy`, its exported types, and `cas_retry_exhausted` are not part of
the released 4.0.0 API. Production configuration, starter examples, storage
formats, SDK settings, and deployment defaults are unchanged.

## Evidence

| Artifact | Contents |
| --- | --- |
| [Full local JSON](local-2026-12-02.json) | Every measured and timed warmup request, observations, provider invocations, verification result, comparison, and source/bundle hash |
| [Local graph](local-2026-12-02.svg) | Conflict rates and eight-writer p95 for all three modes; embeds the full JSON SHA-256 |
| [SDK qualification JSON](sdk-2026-12-02.json) | Eleven isolated loopback cases, actual wire attempts, effective configuration, SDK metadata, and source hashes |
| [V8 coverage summary](coverage-summary-2026-12-02.json) | Full unit-run summary with only filenames normalised to repository-relative paths |
| [Authority harness](../cas-retries.mjs) | Paired source snapshots, HTTP measurement, independent verification, fixed gates, and SVG rendering |
| [SDK harness](../cas-retry-sdk.mjs) | Disposable child processes, isolated AWS configuration, and loopback HTTP fixtures |

SHA-256 of `local-2026-12-02.json`:

```text
17dc077e8d6d7927b7bd5ee73d2a1df0c3479140d64a40dc27133a36a0fc9333
```

SHA-256 of `sdk-2026-12-02.json`:

```text
bcd15f2b2adaa8fc8dc43263585fd447f88240da9c75fbf4c7b38ae92dc6fdc9
```

The frozen baseline is
`f1bd920d92269bd4383077258e5d44796748adbf`. Measurements preceded the experiment
commit, so `candidateGitHead` records that baseline, not the modified prototype.
`candidateSource` identifies all 72 measured TypeScript, harness, manifest,
lockfile, and compiler-configuration inputs by LF-normalised SHA-256.
`baselineSource` identifies the 66 baseline TypeScript inputs. Candidate inputs
were hashed again after the run; `sourceUnchanged` is true. Both builds use the
same installed dependency graph.

## Method and fixed gates

The run used Node 22.22.2 on a shared Windows x64 host with an Intel Core
i5-14600K and 20 logical processors. No other validation command was run
alongside the measurement. Other host activity was not controlled.

Compare three modes: the frozen baseline, the candidate with the option omitted
(`disabled`), and the candidate with this enabled policy:

```json
{
  "maxElapsedMs": 2000,
  "baseDelayMs": 10,
  "maxDelayMs": 250
}
```

Each of three rounds starts separate child authorities and local stores for all
three modes. Policy order rotates per group and round. Every collection has 32
encrypted/gzipped records with 1 KiB of repeated ASCII text per record. Separate
Trie and Snapshot collections run with no index or one equality index. Writers
update distinct existing IDs within each burst and change indexed values;
collection size stays fixed.

Per round, configuration, and mode, run 12 warmups and 64 measured uncontended
writes, followed by four warmup and 16 measured bursts for each of four and
eight writers. This produces 9,216 measured writes and 2,160 timed warmup
writes, in addition to 1,152 successful seed writes.

The parent times each full loopback HTTP response body. Parsing, digest
comparison, child IPC, and independent verification are outside the timer.
All modes identically enable P3 diagnostics with a no-I/O sink. This measures
incremental retry-policy cost with diagnostics, not the fully uninstrumented
authority or an external collector.

After every group, an independent read-only runtime checks all 32 documents,
the exact HEAD revision, and decoded index pages against an independent
rebuild. Uncontended responses must match after excluding only the Date header
and `objects[].etag`; underlying provider invocation counts must match exactly.

The following gates were fixed before implementation:

| Gate | Requirement |
| --- | --- |
| Safety and semantics | Every write succeeds; no document, HEAD, index, omitted-contract, publication-order, or unknown-error replay regression |
| Omitted uncontended p95 | Positive delta at most `max(2 ms, 10% of baseline)` in every configuration |
| Enabled uncontended p95 | Positive delta at most `max(5 ms, 25% of baseline)` in every configuration |
| Enabled burst p95 | Positive delta at most `max(25 ms, 25% of baseline)` in every layout/index/writer scenario |
| Aggregate burst work | At least 15% fewer conflicts and 10% fewer scoped data calls per successful mutation |
| Configuration work | At least three of four configurations improve conflict rate; none regresses by more than 10% |

Failure of any hard gate rejects the candidate. A reduced request count does
not override a failed latency gate. The parameters and gates were not adjusted
after observing the result.

## Results

All 4,176 verification groups passed. Every measured and timed warmup write
succeeded with the expected document, and all eight uncontended p95 comparisons
passed. Normalised uncontended responses and provider invocation counts matched
exactly.

The tables round timings and percentages to three decimal places. Gates use the
full-precision values in the JSON.

### Uncontended p95

Each cell represents 192 measured writes.

| Configuration | Baseline ms | Omitted ms | Enabled ms | Both latency gates |
| --- | ---: | ---: | ---: | --- |
| trie-plain | 49.330 | 52.856 | 52.869 | Pass |
| trie-indexed | 57.952 | 57.782 | 58.717 | Pass |
| snapshot-plain | 43.132 | 44.151 | 43.497 | Pass |
| snapshot-indexed | 47.212 | 47.121 | 47.076 | Pass |

### Burst p95

Four-writer rows contain 192 measured requests per mode; eight-writer rows
contain 384. All eight enabled comparisons failed.

| Configuration | Writers | Baseline ms | Enabled ms | Delta ms | Allowed delta ms | Increase | Gate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| trie-plain | 4 | 141.945 | 202.151 | 60.207 | 35.486 | 42.416% | Fail |
| trie-plain | 8 | 285.935 | 426.176 | 140.241 | 71.484 | 49.046% | Fail |
| trie-indexed | 4 | 136.285 | 193.886 | 57.601 | 34.071 | 42.265% | Fail |
| trie-indexed | 8 | 311.539 | 483.962 | 172.423 | 77.885 | 55.346% | Fail |
| snapshot-plain | 4 | 116.917 | 173.413 | 56.497 | 29.229 | 48.322% | Fail |
| snapshot-plain | 8 | 213.582 | 291.521 | 77.939 | 53.395 | 36.491% | Fail |
| snapshot-indexed | 4 | 131.482 | 175.090 | 43.609 | 32.870 | 33.167% | Fail |
| snapshot-indexed | 8 | 241.377 | 328.655 | 87.278 | 60.344 | 36.158% | Fail |

### Burst work

Each configuration contains 576 successful measured mutations per mode.
Underlying local-provider invocations include internal calls; the scoped data
calls below are P3 boundary counts. Neither is an SDK wire-attempt, syscall,
or billing count.

| Configuration | Baseline conflicts | Enabled conflicts | Fewer conflicts | Baseline data calls | Enabled data calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| trie-plain | 1632 | 1302 | 20.221% | 19968 | 17328 |
| trie-indexed | 1632 | 1334 | 18.260% | 24384 | 21404 |
| snapshot-plain | 1451 | 1069 | 26.327% | 9260 | 7732 |
| snapshot-indexed | 1491 | 1136 | 23.810% | 13554 | 11424 |
| Total | 6206 | 4841 | 21.995% | 67166 | 57888 |

The aggregate data-call reduction was 13.814%, so both work-reduction gates
passed. All four configurations improved conflict rate. Eight-writer medians
also decreased in all four configurations; the full JSON retains these
alongside every omitted-mode burst result. These benefits did not compensate
for p95 increases of 33.167% to 55.346%.

![Local conflict rates and eight-writer p95, including omitted mode](local-2026-12-02.svg)

The qualifying harness exited with status 1 because the predeclared merit gate
failed. Its `qualifyingRun`, `sourceUnchanged`, `semanticGate`, and
`workGate.accepted` fields are true; overall `accepted` is false. This is a
completed negative experiment, not a successful feature qualification.

## SDK qualification

The installed graph was `@aws-sdk/client-s3` 3.1138.0 with `@smithy/core` 3.35.0.
Fresh child processes clear AWS/Smithy environment settings, use isolated empty
credential/configuration files except in the configuration fixture, and use
static fixture credentials against numeric loopback endpoints. No cloud,
personal AWS configuration, or metadata service is contacted.

With `Math.random` fixed at 0.5 in those children, all eleven cases passed:

| Case | Actual HTTP attempts | SDK total retry delay ms |
| --- | ---: | ---: |
| Default transient failures | 3 | 150 |
| Updated transient failures | 3 | 75 |
| Default throttling | 3 | 750 |
| Updated throttling | 3 | 1500 |
| Explicit settings override environment | 2 | 50 |
| Environment attempt cap | 1 | 0 |
| Shared configuration attempt cap | 2 | 50 |
| Uppercase opt-in flag ignored | 3 | 150 |
| Opt-in set after import ignored | 3 | 150 |
| Ordinary conditional 412 | 1 | 0 |
| Simulated accepted PUT, 503, then retried 412 | 2 | 50 |

These are deterministic SDK metadata delays, not wall-clock latency
measurements. The locked graph still reads the updated-retry flag at import
time. The AWS JavaScript tracking issue reports that Smithy core 3.40.0 enables
the updated defaults. An announcement date alone therefore does not identify
the behaviour of the locked graph or an application's separately resolved
optional peer dependency. No SDK dependency or retry setting was changed.

The final case marks a conditional PUT accepted before returning a simulated
503; the SDK retries and eventually returns 412. A final conditional-conflict
error cannot prove that nothing committed. This qualification uses a
controlled fixture, not an actual S3 persistence or failure guarantee.

References:

- [AWS JavaScript retry-transition tracking issue](https://github.com/aws/aws-sdk-js-v3/issues/8037).
- [AWS retry update announcement](https://aws.amazon.com/blogs/developer/announcing-updated-retry-behavior-for-aws-sdks-and-tools/).
- [AWS retry configuration guide](https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html).

## Prototype contract and safety checks

The experimental `CasRetryPolicy` requires `maxElapsedMs`, with optional
`baseDelayMs` and `maxDelayMs` defaulting to 10 and 250. All three are positive
integer milliseconds at most 2,147,483,647; the base cannot exceed the cap.
Settings are copied and frozen. Node's `createNodeAuthorityServer` and
Worker's `createCloudflareAuthority` accept the code-only option. Direct
engine constructors accept it as their eighth argument, after the diagnostics
observer. No environment flag was added.

The controller starts a monotonic timer per retry loop, delays only subsequent
attempts with capped exponential full jitter, checks elapsed time before and
after waiting, and preserves the independent attempt cap. It covers Snapshot's
shared mutation loop and all six Trie loops. A helper doing one expected-HEAD
attempt does not create another nested budget. Diagnostics count a retry only
after admission. Cached runtimes, request-local diagnostics views, and Studio
index rewriters retain the policy.

Omission retains immediate retries and generic exhaustion errors. Enabled
exhaustion throws `CasRetryExhaustedError`, with `reason` equal to
`attempt_limit` or `elapsed_budget`, admitted `attempts`, and `elapsedMs`.
Authorities map it to HTTP 409 with only these body fields:

```json
{
  "error": "cas_retry_exhausted",
  "message": "CAS retry policy exhausted; read current state before retrying"
}
```

There is no Retry-After header, `committed: false`, `retryable: true`, or
automatic client POST replay. A running provider call is not cancelled. A
successful publication finishing after the budget remains successful. Unknown
errors propagate without an engine replay. The budget covers retry-loop
admission, not the entire request, preparation, cleanup, SDK retry duration, or
a multi-step maintenance command. Existing quiescent-maintenance requirements
remain in force.

The local full unit run passed 437 tests with five existing platform skips
across 52 files. `npm run check` passed. The new
[retry tests](../../tests/cas-retry.test.ts) cover elapsed budget consumption,
oversleep, jitter/cap, terminal attempt limits, timer allocation failures, late
successful publication, unknown failures, configuration validation/copying,
fresh budgets, and maintenance paths for both layouts.
[Authority cases](../../tests/authority-diagnostics.test.ts) cover Node/Worker
contract parity with diagnostics on/off, ordinary contention, legacy
exhaustion, and visible accepted HEAD updates followed by an unknown or
conditional-conflict error.

The new retry module's V8 totals were 27/27 lines, 29/29 statements,
8/8 functions, and 25/25 branches. These 100% figures apply only to
`src/cas-retry.ts`, not the complete application or native Worker execution.

## Reproduction and limits

Use the experiment branch and lockfile-resolved dependencies in a disposable
checkout. Example PowerShell commands, using fresh output filenames:

```powershell
npm run check
npm test -- --coverage
npm run benchmark:cas-retry-sdk -- --output .\benchmarks\cas-retries\sdk-reproduction.json
npm run benchmark:cas-retries -- --output .\benchmarks\cas-retries\local-reproduction.json --chart .\benchmarks\cas-retries\local-reproduction.svg
```

The full comparison defaults to the fixed sample counts above. Do not edit
measured source or run competing validation commands during measurement. A
qualifying run returns nonzero on any failed semantic or merit gate and retains
the report. Do not reduce sample counts or relax thresholds to describe a
failed candidate as accepted.

This run does not qualify S3, R2, Azure, Linux, an external identity provider,
native workerd clock behaviour, real browsers, packed consumers, sustained
contention, large/incompressible records, or production collector overhead.
Worker HTTP parity cases execute under Node. Worker monotonic clocks can also
freeze during CPU work, which needs separate native qualification before a
retry-loop budget could be offered there.

Further platform/release qualification was stopped after the fixed performance
rejection. No feature PR, release, deployment, infrastructure change, SDK
upgrade, or retry-default change follows from this experiment. Sustained
shared-root write contention remains a poor fit. A different policy would
require a separately scoped experiment and fresh predeclared gates.
