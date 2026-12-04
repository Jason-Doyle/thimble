# Type-faithful range-index candidates

Date: 4 December 2026.

Decision: defer promotion. Merge-readiness is 83/100 against a threshold of
85, with every hard gate mandatory. The semantic repair works in the
observed cases. The frozen native work-reconciliation gate fails in nine
cases, so this candidate is not proposed for merging.

## Problem and scope

Range-index candidate filtering reused the comparator that sorts persisted
entries across JSON types. Query predicates have narrower semantics:
equality is strict, and ordered predicates require matching number or string
types. Collation-equivalent strings can also be unequal literals.

The browser client checks the candidate count before loading and evaluating
documents. Excess candidates can therefore reject an indexed query whose
actual indexed-predicate matches fit within `maxScanDocuments`. Successful
historical queries still return the correct documents in these fixtures.

The prototype changes only `compareIndexedValue` in
[`src/secondary-index.ts`](../../src/secondary-index.ts): strict equality for
`eq`, followed by a matching number/string type guard for ordered operators.
It preserves the comparator used for entry sorting, encoded pages, index
definitions, planner selection, equality indexes, string collation,
projections, ownership, residual filtering and candidate-based limits.
No migration, option, dependency, infrastructure or shared runtime change
is involved.

The [prospective protocol](protocol.json) was published at
`e038d12a18c08c01c364b122efbfaeeb9282e546` before production edits. Source,
tests, fixtures, collector and verifier were frozen and published at
`ff311daa63bd4b149f77898cd1ab274217ec00a5` before collection. The exact
historical baseline is the merged P18 commit
`257ed4ac0b809aa196e5f3789aafe14b18c2fd7b`.

## Method

One comparative capture covers 20 recipes, three paths (candidate IDs,
full snapshot documents and covering-only projections), two candidate
budgets, ASCII/multibyte payloads and three input permutations. This produces
720 trials per arm, 1,440 rows and 288 predeclared complete-work control
pairs. Execution order alternates between arms; each case uses a fresh
client/cache and a fixed clock.

The raw capture retains the complete executable public-entrypoint graphs
for both exact Git revisions, 19 loaded modules per graph, 80 frozen input
identities, all inputs and expectations, encoded pages, plans, candidate
IDs, results/errors, every observed reader/delegate call and clone event,
and ownership mutation/re-query probes. Independent verification rebuilds
both graphs from Git and replays all 1,440 rows, then checks every CSV cell
and both SVGs.

Native coverage is one invocation with zero retries: eight selected
recipes, all three paths and both budgets, using the multibyte payload and
original permutation. Chromium, Firefox and WebKit each execute 48 cases.
Every original attachment was checked against the published native
observation. No comparative or native recapture followed the results.

## Comparative results

These are complete fixture totals, not production frequencies.

| Metric | Historical | Candidate |
| --- | ---: | ---: |
| Trials | 720 | 720 |
| Exact indexed-predicate candidate sets | 288 | 720 |
| Complete candidate/result/budget contracts | 288 | 720 |
| False-positive ID selections | 1,080 | 0 |
| Missing true candidate IDs | 0 | 0 |
| Browser trials | 480 | 480 |
| Expected document returns | 324 | 468 |
| Legitimate candidate-budget rejections | 12 | 12 |
| Unnecessary candidate-budget rejections | 144 | 0 |
| Wrong or otherwise unexpected browser outcomes | 0 | 0 |

All 720 paired encoded pages and plans are unchanged. All 288 declared
Node complete-work control pairs match exactly, including results, reader
observations, clone events and ownership probes.

Each recipe has 36 trials per arm. The final eight are the predeclared
controls.

| Recipe | Historical exact candidates | Candidate exact candidates |
| --- | ---: | ---: |
| `numeric-gt` | 0/36 | 36/36 |
| `numeric-gte` | 0/36 | 36/36 |
| `numeric-lt` | 0/36 | 36/36 |
| `numeric-lte` | 0/36 | 36/36 |
| `string-gt` | 0/36 | 36/36 |
| `string-gte` | 0/36 | 36/36 |
| `string-lt` | 0/36 | 36/36 |
| `string-lte` | 0/36 | 36/36 |
| `literal-nfc` | 0/36 | 36/36 |
| `literal-nfd` | 0/36 | 36/36 |
| `contradictory-types` | 0/36 | 36/36 |
| `bounded-range` | 0/36 | 36/36 |
| `same-type-numbers` | 36/36 | 36/36 |
| `same-type-strings` | 36/36 | 36/36 |
| `equality-index` | 36/36 | 36/36 |
| `null-eq` | 36/36 | 36/36 |
| `true-eq` | 36/36 | 36/36 |
| `false-eq` | 36/36 | 36/36 |
| `zero-eq` | 36/36 | 36/36 |
| `residual-budget` | 36/36 | 36/36 |

