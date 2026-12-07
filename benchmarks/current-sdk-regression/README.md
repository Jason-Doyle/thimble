# Current-checkout immutable-fill regression coverage

Date: 7 December 2026 UTC.

Merge-worthiness: 93/100, conditional on full normal publication-head Linux
CI and CodeQL. Local, native and pre-freeze shallow-checkout preparation pass.
This is a test-only change, with no production, public API, package,
dependency, runtime or workflow change.

The ordinary immutable-fill browser suite now imports the current
`/src/index.ts` instead of replaying saved P20 SDK executable strings.
It shares strict work, caller/result/error and cleanup assertions with the
current-source Node suite. The browser case count remains unchanged;
each case exercises one current implementation rather than two saved ones.

## Why change the target

At baseline main `43255db`, five of the nineteen saved qualified-P20 project
module hashes differ from current source: browser cache, client, remote
reader and both engines. The old browser suite executes the saved strings,
so those current versions are not its target. This identifies source
provenance, not branch coverage or missing coverage elsewhere in the project.
The existing Node suite already imports current source.

Archived P20 fixture, protocol, verifier, raw data, executable bytes and
original qualification remain unchanged. P29 stays parked at `4174201`
and P28 at `e6cf6be`, both retaining their 83/100 outcomes. P26/P24/P22/P19/P7
also remain unchanged. P30 does not repair or requalify a parked experiment
or establish the original WebKit scheduling cause.

## Prospective protocol and preparation

