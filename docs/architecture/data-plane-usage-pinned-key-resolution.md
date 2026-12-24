# Resolving Usage verification keys from immutable Lease pins

**Status:** read-only resolver only. The public Usage route remains unmounted and returns 404.

The resolver accepts only the report's Lease ID, Source instance ID, observation time, and server receipt time. It does not accept a key ID or key version from the request.

It joins:

- `quota_leases` to `data_plane_lease_signing_key_pins` by Lease ID;
- the pin to `data_plane_source_instances`;
- the exact pinned `key_id + source_instance_id + key_version` to `data_plane_signing_keys`.

It returns the public key and signature context only if all of these conditions hold:

- the Lease is a Data Plane Stream Lease, still reportable, with its reservation held;
- the Source ID agrees across the report, Lease, and immutable pin, and the Source is active;
- the observation is within the Lease issuance/closure window and receipt is within the reporting cutoff;
- the pinned key is Ed25519 with a 32-byte public key;
- the exact pinned key is active, or is verify_only and receipt is no later than its verification deadline.

A revoked Source, revoked/pending key, missing pin, mismatched identity, expired verification deadline, malformed timestamps, or D1 read failure fails closed.

This resolver is a preflight read. D1 triggers remain authoritative at the later usage-batch validation and finalization writes. The caller must pass the returned key and exact context to the Ed25519 verifier; it must never substitute a key from request data.

## Not enabled

This PR does not connect the resolver to the dormant ingestion handler, mount an HTTP route, run a live migration, change Cloudflare resources/bindings/secrets, deploy, or enable Cron. End-to-end authentication and policy enforcement must be integrated and tested before any route is mounted.
