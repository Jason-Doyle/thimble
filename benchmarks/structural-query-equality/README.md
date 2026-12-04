# Structural JSON query equality

## Decision

Merge-worthiness: 83/100. Defer promotion. The threshold is 85 and every
mandatory gate is required regardless of score. The frozen native gate failed;
no feature pull request or publication-head CI qualification is proposed.

The local candidate fixes reproduced false equality results for valid JSON
objects whose distinct Unicode member names collate equally. It changes only
`equalJson` in `src/query.ts`. Stored serialization, content addresses,
ordering/collation, planner, public interfaces and the separately parked
range-candidate predicate remain unchanged.

Local qualification is promising. Native evidence is incomplete: structured
observation transport loses own `__proto__` members, and two WebKit complete-work
controls differ in local comparison calls. The transport cause is reproduced
independently; no cause or candidate regression is established for the WebKit
control differences. Neither failure is waived.

## Source and contracts

| Boundary | Revision |
| --- | --- |
| Historical main, including merged persistent-read coalescing | `48be1414f9a55393c14a91cf3441e0c4fe3935b5` |
| Prospective protocol published before production edits | `8cb0fa383962ade109100463f81709f333a9e431` |
| Frozen implementation, fixtures, collector, verifier and tests | `e79107ae3cc7072177bf093c7b8b6726c79fd11d` |

Historical equality serialises both objects after locale-sensitive property
sorting. Distinct names such as `\u00e9` and `e\u0301` can compare as equivalent
for sorting. Stable sorting then retains their insertion order, so logically
equal member sets can produce different strings. `eq`, `in` and array
`contains` miss a match; `ne` incorrectly includes it.

The candidate compares object entry sets by exact names and recursive values.
Arrays retain length and element order; primitive types and string values
remain significant. Names are not normalised or merged. Existing omission of
undefined object members remains. Public result ownership and validation
remain unchanged. This is query equality, not a new global canonicalisation
scheme or a claim of full JCS conformance.

The production diff is 23 insertions and one deletion within one private
function. Temporary right-member maps, recursion and lookups are costs whose
CPU, heap and allocation behaviour is unmeasured. Corrected selection can also
produce more output and copy work than the incorrect historical result.

## Protocol and evidence

The [prospective protocol](protocol.json) fixes six profiles, five paths and
two insertion permutations: 60 trials per arm, 120 rows. Every trial runs
`eq`, `ne`, `in`, array `contains` and one budget rejection. The paths are the
public evaluator, both layouts' scans and both layouts' covering queries.

Two documents, `match` and `other`, differ by a value, primitive type or array
order. The operand has the opposite object-member insertion order. Covering
queries use the scalar `kind` equality index, include the required structured
fields and return `id`/`label`, with two scanned candidates. No range index is
used. Hash-addressed fixture pages include the required scan metadata.

Actual clients and memory/tiered caches use a recording synthetic JSON reader
with persistence disabled. This is not encrypted IndexedDB, filesystem,
authority traffic or provider performance evidence. Driver instrumentation,
input construction and snapshot formatting are separate from counted API
operations. Complete setup, exercise, ownership and cleanup costs are retained.

One scored capture ran from detached frozen source, from 19:05:14.174Z to
19:05:16.791Z on 4 December 2026. Node 22.22.2, TypeScript 5.9.3 and
esbuild 0.28.2 ran on Windows x64 10.0.26300. The raw capture is
25,704,404 bytes. Duration is provenance, not a performance result.

Independent verification rebuilds both complete 19-module exact-Git public
API graphs, checks 86 frozen inputs and replays all 120 observations. It
reconstructs inputs/results, validates page references/hashes, every event,
clone and local computation, all CSV cells and both SVG graphs. All 40
semantic/I-O/copy controls and ten complete-work controls pass locally.

Semantic/I-O/copy controls preserve full results, budgets, page bytes, reader,
cache, memory, clone, metadata and ownership ledgers. They exclude only the
intentionally replaced local stringify/collation ledger and its counters.
Complete-work controls retain that ledger too. Normalisation removes global
sequence/interleaving for multiset comparisons; original ordering remains.