The [protocol](protocol.json) was published at
[`e4c8382`](https://github.com/Jason-Doyle/thimble/commit/e4c83829410fe6d211db2e10e9bdc81a3899eef2)
before test edits. Baseline main is
[`43255db`](https://github.com/Jason-Doyle/thimble/commit/43255db4bd0db64744ab86f99bea9f87a3e24632),
whose own CI and CodeQL passed.

The explicitly non-frozen preparation snapshot
[`488353a`](https://github.com/Jason-Doyle/thimble/commit/488353adefbae208e09a5d51dc1cdf404d5a92f5)
was validated in an isolated depth-one checkout before any source freeze.
All 58 affected ordinary Node tests and all 144 cases of the exact changed
browser file pass there, across three engines, without history fetches,
dependency installation, retries or skips.

The baseline and both archived P20 commits are absent in that checkout.
Installed dependencies are reused through an owned junction. The ordinary
Node import graph contains 23 project modules, including nineteen current
SDK modules, with only the test framework external. It includes no saved
SDK asset, qualification verifier or history loader.
All 34 validated ordinary/source/configuration identities remain unchanged
at the final freeze. The [original shallow preparation proof](results/shallow-2026-12-07.json)
is separate from scored results.

Frozen source
[`6c3eda5`](https://github.com/Jason-Doyle/thimble/commit/6c3eda5979dba31fb1aa9459adfcb2c180032e82)
was published before one scored local capture and one scored native
invocation. The authoritative protocol, independent cohort, replay,
native-parser and derivative-format guards ran before freezing. An initial
staged scope matcher also matched the transport sentinel's word `retained`;
it was narrowed to the archived-loader expression before freeze. That
diagnostic and the passing guard are retained.

## Original evidence

The [local JSON](results/local-2026-12-07.json) and
[native JSON](results/native-2026-12-07.json) are the scored source of truth.
The [per-oracle CSV](results/local-2026-12-07-trials.csv), graphs and
[qualification manifest](results/qualification-2026-12-07.json) retain
source, current-SDK, preparation and original-log identities.
No frozen input was repaired and no scored capture was repeated.

The unchanged fixture supplies eight recipes, three read paths
(snapshot/trie/covering-index), two/eight callers, multibyte data and one
declared ordering. Its explicit gates and metadata clock remain unchanged.
Native qualification imports the actual changed ordinary browser test file.
Only localhost asset routing substitutes a bundle built from the current
checked-out SDK and the unchanged fixture for normal Vite source URLs.
There is no server, real network or default data-clearing e2e helper.

## Assertion results

Both assertion implementations consume identical observations.
The comparator is the old browser's qualified-product common/exact-work
assertions, not the complete historical test or an archived campaign replay.

| Input category | Inputs | Legacy qualified browser correct | Current shared correct |
| --- | --- | --- | --- |
| Actual current-SDK observations | 48 | 48 | 48 |
| Labelled synthetic faults | 6 | 2 | 6 |
| Total | 54 | 50 | 54 |

![Current assertion accuracy](results/local-2026-12-07-decisions.svg)

| Synthetic observation fault | Legacy rejected | Current shared rejected |
| --- | --- | --- |
| Wrong document | No | Yes |
| Wrong index plan | No | Yes |
| Fulfilled logout caller | No | Yes |
| Publication during logout | Yes | Yes |
| Missing caller | No | Yes |
| Extra remote request | Yes | Yes |

These are deliberately mutated observation objects, not product executions
or evidence of production defects. Forty-eight complete accepted controls
retain the same full observation, ledger and successful assertion outcome.
The two already-rejected count faults preserve rejection decision only;
diagnostic text and CPU work are not treated as controls.

The shared assertion requires every unique caller, owner and round.
Successful values and covering-index plans must match fixture data. Logout
must reject every caller with the logout error; the deliberate remote
failure must reject initial callers with 503 and permit only the declared
retry. Common fatal, cleanup, input and ownership checks remain.
Work counts are strict, including exactly one remote read and zero completed
publications/persistent sets for logout. No bound is widened.

## Recorded current-SDK interfaces

| Recipe | Actual Node cases | Remote requests | Completed publications | Persistent sets |
| --- | --- | --- | --- | --- |
| publication-gap | 6 | 6 | 6 | 6 |
| remote-overlap | 6 | 6 | 6 | 6 |
| sequential-cold | 6 | 30 | 30 | 30 |
| warm-hit | 6 | 0 | 0 | 0 |
| different-keys | 6 | 30 | 30 | 30 |
| different-clients | 6 | 30 | 30 | 30 |
| remote-failure-retry | 6 | 12 | 6 | 6 |
| logout-during-fill | 6 | 6 | 0 | 0 |
| Total | 48 | 120 | 108 | 108 |

![Current exercise interfaces](results/local-2026-12-07-work.svg)

The 48 actual Node cases record 246 caller outcomes. Synthetic faults are
excluded from interface totals. These are controlled helper-interface counts,
not work saved by P30 or a saved/current SDK performance comparison.

## Native observations

| Engine | Current-source cases | Caller outcomes | Remote requests | Completed publications |
| --- | --- | --- | --- | --- |
| Chromium 153.0.8010.12 | 48 | 246 | 120 | 108 |
| Firefox 155.0 | 48 | 246 | 120 | 108 |
| Windows WebKit 26.6 | 48 | 246 | 120 | 108 |
| Total | 144 | 738 | 360 | 324 |

All 144 tests pass with three workers, zero retries, skips and flakes.
Each observation uses native Web Locks and retains source/fixture/contract
hashes, the current SDK's nineteen project module identities and requested
source URLs. All requests select the current SDK, never a saved executable.
JSON is encoded inside `page.evaluate`, parsed once, and preserves an own
`__proto__` JSON-data sentinel. Date, clone and lock globals are restored.
Windows WebKit is not a Safari qualification.

The frozen independent entry point reconciles all 181 source inputs,
current SDK/driver/import graphs, all 48 exact Node replays with only global
event/clone interleaving removed, six exact mutations and 108 oracle rows.
It checks every persistent/remote result and lock lifecycle, complete clone
input/output pairs, all 2,052 CSV data cells, twenty SVG bars/labels/geometry
and every original native observation/provenance attachment.

## Validation and limits

The affected Node suite passes 58 cases, retaining four pre-existing
policy/authorisation cases. The legacy browser-assertion substitution passes
54 and fails the four newly rejected semantic faults. Related regressions
pass 574 cases in thirteen files with no skips. Repository, Studio, Worker
and explicit experiment types pass.

Normal exact-publication-head Linux CI and CodeQL remain mandatory,
including the full browser/site/build/package/container/Kubernetes checks.
The local Node runtime remains 22.22.2; the supported site build is required
through normal CI without a shared runtime upgrade.

This improves the regression target and assertion sensitivity, not database
behaviour. Nineteen module identities are not a branch-coverage measure.
The controlled fixture uses memory and recording persistent delegates;
it establishes no real IndexedDB, encryption, cloud or storage performance.
CPU, allocations, heap, GC, latency, throughput, production incidence and
future CI flakiness are unmeasured.

## Score and rejection criteria

| Component | Score | Basis |
| --- | --- | --- |
| Correctness and fit | 37/40 | Current SDK is exercised with strict work and complete outcomes; no production fix is claimed. |
| Compatibility and work | 24/25 | No runtime or archived changes; existing policy/auth tests and strict qualified counts remain. |
| Reproduction | 19/20 | Shallow validation before freeze, exact identities/replays and three native engines; normal Linux CI still mandatory. |
| Simplicity | 13/15 | A shared pure assertion and current-source imports, with isolated qualification tooling. |
| Total | 93/100 | Above the 85 threshold only if all required publication-head checks pass. |

Reject promotion if shallow loading, source/target provenance, any declared
contract/control/fault, original identity, native cohort or required normal
CI check fails. Do not fetch history, weaken expectations, tune the cohort,
repair a frozen input or recapture to obtain a pass.

## Reproduce

From a publication checkout with frozen source available:

```powershell
npm ci
node --import tsx benchmarks\current-sdk-regression\verify.mjs benchmarks\current-sdk-regression\results\local-2026-12-07.json benchmarks\current-sdk-regression\results\native-2026-12-07.json
npx vitest run tests\browser-immutable-fills.test.ts
npx tsc -p benchmarks\current-sdk-regression\tsconfig.json --noEmit
```

Qualification-only Git audits require source history; ordinary tests do not.
Separate captures require a clean isolated detached checkout of frozen
`6c3eda5979dba31fb1aa9459adfcb2c180032e82`, new filenames and an explicit
preparation proof. Never overwrite the original artifacts.

## Industry references

- [Playwright behavioural testing](https://playwright.dev/docs/best-practices#test-user-visible-behavior)
  and [test isolation](https://playwright.dev/docs/best-practices#make-tests-as-isolated-as-possible).
- [actions/checkout v5](https://raw.githubusercontent.com/actions/checkout/v5/README.md)
  documents the single-commit default.

These references were checked on 7 December 2026. They support testing the
current implementation with isolated state and history-independent ordinary
fixtures; they do not prove a specific WebKit cause or performance benefit.
