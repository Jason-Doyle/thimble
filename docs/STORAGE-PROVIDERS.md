# Storage providers

Object storage is an implementation layer beneath the ThimbleDB protocol. The
browser cache, envelope format, trie/snapshot layouts, key scopes, and write
semantics do not depend on one cloud.

## Provider contract

Every provider implements four operations:

```ts
interface ObjectStore {
  get(key: string): Promise<StoredObject | null>
  put(
    key: string,
    bytes: Uint8Array,
    conditions?: {
      ifMatch?: string
      ifNoneMatch?: boolean
    }
  ): Promise<{ etag: string }>
  delete(key: string): Promise<void>
  list(prefix: string): Promise<string[]>
}
```

The two conditional-write modes are load-bearing:

- create an immutable object only when its key does not already exist
- replace HEAD only when its current ETag matches

A provider that cannot enforce both operations atomically is not a safe
multi-writer backend.

## Supported providers

| Provider | Position | Write integration | Browser read integration |
| --- | --- | --- | --- |
| Cloudflare R2 | Preferred reference provider | Native Worker R2 binding | Authenticated Worker broker |
| Local filesystem | Development and single-process use | In-process file adapter | Same-origin authenticated broker |
| Azure Blob Storage | Supported secondary provider | Azure SDK and conditional blob writes | Authenticated authority broker |
| Amazon S3 | Supported secondary provider | AWS SDK and IAM role | Authenticated authority broker |
| S3-compatible storage | Requires conformance testing | S3 endpoint adapter | Provider-specific |

The base `thimbledb` install does not include cloud provider SDKs. Install only
the adapter required by a Node deployment:

```powershell
# Azure Blob
npm install thimbledb @azure/storage-blob

# Amazon S3 or R2 through the S3 API
npm install thimbledb @aws-sdk/client-s3
```

The Cloudflare authority uses its native R2 binding and needs neither package.
The Node authority loads Azure and S3 adapters only when the corresponding
`THIMBLE_PROVIDER` value is selected.

## Cloudflare R2

R2 is the preferred provider because:

- Workers receive a native bucket binding without long-lived API credentials
- reads and writes are strongly consistent
- conditional R2 operations map directly to the protocol
- private buckets remain behind the Worker broker
- egress is free
- the free tier covers many small evaluation applications

Cloudflare-specific authentication and deployment do not change stored bytes.

## Local filesystem

The local provider stores object keys below `.thimble-data`. It is useful for:

- local browser development
- protocol tests
- benchmarks
- one Node process on one machine
- offline demonstrations

Use one `LocalObjectStore` instance per storage root in one Node process.
Its key locks belong to that instance. Separate instances, including instances
in the same process, can race and violate compare-and-swap semantics. Do not use
the local adapter for a multi-process or shared-network-filesystem deployment.

### Prefix listings

`list(prefix)` returns sorted relative keys beginning with that lexical prefix.
For example, `list("records")` can return `records.json`, `records-old/a.json`
and `records/a.json`. Use `list("records/")` when the slash is the intended
directory boundary. An exact file prefix is eligible; a prefix beneath an
existing file has no descendants and returns an empty list.

The local adapter starts in the relevant parent directory, filters matching
files and skips directories that cannot contain a match. Root and slash-ended
directory listings retain their traversal. Reserved staging names remain
hidden, and `PrefixObjectStore` retains its namespace boundary.

`PrefixObjectStore` removes leading and trailing `/` from its configured
namespace consistently for reads, writes and listings. A namespace such as
`/app/` lists the objects written through that wrapper, excluding `app-other/`.
This does not change internal separators or the delegate's key rules.

Existing local key/path resolution remains. Leading/backslash/redundant
separator and valid dot aliases follow the host filesystem. Prefix filtering
on returned logical names is case-sensitive, but a case-insensitive host can
resolve a differently cased parent and retain its requested spelling.
Case-distinct cloud keys, file/directory name collisions and every cloud key
syntax cannot be represented faithfully by a filesystem. Use canonical,
consistently cased keys; this is not complete cloud/filesystem equivalence.

