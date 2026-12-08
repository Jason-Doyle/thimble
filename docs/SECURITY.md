# Security model

This document states what ThimbleDB protects, what it does not protect, and
which responsibilities remain with the application and identity provider.

See [System diagrams](DIAGRAMS.md#trust-boundaries) for the browser, read
broker, authority, and platform-secret boundaries.

## Assets

ThimbleDB protects:

- private document contents stored in object storage
- private document contents persisted in browser IndexedDB
- write credentials for R2, S3, or Blob Storage
- integrity of encrypted envelopes
- separation between configured access scopes

It does not hide:

- approximate object sizes
- request timing and frequency
- predictable scope names unless the deployment makes them opaque
- ciphertext and metadata from the storage provider or an authorised broker
- decoded document values from the trusted authority while it executes writes,
  maintenance, or an optional bounded read bundle

## Key hierarchy

```text
Deployment master key
  HKDF-SHA-256
    scope encryption key, version N
    scope content-address HMAC key, version N

Browser device cache key
  generated locally
  non-extractable
  stored as CryptoKey in IndexedDB
```

The deployment master key belongs in a platform secret store. It is never sent
to a browser.

The authority derives a versioned scope key after authenticating and
authorising a session. The browser imports the 32-byte key as a
non-extractable AES-GCM CryptoKey and clears the temporary byte buffer. The key
is not written to cookies, localStorage, or IndexedDB.

Key-grant handlers use request-owned raw buffers, not buffers borrowed from
the evictable scope-runtime cache. They clear those buffers after response
serialization; cached runtimes retain their separate eviction cleanup.
Each grant therefore performs fresh derivation. Local Node deployments can
also read the local master-key file again when no environment secret is set.
These operations are not a guarantee of erasing every runtime memory copy.

Key expiry retires its local client context without requesting authority-wide
cleanup against a later session. Retired clients cancel expiry timers and
ignore late authentication/channel effects. Explicit logout and an active
401 response retain authority-wide cache cleanup. Server-session revocation
still requires the authenticated logout endpoint.

The session cookie contains only a user ID and a 256-bit random opaque token.
Only its SHA-256 digest is stored in the private auth store. Cookies use
HttpOnly and SameSite, plus Secure outside local development.

## Envelope encryption

Private objects use AES-256-GCM with:

- a fresh random 96-bit IV for every encoded object
- a 128-bit authentication tag
- the binary envelope header as additional authenticated data
- a versioned key identifier in the authenticated header

The operation order is:

```text
canonical JSON
  gzip if it saves space
  AES-256-GCM
  binary envelope
```

Encryption before compression would remove useful redundancy and produce no
meaningful compression.

Normal authority and browser object readers enforce a 16 MiB decoded-envelope
limit. Gzip output is counted while it is streamed, and decoding stops once
the limit is exceeded. The same wrapper rejects an oversized decoded payload
before writing it, which prevents an authority from publishing an object that
its normal read path cannot decode.

## Browser cache protection

Decoded values exist in memory while the application uses them. Persistent
cache entries are encrypted with a separate non-extractable browser-generated
AES-GCM key before they enter IndexedDB.

This protects cached values from casual disk inspection and avoids storing raw
scope keys. It does not make an origin safe after an XSS compromise. Malicious
JavaScript running in the application origin can ask Web Crypto to decrypt
data even when key bytes are non-extractable.

Required controls for a production application include:

- a strict Content Security Policy
- no unsafe inline scripts
- dependency pinning and review
- output encoding and input sanitisation
- Trusted Types where supported
- short key-grant lifetimes
- cache clearing on logout or scope loss

Clearing cached objects does not rotate the shared browser device key because
other tabs may still be writing with it. Logout flows should coordinate across
tabs, close active clients, clear cache entries, then rotate or delete the
device key in one controlled operation.

## Authentication and authorisation

Encryption keys follow authorisation scopes. A user receives only keys for
scopes the authority allows.

External identities use a validated OIDC access token. ThimbleDB stores a
minimal encrypted identity mapping and opaque, revocable sessions. The
authority reloads current user claims and recalculates scope grants when it
authenticates a request. Passwords, recovery, verification, passkeys, and MFA
remain with the identity provider.

The optional development identity is restricted to the Node local provider,
non-production mode, a loopback authority host, and a loopback allowed origin.
The authority fails startup rather than accepting the setting outside those
conditions.

Non-human callers should use short-lived OIDC application tokens and normal
authority sessions. ThimbleDB does not expose a static global admin key or a
browser-held write credential.

Studio is served as static package assets and communicates only with
authority endpoints. It starts read-only, requires explicit scope selection,
and cannot use `thimble.admin` to bypass a missing scope grant.

`GET /healthz` and `GET /readyz` are intentionally unauthenticated for
platform probes. They return only process status and the configured provider,
set `cache-control: no-store`, and do not expose credentials, scope IDs, or
document data.

See [Authentication and identity](AUTHENTICATION.md).

## Revocation

Revocation has a hard boundary:

- the authority can stop issuing a key immediately
- the authenticated read broker blocks future object retrieval after logout
- new content can move to a rotated key version
- cached encrypted content becomes inaccessible after the in-memory key is
  gone
- plaintext already displayed, copied, or retained by an authorised user
  cannot be revoked

High-risk scope removal should rotate the scope key and rewrite current live
objects. Historical encrypted objects should be removed by lifecycle or
garbage-collection policy.

## Brokered storage

All shipped browser reads use the authenticated object broker. Data and auth
buckets remain private. This keeps session revocation effective for future
object retrieval and avoids treating ciphertext exposure as an access-control
boundary.

Version 3.1 authorities may explicitly enable an authority-assembled bundle
containing decoded HEAD and immutable cache values over HTTPS. Bundle responses are
`no-store`, require the same explicit scope read grant, and are limited to four
objects and 4 MiB decoded. The individual TDB1 object path remains available
and is used automatically when the bundle is unavailable or rejected.

The authority already holds the deployment master key for writes, index
maintenance, key rotation, and migration. A deployment that does not trust the
authority runtime with plaintext is outside the current ThimbleDB threat
model.

## Mutation batch boundary

Mutation batching is disabled by default. When enabled, it uses the same
authenticated session, exact origin, CSRF token, scope write grant, and layout
generation checks as an ordinary write.

The complete request is limited to 20 unique document IDs and 1 MiB of JSON.
Validation finishes before candidate immutable objects are uploaded. Success
is returned only after one conditional collection HEAD publication. A
validation failure publishes nothing, and a HEAD conflict applies to the
complete batch rather than hidden per-document commits.

The batch response is `no-store` and may contain decoded changed document-path
cache values over HTTPS. Response cache values are bounded to 42 objects and
16 MiB. The authority already processes the same plaintext during writes.
Applications that do not accept this response boundary should leave mutation
batching disabled and use ordinary writes.

## Secret handling

Never commit:

- `THIMBLE_MASTER_KEY`
- Azure connection strings or SAS tokens
- AWS credentials
- R2 access keys

The repository ignores `.env`, local data, benchmark output, and tool state.
Infrastructure templates accept secrets as secure deployment parameters or
platform secret commands rather than source values.

## References

- [NIST SP 800-38D: AES-GCM and GMAC](https://csrc.nist.gov/pubs/sp/800/38/d/final)
- [MDN Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API)
- [MDN CryptoKey extractable property](https://developer.mozilla.org/en-US/docs/Web/API/CryptoKey/extractable)
- [OWASP HttpOnly](https://owasp.org/www-community/HttpOnly)