| Evidence | Contents |
| --- | --- |
| [Scored capture](results/local-2026-12-04.json) | All 120 original observations, pages, expectations and both executable graphs |
| [Per-trial CSV](results/local-2026-12-04-trials.csv) | Every row and all declared phase costs |
| [Correct-query graph](results/local-2026-12-04-correct-queries.svg) | All 240 primary outcomes per arm |
| [Evaluator-work graph](results/local-2026-12-04-evaluator-stringify.svg) | Local evaluator stringify calls, separate from complete fixture costs |
| [Original native capture](results/native-2026-12-04.json) | All 90 attempted tests and 180 original attachments, including failures |
| [Read-only transport diagnosis](results/transport-diagnostic-2026-12-04.json) | Every attachment digest, rejected rows, parser counterexample and unresolved control differences |
| [Qualification manifest](results/qualification-2026-12-04.json) | Source/artifact/log identities, local qualification and explicit failed native disposition |

## Local results

Each profile has ten trials and 40 primary outcomes per arm.

| Profile | Historical correct | Candidate correct | Evaluator stringify calls, historical/candidate |
| --- | ---: | ---: | ---: |
| Latin-equivalent names | 0/40 | 40/40 | 128/0 |
| Nested ring-equivalent names | 0/40 | 40/40 | 576/0 |
| Ordinary objects | 40/40 | 40/40 | 384/0 |
| Ordered arrays | 40/40 | 40/40 | 192/0 |
| Strict scalar types | 40/40 | 40/40 | 0/0 |
| Own prototype-name members | 40/40 | 40/40 | 256/0 |
| Total | 160/240 | 240/240 | 1,536/0 |

![Correct primary query outcomes](results/local-2026-12-04-correct-queries.svg)

![Pure-evaluator stringify calls](results/local-2026-12-04-evaluator-stringify.svg)

All 60 candidate budget checks reject as specified. All 60 paired fixtures
preserve exact encoded pages, keys, hashes, definitions and metadata. The
candidate returns 240 primary documents versus 200 historically. Public-client
ownership probes are 192 versus 160; the low-level evaluator retains its
borrowed-input contract.

Values below are historical/candidate totals. Clone bytes are logical UTF-8
JSON inputs; stringify counts exclude the driver's own observation formatting.
No setup, miss, rejected budget, ownership query or cleanup is removed.

| Phase | Reader gets | Cache gets | Cache sets | Clones | Clone-input bytes | Stringify calls | Locale comparisons |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Setup | 0/0 | 0/0 | 0/0 | 192/192 | 8,048/8,048 | 3,296/3,296 | 1,520/1,520 |
| Exercise | 144/144 | 756/756 | 144/144 | 1,444/1,476 | 518,296/522,776 | 20,680/13,000 | 7,408/5,308 |
| Ownership | 0/0 | 480/576 | 0/0 | 1,136/1,296 | 413,036/478,980 | 13,544/10,896 | 4,880/4,512 |
| Cleanup | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 |
| All | 144/144 | 1,236/1,332 | 144/144 | 2,772/2,964 | 939,380/1,009,804 | 37,520/27,192 | 13,808/11,340 |

Both arms read 42,148 fixture bytes. The candidate adds 192 observed clones
and 70,424 logical clone-input bytes across complete work as corrected output
and ownership probes increase. Removed serializer calls do not establish lower
CPU, latency, heap or total allocation cost.

## Failed native qualification

The sole invocation attempted 90 paired tests with zero retries, flakes or
skips. It passed 75 and failed 15. All 180 original observations remain in the
50,303,769-byte report. Native contexts requested `en-US`; Windows WebKit does
not qualify Apple Safari.

| Engine | Version | Planned pairs | Passed tests | Failed tests | Valid/rejected observations | Complete-work controls matched |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 153.0.8010.12 | 30 | 25 | 5 | 50/10 | 5/5 |
| Firefox | 155.0 | 30 | 25 | 5 | 50/10 | 5/5 |
| WebKit | 26.6 | 30 | 25 | 5 | 50/10 | 3/5 |
| Total | | 90 | 75 | 15 | 150/30 | 13/15 |

Every failing test is an own-prototype-name case, across all five paths and
all three engines. The frozen verifier rejects their input-document identity:
the structured payload has lost its own `__proto__` member. In all 24 affected
client-path observations, retained encoded page text still has that member.
The six evaluator observations have no stored-page text. These 30 observations
cannot satisfy the complete semantic/state/copy contracts.

A separate read-only diagnostic loads the installed, locked
`playwright-core` 1.63.0 protocol parser in isolation. Its decoded-member
assignment changes the result's prototype for `__proto__` rather than defining
an own data member. The exact source/function digests and line range are
retained. A JSON-text carrier preserves the synthetic own member in this
isolated counterexample. No browser is started, no dependency is patched and
no original observation is repaired. This is evidence for a transport cause,
not qualification of a changed native driver.

