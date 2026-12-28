# Changelog

All notable changes will be documented in this file.

The format follows Keep a Changelog and the package uses semantic versioning.

## Unreleased

- Pinned the private website's `domutils` dependency to `4.1.2` to address
  nested-feed media duplication and quadratic DOM traversal, with RSS,
  Atom and traversal regressions. The database library's runtime dependencies
  are unchanged.

- Updated the checked-in local-notes and Cloudflare examples from ThimbleDB
  2.x to the published 4.1.0 package, with matching compatibility guidance.

- Pinned the private website's SVG selector parser to `css-what` 8.1.0 through
  a temporary site-only override, with nesting, escaping and optimizer
  compatibility regressions. The database library's runtime dependencies are
  unchanged.

## 4.1.0 - 2026-12-17

- Updated the locked Vite development/build dependency from 7.3.7 to 7.3.8,
  including the upstream escaping fix for virtual-module error stubs.

- Preflighted external migration modes, JSON records and UTF-8 target keys
  before opening writers. Adapter inputs are captured before asynchronous
  work, so caller edits cannot redirect an admitted operation. Owned
  PostgreSQL/Firestore client cleanup is awaited on success and failure; rollback
  or cleanup failures no longer hide the primary operation error.

- Validated Firestore document IDs, field names, UTF-8 text and known value
  constraints before mutation. All SDK writes are prepared before target
  deletion. Write batches use a conservative byte budget as well as the
  existing 500-document cap, avoiding oversized requests made from valid
  individual documents. Copies, preparation and smaller batches can add
  memory, CPU and requests. Replacement remains non-atomic and requires
  destination verification and backups.

- Rejected sparse or inherited array positions in projections, index
  declarations/pages, query groups/orderings and JSON migration records.
  Missing positions no longer select the literal `undefined` field or
  become exported `null` values.

- Added a raw-string tie-breaker for distinct IDs that compare equally
  under locale collation. Scan/index plans now choose the same limited
  records for those IDs, including explicit descending ID ordering.
  Scalar-field collation and stored encodings are unchanged.

- Preserved Unicode and whitespace-sensitive tenant scopes in mutation
  headers through an explicit UTF-8 escape. Existing ordinary header values
  and literal percent characters retain their meaning. Decoded values still
  require the same exact write grant; older authorities reject escaped
  values rather than using a default scope.

- Kept whole document IDs `.` and `..` out of URL path normalisation.
  Browser writes, deletes, restores and point bundles use query selectors
  for these IDs. Restoring `.` no longer overwrites a document named
  `restore`. Upgrade the SDK and authority together; previously overwritten
  records are not automatically recovered.

- Kept unknown `/api` routes out of browser asset fallbacks, including the
  Worker `/api` root. Unavailable point-bundle endpoints return JSON 404
  responses so clients can use ordinary object reads.

- Normalised leading and trailing `/` in `PrefixObjectStore` namespaces
  consistently for listings, reads and writes, without including sibling
  namespaces.

- Captured browser query expressions and projection fields before asynchronous
  reads, including typed collection fallbacks. Later caller edits no longer
  change an admitted query. Sparse boolean expression groups are rejected.
  Input snapshots add allocation and CPU proportional to query data.

- Bound key-expiry timers and broadcast channels to client lifetime. Retired
  clients ignore late authentication and channel side effects; long deadlines
  are rechecked instead of expiring at the timeout clamp. Automatic key expiry
  clears only its local context. Explicit logout still performs authority-wide
  cache cleanup and peer notification, including after local disposal.

- Gave each key-grant request its own raw scope material through response
  serialization, then cleared those buffers. Scope-cache eviction no longer
  zeroes an in-flight grant when diagnostics is enabled. Grants perform fresh
  derivation; authorisation, expiry and historical-key selection are unchanged.

- Fenced late Node `CachedObjectStore` fills after writes, deletes, errors,
  clears and policy changes. Overlapping mutations no longer publish a stale
  completion order. Cached bytes and returned buffers are independently owned,
  and empty delegate keys no longer block budget eviction. Conservative
  invalidation and copying can add reads, CPU and allocation.

