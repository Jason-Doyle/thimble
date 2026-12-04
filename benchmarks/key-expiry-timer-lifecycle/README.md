# Client-owned key-expiry timers

## Decision

Merge-worthiness: 83/100. Defer. Do not merge this candidate from the current
evidence. The prospective threshold is 85/100 and every hard gate is mandatory.
No feature pull request is proposed.

The local candidate satisfies all 52 timer/lifecycle contracts, compared with
18/52 historically. All 18 ordinary controls retain complete measured work.
However, the sole native invocation failed during the configured web-server
startup, before any browser test ran. There are zero native observations,
not a passing browser result. The frozen independent verifier rejects it.

The original failed capture is retained. The implementation, fixtures,
verifier and protocol were not changed after the scored results, and the
native invocation was not repeated. The startup failure does not establish a
candidate regression; its cause is not established by the retained output.
It also cannot establish Chromium, Firefox or WebKit compatibility.

## Scope and compatibility

| Boundary | Revision |
| --- | --- |
| Historical main, including merged P23 | `b99213de9b7e065f8e9bee7e1e2d6db158e83168` |
| Prospective protocol published before production edits | `c4b3286236b02b171683326dbf9cd6cef0f377ab` |
| Frozen implementation, fixtures, collector, verifier and tests | `ae0b00768e471be49916f02f0de74b64b00d2602` |

Only `src/browser/client.ts` changes in production. The candidate owns one
expiry handle, clears it in `close`, logout/disposal cleanup and layout
invalidation, and drops the consumed handle before callback work. Cancellation
accepts opaque object handles and numeric zero.

Finite future deadlines are scheduled in chunks of at most 2,147,483,647 ms.
A callback rechecks the initial absolute deadline instead of treating the
first capped delay as the full grant lifetime. An inactive client does not
rearm. Already expired valid grants keep their existing immediate cleanup;
malformed timestamps keep asynchronous fail-closed cleanup without a
zero-delay rearm loop. An empty timestamp remains equivalent to no configured
expiry.

This intentionally removes later timer-owned authority cleanup and logout
notifications after local close/disposal or layout invalidation. It retains
the distinction between `close` deactivation, local `dispose`, authority-wide
`logout` and layout invalidation. Failed cleanup remains explicitly retryable.
Cancellation does not undo cleanup already admitted.

Public APIs, options/defaults, storage/encryption formats, cache policy,
query semantics and backend authorisation/session policies are unchanged.
`keyExpiresAt` is the initial grant deadline, not a mutable renewal API.
Existing `requireActive` wall-clock checks are unchanged: calling an inactive
client after its deadline can still follow existing cleanup rules. This is
only a timer-ownership correction, not a guarantee that every later method
call is inert.

The candidate remains unqualified and unmerged. Canonical documentation,
website/discovery text, examples, package exports and changelog are not
changed to advertise it. P22, P19 and P7 remain unchanged.

## Method and evidence

The [prospective protocol](protocol.json) fixes eight virtual scenarios across
both layouts and three opaque-handle models: 48 trials per arm. Four further
trials per arm use actual Node host timers, both layouts and immediate
close/disposal of a one-hour grant. Total: 104 original local rows.

Fixtures use the actual public client, memory/tiered cache with persistence
disabled, a counting synthetic missing-object reader and synthetic cleanup
callbacks. They retain timer set/clear/fire requests, logical handle tokens,
wall/scheduler clocks, lifecycle actions/errors, active/pending checkpoints,
cache/callback/reader counts and final driver cleanup.

Virtual time starts at 2026-12-04T00:00:00.000Z. The long grant is
4,294,968,294 ms: two maximum chunks plus 1,000 ms. Checkpoints cover both
intermediate chunks, a pre-deadline public read and the actual deadline.
Inactive clients are not probed after their retired deadline, because the
probe itself could invoke existing access-time cleanup.

The sole scored comparison ran from detached frozen source, from
22:44:38.776Z to 22:44:44.596Z on 4 December 2026, using Node 22.22.2 on Windows
x64 10.0.26300, TypeScript 5.9.3 and esbuild 0.28.2. These timestamps are
provenance, not latency samples.

Independent verification checks 171 frozen inputs, including all tracked
source and tests; rebuilds both complete 19-module exact-Git public API
graphs; exactly replays all 96 virtual rows; and logically replays all eight
host rows. Actual host deadlines, delay arguments and handle kinds are
retained and constrained separately, not required to equal fresh timestamps
or another runtime's handle representation.

