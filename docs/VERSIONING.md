# Versioning and compatibility

ThimbleDB has three version surfaces.

## Package version

The npm package follows semantic versioning after 1.0:

- patch: compatible bug and security fixes
- minor: compatible APIs and optional protocol capabilities
- major: breaking public API or supported-protocol changes

Package version `1.0.0` freezes the documented exports in
[Public package API](PUBLIC-API.md). Semantic versioning applies to the root,
auth, authority, and provider subpaths.

## Version 1.0

Version 1.0 provides:

- Apache-2.0 licensing
- stable documented package and authority exports
- Node and Cloudflare authority implementations
- Entra and generic OIDC identity mapping and administration
- retained deletion and quiescent physical collection
- explicit snapshot/trie recommendations and migration
- TDB1 read compatibility fixtures

Performance is not part of the compatibility guarantee. Published R2 evidence
shows fast warm cache reads, while cold reads and external session creation can
take seconds from distant regions.

## Version 2.0

Version 2 separates cloud storage SDKs from the base package:

- local, browser, and Cloudflare consumers no longer install Azure and AWS
  SDKs
- Azure deployments install `@azure/storage-blob`
- S3 and R2-over-S3 deployments install `@aws-sdk/client-s3`
- provider classes are available from explicit `thimbledb/providers/*`
  subpaths

This is a major release because existing Azure and S3 installations must add a
direct provider dependency before upgrading.

## Version 2.1

Version 2.1 adds compatible application APIs and tooling:

- ready browser connection factory
- typed collections and schema-compatible parsing
- bounded serialisable query expressions
- explicit equality, range, and composite secondary indexes
- code-configured authority layouts and indexes
- loopback-only development identity
- project scaffolding and diagnostics CLI
- versioned logical migration archives
- JSON, CSV, lowdb, SQLite, PostgreSQL, and Firestore migration adapters

No stored TDB1 envelope change is required. Collection HEAD objects gain
optional secondary index references that older clients ignore.

Upgrade all authority instances before enabling indexes. An older authority
can publish a new HEAD without index references because it does not maintain
them. After the rollout, run `npx thimbledb rebuild-indexes` while writes are
quiescent.

## Version 3.0

Version 3.0 adds the optional ThimbleDB Studio frontend and its
authority-managed metadata and maintenance endpoints.

- Studio assets ship in the main npm package.
- Node authorities can serve `/studio/` directly.
- Cloudflare deployments can copy the same assets into their Worker asset
  build.
- Studio APIs remain opt-in.
- Data access still requires explicit scope grants.
- Snapshot HEADs gain authenticated record, tombstone, and decoded-byte
  metadata.
- Trie branches retain string child hashes and gain an optional sibling
  metadata map that version 2 readers ignore.
- Existing collections require `thimbledb migrate-metadata` before bounded
  Studio export, deleted-item listing, or scan queries.

This is a major release because bounded query behavior now fails closed when
legacy collections do not yet contain authenticated size metadata.

## Version 3.1

Version 3.1 adds compatible read and index optimizations:

- authorities may explicitly advertise a bounded point-read bundle endpoint
- clients use one browser request on eligible cold point reads
- clients fall back to individual object reads when the capability is absent
  or bounded limits reject the bundle
- secondary index definitions may declare up to eight covering fields
- typed `.select(...)` projections can use those fields without loading full
  documents

The TDB1 envelope and collection HEAD formats are unchanged. Index pages gain
optional definition and projection fields that older readers ignore. Upgrade
every writing authority before enabling covering fields, then rebuild the
affected indexes while writes are quiescent.

## Version 3.2

Version 3.2 adds compatible bounded write and performance improvements:

- authorities may explicitly advertise bounded mutation batches
- clients can publish 1-20 unique documents and at most 1 MiB of JSON in one
  collection revision through `putMany()`
- authorities that do not enable the capability retain existing single-write
  behavior and do not advertise the endpoint
