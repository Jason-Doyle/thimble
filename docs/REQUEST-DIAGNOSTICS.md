# Request-scoped authority diagnostics

Node and Cloudflare authorities accept an optional `onRequestDiagnostics`
callback. It receives one bounded, immutable operational record when an
authority handler completes. Omit the callback to retain the default path.
There is no automatic logging, exporter, telemetry dependency, browser
capability, HTTP diagnostics endpoint, or environment flag.

This option is currently Unreleased after 4.0.0. Use a package build that
includes it; older published versions do not provide this API.

Use the records to inspect data and authentication store activity, repeated
conditional writes, and selected processing phases. Enabling diagnostics
does not reduce latency, change retry policy, or change stored objects and
HTTP response formats.

Key-grant requests own their raw material until response serialization and
clear it afterward, independently of diagnostics and scope-runtime eviction.
Fresh key derivation and any local secret-file access are outside the
data/auth ObjectStore counters described below.

## Enable through code

Node:

```ts
import { startNodeAuthority } from "thimbledb/authority/node";

await startNodeAuthority({
  onRequestDiagnostics(record) {
    console.info(JSON.stringify(record));
  },
});
```

Cloudflare:

```ts
import {
  createCloudflareAuthority,
} from "thimbledb/authority/cloudflare";

export default createCloudflareAuthority({
  onRequestDiagnostics(record) {
    console.info(JSON.stringify(record));
  },
});
```

These examples explicitly enable console logging. Console work consumes
runtime resources and is not the no-I/O sink used in the measurements below.
Use bounded queues, sampling, delivery timeouts, and retention appropriate to
the application. No collector or cloud logging setting is enabled for you.

Both authority entry points export `AuthorityRequestDiagnostics`,
`RequestDiagnosticsHandler`, `RequestOperationDiagnostics`,
`RequestStoreDiagnostics`, and `RequestPhaseDiagnostics`. These are also
type-only root exports; importing their types does not load the authority
recorder into a browser bundle.

The Cloudflare entry point and root also export
`RequestDiagnosticsExecutionContext`. The factory's `fetch()` accepts this
optional context as its third argument. A direct Worker export receives it
from the runtime. When wrapping the authority, forward the execution context
with `authority.fetch(request, env, ctx)`. Without it, delivery has no Worker
background keepalive.

`undefined` disables diagnostics. Other non-function values, including
`null` and `false`, fail factory creation with a `TypeError`.

## Record contract

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Record schema version, currently `1` |
| `method` | A fixed known HTTP method, or `_OTHER` |
| `route` | A fixed route category, never the requested path |
| `status` | Status selected by the authority handler |
| `errorCategory` | Coarse status/failure classification, not an exception or root-cause guarantee |
| `durationMs` | Elapsed handler time to the diagnostic snapshot |
| `stores.data`, `stores.auth` | Separate observed ObjectStore activity |
| `phases` | Counts, elapsed unions, and open spans for selected phases |
| `commit` | Conditional HEAD attempts, conflicts, and actual engine retry starts |

Route categories are `health`, `auth`, `config`, `objects`, `read-bundles`,
`mutation-batches`, `collections`, `studio`, `maintenance`, and `other`.
They group known route prefixes rather than exposing collection-specific
templates. Unknown methods do not become new metric labels.

Error categories are `none`, `authentication`, `authorization`, `not-found`,
`conflict`, `limit`, `client`, `storage`, and `internal`. Successful statuses
remain `none` even after recovered conflicts. For failures, specific HTTP
statuses take priority. Other server errors use observed non-precondition
store errors, then HEAD conflicts, then `internal`. A decoder or processing
failure is not necessarily a failed provider call.

The record excludes raw URLs, paths, query strings, object keys, collection
names, document IDs, principal/scope IDs, request headers, cookies, tokens,
documents, and error messages. It is operational metadata, not a general
anonymisation guarantee. Application-added labels and the authority's
existing error logs require their own data-handling review. This option does
not redact or replace those logs.

### Store observations

Each store contains `get`, `put`, `delete`, and `list` metrics with `count`,
`bytes`, `durationMs`, and `errors`. Counts start on entry, including failed
attempts. `preconditionFailures` counts recognised conditional-write failures.
`inFlight` counts observed calls still pending at the snapshot.

| Operation | Byte accounting |
| --- | --- |
| `get` | Bytes returned by completed successful calls; missing objects contribute zero |
| `put` | Bytes supplied on entry, including failed or pending attempts |
| `delete` | Zero |
| `list` | UTF-8 bytes of keys returned by completed successful calls; keys themselves are excluded |

Observation is outside data and authentication envelope encoding. Stored
byte counts therefore include envelope compression and encryption. They are
not plaintext document sizes or complete network-transfer counts.