- Rejected non-finite numbers, sparse arrays and malformed raw-engine document
  identities before publication. Canonical encoding no longer emits malformed
  JSON for array holes. Browser writes capture their serialized payload before
  asynchronous checks, and document/index writers share an admitted snapshot.

- Preserved Node-compatible unencrypted envelopes and public content addresses
  during Worker administrator layout migration. This does not automatically
  repair public data incorrectly encrypted by earlier maintenance.

- Compared JSON objects by their own members for `eq`, `ne`, `in` and array
  `contains`, including distinct Unicode keys that collate equally. Object
  insertion order no longer changes those results. String comparison,
  ordering, planning and valid stored bytes are unchanged.

- Fixed browser delete and restore requests splitting slash-containing document
  IDs into route segments. Complete IDs are encoded independently from the
  restore action, preventing dot segments from targeting a different document.

- Kept public collections unencrypted during layout migration and retention
  maintenance. Key rotation now rejects the unencrypted public scope before
  opening its data store.

- Preflighted every archive import target's active secondary-index definitions,
  including dry runs, before replacing any collection. Missing or mismatched
  definitions no longer cause an avoidable partial import.

- Allowed consecutive dots inside archive filenames for valid collection names
  such as `notes..v2`, while retaining path-traversal rejection. Archive validation
  now rejects non-finite numeric values and retained payloads containing the
  reserved tombstone field, before they can be imported.

- Fixed retained-deletion deadlines being compared as text in trie and
  snapshot collections. Existing imported timestamps with offsets or
  different fractional precision now use their actual instants for restore
  and purge decisions. Stored timestamps and archive checksums are unchanged.

- Fixed CSV migration exports fabricating values for missing prototype-named
  fields and CSV imports stripping carriage returns from quoted data,
  including document IDs. Missing fields export as blank cells, and CRLF
  record delimiters remain separate from quoted content.

- Matched local object listings by lexical key prefix, including partial names,
  same-prefix siblings and exact files. Append `/` for directory-boundary
  matching. Traversal prunes unrelated subtrees and retains staging-file and
  namespace filtering. Prefixes beneath files return no descendants.
  Existing local path/case limitations remain; parent enumeration can add I/O.
  No write, locking, storage format or cloud adapter policy changes.

- Initiated best-effort cancellation of discarded HTTP object and bundle
  response bodies. Missing/fallback/error outcomes, successful consumption,
  conditional reads and request policy are preserved. Cancellation promises
  are not awaited, and cleanup failures do not replace the status outcome.
  Custom fetch implementations must treat their responses as reader-owned.
  This adds no body-size limit, timeout, retry or connection-reuse guarantee.

- Fixed collection-keyed browser layout/index and engine index options reading
  inherited properties as settings. Legal names such as `constructor` and
  `__proto__` now use the existing defaults when no own entry exists.
  Own/null-prototype entries, getters, formats and existing-index mismatch
  guards are preserved. Programmatic inherited settings must become own entries.

- Coalesced overlapping same-key persistent reads within a tiered cache,
  excluding `/HEAD.json` and `/current.json` publication metadata. Waiters
  retain independent entries, per-caller metrics and mutation fences; settled
  reads are forgotten. Native controlled cases reduce IndexedDB gets and
  decryptions while adding explicit ownership copies. Custom hooks share a
  snapshot/failure and run per generation rather than per caller. Public
  options, defaults, encrypted formats and independent metadata reads are unchanged.

- Extended same-client immutable-read coalescing through lifecycle-checked
  cache publication for snapshots, secondary indexes and trie nodes. Followers
  no longer duplicate fetches during the publication gap or publish the same
  overlapping fetch separately. Cache lookup still precedes joining, settled
  fills are forgotten, and caller ownership, policies, remote errors and independent
  keys/clients are preserved. Pending values and waiters remain live until
  publication settles. Public options, defaults and stored formats are unchanged.

