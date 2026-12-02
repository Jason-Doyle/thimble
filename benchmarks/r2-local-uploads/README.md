# R2 Local Uploads experiment

Local Uploads is an R2 bucket setting, not a new ThimbleDB
[storage adapter](../../src/cloudflare/r2-object-store.ts) or per-request
option. This preparation checks the existing evidence and local contracts,
and defines a controlled live comparison.

The first approved live campaign captured 1080 of 4320 planned measured mutations
before result collection failed. The comparison is not qualified: coverage
is incomplete, the first assignment exceeded the immediate-read latency
ceiling in four cells, and shutdown exposed an incomplete final-budget proof.
Do not enable Local Uploads from this evidence. Production source, defaults,
dependency manifests, deployment templates and CI workflows are unchanged.

## Repaired campaign protocol, 2 December 2026

The separate [v2 protocol](protocol-v2.json) retains the original matrix,
correctness requirements and latency gates. Its fresh USD 10 planning ceiling
does not extend or resume the rejected campaign. The resource topology is
unchanged: two disposable Cloudflare Workers, two ENAM R2 buckets and Azure
Container Instances in East US, North Europe and Australia East. The East US
caller hosts the certificate-pinned near-read relay. The local process
orchestrates provisioning and collection; measured traffic already originates
in the cloud. No cloud controller or production infrastructure is added.

Claims, runner downloads, commands, polling, pair intents, outcomes and
collection now use both arms with identical control payloads. Both journal
copies are retained, and qualification requires matching hashes and equal
control request counts by route. This removes the intentional one-sided
control load. Both compared buckets still carry synthetic control traffic;
the experiment does not qualify an independent-control-plane workload.

The [focused regression capture](results/repaired-local-tests-2026-12-02.json)
records 92 passing tests across eight files, with no failed or pending tests.

Collection consumes at most four native GETs concurrently, drains every
requested GET before returning an error, and distinguishes storage failures
from harness and budget failures without returning raw exception messages.
Read-only recovery retries both arms together at most three times for
predeclared transient categories. Every failed attempt remains recorded.
Mutation requests are never retried by the harness.

Concurrent fixture tasks now settle before a caller reports a drained or
stopped state. The East US relay remains available until the controller has
zero-reservation drained markers from every caller. Verification and evidence
capture may continue during the reserved cleanup window; new mutations may
not. Promotion also requires terminated, zero-exit callers, stopped records
at the end of their logs, zero pending reservations and exact mutation identity
reconciliation. Synthetic OIDC sessions renew between two-fixture batches,
outside timed writes; production session expiry is unchanged.

Before any performance mutation, the campaign must store, paginate, read back
and remove 5201 control records per arm with payloads of at least 6144 bytes.
All cloud callers must then authenticate and verify all eight first-replicate
encrypted fixture cases from both the uploader and East US without mutations.
The [local workerd qualification](results/repaired-final-workerd-2026-12-02.json)
replays the exact old Worker bundle and all 1296 captured records three times.
The old collector passed those local replays, so its original live HTTP 500
remains undiagnosed. The repaired collector passed a 5201-record, two-arm
workerd check with a recorded injected storage error and paired recovery.
Local results do not establish live R2 performance or provider reliability.

The revised maximum allocations are 50000 Worker requests, 6000 measured and
warm-up mutation requests, 600000 native ObjectStore calls, 3 GiB offered put
bytes and four hours through cleanup. Shakedown work consumes these same
allocations. The prospective cost calculation uses an increased Worker CPU
reserve and must remain below USD 10; this is not a provider-enforced spending
limit. Source and execution manifests must be frozen before provisioning.
No v2 performance result is asserted by this protocol or its local checks.

Reproduce the local workerd checks with a new output filename:

```powershell
node benchmarks\r2-local-uploads\qualify.mjs --output benchmarks\r2-local-uploads\results\local-workerd-qualification.json
```

Analyse a completed v2 capture without modifying the v1 analyser:

```powershell
npx tsx benchmarks\r2-local-uploads\analyse-v2.ts --raw RAW_JSON --output benchmarks\r2-local-uploads\results\NEW_ANALYSIS.json
```

