---
title: "ThimbleDB as a cache layer for enterprise storefronts"
description: "Use ThimbleDB for bounded storefront read models with browser-local caching and scoped access, alongside your existing commerce platform."
publishedAt: 2026-12-08
---

# ThimbleDB as a cache layer for enterprise storefronts

ThimbleDB is a viable read-layer candidate for enterprise storefronts with
returning visitors, reusable views and occasional updates. Publish small, scoped
views of navigation, category cards and editorial content to object storage,
then let browsers reuse eligible data from local caches.

Adoption can be incremental. Keep your commerce platform authoritative for
transactions and use ThimbleDB for rebuildable presentation data. A signed-in
storefront or B2B portal is the most direct fit with the built-in authentication
model; anonymous delivery requires the integration described below.

## Why ThimbleDB fits this layer

ThimbleDB combines browser caching, bounded document queries and an authorised
read path. That combination is useful when the frontend needs a small working
dataset with controlled access and repeated local reuse.

| Existing capability | What it contributes to the storefront |
| --- | --- |
| Browser-local reuse | Memory caching and encrypted IndexedDB persistence can reuse eligible objects rather than download them again. Optional [cache budgets](../docs/BROWSER-CACHE.md) bound accounted entries and bytes. |
| Bounded document queries | [Typed collections and declared indexes](../docs/QUERIES-INDEXES.md) support point reads, filtering, ordering and projections within one scope and collection. |
| Scope-aware access | An [authenticated authority](../docs/AUTHENTICATION.md) controls access to the published data and keys. Storage credentials remain outside the browser. |
| Deployment choice | Run the [authority in-app or separately](../docs/AUTHORITY-DEPLOYMENT.md), with object storage holding the durable read model alongside your existing commerce systems. |

These are documented product capabilities. Their combined effect on storefront
latency, origin load and operating cost must be measured with your workload.

Choose ThimbleDB when that combination matches the view you want to serve. For a
fixed public document, CDN-backed JSON may be simpler. When reuse is primarily
between backend requests, evaluate a server-side cache. ThimbleDB's particular
fit is a browser-consumed, scoped document read model.

## Choose a small part of the storefront

Start with data whose allowed age can be written down and whose loss can be
recovered by rebuilding it from another system.

| Candidate | Example read model | Boundary |
| --- | --- | --- |
| Navigation | Menu entries for one store and locale | Changes can wait for the agreed publication window. |
| Category browsing | A bounded page of product cards | Stock commitments and checkout decisions remain authoritative API calls. |
| Merchandising | Campaign copy and curated collections | Time-sensitive content has an application-enforced expiry policy. |
| Editorial content | Buying guides and product information | Images and video stay on the existing CDN; JSON carries metadata and URLs. |
| Signed-in B2B views | Tenant-specific catalogue presentation | Every reader granted the scope must be allowed to see its complete contents. |

Keep carts, order acceptance, stock reservations, access decisions and other
transactional work in the systems designed for them. A cached display is not
evidence that a business operation can still be accepted.

### Example: a signed-in B2B catalogue

Consider a B2B storefront whose buyers return to the same tenant catalogue.
Publish a small category-card view for a store and locale, containing only the
metadata and image URLs those buyers may read. A commerce or CMS change reaches
the view through an application-owned publisher.

The storefront reads the published view through the authority. Subsequent
navigation and repeat visits can reuse eligible cached objects; session, key,
configuration and HEAD checks still apply. Browsing uses the published view,
while stock commitments and order submissions continue through the commerce
system.

