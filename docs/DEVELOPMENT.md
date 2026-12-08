# Local development

ThimbleDB provides a loopback-only development path for evaluating the full
authority and browser flow without configuring an external identity provider.

## Node requirements

The published ESM package keeps `engines.node: >=22`. Development tools have
their own requirements:

| Workload | Node requirement |
| --- | --- |
| Installed library, local authority, CLI without frontend builds | 22 or newer |
| Repository tools and generated Vite app development | 22.12.0 or newer |
| Static website development, checks and builds | 22.23.4 or newer |
| Optional SQLite migration adapter without startup flags | 22.13.0 or newer |

Use a fully patched, maintained Node LTS release for development and
deployment. The package minimum is a compatibility boundary, not a
recommendation to deploy an old patch. Optional provider SDKs also have their
own Node requirements. Cloudflare Workers use workerd rather than Node.

The private website and generated app declare their respective development
floors in `package.json`; these do not raise the library runtime requirement.
The website's locked Astro version requires the higher floor. Install its
locked graph with `npm --prefix site ci` before qualifying a site change.

### Runtime qualification

After building the package, run the dependency-free packed-consumer checks
through npm. Use an absolute executable path to target a different installed
Node version:

```powershell
npm run build:package
npm run verify:node-runtime
npm run verify:node-runtime -- --node 'C:\runtimes\node.exe' --expected-node v22.23.5 --output runtime-result.json
```

The verifier installs a temporary packed consumer, checks declared dependency
engines on the target Node, imports public entries, reads committed TDB1
fixtures, exercises CLI commands, and performs authenticated encrypted
write/read/delete/restore round trips on both layouts over loopback HTTP.
It separately imports S3 and Azure entries with the repository's locked peer
versions. No provider credentials or cloud requests are required.

The target runtime does not load Vite, TypeScript, Astro or Vitest. This
allows the advertised Node 22.0.0 minimum to be checked independently of
current build tools. SQLite unavailability is reported explicitly on older
Node 22 builds, with the adapter's rejection checked rather than counted as
a successful SQLite round trip.

Run `npm run check`, `npm test`, `npm run build`, `npm run verify:package`,
`npm run verify:scaffold` and `npm run site:build` with suitable development
versions as separate checks. Scaffold browser verification uses local ports
5173 and 8787; run it sequentially and do not stop unrelated listeners.
Package and scaffold verifiers invoked through npm keep nested npm commands
on `process.execPath`, including on Windows.