- range planning applies every supported bound before loading candidates
- bounded immutable commits overlap independent Snapshot, Trie, and index
  uploads while preserving final HEAD publication
- normal decoded object reads and writes fail closed above 16 MiB by default
- mutable HEAD freshness begins when revalidation completes

The stored TDB1, Snapshot HEAD, Trie HEAD, and secondary-index formats are
unchanged. Mutation batching is an optional authority and browser capability,
so older clients continue using ordinary single writes.

## Version 3.3

Version 3.3 adds compatible Kubernetes and container distribution:

- the Node authority image runs as a non-root user and supports a read-only
  root filesystem
- release automation builds `linux/amd64` and `linux/arm64` images with an
  SBOM, provenance, and keyless Sigstore signature
- an OCI Helm chart configures an existing Secret, secure Pod defaults,
  optional Ingress, cloud storage, and explicit capabilities
- unauthenticated `/healthz` and `/readyz` routes support container and
  Kubernetes probes
- required CI installs the chart into `kind` and verifies authenticated
  single writes, mutation batches, and read bundles

The TDB1 protocol, collection layouts, browser API, and object-store contract
are unchanged. The Helm chart and image are optional distribution surfaces.
Existing package, Worker, Lambda, and Container Apps deployments remain
compatible.

## Version 4.0

Version 4.0 adds optional TOON collection exports and changes local filesystem
replacement behaviour:

- Studio's existing session-protected collection export accepts `format=toon`
  on Node and Cloudflare
- NDJSON remains the default and the Studio download format
- TOON output has explicit size, nesting, value-count, and Unicode limits
- local writes use synced same-directory staging followed by replacement
- Trie configuration validation reuses already-loaded secondary-index pages

This is a major release because the local provider now reserves path components
matching `.thimbledb-write-<UUID>.tmp`, case-insensitively, with the hexadecimal
8-4-4-4-12 UUID form. Previously valid keys using that form are rejected and
excluded from listings. Migrate any legitimate matching objects before
upgrading.

Local replacement also creates a new file identity. Custom ACLs, ownership,
extended attributes, timestamps, hard-link relationships, and Windows alternate
data streams are not preserved. Destination symlinks are replaced rather than
written through. Use regular files in a private writable directory and one
`LocalObjectStore` instance per root. See the
[local provider guide](STORAGE-PROVIDERS.md#local-filesystem) for the full
permissions, interruption, and durability limits.

The TOON option itself is compatible and opt-in. It does not change the TDB1
envelope, stored JSON representation, collection layouts, typed query results,
or CLI migration archives. Existing TDB1 collections do not require a
storage-format rewrite for this release. TOON is not a storage format or an
import format.

Use TOON only when the downstream consumer accepts it. Flat, similarly shaped
records can share field headers, but token savings and model accuracy depend on
the data and consumer and are not guaranteed. See
[Studio exports](STUDIO.md#export-format) and
[AI context](use-cases/AI-CONTEXT.md) for selection and access boundaries.

## Object protocol version

`TDB1` is stored in every object envelope. Protocol compatibility is separate
from npm package version.

Committed fixtures under `protocol-fixtures/v1` must remain decodable by every
release that claims TDB1 read compatibility. Tests decode the fixtures in Node,
Chromium, Firefox, and WebKit.

Changing the envelope header, authentication data, compression interpretation,
or key identifier rules requires a new protocol version or an explicitly
compatible extension.

Decoded-size enforcement does not change the TDB1 wire format. A reader may
reject an otherwise valid envelope when its decoded payload exceeds the
reader's configured safety limit. Normal ThimbleDB authority and browser
wrappers default to 16 MiB per decoded object.

## Key versions

`THIMBLE_KEY_VERSION` selects the write key. Historical versions listed in
`THIMBLE_READ_KEY_VERSIONS` remain readable.

The `npm run migrate:keys` command rewrites selected live collections under the
current write key. Old objects are retained until an operator-approved offline
cleanup.