Operation durations sum completed observed calls, including wrapper work.
Parallel calls can make this sum exceed wall time. Pending calls contribute
counts and `inFlight`, but do not yet contribute a completed duration or
returned bytes.

These are ObjectStore boundary observations, not provider HTTP requests,
filesystem syscalls, SDK retry attempts, or billable operations. An adapter
can paginate, retry, or call its own methods internally. Native edge rate
limiting, identity-provider/JWKS requests, secret/key-store access, asset
fetches, and initialisation outside these store views are not metered here.
Awaited unmetered work can still contribute to handler wall time.

`commit.casAttempts` counts observed conditional data HEAD puts.
`casConflicts` counts their recognised precondition failures.
`casRetries` counts actual starts of another engine CAS-loop iteration,
excluding terminal exhaustion. A preflight HEAD mismatch can restart a loop
without a failed HEAD put, so retries need not equal conflicts. Existing
cumulative engine diagnostics keep their historical semantics.

### Selected phases

Every phase has `count`, `durationMs`, and `inFlight`. Count measures entered
spans, including nested spans, rather than requests or provider operations.
The duration is the elapsed union of overlapping spans of the same phase.

| Phase | Observed work |
| --- | --- |
| `stateLoad` | Raw data gets/lists and scoped data envelope loading/decryption |
| `objectPreparation` | Selected document/index serialisation and addressing, plus data envelope compression/encryption, including HEAD envelopes |
| `immutableUpload` | Conditional non-HEAD immutable data puts |
| `headPublication` | Conditional data HEAD puts |
| `responsePreparation` | JSON response serialisation/construction through the authority responder |

Different phases can overlap. Do not stack them as a complete CPU partition
or subtract them from wall time to derive network latency. Engine parsing,
some serialisation, authentication processing, and bundle construction are
not exhaustively spanned. NDJSON/TOON formatting, binary responses, and
network delivery are not separately measured by `responsePreparation`.

Cloudflare production `performance.now()` and `Date.now()` advance after
I/O, rather than measuring every CPU interval. Pure CPU phases can report
zero. Local workerd clocks do not have the same restriction. These phase
values are not deployed Worker CPU measurements; use platform profiling
when CPU attribution is required.

## Snapshot and delivery

The snapshot is taken when the handler returns or its error response is
prepared, not when a browser receives the response. A selected `200` status
does not prove network delivery or provide a durable mutation receipt.

Open phase spans are clipped to snapshot time. Later completions do not
mutate or re-emit the deeply frozen record. After an early error, `inFlight`
can be non-zero. Zero means no observed calls/spans were open at that instant;
it does not prove that no unstarted asynchronous work remains.

The callback runs through a handled Promise chain. Its returned Promise is
not awaited by the request, and thrown/rejected values are ignored.
Arbitrary synchronous callback CPU and logging still run on the JavaScript
thread. This is not a sandbox for blocking work or unrelated later timer
exceptions.

With a Worker context, `waitUntil()` receives a handled promise that settles
when delivery completes or a 1,000 ms timer fires. Allocation or scheduling
failure falls back to best-effort delivery. The timer depends on event-loop
progress; it is not a hard CPU deadline. It bounds keepalive registration
without cancelling callback work. The runtime can terminate background work,
and slow sinks need their own timeouts. Do not use this hook for a required
audit record, guaranteed exporter flush, or commit acknowledgement.

## Local Node measurements

The [raw Windows run](../evidence/request-diagnostics-windows-2026-12-01.json)
compares baseline `5a121a053a4e92c8db70c344afa0693f22796ce6` with the candidate
callback omitted and enabled. The candidate was measured from the working
tree; its complete `candidateSource` hash manifest identifies the measured
source, while `candidateGitHead` records the parent revision.

The shared host used Node 22.22.2, Windows kernel 10.0.26200, and an Intel
i5-14600K with 20 logical processors. Each collection began with 32 records,
each containing 1,024 repeated ASCII `x` bytes before JSON/envelope encoding.
The tenant scope was encrypted, gzip remained enabled, and no secondary
indexes were configured.

Each round used three isolated authorities and stores. Requests rotated
between baseline, disabled, and enabled modes, with only one measured HTTP
request outstanding. The parent timed loopback HTTP through the full response
body; verification and IPC were outside the timer. The enabled sink retained
one latest record and an invocation count, with no logging, serialisation,
exporter, or network I/O.

Three rounds used 12 warmups and 64 measured requests per workload and policy:
2,304 measured requests plus 432 warmups. Every request passed the status,
document, normalised protocol digest, and exact underlying LocalObjectStore
method-count checks. Normalisation excludes only the Date header and opaque
`objects[].etag` values, not document fields or other headers.

