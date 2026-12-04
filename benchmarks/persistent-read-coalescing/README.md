# Coalescing overlapping persistent-cache reads

## Decision

Merge-worthiness: 90/100. Recommend the scoped change once full CI and CodeQL
pass on the current pull request head. Every mandatory gate remains required,
regardless of the score.

The change reduces repeated persistent reads within one `TieredObjectCache`
when callers miss memory for the same non-publication-metadata key. Both
historical and candidate implementations already return correct results in
the scored matrix. The benefit is fewer controlled delegate reads and native
IndexedDB lookups/decryptions. Production incidence, CPU, latency, throughput,
physical allocations, heap use and device-storage performance are unmeasured.

HEAD/current metadata, warm memory hits, sequential cold reads, unrelated keys
and independent cache instances have no demonstrated work reduction. A custom
adapter requiring per-caller side effects or progressive read snapshots is a
poor fit for shared reads.

## Source and preparation

| Boundary | Revision |
| --- | --- |
| Historical main, including merged immutable-fill coalescing | `8e35a70a587b9b9e66d77a2fa1afbf751ef03df2` |
| First prospective protocol, before production edits | `e30150dcca3ae6ecf128888b25321ca59203b3de` |
| Narrowed prospective revision, before its metadata exclusion | `6c476ee5da3433b2c46dd1da1d01b4593a2a7e0b` |
| Frozen implementation, fixtures, collector, verifier and tests | `7f4666d1f1ad2b6f3f107eafd973ae611d0fa426` |

The first broad prototype shared HEAD reads too. All 34 new cache cases passed,
but four existing both-layout/policy client hydration cases timed out.
Bundle publication reads the cached HEAD before applying its newer value;
sharing that lookup with an older held read blocks publication behind it.

The retained [first patch](preparation/first-prototype.patch) and
[preparation observations](preparation/first-prototype.json) include both
19-module executable graphs and all eight observations. At the explicit
held-read checkpoint, historical publication completes with two delegate reads
and one write. The broad prototype has one delegate read, no write and pending
publication. Both settle after release. This establishes the dependency,
without claiming an inherent endless deadlock for settling adapters.

The revised protocol was published before implementing the metadata exclusion
and before any scored/native capture. Every head-shape case became an unchanged
full-work control. All existing hydration/client tests were restored unchanged.
Strict optional-property, deferred-generic and verifier-declaration typing was
also corrected before source freeze. Original preparation failures are retained
in the qualification identities.

This is a pre-freeze design correction. No frozen gate, source input,
comparative observation, native attachment or independent verifier was edited
after collection. The separately parked range-candidate prototype remains
outside this branch.

## Mechanism and contracts

Only `src/browser/cache.ts` changes in production. Its existing active
per-key read token now holds a delegate promise as well as a reader count.
Keys ending in `/HEAD.json` or `/current.json` retain independent reads, so
publication can progress past an older read.

All other overlapping same-key memory misses within that tiered instance can
share the pending delegate result, including a miss or failure. Each caller
still applies the existing eligibility, invalidation, hydration and metric
rules. Set/delete and whole-cache/policy invalidation retain their fences.
Old-generation cleanup cannot remove a new generation.

Successful shared results remain independently mutable. Earlier waiters copy
the shared entry; the last waiter can receive the original after other waiters
have detached. Memory keeps its separate copy. Singleton and metadata reads
add no ownership clone. Focused cases also mutate each caller's result
immediately on delivery and cover rejected memory admission.

Tokens are removed when their final waiter settles. A later cold read or miss
reaches persistence again. Different keys and instances remain independent;
there is no completed-read cache, negative caching, cancellation, timeout,
new option, dependency, storage-format or encryption change.

Custom `get` hook calls follow shared generations rather than caller count
outside the explicit metadata exclusions. Waiters share a snapshot or failure.
Arbitrary custom-key immutability and linearizable reads are not inferred.
Public cache counters still describe callers: a shared failure can increment
`persistentErrors` for each waiter, and each eligible result counts as an
IndexedDB hit.

## Method and evidence

