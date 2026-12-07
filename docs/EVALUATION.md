# Evaluation harness

This document covers the browser harness, sample store, local provider, and
storage-layout benchmark.

## Run the browser harness

```powershell
npm install
npm run dev
```

Open `http://127.0.0.1:5173`.

Configure Entra or a generic OIDC provider, obtain an API access token through
the provider's application flow, select the provider in the harness, and
exchange the token for a ThimbleDB session.

The Playwright suite includes a self-contained signed test provider:

```powershell
npm run test:e2e
```

The UI can:

- seed a deterministic online-store dataset
- read one product through memory, IndexedDB, and object storage
- switch between no cache, location-only cache, and full-content cache
- run 100 hot reads or a collection scan
- clear memory separately from persistent cache
- mutate product stock through the authority
- delete and restore retained documents
- link external identities and use administrator controls
- compare trie and snapshot collection behaviour
- display remote reads, transferred bytes, cache hits, ETag 304 responses,
  read-bundle requests and fallbacks, offline fallbacks, and retained memory

Enable the opt-in cold point-read bundle path with:

```powershell
$env:THIMBLE_READ_BUNDLES = "true"
```

With bundles enabled, overlapping cold reads of one document within the same
client lifecycle share pending bundle work. Different documents and clients
remain independent. See the [local request-count qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/read-bundle-coalescing/README.md)
for exact tables, raw evidence, browser coverage and workload limits. Those
measurements do not establish cloud latency or production savings.

The [lifecycle-aware logout assertion qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/lifecycle-logout-regression/README.md)
examines normal regression assertions when logout cancels callers before
remote admission. It requires every caller to reject and prohibits cache
publication, while retaining exact non-logout counts. Controlled schedules
and labelled synthetic oracle faults establish classification behaviour;
they are not production incidents or performance measurements.
Archived P20/P28 results remain unchanged, and the original Linux WebKit
scheduling cause is not established.

For the Node-only local provider, the
[lexical-prefix qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/local-lexical-prefix-listing/README.md)
examines partial/exact-file prefixes, same-prefix siblings and raw/scoped
directory controls on a real Windows filesystem. It records source directory
enumerations, unchanged file contents, namespace/staging boundaries and
complete replay evidence. Corrected listings can add parent traversal.
These are interface counts, not disk, latency, throughput or cloud results.

The [discarded-response-body qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/discarded-response-bodies/README.md)
examines byte, JSON and bundle readers returning missing/error/fallback
outcomes with open, rejecting, pending or null bodies. It retains complete
native Response/ReadableStream ledgers, exact graphs/replays and unchanged
success/conditional/null controls. Cancellation starts without awaiting its
promise; it is not proof of completed cleanup, TCP behaviour, connection
reuse, memory savings or latency improvement.

The [own-collection-option qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/own-collection-options/README.md)
examines legal prototype-name collections in both engines and browser
query/plan/bundle paths. It retains complete measured store/reader work,
byte-identical ordinary/own-map controls and paired native observations.
Corrected operations add work that historical failures never reached.
Production incidence, CPU, heap and performance effects remain unmeasured.

The [immutable-fill qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/immutable-fill-coalescing/README.md)
examines same-key followers arriving after remote completion but before cache
publication, overlapping fetches, warm/sequential controls, independent
keys/clients, failure retry and logout. It retains complete phase costs,
exact historical/candidate executable graphs, control multisets and paired
native observations. Work reductions are controlled counts; production
incidence, CPU, heap, encrypted persistence and latency remain unmeasured.

The [persistent-read qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/persistent-read-coalescing/README.md)
examines same-instance overlapping memory misses with recording delegates and
real encrypted IndexedDB. It retains the rejected broad HEAD-sharing prototype,
unchanged publication-metadata controls, complete historical/candidate replays,
native storage/decryption counts and added explicit ownership copies.
The narrower candidate excludes HEAD/current metadata and preserves mutation
fences and per-caller metrics. No production incidence, total-allocation,
device-storage, CPU or latency benefit is established.

The [HEAD publication qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/monotonic-head-publication/README.md)
examines delayed 200/304 responses overlapping newer cached writes in both
layouts. It changes neither TTLs nor configuration and makes no cloud-latency
or cross-client consistency claim.

The [read-result ownership qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/caller-owned-read-results/README.md)
examines nested mutations across shared object reads in point, scan and query
APIs, including a delayed cache write. It records actual transport work,
successful deep-copy calls and their logical JSON input bytes. These are
structural measurements, not CPU, heap-allocation or latency measurements.

The [own-field query/projection qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/own-field-query-projections/README.md)
examines missing prototype-name fields causing false matches or clone/sort
exceptions. It publishes the exact historical/candidate source graphs,
complete paired outcomes and copy/read ledgers, unchanged ordinary controls,
and native-browser observations. Corrected operations can complete work that
previously threw; extra ownership checks have unmeasured CPU cost. No new
format, planner, security guarantee or performance benefit is established.

