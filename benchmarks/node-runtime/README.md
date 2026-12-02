# Node runtime qualification

This experiment checks package compatibility independently of development
tools. It is a functional qualification, not a performance benchmark.

## Requirements

The published library keeps Node `>=22`. Generated Vite app development
requires Node `>=22.12.0`. The private website declares Node `>=22.23.4`,
matching its locked Astro release.

Use maintained, fully patched LTS releases for deployments. Node 22.0.0 is
included only to check the advertised package boundary. Its missing SQLite
module is an explicit capability exclusion, not a passing SQLite test.
Node's [module history](https://nodejs.org/docs/latest-v22.x/api/sqlite.html)
places SQLite's introduction at 22.5.0 and removal of its startup-flag
requirement at 22.13.0.

## Method

The package must be built before running:

```powershell
npm run verify:node-runtime -- --node 'C:\runtimes\node.exe' --expected-node v22.23.5 --output runtime-result.json
```

Use absolute executable paths. The verifier installs temporary packed
consumers with lifecycle scripts disabled and removes only its owned
workspace. The minimal consumer must not acquire optional cloud SDKs.
Provider imports are checked separately using compatible locked SDK versions,
without cloud I/O. Dependency engines are checked on the actual target Node.

Committed TDB1 fixtures, CLI operations and authenticated encrypted
write/read/delete/restore round trips run without importing repository
development tools. The loopback authority uses an ephemeral port and isolated
local data, authentication and secret roots.

Full package and generated-app checks are separate. Scaffold verification
uses fixed ports 5173 and 8787, so those checks must run sequentially.
Website builds require a fresh `npm --prefix site ci` from the checked-in
lockfile, not a stale installed Astro graph.

## Acceptance criteria

Reject the change for a package-minimum regression, implicit optional SDK
installation, protocol or encrypted round-trip failure, unexpected SQLite
unavailability on a maintained target, failed package/scaffold/site check,
changed locked dependency resolutions, or an ineffective website engine floor.
Record actual child Node versions to detect Windows npm shims invoking a
different executable. Preserve failed attempts separately from accepted runs.

Qualification does not establish cloud SDK interoperability against live
services, browser compatibility across every Node build, container behaviour,
new operating-system support, or compatibility with future dependency releases.
No CI matrix, container baseline, runtime default or infrastructure is changed.

## Recorded local results

The [normalised raw capture](results/windows-x64-2026-12-02.json) records the
2 December 2026 Windows x64 runs. The Node release index and official
[support schedule](https://github.com/nodejs/Release/blob/main/schedule.json)
identify 22, 24 and 26 as maintained LTS lines on that date.

| Node | Role | Packed runtime | SQLite round trip | Full package | Generated app and Chromium | Site check/build |
| --- | --- | --- | --- | --- | --- | --- |
| 22.0.0 | Advertised package boundary | Pass | Unavailable, expected | Not run | Not run | Not run |
| 22.12.0 | Additional generated-app boundary | Not run | Not run | Not run | Pass | Not run |
| 22.23.4 | Exact website boundary | Not run | Not run | Not run | Not run | Pass |
| 22.23.5 | Maintained Node 22 patch | Pass | Pass | Pass | Pass | Pass |
| 24.23.0 | Maintained Node 24 patch | Pass | Pass | Pass | Pass | Pass |
| 26.14.0 | Maintained Node 26 patch | Pass | Pass | Pass | Pass | Pass |

Each packed runtime passed 24 core case groups and two provider-import
groups, including three committed TDB1 fixtures. The 22.0.0 profile checks
SQLite's explicit unavailable-module error, not a SQLite round trip. CLI
creation without installation is included in every packed profile; frontend
builds are checked separately.

The full root checks passed on 22.23.5: TypeScript, unit tests, all build
targets and documentation verification. The unit result was 372 passed and
five existing POSIX-only cases skipped on Windows. The separate consumer,
scaffold and website commands all passed. Across 19 accepted command runs,
the process probe recorded 258 Node processes with no unexpected versions.
Vanilla native-consumer children separately reported their actual versions;
the verifier clears inherited `NODE_OPTIONS` for those children.

All four packed profiles used the same tested package SHA-256:

```text
8eb0f81387900d8fce37a6db9a8802551476ec4020cd3345d535e2601c75cd80
```

The shared 203-file source inventory has SHA-256:

```text
61fb5853f2e44c102e3fc996e7bcdd08ad09996e5f91c6980bcb1376a9c9ffe1
```

The raw capture defines the hash inputs. They include literal checkout line
endings; the package hash identifies the Windows-built tarball. S3 3.1138.0
and Azure Blob 12.33.0 were the selected compatible peers for native import
checks. Their resolved graphs and declared engines are recorded.

Both Node 22.0.0 and the unchanged host Node 22.22.2 rejected an engine-strict
website dry run. The native verifier also rejected a mismatched expected
version and refused to overwrite an existing output file.

The Node 22.12.0 app check was added after implementation review to cover the
new generated-app floor directly. It does not replace any of the originally
selected package, maintained-LTS or website-boundary checks.

### Locked website graph

The local Astro 7.3.5 installation was not accepted as evidence for locked
Astro 7.4.7. A fresh site `ci` installed 7.4.7 before the website matrix.
All 498 locked dependency entries remained unchanged; only the root
`engines.node` metadata was added.

The first npm 10.9.7 lock-only attempt removed unrelated Linux `libc`
metadata and introduced unwanted `file:..` entries. That attempt was rejected
and retained in the capture. The accepted lockfile restores the original
graph and platform metadata exactly, with the three-line engine addition.

### Reproduction notes

All recorded runs used the existing npm 10.9.7 CLI with explicitly selected,
isolated Node executables. Six official Windows x64 archives and their
extracted executables were checked against the publisher's HTTPS
`SHASUMS256.txt`; the complete checksum lists and selected release records
are retained. This is checksum verification, not signature verification.
No global Node or npm installation was changed.

For the package-minimum check, use an npm CLI that itself supports that
target Node. A newer npm requiring a higher patch must not be interpreted
as evidence against the library minimum.

On Windows, prepending a bare Node executable to PATH does not ensure that
global `npm.cmd` uses it. Package/scaffold verifiers launched through npm now
invoke `process.execPath` with `npm_execpath`. For other nested npm scripts,
use an isolated shim or a complete matching Node distribution.

The [process probe](process-probe.mjs) can be loaded with `NODE_OPTIONS=--import`
in a disposable shell. Set `P5_EXPECTED_NODE` to the exact expected version
and `P5_PROCESS_AUDIT` to a new audit-file path. It records versions and entry
names and rejects mismatched children. The recorded stdout/stderr is retained
with personal paths and terminal colour codes removed. Identical source maps
and native-driver JSON bodies are referenced rather than duplicated.

The loopback authority uses the development identity with real HttpOnly
sessions, CSRF enforcement and encrypted scope storage. This does not qualify
a live external identity provider. Existing exact-head pull-request CI is a
separate requirement; consult the PR checks rather than treating this local
capture as a CI result.
