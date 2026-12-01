# ThimbleDB Studio

ThimbleDB Studio is an optional management frontend shipped in the
`thimbledb` npm package. It runs against the same application authority and
uses the same OIDC sessions, CSRF checks, scope grants, browser keys, layouts,
and indexes as application code.

Studio never receives object-storage credentials or an authority write key.
The `thimble.admin` role enables administrative operations but does not grant
access to every data scope.

![ThimbleDB Studio showing a read-only tenant scope, a bounded indexed query, and product documents](https://thimbledb.com/assets/studio-1600.webp)

The screenshot uses demo data. Studio remains read-only until the selected
scope ID is explicitly confirmed for that browser session.

## Capabilities

Studio provides:

- OIDC and local-development sign-in
- explicit scope selection with visible permissions
- authority-declared collection discovery
- document browsing through bounded queries
- point, index, and scan plan display
- collection layout, revision, and index-health details
- JSON document creation and editing
- retained deletion and restore
- deterministic checksummed NDJSON export
- explicit TOON export through the same bounded API
- configured secondary-index rebuild
- expired tombstone purge
- a downloadable browser-session action log

The action log is not a durable server audit trail.

## Read-only by default

Every Studio session begins in read-only mode. A user must type the selected
scope ID before mutation controls are enabled for that browser session.

The authority still enforces permissions:

- browsing, query, deleted-document listing, and export require `read`
- document writes, deletion, and restore require `write`
- Studio index rebuild and deletion purge require `thimble.admin` plus explicit
  `write` access to the selected scope
- index rebuild also requires authority maintenance mode

An administrator cannot select or operate on an ungranted user or tenant
scope.

## Node authority hosting

Enable Studio through code:

```ts
import {
  startNodeAuthority,
} from "thimbledb/authority/node";

await startNodeAuthority({
  studio: true,
  studioOrigin: "https://database.example.com",
  collections: ["notes", "settings"],
  collectionLayouts,
  collectionIndexes,
});
```

Or use environment settings:

```powershell
$env:THIMBLE_STUDIO = "true"
$env:THIMBLE_STUDIO_ORIGIN = "https://database.example.com"
$env:THIMBLE_COLLECTIONS = "notes,settings"
```

Open:

```text
https://database.example.com/studio/
```

The Node authority serves the Studio assets included in the installed npm
package. Local authorities default the Studio origin to their own loopback
host and port.

Serve or proxy the application and Studio through the same browser origin.
Browser cache storage and logout coordination are origin-scoped. The generated
starter proxies both `/api` and `/studio` through Vite during development.

## Cloudflare hosting

Enable the Studio API in the Worker:

```ts
import {
  createCloudflareAuthority,
} from "thimbledb/authority/cloudflare";

export default createCloudflareAuthority({
  studio: true,
  studioOrigin: "https://database.example.com",
  collections: ["notes", "settings"],
  collectionLayouts,
  collectionIndexes,
});
```

Build the host application, then copy the package-owned assets into the Worker
asset directory under `studio`. For the repository's reference Wrangler
configuration:

```powershell
npm run build:client-assets
```

An application whose Wrangler asset directory is `dist` would instead use
`dist\studio`.

The Worker should use `run_worker_first: true` so `/api/*` requests reach the
authority before static asset fallback.

Environment-only configuration can use:

```text
THIMBLE_STUDIO=true
THIMBLE_STUDIO_ORIGIN=https://database.example.com
THIMBLE_COLLECTIONS=notes,settings
```

`THIMBLE_STUDIO_ORIGIN` is an additional exact origin accepted for
state-changing Studio requests. Do not use a wildcard.

## Collection discovery and limits

Studio combines:

- the authority's explicit `collections` option or
  `THIMBLE_COLLECTIONS` list
- code or environment-configured collection layouts
- configured index definitions

This bounded catalog avoids scanning every object in storage. It never lists
another scope. Collections that use the default trie layout and have no
indexes must be named explicitly:

```ts
await startNodeAuthority({
  studio: true,
  collections: ["notes", "settings"],
});
```

Safety bounds:

- collection metadata is loaded in pages of at most 20 collections
- deep index validation loads one index at a time
- index health refuses pages above 4 MiB
- deleted-document listing stops above 1,000 tombstones
- snapshot deleted-document and export reads reject from authenticated HEAD
  metadata before downloading pages above 16 MiB
- trie deleted-document and export reads reject from authenticated branch
  metadata before loading leaves above 16 MiB
- one Studio export stops above 10,000 stored documents
- normal queries retain their configured `maxScanDocuments` bound

Use the CLI migration tools for larger exports.

## Upgrade existing collections

Collections written before version 3 do not contain authenticated snapshot or
trie size metadata. Normal point reads remain compatible, and version 2
readers continue following trie child hashes.

Before using bounded Studio scans, deleted-item listing, export, or index
rebuild on an existing collection:

```powershell
$env:THIMBLE_MIGRATION_QUIESCENT = "true"
$env:THIMBLE_SCOPE_ID = "user:<id>"
$env:THIMBLE_COLLECTIONS = "notes,settings"
$env:THIMBLE_COLLECTION_LAYOUTS = "notes=snapshot,settings=trie"
$env:THIMBLE_COLLECTION_INDEXES = '{"notes":[{"name":"by-title","fields":["title"],"mode":"equality"}]}'
npx thimbledb migrate-metadata
```

Supply the complete active index configuration for indexed collections. The
migration rewrites the same stored records and verifies full equality.

## Index maintenance

Studio displays each configured index as:

- `ready`
- `empty`
- `missing`
- `mismatch`

The index table also shows explicitly declared covering fields. Studio queries
continue returning full documents; application code opts into covered
projections through typed `.select(...)`.

Applying configured indexes is an explicit maintenance operation. It may add,
remove, or redefine index pages while preserving and verifying every stored
record. Ordinary writes and other maintenance paths refuse index-set drift.

## Export format

The Studio download control continues to produce deterministic NDJSON.
Node and Cloudflare authorities also support an explicit TOON representation
through the same session-protected endpoint:

```text
GET /api/studio/scopes/:scopeId/collections/:collection/export
GET /api/studio/scopes/:scopeId/collections/:collection/export?format=toon
```

Omitting `format`, or specifying `format=ndjson`, preserves the existing
NDJSON response. `format=toon` returns a `.toon` attachment using the official
`@toon-format/toon` 4.4 encoder. Other values, empty values, and repeated
`format` parameters are rejected. The `Accept` header does not select a
format.

Both formats contain the same live documents, ordered by document ID.
Retained tombstones are excluded. TOON represents the documents as a root
array, including an empty array when the collection has no live documents.
It uses the encoder's default comma delimiter and two-space indentation.
Each non-empty output ends with a newline.

| Response | NDJSON | TOON |
| --- | --- | --- |
| Content type | `application/x-ndjson; charset=utf-8` | `text/toon; charset=utf-8` (provisional media type) |
| Download extension | `.ndjson` | `.toon` |
| `x-thimble-records` | Live document count | Live document count |
| `x-thimble-sha256` | SHA-256 of the UTF-8 response body | SHA-256 of the UTF-8 response body |

Exports require Studio to be enabled, a valid session cookie, and an explicit
`read` grant for the requested scope. Responses use `Cache-Control: no-store`.
For an already authenticated same-origin application:

```ts
const response = await fetch(
  `/api/studio/scopes/${encodeURIComponent(scopeId)}` +
    `/collections/${encodeURIComponent(collection)}/export?format=toon`,
  { credentials: "same-origin", cache: "no-store" },
);
if (!response.ok) {
  throw new Error(`Export failed with status ${response.status}`);
}
const toon = await response.text();
```

The existing bounds of 10,000 stored records and 16 MiB of decoded collection
pages apply to both formats. Retained tombstones count towards the stored
record bound. TOON additionally rejects:

- output above 16 MiB of UTF-8, including the final newline
- JSON depth above 64, with the export array at depth zero
- more than 250,000 JSON values, counting the export array, documents,
  nested containers, and leaf values
- unpaired UTF-16 surrogates in string values or object keys

Object keys are checked for valid Unicode but are not counted as JSON values.
These additional TOON bounds do not change NDJSON behaviour. Encoding completes
before the response is sent; failures never return a partial download or
silently switch formats.

| Status | Error code | Action |
| --- | --- | --- |
| `400` | `invalid_export_format` | Specify `format=ndjson` or `format=toon` exactly once, or omit it |
| `413` | `studio_limit` | Reduce the collection or use the CLI migration tools for larger exports |
| `422` | `unsupported_export_value` | Use NDJSON for stored strings or keys containing unpaired surrogates |

TOON is an optional representation for consumers that already accept
[TOON](https://github.com/toon-format/toon). It changes neither TDB1 storage,
encryption, ordinary reads and writes, nor the typed query API. The encoder
dependency is installed with the package and loaded on demand for TOON
exports; it is excluded from the browser/core entry point.

Use NDJSON logical archives for backup, migration, retained deletions, or
imports. TOON export is not an archive, and there is no TOON import endpoint
or CLI format. Large or deeply nested collections are a poor fit for this
bounded endpoint. Smaller prompts, lower token costs, and better model
accuracy are not guaranteed; evaluate the actual data, tokenizer, and
consumer before choosing a representation. Exported document content remains
untrusted input to any downstream model.

The export contains plaintext application data. Protect it like any database
export and remove it after use. Exporting does not send data to a model or
another external service.

For multi-collection archives, imports, dry runs, and external database
adapters, use [Logical migration](MIGRATION.md).

## Deliberate limits

Studio is not:

- a SQL console
- a storage-account browser
- a cross-scope search engine
- an unrestricted administrator bypass
- a durable audit service
- a replacement for provider backup and monitoring

It is a management view over documented ThimbleDB authority capabilities.
