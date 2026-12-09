# Logical migration

ThimbleDB supports deterministic logical archives for moving application data
into or out of ThimbleDB.

Logical migration is separate from provider backup. A provider backup
preserves encrypted objects and requires the matching master key. A logical
archive contains portable plaintext documents.

## Security warning

Logical archives are not encrypted by default.

Treat an archive like a database export:

- write it to a protected local or encrypted volume
- do not commit it
- do not upload it as a public CI artifact
- remove it after the migration and verification window
- exclude provider tokens, passwords, session cookies, and master keys

Identity mappings and credentials are not included.

## Archive format

Version 1 archives are directories:

```text
archive/
  manifest.json
  collections/
    user%3A123--notes.ndjson
```

The manifest records:

- format and version
- creation time
- source package version
- scope IDs
- collection names
- document counts
- SHA-256 checksums
- whether retained tombstones are included

Collection files are deterministically ordered NDJSON.

Valid collection names containing consecutive dots, such as `notes..v2`,
remain valid archive filenames. Collection paths must still name one file
under `collections/`; traversal paths and symlinked files are rejected.

Records must contain finite JSON numbers. Numeric overflow is rejected rather
than silently turning into `null` during import. A retained tombstone's
`document` must be a live payload without the reserved `__thimbleTombstone`
field.

Programmatic archive creation also rejects sparse arrays rather than emitting
invalid NDJSON. Use explicit `null` array elements when a placeholder is
required.