All 18 short-expiry, no-expiry and already-expired controls match complete
same-runtime logical observations and measured work. Only global event
sequence/interleaving is normalised. Operation, phase, handle token, delay,
clock, payload, error and state remain. Every CSV cell and both graphs'
counts, labels and bar geometry are checked.

| Artifact | Contents |
| --- | --- |
| [Scored capture](results/local-2026-12-04.json) | All 104 rows, timer/lifecycle ledgers, checkpoints and both exact executable graphs |
| [Per-trial CSV](results/local-2026-12-04-trials.csv) | Every contract and measured phase cost |
| [Desired-contract graph](results/local-2026-12-04-success.svg) | All ten scenarios, explicitly separating virtual and actual host-binding counts |
| [Pending-handle graph](results/local-2026-12-04-pending.svg) | First lifecycle, long-chunk or ordinary-state checkpoint |
| [Original failed native capture](results/native-2026-12-04.json) | Unmodified JSON reporter output: startup error and no browser observations |
| [Qualification manifest](results/qualification-2026-12-04.json) | Source/artifact/original-log identities, passing local checks and failed/unproven gates |

## Local results

Virtual scenarios have six trials per arm; host scenarios have two. Pending
counts are totals at the first lifecycle action, first long chunk or initial
ordinary state, matching the graph definition.

| Scenario | Historical desired contracts | Candidate desired contracts | Historical/candidate pending |
| --- | ---: | ---: | ---: |
| Close before expiry | 0/6 | 6/6 | 6/0 |
| Dispose before expiry | 0/6 | 6/6 | 6/0 |
| Logout before expiry | 0/6 | 6/6 | 6/0 |
| Layout change before expiry | 0/6 | 6/6 | 6/0 |
| Short expiry | 6/6 | 6/6 | 6/6 |
| Long expiry | 0/6 | 6/6 | 0/6 |
| No expiry | 6/6 | 6/6 | 0/0 |
| Already expired | 6/6 | 6/6 | 0/0 |
| Actual host close | 0/2 | 2/2 | 2/0 |
| Actual host dispose | 0/2 | 2/2 | 2/0 |
| Total | 18/52 | 52/52 | 34/12 |

![Local desired timer-lifecycle contracts](results/local-2026-12-04-success.svg)

The historical long case has no pending timer because it has already logged
out at the first chunk, not because it has better ownership. The candidate
stays active with one timer through both intermediate chunks, then performs
the existing expiry cleanup once at the deadline. The public pre-deadline
read reaches the reader only in the candidate.

Historical close/dispose/layout callbacks perform later authority cleanup and
logout notification. Historical logout retains a timer without a second
notification. All 28 timers at inactive-transition checkpoints are cancelled
by the candidate. The four historical host timers remain pending even after
source disposal and are explicitly cleared by the driver.

![Local pending source timers at first decision](results/local-2026-12-04-pending.svg)

### Complete measured work

Values are historical/candidate. Counts include all 52 trials per arm,
including setup and explicit local disposal. Driver liveness timers and
host-task draining use saved real functions and are outside source timer
accounting. Recorded events include driver cancellation where required.

| Phase | Sets | Clears | Fires | Cache destroys | Authority hooks | Logout notifications | Reader calls | Events |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Setup | 40/40 | 0/0 | 0/0 | 6/6 | 6/6 | 6/6 | 0/0 | 64/64 |
| Exercise | 0/12 | 0/28 | 36/24 | 44/32 | 36/18 | 36/18 | 0/6 | 284/258 |
| Cleanup | 0/0 | 0/0 | 0/0 | 8/20 | 0/0 | 0/0 | 0/0 | 20/40 |
| All | 40/52 | 0/28 | 36/24 | 58/58 | 42/24 | 42/24 | 0/6 | 368/362 |

The long cases add 12 scheduling requests; terminal transitions add 28 source
cancellations. Corrected pre-deadline reads add six reader calls. Total cache
destruction remains 58/58 because driver local disposal still cleans up the
candidate's closed/layout-invalidated clients. Twelve destroy calls move
from timer exercise to explicit cleanup. This is not a cache-work reduction
or a performance comparison.

Physical heap, retained bytes, allocations, CPU, throughput, latency,
production incidence and real long-duration delivery are unmeasured.

## Failed native qualification

