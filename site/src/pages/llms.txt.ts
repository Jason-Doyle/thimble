import { getCollection } from "astro:content";
import { site } from "../data/site";
import { blogRoute } from "../lib/routes.js";

export const prerender = true;

export async function GET() {
  const blog = await getCollection("blog");
  return text(`# ThimbleDB

> ${site.description}

ThimbleDB is an encrypted browser-first database for small, read-heavy web
applications. Object storage is the durable source of truth. The application
owns its authority, identity provider, keys, storage, retention, and backups.

## Preferred starting path

\`npx thimbledb@latest create my-app\` generates a local Node authority and
Vite application. After a session exists, use \`createThimbleClient()\`, typed
collections, and declared secondary indexes. Queries remain bounded to one
scope and one collection.

## Start here

- [Should you use ThimbleDB for a vibe-coded app?](${site.url}/vibe-coded-apps/): Exact fit and rejection criteria for AI-assisted small apps.
- [Quickstart](${site.url}/docs/quickstart/): Install the package and configure Cloudflare, Node, and browser clients.
- [Local development](${site.url}/docs/development/): Safe local identity, packed-runtime checks, release-candidate gates, and separate production qualification.
- [Configuration reference](${site.url}/docs/configuration/): Authority options, own collection-option entries, inherited-setting compatibility, environment variables, defaults, providers, and templates.
- [ThimbleDB Studio](${site.url}/docs/studio/): Package-owned management UI, bounded queries, NDJSON exports, explicit TOON API output, and guarded operations.
- [Starter examples](${site.url}/examples/): Local notes and Cloudflare authority examples.
- [Node starter repository](https://github.com/Jason-Doyle/thimbledb-node-starter): Local-first authenticated notes application.
- [Cloudflare starter repository](https://github.com/Jason-Doyle/thimbledb-cloudflare-starter): Worker, private R2, external OIDC, and typed notes.
- [Use cases](${site.url}/use-cases/): Complete workload-specific guides.
- [Database comparisons](${site.url}/compare/): Fair comparisons with D1, SQLite, Firestore, lowdb, and direct object storage.

## Blog

Architecture patterns and operational tradeoffs. Articles state their
qualification requirements; proposals are not production capacity guarantees.

- [All articles](${site.url}/blog/): The ThimbleDB blog.
${blog.map((entry) => `- [${entry.data.title}](${site.url}${blogRoute(entry.id)}): ${entry.data.description}`).join("\n")}

## Architecture and security

- [Architecture](${site.url}/docs/architecture/): Browser cache, authority, object storage, and scopes.
- [Browser cache budgets](${site.url}/docs/browser-cache/): Namespace budgets, lifetime-bound key expiry, retired-client isolation, immutable fills, persistent-read coalescing, quota recovery, and offline limits.
- [In-app and separate authority deployment](${site.url}/docs/authority-deployment/): Topologies, scaling opportunities, trust boundaries, and same-origin requirements.
- [Request-scoped authority diagnostics](${site.url}/docs/request-diagnostics/): Optional data/auth store observations, selected phases, CAS amplification, bounded delivery, measured overhead, and Worker clock limits.
- [System diagrams](${site.url}/docs/diagrams/): Rendered trust, deployment, read, write, deletion, key, migration, Studio, and provider flows.
- [Security](${site.url}/security/): Threat model, encryption, request-owned scope-key grants, and browser boundaries.
- [Authentication](${site.url}/docs/authentication/): External OIDC identities, exact mutation-scope transport, and revocable sessions.
- [Machine and service access](${site.url}/docs/service-access/): Entra roles, service principals, live viewers, and why there is no global admin key.
- [Kubernetes deployment](${site.url}/docs/deployment-kubernetes/): Signed multi-architecture image, OCI Helm chart, secure defaults, same-origin routing, and scaling limits.
- [Object protocol](${site.url}/docs/protocol/): TDB1 envelopes, snapshots, tries, conditional writes, exact document targets, and API error boundaries.
- [Storage providers](${site.url}/docs/storage-providers/): Provider conditions, optional Node cache coherence/ownership, consistent namespace listings, file replacement, and filesystem/durability limits.
- [Queries and indexes](${site.url}/docs/queries-indexes/): Captured query inputs, dense declarations, total ID tie-breaking, typed predicates, and declared/covering indexes.
- [Deletion and retention](${site.url}/docs/deletion-retention/): Tombstones, restore windows, public-scope formats, and quiescent physical collection.
- [Operations](${site.url}/docs/operations/): Encrypted-scope key rotation, public-scope maintenance, backups, and recovery limits.
- [Logical migration](${site.url}/docs/migration/): Portable archives, external-writer input ownership, Firestore preflight/byte budgets, and destination recovery limits.

## Evidence and limits

- [Tradeoffs](${site.url}/docs/tradeoffs/): Verified behaviour, unknowns, and poor-fit workloads.
- [Cloud benchmark evidence](${site.url}/benchmarks/): Multi-region tables, graphs, raw data, and limitations.
- [Public package API](${site.url}/docs/public-api/): Stable package exports.
- [Website privacy](${site.url}/docs/website-privacy/): Static-site data handling and Cloudflare Web Analytics disclosure.
- [GitHub repository](${site.repository}): Source, tests, examples, fixtures, and raw evidence.
- [npm package](${site.npm}): Published package.

## Important limits

ThimbleDB does not provide SQL, joins, multi-record ACID transactions,
full-text search, vector search, analytical queries, real-time collaboration,
or offline write conflict resolution. It does not claim general performance
or cost superiority over another database.

Local filesystem conditions are coordinated by one adapter instance per
storage root. Atomic file replacement does not add power-loss durability or
cross-process locking.
`);
}

function text(body: string) {
  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
