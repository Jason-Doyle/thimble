# Early required-ETag validation

## Decision

Merge-worthiness: 83/100. Defer. Do not merge this candidate from the current
qualification. The threshold is 85/100 and every hard gate is mandatory.
No feature pull request is proposed.

The sole local capture reports all 40 candidate contracts passing, compared
with 24/40 historically. All 16 full measured-work controls and eight
prescribed semantic controls reconcile. However, the frozen independent
verifier rejects the published protocol identity before reaching its replay
stage. The mandatory gate is not passed, regardless of supplemental results.

The verifier compares the entire initial and refined `matrix` objects.
Preparation refinement added the native read-error binding description to
`matrix.capture`, so that whole-object equality rejects it. Only this
descriptive field differs; the cohort, counts, headers, bodies and statuses
are unchanged. This is a qualification-tooling inconsistency, not an
established production regression.

The frozen verifier, protocol, fixtures, source and original capture are not
repaired or overwritten after inspecting the result. No second scored
comparison or scored native invocation is performed. Canonical documentation,
website discovery, package exports and changelog are not promoted to describe
this unqualified candidate.

## Scope and compatibility

| Boundary | Revision |
| --- | --- |
| Historical main, including merged P25 | `6915343baa0f6ac20f3be96f92aae494ee24c6e8` |
| Initial protocol before production edits | `438832b3c3c51949185fb43ce865c7a7c15b28c4` |
| Preparation refinement before freeze/scoring | `bae41664f3e25552cc855b2f75da855b067d420a` |
| Frozen implementation, fixtures, collector, verifier and tests | `4892b86c46d808d8eb6b0c8602b7af677f495260` |

Only `src/browser/remote-reader.ts` changes in production. The candidate
checks the existing required nonempty ETag before `arrayBuffer()` and reuses
the existing best-effort cancellation helper when that metadata is absent
or empty. JSON reads inherit the byte-reader behaviour.

Missing metadata takes precedence over a later or already errored body.
The existing missing-ETag error is returned without the body-completion
dependency. A valid ETag is captured when the successful Response is handled;
custom fetch implementations cannot supply or replace it during later body
delivery. These are intentional compatibility changes, not additional
validator syntax rules.

Stable valid headers, weak validators and quoted-empty opaque tags retain
their acceptance. Status-first 304/404/error policy, request construction,
valid-header body errors, bundle behaviour, values, byte accounting, public
APIs/options and storage/encryption formats are unchanged.
Two directly dependent live P25 assertions are updated. Archived P25
protocol/fixtures/verifier/data and parked P24/P22/P19/P7 remain unchanged.

Cancellation is not awaited. Existing rejected/pending/synchronous-failure
and locked-stream limitations remain. This is no new HTTP/CORS preflight,
retry, deadline, body-size limit, authorisation policy or completed-cleanup
guarantee.

## Method and evidence

The [prospective protocol](protocol.json) fixes 40 cases per arm:
24 successful-status cases across byte/JSON readers, absent/empty/strong/weak
ETags and closed/gated/errored bodies; twelve unchanged 304/404/503 status
cases; and four null-body invalid-metadata cases.

Native Response/Headers/ReadableStream instances and receiver-sensitive
injected fetch record ordered header/body/cancellation events, request
arguments, exact payloads, outcomes, errors, gate checkpoints and phase costs.
Gated bodies deliver no payload or EOF until explicit driver release.
No elapsed time is scored.

The sole scored comparison ran from detached frozen source, from
07:07:34.374Z to 07:07:42.515Z on 5 December 2026. Environment: Windows x64
10.0.26300, Node 22.22.2, bundled Undici 6.24.1, TypeScript 5.9.3,
esbuild 0.28.2 and Playwright 1.63.0. Timestamps are provenance, not latency
samples.

| Artifact | Contents |
| --- | --- |
| [Original local capture](results/local-2026-12-05.json) | All 80 original observations, 177 input identities and complete historical/candidate API and fixture graphs |
| [Per-trial CSV](results/local-2026-12-05-trials.csv) | Every contract, checkpoint and measured phase cost |
| [Desired-contract graph](results/local-2026-12-05-success.svg) | Byte and JSON reader cases |
| [Invalid-metadata read-start graph](results/local-2026-12-05-reads.svg) | Explicit arrayBuffer starts, not downloaded/allocated byte measurements |
| [Diagnostic bundle](results/diagnostic-2026-12-05.json) | Exact identity mismatch, supplemental Node reconciliation and original candidate-only native preparation/standard-API diagnostics |
| [Qualification manifest](results/qualification-2026-12-05.json) | Frozen/artifact/original-log identities, passing local checks and failed/unproven gates |

## Local results

These are collector and supplemental diagnostic results. They are not a
passing result from the frozen verifier's command-line entry point.

| Reader | Historical desired contracts | Candidate desired contracts | Historical/candidate invalid-metadata read starts |
| --- | ---: | ---: | ---: |
| Bytes | 12/20 | 20/20 | 8/0 |
| JSON | 12/20 | 20/20 | 8/0 |
| Total | 24/40 | 40/40 | 16/0 |

![Controlled early-ETag contracts](results/local-2026-12-05-success.svg)

All sixteen missing/empty-header targets avoid a body-method call in the
candidate. Four gated targets settle before delivery instead of remaining
dependent on the driver. Four errored-body targets intentionally return the
metadata error instead of the native body-read error.

The sixteen complete measured-work controls comprise twelve status-first
cases and four closed valid-header successes. Work multisets and observable
values match; lookup/read order intentionally differs and is checked
separately. Four valid-header gated cases move the lookup earlier while
retaining the body dependency and total lookup count. Four valid-header
errored cases retain the body error while adding one lookup each. These
eight semantic controls are not claimed as unchanged full-work controls.

