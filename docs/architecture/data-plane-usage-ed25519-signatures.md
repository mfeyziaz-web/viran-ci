# VIRAN Data Plane Usage Ed25519 signature contract

**Status:** verifier primitive and isolated tests only. The public Usage route remains unmounted and returns 404.

## Signature header

The signer sends one header:

`x-viran-signature: ed25519=<canonical-unpadded-base64url>`

The decoded signature must be exactly 64 bytes. The verifier accepts only canonical Base64URL characters and rejects padding, alternate encodings, wrong prefixes, malformed lengths, and invalid keys.

## Signed bytes

The Ed25519 message is constructed from binary components, not by parsing and re-serializing JSON:

1. Domain separator: UTF-8 `VIRAN-DP-USAGE-REPORT-V1` followed by one NUL byte.
2. A four-byte unsigned big-endian metadata length.
3. UTF-8 JSON for the fixed ordered tuple `[1, sourceInstanceId, keyId, keyVersion, leaseId]`.
4. A four-byte unsigned big-endian raw-body length.
5. The exact raw HTTP request body bytes.

This binds the signature to the contract version, Source, immutable Lease key identity, and exact request bytes. Whitespace or any body mutation invalidates the signature.

## Trust boundary

The verifier is deliberately a primitive: it does not query D1, select keys, authorize Sources, check Lease status, or apply reporting cutoffs. The caller must obtain the public key only by joining the Lease's immutable pin from migration 0028 to the exact Source/key/version registry row, then enforce Source status and the active/verify_only deadline rules.

The handler must also enforce the Lease's immutable identity, sequence/idempotency rules, observation window, and reporting cutoff before accepting the report. Signature verification does not replace those checks.

## Not enabled

This change does not mount an HTTP route, change Worker bindings, create secrets, run a live migration, provision Cloudflare resources, or enable Cron. Do not mount the route until the D1 pin lookup, signature verification, lease policy checks, and end-to-end negative tests are integrated atomically.
