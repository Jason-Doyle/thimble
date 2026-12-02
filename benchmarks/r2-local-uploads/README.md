# R2 Local Uploads experiment preparation

Local Uploads is an R2 bucket setting, not a new ThimbleDB
[storage adapter](../../src/cloudflare/r2-object-store.ts) or per-request
option. This preparation checks the existing evidence and local contracts,
and defines a controlled live comparison.

No live on/off measurements have been captured. A subsequent cloud setup
failed before measurements and its disposable resources were removed, as
described below. Production source, defaults, dependency manifests, deployment
templates and CI workflows are unchanged. There is no measured ThimbleDB
benefit and no recommendation to enable the feature from this evidence.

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
Only `--help` and `get --help` were invoked. No account or bucket was selected.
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
retains its focused regression cases and the complete 77-assertion run.
The [source-inventory audit](results/source-inventory-audit-2026-12-02.json)
independently matches all 490 frozen inputs across six manifests to committed
Git blobs. The [historical cleanup audit](results/historical-cleanup-audit-2026-12-02.json)
separately confirms absence and credential scrubbing for the first five
completed setups; it excludes the continuing trial.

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