The [persistent-cache hydration qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/mutation-aware-cache-hydration/README.md)
examines old read fills overlapping local mutations, invalidation and policy
changes. It records storage calls, memory work and logical clone-input bytes,
plus encrypted native-browser controls. It does not establish cross-instance
consistency, and that hydration experiment does not qualify pending-write
ordering or production latency.

The [memory-admission qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/oversized-memory-admission/README.md)
examines oversized objects displacing hot memory entries. It checks same-key
removal, LRU order, exact byte boundaries, both policies and persistent
hydration. Retention and logical copy counts are local structural evidence,
not measured production hit rates, physical heap savings or latency benefits.

The [empty-key memory qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/empty-key-memory-eviction/README.md)
examines a raw empty eldest key blocking entry/byte eviction. It publishes
complete paired state/event ledgers, copy/deletion work, a resident-growth
graph and native shared-root factory controls. Ordinary encoded empty logical
keys already behave correctly. The change restores a narrow input-boundary
budget contract; extra eviction work and later misses are costs, and no
production-frequency, physical-heap or latency benefit is established.

The [memory-namespace qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/memory-namespace-bookkeeping/README.md)
examines historical key retention after misses, rejected writes and eviction,
plus shared same-scope clearing. It separates resource-contract failures from
data-state failures, publishes exact key visits and preserves custom-subclass
fallback controls. Built-in clear scans a resident-key snapshot; it can do
more work for a small or empty scope sharing a larger root. No physical heap,
garbage-collection timing or latency benefit is established.

The [persistent-mutation qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/ordered-persistent-cache-mutations/README.md)
examines same-key mutations and whole-cache cleanup completing out of order.
It publishes invocation/completion events, exact states and cold returns,
unchanged adapter/copy counts and five-way unrelated-key overlap. Separate
native cases use encrypted IndexedDB and deliberately delayed WebCrypto.
That experiment covers admitted mutations in one tiered instance; blocking,
pending-work retention and input-reference requirements remain real costs.
It does not establish read linearizability, cross-tab consistency, latency,
throughput or heap benefits.

The [shared-custom-namespace qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/shared-persistent-namespace-ordering/README.md)
examines lost registry membership and cleanup ordering across wrappers sharing
one immediate delegate object and encoded namespace. It publishes paired
primitive read/commit/failure ledgers, logical and cold states, copy work,
active-only bookkeeping observations and independent replay. Separate native
cases use encrypted IndexedDB and the connection factory. Different delegate
identities deliberately retain their uncoordinated outcome. Shared registry
contention, pending references and failure-drain delay are costs; no cross-tab,
read-consistency, latency, throughput or heap benefit is established.

The [failed-decryption cleanup qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/conditional-corrupt-cache-cleanup/README.md)
examines stale corrupt snapshots deleting committed replacements. It uses
real WebCrypto, raw encrypted-state identities and transaction/request
ledgers, plus native-browser queued-writer atomicity cases. Both comparative
captures are retained; the first was rejected for omitting initial miss work
from its ledger. Only the corrected capture qualifies. The change adds a
failure-path lookup, result copy and comparison inside an existing cleanup
transaction. Legacy subclass/delete-override/malformed-snapshot races remain
unprotected. No latency, heap or corruption-frequency benefit is established.

Enable the opt-in bounded mutation-batch path with:

```powershell
$env:THIMBLE_MUTATION_BATCHES = "true"
```

The browser harness does not automatically coalesce writes. Use
`ThimbleCollection.putMany()` or `ThimbleClient.writeBatch()` to exercise one
explicit group.

For a compiled local run:

```powershell
npm run build
$env:THIMBLE_ALLOWED_ORIGIN = "http://127.0.0.1:8787"
npm run start:prod
```

Open `http://127.0.0.1:8787`.

Local durable objects are stored below `.thimble-data`. The adapter serialises
access only inside one Node process.

## Local encryption behaviour

Encrypted scope mode is the default.

On first local startup:

1. The authority creates a local deployment master key under
   `.thimble-data`.
2. It derives one scope encryption key and one node-address HMAC key.
3. A validated external identity is mapped to a stable internal user UUID.
4. The browser receives an HttpOnly opaque session cookie.
5. The authorised key endpoint returns the current readable scope-key grant.
6. The browser imports it as a non-extractable memory-only CryptoKey.
7. Persistent cache values are encrypted with a separate non-extractable
   browser device key.

Raw stored objects begin with the `TDB1` envelope magic and do not contain
plaintext JSON.

## Browser cache policies

| Policy | Cached objects | Purpose |
| --- | --- | --- |
| `none` | Nothing | Cold process or cache-miss measurement |
| `locations` | HEAD plus root and branch routing nodes | Avoid path discovery while loading current leaf content |
| `content` | All fetched objects | Warm read-mostly application |

Mutable HEAD uses a configurable TTL:

```powershell
$env:THIMBLE_HEAD_TTL_MS = "1000"
```

The interval starts when a successful HEAD fetch or conditional revalidation
completes.

Per-collection and per-object TTL policy is a future extension.

## Sample application

The deterministic store contains:

- products with categories, stock, descriptions, and prices
- customers with addresses
- orders with line items

The browser harness uses the same data generator as the storage-layout
benchmark.

## Use Azure in the harness

For a browser test against Azure:

```powershell
$env:THIMBLE_PROVIDER = "azure"
$env:AZURE_STORAGE_CONNECTION_STRING = "<server-only connection string>"
$env:AZURE_STORAGE_CONTAINER = "thimbledb"
$env:AZURE_AUTH_STORAGE_CONTAINER = "thimbledb-auth"
$env:THIMBLE_PREFIX = "demo"
$env:THIMBLE_MASTER_KEY = "<base64-encoded 32-byte key>"
$env:THIMBLE_ALLOWED_ORIGIN = "http://127.0.0.1:5173"
$env:ENTRA_TENANT_ID = "<tenant-id>"
$env:ENTRA_AUDIENCE = "<api-audience>"
$env:ENTRA_REQUIRED_SCOPE = "thimble.access"
npm run dev
```

Private objects are read through the authenticated authority. The auth
container is never exposed to the browser.

See [Deploy to Azure](DEPLOYMENT-AZURE.md) for the complete path.

## Storage-layout benchmark

The storage benchmark compares:

| Engine | Storage model | Expected strength | Expected weakness |
| --- | --- | --- | --- |
| Monolithic JSON | One mutable object per collection | Minimal requests and excellent scans | Rewrites the collection and has severe write contention |
| Append log + snapshot | Immutable numbered log entries and periodic snapshots | Efficient append behaviour | Reads replay the uncompacted tail |
| Content-addressed trie | Immutable two-level trie and CAS-updated root | Small point-read payloads and structural sharing | More requests, root contention, and garbage collection |

The log model is inspired by Baerly's documented protocol but is not a
compatibility implementation.

### Workload

Each engine:

1. seeds products, customers, and orders
2. runs cold, location-cached, and content-cached point reads
3. runs catalogue scans under each cache policy
4. applies sequential updates
5. races concurrent writes
6. runs checkout-shaped reads and writes
7. runs maintenance and verifies data afterwards

The harness records:

- elapsed time and p50/p95 latency
- GET, PUT, DELETE, and LIST operations
- bytes read and written
- cache hits and retained bytes
- failed conditional writes and retries
- final object count and stored bytes

### Run locally

```powershell
npm run benchmark:local
npm run benchmark -- --provider local --profile small --latency-ms 8
```

### Run against S3 or R2 through the S3 API

```powershell
$env:S3_BUCKET = "<bucket>"
$env:AWS_REGION = "us-east-1"
npm run benchmark -- --provider s3 --profile small
```

R2:

```powershell
$env:S3_BUCKET = "<r2-bucket>"
$env:AWS_REGION = "auto"
$env:S3_ENDPOINT = "https://<account-id>.r2.cloudflarestorage.com"
npm run benchmark -- --provider s3 --profile small
```

The benchmark uses the normal AWS credential chain. Do not put credentials in
command arguments or source files.

## Published evidence

Published benchmark artifacts cover:

- authenticated multi-region Chromium runs against the Cloudflare/R2
  reference deployment
- a temporary seven-region current-layout run covering three collection
  sizes, read bundles, covering indexes, scans, writes, contention, and the
  decoded-envelope limit

The current-layout harness is under:

```text
benchmarks/current-regional
```

Generate deterministic fixtures and the regional Node runner with:

```powershell
$env:THIMBLE_BENCHMARK_SOURCE_COMMIT = "<tested commit>"
$env:THIMBLE_BENCHMARK_HARNESS_COMMIT = "<harness commit>"
npm run benchmark:current-regional:generate
npm run benchmark:current-regional:build
```

After collecting the documented result directory structure:

```powershell
npm run benchmark:current-regional:aggregate
npm run benchmark:current-regional:publish
```

See [Benchmarks](BENCHMARKS.md) for the measured table, interpretation,
limitations, and layout decision thresholds.

## Comparative application harness

The repository also contains one deterministic bounded-notes scenario:

```powershell
npm run benchmark:compare:local
```

The checked-in smoke adapters use:

- the local immutable snapshot engine
- Node's in-memory SQLite implementation

Raw JSON is written below the ignored `benchmark-results` directory. These
local timings exercise different architectures and do not establish product
performance or cost superiority.

Cloudflare D1 and Firestore comparisons require matched deployed resources,
regions, datasets, warm-up policy, and evidence capture before their results
can support a public claim.

## What the harness does not model

The harness does not model:

- production-scale authentication traffic
- sustained multi-region write contention
- cross-collection transactions
- search or analytics
- residential last-mile latency
- cost or latency superiority over managed databases