![Invalid-metadata arrayBuffer starts](results/local-2026-12-05-reads.svg)

### Complete measured work

Values are historical/candidate. Counts include all 40 cases per arm.
The independent native-error calibration is driver work outside source
counters. Deliveries count driver gate decisions, including cancelled
deliveries; they are not network transfers.

| Phase | Fetches | Header gets | Array-buffer starts | Cancels | Underlying hooks | Deliveries | Events |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Setup | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 80/80 |
| Exercise | 40/40 | 16/32 | 28/12 | 8/20 | 8/16 | 0/0 | 132/156 |
| Delivery | 0/0 | 8/0 | 0/0 | 0/0 | 0/0 | 8/8 | 40/20 |
| Cleanup | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| All | 40/40 | 24/32 | 28/12 | 8/20 | 8/16 | 8/8 | 252/256 |

The candidate removes sixteen arrayBuffer starts and adds eight header
lookups, twelve cancellation requests and eight underlying cancellation
hooks. Lookup work also moves between phases. None of these counts proves
a change in physical memory, CPU, throughput, latency, TCP behaviour,
provider effects or production incidence.

## Failed frozen verification

The frozen verifier stops at `verify.mjs:138` while comparing the initial
and refined `matrix` objects. The sole changed field is `capture`, which
adds this preparation disclosure:

```text
Errored-body rows separately retain an independent unwrapped native
Response.arrayBuffer rejection binding.
```

The literal matrix hashes therefore differ, even though all workload
selection fields match. The [diagnostic bundle](results/diagnostic-2026-12-05.json)
retains both field values and the original rejection.

Read-only supplemental diagnostics verify 177 frozen input identities,
rebuild both 19-module API graphs and the one-module fixture, exactly replay
all 80 Node observations, reconcile sixteen full-work/eight semantic control
pairs, check all 3,920 CSV data cells and eight graph bars, and confirm the
four declared error-precedence changes. All 40 complete built-entrypoint
observations also match.

Those diagnostics do not replace the frozen verifier or waive its rejected
gate. The collector's `complete: true` means its own row/control gates
completed, not that the whole qualification passed.

## Preparation and unproven native gate

Preparation passes 59 focused and 1,084 related cases in 28 files. Exact
historical substitution passes 15 and fails 44 new-ordering expectations.
The historical focused failures include intended lookup-order changes even
where functional compatibility is preserved; they are not a count of failed
application reads.

Repository, Studio, Worker and explicit fixture/native types, package build
and isolated packed-consumer/browser-isolation checks pass. An initial
nullable-result type diagnostic was corrected before freeze and retained.

The first candidate-only native preparation exposed different standard-API
body-read rejection bindings. A separate unwrapped Response probe reproduces
them: Node/WebKit preserve `Error: body-read-failed`, Chromium wraps it as
`TypeError: Failed to fetch`, and Firefox as `AbortError`. Firefox can also
settle that rejection after the initial task drains.

The published preparation refinement independently calibrates that binding,
retains exact raw errors, canonicalises only matching read-error bindings
for cross-runtime correspondence, and awaits non-gated responses before
their checkpoint. It changes no production error handling. Candidate-only
preparation then passes forty cases per engine with the prescribed
correspondence. Original failure logs, independent probe observations and
the complete second preparation are retained in the diagnostic bundle and
original-log identities.

There are zero scored native invocations or observations. The planned
120 paired tests, 240 observations, 48 full-work controls and 24 semantic
controls are not qualified. Candidate-only preparation is not a substitute.
No feature PR or exact-publication-head CI/CodeQL result is claimed.
Main's own CI/CodeQL remain successful at the unchanged baseline.

## Score and reconsideration

| Component | Score | Basis |
| --- | ---: | --- |
| Correctness and fit | 37/40 | Controlled missing-metadata dependency removed; no production-effect evidence |
| Compatibility and work | 22/25 | Declared error precedence/capture timing and added lookups; controls and costs reconcile locally |
| Reproduction | 10/20 | Complete originals and supplemental Node reconciliation; frozen verifier rejects and scored native evidence is absent |
| Simplicity | 14/15 | One production module, existing guard/helper and directly dependent assertions |
| Total | 83/100 | Below 85; mandatory qualification gates remain unmet |

Reconsideration needs separately approved prospective qualification with a
consistent identity guard. Do not repair this frozen verifier after inspecting
its result, overwrite originals or reinterpret supplemental diagnostics as
passing the rejected gate.

## Reproduction and sources

Use the frozen source and existing lockfile/dependencies. This command must
reproduce the preserved rejection:

```powershell
npx --no-install tsx benchmarks\early-etag-validation\verify.mjs benchmarks\early-etag-validation\results\local-2026-12-05.json
```

The diagnostic bundle embeds the read-only supplemental script and original
preparation records. Its results are explicitly diagnostic and cannot
qualify this frozen attempt.

- [MDN handling a fetch response](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch#handling_the_response),
  checked 5 December 2026: status/headers are available before body completion.
- [MDN Response.arrayBuffer](https://developer.mozilla.org/en-US/docs/Web/API/Response/arrayBuffer),
  checked 5 December 2026: the method reads the stream to completion.
- [MDN ReadableStream.cancel](https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/cancel),
  checked 5 December 2026: cancellation discards queued data and returns a
  promise, with locked/rejected/pending cleanup limitations.

These references motivate metadata-first handling. They do not establish a
ThimbleDB performance or resource-release benefit.
