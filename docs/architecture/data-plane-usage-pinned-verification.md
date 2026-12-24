# Usage signature verification through immutable Lease pins

**Status:** authentication orchestration helper with tests. The Usage HTTP route remains unmounted and returns 404.

The verifyDataPlaneUsageReportWithPinnedKey helper joins the PR83 Ed25519 verifier to the PR84 read-only D1 resolver. Its inputs are the parsed report, the exact raw request-body bytes, the signature header, server receipt time, and D1 binding.

The helper derives the lookup identity exclusively from report.leaseId, report.sourceInstanceId, and report.observedAt. It does not accept a caller-selected key ID, key version, or public key. The resolver returns the public key and immutable Source/key/Lease tuple from the Lease pin; the verifier checks the signature over the exact raw bytes and that tuple.

A successful result means only that the signature is authentic for the pinned key and supplied report context. It does not mean the report has been committed or that quota has been applied. The caller must still invoke ingestDataPlaneUsageReport, whose lease identity checks and D1 transaction/triggers remain authoritative.

## Not enabled

This helper is not wired into the Worker entrypoint or HTTP handler. It does not mount the Usage route, replace the dormant legacy HMAC handler, run a live migration, change Cloudflare resources/bindings/secrets, deploy, or enable Cron. End-to-end request orchestration and negative-path tests are still required before route activation.