The checked-in [runtime qualification report](https://github.com/Jason-Doyle/thimble/tree/main/benchmarks/node-runtime)
records tested versions, raw outcomes and exclusions. These are functional
checks, not a performance benchmark or a guarantee for every future Node or
SDK release. No CI matrix, container runtime or deployment default is changed.

## Scaffold a local web app

```powershell
npx thimbledb@latest create my-notes-app
cd my-notes-app
npm run dev
```

Open `http://127.0.0.1:5173`.
Open `http://127.0.0.1:5173/studio/` for the same authority's packaged
management frontend.

The same application is available as the
[Node starter repository](https://github.com/Jason-Doyle/thimbledb-node-starter).
For a Worker and R2 deployment, use the
[Cloudflare starter repository](https://github.com/Jason-Doyle/thimbledb-cloudflare-starter).

The generated app includes:

- local Node authority
- development identity
- encrypted user scope
- browser memory and IndexedDB caches
- typed notes collection
- equality and range indexes
- an explicit covering projection for indexed title lookup
- opt-in bounded point-read bundles
- fluent queries
- deletion and restore
- packaged same-origin Studio
- Vite frontend

Run:

```powershell
npm run doctor
npm run build
```

## Development identity safeguards

`THIMBLE_DEV_IDENTITY=true` is accepted only when:

- `NODE_ENV` is not `production`
- `THIMBLE_PROVIDER=local`
- `THIMBLE_HOST` is `127.0.0.1`, `localhost`, or `::1`
- `THIMBLE_ALLOWED_ORIGIN` uses a loopback hostname
- every configured Studio origin uses a loopback hostname

The authority fails startup when any condition is violated.

The development session endpoint is:

```text
POST /api/auth/dev/session
```

It still uses an HttpOnly session, CSRF token, encrypted scope, and normal
authority permissions. It does not simulate a production identity provider.

Cloudflare authority deployments do not include the development identity.

## Connect the browser

After a session exists:

```ts
import { createThimbleClient } from "thimbledb";

const db = await createThimbleClient();
```

The factory:

- loads `/api/config`
- requests encrypted scope keys
- imports non-extractable AES keys
- configures object readers
- creates memory and encrypted IndexedDB caches
- handles layout generation
- clears cache state on logout

Advanced applications can still construct each component directly.

The built-in persistent cache also accepts opt-in namespace limits through
`persistentCacheLimits`. Defaults remain unchanged. See
[Browser cache budgets](BROWSER-CACHE.md) before relying on offline coverage.

Authority instrumentation is separately opt-in through
`onRequestDiagnostics` on the server factory. It is not enabled by the
scaffold. See [request diagnostics](REQUEST-DIAGNOSTICS.md) for examples and
delivery limits.

## Move to production identity

Before deployment:

1. Remove `THIMBLE_DEV_IDENTITY`.
2. Configure Microsoft Entra or another OIDC provider.
3. Set a production allowed origin.
4. Bind only to the intended authority interface.
5. Store the master key and provider credentials in the platform secret store.
6. Run authentication, logout, scope, and deletion tests.

The authority refuses to start with the development identity in production.

## Release-candidate gates

Run the ordinary checks above on the exact candidate commit. Browser and
scaffold checks need a disposable checkout, dedicated fixture data and
unoccupied test ports; do not use application data or production credentials.

| Software gate | Checked-in coverage | Qualification boundary |
| --- | --- | --- |
| Scope keys and writes | `tests/authority-diagnostics.test.ts`, `tests/engines.test.ts`, `tests/browser-client.test.ts` | Controlled Node/Worker cases, key versions, atomic index snapshots, expiry and retired-client side effects |
| Optional Node cache | `tests/stores.test.ts` | Late fills, mutation order, uncertain outcomes, caller ownership and resident budgets; not a heap or throughput measurement |
| JSON and browser compatibility | `tests/query.test.ts`, `tests/e2e/json-boundaries.spec.ts`, protocol fixtures | Current SDK behaviour in Chromium, Firefox and WebKit; not production network latency |
| Package/runtime compatibility | `verify:package` and `verify:node-runtime` | Packed imports and authenticated encrypted round trips on the runtime actually selected; not every future runtime/provider combination |
| Deployment artifacts | Normal CI container, Lambda and Helm/kind checks | Build and controlled deployment checks; not live cloud failover or production capacity |

A successful CI run is a software-candidate gate, not evidence that an enterprise
deployment is ready. Before production, define the supported provider, topology,
dataset sizes, request rates and contention limits, plus measurable
availability, latency and recovery objectives. Complete an independent
security assessment and deployment-specific load/failure qualification.
Rehearse backup restoration and key rotation with historical keys and measure
the resulting recovery time and data-loss boundary.

Physical restoration can lower HEAD revisions. Include the client-cache
generation change described in [Operations](OPERATIONS.md#backup) in the
recovery procedure. Check [Tradeoffs](TRADEOFFS.md) for unproven guarantees and
poor-fit workloads. Local memory models, emulated R2 bindings and loopback
browser checks do not establish production SLO, RPO or RTO.

## Documentation diagrams

Mermaid remains the source format in repository Markdown. The static website
uses content-addressed SVGs so diagram pages require no client-side rendering
runtime.

After changing a Mermaid block under `docs`, regenerate the website assets:

```powershell
npm run site:diagrams
npm run site:build
```

The generator pins Mermaid CLI 12.0.0, omits embedded font data, removes stale
diagram assets, and writes only files referenced by the current Markdown.