The [revised prospective protocol](protocol.json) fixes eight main recipes,
two policies, head/branch shapes, ASCII/multibyte payloads, fanouts two/eight
and forward/reverse caller orders: 256 main trials per arm. Eight additional
head-metadata safety trials cover deletion, clear, destroy and policy round
trips. There are 264 trials per arm, 528 rows and 200 complete-work controls.

Actual memory and tiered caches use a recording in-memory persistent adapter.
The adapter snapshots on entry and holds completion with explicit gates.
Caller registration and active generation identity control release; the
driver never waits for duplicate delegate work that the candidate removes.
Ten-second deadlines protect driver liveness and are not latency samples.

One scored capture ran from detached frozen source, from 17:23:24.512Z to
17:23:28.747Z on 4 December 2026. Node 22.22.2, TypeScript 5.9.3 and
esbuild 0.28.2 ran on Windows x64 10.0.26300. The raw capture is
30,781,437 bytes, below its 64 MiB limit.

Independent verification reconstructs entries and expectations, validates every
event, metadata field, metric, state and clone, rebuilds both complete
19-module exact-Git public API graphs and replays all 528 observations.
It checks 88 frozen inputs, all 200 controls, every CSV cell, both SVG graphs
and all original native attachments. The eight preparation observations also
rebuild and replay exactly.

Normalisation removes only global event order/sequence for multiset comparison.
Phase, operation, owner, key, payload, metadata, clone input/output/error,
metrics and state remain. Original ordering is retained. Native comparisons
use same-runtime controls and backend-specific contracts rather than requiring
equal global scheduling or intrinsic clone behaviour across runtimes.

| Evidence | Contents |
| --- | --- |
| [Scored capture](results/local-2026-12-04.json) | All 528 observations, entries, expectations, events, copies and both executable graphs |
| [Per-trial CSV](results/local-2026-12-04-trials.csv) | Every row and all declared phase costs |
| [Persistent-get graph](results/local-2026-12-04-persistent-gets.svg) | All main and safety recipes, including unchanged metadata |
| [Original native capture](results/native-2026-12-04.json) | Every attachment from the sole zero-retry invocation |
| [Native work graph](results/native-2026-12-04-work.svg) | All three engines' object-store get and decryption counts |
| [Qualification manifest](results/qualification-2026-12-04.json) | Artifact/input/log identities, test results and all 432 original attachment digests |

## Exercise results

Main recipes have 32 trials per arm; each safety recipe has two. Counts include
the later retry proving that persistent misses are not negatively cached.
Head-shape work is intentionally unchanged.

| Recipe | Trials per arm | Historical gets | Candidate gets |
| --- | ---: | ---: | ---: |
| Overlapping hit | 32 | 160 | 96 |
| Overlapping miss and later retry | 32 | 192 | 128 |
| Sequential cold | 32 | 160 | 160 |
| Warm hit | 32 | 0 | 0 |
| Different keys | 32 | 160 | 160 |
| Different instances | 32 | 160 | 160 |
| Invalidated set | 32 | 160 | 96 |
| Replacement generation | 32 | 320 | 192 |
| Invalidated delete | 2 | 16 | 16 |
| Invalidated clear | 2 | 16 | 16 |
| Invalidated destroy | 2 | 16 | 16 |
| Invalidated policy | 2 | 16 | 16 |
| Total | 264 | 1,376 | 1,056 |

![Persistent delegate get calls](results/local-2026-12-04-persistent-gets.svg)

The fixed mix removes 320 delegate gets. In a shared branch cohort, `N`
overlapping callers use one delegate read instead of `N`; two invalidation
generations still use separate reads. The aggregate depends on recipe weights.

Both arms have 1,536 caller outcomes: 1,120 entries and 416 expected misses.
Every arm completes 1,120 nested-mutation/requery ownership probes. Inputs,
returned metadata, eligible memory state, persisted contents, per-caller cache
metrics and all 200 full-work controls match.

## Complete recording-fixture costs

Values are historical/candidate. No setup, verification read, ownership query
or cleanup is removed. Persistent calls include get/set/delete/clear/destroy;
memory operations include internal replacement deletes and observed set
completion. Logical bytes are UTF-8 JSON clone inputs.