The table gives nearest-rank percentiles across 192 measured requests per
workload/policy, rounded to four decimals. Raw JSON is the source of truth.

| Workload | Baseline p50 ms | Baseline p95 ms | Disabled p50 ms | Disabled p95 ms | Enabled p50 ms | Enabled p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Trie read bundle | 6.5812 | 12.5953 | 6.2120 | 14.4710 | 6.5200 | 14.8924 |
| Trie mutation | 42.1135 | 67.6335 | 42.4161 | 69.4370 | 41.1014 | 73.8573 |
| Snapshot read bundle | 5.3519 | 13.1519 | 5.4057 | 11.6988 | 5.2189 | 14.2131 |
| Snapshot mutation | 24.5122 | 42.3260 | 23.7420 | 41.3862 | 23.9774 | 44.4699 |

![Local Node HTTP p95 with diagnostics omitted and enabled](../site/public/benchmarks/request-diagnostics-http-p95.svg)

The predeclared gate limits positive p95 deltas to `max(2 ms, 10% of baseline)`
when omitted and `max(5 ms, 25% of baseline)` with the no-I/O sink.

| Workload | Disabled delta ms | Disabled allowance ms | Enabled delta ms | Enabled allowance ms | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| Trie read bundle | +1.8757 | 2.0000 | +2.2971 | 5.0000 | Pass |
| Trie mutation | +1.8035 | 6.7634 | +6.2238 | 16.9084 | Pass |
| Snapshot read bundle | -1.4531 | 2.0000 | +1.0612 | 5.0000 | Pass |
| Snapshot mutation | -0.9398 | 4.2326 | +2.1439 | 10.5815 | Pass |

All local gates passed, but the omitted-callback trie read was close to its
2 ms allowance. Shared-host timing variation is material. Negative deltas do
not establish a speed improvement, and passing these gates does not prove
zero disabled-path overhead, a production latency bound, or deployed Worker
CPU cost.

## Reproduce and qualify

After installing the repository's locked dependencies:

```powershell
npm run check
npm test -- tests\request-diagnostics.test.ts tests\authority-diagnostics.test.ts
npm run build
npm run verify:package
npm run verify:request-diagnostics-worker -- --output evidence\request-diagnostics-workerd-run.json
npm run benchmark:request-diagnostics -- --output evidence\request-diagnostics-run.json --chart site\public\benchmarks\request-diagnostics-run.svg
```

The [benchmark harness](../benchmarks/request-diagnostics.mjs) compares the
fixed baseline with callback-omitted and callback-enabled candidate builds,
using identical compiler and dependency inputs. It records source and bundle
hashes, samples, protocol digests, and underlying LocalObjectStore invocation
counts. It does not deploy services or access cloud storage. Use a fresh
output path; existing evidence is not overwritten.

[Recorder tests](../tests/request-diagnostics.test.ts) cover byte accounting,
phase overlap, frozen and in-flight snapshots, clock behaviour, error
classification, retry exhaustion, and delivery failures.
[Authority tests](../tests/authority-diagnostics.test.ts) cover both layouts,
overlapping requests, a real same-collection writer race, injected HEAD
conflicts, provider failures, sensitive field exclusion, and non-blocking
sinks on Node and Worker adapters.

The [native workerd check](../scripts/verify-request-diagnostics-worker.mjs)
uses isolated local R2 bindings and a mocked identity. Its
[raw Windows result](../evidence/request-diagnostics-workerd-windows-2026-12-01.json)
records six committed mutation cases, including throwing, rejected, delayed,
and never-resolving sinks. Delayed delivery completes, bounded keepalive
drains, and shutdown produces no uncaught runtime errors. This is local
runtime qualification, not a deployed-cloud performance result.

## Fit and rejection criteria

Use this hook for opt-in operational sampling and investigation when bounded
route categories, storage observations, and CAS amplification are useful.
Measure the actual sink and deployment before keeping it enabled broadly.

Reject it as a billing meter, full tracing/APM implementation, durable audit
log, network-delivery acknowledgement, exhaustive CPU profiler, or a way to
make expensive callbacks harmless. Large listings, high request volume, and
slow collectors need their own resource qualification. The local benchmark
does not establish performance for contention, secondary indexes, large or
incompressible documents, external exporters, or production cloud runtimes.

The bounded labels follow the cardinality guidance in
[OpenTelemetry HTTP conventions](https://opentelemetry.io/docs/specs/semconv/http/http-spans/);
this is not an OpenTelemetry schema or exporter implementation.
See [Cloudflare performance timers](https://developers.cloudflare.com/workers/runtime-apis/performance/)
for the production clock restriction.