- Fixed query comparisons, ordering and projections reading inherited
  JavaScript properties as document data. Missing optional fields such as
  `toString` no longer cause clone/sort errors, and absent `__proto__` fields
  no longer match inherited empty objects. Own shadowing values remain
  supported. Existing reserved index/projection names, formats, public APIs,
  planner, collation and limits are unchanged.

- Fixed an empty raw memory-cache key blocking LRU eviction when eldest.
  Entry/byte budgets now evict it normally; empty keys remain supported.
  Direct raw caches and shared roots containing such a key are affected.
  Factory-generated encoded keys are nonempty. Correct enforcement can add
  eviction work and later cache misses. Public options, accounting, defaults
  and persistent-cache policy are unchanged.

- Coordinated custom-persistent namespace wrappers sharing the same immediate
  delegate object and encoded namespace within one loaded module. Registry
  updates no longer lose settled peer writes; complete same-key mutations and
  namespace cleanup preserve order. Failed cleanup drains started deletes
  before releasing its barrier. Idle bookkeeping is removed. Registry
  contention, queued references and cleanup-error delay are costs. Distinct
  delegate identities, module copies, tabs, direct writes, reads and shared
  memory remain uncoordinated. Public options, formats and the default
  IndexedDB path are unchanged.

- Guarded failed-decryption cleanup against deleting a changed committed
  persistent-cache row. Eligible concrete built-in reads compare known
  metadata and encrypted bytes in the same transaction as any delete.
  Unchanged corrupt data is still removed; successful reads, ordinary misses,
  public deletion and stored formats are unchanged. Cleanup adds a failure-path
  lookup and result/comparison work. Subclasses, delete overrides and non-binary
  original snapshots retain unconditional cleanup and its replacement races.

- Ordered admitted persistent-cache mutations within each tiered cache.
  Same-key operations wait for predecessors; all-cache clear and destruction
  wait for earlier work and fence later admitted mutations. Unrelated keys
  remain independently runnable, with immediate memory updates and existing
  failure behaviour. This adds promise scheduling and pending-work retention,
  not cross-instance ordering, read linearizability or durable logout.
  Public options and stored formats are unchanged. Each admitted mutation makes
  one adapter call; no entry clone or retry is added.

- Removed unbounded historical-key tracking from recognised concrete built-in
  memory namespace chains. Scoped clearing snapshots resident keys and now
  includes values written by same-namespace peer or previous wrappers while
  preserving other scopes. Unrecognised custom subclasses and module copies
  retain delegated tracked-key cleanup and its potentially unbounded history.
  Public options, limits, persistent operations and stored formats are unchanged.

- Rejected oversized memory-cache entries before cloning or insertion, rather
  than evicting unrelated residents to make room for an object that cannot fit.
  Oversized replacements still remove their old same-key value. Returned
  values, persistent operations, cache policies and default limits are unchanged.

- Prevented pending persistent-cache reads from restoring memory values
  invalidated by an intervening local write, delete, clear or policy change.
  Invalidated reads use current memory or return a miss. Unrelated keys and
  storage calls are unchanged; this read-invalidation rule does not provide
  cross-instance consistency or cover reads begun during unfinished mutations.

- Isolated mutable browser read results from shared immutable-object reads.
  Point reads, scans and queries return independent nested document values.
  Queries copy documents after filtering and limits, and projections copy
  selected fields. Bundle results retain one document copy per caller.
  Shared transport, public options and stored formats are unchanged.

- Guarded Trie and Snapshot HEAD cache publication against delayed 200/304
  responses replacing newer visible revisions or restoring obsolete validators.
  Individual HEAD responses are validated before insertion. Client-local
  publication and invalidation ordering also applies without Web Locks.
  Failed bundle cache writes drain before later publication. TTLs, public
  options and stored formats are unchanged. Physical restores that lower
  revisions require cache invalidation.

- Coalesced overlapping cold point-read bundles for the same document within
  one browser client lifecycle. Returned documents remain independently
  mutable, settled requests are forgotten, and newer cached writes retain
  precedence. Read bundles remain opt-in; configuration and stored formats
  are unchanged. Published local request/byte evidence and browser qualification.