| Phase | Persistent gets | Persistent calls | Cache gets | Memory operations | JS clones | Clone-input bytes | Events |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Setup | 0/0 | 488/488 | 0/0 | 96/96 | 520/520 | 161,600/161,600 | 1,072/1,072 |
| Exercise | 1,376/1,056 | 1,446/1,126 | 1,536/1,536 | 4,618/4,618 | 2,592/2,400 | 745,824/701,024 | 15,590/14,630 |
| Ownership | 520/520 | 520/520 | 1,120/1,120 | 1,640/1,640 | 2,120/2,120 | 648,512/648,512 | 5,704/5,704 |
| Cleanup | 520/520 | 912/912 | 0/0 | 912/912 | 520/520 | 2,080/2,080 | 3,520/3,520 |
| All | 2,416/2,096 | 3,366/3,046 | 2,656/2,656 | 7,266/7,266 | 5,752/5,560 | 1,558,016/1,513,216 | 25,886/24,926 |

All 11,312 instrumented clones preserve their JSON inputs. The recording
adapter itself clones each read result, including null. Those calls decrease
when reads are shared. Its lower JS clone count must not be projected onto
native IndexedDB, which performs intrinsic record cloning separately.

## Encrypted native-browser qualification

One invocation passes 216 tests with zero retries, failures, flakes or skips.
Each test runs both retained exact-revision bundles with actual IndexedDB,
AES-GCM and WebCrypto in fresh databases. All 432 observations pass independent
semantic/state correspondence, event/count validation and 168 same-runtime
control pairs. The original 31,822,074-byte capture remains unchanged.

Random key material, ciphertext and IV bytes are not exported. The read ledger
retains row metadata, binary lengths, plaintext, actual object-store lookups and
crypto operation counts. This qualifies encrypted cache work, without measuring
device filesystem behaviour or storage/network performance.

| Engine | Version | Pairs | Object-store gets, historical/candidate | Decryptions, historical/candidate |
| --- | --- | ---: | ---: | ---: |
| Chromium | 153.0.8010.12 | 72 | 392/312 | 344/280 |
| Firefox | 155.0 | 72 | 392/312 | 344/280 |
| WebKit | 26.6 | 72 | 392/312 | 344/280 |

![Native encrypted persistent-read work](results/native-2026-12-04-work.svg)

Per-engine costs below include the ownership-copy tradeoff. Values are
historical/candidate; complete totals retain setup, ownership and cleanup.
Memory operations and per-caller metrics remain unchanged.

| Scope | Object-store gets | Decryptions | Encryptions | JS clones | Clone-input bytes | Events |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Exercise | 392/312 | 344/280 | 16/16 | 288/320 | 90,272/101,488 | 5,862/5,334 |
| All | 664/584 | 466/402 | 144/144 | 696/728 | 218,152/229,368 | 9,866/9,338 |

Each engine removes 80 exercise object-store gets and 64 decryptions, while
adding 32 explicit ownership clones and 11,216 logical clone-input bytes.
Fewer intrinsic IndexedDB reads do not establish lower total allocations;
extra JS copies do not establish higher total allocations either.
Windows WebKit does not qualify Apple Safari.

## Other qualification

| Check | Result |
| --- | --- |
| Final focused cases | 52/52 pass |
| Exact-historical focused substitution | 38 pass; 14 targeted coalescing requirements fail |
| Focused plus related regressions | 852/852 pass across 19 files, including the 52 focused cases |
| Candidate-only preparation | 72 recording cases independently verified; both 19-module graphs build |
| Fake-IndexedDB preparation | 72 semantic/state cases pass; its intrinsic clone implementation is not native work evidence |
| Original broad-prototype preparation | Both exact graphs rebuild; all eight retained observations replay |
| Repository, Studio, Worker and explicit fixture/native types | Pass |
| Package build and isolated packed consumers | Pass; browser isolation, optional providers and exports preserved |
| Built public-entrypoint probes | 72/72 complete normalised JSON observations match retained candidate rows |
| Supplemental built shared-branch invalidation probes | 8 recording and 8 fake-IDB cases pass for delete/clear/destroy/policy under both policies; outside the fixed scored matrix, with no native clone/performance inference |
| Canonical documentation and repository/site links | Checked with existing validators |
| Supported-Node site build, full CI and CodeQL | Required on the current pull request head |