The sole Playwright 1.63.0 invocation used the existing server configuration,
three workers and zero retries, selecting Chromium, Firefox and WebKit.
The planned matrix was 156 paired tests, 312 observations and 54 controls.

The original reporter records:

| Field | Retained result |
| --- | --- |
| Start | `2026-12-04T22:46:31.417Z` |
| Reporter duration | `791.18` ms, provenance only |
| Process exit | `1` |
| Global error | `Process from config.webServer was not able to start. Exit code: 1` |
| Test suites / executed pairs | `0 / 0` |
| Native observations / controls | `0 / 0` |
| Native retries or recaptures | `0 / 0` |

The reporter's zero unexpected/flaky/skipped counts are not success: the
server failed before the tests ran. Original stderr is empty. The frozen
independent verifier rejects the original capture at `0 !== 156`.
No native attachment, browser version or Windows timer result exists to
qualify, and no explanation beyond the reported startup failure is proven.

Before launch, `.thimble-e2e` was absent and ports 5173/8787/8790 were free.
After failure, the helper remained absent and those ports were free.
No helper secret was read, no pre-existing data was removed, and no unrelated
process was stopped. The new private test-output record is retained.

Even a successful future run would not measure 25-day wall-clock delivery,
browser suspension/background behaviour or clock-manipulation resistance.
Windows WebKit would not qualify Safari on Apple hardware.

## Other checks and remaining gates

Preparation passes 60 focused cases, including malformed/empty timestamps,
the exact maximum delay, clock rollback/forward access, duplicate close,
stale callback delivery and failed local-cleanup retry. Exact historical
substitution passes 21 and fails the 39 targeted cases. All original
preparation output is retained.

The related run passes 1,036 cases in 31 files, covering browser lifecycle,
connection, ownership/cache, bundle/HEAD, layout and authorisation paths.
Repository, Studio, Worker and explicit experiment/native types pass.
Package build, isolated packed consumers/browser isolation and all 52 complete
built-entrypoint observations pass.

Main was verified before this experiment at the historical baseline, including
its own [full CI](https://github.com/Jason-Doyle/thimble/actions/runs/47433036108)
and [CodeQL](https://github.com/Jason-Doyle/thimble/actions/runs/47433035904).
Those results are not candidate-publication qualification.
There is no feature PR, no exact-publication-head full CI/CodeQL result and no
canonical-documentation promotion. These remaining gates are not waived.

| Component | Score | Basis |
| --- | ---: | --- |
| Correctness and fit | 37/40 | Exact local correction; production incidence and browser behaviour remain unproven |
| Compatibility and work | 22/25 | Complete ordinary controls, types and package checks; intentional cancellation and added scheduling work |
| Reproduction | 11/20 | Frozen graphs, 171 inputs, complete local/built replays and originals; mandatory native evidence absent |
| Simplicity | 13/15 | One production module, one private handle and two helpers; additional clock/scheduling paths |
| Total | 83/100 | Below 85; native and publication gates remain unmet |

Reconsideration needs an explicitly new prospective qualification after the
startup problem is understood. Do not overwrite or reinterpret this failed
invocation as passing evidence.

## Reproduction

Use the frozen source and existing lockfile/dependencies. Preserved evidence
paths are write-once.

```powershell
npx --no-install tsx benchmarks\key-expiry-timer-lifecycle\run.mjs --preflight
npx --no-install tsx benchmarks\key-expiry-timer-lifecycle\verify.mjs benchmarks\key-expiry-timer-lifecycle\results\local-2026-12-04.json
```

The first command checks the candidate without creating a scored capture.
The second rebuilds both exact-Git graphs and verifies the retained local
capture, controls, replays and derivatives. Supplying the retained
`native-2026-12-04.json` as a second argument must reject it.
Do not rerun or overwrite the frozen native attempt.

## Research basis

- [MDN maximum timer delay and late delivery](https://developer.mozilla.org/en-US/docs/Web/API/Window/setTimeout#maximum_delay_value),
  checked 4 December 2026: a bounded timer delay cannot replace an absolute
  grant deadline, and callback delivery can be late.
- [MDN clearTimeout](https://developer.mozilla.org/en-US/docs/Web/API/Window/clearTimeout),
  checked 4 December 2026: cancellation needs the owned timer identifier.

These references motivate the implementation. They are not measurements of
ThimbleDB production workloads or evidence that the missing native gate passed.
