# Tradeoffs

## Verified behaviour

- Browsers can read immutable object pages through the authority broker.
- Memory and IndexedDB materially reduce repeated network reads.
- ETag revalidation avoids downloading unchanged HEAD objects.
- A successful HEAD response starts a new freshness interval when the response
  completes, so slow 304 responses do not arrive already expired.
- A server write can return enough changed pages to update browser caches.
- Gzip before AES-GCM round-trips in Node and browser-compatible Web Crypto.
- Private object bodies do not contain plaintext JSON.
- Persistent browser cache entries can be encrypted with a non-extractable
  device key.
- Opt-in persistent namespace budgets bound accounted bytes and entries in
  cooperating writers. Browser cases cover quota recovery and online refetch
  after eviction; see [Browser cache budgets](BROWSER-CACHE.md).
- The same envelope, trie, and snapshot code bundles for Node and Cloudflare
  Workers.
- Real R2 conditional writes, external sessions, retained deletion, and
  snapshot migration work on the tested Cloudflare reference deployment.
- Automated browser tests verify that an enabled bounded read bundle reduces
  an eligible cold trie point read from four browser requests to one.
- Unit tests verify that an explicit covered projection can avoid loading the
  full snapshot page and that uncovered fields fall back to full documents.
- Opt-in mutation batches publish up to 20 documents in one collection
  revision and retain immediate browser read-your-writes behavior.
- Current regional evidence shows that cold object reads and large indexed
  writes miss normal interactive latency targets.
- Post-merge regional evidence shows that bounded immutable commits reduce
  index amplification but leave a roughly three-second no-index Snapshot floor
  and a roughly five-second no-index Trie floor in the tested regions.

## Not established by the published evidence

- Lower total cost than a managed database for real user workloads.
- Better end-user latency than D1, Durable Objects, Turso, or Firestore.
- Sufficient operational simplicity for non-specialist developers.
- Safe key rotation at useful scale.
- Reliable production behaviour under multi-region write contention.
- A meaningful reduction in coding-agent database mistakes.
- Stable latency under sustained multi-region writes to one collection root.

## Costs introduced by this design

- Application code must understand eventual cache freshness.
- Key grants and revocation become part of application security.
- A collection root is a write-contention point.
- A mutation batch makes the complete group one retry and conflict unit.
- Batching reduces amortized cost but does not shorten an isolated write.
- Identity-provider availability affects new session creation.
- Garbage collection and lifecycle policy are required.
- Browser storage quotas and eviction differ by browser.
- Persistent cache budgets add a namespace scan to each bounded cache write
  and reduce offline coverage. Local browser measurements do not establish
  end-to-end latency or fewer production quota failures.
- Encrypted object access still exposes ciphertext sizes and traffic patterns
  to the authority and storage provider.
- Search, joins, and aggregate views require derived systems.

Current seven-region evidence found that Trie bundle reduced medium and
large cold point-read p95 relative to direct trie reads, but increased small
profile p95. Snapshot bundles transferred decoded JSON and were not a useful
general optimisation. See [Cloud benchmark evidence](BENCHMARKS.md).

## When to use ThimbleDB

Good candidates:

- mostly idle web applications
- per-user or per-tenant datasets
- catalogues and configuration
- internal tools
- offline-tolerant, read-heavy applications with keyed updates
- applications whose hot working set fits in browser storage

Poor candidates:

- financial ledgers
- high-frequency shared counters
- large cross-tenant queries
- complex relational transactions
- workloads with strict immediate revocation
- applications unable to defend their browser origin against XSS

## Recommended use

Use ThimbleDB for small, mostly idle, read-heavy applications that benefit from
encrypted browser caching and per-user or per-tenant storage scopes. Do not
treat it as a general database replacement. Compare it with a managed database
using the application's real workload before choosing a production data layer.

Production use should assume that warm browser cache hits dominate. Avoid
request-critical flows that depend on cold object reads or large indexed
writes. Use bounded batches for existing bursts, imports, or coordinated
autosave groups rather than delaying unrelated single writes.