## Costs, limits and score

Shared reads add two suffix checks, a promise reference and per-waiter ownership
handling after memory misses. The settled result remains live until its final
waiter finishes. A slow or hung delegate can hold all same-generation waiters;
resident entry/byte budgets do not bound pending work. CPU and latency costs
of these checks, scheduling and copies are unmeasured.

Coordination ends at one tiered instance and its active invalidation generation.
Direct adapter writes, other instances, tabs and authorities are uncoordinated.
The HEAD/current exclusions preserve their publication path; arbitrary custom
keys can still represent mutable data. Shared snapshots and hook counts must
suit the adapter's contract. This change does not add linearizability,
authorisation, durable logout or pending-write draining.

Reject promotion if ownership, publication progress, policy, invalidation,
generation cleanup, declared counts or any full-work control fails; if any
frozen independent/native audit fails; or if publication-head checks fail.
Unmeasured production benefit is not a reason to waive a gate.

| Score component | Score | Basis |
| --- | ---: | --- |
| Semantic correctness and fit | 36/40 | Exact contracts pass; benefit is bounded same-instance overlap outside publication metadata, with unknown production incidence |
| Compatibility and work | 22/25 | Existing publication, metrics, fences and ordinary controls preserved; custom hook semantics and extra native explicit copies remain costs |
| Reproduction | 19/20 | Exact-Git replay, complete ledgers, rejected prototype and paired encrypted browsers; one local host and no Safari qualification |
| Simplicity | 13/15 | One production module and existing token reused; suffix exclusions and last-waiter ownership require explicit regression coverage |
| Total | 90/100 | Threshold 85 plus every mandatory gate |

## Reproduce

Use the locked dependencies. Audit the retained comparison and original native
evidence without replacing either capture:

```powershell
node benchmarks\persistent-read-coalescing\verify.mjs benchmarks\persistent-read-coalescing\results\local-2026-12-04.json benchmarks\persistent-read-coalescing\results\native-2026-12-04.json
node benchmarks\persistent-read-coalescing\preparation\replay.mjs
npx vitest run tests\browser-persistent-reads.test.ts tests\browser-cache-hydration.test.ts
npx tsc --project benchmarks\persistent-read-coalescing\tsconfig.json --noEmit
```

The historical substitution deliberately exits nonzero with 38 passing and
14 failing focused cases:

```powershell
npx vitest run --config benchmarks\persistent-read-coalescing\baseline-vitest.config.ts
```

For new collection, use an isolated checkout detached at the frozen source
and an unused results JSON filename. The collector refuses existing outputs
and changed frozen inputs. `run.mjs --preflight --fake-indexeddb` performs
candidate-only preparation; fake-IDB semantic/state checks qualify no native
clone or performance claim.

Native validation uses `tests/e2e/persistent-reads.spec.ts`. The existing helper
deletes `.thimble-e2e` at startup: require that directory and ports
5173/8787/8790 to be absent/free before launching it. Keep new validation
output separate from the archived capture. Subsequent normal CI execution
does not replace the original native invocation.

## Primary research

- [lru-cache asynchronous fetch](https://isaacs.github.io/node-lru-cache/classes/LRUCache.LRUCache.html#fetch):
  same-key fetches coalesce within one instance; first-fetch options illustrate
  the need for an explicit shared-result contract.
- [Go singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight):
  same-Group duplicate suppression shares an in-flight result or error.
- [IndexedDB get](https://developer.mozilla.org/en-US/docs/Web/API/IDBObjectStore/get):
  successful gets return structured clones, so native read reductions and
  explicit per-caller copies need separate accounting.

These sources were checked on 4 December 2026. They motivate the experiment
without adding their dependencies or establishing distributed guarantees.