![Exact candidate sets per recipe, 36 trials per arm](results/local-2026-12-04-candidates.svg)

Tight and wide browser budgets each contribute 240 trials per arm.

| Budget/arm | Expected document returns | Legitimate rejections | Unnecessary rejections | Other outcomes |
| --- | ---: | ---: | ---: | ---: |
| Tight historical | 84 | 12 | 144 | 0 |
| Tight candidate | 228 | 12 | 0 | 0 |
| Wide historical | 240 | 0 | 0 | 0 |
| Wide candidate | 240 | 0 | 0 | 0 |

![Browser outcomes by budget and arm](results/local-2026-12-04-outcomes.svg)

The repair removes unnecessary rejection. It does not repair wrong
documents in previously successful browser queries: both arms return the
expected documents there. Narrower, truthful `scannedDocuments` counts are
recorded as work. A result limit or selective residual predicate still
cannot bypass genuine indexed-candidate overflow.

## Recorded work

| Node fixture event | Historical | Candidate | Difference |
| --- | ---: | ---: | ---: |
| Remote reader calls | 1,122 | 1,182 | +60 |
| Persistent delegate calls | 3,192 | 3,012 | -180 |
| Clone attempts/successes | 30,900 | 32,088 | +1,188 |

These totals include complete fixture executions and ownership re-queries.
The candidate completes 144 browser cases that the historical arm rejected,
so aggregate extra reads/clones cannot be interpreted as per-query overhead.
No latency, throughput, CPU, production incidence or general performance
claim is supported by this experiment.

## Native gate failure

The Playwright invocation passes all 144 semantic assertions without
retries, flakes or skips. Supplementary post-capture analysis confirms that
all native non-work fields match the independently verified candidate rows:
inputs, encoded pages, plans, candidate IDs, results/errors, truthful
reported scan work and ownership/input-preservation probes.

The frozen verifier additionally requires complete native observations to
match their fixed-clock Node candidate rows. That requirement fails:

| Engine/version | Semantic/state matches | Exact full observations | Extra remote calls | Delegate-call difference | Clone-count difference |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium 153.0.8010.12 | 48/48 | 45/48 | +3 | -2 | 0 |
| Firefox 155.0 | 48/48 | 45/48 | +3 | -2 | 0 |
| WebKit 26.6 | 48/48 | 45/48 | +3 | -2 | 0 |
| Total | 144/144 | 135/144 | +9 | -6 | 0 |

The same three cases differ in each engine. All are full-snapshot control
cases with the multibyte payload and original permutation.

| Recipe/budget | Node/native reader calls | Node/native delegate calls | Node/native clone counts |
| --- | ---: | ---: | ---: |
| `same-type-strings`, tight | 3/4 | 9/9 | 40/40 |
| `same-type-strings`, wide | 3/4 | 9/9 | 40/40 |
| `residual-budget`, wide | 3/4 | 11/9 | 36/36 |

Each has two remote reads of the snapshot data page where the fixed Node
row has one. Call and clone-event sequences differ; equal clone counts do
not make those ledgers equal. Every recorded clone succeeds with equal
input/output JSON, and the extra reader responses and delegate values match
the expected immutable objects.

Existing immutable-read coalescing covers the remote promise; cache
publication follows separately in
[`readSnapshotPage` and `readImmutableRemote`](../../src/browser/client.ts).
Runtime scheduling/locking is a plausible contributor. The capture has no
historical native arm, so it establishes neither a causal mechanism nor a
candidate-induced read regression.

The protocol explicitly rejects a native/independent replay failure.
Semantic test passes cannot waive this gate. The original verifier,
protocol, source and captures remain unchanged; its native command still
exits unsuccessfully. A future qualification needs a new prospective
protocol with matched historical/candidate native controls and justified
work invariants. This failed qualification must remain visible.

## Other checks and limits

| Check | Observed result |
| --- | --- |
| Final related source cases | 266/266 across seven non-overlapping files |
| Exact-historical focused/index substitution | 37 pass, 14 expected failures, 51 total |
| Independent comparative reconstruction/replay | 1,440/1,440 rows; 720 pairs; 288 controls |
| Repository, Studio, Worker and explicit fixture/native types | Pass after one pre-freeze fixture type correction |
| Package build and isolated packed-consumer/browser-isolation checks | Pass |
| Built public-entrypoint probes | 48/48 full observations match candidate rows |
| Existing canonical documentation and website-link checks | Pass |
| Complete native work reconciliation | Fail, 135/144 exact |
| Normal publication-head CI/site build and CodeQL | Not run; no feature PR proposed |

The initial 22 focused passes are included in later coverage and are not
added to the final 266. The first repository type check found optional
`where` typing in a new real-engine test; a `NonNullable` declaration fixed
it before freeze. Both that failure and the corrected results are retained.

