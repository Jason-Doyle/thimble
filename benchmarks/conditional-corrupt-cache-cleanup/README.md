# Conditional cleanup after failed cache decryption

Date: 3 December 2026 (UTC).

Recommendation: merge the conditional-cleanup change after normal CI and
review. Score: 92/100 against the prospective 85/100 threshold.

A failed persistent-cache read must not delete a changed row committed while
its decryption was pending. The candidate compares the current row with the
failed snapshot before deleting it. An unchanged corrupt row is still removed.
Successful reads, ordinary misses and public `delete` retain their existing
work and behaviour.

## Motivation and scope

The merged baseline unconditionally deletes a key after decryption fails.
An older corrupt snapshot can therefore remove a newer valid replacement,
including one committed by a peer adapter. Existing tiered read invalidation
can return the newer memory value while this stale cleanup removes its
persistent copy. Mutation ordering within a tiered instance does not cover
cleanup performed inside a persistent read.

Only [`src/browser/cache.ts`](https://github.com/Jason-Doyle/thimble/blob/7f9d98193a61483a2f4372e0250f6633c8869ac7/src/browser/cache.ts)
changes in production: 57 insertions and one deletion.

For an eligible failed snapshot, one `objects` readwrite transaction looks
up the same scoped key and compares all known metadata: `key`, `etag`,
`cachedAt`, `checkedAt`, `immutable`, `namespace` and `cacheKey`. It also
compares IV and ciphertext bytes, including binary views. The lookup success
handler issues any matching delete synchronously, without an intervening
await. The read waits for transaction completion. Cleanup resolves the
adapter's current database connection, preserving close/reopen behaviour
when the original read connection closed during decryption.

[MDN's transaction guidance](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction)
describes transaction activity and scheduling. A lookup and later independent
delete would leave another replacement window. The
[`IDBFactory.cmp` documentation](https://developer.mozilla.org/en-US/docs/Web/API/IDBFactory/cmp)
describes IndexedDB key comparison, not arbitrary object equality. The
implementation restricts it to binary values and conservatively preserves
an incomparable current payload.

Eligibility requires the exact concrete built-in class, its original public
delete method and binary IV/ciphertext in the original snapshot. Subclasses,
instance or prototype delete overrides, and non-binary original crypto fields
retain delegated unconditional cleanup. These compatibility exceptions remain
unprotected against replacement races.

There is no new public option, dependency, retry, queue, timeout, stored
generation field, database version or format. Device-key lifecycle, namespace
encoding, budgets, quota counters, tiered invalidation, mutation ordering and
failure policies are unchanged.

## Prospective method and retained captures

The [protocol](protocol.json) was published at
[`3a8b92fe0ee7ee9f04fd60af3dea4e96b2534afd`](https://github.com/Jason-Doyle/thimble/commit/3a8b92fe0ee7ee9f04fd60af3dea4e96b2534afd)
before production edits. It fixes 16 recipes, two policies, bounded/unbounded
adapters, HEAD/immutable-branch shapes and three replicates: 384 trials per arm.
Memory and bounded persistence use 64 entries and 1 MiB.

The baseline is the complete cache module from merged main
`09aa634a235bba3c6e06fda9dbe47de962b7237a`, transpiled without runtime
imports. Both arms share the same fixtures, unchanged memory implementation
and locked dependencies. Each trial uses a fresh uniquely named database,
real WebCrypto and fake IndexedDB. Arm order alternates by every dimension.
Decryption is held before its genuine outcome, the intervening action commits,
and readers are released newest first.

Branch values and ETags remain immutable. Those trials change metadata,
presence or encryption, rather than inventing changing branch content.
An unrelated same-namespace row and the same logical key in another similar
namespace check cleanup scope. Device-key observations contain names only,
not key material.

Source and collector were first pushed at
`3341bde9d4f41d9091bdccd2643556e1dc2db603`. The first detached capture
reproduced the expected state outcomes, but independent replay rejected its
measurement: the initial cache-miss read ran during the inspection phase and
was absent from all 48 corresponding work ledgers. The collector's original
equality-only control passed because both arms omitted the same request.
Its `complete: true` field is therefore insufficient qualification.

An absolute ordinary-read assertion reproduced both bounded/unbounded
omissions. The corrected harness waits for the initial miss before changing
phase; the collector additionally requires exactly one readonly transaction
and one object lookup in each ordinary-read control. An expectation marker
was also renamed from `retainedUnreadableCurrent` to
`expectedUnreadableCurrent` to distinguish a recipe expectation from observed
retention. Production code, prospective rules and dimensions did not change.

The corrected source and collector were pushed at
`10539d1d4d87e55aecfa44afdfb17a6a3a0e9a38` before a second detached
capture under a new filename. Its corrected ledger passes independent replay,
but that source was subsequently superseded by a compatibility correction.

An additional focused case found that reusing the original read connection
could fail if the adapter closed and reopened while decryption was pending.
Before correction, it recorded one persistent error and disabled persistence.
The helper now resolves the current connection before its conditional
transaction, as public deletion already does. The focused case and 12 added
native close/reopen controls pass. Protocol and matrix dimensions did not
change.

Final source was pushed at
`7f9d98193a61483a2f4372e0250f6633c8869ac7` before a third detached
capture. All 79 inventoried inputs matched committed blobs and remained
unchanged in each capture. All three raw captures, CSV files and graphs remain
retained without overwrite. The final current-connection capture qualifies
the production revision assessed here.

Raw rows retain encrypted binary identity, known metadata, all before/after
states, expected states, pending and cold returns, memory traces and digests,
copy counts, metrics, transaction/request events, crypto outcomes and pair
gates. Independently encrypted bytes differ between arms; pair gates compare
logical shapes/actions, while each row's exact bytes determine its own
retention decision. All gates across the 384 corrected pairs passed.

The five-minute deadline and 50,000-object-request cap are diagnostic limits.
The corrected matrix recorded 3,456 object requests including cold
verification. This controlled experiment has no network and makes no latency,
throughput, heap, allocation-size or production corruption-frequency claim.
Actual browser IndexedDB is qualified separately.

## Results

All 192 protected baseline trials lose a changed row. The candidate preserves
all 192, with 384/384 qualifying outcomes overall. Immediate memory, pending
returns and action metrics match expectations in both arms.

Cold-result correctness is separate: 264/384 baseline versus 384/384 candidate.
Of the 192 retention failures, 120 concern usable replacements. The other
72 concern changed but still corrupt rows; their declared cold result is a
miss in both arms. Preserving those rows follows the snapshot rule, without
claiming to repair them.

Each recipe has 24 trials per arm.

| Recipe | Baseline qualified | Candidate qualified | Baseline cold | Candidate cold |
| --- | ---: | ---: | ---: | ---: |
| replaced-set | 0/24 | 24/24 | 0/24 | 24/24 |
| same-metadata-replacement | 0/24 | 24/24 | 0/24 | 24/24 |
| new-iv-same-ciphertext | 0/24 | 24/24 | 24/24 | 24/24 |
| same-iv-new-ciphertext | 0/24 | 24/24 | 24/24 | 24/24 |
| metadata-only-change | 0/24 | 24/24 | 24/24 | 24/24 |
| destroy-recreate | 0/24 | 24/24 | 0/24 | 24/24 |
| peer-replacement | 0/24 | 24/24 | 0/24 | 24/24 |
| two-failed-readers | 0/24 | 24/24 | 0/24 | 24/24 |
| unchanged-corrupt | 24/24 | 24/24 | 24/24 | 24/24 |
| already-deleted | 24/24 | 24/24 | 24/24 | 24/24 |
| cleared | 24/24 | 24/24 | 24/24 | 24/24 |
| destroyed | 24/24 | 24/24 | 24/24 | 24/24 |
| subclass-delete-control | 24/24 | 24/24 | 24/24 | 24/24 |
| malformed-binary-control | 24/24 | 24/24 | 24/24 | 24/24 |
| successful-read | 24/24 | 24/24 | 24/24 | 24/24 |
| cache-miss | 24/24 | 24/24 | 24/24 | 24/24 |
| Total | 192/384 | 384/384 | 264/384 | 384/384 |

![Qualified snapshot, cleanup and cold outcomes](results/local-2026-12-03-connection-outcomes.svg)

Passing the 48 legacy-exception trials demonstrates delegated compatibility,
not race protection. Their newer rows are still deleted, and their declared
cold result remains a miss. The graph shows controlled qualified outcomes,
not production failure rates.

| Work-phase counter, per arm | Baseline | Candidate |
| --- | ---: | ---: |
| Readonly transactions | 456 | 456 |
| Readwrite transactions | 648 | 648 |
| Object lookups | 408 | 720 |
| Object puts | 168 | 168 |
| Object deletes | 528 | 240 |
| Namespace scans/cursors | 156 | 156 |
| Device-key requests | 120 | 120 |
| Binary key comparisons | 0 | 144 |
| Encryptions | 168 | 168 |
| Decryptions | 384 | 384 |
| Failed decryptions | 360 | 360 |
| Object requests | 1,260 | 1,284 |
| Memory get | 648 | 648 |
| Memory set | 168 | 168 |
| Memory delete, including set replacement | 192 | 192 |
| Memory clear | 72 | 72 |
| Successful memory-tier clones | 336 | 336 |
| Logical clone-input JSON bytes | 50,232 | 50,232 |
| Observed persistent errors | 0 | 0 |

The candidate adds 312 object lookups, one for each eligible failed read,
inside existing cleanup transactions. It skips 288 obsolete or absent-row
deletes. Net work-phase object requests increase by 24; that aggregate does
not imply lower cost. Comparisons short-circuit on differing metadata or IVs.
The 360 failure outcomes include 24 deliberate malformed-IV `TypeError`
controls; the remaining 336 are genuine authentication `OperationError`s.

Every pair has identical action memory traces, sequence digests, copy work,
metrics, encryption/decryption work, transaction plans and non-cleanup
requests. Ordinary successes and misses each retain exactly one readonly
transaction and object lookup. These clone counters cover successful
memory-tier `structuredClone` calls only. Fake-store, fixture and inspection
copies are excluded; the new IndexedDB result copy is a real additional cost.
Logical JSON bytes are not physical allocation sizes.

| Cold-verification counter, per arm | Baseline | Candidate |
| --- | ---: | ---: |
| Readonly transactions | 384 | 384 |
| Readwrite transactions | 0 | 72 |
| Object lookups | 384 | 456 |
| Object deletes | 0 | 72 |
| Binary key comparisons | 0 | 144 |
| Decryptions | 24 | 216 |
| Failed decryptions | 0 | 72 |
| Successful memory-tier clones | 24 | 144 |
| Object requests | 384 | 528 |
| Work plus verification object requests | 1,644 | 1,812 |

Verification work intentionally differs. The candidate cold-decrypts the
120 additional usable replacements, plus the 72 retained changed corrupt
rows. Those corrupt rows fail their own later read and are then removed as
matching snapshots. The 24 ordinary successful-read controls remain readable
in both arms.

## Qualification and retained attempts

| Check | Observation |
| --- | --- |
| Initial exact historical-cache suite before production edits | 19 passed, 21 expected failures, 40 total |
| Expanded exact historical-cache suite | 19 passed, 22 expected failures, 41 total |
| New absolute miss-ledger assertion before its harness fix | Both selected cases failed; 39 unrelated cases skipped |
| Close/reopen assertion before its production fix | Selected case failed; 41 unrelated cases skipped |
| Final exact historical-cache suite | 19 passed, 23 expected failures, 42 total |
| Final candidate focused suite and existing controls | 42 plus 312 passed; 354 total |
| Native qualification, earlier two attempts | 54 passed each time; 18 per engine; no failures, skips or flaky cases |
| Native declaration attempt | No tests executed; two duplicate policy titles corrected |
| Final native qualification | 66 passed; 22 per engine; no failures, skips or flaky cases |
| Root, Studio, Worker, collector and native-spec types | Passed |
| Package build, isolated consumer and export verification | Passed |

The additional focused cases check an incomparable changed current payload,
as required by the published protocol, and connection reopening during
decryption. The ordinary-read assertions strengthen existing controls without
changing their count. All 14 runner reports remain retained locally with exact
digests in the [qualification observations](results/qualification-2026-12-03.json).
All three comparative captures remain public. The intermediate native
declaration error came from new titles omitting policy; policy-qualified
titles and policy arguments were corrected before the final native run.
The first native type-check command
omitted `DOM.Iterable`; correcting that command, without a source change,
resolved its library-definition error. All type attempts remain retained.

The original native qualification covers eight selected recipes under both
policies in Chromium, Firefox and WebKit: 48 encrypted race/control cases. Six additional
cases queue a peer replacement directly from the cleanup lookup success
event. They require lookup and delete in the same readwrite transaction and
verify that the queued replacement survives. The two earlier passing runs
each cover 27 bounded and 27 unbounded cases. The final run adds 12 connection
close/reopen controls across both policies, both budgets and all three
engines: 66 total, with 33 bounded and 33 unbounded. All use HEAD entries.

Focused cases additionally cover sliced IV/ciphertext views, same metadata,
changed IV/ciphertext, a special Unicode key, an incomparable current payload,
subclass/instance/prototype delete hooks, malformed originals, connection
close/reopen and cleanup transaction abort. Abort retains the existing
memory-only fallback and one persistent error. The 312 existing controls include mutation ordering,
invalidation, budgets, namespace isolation, ownership, client, connection and
publication behaviour.

Observations used the unchanged shared Windows x64 host and Node 22.22.2.
Native versions were Chromium 153.0.8010.12, Firefox 155.0 and Playwright WebKit
26.6. Windows WebKit does not qualify Safari on Apple hardware. Helpers
stopped; only their timestamp-matched generated keys and empty directories
were removed. No provider campaign, infrastructure change or runtime upgrade
ran. Normal exact-head CI must also qualify the supported-Node website and
full repository before merge.

## Costs, limitations and rejection criteria

An eligible failed read adds a full stored-row lookup and storage-result
copy, metadata checks, binary comparison and transient retention of both
snapshots. The readwrite transaction can hold the shared object-store lock for
longer; other namespaces can wait even though their rows are not changed.
Large corrupt entries and frequent failures require representative device
measurements. The resident-cache budget does not account for these temporary
results. No CPU, physical heap or lock-duration saving is established.

This protects one cleanup decision against a changed committed row. The
failed persistent read still returns a miss; existing tiered invalidation can
instead return current eligible memory. There is no retry to fetch a
replacement. Peer reads can still miss a newer row, and another instance can
write again after cleanup. This provides neither cross-instance mutation
ordering, read linearizability nor durable logout.

Subclasses, overridden delete methods and non-binary original crypto fields
retain their old unconditional cleanup. Arbitrarily damaged metadata is
outside the schema-shaped comparison guarantee. A changed corrupt row can
fail and be removed by its own subsequent read. The change does not prevent
corruption or establish its production frequency.

Reject this change if an integration requires protection for the legacy
exceptions, arbitrary-record repair, coordinated cross-instance consistency,
or zero additional failure-path lookup/comparison cost. Large or frequently
corrupt workloads need separate qualification. Public deletion and whole-cache
cleanup remain unconditional according to their existing contracts.

## Assessment

The score is an engineering judgement against the prospective weights,
not a measured probability of correctness.

| Criterion | Score | Basis |
| --- | ---: | --- |
| Cleanup correctness | 38/40 | All 192 protected retention failures fixed; 120 usable cold outcomes recovered; unchanged corrupt cleanup and native queued-writer atomicity qualified. Protection is limited to eligible schema-shaped snapshots. |
| Compatibility and failure isolation | 24/25 | Immediate memory, pending returns, ordinary-read work, hooks, connection reopening, counters and abort fallback preserved. Legacy races remain explicitly unprotected. |
| Reproducible evidence | 18/20 | Prospective protocol, exact historical module, pushed detached captures, independent state/event replay and three engines. Initial ledger omission is retained and corrected; shared-host synthetic observations have limited external validity. |
| Scope and simplicity | 12/15 | One production file; no public option, schema or queue. Original-method identity checks, binary comparison and additional failure-path result/lock costs remain. |
| Total | 92/100 | Above 85/100; all hard gates, including normal exact-head CI, remain required. |

## Evidence and reproduction

- [Prospective protocol](protocol.json)
- [Qualified current-connection raw matrix](results/local-2026-12-03-connection.json)
- [Qualified per-trial CSV](results/local-2026-12-03-connection-trials.csv)
- [Qualified outcome graph](results/local-2026-12-03-connection-outcomes.svg)
- [Superseded ledger-corrected raw matrix](results/local-2026-12-03-corrected.json)
- [Superseded per-trial CSV](results/local-2026-12-03-corrected-trials.csv)
- [Superseded outcome graph](results/local-2026-12-03-corrected-outcomes.svg)
- [Initial non-qualifying raw matrix](results/local-2026-12-03.json)
- [Initial per-trial CSV](results/local-2026-12-03-trials.csv)
- [Initial outcome graph](results/local-2026-12-03-outcomes.svg)
- [Derived local qualification observations](results/qualification-2026-12-03.json)

The qualified raw matrix is 11,557,672 bytes. SHA-256:
`97e22add748dfbbb0f3341f0eebaf7ba0e1f41d439ee853356939d1731c39fe2`.
The superseded ledger-corrected matrix is 11,557,659 bytes. SHA-256:
`e22300b7695cd296d1192967d5049d4954752f06138415d66db955711e4b4cf6`.
The retained first matrix is 11,533,427 bytes. SHA-256:
`3e6665d1f2d502fd15f875bc1cca0b0eeb26a64f64885b4103da926015082ee4`.

Use the final frozen source, locked dependencies and an unused output name:

```powershell
git fetch origin 09aa634a235bba3c6e06fda9dbe47de962b7237a 7f9d98193a61483a2f4372e0250f6633c8869ac7
git switch --detach 7f9d98193a61483a2f4372e0250f6633c8869ac7
npx --no-install tsx benchmarks\conditional-corrupt-cache-cleanup\run.ts --output benchmarks\conditional-corrupt-cache-cleanup\results\reproduction.json
npm test -- tests\browser-cache-corrupt-read.test.ts
npm test -- --config benchmarks\conditional-corrupt-cache-cleanup\baseline-vitest.config.ts
```

The historical suite intentionally exits with 23 failures. The collector
checks committed inputs before and after the matrix and refuses to overwrite
any capture, CSV or graph.

Native qualification uses unused loopback ports 5173, 8787 and 8790:

```powershell
npm run test:e2e -- 'cache-corrupt-read\.spec\.ts'
```

Use a disposable test checkout without pre-existing `.thimble-e2e` data.
The helper creates a development fixture key; remove only owned generated
fixtures after shutdown. Browser cases close and delete their uniquely named
`p15-` IndexedDB databases.