The 150 unaffected observations pass the original per-arm validator. Their
candidate outcomes are 300/300 correct; the historical outcomes are 180/300
correct. Only 45 of the required 60 native semantic/I-O/copy control pairs
have valid complete inputs. The rejected observations remain published rather
than being silently removed.

Two additional WebKit controls, `strict-scalar/trie-covered/0` and
`strict-scalar/snapshot-covered/0`, preserve semantic/I-O/copy observations
but fail complete local-computation multiset equality. During `contains`,
each historical observation has two `payload`/`kind` and two `label`/`id`
comparisons absent from the candidate; the candidate has one `include`/`name`
comparison absent historically. No cause or candidate regression is established.
These differences remain separate from the demonstrated transport loss.

The unchanged frozen verifier rejects the original native report. No frozen
source, tests, protocol, verifier or original capture was edited, and no
native invocation was rerun.

## Other checks and limits

| Check | Result |
| --- | --- |
| Focused candidate cases | 46/46 pass |
| Exact-historical focused substitution | 32 pass; 14 targeted failures: 11 semantic and three evaluator-work assertions |
| Focused plus related regressions | 912/912 pass across 22 files |
| Candidate-only preparation | 60 cases/240 primary queries independently verified; both 19-module graphs build |
| Repository, Studio, Worker and explicit fixture/native types | Pass |
| Package and isolated packed consumers | Pass; browser isolation, optional providers and exports preserved |
| Built public-entrypoint probes | 30/30 complete normalised JSON observations match retained candidate rows |
| Full native gate | Failed; 30 rejected observations and two complete-work mismatches |
| Promotion-head CI/CodeQL | Not requested or claimed; no feature PR |

Two fixture typing issues, the layout union and reader validator argument,
were corrected before source freeze. Original diagnostics remain retained.
The first post-capture diagnostic also stopped on the newly identified WebKit
work mismatch; its log is retained. The final diagnostic records the mismatch
instead of accepting it. It is not a replacement qualification verifier.

| Score component | Score | Basis |
| --- | ---: | --- |
| Semantic correctness and fit | 37/40 | Reproduced valid-JSON defect fixed locally; affected native payloads remain unqualified |
| Compatibility and work | 22/25 | Scoped function, format/order/budget controls preserved; maps, recursion and added correct-result work remain costs |
| Reproduction | 10/20 | Complete original evidence and local replay retained; native transport/control gates fail |
| Simplicity | 14/15 | One private helper, existing interfaces and no dependency or configuration change |
| Total | 83/100 | Below 85; native failure independently blocks promotion |

Any future qualification needs a newly published protocol that addresses
observation transport and justifies its runtime-work controls before collection.
It must retain this series and independently qualify every required path.
The JSON-text counterexample alone does not establish that a revised browser
campaign will pass. This report authorises no retry, infrastructure change,
release or subsequent experiment.

## Reproduce

Audit the retained local observations and the failed original native report:

```powershell
node benchmarks\structural-query-equality\verify.mjs benchmarks\structural-query-equality\results\local-2026-12-04.json
node benchmarks\structural-query-equality\verify.mjs benchmarks\structural-query-equality\results\local-2026-12-04.json benchmarks\structural-query-equality\results\native-2026-12-04.json
```

The second command must exit nonzero. Read-only diagnosis, without launching
or rerunning browsers:

```powershell
node benchmarks\structural-query-equality\transport-diagnostic.mjs
npx vitest run tests\query-structural-equality.test.ts tests\query.test.ts tests\query-own-fields.test.ts
npx tsc --project benchmarks\structural-query-equality\tsconfig.json --noEmit
```

The historical substitution exits nonzero with the declared 32 passes and
14 targeted failures:

```powershell
npx vitest run --config benchmarks\structural-query-equality\baseline-vitest.config.ts
```

## Primary research

- [RFC 8259 object/array model](https://www.rfc-editor.org/rfc/rfc8259#section-1)
  and [member-name comparison](https://www.rfc-editor.org/rfc/rfc8259#section-8.3):
  object-member order differs from array order, and decoded names have exact
  identity.
- [localeCompare](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String/localeCompare):
  collation equivalence is language-dependent and differs from member identity.
- [RFC 8785 property sorting](https://www.rfc-editor.org/rfc/rfc8785#section-3.2.3):
  invariant canonicalisation is a separate concern. Global serializer/address
  changes remain outside this candidate.

These sources were checked on 4 December 2026. No general performance,
production-frequency or security improvement is claimed.