The environment is Windows x64 10.0.26200, Node 22.22.2, TypeScript 5.9.3,
esbuild 0.28.2 and Playwright 1.63.0. The native invocation takes
41.247847 seconds in the runner; this is a suite duration. Windows WebKit
does not qualify Apple Safari. The shared local Node version is below the
static site's 22.23.4 development floor; no runtime upgrade was attempted.
The owned native helper data/listeners were removed without reading key
contents.

The useful scope is mixed-type range fields and strict literal equality
where collation groups unequal strings. Already homogeneous fields and
existing equality indexes show no candidate-set improvement in the declared
controls. This does not add Unicode normalisation, a new locale policy,
non-JSON object support or suitability for larger/global-write workloads.

## Merge-readiness score

| Component | Score | Basis |
| --- | ---: | --- |
| Semantic correctness and fit | 35/40 | Exact observed predicates/budgets; synthetic and workload-specific evidence |
| Compatibility and work | 24/25 | Same pages/plans and 288 exact Node controls; bounded production change |
| Reproduction | 10/20 | Complete exact-Git comparative replay; failed native full-work gate and no promotion CI |
| Simplicity | 14/15 | One predicate function; maintained fixtures, verifier and large raw artifacts |
| Total | 83/100 | Below 85; the native hard gate also independently blocks promotion |

This is a merge-readiness judgement, not a probability. Retain the prototype
and evidence on `experiment/type-faithful-range-candidates`; do not merge
the candidate under this protocol.

## Artifacts and reproduction

The [qualification manifest](results/qualification-2026-12-04.json) records
the negative decision, check/log identities, all nine mismatches and the
following artifact digests. Raw observations are the source of truth.
Benchmark-local Git attributes preserve SVG line endings on Windows so
checkout conversion does not invalidate the frozen byte digests.

| Artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| [Comparative JSON](results/local-2026-12-04.json) | 33,635,617 | `27cfdf0466d3df0ae0ae233581e3dd41a34278cb9d812be78701f1d70bc9438c` |
| [Trial CSV](results/local-2026-12-04-trials.csv) | 171,947 | `2f1b67e6bbf59c4935551880b874dd3a988440beb416cc2e36ff3381e84b339c` |
| [Candidate SVG](results/local-2026-12-04-candidates.svg) | 7,269 | `b0d7998ca5049faf8d18a322b317ec19b9b0cb6e84cafe417ec3fd3bb299a1d9` |
| [Outcome SVG](results/local-2026-12-04-outcomes.svg) | 3,670 | `95770bd93dec17a5ac397880eb8e317d6c43dd42094137af4c7827cffecd0c4c` |
| [Native observations](results/native-2026-12-04.json) | 8,428,721 | `0f2bddd4d7cfa09e107b0ff55b7bf1d00adde62c80c20b5a3e13da5b1f36ba22` |
| [Qualification JSON](results/qualification-2026-12-04.json) | 40,935 | `fd82d57b1f9db84e17b700a4e40a9c9b5bc0725d98c8d7523ae2624475140ac3` |

From a checkout of this evidence publication with its Git history and locked
development dependencies, verify the retained comparative capture:

```powershell
node benchmarks\type-faithful-range-candidates\verify.mjs benchmarks\type-faithful-range-candidates\results\local-2026-12-04.json
```

Adding the native artifact reproduces the failed gate. Expect a nonzero exit
after the successful comparative-replay line:

```powershell
node benchmarks\type-faithful-range-candidates\verify.mjs benchmarks\type-faithful-range-candidates\results\local-2026-12-04.json benchmarks\type-faithful-range-candidates\results\native-2026-12-04.json
```

Source checks:

```powershell
npx vitest run tests\query.test.ts tests\secondary-index.test.ts tests\collection.test.ts tests\browser-client.test.ts tests\query-own-fields.test.ts tests\range-index-predicates.test.ts tests\browser-read-ownership.test.ts
npx vitest run --config benchmarks\type-faithful-range-candidates\baseline-vitest.config.ts
npm run check
npx tsc --project benchmarks\type-faithful-range-candidates\tsconfig.json --noEmit
```

The historical substitution intentionally reports 14 failures. The
collector refuses existing output paths; this experiment authorises no
recapture. Native re-execution also starts the repository's local helper
and needs independently verified absent owned data and free helper ports.
Use a separately declared protocol for a new attempt.

The retained executable graphs contain repository source covered by the
root [LICENSE](../../LICENSE) and [NOTICE](../../NOTICE).

## Research basis

- [MongoDB comparison order and type bracketing](https://www.mongodb.com/docs/manual/reference/bson-type-comparison-order/): predicate type bracketing is distinct from cross-type sort order. No BSON, null or array policy is adopted.
- [JavaScript strict equality](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/Strict_equality): matches the existing evaluator's literal equality.
- [String locale comparison](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String/localeCompare): ordering equivalence does not imply strict literal equality.

These sources informed the bounded repair. The checked-in evaluator,
fixtures, tests and raw observations determine the claims above.