The optional [Studio TOON export](STUDIO.md#export-format) is a bounded
plaintext representation for external consumers. It is not a logical archive
and cannot be passed to the archive importer. CLI archives and migration
formats remain unchanged.

## Export from ThimbleDB

```powershell
$env:THIMBLE_PROVIDER = "local"
$env:THIMBLE_SCOPE_ID = "user:<id>"
$env:THIMBLE_COLLECTION_LAYOUTS = "notes=snapshot"

npx thimbledb export `
  --scope "user:<id>" `
  --collections "notes,settings" `
  --out ".\private-export"
```

Add `--include-deleted` only when retained tombstones are required.

Retained-deletion deadlines are interpreted as instants at JavaScript Date's
millisecond precision, including valid ISO 8601 offsets. Import preserves the
timestamp strings and archive checksums. Existing imported records use the
same instant-based restore and purge decisions without re-import.

Validate the archive:

```powershell
npx thimbledb validate --archive ".\private-export"
```

## Import into ThimbleDB

Always dry-run first:

```powershell
npx thimbledb import `
  --archive ".\private-export" `
  --mode create `
  --dry-run
```

Write modes:

- `create`: target collections must be empty
- `replace`: archive contents replace the target collection exactly
- `merge`: source records replace matching IDs and retain other target records

Perform the write only after authorities are in maintenance mode:

```powershell
$env:THIMBLE_MIGRATION_QUIESCENT = "true"
npx thimbledb import `
  --archive ".\private-export" `
  --mode create
```

The importer reads the target back and compares full stored content.

Before the first write, the importer preflights the selected mode and active
secondary-index definitions across every target collection. Missing or
mismatched index configuration also fails a dry run. Archive-wide import is
not a cross-collection transaction: later storage or write-limit failures can
still leave a partial import. Keep authorities quiescent and retain a provider
backup until verification is complete.

An export reads a consistent HEAD for each collection independently. Block
writes while exporting when several collections must represent one
application-level point in time.

## JSON, CSV, and lowdb into ThimbleDB

JSON array:

```powershell
npx thimbledb ingest `
  --from json `
  --input ".\notes.json" `
  --scope "user:<id>" `
  --collection "notes" `
  --id-field "id" `
  --out ".\notes-archive"
```

Nested lowdb data:

```powershell
npx thimbledb ingest `
  --from lowdb `
  --input ".\db.json" `
  --path "data.notes" `
  --scope "user:<id>" `
  --collection "notes" `
  --out ".\notes-archive"
```

CSV:

```powershell
npx thimbledb ingest `
  --from csv `
  --input ".\notes.csv" `
  --scope "user:<id>" `
  --collection "notes" `
  --id-field "id" `
  --out ".\notes-archive"
```

CSV fields are imported as strings. Use JSON when types, arrays, or nested
objects must be preserved.

Quoted carriage returns and line feeds are preserved, including in document
IDs. CRLF record delimiters are not field content. A column absent from an
exported record produces a blank cell; inherited properties such as
`constructor` and `__proto__` are not exported as values.

## SQLite into ThimbleDB

The source query is explicit:

```powershell
npx thimbledb ingest `
  --from sqlite `
  --input ".\app.sqlite" `
  --query "SELECT id, title, body, last_modified AS lastModified FROM notes" `
  --id-field "id" `
  --scope "user:<id>" `
  --collection "notes" `
  --out ".\notes-archive"
```

The SQLite adapter uses Node's built-in `node:sqlite` API, which is
experimental in Node.js 22. Use Node 22.13.0 or newer to access it without a
startup flag; Node 22.0.0 does not include it. Earlier Node 22 releases from
22.5.0 require `--experimental-sqlite`, as documented in the
[Node SQLite module history](https://nodejs.org/docs/latest-v22.x/api/sqlite.html).
Prefer a patched, maintained LTS release.

This feature-specific requirement does not raise the core package's Node 22
floor. Importing `thimbledb/migration` does not load SQLite until a SQLite
operation is requested. See [runtime qualification](DEVELOPMENT.md#runtime-qualification)
for the supported capability checks.

## PostgreSQL into ThimbleDB

Install the optional adapter:

```powershell
npm install pg
```

Keep the connection string in an environment variable:

```powershell
$env:DATABASE_URL = "<private connection string>"

npx thimbledb ingest `
  --from postgres `
  --connection-env "DATABASE_URL" `
  --query "SELECT id, title, body, last_modified AS ""lastModified"" FROM notes" `
  --id-field "id" `
  --scope "user:<id>" `
  --collection "notes" `
  --out ".\notes-archive"
```

ThimbleDB does not infer joins, constraints, or relational ownership. The
query must return one JSON-compatible document per row.

## Firestore into ThimbleDB

Install the optional adapter:

```powershell
npm install @google-cloud/firestore
```

Use Application Default Credentials, then run:

```powershell
npx thimbledb ingest `
  --from firestore `
  --project-id "<project-id>" `
  --source-collection "notes" `
  --scope "user:<id>" `
  --collection "notes" `
  --out ".\notes-archive"
```

Collection groups and nested subcollections require separate explicit
migrations.

Firestore-specific values such as timestamps, references, and geopoints must
be mapped to plain JSON values before import.

## Emit data from an archive

JSON:

```powershell
npx thimbledb emit `
  --to json `
  --archive ".\private-export" `
  --scope "user:<id>" `
  --collection "notes" `
  --out ".\notes.json"
```

CSV and lowdb use `--to csv` or `--to lowdb`. lowdb also requires `--path`.

## PostgreSQL and SQLite target format

The default relational export is deliberately lossless:

| Column | Type |
| --- | --- |
| `scope_id` | text |
| `collection_name` | text |
| `document_id` | text |
| `document_json` | JSONB in PostgreSQL, JSON text in SQLite |

This preserves documents without pretending to infer a normalised schema.

PostgreSQL:

```powershell
npx thimbledb emit `
  --to postgres `
  --archive ".\private-export" `
  --connection-env "DATABASE_URL" `
  --table "thimbledb_documents" `
  --scope "user:<id>" `
  --collection "notes" `
  --mode create
```

SQLite:

```powershell
npx thimbledb emit `
  --to sqlite `
  --archive ".\private-export" `
  --out ".\export.sqlite" `
  --table "thimbledb_documents" `
  --scope "user:<id>" `
  --collection "notes"
```

## Firestore target

```powershell
npx thimbledb emit `
  --to firestore `
  --archive ".\private-export" `
  --project-id "<project-id>" `
  --target-collection "notes" `
  --scope "user:<id>" `
  --collection "notes" `
  --mode create
```

External writer helpers capture records and target settings before loading
drivers or awaiting storage. Later edits to the caller's objects do not change
the admitted operation. Records require own, non-empty UTF-8 string IDs and
plain JSON data with finite numbers and dense arrays. SQLite/PostgreSQL scope
and collection bindings must also be valid UTF-8. Unknown write modes fail
before opening a writer. Nested non-JSON host values are rejected before
snapshotting can turn their class instances into plain maps.

Firestore adds its destination-specific constraints: IDs cannot contain `/`,
be `.` or `..`, or use reserved `__...__` names. IDs and field names must be
non-empty and fit 1,500 UTF-8 bytes. Field names cannot be reserved, strings
must fit the API's UTF-8 value limit, and arrays cannot directly contain arrays. A map
inside an array can contain another array. Unpaired UTF-16 surrogates are
rejected instead of becoming different text on the wire. Transform unsupported
data explicitly; the adapter does not rename IDs, flatten arrays or normalise
text.

All Firestore SDK write batches are prepared before target deletion. Batches
retain the 500-document cap and use a conservative 8 MiB estimate below the
10 MiB API request limit. This estimate includes JSON data, per-value protobuf
framing and document-name headroom. It can produce more requests than exact
wire sizing. A single larger estimate gets its own request; Firestore's
per-document and other server-side limits still apply.
See [Firestore quotas and limits](https://firebase.google.com/docs/firestore/quotas)
when qualifying the destination.

Use `replace` only when deleting every existing target document is intended.
It is not one archive-wide transaction: service-side validation, permission
changes, outages or uncertain responses can still leave an empty or partial
target after deletion begins. Quiesce writers, qualify the intended data and
destination configuration, and retain a provider backup until verification is
complete. Do not use this mode when atomic replacement or automatic rollback
is required.

Earlier partial exports or unintended nested documents are not automatically
repaired. Deleting documents in the selected collection does not recursively
delete their subcollections. Recover or clean up those paths only through an
explicit, qualified migration plan and known-good source or backup.

Input copies and preparation retain data proportional to the export, adding
memory and CPU. Keep export sizes bounded. SQLite/PostgreSQL record writes
retain their transactions; original operation errors survive secondary
rollback failures. Adapters await cleanup of their own PostgreSQL/Firestore clients,
including failed connections and conversions. An error around commit or
cleanup is not a durable mutation receipt; reconcile uncertain outcomes.

## What migration does not infer

Migration tooling does not infer:

- relational joins
- foreign keys
- uniqueness constraints
- tenant ownership
- identity linking
- full-text indexes
- vector embeddings
- server-generated fields
- application validation rules

Mapping those concepts requires an application-specific migration plan.
