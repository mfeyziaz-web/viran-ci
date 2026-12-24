# Durable Provisioner Replay Store

**Status:** implementation behind a test-only Durable Object binding; no public route or production binding is enabled.

## Contract

`ProvisionerReplayDO` implements the `DataPlaneProvisionerReplayStore` interface used by the signed Provisioner request verifier. It atomically claims the tuple:

`provisionerId + audienceWorkerId + keyId + nonce`

The nonce is a canonical Base64URL encoding of 32 random bytes. The DO stores no request body, signature, private key, or other credential material.

## Atomicity and retention

- SQLite primary key enforces uniqueness across the complete scope.
- `consume()` runs cleanup and `INSERT OR IGNORE` in one synchronous storage transaction.
- Exactly one concurrent duplicate can return `true`; all others return `false`.
- Claims remain until `expiresAtMs`; expired rows are opportunistically pruned on the next claim.
- The accepted retention window is at most 240 seconds. This matches the maximum verifier clock-skew contract (120 seconds) when a request timestamp is at the far future edge of the accepted window.
- Invalid, expired, malformed, or overlong claims fail closed by returning `false`.

## Namespace partitioning

Callers must select a stable DO identity for the replay namespace. The primary key also includes Provisioner ID, target Worker ID, and key ID, so identical nonce bytes in another trusted scope do not collide. The DO identifier must be derived by trusted Worker code, never accepted from an untrusted request field.

## Current boundary

This PR:
- adds the SQLite-backed Durable Object class;
- exports the class for the Workers runtime;
- adds a binding and SQLite class migration only to Wrangler's local `test` environment;
- tests duplicate, scope isolation, concurrency, expiry, malformed input, and retention bounds.

This PR does not:
- add a production Durable Object binding or migration;
- expose a Worker HTTP route or endpoint;
- connect the verifier to request handling;
- provision keys, deploy Workers, create Cloudflare resources, or alter existing account resources.

The replay verifier remains unusable as a production boundary until a trusted Worker-owned namespace selection and authenticated route integration are reviewed separately.