## Repaired cloud setup evidence, 2 December 2026

The first repaired setup, `p7-0327f92395`, stopped during shakedown seeding,
before any cloud caller or performance mutation. Both buckets still had
Local Uploads disabled. Worker B returned a classified native R2 `put` error,
code `10001`, at `18:11:13.641Z`. Cloudflare's
[error reference](https://developers.cloudflare.com/r2/api/error-codes/)
identifies this as `InternalError` and recommends retrying the request.
The underlying provider cause remains unknown. The feature's effect was
not tested.

The [frozen manifest](results/live-p7-0327f92395-manifest.json),
[raw capture](results/live-p7-0327f92395-raw.json) and
[unchanged-gate analysis](results/live-p7-0327f92395-analysis.json) preserve
the failed setup. The
[independent safety audit](results/repaired-live-safety-2026-12-02.json)
verified all planned resource names absent and synthetic credentials scrubbed.
No Azure caller or resource group was created.

| Retained setup consumption, including cleanup | Recorded total |
| --- | ---: |
| Worker requests | 177 |
| Performance and warm-up mutations | 0 |
| Native ObjectStore calls | 9731 |
| Offered put bytes | 30074990 |

The [prospective continuation manifest](results/live-p7-c34f6b7733-manifest.json)
uses the same protocol and the same five executable bundle hashes. The
existing zero-mutation setup-continuation guard admitted it without source
changes. All consumption above is deducted from the controller allocation;
the original campaign clock starts at `17:51:46.333Z`. The USD 10 planning
ceiling and four-hour total limit are unchanged. This is a new disposable
setup within the same bounded campaign, not a resampling of performance
measurements. Its recorded outcome follows.

### Continuation outcome: collection passed, comparison blocked

The continuation passed the complete live collection shakedown at
`19:12:45.812Z`: 5201 records per arm, 6144-byte value payloads, real
pagination, matching journal copies and verified empty shakedown prefixes.
Its collection journal SHA-256 was
`0f9487785ebc4dbd0d23b5e858de99a47d9d85a3e9bc6d3d567829a3d435c895`.
Both production OIDC preflights passed, and 7218 encrypted fixture objects
were uploaded to each arm.

East US started. Azure rejected North Europe's container creation at
`19:29:46.508Z` with HTTP 409, `RegistryErrorResponse`. The detailed registry
cause remains unknown. The retained journal includes East US's initial
qualification, but three-region caller qualification never completed.
Australia East was not provisioned. Neither Local Uploads assignment nor
performance mutation was admitted; both bucket settings remained disabled.

| Repaired campaign performance coverage | Captured / planned |
| --- | ---: |
| Measured mutations | 0/4320 |
| Warm-up mutations | 0/720 |
| Immediate measured read checks | 0/8640 |
| Complete measured case/replicate cells | 0/72 |

The [raw capture](results/live-p7-c34f6b7733-raw.json),
[unchanged-gate analysis](results/live-p7-c34f6b7733-analysis.json) and
[72-row CSV](results/live-p7-c34f6b7733-analysis-cells.csv) retain this
outcome. Raw capture SHA-256:
`6b6b55715b4bc0b43f20035273ea0bad267b50aa78baeab133a6a86044b5e34c`.
The four canonical control records match both retained arm copies. The
derived latency plots have no observations; they are not performance evidence.
Neither this campaign nor the local checks establish a Local Uploads benefit,
regression or full-matrix correctness result. Do not recommend enabling or
merging the feature from these results.

### Shutdown, bounds and post-capture correction

East US logged a zero-pending drained marker, but the controller waited for
the other attempted caller and did not release its relay. The 12-minute
drain grace expired; cleanup then deleted the callers. No final
`caller-stopped` budget was captured. A resource GET and a log GET returning
404 were indistinguishable in the frozen capture path, so the exact missing
resource/log condition cannot be reconstructed. This shutdown remains a
failed qualification gate.

The following conservative bounds charge every regional caller its entire
allocation, plus final controller/cleanup snapshots and the preceding
unmeasured setup. The snapshots alone are not complete actual usage.

| Quantity | Known snapshots | Conservative upper bound | Approved cap |
| --- | ---: | ---: | ---: |
| Worker requests | 1709 | 42209 | 50000 |
| Measured/warm-up mutations | 0 | 5040 | 6000 |
| Native ObjectStore calls | 70269 | 430269 | 600000 |
| Offered put bytes, including overwrites | 112038574 | 1722651310 | 3221225472 |

Controller-verified cleanup completed after 112.478417 campaign minutes,
within the 240-minute total limit. The USD 7.79528 prospective calculation
is a planning estimate, not an actual bill or spending cap. The
[continuation safety audit](results/repaired-live-continuation-safety-2026-12-02.json)
and [final independent audit](results/repaired-live-final-safety-2026-12-02.json)
verify all planned resource names absent and synthetic credentials scrubbed.
The frozen three-caller cleanup metadata gate remains false because the
full trial never provisioned three callers; it does not mean resources remain.

The separately labelled
[post-capture regression check](results/repaired-post-capture-tests-2026-12-02.json)
records 50 passing tests across the three benchmark suites. The controller
now distinguishes a confirmed resource GET 404 from unavailable logs or
provider errors, preserves their provenance, and can release a drained
relay when every other attempted container is confirmed absent. Missing logs
never establish resource absence, and full three-caller qualification remains
mandatory. This correction was not deployed in the captured campaign and
has no new live qualification claim.

The unchanged continuation guard rejects the actual retained capture. No
further cloud attempt was made, and no performance measurements were
resampled. A future campaign requires separate approval, a regional image
availability plan and complete live caller/shutdown qualification before
any performance comparison. Production source, defaults, deployment
templates, dependencies and CI remain unchanged.

## First live outcome, 2 December 2026

The [frozen manifest](results/live-p7-cc7bf2fe2b-manifest.json) identifies the
deployed source and unchanged prospective protocol. The
[raw capture](results/live-p7-cc7bf2fe2b-raw.json), compressed outcome records
linked from it, [frozen-gate analysis](results/live-p7-cc7bf2fe2b-analysis.json)
and [72-row CSV](results/live-p7-cc7bf2fe2b-analysis-cells.csv) retain failures
and missing coverage. Raw capture SHA-256:
`fb4076040331c9c61461e48144431d0187e5a2291b79b1f4726e04668a9e2d6d`.
Five earlier setups admitted no performance samples. None of the live
measurements was resampled.

Only replicate 1 started: A disabled, B enabled. Replicates 2 and 3 never
started. Each planned case/region/replicate contains 30 measured mutations
and five warm-ups per arm.

| Caller | Measured mutations | Warm-up mutations | Complete measured cells in replicate 1 |
| --- | ---: | ---: | ---: |
| East US | 480 | 80 | 8/8 |
| North Europe | 360 | 60 | 6/8 |
| Australia East | 240 | 48 | 4/8 |
| Captured / full plan | 1080/4320 | 188/720 | 18/72 case/replicate cells |

All 1268 captured mutation responses acknowledged the expected document and
revision. Exact identities match all 1268 admission logs and outcome logs;
there are no unresolved captured mutation outcomes. There were 2160 measured
read checks and 376 warm-up read checks. One baseline-arm warm-up relayed read
failed after cleanup had started, without a Worker receipt or verification
body. It remains a failed acknowledged read; it is not evidence of a returned
stale document and is not excluded. All 38 captured final document/index
checks and four captured conditional/concurrent probes passed. These are
partial denominators, not full-matrix correctness qualification.

### Observed latency and rejection

The following East US read latencies followed writes from Australia East.
Each row has 30 measured observations per arm in replicate 1. Ratios are
enabled/disabled; the mandatory each-replicate ceiling was 1.10.

| Snapshot documents | Indexes | Disabled p95, ms | Enabled p95, ms | Ratio |
| --- | ---: | ---: | ---: | ---: |
| 128 | 0 | 522.470869 | 961.678040 | 1.840635 |
| 128 | 2 | 922.175373 | 1290.865074 | 1.399804 |
| 5000 | 0 | 578.276325 | 803.601744 | 1.389650 |
| 5000 | 2 | 1115.857060 | 1866.663431 | 1.672852 |

These four observations fail the frozen per-replicate read gate. Missing
replicates cannot erase that failure. Write p95 was lower for B-on than
A-off in all 18 complete first-assignment cells, but this is not a qualified
causal Local Uploads benefit. No crossed assignment completed, and only A
hosted the benchmark control journal and result-collection traffic. Bucket,
Worker and asymmetric control-load effects remain confounded.

![Partial first-assignment write and East US read p95 ratios](results/live-p7-cc7bf2fe2b-post-audit-replicate-1.svg)

The graph includes all 24 predeclared cells; six lack complete measured
samples. It shows first-assignment observations only, not the required
three-replicate median. The frozen full-matrix plots remain
[unqualified for writes](results/live-p7-cc7bf2fe2b-analysis-write.svg),
[uploader reads](results/live-p7-cc7bf2fe2b-analysis-uploaderRead.svg) and
[East US reads](results/live-p7-cc7bf2fe2b-analysis-nearRead.svg).

### Collection, shutdown and accounting limitations

At `08:11:13.904Z`, A's `/p7/results` endpoint returned HTTP 500. Its retained
response identifies `benchmark-request-failed`, category `Error`; the
underlying provider/runtime cause is unresolved. The controller stopped the
trial and began cleanup. A later warm-up read failure occurred during that
shutdown, not before the collection failure.

The [post-capture integrity audit](results/live-p7-cc7bf2fe2b-post-audit.json)
also finds an Australian mutation outcome after `caller-stopped`. A rejected
`Promise.all` does not drain its still-running sibling, so a stopped marker
alone is insufficient proof of a final budget. The frozen analyser records
all three budget snapshots as captured, but they must not be presented as
fully final usage. Its original output is preserved unchanged; this additional
audit was written after capture and does not relax any gate.

Recorded snapshots total 7821 requests, 1268 mutations, 101400 native calls
and 134563250 offered put bytes, including prior setups. Conservative upper
bounds instead charge every regional caller its entire allocation, plus
final controller/cleanup and prior consumption:

| Quantity | Conservative upper bound | Approved cap |
| --- | ---: | ---: |
| Worker requests | 28366 | 30000 |
| Measured/warm-up mutations | 5040 | 6000 |
| Native ObjectStore calls | 364769 | 400000 |
| Offered put bytes, including overwrites | 1658105726 | 3221225472 |
| Campaign through verified cleanup, minutes | 144.5152 | 240 |

These are allocation-based bounds, not actual usage or an invoice. The
prospective USD 7.39528 estimate remained below the USD 10 planning ceiling;
neither amount is a provider-enforced spending limit.

The [independent post-live safety check](results/post-live-safety-audit-2026-12-02.json)
verifies both Workers, both buckets, all caller resources and their resource
group absent, with synthetic credentials scrubbed. The continuation guard
rejects this measured run. No further cloud trial was admitted under that
campaign's protocol or budget.

The repaired protocol above adds classified collection diagnostics, bounded
read-only recovery, drained concurrent work, a relay lifetime covering
outstanding remote reads and balanced control traffic for a separately
approved new campaign. It does not claim to have diagnosed the original
generic HTTP 500. This first run supports no production setting change or
general performance recommendation.

## Evidence and provider behaviour

The production source baseline is
[`def9d1c1b34288770df80b42a01b320a9f984564`](https://github.com/Jason-Doyle/thimble/commit/def9d1c1b34288770df80b42a01b320a9f984564).
The [protocol](protocol.json), [local audit](audit.mjs) and
[machine-readable readiness capture](results/readiness-2026-12-02.json)
describe different things from a live provider benchmark.

The capture records 44 passing tests in five existing suites, with no failed
or pending tests, and 140 input hashes unchanged before and after the audit.
Its SHA-256 is
`e4a0901ff8004c690e5bd17f3daf3f0d7aa4ba1c0d875223680de89e239b2fa9`.
These are local regression and provenance checks, not provider-performance
qualification.

Official documentation checked on 2 December 2026 states:

- [Local Uploads](https://developers.cloudflare.com/r2/buckets/local-uploads/)
  writes data near a remote uploader, then copies it to the bucket
  asynchronously. Immediate availability and strong consistency are
  documented provider guarantees, not guarantees independently tested here.
- Immediate reads near the bucket may incur cross-region latency before
  replication finishes. Jurisdiction-restricted buckets are unsupported.
- Enablement has no additional feature charge. Ordinary request, storage,
  Worker and caller-resource charges still require an approved budget.
- The [launch announcement](https://developers.cloudflare.com/changelog/post/2026-02-03-r2-local-uploads/)
  described an open beta and an upload-only result. That result is not a
  ThimbleDB end-to-end measurement or evidence of current general availability.

[R2 architecture](https://developers.cloudflare.com/r2/how-r2-works/) still
includes metadata lookup and commit. Making body transfer faster need not
make the complete immutable-object and conditional-HEAD chain faster.
The [binding API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
documents conditional writes and global read-after-write visibility.
Both properties need live qualification with the setting enabled.

The installed Wrangler exposes `local-uploads get`, `enable` and `disable`.
The initial local audit invoked only `--help` and `get --help`, without
selecting an account or bucket.
The capture records the installed version, rather than assuming the
dependency manifest's minimum version is the installed version.

## Historical baseline is not an on/off comparison

The [28 September raw artifact](../../evidence/write-scaling-regional-worker-2026-09-28.json)
contains 14 runs, seven caller regions, 18 cases and 1008 attempted writes.
The audit recomputes these outcomes from individual samples:

| Layout | Attempted writes | Succeeded | Failed |
| --- | ---: | ---: | ---: |
| Snapshot | 504 | 501 | 3 |
| Trie | 504 | 504 | 0 |

All three failures are retained: the small, unindexed Snapshot case in
replicate `a` returned HTTP 500 in East US, West US 2 and North Europe.
The recorded R2 error was an internal `put` error, code 10001.

No Local Uploads configuration field is present in the artifact. Its state
is unknown, not disabled. Bucket location/jurisdiction, Worker placement
configuration and compatibility date are not part of the recorded run
metadata. Those omissions cannot be reconstructed from caller geography or
an observed latency.

The historical [client runner](../write-scaling/regional/client-runner.ts)
stops `clientElapsedMs` after `fetch()` resolves, before consuming the response
body. Its [Worker](../write-scaling/regional/worker.ts) invokes engines
directly, without the normal authority authentication or response-bundle
path. It records object-kind I/O timings, not the current P3 request-phase
observations. Preserve those historical semantics and labels; do not reuse
the results as a complete current authority/client comparison.

## Controlled live protocol

The proposed matrix uses Snapshot and Trie, 128 and 5000 documents, zero and
two covering indexes, and three approved caller regions. Two non-production,
non-jurisdictional buckets must have the same verified ENAM location.
Cross over their on/off assignments across three replicates and alternate
paired request order. Use equivalent deterministic data with isolated
prefixes; do not allow different callers to contend on one fixture.

| Planned quantity | Count | Interpretation |
| --- | ---: | --- |
| Case/region cells per arm | 24 | Two layouts, two sizes, two index counts, three regions |
| Measured mutations | 4320 | Two arms, three replicates, 30 attempts per cell |
| Warm-up mutations | 720 | Five per arm/replicate/cell, excluded from latency |
| Immediate measured read checks | 8640 | Uploader-side and bucket-side checks after each acknowledgement |

These are request-plan calculations, not measured provider operation counts,
throughput or cost estimates. Setup, conditional-write probes, authentication,
index verification and cleanup add work.

Before provisioning, approve an account, exact disposable resource allowlist,
monetary budget and cleanup procedure. Record an execution manifest referencing
the protocol hash. Proposed stop limits are 30000 Worker requests, 6000
measured/warm-up mutation requests, 400000 ObjectStore calls including setup
and cleanup, 3 GiB stored and four hours. A controller must enforce approved
limits before issuing work. These are not provider billing guarantees.
Reserve cleanup capacity within those limits before admitting trial work.

The historical Worker is not ready to deploy unchanged for this protocol.
The separate live harness must provide:

- Authenticated fixture, mutation, verification, result and cleanup endpoints
  restricted to the approved resources and synthetic application data.
- Recorded read-only bucket settings before and after each arm, actual
  location/jurisdiction and matching deployment/configuration hashes.
- Verified Worker placement. Record ingress colo separately; caller region
  alone is insufficient to identify execution or storage location.
- Current production mutation semantics with caller timing through complete
  response receipt and validation. Keep identity-provider setup separate.
- [P3 diagnostics](../../src/request-diagnostics.ts) for state loading,
  preparation, immutable uploads, HEAD publication and response preparation.
  Phase durations are not CPU measurements or additive request totals.
- Immediate uncached readback from fresh binding/store instances on both
  sides, checking the mutation and affected index entries, plus final fixture
  document/index/revision verification.
- Budget enforcement, failure/unknown-outcome retention and allowlisted
  cleanup. Do not blindly retry an ambiguous HTTP mutation.

For readback, create fresh store/engine instances over native bindings;
application or HTTP caches must not supply the result.

### Promotion and rejection gates

Ratios are enabled divided by disabled within the same cell and replicate.
Use the median of three paired p95 ratios, not pooled regional samples.
Publish all three ratios and successful/failed denominators. The finite sample
size does not establish a universal latency improvement or zero failure rate.

| Gate | Required observation |
| --- | --- |
| Conditional publication and data/index correctness | Zero violations |
| Immediate global visibility after acknowledgement | Zero stale or missing reads |
| Failures and unknown commits | No additional candidate failures per cell; no unresolved commit outcomes |
| Each remote region/layout/size/index cell | Median write p95 ratio at most 0.90; every replicate at most 1.00 |
| Near-bucket write cells | Median at most 1.05; every replicate at most 1.10 |
| Uploader-side and bucket-side immediate read cells | Median at most 1.05; every replicate at most 1.10 |
| Coverage | All predeclared cells and replicates; no silent resampling |

Reject promotion if any gate fails. Do not let an improved upload phase or a
pooled average hide an adverse region. Reject jurisdiction-restricted use
outright. Evidence from these two sizes would not qualify 25000-document,
multipart, sustained-write or globally contended workloads.

Even a successful live experiment would support only a workload-specific
operator choice. It would not justify enabling Local Uploads by default,
adding an unrelated coordinator or changing ThimbleDB's storage format.

## Reproduce the local preparation

With the checked-in dependencies installed, run:

```powershell
node --check .\benchmarks\r2-local-uploads\audit.mjs
node .\benchmarks\r2-local-uploads\audit.mjs --output .\benchmarks\r2-local-uploads\results\new-readiness.json
```

This command reads the historical artifact, checks installed CLI help and runs
the five existing test files listed in the protocol. It has no live execution
option and refuses to overwrite a capture. Source hashes normalise text CRLF
to LF so they identify committed content across checkouts.

Local R2 bindings and tests are mocks or emulations. They check adapter condition mapping,
publication order and diagnostic/authority behaviour, not Local Uploads
replication, cloud consistency, regional latency or billing.

## Live execution harness

The separate [live controller](live.mjs) uses the current authority and
`ThimbleClient.write`, including the configuration check, response decoding,
bundle application and acknowledgement validation. It does not change
production source or defaults. The [regional caller](caller.ts) starts both
fresh read checks after acknowledgement; remote bucket-side checks execute
in the East US caller through an authenticated, certificate-pinned TLS relay.
Relay elapsed time and the near-side read-start timestamp are retained
separately from near-side read latency.

The two-bucket plan binds application data and authentication data to the same
bucket within each arm. It therefore does not qualify separate-authentication-
bucket performance. Fixture objects are encrypted using the production scope
derivation and copied byte-for-byte to both arms with Local Uploads disabled
during setup.

Execution requires an existing paid Workers subscription, existing Azure CLI
access and a private state directory outside the checkout. No account upgrade
is permitted. `--prepare` requires `P7_LIVE_APPROVAL` set to
`disposable-resources-usd10`; this acknowledges disposable-resource use and
the USD 10 estimated-cost planning ceiling. The estimate includes R2 billing
unit rounding and reserves caller/network capacity. It is not a spending
limit imposed by either provider.

Run the controller stages explicitly: `--prepare`, `--build`, `--dry-run`,
`--freeze`, then `--run`. Preparation takes a new private directory; later
stages take its `private-state.json`. Freeze requires committed, unchanged
inputs and writes the separate approved execution manifest before provisioning.
The historical readiness capture and original prospective protocol are
preserved unchanged.

Each caller has a non-restartable job and a conditional single-use claim.
Immutable pair intents precede measurements, outcomes are retained without
transport retries, and independent caller/controller/cleanup allocations sum
to the protocol limits. Native-operation and byte caps are checked before
issuing work. A cap failure invalidates qualification rather than changing the
production retry policy or silently omitting samples.

`--run` preserves evidence outside the disposable resources and performs
allowlisted cleanup in `finally`. `--cleanup` resumes removal using the private
resource ledger. Keep that ledger until absence is verified. Public captures
omit provider credentials, account identifiers, signing keys, application
sessions and scope encryption keys.

The first cloud setup failed Worker validation before fixture upload or caller
provisioning. Cloudflare rejected benchmark instance-ID generation in module
global scope, code 10021. All created resources were removed. Node unit tests
and deployment dry-run had not detected this runtime restriction.
Instance-ID generation now runs inside the request handler, with a regression
test and [local workerd qualification](verify-runtime.mjs). The
[setup-failure capture](results/setup-failure-2026-12-02.json) links the original
runtime rejection and corrected runtime checks. The
[corrected harness qualification](results/harness-correction-qa-2026-12-02.json)
retains all 58 passing assertions across six suites.

A second pre-caller setup reached deployment, but its first health response
was HTTP 500 and not JSON. Its underlying provider diagnosis was not captured.
Both buckets and the attempted Worker were removed. Deployment now includes
secrets atomically with the Worker version, followed by bounded, non-mutating
readiness checks. Missing secret bindings fail closed. The
[preflight qualification](results/harness-preflight-qa-2026-12-02.json)
retains the second failed setup and 59 passing assertions; it does not infer a
provider or performance cause from that failure.

A third pre-caller setup reached authenticated health checks on both Workers
but failed its production OIDC login preflight with a generic HTTP 500. The
benchmark hosted JWKS on the peer Worker without the
[`global_fetch_strictly_public` compatibility flag](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
required for public Worker-to-Worker fetches. Both benchmark arms now declare
and verify that flag. This is a synthetic identity-hosting requirement, not an
R2 setting or a production configuration change. The original generic response
does not establish a specific underlying provider error code.

A fourth setup passed both production OIDC preflights and uploaded all 7218
encrypted fixture objects per arm. The East US caller became ready, but Azure
rejected North Europe caller provisioning with HTTP 409, code
`RegistryErrorResponse`. No trial assignment, pair intent, warm-up, mutation or
performance sample was admitted. The
[complete capture](results/live-p7-0e017d1e18-raw.json) retains the provider
failure, caller final budget and verified removal of all owned resources.
Its underlying registry diagnosis is unavailable; this does not establish
Docker Hub rate limiting.

The [public-mirror verification](results/registry-mirror-2026-12-02.json)
checks that ECR Public serves the exact approved Node image manifest. Changing
the distribution registry preserves its tag and SHA-256 digest; no image
build, registry resource, Worker bundle or caller bundle changes.

An unmeasured, fully cleaned setup failure can continue under a new manifest
by explicitly setting `P7_PREVIOUS_STATE` to its private ledger during
preparation. Prior captures remain unchanged. Consumed request/operation/byte
allocations and the original campaign clock carry forward. Provisioned
callers are permitted only for this pre-trial registry failure: hashed raw
and outcome captures must contain only claims/readiness; each observed caller
must have terminated successfully with one zero-mutation final budget and no
mutation-admission logs. Its final consumption is deducted too. Any trial
admission, intent, performance outcome, missing final budget or incomplete
cleanup rejects continuation. Failed measurements cannot be replaced.

The [continuation qualification](results/campaign-continuation-qa-2026-12-02.json)
retains the focused rejection cases, cumulative consumed allocations and local
regression run. These setup checks do not qualify provider performance.

A fifth setup passed authenticated health but received a non-JSON HTTP 404
during an unauthorised negative-control request. No fixtures or callers were
provisioned, and cleanup was complete. The [capture and zero-sample analysis](results/live-p7-6bdc0087d1-analysis.json)
remain unqualified. The controller now requires the whole non-mutating
health/negative-control batch to pass before declaring a Worker responsive.
Only HTTP 404/503 route failures are retried, within two minutes. Identity,
authorisation and budget failures stop immediately. This bounded setup
readiness check does not retry mutations or replace performance samples.
The [batch-readiness qualification](results/readiness-batch-qa-2026-12-02.json)
retains its focused regression cases and the complete 77-test run.
The [source-inventory audit](results/source-inventory-audit-2026-12-02.json)
independently matches all 490 frozen inputs across six manifests to committed
Git blobs. The [historical cleanup audit](results/historical-cleanup-audit-2026-12-02.json)
separately confirms absence and credential scrubbing for the first five
completed setups; it excludes the sixth run covered by the post-live check.

## Frozen-gate analysis

The [prospective analysis plan](analysis-plan.json) fixes the percentile
estimator, paired ratios, failure handling and completeness requirements.
The [analyser](analyse.ts) verifies compressed and uncompressed outcome hashes
and the frozen protocol/plan before calculating results. Nearest-rank p95
uses the 29th sorted successful measured observation when all 30 succeed.
Warm-ups remain in the raw capture but do not enter latency quantiles.

Each cell keeps separate per-replicate write, uploader-read and East US-read
ratios. The analyser rejects missing outcomes, orphaned intents, duplicate
evidence, failed acknowledged reads, incomplete phase/native accounting,
conditional violations and failed final document/index checks. A reconciled
lost response remains a failed mutation response. Relay transit time never
replaces the latency measured inside East US.

JSON retains exact values, per-arm denominators, phase quantiles and native
operation/byte totals. CSV retains all 72 cell/replicate rows. SVG plots show
the median and full replicate range for each of the 24 case/region cells; the
range is not a confidence interval. Pooled averages cannot override a failed
cell. Missing latency is unqualified, not zero.

The [analysis qualification](results/analysis-qa-2026-12-02.json) records the
focused regression cases and the complete 66-assertion local run. The separate
[large-fixture qualification](results/local-large-fixture-qa-2026-12-02.json)
uses the frozen encrypted fixtures to verify final scans of all eight
layout/size/index combinations within their admitted operation limits.
Neither capture emulates Local Uploads performance.

The [post-capture qualification](results/post-capture-qa-2026-12-02.json)
records 80 passing focused tests, including three added for late
outcomes, exact mutation-ledger identity and shutdown read classification.
These later local checks do not retroactively qualify the interrupted live
run.

To reproduce the retained calculations without provisioning:

```powershell
node --import tsx .\benchmarks\r2-local-uploads\analyse.ts --raw .\benchmarks\r2-local-uploads\results\live-p7-cc7bf2fe2b-raw.json --output .\benchmarks\r2-local-uploads\results\recomputed-analysis.json
node .\benchmarks\r2-local-uploads\post-run-audit.mjs --raw .\benchmarks\r2-local-uploads\results\live-p7-cc7bf2fe2b-raw.json --analysis .\benchmarks\r2-local-uploads\results\recomputed-analysis.json --output .\benchmarks\r2-local-uploads\results\recomputed-post-audit.json
```

Outputs must be new paths. The original frozen analyser remains unchanged.