Partial prefixes can require parent enumeration and more metadata work.
Listing is not a transactional snapshot and establishes no cross-process,
network-filesystem or performance guarantee. The
[lexical-prefix qualification](https://github.com/Jason-Doyle/thimble/blob/main/benchmarks/local-lexical-prefix-listing/README.md)
retains actual native filesystem calls, complete directory controls,
namespace/staging checks, exact tables/graphs and platform limits.

### Replacement and interruption

Each write uses an exclusively created temporary file in the destination
directory. The adapter writes and synchronises the file, closes it, then
renames it over the destination. It never deletes the previous object to force
a replacement. A write, sync, close, or rename failure is reported rather than
falling back to an in-place write.

On Windows, an open file handle can temporarily prevent replacement. Rename
uses at most five attempts for `EPERM`, `EACCES`, or `EBUSY`, with waits of
10, 20, 40, and 80 ms between attempts. Other errors and earlier write stages
are not retried. These waits do not bound the time spent in filesystem calls.

On a local filesystem that supports atomic same-directory replacement,
interrupting the process leaves the previous complete object or the next
complete object at the destination, not a partially written replacement.
An interrupted initial creation can leave the object absent or complete.
If the process stops after the rename, the replacement may exist even though
`put()` did not return. Read the current ETag before retrying a conditional
write.

This is not a machine-crash or power-loss durability guarantee. Parent
directories and newly created directory entries are not synchronised.
Filesystems, storage devices, mount options, and operating systems can differ;
the interruption tests do not establish guarantees for network filesystems
or every storage stack.

### Permissions and temporary files

Use a private, writable storage directory. Replacement requires directory
write permission. Existing write access is checked without truncation.
On POSIX, existing read/write/execute mode bits are retained, and new files use
`0666` masked by the process umask. Replacement creates a new file identity:
ownership, custom ACLs, extended attributes, timestamps, and hard-link
relationships are not preserved, including Windows alternate data streams.
A destination file symlink is replaced rather than written through. Keep
objects as regular files; do not use this adapter where preserving those
properties is required.

Names matching `.thimbledb-write-<UUID>.tmp`, with the hexadecimal
8-4-4-4-12 UUID form, are reserved path components, case-insensitively.
They cannot be used as local object keys and are excluded from `list()`.
Ordinary `.tmp` names and similar names without that UUID form remain valid.
Before upgrading to 4.0, migrate any existing objects that use the reserved
form.

Failed writes attempt to remove their own temporary files. An abrupt stop or
a cleanup error can leave an orphan, but it does not become a listed object.
Remove orphaned reserved temporary files only after all writers using that
root have stopped; there is no automatic orphan collector.

File synchronisation and replacement add local I/O. The
[local replacement microbenchmark](../benchmarks/local-object-replacement.mjs)
compares the prior direct-write path with the replacement path. Its results
are specific to the measured filesystem and do not establish database or
cloud-provider performance.

Use SQLite, OS file locks, or another transactional embedded store when a
durable multi-process local provider is required.

## Optional Node cache wrapper

The local package entry point exports `CachedObjectStore` for advanced Node
integrations. Shipped authorities do not automatically wrap their providers
with it.

Use one canonical spelling for each delegate key. Provider-specific path
aliases are distinct cache keys and do not share invalidation.

The wrapper owns its resident bytes and returns independently mutable cached
buffers and ETag metadata. This includes Node `Buffer` inputs. These copies
add allocation and CPU work; resident byte limits do not include returned
copies or all in-flight work.

Writes, deletes and their failures invalidate same-key pending cache fills.
An already-admitted read can still return its older snapshot, but cannot put
that snapshot back into the cache after invalidation. Clears and policy changes
also fence admitted reads. Unrelated keys remain independent, and tracking is
retired when active operations settle rather than retained for historical keys.

Overlapping same-key mutations leave the cached outcome cold until a
quiescent read reconciles the provider state. Errors retain their original
identity. The wrapper does not queue or retry delegated mutations, and an error
does not prove that the provider rejected the write before committing it.
Conservative invalidation can add later provider reads.

`clear()` does not cancel in-flight storage mutations. A later successful,
uncontended completion can populate according to the current policy.
There is no cross-instance or cross-process invalidation. Updates outside the
wrapper retain the mutable-key TTL limitation; immutable addresses must not
be reused for different content. Use the provider directly when those cache
consistency boundaries do not fit the deployment.

## Azure Blob Storage

Azure maps protocol conditions to `If-None-Match` and `If-Match`. Browser reads
use the authority broker.

The supplied Node authority uses a connection string. Prefer managed identity
for a long-lived production deployment.

## Amazon S3

S3 maps protocol conditions to conditional `PutObject`. The authority can use
an IAM role through the normal AWS credential chain.

The Lambda authority brokers browser reads while its IAM role accesses private
S3 buckets.

## Adding a provider

Before describing a provider as supported:

1. Implement the ObjectStore contract.
2. Prove atomic create-if-absent.
3. Prove stale ETag replacement is rejected.
4. Verify strong read-after-write behaviour.
5. Verify ETag formatting through the authenticated object broker.
6. Run the engine contract tests.
7. Run concurrent-writer and maintenance benchmarks.
8. Document authority authentication, trusted proxy handling, and secret
   delivery.

API compatibility with S3 is not enough. Conditional and consistency semantics
must be tested.