- Separated the Node 22 library runtime floor from development-tool requirements:
  Node 22.12.0 for the generated Vite app and 22.23.4 for the static website.
  Added packed-consumer runtime qualification and documented the optional
  SQLite adapter's feature-specific requirement. No storage format, CI matrix,
  container runtime or deployment default changed.

- Added an optional `onRequestDiagnostics` callback to Node and Worker
  authorities for immutable request-local store observations, selected phase
  timings, and actual CAS retry starts. Bounded labels exclude raw paths,
  identifiers, credentials, documents, and error messages.
- Kept diagnostic delivery outside the awaited request result, with handled
  sink failures and a one-second Worker keepalive budget. Diagnostics remain
  disabled by default; storage formats, response payloads, and retry policy
  are unchanged. Published reproducible local overhead and workerd evidence.

- Added opt-in `persistentCacheLimits` for the built-in encrypted IndexedDB
  cache, with transactional per-namespace byte/entry budgets and coarse check
  recency eviction. Existing persistent caching remains the default.
- Added one bounded namespace eviction-and-retry cycle for recognised quota
  errors, followed by the existing memory-only fallback on failure.
- Exposed persistence availability, eviction, quota-retry, recovery, and
  oversized-write diagnostics. Budgets retain device keys and do not change
  authentication, logout cleanup, stored protocols, or browser persistence
  permission requests.
- Published reproducible Chromium, Firefox, and WebKit cache measurements
  showing bounded growth and the added IndexedDB write cost.

## 4.0.0 - 2026-11-30

- Added explicit `format=toon` downloads to the existing session-protected
  Studio collection export API on Node and Cloudflare. NDJSON remains the
  default; storage, typed query results, and CLI archives are unchanged.
- Bounded TOON output to 16 MiB, depth 64, and 250,000 JSON values, with
  explicit errors for unsupported Unicode and no silent format fallback.
- Replaced in-place local object writes with synced same-directory staging and
  replacement, retaining single-instance conditional-write limits. Local key
  components matching `.thimbledb-write-<UUID>.tmp` are now reserved; migrate
  existing matches before upgrading. Staging files stay outside listings.
  This does not establish power-loss durability.
- Reused Trie secondary-index pages already loaded during configuration
  validation, removing one object-store read per configured index without
  changing stored protocol objects.
- Corrected GHCR visibility guidance after the first image and chart packages
  inherited public access without a manual settings change.

### When TOON export is useful

Use the optional export when an external tool or model-context workflow already
accepts TOON, for example a small collection of approved reference facts,
catalogue rows, or task-state records. Flat, similarly shaped records can share
field headers. Measure the actual output and tokenizer; fewer tokens, lower
cost, and better model accuracy are not guaranteed.

The export contains the whole live collection, without filtering or projection.
Use a dedicated approved-context collection or typed queries when only selected
records or fields should be disclosed. Exported data is plaintext and document
content remains untrusted. There is no automatic model integration or TOON
import. Keep NDJSON for existing consumers and CLI migration archives.

### Upgrade from 3.x

