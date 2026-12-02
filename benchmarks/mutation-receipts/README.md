# Mutation receipt design experiment

A lost mutation response can leave the caller uncertain whether a write
committed. This experiment reproduces that problem and tests storage
primitives for recovering a committed result.

It does not add a receipt API, journal format, configuration option or
automatic retry. Sending `Idempotency-Key` to the current mutation API does
not enable deduplication. Do not infer receipt support from a successful
ordinary write.

## Scope and evidence

The source baseline is
[`def9d1c1b34288770df80b42a01b320a9f984564`](https://github.com/Jason-Doyle/thimble/commit/def9d1c1b34288770df80b42a01b320a9f984564),
after the Node runtime qualification change. Production source, dependency
manifests, storage formats, API exports, deployment settings and CI workflows
are unchanged by this experiment.

- [Frozen protocol](protocol.json).
- [Qualifying raw observations](results/windows-x64-2026-12-02.json).
- [Source and output-preservation checks](results/windows-x64-2026-12-02-guards.json).
- [Executable probe](run.mjs) and [graph renderer](render.mjs).

The qualifying capture used Windows x64 and Node 22.22.2 on 2 December 2026.
It contains 42 asserted observations, 12 byte profiles and 18
capacity/retention calculations. Both authority processes reported the
selected Node version, became responsive and exited successfully. The
restart scenarios use a new Node process over the same encrypted data,
authentication and secret directories.

The browser client class runs in Node, with fresh memory-only caches.
Authentication uses the existing loopback-only development identity, not a
live identity provider. The response-loss shim consumes a completed
successful authority response, then throws before the client observes it.
This is a deterministic fault, not a measured network incident.

The probe hashes 72 source, manifest and experiment inputs before and after
execution. Its raw JSON SHA-256 is
`fd539946283c3b106961a489312ce1babb92dfb463d023471dfbf4b566c2c0b6`.
The guard capture independently verifies those files and checks that neither
the raw capture nor the graph can be overwritten by its generator.

Source hashes identify the literal bytes of the qualifying Windows checkout.
Git normalises text line endings. A post-commit check matched 49 input blobs
directly and recovered the other 23 captured hashes by expanding LF to CRLF.
The guard records that method. The raw JSON and SVG hashes match the
committed bytes directly.

`probePassed: true` means the expected observations were verified.
`featureImplemented: false` is intentional. The probe does not qualify a
production receipt feature.

## Existing HTTP behaviour

Each row was exercised on Snapshot and Trie. The current API does not
advertise receipt or idempotency guarantees. These are existing mutation
semantics.

| Scenario | Observed on both layouts |
| --- | --- |
| Lost write response, then exact replay | The first write is visible despite the client error. No automatic retry occurs. Explicit replay publishes revision 2. |
| Intervening edit before replay | Replaying the original write replaces the intervening value and publishes revision 3. |
| Same key, changed payload | Both requests succeed; the second payload is stored at revision 2. |
| Four concurrent duplicate writes | All four requests succeed and four revisions commit. |
| Lost batch response, intervening edit, replay | The batch initially commits; replay replaces the intervening value at revision 3. |
| Lost delete response, restore, replay delete | The restored document is deleted again; the final revision is 4. |
| Lost restore response, exact replay | The restore committed, but replay returns `404 document_not_restorable`; revision remains 3. |
| Restart after lost write response | The original commit and session survive process restart. Explicit replay still publishes revision 2. |
| Experimental unsupported receipt path | Returns 404 without changing data. This path is not a provided API. |
| Unauthorised scope | Returns 403 without changing data. |
| Access revoked by disabling the user | The existing session is rejected with 401; replay does not change data. |

These observations support a recovery use case. They do not establish its
frequency in applications. Reusing an application-chosen document ID can
avoid creating another visible document, but does not prevent an extra
commit or an unsafe overwrite after an intervening edit.

The current Node and Worker mutation handlers publish through an engine,
then construct a read bundle. A future receipt must capture its commit
acknowledgement inside the publication operation; it must not assume a
later read bundle identifies the original commit. See the baseline
[Node handlers](https://github.com/Jason-Doyle/thimble/blob/def9d1c1b34288770df80b42a01b320a9f984564/src/server.ts#L1048-L1221)
and [Worker handlers](https://github.com/Jason-Doyle/thimble/blob/def9d1c1b34288770df80b42a01b320a9f984564/src/cloudflare-worker.ts#L878-L1030).

## Atomic publication and compatibility

An independently published receipt object is insufficient:

| Placement or fault | Observed on both layouts |
| --- | --- |
| Receipt before business HEAD; HEAD publication fails | A durable receipt claims success, but the business mutation is absent. |
| Receipt after business HEAD; execution stops before the receipt write | The mutation is durable without a receipt; retry publishes another revision. |
| One HEAD references prepared business state and an immutable journal | Both become visible together. |
| Failure before that HEAD is published | Neither new business state nor the journal reference is visible. The staged journal remains unreferenced. |
| Acknowledgement lost after that HEAD is actually published | Both remain visible through fresh store/engine instances. |
| An intervening write changes the HEAD ETag | The stale combined publication is rejected; the intervening value survives. |

The eight combined-publication cases qualify the existing local conditional
publication primitive. They stage objects with the actual engine, capture
its proposed HEAD without publishing it, and perform an experimental CAS
that includes a journal reference. They do not implement a production
receipt lookup, duplicate-detection loop, retention policy or API.
Injected exceptions model failure points; they are not power-loss tests.
Per-case `rawStoreMetrics` cover the reset publisher wrapper and its
verification reads, not all fixture I/O or a future feature.

Compatibility is a separate blocker. The experiment adds three synthetic
fields to an existing HEAD: inline receipt metadata, a journal hash and a
protocol-version marker. All three are discarded by the next tested write.

| Existing operation | Snapshot preserves experimental fields | Trie preserves experimental fields |
| --- | --- | --- |
| `put` | No | No |
| `putMany` | No | No |
| `delete` | No | No |
| `restore` | No | No |

The current
[Snapshot publisher](https://github.com/Jason-Doyle/thimble/blob/def9d1c1b34288770df80b42a01b320a9f984564/src/engines/immutable-snapshot.ts#L634-L652)
and [Trie publisher](https://github.com/Jason-Doyle/thimble/blob/def9d1c1b34288770df80b42a01b320a9f984564/src/engines/content-trie.ts#L593-L608)
reconstruct known fields. An additional version field alone does not make
old writers reject the new protocol. A dedicated opt-in route can reject
unsupported receipt requests, but cannot stop an old authority or direct
engine caller from overwriting shared HEAD metadata.

Every writer needs an explicit compatibility policy before enabling
receipts. Include ordinary non-receipted writes, maintenance, imports,
layout/index migrations, disablement and rollback. Those additional paths
were not qualified here.

## Measured storage costs

The fixture has 32 small documents, no secondary indexes, a
`p6-fixture:v1` encryption key ID and the existing TDB1 gzip/AES-256-GCM
codec. Each illustrative receipt contains two independent, non-repeating
64-character HMAC digests, a revision, two timestamps and a committed result.
Every measured envelope is decoded and compared with its original bytes.

These are proposed metadata representations, not approved formats.
Different fields, key ID lengths and existing HEAD contents change the
numbers. No latency, throughput or cloud billing result follows from them.
Size columns below are encoded bytes; Entries is a count.

| Layout | Entries | Baseline HEAD | Inline HEAD | Reference HEAD | Separate journal |
| --- | ---: | ---: | ---: | ---: | ---: |
| Snapshot | 0 | 193 | 193 | 193 | 0 |
| Snapshot | 1 | 193 | 373 | 259 | 272 |
| Snapshot | 16 | 193 | 1530 | 258 | 1414 |
| Snapshot | 64 | 193 | 5210 | 259 | 5080 |
| Snapshot | 256 | 193 | 20357 | 259 | 20223 |
| Snapshot | 1024 | 193 | 80420 | 259 | 80284 |
| Trie | 0 | 141 | 141 | 141 | 0 |
| Trie | 1 | 141 | 338 | 223 | 272 |
| Trie | 16 | 141 | 1487 | 223 | 1414 |
| Trie | 64 | 141 | 5162 | 222 | 5080 |
| Trie | 256 | 141 | 20308 | 223 | 20223 |
| Trie | 1024 | 141 | 80371 | 223 | 80284 |

![Encoded HEAD bytes for proposed inline and referenced journals](head-bytes.svg)

At 64 receipts, inline metadata makes this fixture's HEAD approximately
27.0 times larger for Snapshot and 36.6 times larger for Trie. A journal
reference adds 65-66 or 81-82 encoded bytes respectively. Its decoded size
is constant in the entry count; gzip accounts for the one-byte variation.

The reference keeps the journal out of ordinary HEAD fetches, but does not
remove it from the write path. The whole-journal design needs an additional
immutable journal PUT and a journal read on an uncached attempt. It rewrites
the retained journal and creates obsolete staged versions requiring safe
collection. The raw additional-write counts are design arithmetic, not
measured production operation totals. Chunking or indexing might reduce
that cost; neither is implemented or qualified here.

## Capacity and expiry

Do not silently evict an unexpired receipt to admit another operation.
Otherwise a retry can execute again inside the advertised guarantee window.
A full journal needs explicit admission behaviour before applying a new
receipted mutation.

For a fixed write rate, `ceil(rate * retentionSeconds)` is the minimum
retained entry count. The raw model evaluates 18 combinations; eight fit
the chosen capacities without early eviction. This arithmetic excludes
bursts, clock skew and policy changes.

| Entry capacity | Maximum entries/minute over 10 minutes | Maximum entries/day over 24 hours |
| ---: | ---: | ---: |
| 64 | 6.4 | 64 |
| 256 | 25.6 | 256 |
| 1024 | 102.4 | 1024 |

For example, one receipted write every ten seconds needs 8640 retained
entries for a 24-hour window. Neither the capacities nor windows here are
recommendations for an application.

A random key alone cannot reveal whether it expired after all evidence
of it has been deleted. Specify whether a purged key may execute again,
or design a verifiable validity boundary that fails closed. Do not
automatically replay an expired or indeterminate operation.

## Requirements before implementation

An immutable journal referenced by the same collection HEAD is a viable
next design candidate. It uses the existing ObjectStore primitive rather
than a new coordinator. A feature still needs:

- Stable principal/scope/collection/operation/generation identity and a
  documented payload fingerprint; recheck current authorisation before
  returning any receipt or recovery result.
- Duplicate lookup inside every CAS retry, including concurrent duplicates
  and changed-payload conflicts.
- A minimal original commit acknowledgement, separate from a potentially
  newer read/cache bundle. Define how clients retain operation identities
  and distinguish committed, rejected, expired and unknown outcomes.
- Approved expiry, capacity, admission, key-rotation and garbage-collection
  policies; avoid exposing raw principal identities or payload fingerprints
  to other readers of shared HEAD metadata.
- A supported-writer rollout and rollback policy that does not lose live
  receipts. A header or an ignored metadata version is not a writer fence.
- A concrete recovery workload and accepted storage/read/write budgets.
  Qualify production Node and Worker paths before enabling retries.

Current scope and revoked-user checks exercise existing mutation guards.
They do not qualify receipt namespace isolation or receipt replay after
grant changes. Receipt expiry, production deduplication, mixed-version
rollout and cloud operation costs remain unqualified.

Do not merge a header-only or sidecar-only solution based on this probe.
Keep existing mutation defaults and storage formats unchanged until the
failure semantics and migration design receive separate approval. This
feature would not prevent independent conflicting edits, provide
cross-collection transactions or make external side effects exactly once.

The
[Idempotency-Key draft 09](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html)
was the current [working document](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
when checked on 2 December 2026. It was published on 21 November 2026 and
expires on 25 May 2027. Treat it as work in progress, not an RFC or a claim
of compliance. In particular, a client cannot assume an arbitrary server
will honour an idempotency header.

## Reproduce

Use the checked-in dependency lock and Node compatible with the repository
tools. The qualifying invocation used PowerShell and the existing local
`tsx` loader:

```powershell
npm ci
node --import tsx .\benchmarks\mutation-receipts\run.mjs --output .\benchmarks\mutation-receipts\results\new-run.json
node .\benchmarks\mutation-receipts\render.mjs --input .\benchmarks\mutation-receipts\results\new-run.json --output .\benchmarks\mutation-receipts\new-head-bytes.svg
```

The probe refuses to overwrite output, creates only owned temporary local
stores, binds ephemeral loopback ports and closes its authority processes.
The renderer also refuses overwrite and embeds the raw capture's SHA-256.
Reusing either output path is an expected nonzero-exit preservation check.

No live cloud, external identity provider, deployed Worker, simultaneous
cross-process LocalObjectStore CAS, container or power-loss qualification
is claimed. No production failure rate or user demand was measured.