This gives you a feature-flagged slice to adopt and measure. Compare upstream
reads and shopper experience, or revert to the original API, without moving
transactional state into ThimbleDB. The
[catalogue use-case guide](../docs/use-cases/CATALOGUE.md#workload-assumptions)
describes the bounded workload assumptions.

## Publish a disposable read model

Use an application-owned projector between the source systems and ThimbleDB. It
consumes source events or snapshots, selects permitted fields, and writes the
documents needed by the storefront.

Give the publisher the required write grants and give storefront identities
read-only access to the shared model. Keep publisher credentials out of the
browser.

```text
Commerce / CMS -> application projector -> ThimbleDB authority -> object storage

Storefront -> ThimbleDB browser client -> authenticated authority
                       |
                       v
               memory / IndexedDB cache
```

The commerce platform remains the business system of record. Object storage holds
the durable ThimbleDB representation of the published view. Losing that view should
require a rebuild, not reconstruction of orders or customer state.

The projector, source connector and freshness policy are application components.
ThimbleDB does not supply automatic commerce change capture, invalidation from
source changes, cache-miss population from commerce, or coordinated writes to
both systems.

A practical publisher needs idempotent event handling, ordering or revision
checks, retry handling and periodic reconciliation against the source. Record a
source revision or watermark so that a successful publication of old input cannot
be mistaken for fresh data. Monitor missed events and stalled publication.

Where practical, publish one complete bounded view in one document. If several
documents form one view, consider an application-level generation protocol.
Write versioned records, validate the complete generation, then publish a small
selector document. Readers capture one generation and use it throughout the
view. If that generation is unavailable or incomplete, refresh or fall back
within the permitted age; do not combine generations. Retain prior generations
for the agreed reader window.

Serialise publication for each view through one owner. Collection conditional
writes protect the HEAD update, but do not enforce business ordering of source
events or prevent an older publisher job from finishing last.

That protocol is application work. ThimbleDB has no cross-collection transaction
that makes the sequence atomic. Failed builds must remain unpublished, versioned
records must remain unchanged, and retention must account for active readers.
Physical object cleanup must follow the documented
[retention and maintenance rules](../docs/DELETION-RETENTION.md).

## Scale the fleet, bound each collection

An enterprise deployment can contain many bounded models: one store's navigation,
one locale's editorial content, or a particular category's display cards.
Partition using known access patterns and explicit size limits.

Give each model a predictable lookup key where possible. If the application needs
filtering, declare the required indexes and keep the query within the
[query and index limits](../docs/QUERIES-INDEXES.md). A global catalogue scan is not
a substitute for a read-model design.

Scopes define access boundaries. Collections, projections and query predicates
do not create new authorisation boundaries. Do not mix confidential customer
data into a shared tenant model and rely on a frontend filter to conceal it.

Moving the authority into a separate service can isolate its runtime and allow
independent operational scaling. It does not partition the data or remove the
conditional HEAD update that serialises publication within a collection.
Additional replicas cannot eliminate contention on a hot collection.

Use a shared object-storage provider with the required conditional-write
semantics for multi-instance deployments. The local filesystem provider is
coordinated by one adapter instance per root and is unsuitable as a shared
multi-process storage layer. Keep the browser-facing gateway same-origin under
the default cookie contract. See
[authority deployment](../docs/AUTHORITY-DEPLOYMENT.md) for those boundaries.

## Make business freshness explicit

ThimbleDB caches immutable objects and revalidates mutable HEAD metadata using its
freshness policy. A current HEAD identifies the current published ThimbleDB view.
It says nothing about changes still waiting in a source queue.

Define an application contract for each view:

- The source revision or watermark that the view represents.
- The maximum acceptable source-to-publication lag.
- The age at which the application should refresh.
- A hard deadline beyond which the application must not display the view.
- The permitted behaviour when refresh or the source service is unavailable.

Fields such as `sourceRevision`, `sourceAsOf`, `generatedAt` and `hardExpiresAt`
can carry this information. They are illustrative application fields, not
ThimbleDB-managed document TTLs. The application must validate and enforce them.
Build time alone is insufficient if the publisher is processing stale input.

Include HEAD revalidation, publication lag, clock skew, offline behaviour and
browser suspension in the freshness budget. Offline cache availability is
incomplete and can shrink through quota pressure or eviction. A locally
available object can still be too old for the business decision.

For an expired view, choose a controlled fallback: fetch from the authoritative
API, omit the optional section, or show an explicit unavailable state. Serving
the previous generation is acceptable only within its documented age and access
policy.

## Separate public and private delivery

The standard broker requires an authenticated session and a read grant for the
requested scope. A scope named `public` selects unencrypted storage
representation; it does not make the standard broker an anonymous catalogue
endpoint.

An anonymous storefront needs an explicitly designed public read-only projection
and delivery route, such as an application endpoint or a CDN-served artifact.
That route must expose only deliberately public fields, restrict writes, and
define its own HTTP caching and invalidation policy. It is an integration to
build and review, not a feature enabled by renaming a scope.

Do not make authenticated broker or key responses publicly cacheable to achieve
CDN reuse. Doing so can bypass the per-request access boundary. A CDN for public
assets and a private authorised read path serve different purposes.

The built-in persistent browser cache encrypts entries with a non-extractable
device key. This does not protect data from malicious script running as the
application, nor can a server revoke plaintext already downloaded by an
authorised reader. Review XSS controls, shared-device use, logout and key expiry.
Disable persistence where the data policy requires it. The
[security model](../docs/SECURITY.md) and
[browser cache guidance](../docs/BROWSER-CACHE.md) describe the limits.

An authentication or authorisation failure is not an ordinary cache outage.
Do not use a stale private view as a fallback for a rejected session or grant.

## Design for cold browsers and outages

Browser caches are private working sets, not one shared edge cache. A new
visitor, a new device or an evicted entry can require remote work again. Warm
reuse is most useful when customers revisit the same bounded views.

Keep the first-render strategy independent of an unqualified cold ThimbleDB
read. Server-rendered content, a bounded commerce API response or an optional
progressively loaded section are application choices. ThimbleDB does not provide
that fallback orchestration.

Rate-limit and coalesce fallback work at the application gateway where needed.
A publication outage or widespread cache expiry must not send every browser
straight to the commerce database at once. Test circuit breakers, recovery and a
feature flag that restores the original read path.

The [documented tradeoffs](../docs/TRADEOFFS.md) specifically caution against
request-critical cold reads and large indexed writes. Existing regional evidence
is workload-specific and includes multi-second isolated write times. A separate
authority or additional cache tier does not remove those findings.

### PWAs can reuse the same data cache

A progressive web app (PWA) can use ThimbleDB's in-memory cache and encrypted
IndexedDB persistence. Scoped local data reuse and optional cache budgets are
useful building blocks for read-heavy, repeat-visit storefronts. These benefits
also apply to an ordinary browser tab; installation is not required.

Cache the app shell separately with a service worker. The
[standard client connection](../src/browser/connect.ts) fetches configuration and
private-scope key grants, and [periodic layout checks](../src/browser/client.ts)
also use the network. Cached data remains subject to key expiry, eviction and the
view's freshness policy. Fully offline launches need additional design and
installed-mode testing on the target browsers. Local caching alone does not make
the application fully offline-first.

## Qualify the whole path

The proposed benefit is reduced repeated commerce-origin work for suitable views.
The [published benchmarks](../docs/BENCHMARKS.md) cover specific test workloads;
they do not establish enterprise storefront capacity, an availability SLA, or
lower end-to-end cost. Measure the complete path against the existing system,
including the cost and failure modes of the publisher and authority.

| Measure | Decision it supports |
| --- | --- |
| Cold and warm render latency by region and device | Whether the actual visitor mix meets the page's latency budget. |
| Source watermark lag and maximum displayed age | Whether the freshness contract survives delays and outages. |
| Commerce-origin reads before and after | Whether the layer removes useful upstream work. |
| Session, key, broker and object-storage requests and bytes | Whether apparent cache hits merely move work elsewhere. |
| Publisher CPU, storage, index bytes and conditional-write retries | Whether update volume and hot collections remain sustainable. |
| Cache eviction, quota fallback and returning-visitor reuse | Whether the intended working set stays useful on real devices. |
| Rebuild, rollback, source outage and access-rejection exercises | Whether operators can recover without serving invalid data. |

Include first-time visitors, low-end devices, popular campaigns, publication
bursts, concurrent writers, browser restarts and regional failures. Count
publisher reads and reconciliation traffic as well as shopper requests.
Set acceptance thresholds before the pilot.

Reject the design if strict immediate freshness or revocation is required,
collections cannot stay bounded, cold traffic dominates, contention exceeds the
publication budget, or the extra operational work outweighs measured savings.
High-volume writes, cross-collection transactions, global analytics and complex
relational queries belong elsewhere.

## Start with one reversible view

Choose one non-critical view, keep the original read path available, and put the
new path behind an application feature flag. Establish the baseline, run the
publisher without serving its output, and compare the generated view with the
source before exposing it to a limited audience.

Expand when measured latency, freshness, access control and recovery meet the
predeclared requirements. Keep each additional view within the same bounded
contract. ThimbleDB can then earn a place alongside the existing commerce
platform, serving the read models that suit it through an incremental rollout
with a defined rollback path.

## References

- [Materialized View pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/materialized-view):
  disposable read models, refresh responsibilities and consistency tradeoffs.
- [Cache-Aside pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/cache-aside):
  application-managed cache population and invalidation.
- [PWA offline and background operation](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Offline_and_background_operation):
  service workers and app-shell caching.
- [HTTP Caching, RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html):
  shared and private HTTP cache behaviour.
- [ThimbleDB tradeoffs](../docs/TRADEOFFS.md) and
  [cloud benchmark evidence](../docs/BENCHMARKS.md):
  checked-in results, unknowns and workload limits.