This is a major release because local staging names are now reserved and local
replacement changes file identity. Before upgrading, migrate legitimate local
objects with path components matching `.thimbledb-write-<UUID>.tmp`, using the
case-insensitive hexadecimal 8-4-4-4-12 UUID form. Do not rely on preserved
ownership, custom ACLs, extended attributes, timestamps, hard links, alternate
data streams, or writes through destination symlinks. See the
[local provider guide](docs/STORAGE-PROVIDERS.md#local-filesystem).

Use one local store instance per root in one process. Atomic replacement does
not add multi-process coordination or establish power-loss durability. The
TDB1 envelope, stored JSON, collection layouts, and normal browser APIs are
unchanged; no storage-format rewrite is required for this release.

## 3.3.0 - 2026-09-28

- Added a secure OCI Helm chart for deploying the Node authority to
  Kubernetes with an existing Secret, non-root execution, read-only root
  filesystem, RuntimeDefault seccomp, dropped capabilities, optional Ingress,
  and explicit local-development storage.
- Added release automation for signed `linux/amd64` and `linux/arm64` GHCR
  images with provenance and an SBOM, plus a signed OCI Helm chart and
  downloadable chart archive.
- Added unauthenticated `/healthz` and `/readyz` probes to the Node and
  Cloudflare authorities with bounded no-store responses.
- Added required Helm rendering and `kind` smoke coverage for OIDC login,
  capability discovery, an authenticated write, a mutation batch, and a read
  bundle.
- Documented same-origin Kubernetes routing, cloud storage requirements,
  workload identity, digest pinning, signature verification, upgrades,
  scaling limits, and GHCR visibility verification.

## 3.2.0 - 2026-09-28

- Added opt-in bounded mutation batches for up to 20 documents and 1 MiB of
  JSON through typed `putMany()` APIs, with one atomic collection revision,
  HEAD-last durability, bounded browser cache updates, and no silent fallback
  to separate writes.
- Published a post-merge 1,008-write scaling matrix across seven regions,
  three collection sizes, and zero, one, and two indexes, including three
  retained R2 failures and the historical comparison.
- Applied every supported lower and upper bound from a conjunctive range query
  before loading secondary-index candidates.
- Bounded parallel secondary-index uploads to three operations, overlapped
  independent immutable Snapshot or Trie writes, and kept HEAD as the final
  awaited compare-and-swap.
- Started the mutable-HEAD freshness interval when a successful fetch or
  conditional revalidation completes, preventing slow 304 responses from
  arriving already expired.
- Bounded normal authority and browser envelope reads to 16 MiB decoded by
  default, with explicit per-wrapper overrides for advanced integrations.
- Rejected oversized writes before storage and stopped gzip decompression as
  soon as the configured decoded limit is exceeded.
- Published a 3,808-operation current-layout benchmark across seven regions,
  three collection sizes, read bundles, indexes, scans, writes, and
  simultaneous multi-region contention.

## 3.1.0 - 2026-09-25

- Added opt-in bounded point-read bundles that reduce cold trie and snapshot
  reads to one browser request when the authority advertises the endpoint.
- Kept automatic fallback to the existing encrypted-object path for older
  authorities, legacy metadata, and bundles above the four-object or 4 MiB
  decoded limits.
- Added explicit covering fields to declared secondary indexes.
- Bounded each covering projection to 64 KiB and every immutable index page to
  4 MiB before changed document objects are written.
- Added typed query projections through `.select(...)`; covered queries can
  return declared fields from the index without loading full documents.
- Kept full-document reads for ordinary queries and whenever a predicate,
  ordering field, or selected field is not covered.
- Documented embedded and separately deployed authority topologies and their
  operational tradeoffs.

## 3.0.0 - 2026-09-25

- Added the optional ThimbleDB Studio management frontend to the npm package.
- Added explicit-scope collection discovery, layout and revision metadata,
  index-health inspection, retained-deletion listing, and checksummed NDJSON
  export.
- Added read-only-first document browsing, bounded query construction, query
  plan display, guarded editing, deletion, and restore.
- Added guarded index rebuild and expired-deletion purge actions.
- Added direct Node hosting at `/studio/` and a CLI command for copying the
  same assets into Cloudflare or another static host.
- Required explicit scope write access in addition to `thimble.admin` for
  scope maintenance operations.
- Added authenticated snapshot and trie metadata for pre-read record,
  tombstone, and decoded-byte bounds.
- Added `thimbledb migrate-metadata` for upgrading existing collections while
  authorities are quiescent.

## 2.1.0 - 2026-09-24

- Added a ready browser client factory and used it in the reference browser.
- Added typed collections, schema-compatible parsing, fluent bounded queries,
  direct ID planning, and explicit local predicates.
- Added developer-declared equality, range, and composite secondary indexes
  published atomically through collection HEAD records.
- Added code-configured Node and Cloudflare authority layouts and indexes.
- Added a loopback-only, non-production development identity.
- Added the `thimbledb create` scaffolder and `thimbledb doctor`.
- Added maintained Node and Cloudflare GitHub template repositories.
- Added an Entra scope and application-role manifest generator.
- Documented OIDC service-principal access and the global admin-key boundary.
- Regenerated system diagrams for queries, indexes, migration, service
  identities, cache isolation, and key rotation.
- Namespaced custom caches by authority and scope.
- Prevented indexed maintenance from silently dropping index references.
- Added stale-client detection for active scope-key rotation.
- Added versioned checksummed logical archives with dry-run, create, replace,
  and merge imports.
- Added JSON, CSV, lowdb, SQLite, PostgreSQL, and Firestore migration adapters.
- Added a reproducible comparative application harness without product
  superiority claims.

## 2.0.0 - 2026-09-24

- Split local, Azure Blob, and S3 adapters into explicit provider exports.
- Changed Azure and AWS SDKs from mandatory dependencies to optional peer
  dependencies.
- Made the Node authority load cloud adapters only when their provider is
  selected.
- Added package verification for the lightweight base install and provider
  installs.
- Kept the supplied generic and AWS container images self-contained by
  installing their required runtime adapters explicitly.
- Corrected the npm publishing guide to describe signed provenance for the
  public repository.

## 1.0.5 - 2026-09-24

- Added an npm trusted-publishing workflow using GitHub Actions OIDC.
- Added first-publish, trusted-publisher, token-restriction, and release
  instructions.

## 1.0.4 - 2026-09-24

- Removed the hosted reference domain from tracked documentation, benchmark
  tooling, and evidence metadata.
- Switched README branding to the checked-in logo asset.
- Changed the repository homepage to the GitHub repository.

## 1.0.3 - 2026-09-24

- Added a workload fit guide for small vibe-coded applications.
- Added six complete use-case guides with data models, layout choices,
  examples, scaffold prompts, caveats, and validation checklists.
- Documented the workloads that should use a relational, search, analytics, or
  real-time system instead.

## 1.0.2 - 2026-09-24

- Added Cloudflare, Node, and browser quickstart guides.
- Added copy-paste implementation, deployment, migration, and review prompts
  for coding tools.
- Updated README branding and repository metadata.

## 1.0.1 - 2026-09-24

- Rewrote public documentation for application developers and operators.
- Renamed the proof-of-concept guide to the evaluation harness.
- Limited published benchmark documentation to live Cloudflare R2 browser
  measurements.

## 1.0.0 - 2026-09-24

- Added a typed package export surface for browser, protocol, trie, envelope,
  authentication, and authority APIs.
- Added Cloudflare, local, Azure, and AWS authority deployments.
- Added Entra and generic OIDC token exchange with stable internal user
  mappings.
- Added TDB1 protocol fixtures and Chromium, Firefox, and WebKit tests.
- Added historical key reads and a collection key-migration command.
- Disabled destructive garbage collection in production engines.
- Added bounded request parsing, trusted proxy handling, and provider-backed
  external-identity rate limits.
- Hardened logout/cache races, external identity refresh, and first-use key
  creation.
- Removed local password accounts and delegated credentials, recovery,
  verification, passkeys, and MFA to Entra or another OIDC provider.
- Added an external-auth migration that preserves internal user IDs while
  removing legacy password material, local identity indexes, and sessions.
- Added dual-proof identity linking, provider-role administration, internal
  access assignments, and full-session revocation.
- Added retained deletion, restoration, user/tenant scope erasure, and
  explicitly quiescent physical collection.
- Added browser-compatible immutable snapshots, advisory trie/snapshot
  selection, maintenance-mode migration, and live adaptive deployment.
- Added reusable Node and Cloudflare authority package exports.
- Added Apache-2.0 licensing, the ThimbleDB logo, a live Cloudflare/R2
  deployment, and raw three-region R2 browser evidence.

## 0.1.0

- Initial storage-engine implementation and benchmark harness.
